#!/usr/bin/env node
// merge-lme-report.mjs — 从磁盘上所有 per-question metrics.json 合并出统一报告。
// 用途:run-lme.mjs 用 --shard k/n 分片并行跑(每片只写自己的 metrics.json + 各自 partial report),
//       全片跑完后用本脚本读 outDir/{arm}/{qid}/metrics.json 合并出权威 report.json/report.md。
// 用法:node merge-lme-report.mjs --out results/lme-500 [--endpoint http://127.0.0.1:8399]
import { readFileSync, writeFileSync, existsSync, readdirSync } from "fs";
import { join } from "path";

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith("--")) { const k = t.slice(2); a[k] = (k === "out" || k === "endpoint" || k === "model") ? argv[++i] : true; }
    else a._.push(t);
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

const args = parseArgs(process.argv.slice(2));
loadEnv(join(import.meta.dirname, ".env"));
const outDir = args.out || join(import.meta.dirname, "results", "lme");
const endpoint = args.endpoint || process.env.BENCH_MODEL_ENDPOINT || "http://127.0.0.1:8399";
const arms = ["full", "bc"];

// 读所有 metrics.json
// 口径与 gen-report.mjs 对齐:垃圾 run(steps=0 且无输出/无会话)与未判分(judged===false)不计入。
function isGarbage(m) {
  if (m.error) return true;
  const steps = m.steps || 0;
  const out = m.tokens?.output || 0;
  if (steps === 0 && out === 0) return true;
  if (!m.sessionID && !m.sessionId) return true;
  return false;
}
const results = [];
const missing = [];
let skippedGarbage = 0, skippedUnjudged = 0;
for (const arm of arms) {
  const armDir = join(outDir, arm);
  if (!existsSync(armDir)) { missing.push(`${arm} (目录不存在)`); continue; }
  for (const qid of readdirSync(armDir)) {
    const mf = join(armDir, qid, "metrics.json");
    if (!existsSync(mf)) continue;
    try {
      const m = JSON.parse(readFileSync(mf, "utf8"));
      if (isGarbage(m)) { skippedGarbage++; continue; }
      if (m.judged === false) { skippedUnjudged++; continue; } // 判分未完成,不计入(等 resume 补判)
      results.push(m);
    } catch { /* skip bad */ }
  }
}
if (skippedGarbage || skippedUnjudged) console.log(`[merge] 跳过:垃圾 ${skippedGarbage}、未判分 ${skippedUnjudged}`);
if (results.length === 0) { console.error(`[merge] ${outDir} 下没有 metrics.json,先跑 run-lme.mjs`); process.exit(1); }

// 聚合(与 run-lme.mjs agg 一致)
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
    meanCacheRead: mean((r) => r.tokens?.cacheRead ?? 0), meanOutput: mean((r) => r.tokens?.output ?? 0),
    meanWallMs: mean((r) => r.wallClockMs), meanTotalTokens: mean((r) => r.totalTokens),
  };
};
const summary = { generatedAt: new Date().toISOString(), source: outDir, nResults: results.length, arms: arms.map(agg) };
writeFileSync(join(outDir, "report.json"), JSON.stringify(summary, null, 2));

let md = `# LongMemEval 记忆 QA benchmark 报告(合并)\n\n生成:${summary.generatedAt}\n\n结果数:${results.length}(full ${agg("full").n} + bc ${agg("bc").n})\n\nendpoint:${endpoint}\n\n喂法:批处理增量喂(同会话),两臂同喂法;裁判:qwen4-35b-a3b@${endpoint}(temp=0,复刻官方 anscheck)\n\n`;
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
for (const [label, f] of rows) md += `| ${label} | ${arms.map((arm) => f(summary.arms.find((x) => x.arm === arm))).join(" | ")} |\n`;
md += `\n## 按题型准确率\n\n| 题型 | ${arms.join(" | ")} |\n|---|---|\n`;
const types = [...new Set(results.filter((r) => !r.error).map((r) => r.type))].sort();
for (const t of types) {
  md += `| ${t} | ${arms.map((arm) => { const a = summary.arms.find((x) => x.arm === arm); const c = a?.byType[t]; return c ? `${c.correct}/${c.n}` : "-"; }).join(" | ")} |\n`;
}
writeFileSync(join(outDir, "report.md"), md);
console.log(`[merge] 报告已写:${join(outDir, "report.md")}(结果数 ${results.length})`);
console.log(md);