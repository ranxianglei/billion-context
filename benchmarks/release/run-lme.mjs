// run-lme.mjs — LongMemEval 记忆 QA benchmark harness(批处理增量喂 A/B)
// 用法:node run-lme.mjs --n 20 --batch 8 --arm both --out results/lme [--types multi-session,...] [--only-qid ...]
// 设计:每题把 haystack_sessions 分批增量喂进同一 opencode 会话(--session 续接),
//       最后一批后提出 question 取回答;两臂唯一差别=billion-context plugin 开/关。
//       full 臂历史裸涨(145K<256K 窗不崩);bc 臂触发增量压缩。裁判=qwen4-35b-a3b(直连:8399)。
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { opencodeConfig, findBiliNative, makePluginShim, writeJson } from "./lib/config.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------- 参数 ----------
function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith("--")) {
      const key = t.slice(2);
      if (key === "arm" || key === "out" || key === "n" || key === "batch" || key === "model" || key === "endpoint" || key === "opencode" || key === "bili" || key === "types" || key === "only-qid" || key === "timeout" || key === "stratify" || key === "shard") {
        a[key] = argv[++i];
      } else a[key] = true;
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
function loadQuestions(dataFile) {
  const all = JSON.parse(readFileSync(dataFile, "utf8"));
  return all;
}
// session(turns[]) -> 纯文本喂料
function sessionToText(session) {
  const turns = Array.isArray(session) ? session : [session];
  return turns
    .map((t) => `${(t.role || "").toUpperCase()}: ${t.content ?? ""}`)
    .join("\n");
}
// 把 sessions 切成批(每批 <=batchSize 个 session)
function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ---------- opencode 调用(多轮:首调用抓 sessionID,后续 --session) ----------
function callOpencode({ opencodeBin, modelRef, prompt, wsDir, ocHome, sessionId, timeoutMs, env }) {
  const args = ["run", "--auto", "--standalone", "--format", "json", "-m", modelRef, prompt];
  if (sessionId) args.splice(5, 0, "--session", sessionId); // 插在 -m <model> 之后
  const r = spawnSync(opencodeBin, args, {
    cwd: wsDir,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
    env: {
      ...process.env, ...env,
      HOME: ocHome,
      XDG_CONFIG_HOME: join(ocHome, ".config"),
      XDG_DATA_HOME: join(ocHome, ".local", "share"),
      XDG_CACHE_HOME: join(ocHome, ".cache"),
    },
  });
  return r;
}
// 解析 opencode --format json 的 JSONL,返回 {sessionID, steps, tokens, finalText, raw}
function parseJsonl(text) {
  const events = [];
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    try { events.push(JSON.parse(s)); } catch { /* 非 JSON 行忽略 */ }
  }
  let sessionID = null, steps = 0;
  let input = 0, output = 0, reasoning = 0, cacheRead = 0;
  const texts = [];
  for (const ev of events) {
    if (ev.sessionID && !sessionID) sessionID = ev.sessionID;
    if (ev.type === "step_finish") {
      steps++;
      const tk = ev.part?.tokens || {};
      input += tk.input || 0; output += tk.output || 0; reasoning += tk.reasoning || 0;
      cacheRead += tk.cache?.read || 0;
    }
    if (ev.type === "text" || ev.part?.type === "text") {
      const t = ev.part?.text ?? ev.text ?? "";
      if (t) texts.push(t);
    }
  }
  return { sessionID, steps, tokens: { input, output, reasoning, cacheRead }, finalText: texts.join("").slice(0, 16000), eventCount: events.length };
}

