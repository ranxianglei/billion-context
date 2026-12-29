// run-mab.mjs — MemoryAgentBench 记忆 QA benchmark harness(分块增量喂 A/B)
// 用法:node run-mab.mjs --n 500 --arm both --out results/mab [--task Accurate_Retrieval,...] [--maxq 8] [--shard k/n]
// 设计:每例把 context(扁平巨型文档,常超窗口)按字节分块增量喂进同一 opencode 会话,
//       再逐题提问(同会话);两臂唯一差别=billion-context plugin 开/关。
//       MAB context 普遍 400KB–1.2MB(>256K 窗)→ full 臂塞不下/截断,bc 臂压缩容纳(与 LME 相反)。
//       判分=qwen4-35b-a3b 直连 :8399,按任务模板(AR/CR/TTL 答案匹配;LRU 摘要覆盖 keypoints)。
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { opencodeConfig, findBiliNative, makePluginShim, writeJson } from "./lib/config.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TASKS = ["Accurate_Retrieval", "Conflict_Resolution", "Long_Range_Understanding", "Test_Time_Learning"];

// ---------- 参数 ----------
function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith("--")) {
      const key = t.slice(2);
      if (["arm","out","n","batch","model","endpoint","opencode","bili","task","maxq","timeout","shard"].includes(key)) a[key] = argv[++i];
      else a[key] = true;
    } else a._.push(t);
  }
  return a;
}
function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

// ---------- 数据 ----------
function loadTask(task) {
  return JSON.parse(readFileSync(join(__dirname, "tasks", "memory-agentbench", "data", `${task}.json`), "utf8"));
}
// 把扁平 context 按字节切成批(每批 <= maxBytes),沿 \n\n 边界尽量切。
// 关键:单个段落超过 maxBytes 时必须按字节硬切(不切断多字节字符),
// 否则整块超大段会成为一个 batch → 当命令行参数传 → 超 Linux 单参数上限(~128KB)→ spawnSync E2BIG。
function chunkContext(context, maxBytes) {
  const out = [];
  let cur = "", curBytes = 0;
  const flush = () => { if (cur) { out.push(cur); cur = ""; curBytes = 0; } };
  // 按字节硬切超长段(逐字符累积,不切断 UTF-8 多字节字符)
  const hardSplit = (s) => {
    const pieces = []; let buf = "", bufBytes = 0;
    for (const ch of s) {
      const cb = Buffer.byteLength(ch, "utf8");
      if (bufBytes + cb > maxBytes) { pieces.push(buf); buf = ""; bufBytes = 0; }
      buf += ch; bufBytes += cb;
    }
    if (buf) pieces.push(buf);
    return pieces;
  };
  const parts = context.split("\n\n");
  for (const p of parts) {
    const pb = Buffer.byteLength(p, "utf8");
    if (pb > maxBytes) { flush(); for (const piece of hardSplit(p)) out.push(piece); continue; }
    const add = pb + 2;
    if (cur && curBytes + add > maxBytes) flush();
    cur += (cur ? "\n\n" : "") + p; curBytes += add;
  }
  flush();
  return out;
}

