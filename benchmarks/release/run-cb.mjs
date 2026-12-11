#!/usr/bin/env node
// run-cb.mjs — ContextBench(SWE-bench Verified)A/B benchmark harness
//
// ⚠️ 轻量版:真 SWE-bench 评分需 docker 跑 58 个 repo 的 f2p/p2p 测试(镜像被拒/522GB 不现实)。
//   本版用「patch 比对」:agent 读 problem_statement + gold_context 产 patch,
//   与 gold patch 比 ① 定位(改对文件没)② 内容相似度(改动行重叠)。
//   信号弱于真测试,但无需 docker、可双臂 A/B、可复现。要真评分见 README「CB 真跑」节。
//
// 用法:node run-cb.mjs --n 500 --arm both --endpoint http://127.0.0.1:8399 --out results/cb-500 [--shard 0/4] [--repo python]
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join, dirname, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { opencodeConfig, writeJson } from "./lib/config.mjs";
import { parseJsonl, extractMetrics } from "./lib/metrics.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith("--")) {
      const key = k.slice(2);
      a[key] = ["n", "maxq", "stratify", "batch", "timeout"].includes(key)
        ? (a[key] ?? parseInt(argv[++i], 10))
        : argv[++i];
    }
  }
  return a;
}

// ---------- patch 解析 + 比对(轻量评分核心)----------
// 解析 unified diff → { file: { added:[行], removed:[行] } }
function parseDiff(patchText) {
  const out = {};
  if (!patchText) return out;
  let cur = null;
  for (const line of String(patchText).split("\n")) {
    let m;
    if ((m = line.match(/^\+\+\+ b\/(.+)$/)) || (m = line.match(/^\+\+\+ (.+)$/))) {
      const f = m[1].trim();
      cur = (out[f] = out[f] || { added: [], removed: [] });
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      if (cur) cur.added.push(line.slice(1).trim());
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      if (cur) cur.removed.push(line.slice(1).trim());
    } else if ((m = line.match(/^diff --git a\/.+ b\/(.+)$/))) {
      const f = m[1].trim();
      cur = (out[f] = out[f] || { added: [], removed: [] });
    }
  }
  return out;
}

// 比对 agent patch vs gold patch → { localization, content, score }
function comparePatches(agentPatch, goldPatch) {
  const gold = parseDiff(goldPatch);
  const agent = parseDiff(agentPatch);
  const goldFiles = Object.keys(gold);
  const agentFiles = Object.keys(agent);
  if (goldFiles.length === 0) return { localization: 0, content: 0, score: 0, note: "gold patch 解析为空" };
  if (agentFiles.length === 0) return { localization: 0, content: 0, score: 0, note: "agent 未产出 patch" };

  // 定位:gold 文件被 agent 改中的比例(recall)
  const hit = goldFiles.filter((f) => agentFiles.includes(f));
  const localization = hit.length / goldFiles.length;

  // 内容:命中文件的 added 行重叠率(平均)
  let contentSum = 0;
  for (const f of hit) {
    const gAdd = new Set(gold[f].added.filter(Boolean));
    const aAdd = new Set(agent[f].added.filter(Boolean));
    if (gAdd.size === 0) { contentSum += aAdd.size > 0 ? 0.5 : 0; continue; }
    let ov = 0;
    for (const l of gAdd) if (aAdd.has(l)) ov++;
    contentSum += ov / gAdd.size;
  }
  const content = hit.length ? contentSum / hit.length : 0;

  const score = +(0.5 * localization + 0.5 * content).toFixed(4);
  return { localization: +localization.toFixed(4), content: +content.toFixed(4), score, hitFiles: hit, goldFiles: goldFiles.length, agentFiles: agentFiles.length };
}