// ---------- 裁判(qwen4-35b-a3b 直连 :8399,无 session)----------
function judgePrompt(qType, question, answer, response, qid) {
  // 复刻官方 evaluate_qa.py 的 get_anscheck_prompt anscheck 模板(按题型,逐字对齐官方)。
  // 关键修正(审计问题7):默认模板官方是「response 只含答案所需信息的子集 → no」(严格);
  // 旧版写成「contains correct answer OR a subset → yes」方向相反,会偏袒 bc 臂的啰嗦/部分回答。
  const tail = (label) => `\n\nQuestion: ${question}\n\n${label}: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
  if (qType === "temporal-reasoning")
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days/weeks/months (e.g., predicting 19 days when the answer is 18).` + tail("Correct Answer");
  if (qType === "knowledge-update")
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.` + tail("Correct Answer");
  if (qType === "single-session-preference")
    return `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.` + tail("Rubric");
  // 默认:standard(single-session-user/assistant/multi-session)——官方严格版
  return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no.` + tail("Correct Answer");
}
async function judgeAnswer({ endpoint, model, prompt, timeoutMs }) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), timeoutMs || 60000);
  try {
    const r = await fetch(`${endpoint}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0, max_tokens: 2048, n: 1, stream: false,
      }),
    });
    const j = await r.json();
    const msg = j.choices?.[0]?.message ?? {};
    // qwen4-35b-a3b 是推理模型:先 reasoning_content 后 content(最终答案)。
    // max_tokens 太小会截断 reasoning → content 空;兜底用 reasoning_content。
    const text = (msg.content && msg.content.trim()) ? msg.content : (msg.reasoning_content ?? "");
    return { label: /yes/i.test(text), raw: text.slice(0, 300), finish: j.choices?.[0]?.finish_reason };
  } catch (e) {
    return { label: false, raw: "JUDGE_ERROR:" + (e.message || e) };
  } finally { clearTimeout(to); }
}

// ---------- 单题单臂跑 ----------
async function runQuestionArm({ q, arm, args, env, outDir }) {
  const qid = q.question_id;
  const runDir = resolve(outDir, arm, qid); // 绝对路径:opencode(cwd=wsDir)解析 plugin 路径才正确(相对路径会找不到 plugin)
  if (existsSync(runDir)) rmSync(runDir, { recursive: true, force: true }); // 真实执行必须从干净状态开始:metrics 缺失+目录残留=上次崩溃留下的脏状态(oc-home 会话存储等),复用会导致压缩抖动/答案污染(te_0 实测:compress 166→14735、15/16→0/16)
  mkdirSync(runDir, { recursive: true });
  const wsDir = join(runDir, "workspace");
  const ocHome = join(runDir, "oc-home");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(ocHome, { recursive: true });

  // 配置 opencode.json(按臂)
  const pluginDir = join(runDir, "bili-plugin");
  let nativePath = null;
  if (arm === "bc") {
    nativePath = findBiliNative();
    if (!nativePath) throw new Error("bc 臂找不到 billion-context native plugin(BENCH_BILI_NATIVE)");
    makePluginShim(pluginDir, nativePath);
  }
  const cfg = opencodeConfig({ arm, model: args.model, modelEndpoint: args.endpoint, pluginDir: arm === "bc" ? pluginDir : undefined });
  writeFileSync(join(wsDir, "opencode.json"), JSON.stringify(cfg, null, 2));

  const modelRef = `bench/${args.model}`;
  const sessions = q.haystack_sessions;
  // 修复 E2BIG:按字节打包(非定长 count),保证每批 prompt 命令行参数 < 128KB(Linux MAX_ARG_STRLEN=131072 字节/单参数)。
  // 单 session 最大 ~78KB;MAX_BATCH_BYTES=100000 留足余量(含前缀~200B + 多字节)。--batch flag 现作为字节上限覆盖。
  const MAX_BATCH_BYTES = parseInt(args.batch || "100000", 10);
  const SEP = 5; // "\n\n---\n\n"
  const sessionBytes = sessions.map((s) => Buffer.byteLength(sessionToText(s), "utf8"));
  const batches = [];
  {
    let cur = [], curBytes = 0;
    for (let i = 0; i < sessions.length; i++) {
      const add = sessionBytes[i] + SEP;
      if (cur.length > 0 && curBytes + add > MAX_BATCH_BYTES) { batches.push(cur); cur = []; curBytes = 0; }
      cur.push(sessions[i]); curBytes += add;
    }
    if (cur.length) batches.push(cur);
  }

  // 增量喂:每批一次 opencode 调用,同会话
  let sessionId = null;
  const callLog = [];
  let injectFailed = false; // 任一批出错 → 会话历史有洞,整题作废(防残缺历史被当「有效错误答案」计分)
  let totalSteps = 0, totalWall = 0;
  let input = 0, output = 0, reasoning = 0, cacheRead = 0;
  for (let bi = 0; bi < batches.length; bi++) {
    const batchText = batches[bi].map(sessionToText).join("\n\n---\n\n");
    const prompt = bi === 0
      ? `I will give you conversation sessions from a user's history. Read and remember them. Do not answer anything yet, just reply "OK" to confirm you have read batch ${bi + 1}/${batches.length}.\n\n${batchText}`
      : `Continue. Here is batch ${bi + 1}/${batches.length} of the same user's conversation history. Reply "OK" when you have read it.\n\n${batchText}`;
    const t0 = Date.now();
    const r = callOpencode({
      opencodeBin: args.opencode, modelRef, prompt, wsDir, ocHome,
      sessionId, timeoutMs: parseInt(args.timeout || "300000", 10), env,
    });
    const wall = Date.now() - t0;
    totalWall += wall;
    if (r.error || r.status !== 0) { injectFailed = true; callLog.push({ batch: bi, error: String(r.error || "exit " + r.status).slice(0, 200) }); continue; }
    const parsed = parseJsonl(r.stdout || "");
    if (parsed.sessionID && !sessionId) sessionId = parsed.sessionID;
    totalSteps += parsed.steps;
    input += parsed.tokens.input; output += parsed.tokens.output;
    reasoning += parsed.tokens.reasoning; cacheRead += parsed.tokens.cacheRead;
    callLog.push({ batch: bi, steps: parsed.steps, sessionID: parsed.sessionID, wallMs: wall, events: parsed.eventCount });
    if (!sessionId) { callLog.push({ batch: bi, fatal: "no sessionID from first call" }); break; }
  }

  // 提问 + 取回答(连接失败重试一次;仍失败 → 视同注入失败 return null,不写 metrics——
  // 防「ask 超时 + 裁判正常」组合把空回答判成答错后 judged:true 永久锁死)
  let response = "", askSteps = 0, askWall = 0, askIn = 0, askOut = 0, askRea = 0, askCache = 0;
  let askFailed = false;
  if (sessionId) {
    for (let att = 0; att < 2; att++) {
      const t0 = Date.now();
      const r = callOpencode({
        opencodeBin: args.opencode, modelRef, prompt: q.question, wsDir, ocHome,
        sessionId, timeoutMs: parseInt(args.timeout || "300000", 10), env,
      });
      askWall = Date.now() - t0;
      if (r.error || r.status !== 0) {
        callLog.push({ ask: att === 0 ? "retry" : "failed", error: String(r.error || "exit " + r.status).slice(0, 200) });
        if (att === 0) continue;
        askFailed = true;
        break;
      }
      const parsed = parseJsonl(r.stdout || "");
      askSteps = parsed.steps; askIn = parsed.tokens.input; askOut = parsed.tokens.output;
      askRea = parsed.tokens.reasoning; askCache = parsed.tokens.cacheRead;
      response = parsed.finalText;
      totalSteps += askSteps; totalWall += askWall;
      input += askIn; output += askOut; reasoning += askRea; cacheRead += askCache;
      break;
    }
  }

  // bili 健康(仅 bc)
  let biliHealth = null;
  if (arm === "bc") {
    const logPath = join(ocHome, ".local", "state", "billion-context", "bili.log");
    if (existsSync(logPath)) {
      const log = readFileSync(logPath, "utf8");
      biliHealth = {
        proxyStarted: /acp-proxy v[\d.]+ \(pid \d+[^)]*\).*listening on/.test(log),
        compressionEvents: (log.match(/nudge|growth verdict|compress|folded|T1\b/gi) || []).length,
      };
    }
  }

  const metrics = {
    qid, arm, type: q.question_type, nSessions: sessions.length, nBatches: batches.length,
    sessionId, batches: batches.length, steps: totalSteps,
    wallClockMs: totalWall,
    tokens: { input, output, reasoning, cacheRead },
    contextInput: input + cacheRead,
    totalTokens: input + cacheRead + output,
    response: response,  // 完整回答落盘+判分(审计#8:旧 slice(0,2000) 截断 bc 长回答致判错;finalText 已封顶 16000)
    judged: false,       // 判分前落盘 = 未判分;main() 判分成功后置 true。resume 见 false 只重判不重注入(防「裁判连接失败」被当成答错锁死)
    biliHealth, callLog,
  };
  if (!sessionId || injectFailed || askFailed) {
    // 连接失败(没建立会话/提问失败)或历史批次有洞:不写 metrics.json——审计#15:旧版会写 correct=false 落盘,
    // resume 永久跳过(永久误判)。改为只留 call-log 供排查、返回 null,主循环重试/续跑重做。
    writeFileSync(join(runDir, "call-log.json"), JSON.stringify(callLog, null, 2));
    return null;
  }
  writeJson(join(runDir, "metrics.json"), metrics);
  writeFileSync(join(runDir, "call-log.json"), JSON.stringify(callLog, null, 2));
  return metrics;
}