// ---------- opencode 调用(多轮:首调用抓 sessionID,后续 --session)----------
function callOpencode({ opencodeBin, modelRef, prompt, wsDir, ocHome, sessionId, timeoutMs, env }) {
  const args = ["run", "--auto", "--standalone", "--format", "json", "-m", modelRef, prompt];
  if (sessionId) args.splice(5, 0, "--session", sessionId);
  const r = spawnSync(opencodeBin, args, {
    cwd: wsDir, encoding: "utf8", timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env, HOME: ocHome, XDG_CONFIG_HOME: join(ocHome, ".config"), XDG_DATA_HOME: join(ocHome, ".local", "share"), XDG_CACHE_HOME: join(ocHome, ".cache") },
  });
  return r;
}
function parseJsonl(text) {
  const events = [];
  for (const line of text.split("\n")) {
    const s = line.trim(); if (!s) continue;
    try { events.push(JSON.parse(s)); } catch { /* ignore */ }
  }
  let sessionID = null, steps = 0;
  let input = 0, output = 0, reasoning = 0, cacheRead = 0;
  const texts = [];
  for (const ev of events) {
    if (ev.sessionID && !sessionID) sessionID = ev.sessionID;
    if (ev.type === "step_finish") {
      steps++; const tk = ev.part?.tokens || {};
      input += tk.input || 0; output += tk.output || 0; reasoning += tk.reasoning || 0; cacheRead += tk.cache?.read || 0;
    }
    if (ev.type === "text" || ev.part?.type === "text") { const t = ev.part?.text ?? ev.text ?? ""; if (t) texts.push(t); }
  }
  return { sessionID, steps, tokens: { input, output, reasoning, cacheRead }, finalText: texts.join("").slice(0, 16000), eventCount: events.length };
}