// ---------- 跑一个 CB 题(agent 产 patch)----------
async function runCbInstance({ inst, arm, model, modelEndpoint, opencodeBin, outDir, env, timeoutMs }) {
  const wsDir = join(outDir, "workspace");
  rmSync(wsDir, { recursive: true, force: true });
  mkdirSync(wsDir, { recursive: true });
  writeJson(join(wsDir, "opencode.json"), opencodeConfig({ arm, model, modelEndpoint }));

  // prompt:给 problem_statement + gold_context(相关代码),要 agent 产 patch
  let goldCtx = "";
  try { goldCtx = JSON.stringify(JSON.parse(inst.gold_context), null, 1).slice(0, 60000); } catch { goldCtx = String(inst.gold_context || "").slice(0, 60000); }
  const prompt = `你是 SWE-bench 代码修复 agent。仓库:${inst.repo}(${inst.language})。

## Issue(问题描述)
${inst.problem_statement}

## 相关代码(gold_context,文件片段)
\`\`\`
${goldCtx}
\`\`\`

## 任务
修复上述 issue。**只输出一个 unified diff patch**(不要解释、不要 markdown 围栏外的文字),格式:
\`\`\`diff
--- a/路径
+++ b/路径
@@ ... @@
 上下文行
-删除行
+新增行
\`\`\`
直接给可被 \`git apply\` 的 patch。`;

  const t0 = Date.now();
  const res = spawnSync(opencodeBin, [
    "run", "--auto", "--standalone", "--format", "json",
    "-m", `bench/${model}`, prompt,
  ], { cwd: wsDir, env: { ...process.env, ...env, HOME: join(outDir, "oc-home") }, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
  const wallClockMs = Date.now() - t0;
  if (res.error) return { error: String(res.error), wallClockMs };

  const stdout = res.stdout?.toString() || "";
  const events = parseJsonl(stdout);
  const metrics = extractMetrics(events, { wallClockMs });

  // finalText = agent 输出(应是 patch)
  const finalText = metrics.finalText || "";
  // 从 finalText 提取 patch(去 markdown 围栏)
  let patch = finalText;
  const fence = finalText.match(/```(?:diff)?\n([\s\S]*?)```/);
  if (fence) patch = fence[1];

  // 比对 gold patch
  const cmp = comparePatches(patch, inst.patch);

  metrics.grade = { score: cmp.score, passed: cmp.score, total: 1, details: [{ feature: "patch_compare", assertion: "localization+content", passed: cmp.score > 0.3, msg: JSON.stringify(cmp) }] };
  metrics.correct = cmp.score > 0.3;
  metrics.patchCompare = cmp;
  metrics.agentPatchLines = patch.split("\n").length;
  return metrics;
}

// ---------- ECONNREFUSED 重试(连接抖动产生 steps=0 空 run,非真实失败)----------
// 连接失败特征:无 steps、无输出 token、无 finalText(agent 从未成功连上模型)。
// 与 spawn 错误/超时区分:那些 runCbInstance 会带 error 字段返回,不重试(重试只会再超时)。
function isConnFailure(m) {
  if (!m || m.error) return false;
  return (m.steps ?? 0) === 0 && (m?.tokens?.output ?? 0) === 0 && !m?.finalText;
}

// 重试包装:瞬时连接抖动(ECONNREFUSED)退避重试最多 maxRetries 次(30/60/90s);
// 仍失败 → 返回 null(主循环不写 metrics,resume 重启时自动重跑,且不污染报告)。
async function runCbWithRetry({ inst, arm, model, modelEndpoint, opencodeBin, outDir, env, timeoutMs, maxRetries = 3 }) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const m = await runCbInstance({ inst, arm, model, modelEndpoint, opencodeBin, outDir, env, timeoutMs });
    if (!isConnFailure(m)) return m;
    if (attempt < maxRetries) {
      const backoffMs = 30000 * (attempt + 1);
      console.log(`   ⚠ ${arm} ${inst.instance_id} 连接失败(ECONNREFUSED),${Math.round(backoffMs / 1000)}s 后重试(${attempt + 1}/${maxRetries})`);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
  return null;
}

// ---------- 主流程 ----------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const n = args.n ?? 500;
  const arm = args.arm ?? "both";
  const outDir = resolve(args.out ?? join(__dirname, "results", "cb-500"));
  const endpoint = args.endpoint || process.env.BENCH_MODEL_ENDPOINT || "http://127.0.0.1:8399";
  const model = args.model ?? "qwen4-35b-a3b";
  const opencodeBin = args.opencode ?? "opencode";
  const timeoutMs = args.timeout ?? 600000;
  const shard = args.shard ? args.shard.split("/").map(Number) : null;
  const repoFilter = args.repo || null;

  // 载数据
  const dataPath = join(__dirname, "tasks", "contextbench", "data", "contextbench_verified.json");
  let qs = JSON.parse(readFileSync(dataPath, "utf8"));
  if (repoFilter) qs = qs.filter((q) => (q.language || "").toLowerCase() === repoFilter.toLowerCase() || (q.repo || "").includes(repoFilter));
  // 按语言分层(保证覆盖多语言)
  if (shard) { const [k, nn] = shard; qs = qs.filter((_, i) => i % nn === k); }
  qs = qs.slice(0, n);
  console.log(`[cb] ${qs.length} 题;arm=${arm};endpoint=${endpoint};model=${model};shard=${args.shard || "-"};repo=${repoFilter || "all"}`);

  const arms = arm === "both" ? ["full", "bc"] : [arm];
  const results = [];
  for (let i = 0; i < qs.length; i++) {
    const inst = qs[i];
    for (const a of arms) {
      const rDir = join(outDir, a, inst.instance_id || `cb-${i}`);
      const mFile = join(rDir, "metrics.json");
      if (existsSync(mFile)) { // resume
        try { const ex = JSON.parse(readFileSync(mFile, "utf8")); ex.arm = a; results.push(ex); console.log(`[cb ${i + 1}/${qs.length}] ${a} ${inst.instance_id} skip(已有)`); continue; } catch {}
      }
      mkdirSync(rDir, { recursive: true });
      const env = {};
      if (a === "bc") {
        // native plugin(同 run-lme)
        const { findBiliNative, makePluginShim } = await import("./lib/config.mjs");
        const native = findBiliNative();
        const pluginDir = join(rDir, "bili-plugin");
        makePluginShim(pluginDir, native);
        env.BILI_ZONE_PORT = String(19300 + (i % 50));
      }
      console.log(`[cb ${i + 1}/${qs.length}] ${a} ${inst.instance_id} (${inst.language}) ...`);
      const m = await runCbWithRetry({ inst, arm: a, model, modelEndpoint: endpoint, opencodeBin, outDir: rDir, env, timeoutMs });
      if (!m) {
        console.log(`   ✗ ${a} ${inst.instance_id} 连接失败(重试用尽),跳过不写 metrics(resume 重启时会重跑)`);
        continue;
      }
      m.arm = a; m.instance_id = inst.instance_id; m.language = inst.language; m.repo = inst.repo;
      writeJson(mFile, m);
      results.push(m);
      const pc = m.patchCompare || {};
      console.log(`   ✓ score=${pc.score} loc=${pc.localization} content=${pc.content} steps=${m.steps} wall=${Math.round((m.wallClockMs||0)/1000)}s`);
    }
  }

  // 聚合
  const agg = {};
  for (const a of arms) {
    const rs = results.filter((r) => r.arm === a);
    const mean = (f) => (rs.length ? +(rs.reduce((s, r) => s + (f(r) || 0), 0) / rs.length).toFixed(3) : 0);
    agg[a] = {
      n: rs.length,
      score: mean((r) => r.patchCompare?.score),
      localization: mean((r) => r.patchCompare?.localization),
      content: mean((r) => r.patchCompare?.content),
      steps: mean((r) => r.steps),
      wallMs: mean((r) => r.wallClockMs),
      ctx: mean((r) => r.contextInput),
      out: mean((r) => r.tokens?.output),
    };
  }
  mkdirSync(outDir, { recursive: true });
  writeJson(join(outDir, "report.json"), { generatedAt: new Date().toISOString(), n: qs.length, agg, results: results.map((r) => ({ arm: r.arm, id: r.instance_id, lang: r.language, score: r.patchCompare?.score, loc: r.patchCompare?.localization, content: r.patchCompare?.content, steps: r.steps, wall: r.wallClockMs })) });

  // report.md
  let md = `# ContextBench(SWE-bench Verified)轻量版报告\n\n生成:${new Date().toISOString()}\n\n⚠️ 轻量版:patch 比对(定位+内容相似度),非真 f2p/p2p 测试(需 docker 58 repo 环境)。\n\n| 指标 | full | bc |\n|---|---|---|\n`;
  md += `| 样本 | ${agg.full?.n ?? "—"} | ${agg.bc?.n ?? "—"} |\n`;
  md += `| patch 得分 | ${agg.full?.score ?? "—"} | ${agg.bc?.score ?? "—"} |\n`;
  md += `| 定位(recall) | ${agg.full?.localization ?? "—"} | ${agg.bc?.localization ?? "—"} |\n`;
  md += `| 内容相似度 | ${agg.full?.content ?? "—"} | ${agg.bc?.content ?? "—"} |\n`;
  md += `| 平均步骤 | ${agg.full?.steps ?? "—"} | ${agg.bc?.steps ?? "—"} |\n`;
  md += `| 平均耗时 | ${Math.round((agg.full?.wallMs || 0) / 1000)}s | ${Math.round((agg.bc?.wallMs || 0) / 1000)}s |\n`;
  md += `| 平均上下文 tokens | ${agg.full?.ctx ?? "—"} | ${agg.bc?.ctx ?? "—"} |\n`;
  writeFileSync(join(outDir, "report.md"), md);
  console.log(`\n[cb] 报告:${join(outDir, "report.md")}`);
  console.log(md);
}

main().catch((e) => { console.error(e); process.exit(1); });