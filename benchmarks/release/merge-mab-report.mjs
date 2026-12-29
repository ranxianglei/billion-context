#!/usr/bin/env node
// merge-mab-report.mjs — 把 MAB 分片跑的 metrics.json 从磁盘合并成权威报告。
// 解决:run-mab.mjs 每分片从内存写 report.md(部分数据)→ 4 分片互相覆盖。
// 本脚本读 outDir/{full,bc}/*/metrics.json 全部,按 QA+任务聚合(口径同 run-mab.mjs),写 report.json/report.md。
// 用法:node merge-mab-report.mjs --out results/mab-500 [--endpoint http://127.0.0.1:8399] [--model qwen4-35b-a3b]
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith("--")) {
    const k = argv[i].slice(2);
    args[k] = (k === "out" || k === "endpoint" || k === "model") ? argv[++i] : true;
  }
}
const outDir = resolve(args.out || join(process.cwd(), "results", "mab-500"));
const endpoint = args.endpoint || process.env.BENCH_MODEL_ENDPOINT || "http://127.0.0.1:8399";
const model = args.model || "qwen4-35b-a3b";
const TASKS = ["Accurate_Retrieval", "Test_Time_Learning", "Long_Range_Understanding", "Conflict_Resolution"];

// 垃圾过滤(口径同 benchmark/gen-report.mjs):模型没被调用(ECONNREFUSED/E2BIG/超时)→ steps=0 且无输出 / 无会话。
// 真·模型失败(steps≥1)不误杀。
function isGarbage(m) {
  if (m.error) return true;
  const steps = m.steps || 0;
  const out = m.tokens?.output || 0;
  if (steps === 0 && out === 0) return true;
  if (!m.sessionID && !m.sessionId) return true;
  return false;
}

// 读一个臂目录的全部 metrics(arm 从目录名推断,防 metrics 缺 arm 字段)
function loadArm(arm) {
  const armDir = join(outDir, arm);
  const out = [];
  if (!existsSync(armDir)) return out;
  for (const exId of readdirSync(armDir)) {
    const mf = join(armDir, exId, "metrics.json");
    if (!existsSync(mf)) continue;
    try { const m = JSON.parse(readFileSync(mf, "utf8")); m.arm = arm; out.push(m); } catch { /* 损坏跳过 */ }
  }
  return out;
}

const arms = ["full", "bc"];
const all = [...loadArm("full"), ...loadArm("bc")];
const garbage = { full: 0, bc: 0 };
for (const m of all) if (isGarbage(m)) garbage[m.arm]++;

// 聚合(按 QA 计)——口径同 run-mab.mjs 自身 agg 与 gen-report.mjs(scored 优先,回退 nQuestions)
function agg(arm) {
  const rs = all.filter((r) => r.arm === arm && !isGarbage(r));
  const byTask = {};
  let totQ = 0, corQ = 0;
  for (const r of rs) {
    byTask[r.task] = byTask[r.task] || { n: 0, correct: 0, ex: 0 };
    const sc = r.scored !== undefined ? r.scored : r.nQuestions;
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
}

const A = { full: agg("full"), bc: agg("bc") };
const summary = {
  generatedAt: new Date().toISOString(), benchmark: "MemoryAgentBench(磁盘合并)", endpoint,
  nExamples: all.length, garbage, arms: arms.map((a) => A[a]),
};
writeFileSync(join(outDir, "report.json"), JSON.stringify(summary, null, 2));

let md = `# MemoryAgentBench 记忆 QA benchmark 报告(合并)\n\n生成:${summary.generatedAt}\n\n有效例数:full ${A.full.nEx} + bc ${A.bc.nEx}(弃垃圾 full ${garbage.full} + bc ${garbage.bc})\n\nendpoint:${endpoint}\n\n喂法:context 分块增量喂(同会话),两臂同喂法;裁判:${model}@${endpoint}(temp=0,按任务模板)\n\n> 注:MAB context 普遍超 256K 窗口(1-5MB/例)。两臂同喂法,唯一差=压缩策略:full 臂靠 opencode 原生压缩,bc 臂靠 billion-context 压缩——两者差异是本 benchmark 的观察点。\n\n`;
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
for (const [label, f] of rows) md += `| ${label} | ${arms.map((arm) => f(A[arm])).join(" | ")} |\n`;
md += `\n## 按任务 QA 准确率\n\n| 任务 | ${arms.join(" | ")} |\n|---|---|\n`;
for (const t of TASKS) {
  md += `| ${t} | ${arms.map((arm) => { const c = A[arm].byTask[t]; return c ? `${c.correct}/${c.n}` : "-"; }).join(" | ")} |\n`;
}
writeFileSync(join(outDir, "report.md"), md);
console.log(`[merge-mab] 报告已写:${join(outDir, "report.md")}(有效 full ${A.full.nEx}例/${A.full.nQuestions}QA + bc ${A.bc.nEx}例/${A.bc.nQuestions}QA;弃垃圾 ${garbage.full + garbage.bc})`);
console.log(md);