// ---------- 裁判(按任务模板)----------
function judgePrompt(task, question, expected, response) {
  const head = "Please answer yes or no. ";
  if (task === "Long_Range_Understanding") {
    // 摘要质量:response 是否覆盖了参考答案/keypoints 的核心内容
    return head + `I will give you a reference summary (or key points) and a candidate summary. Answer yes if the candidate captures the main plot and characters consistent with the reference; otherwise no.\nReference: ${String(expected).slice(0, 3000)}\nCandidate: ${String(response).slice(0, 3000)}\nAnswer yes or no:`;
  }
  if (task === "Test_Time_Learning") {
    // 测试时学习:模型应用学到的模式后的输出是否匹配期望
    return head + `I will give you a question/task, the correct answer, and a response. Answer yes if the response matches the correct answer; otherwise no.\nTask: ${String(question).slice(0, 2000)}\nCorrect answer: ${String(expected).slice(0, 500)}\nResponse: ${String(response).slice(0, 1000)}\nAnswer yes or no:`;
  }
  // AR / CR:标准答案匹配。审计#10 修:①MAB answers 是 seq[seq](多个可接受答案),旧版只取 expected[0](第一个)→改 any-of(任一可接受答案命中即 yes);
  // ②旧版「contains correct answer or a subset → yes」过宽(且与官方严格方向相反)→改严格(只匹配子集/部分信息 → no)。
  const exps = (Array.isArray(expected) ? expected : [expected]).filter((e) => e != null && String(e).trim() !== "");
  const expList = exps.map((e, i) => `  ${i + 1}. ${String(e)}`).join("\n");
  return head + `I will give you a question, a list of acceptable correct answers, and a response. Answer yes if the response contains (is equivalent to) ANY of the acceptable correct answers; otherwise no. If the response only contains a subset/partial of the information required by the answers, answer no.\nQuestion: ${question}\nAcceptable answers:\n${expList || "  (none)"}\nResponse: ${response}\nAnswer yes or no:`;
}
async function judgeAnswer({ endpoint, model, prompt, timeoutMs }) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), timeoutMs || 60000);
  try {
    const r = await fetch(`${endpoint}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: ctrl.signal,
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0, max_tokens: 2048, n: 1, stream: false }),
    });
    const j = await r.json();
    const msg = j.choices?.[0]?.message ?? {};
    const text = (msg.content && msg.content.trim()) ? msg.content : (msg.reasoning_content ?? "");
    return { label: /yes/i.test(text), raw: text.slice(0, 300), finish: j.choices?.[0]?.finish_reason };
  } catch (e) { return { label: false, raw: "JUDGE_ERROR:" + (e.message || e) }; }
  finally { clearTimeout(to); }
}

// ---------- 单例单臂跑(注入 context + 逐题提问 + 判分)----------
async function runExampleArm({ ex, task, exIdx, arm, args, env, outDir }) {
  const exId = `${task.slice(0, 2).toLowerCase()}_${exIdx}`;
  const runDir = resolve(outDir, arm, exId);
  if (existsSync(runDir)) rmSync(runDir, { recursive: true, force: true }); // 真实执行必须从干净状态开始:metrics 缺失+目录残留=上次崩溃留下的脏状态(oc-home 会话存储等),复用会导致压缩抖动/答案污染(te_0 实测:compress 166→14735、15/16→0/16)
  mkdirSync(runDir, { recursive: true });
  const wsDir = join(runDir, "workspace"); const ocHome = join(runDir, "oc-home");
  mkdirSync(wsDir, { recursive: true }); mkdirSync(ocHome, { recursive: true });

  const pluginDir = join(runDir, "bili-plugin");
  if (arm === "bc") {
    const nativePath = findBiliNative();
    if (!nativePath) throw new Error("bc 臂找不到 billion-context native plugin(BENCH_BILI_NATIVE)");
    makePluginShim(pluginDir, nativePath);
  }
  const cfg = opencodeConfig({ arm, model: args.model, modelEndpoint: args.endpoint, pluginDir: arm === "bc" ? pluginDir : undefined });
  writeFileSync(join(wsDir, "opencode.json"), JSON.stringify(cfg, null, 2));

  const modelRef = `bench/${args.model}`;
  const MAX_BATCH_BYTES = parseInt(args.batch || "100000", 10);
  const batches = chunkContext(ex.context, MAX_BATCH_BYTES);

  // 增量喂 context
  let sessionId = null; const callLog = [];
  let injectFailed = false; // 任一批出错 → 会话历史有洞,整例作废(防残缺历史被当「有效错误答案」计分)
  let input = 0, output = 0, reasoning = 0, cacheRead = 0, totalSteps = 0, totalWall = 0;
  for (let bi = 0; bi < batches.length; bi++) {
    const prompt = bi === 0
      ? `I will give you a long document in batches. Read and remember them. Do not answer anything yet, just reply "OK" to confirm batch ${bi + 1}/${batches.length}.\n\n${batches[bi]}`
      : `Continue. Batch ${bi + 1}/${batches.length} of the same document. Reply "OK" when read.\n\n${batches[bi]}`;
    const t0 = Date.now();
    const r = callOpencode({ opencodeBin: args.opencode, modelRef, prompt, wsDir, ocHome, sessionId, timeoutMs: parseInt(args.timeout || "300000", 10), env });
    const wall = Date.now() - t0; totalWall += wall;
    if (r.error || r.status !== 0) { injectFailed = true; callLog.push({ batch: bi, error: String(r.error || "exit " + r.status).slice(0, 200) }); continue; }
    const parsed = parseJsonl(r.stdout || "");
    if (parsed.sessionID && !sessionId) sessionId = parsed.sessionID;
    totalSteps += parsed.steps; input += parsed.tokens.input; output += parsed.tokens.output; reasoning += parsed.tokens.reasoning; cacheRead += parsed.tokens.cacheRead;
    callLog.push({ batch: bi, steps: parsed.steps, wallMs: wall, events: parsed.eventCount });
    if (!sessionId) { callLog.push({ fatal: "no sessionID from first call" }); break; }
  }

  // 逐题提问 + 判分(maxq 默认与抽样配额、run-all 一致 = 16;两处默认曾经 9999 vs 8 自相矛盾)
  const maxQ = parseInt(args.maxq || "16", 10);
  const qs = (ex.questions || []).slice(0, maxQ);
  const ans = ex.answers || [];
  const qResults = [];
  let qSteps = 0, qWall = 0, qIn = 0, qOut = 0, qRea = 0, qCache = 0;
  for (let qi = 0; qi < qs.length; qi++) {
    if (!sessionId) { qResults.push({ qi, error: "no session", correct: null }); continue; }
    const t0 = Date.now();
    const callArgs = { opencodeBin: args.opencode, modelRef, prompt: qs[qi], wsDir, ocHome, sessionId, timeoutMs: parseInt(args.timeout || "300000", 10), env };
    let r = callOpencode(callArgs);
    if (r.error || r.status !== 0) r = callOpencode(callArgs); // 调用失败重试一次
    const wall = Date.now() - t0; qWall += wall;
    const expected = ans[qi] ?? (ex.keypoints?.[qi]) ?? "";
    if (r.error || r.status !== 0) {
      // 调用失败:标记未判分(correct=null),不计入分母——防「端点抖动」被当答错压低分数
      qResults.push({ qi, question: qs[qi].slice(0, 200), expected: String(expected).slice(0, 200), response: "", correct: null, error: "call_failed: " + String(r.error || "exit " + r.status).slice(0, 120) });
      continue;
    }
    const parsed = parseJsonl(r.stdout || "");
    qSteps += parsed.steps; qIn += parsed.tokens.input; qOut += parsed.tokens.output; qRea += parsed.tokens.reasoning; qCache += parsed.tokens.cacheRead;
    const response = parsed.finalText;
    // 判分(失败重试;仍失败 → correct=null 不计分母)
    const jp = judgePrompt(task, qs[qi], expected, response);
    let judged = await judgeAnswer({ endpoint: args.endpoint, model: args.model, prompt: jp });
    for (let att = 0; /^JUDGE_ERROR/.test(judged.raw || "") && att < 2; att++) {
      await new Promise((res) => setTimeout(res, (att + 1) * 15000));
      judged = await judgeAnswer({ endpoint: args.endpoint, model: args.model, prompt: jp });
    }
    const judgeOk = !/^JUDGE_ERROR/.test(judged.raw || "");
    qResults.push({ qi, question: qs[qi].slice(0, 200), expected: String(expected).slice(0, 200), response: response, correct: judgeOk ? judged.label : null, judgeError: !judgeOk, judge: judged });
  }

  let biliHealth = null;
  if (arm === "bc") {
    const logPath = join(ocHome, ".local", "state", "billion-context", "bili.log");
    if (existsSync(logPath)) {
      const log = readFileSync(logPath, "utf8");
      biliHealth = { proxyStarted: /acp-proxy v[\d.]+ \(pid \d+[^)]*\).*listening on/.test(log), compressionEvents: (log.match(/nudge|growth verdict|compress|folded|T1\b/gi) || []).length };
    }
  }

  // 注入彻底失败(无 sessionID,如 E2BIG/ECONNREFUSED)或历史批次有洞:不写 metrics,留给 resume 重启重跑(防垃圾/残缺历史占坑)
  if (!sessionId || injectFailed) return null;

  const allIn = input + qIn, allOut = output + qOut, allRea = reasoning + qRea, allCache = cacheRead + qCache;
  const metrics = {
    exId, task, arm, exIdx, nBatches: batches.length, nQuestions: qs.length, sessionId,
    contextBytes: Buffer.byteLength(ex.context, "utf8"),
    steps: totalSteps + qSteps, wallClockMs: totalWall + qWall,
    tokens: { input: allIn, output: allOut, reasoning: allRea, cacheRead: allCache },
    contextInput: allIn + allCache, totalTokens: allIn + allCache + allOut,
    correct: qResults.filter((q) => q.correct === true).length,
    scored: qResults.filter((q) => q.correct === true || q.correct === false).length, // 实际判出的题数(调用/裁判失败的题不计入分母)
    qResults, biliHealth, callLog,
  };
  writeJson(join(runDir, "metrics.json"), metrics);
  return metrics;
}

// ---------- 主流程 ----------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnv(join(__dirname, ".env"));
  const tasks = args.task ? String(args.task).split(",") : TASKS;
  // 加载 + 拍平 (task, exIdx, ex)
  const byTask = {};
  for (const t of tasks) byTask[t] = loadTask(t);
  // 抽样:按任务配额抽例(每例带多题),目标总 QA ≈ --n
  const targetN = parseInt(args.n || "500", 10);
  const maxq = parseInt(args.maxq || "16", 10);
  // 每任务按 QA 占比分配例数(占比按选中的任务集算,--task 过滤时总量不缩水)
  const taskQA = {}; for (const t of tasks) taskQA[t] = (byTask[t] || []).reduce((a, r) => a + (r.questions?.length || 0), 0);
  const totalQA = Object.values(taskQA).reduce((a, b) => a + b, 0);
  const selected = []; // {task, exIdx, ex}
  for (const t of tasks) {
    const rows = byTask[t] || [];
    if (!rows.length) continue;
    const wantQA = Math.round(targetN * (taskQA[t] / totalQA));
    const wantEx = Math.max(1, Math.ceil(wantQA / maxq));
    // 取前 wantEx 例(确定性顺序)
    for (let i = 0; i < Math.min(wantEx, rows.length); i++) selected.push({ task: t, exIdx: i, ex: rows[i] });
  }
  // 分片
  if (args.shard) {
    const [k, n] = String(args.shard).split("/").map((x) => parseInt(x, 10));
    if (Number.isInteger(k) && Number.isInteger(n) && n > 0 && k >= 0 && k < n) selected.forEach((s, i) => { s.keep = i % n === k; });
    else throw new Error(`--shard 格式错(要 k/n,0<=k<n):${args.shard}`);
  }
  const todo = args.shard ? selected.filter((s) => s.keep) : selected;
  const arms = (args.arm || "both") === "both" ? ["full", "bc"] : [String(args.arm)];
  const outDir = args.out || join(__dirname, "results", "mab");
  mkdirSync(outDir, { recursive: true });
  const opencodeBin = args.opencode || process.env.BENCH_OPENCODE_BIN || "opencode";
  const endpoint = args.endpoint || process.env.BENCH_MODEL_ENDPOINT || "http://127.0.0.1:8399";
  const model = args.model || process.env.BENCH_MODEL || "qwen4-35b-a3b";
  args.opencode = opencodeBin; args.endpoint = endpoint; args.model = model;

  console.log(`[mab] ${todo.length} 例 × ${arms.join(",")} 臂;maxq=${maxq};batch=${args.batch || 100000}B;endpoint=${endpoint}`);
  console.log(`[mab] 任务分布:${JSON.stringify(todo.reduce((m, s) => (m[s.task] = (m[s.task] || 0) + 1, m), {}))}`);

  const results = [];
  for (let i = 0; i < todo.length; i++) {
    const { task, exIdx, ex } = todo[i];
    for (const arm of arms) {
      const exId = `${task.slice(0, 2).toLowerCase()}_${exIdx}`;
      const mFile = join(outDir, arm, exId, "metrics.json");
      if (existsSync(mFile)) {
        try { const existing = JSON.parse(readFileSync(mFile, "utf8")); results.push(existing); process.stdout.write(`[mab ${i + 1}/${todo.length}] ${arm} ${exId} (skip)\n`); continue; } catch { /* rerun */ }
      }
      process.stdout.write(`[mab ${i + 1}/${todo.length}] ${arm} ${exId} (${task}, ${ex.questions?.length}Q, ctx=${(Buffer.byteLength(ex.context, "utf8") / 1024).toFixed(0)}KB) ... `);
      try {
        let m = await runExampleArm({ ex, task, exIdx, arm, args, env: process.env, outDir });
        // 连接失败重试(审计#15):退避重试至多 2 次,避免服务器抖动一次就让该例永久缺失
        for (let attempt = 0; !m && attempt < 2; attempt++) {
          const waitMs = (attempt + 1) * 30000;
          console.log(`  连接失败,${waitMs / 1000}s 后重试(${attempt + 1}/2)...`);
          await new Promise((r) => setTimeout(r, waitMs));
          m = await runExampleArm({ ex, task, exIdx, arm, args, env: process.env, outDir });
        }
        if (!m) { console.log(`注入失败(无 session,不写盘跳过,resume 会重跑)`); continue; }
        results.push(m);
        console.log(`${m.correct}/${m.scored !== undefined ? m.scored : m.nQuestions}Q steps=${m.steps} ctx=${m.contextInput} wall=${(m.wallClockMs / 1000).toFixed(0)}s${arm === "bc" ? ` compress=${m.biliHealth?.compressionEvents ?? "?"}` : ""}`);
      } catch (e) { console.log(`ERROR ${e.message}`); results.push({ exId, task, arm, error: String(e.message || e) }); }
    }
  }

  // 聚合(按 QA 计 accuracy)
  const agg = (arm) => {
    const rs = results.filter((r) => r.arm === arm && !r.error);
    const byTask = {};
    let totQ = 0, corQ = 0;
    for (const r of rs) {
      const sc = r.scored !== undefined ? r.scored : r.nQuestions; // 未判分的题不计入分母(调用/裁判失败)
      byTask[r.task] = byTask[r.task] || { n: 0, correct: 0, ex: 0 };
      byTask[r.task].n += sc; byTask[r.task].correct += r.correct; byTask[r.task].ex++;
      totQ += sc; corQ += r.correct;
    }
    const mean = (f) => rs.length ? Math.round(rs.reduce((s, r) => s + f(r), 0) / rs.length) : 0;
    return {
      arm, nEx: rs.length, nQuestions: totQ, correctQuestions: corQ,
      accuracy: totQ ? +(corQ / totQ * 100).toFixed(1) : 0, byTask,
      meanSteps: mean((r) => r.steps), meanCtx: mean((r) => r.contextInput),
      meanCacheRead: mean((r) => r.tokens.cacheRead), meanOutput: mean((r) => r.tokens.output),
      meanWallMs: mean((r) => r.wallClockMs), meanTotalTokens: mean((r) => r.totalTokens),
      meanCtxBytes: mean((r) => r.contextBytes),
    };
  };
  const summary = { generatedAt: new Date().toISOString(), benchmark: "MemoryAgentBench", nExamples: todo.length, arms: arms.map(agg) };
  writeJson(join(outDir, "report.json"), summary);

  let md = `# MemoryAgentBench 记忆 QA benchmark 报告\n\n生成:${summary.generatedAt}\n\n例数:${todo.length} × 臂:${arms.join(",")}\n\nmaxq=${maxq}(每例最多问 maxq 题);context 分块增量喂(${args.batch || 100000}B/批)\n\n裁判:qwen4-35b-a3b@${endpoint}(temperature=0,按任务模板)\n\n> 注:MAB context 普遍超 256K 窗口,full 臂会截断/溢出,bc 臂压缩容纳——这是两者差异的主场。\n\n`;
  md += `| 指标 | ${arms.join(" | ")} |\n|---|---|\n`;
  const rows = [
    ["QA 准确率", (a) => `${a.accuracy}% (${a.correctQuestions}/${a.nQuestions})`],
    ["平均步骤/例", (a) => a.meanSteps],
    ["平均上下文 tokens/例", (a) => a.meanCtx],
    ["平均缓存命中", (a) => a.meanCacheRead],
    ["平均输出 tokens", (a) => a.meanOutput],
    ["平均总 tokens", (a) => a.meanTotalTokens],
    ["平均 context 字节", (a) => a.meanCtxBytes],
    ["平均耗时/例", (a) => `${(a.meanWallMs / 1000).toFixed(1)}s`],
  ];
  for (const [label, f] of rows) md += `| ${label} | ${arms.map((arm) => f(summary.arms.find((x) => x.arm === arm))).join(" | ")} |\n`;
  md += `\n## 按任务 QA 准确率\n\n| 任务 | ${arms.join(" | ")} |\n|---|---|\n`;
  for (const t of tasks) {
    md += `| ${t} | ${arms.map((arm) => { const a = summary.arms.find((x) => x.arm === arm); const c = a?.byTask[t]; return c ? `${c.correct}/${c.n}` : "-"; }).join(" | ")} |\n`;
  }
  writeFileSync(join(outDir, "report.md"), md);
  console.log(`\n[mab] 报告:${join(outDir, "report.md")}`);
  console.log(md);
}

main().catch((e) => { console.error("FATAL", e); process.exit(1); });