// ---------- 主流程 ----------
// 判分带重试:裁判也是模型调用,端点抖动/超时不该把一题判成答错。重试耗尽仍失败 → 返回 JUDGE_ERROR,
// 调用方不得把该题落盘为 correct=false(resume 会锁死误判),应保留 judged:false 留给下次续跑重判。
async function judgeWithRetry({ endpoint, model, prompt, retries = 2 }) {
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, attempt * 30000));
    last = await judgeAnswer({ endpoint, model, prompt });
    if (!/^JUDGE_ERROR/.test(last.raw || "")) return last;
  }
  return last;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnv(join(__dirname, ".env"));
  const dataFile = join(__dirname, "tasks", "memory-1500", "data", "longmemeval_s_cleaned.json");
  const all = loadQuestions(dataFile);

  // 选题
  let qs = all;
  if (args["only-qid"]) {
    const set = new Set(String(args["only-qid"]).split(","));
    qs = all.filter((q) => set.has(q.question_id));
  } else if (args.types) {
    const set = new Set(String(args.types).split(","));
    qs = all.filter((q) => set.has(q.question_type));
  } else if (args.stratify) {
    // 分层抽样:每题型取 N 题(覆盖全部题型,避免只取到开头单一题型)
    const per = parseInt(args.stratify, 10);
    const byType = {};
    for (const q of all) (byType[q.question_type] = byType[q.question_type] || []).push(q);
    qs = [];
    for (const t of Object.keys(byType).sort()) qs.push(...byType[t].slice(0, per));
  }
  const N = parseInt(args.n || "20", 10);
  if (!args.stratify) qs = qs.slice(0, N);
  // 分片并行:--shard k/n 取第 k 片(共 n 片),配合 BILI_ZONE_PORT 每片唯一端口避免 bc proxy 撞端口
  if (args.shard) {
    const [k, n] = String(args.shard).split("/").map((x) => parseInt(x, 10));
    if (Number.isInteger(k) && Number.isInteger(n) && n > 0 && k >= 0 && k < n) qs = qs.filter((_, i) => i % n === k);
    else throw new Error(`--shard 格式错(要 k/n,0<=k<n):${args.shard}`);
  }
  const arms = (args.arm || "both") === "both" ? ["full", "bc"] : [String(args.arm)];
  const outDir = args.out || join(__dirname, "results", "lme");
  mkdirSync(outDir, { recursive: true });

  const opencodeBin = args.opencode || process.env.BENCH_OPENCODE_BIN || "opencode";
  const endpoint = args.endpoint || process.env.BENCH_MODEL_ENDPOINT || "http://127.0.0.1:8399";
  const model = args.model || process.env.BENCH_MODEL || "qwen4-35b-a3b";
  args.opencode = opencodeBin; args.endpoint = endpoint; args.model = model;

  console.log(`[lme] ${qs.length} 题 × ${arms.join(",")} 臂;batchBytes=${args.batch || 100000};opencode=${opencodeBin};endpoint=${endpoint};model=${model}`);
  console.log(`[lme] 题型分布:${JSON.stringify(qs.reduce((m,q)=>(m[q.question_type]=(m[q.question_type]||0)+1,m),{}))}`);

  const results = [];
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i];
    for (const arm of arms) {
      // resume:已有 metrics.json 的 (arm,qid) 跳过(重启/续跑不重做;仅同 outDir 内有效)
      const mFile = join(outDir, arm, q.question_id, "metrics.json");
      if (existsSync(mFile)) {
        try {
          const existing = JSON.parse(readFileSync(mFile, "utf8"));
          if (existing.judged !== false) {
            results.push(existing);
            process.stdout.write(`[lme ${i + 1}/${qs.length}] ${arm} ${q.question_id} (skip:已有 metrics)\n`);
            continue;
          }
          if (typeof existing.response === "string" && existing.response.trim()) {
            // 已注入已回答但没判成分(上次在判分前崩溃/裁判失败)→ 只重判,不重注入
            process.stdout.write(`[lme ${i + 1}/${qs.length}] ${arm} ${q.question_id} (resume:补判分) ... `);
            const j2 = await judgeWithRetry({ endpoint, model, prompt: judgePrompt(q.question_type, q.question, q.answer, existing.response, q.question_id) });
            if (/^JUDGE_ERROR/.test(j2.raw || "")) {
              console.log(`⏸ 裁判仍失败:${String(j2.raw).slice(0, 120)} — 保持未判分(resume 会再补)`);
              results.push({ qid: q.question_id, arm, error: "judge_deferred" });
              continue;
            }
            existing.judge = j2; existing.correct = j2.label; existing.judged = true;
            writeJson(mFile, existing);
            results.push(existing);
            console.log(`${existing.correct ? "✓" : "✗"} (补判完成)`);
            continue;
          }
          // judged:false 且无回答 → 残缺,落到下面重跑
        } catch { /* 损坏则重跑 */ }
      }
      const t0 = Date.now();
      process.stdout.write(`[lme ${i + 1}/${qs.length}] ${arm} ${q.question_id} (${q.question_type}, ${q.haystack_sessions.length} sessions) ... `);
      try {
        let m = await runQuestionArm({ q, arm, args, env: process.env, outDir });
        // 连接失败重试(审计#15):退避重试至多 2 次,避免服务器抖动一次就让该题永久缺失/误判
        for (let attempt = 0; !m && attempt < 2; attempt++) {
          const waitMs = (attempt + 1) * 30000;
          console.log(`  连接失败,${waitMs / 1000}s 后重试(${attempt + 1}/2)...`);
          await new Promise((r) => setTimeout(r, waitMs));
          m = await runQuestionArm({ q, arm, args, env: process.env, outDir });
        }
        if (!m) {
          console.log(`✗ 连接失败(重试后仍无会话),跳过(resume 会重跑)`);
          results.push({ qid: q.question_id, arm, error: "conn_failure_no_session" });
          continue;
        }
        // 裁判(失败重试;仍失败 → 保持 judged:false 不落 correct,resume 会补判——防「裁判连接失败」被当答错锁死)
        const jp = judgePrompt(q.question_type, q.question, q.answer, m.response, q.question_id);
        const judged = await judgeWithRetry({ endpoint, model, prompt: jp });
        if (/^JUDGE_ERROR/.test(judged.raw || "")) {
          console.log(`⏸ 裁判失败(已重试):${String(judged.raw).slice(0, 120)} — 该题保持未判分(resume 会补判)`);
          results.push({ qid: q.question_id, arm, error: "judge_deferred" });
          continue;
        }
        m.judge = judged;
        m.correct = judged.label;
        m.judged = true;
        writeJson(join(outDir, arm, q.question_id, "metrics.json"), m);
        results.push(m);
        console.log(`${m.correct ? "✓" : "✗"} steps=${m.steps} ctx=${m.contextInput} wall=${(m.wallClockMs/1000).toFixed(0)}s${arm==="bc"?` compress=${m.biliHealth?.compressionEvents??"?"}`:""}`);
      } catch (e) {
        console.log(`ERROR ${e.message}`);
        results.push({ qid: q.question_id, arm, error: String(e.message || e) });
      }
    }
  }

  // 聚合
  const agg = (arm) => {
    const rs = results.filter((r) => r.arm === arm && !r.error);
    const byType = {};
    for (const r of rs) {
      byType[r.type] = byType[r.type] || { n: 0, correct: 0 };
      byType[r.type].n++; if (r.correct) byType[r.type].correct++;
    }
    const correct = rs.filter((r) => r.correct).length;
    const mean = (f) => rs.length ? Math.round(rs.reduce((s, r) => s + f(r), 0) / rs.length) : 0;
    return {
      arm, n: rs.length, correct, accuracy: rs.length ? +(correct / rs.length * 100).toFixed(1) : 0,
      byType,
      meanSteps: mean((r) => r.steps), meanCtx: mean((r) => r.contextInput),
      meanCacheRead: mean((r) => r.tokens.cacheRead), meanOutput: mean((r) => r.tokens.output),
      meanWallMs: mean((r) => r.wallClockMs), meanTotalTokens: mean((r) => r.totalTokens),
    };
  };
  const summary = { generatedAt: new Date().toISOString(), n: qs.length, arms: arms.map(agg) };
  writeJson(join(outDir, "report.json"), summary);

  // markdown 报告
  let md = `# LongMemEval 记忆 QA benchmark 报告\n\n生成:${summary.generatedAt}\n\n题数:${qs.length} × 臂:${arms.join(",")}\n\nbatchBytes=${args.batch || 100000}(批处理增量喂,同会话)\n\n裁判:qwen4-35b-a3b@${endpoint}(temperature=0,复刻官方 anscheck 模板)\n\n`;
  md += `| 指标 | ${arms.join(" | ")} |\n|---|---|\n`;
  const rows = [
    ["准确率", (a) => `${a.accuracy}% (${a.correct}/${a.n})`],
    ["平均步骤", (a) => a.meanSteps],
    ["平均上下文 tokens", (a) => a.meanCtx],
    ["平均缓存命中", (a) => a.meanCacheRead],
    ["平均输出 tokens", (a) => a.meanOutput],
    ["平均总 tokens", (a) => a.meanTotalTokens],
    ["平均耗时", (a) => `${(a.meanWallMs / 1000).toFixed(1)}s`],
  ];
  for (const [label, f] of rows) {
    md += `| ${label} | ${arms.map((arm) => f(summary.arms.find((x) => x.arm === arm))).join(" | ")} |\n`;
  }
  md += `\n## 按题型准确率\n\n| 题型 | ${arms.join(" | ")} |\n|---|---|\n`;
  const types = [...new Set(results.filter((r) => !r.error).map((r) => r.type))].sort();
  for (const t of types) {
    md += `| ${t} | ${arms.map((arm) => { const a = summary.arms.find((x) => x.arm === arm); const c = a?.byType[t]; return c ? `${c.correct}/${c.n}` : "-"; }).join(" | ")} |\n`;
  }
  writeFileSync(join(outDir, "report.md"), md);
  console.log(`\n[lme] 报告:${join(outDir, "report.md")}`);
  console.log(md);
}

main().catch((e) => { console.error("FATAL", e); process.exit(1); });