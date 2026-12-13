// lib/runner.mjs — 在一臂上跑一个任务,采指标,跑判分器,落盘。
//
// 流程:准备 workspace → 生成配置(bc 臂造 native plugin shim)→ opencode run 跑任务
//       → 解析 JSONL 出指标 → (bc)校验代理健康 → 跑判分器 → 写 metrics.json + transcript.jsonl。
//
// bc 臂用 billion-context native plugin(opencode 2.x 推荐接法):plugin 自举代理、自动压缩,
// harness 不手动起 bili。full 臂不挂 plugin。两臂其余完全一致。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { opencodeConfig, findBiliNative, makePluginShim, writeJson } from "./config.mjs";
import { parseJsonl, extractMetrics } from "./metrics.mjs";

export async function runArm(opts) {
  const { task, arm, model, modelEndpoint, opencodeBin, outDir, env = {} } = opts;

  fs.mkdirSync(outDir, { recursive: true });
  const wsDir = path.join(outDir, "workspace");
  fs.mkdirSync(wsDir, { recursive: true });
  // opencode 隔离状态目录(干净 HOME,避免污染宿主/容器全局配置;plugin 状态也落这里)
  const ocHome = path.join(outDir, "oc-home");
  fs.mkdirSync(ocHome, { recursive: true });

  const log = (...a) => {
    const line = a.join(" ");
    process.stdout.write(line + "\n");
    fs.appendFileSync(path.join(outDir, "run.log"), line + "\n");
  };

  // 1. bc 臂:定位 billion-context native plugin + 造 shim 目录
  let pluginDir = null;
  let biliNative = null;
  if (arm === "bc") {
    biliNative = findBiliNative();
    pluginDir = makePluginShim(path.join(outDir, "bili-plugin"), biliNative);
    log(`[bc] native plugin shim → ${biliNative}`);
  }

  // 2. 写 opencode 项目级配置(两臂同 baseURL,bc 多 plugin + compaction.auto=false)
  writeJson(
    path.join(wsDir, "opencode.json"),
    opencodeConfig({ arm, model, modelEndpoint, pluginDir }),
  );

  // 3. 跑 opencode(无头、免审批、JSON 输出)。bc 臂 plugin 自举代理,无需手动起停。
  const timeoutMs = opts.timeoutMs || task.timeoutMs || 1_800_000;
  const modelRef = `bench/${model}`;
  log(`[${arm}] opencode run -m ${modelRef} (timeout ${timeoutMs}ms)`);
  const t0 = Date.now();
  const run = spawnSync(
    opencodeBin,
    ["run", "--auto", "--standalone", "--format", "json", "-m", modelRef, task.prompt],
    {
      cwd: wsDir,
      encoding: "utf8",
      timeout: timeoutMs,
      env: {
        ...process.env,
        ...env,
        HOME: ocHome,
        XDG_CONFIG_HOME: path.join(ocHome, ".config"),
        XDG_DATA_HOME: path.join(ocHome, ".local", "share"),
        XDG_CACHE_HOME: path.join(ocHome, ".cache"),
      },
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  const wallClockMs = Date.now() - t0;

  // 4. 指标
  const stdout = run.stdout || "";
  fs.writeFileSync(path.join(outDir, "transcript.jsonl"), stdout);
  if (run.stderr) fs.writeFileSync(path.join(outDir, "stderr.log"), run.stderr);
  const events = parseJsonl(stdout);
  const metrics = extractMetrics(events, { wallClockMs });
  metrics.arm = arm;
  metrics.task = task.id;
  metrics.model = model;
  metrics.modelEndpoint = modelEndpoint;
  metrics.exitCode = run.status;
  metrics.signal = run.signal;
  metrics.stderrTail = (run.stderr || "").slice(-800);
  metrics.timeout = run.signal === "SIGTERM" && wallClockMs >= timeoutMs - 1000;

  // 5. bc 臂:校验 native plugin 代理健康(防"静默降级直连"假阴性)
  if (arm === "bc") {
    metrics.biliHealth = checkBiliHealth(ocHome);
    log(
      `[bc] 代理健康: started=${metrics.biliHealth.proxyStarted} degraded=${metrics.biliHealth.degraded}` +
        (metrics.biliHealth.compressionEvents ? ` 压缩事件=${metrics.biliHealth.compressionEvents}` : ""),
    );
  }

  // 6. 判分器
  metrics.grade = await runGrader({ task, wsDir, metrics, outDir, env, log });

  fs.writeFileSync(path.join(outDir, "metrics.json"), JSON.stringify(metrics, null, 2));
  log(
    `[${arm}] 完成 steps=${metrics.steps} 上下文=${metrics.contextInput}(缓存${metrics.tokens.cacheRead}) out=${metrics.tokens.output} ` +
      `wall=${(wallClockMs / 1000).toFixed(1)}s grade=${JSON.stringify(metrics.grade)}`,
  );
  return metrics;
}

// 从隔离 HOME 下的 billion-context bili.log 判断代理是否正常自举(没降级直连)。
function checkBiliHealth(ocHome) {
  const logPath = path.join(ocHome, ".local", "state", "billion-context", "bili.log");
  if (!fs.existsSync(logPath)) {
    return { proxyStarted: false, degraded: false, note: "no bili.log (plugin 可能没加载)", logPath };
  }
  const text = fs.readFileSync(logPath, "utf8");
  const proxyStarted = /acp-proxy v[\d.]+ \(pid \d+[^)]*\).*listening on/.test(text);
  // 降级信号:plugin 拿不到健康代理→直连(不压缩)。
  const degraded = /\bdegrad\w*\b.*(direct|uncompress)|direct \(uncompressed\)|fallback[^\n]*direct/i.test(text);
  // 压缩事件:window/headroom/nudge/growth/compress 相关行(长任务才会真正触发折叠)。
  const compressionEvents = (text.match(/nudge|growth verdict|compress|folded|T1\b/gi) || []).length;
  const windowLine = (text.match(/\[window\][^\n]*/) || [null])[0];
  const headroomLine = (text.match(/\[headroom\][^\n]*/) || [null])[0];
  return {
    proxyStarted,
    degraded,
    compressionEvents,
    windowLine,
    headroomLine,
    logPath,
    logTail: text.slice(-600),
  };
}

async function runGrader({ task, wsDir, metrics, outDir, env, log }) {
  const g = task.grader || {};
  if (g.type === "transcript-contains") {
    const passed = (metrics.finalText || "").includes(g.expect);
    return { passed, score: passed ? 1 : 0, total: 1, details: `期望输出含 "${g.expect}"` };
  }
  if (g.type === "command") {
    // 判分器在 workspace 跑,stdout 输出 JSON { score, passed, total, details[] }
    const r = spawnSync(g.cmd[0], g.cmd.slice(1), {
      cwd: wsDir,
      encoding: "utf8",
      timeout: g.timeoutMs || 300_000,
      // BENCH_RENDER_OUT:判分器(如 mincraft grade.mjs)可把附加产物(渲染 PNG)落到 outDir
      env: { ...process.env, ...env, BENCH_RENDER_OUT: path.join(outDir, "render.png") },
      maxBuffer: 64 * 1024 * 1024,
    });
    let out = {};
    try {
      out = JSON.parse(r.stdout || "{}");
    } catch {
      out = { parseError: (r.stdout || "").slice(-300) };
    }
    fs.writeFileSync(path.join(outDir, "grade.log"), (r.stdout || "") + "\n--stderr--\n" + (r.stderr || ""));
    return { ...out, exitCode: r.status, stderrTail: (r.stderr || "").slice(-500) };
  }
  return { passed: null, score: null, total: null, details: "无判分器(只采运行指标)" };
}