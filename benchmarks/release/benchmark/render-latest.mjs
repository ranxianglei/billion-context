#!/usr/bin/env node
// render-latest.mjs — 从 reports/runs/ 全量重渲染 LATEST.md(幂等,数据源是各 runs/<label>/)。
//
// 用法: node render-latest.mjs [--reports <reports-dir>]
//   --reports 默认 = 本脚本所在 benchmark/ 的上级目录下的 reports/(即 benchmarks/release/reports/)。
//
// LATEST.md 格式:最新在上;每条 = label + 元数据 + LME/MAB 双臂准确率 + 与上一次(更早那条)的差值。
// 差值可比性:两次跑的 n/model/endpoint 不一致时标注「仅供参考」。
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
let reportsDir = join(HERE, "..", "reports");
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--reports") reportsDir = argv[++i];
  else { console.error(`未知参数: ${argv[i]}`); process.exit(2); }
}

const runsDir = join(reportsDir, "runs");
if (!existsSync(runsDir)) { console.error(`找不到 ${runsDir}`); process.exit(1); }

// 收集每次跑批的 (label, meta, summary)
const runs = [];
for (const label of readdirSync(runsDir)) {
  const dir = join(runsDir, label);
  const metaPath = join(dir, "meta.json");
  const sumPath = join(dir, "summary.json");
  if (!existsSync(metaPath) || !existsSync(sumPath)) continue; // 不完整的跳过
  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    const summary = JSON.parse(readFileSync(sumPath, "utf8"));
    runs.push({ label, meta, summary });
  } catch (e) { console.error(`跳过 ${label}(解析失败: ${e.message})`); }
}

// 按时间戳降序(最新在前);同时间戳退回 label 降序,保证确定性(不依赖 readdir 顺序)
runs.sort((a, b) => {
  const ta = a.meta.timestamp || a.label;
  const tb = b.meta.timestamp || b.label;
  if (tb !== ta) return tb < ta ? -1 : 1;
  return a.label < b.label ? 1 : a.label > b.label ? -1 : 0;
});

function armStr(summary, ds, arm) {
  const d = summary.datasets?.find((x) => x.ds === ds);
  if (!d || !d.ran) return "—";
  const a = d[arm];
  if (!a || a.accuracy === null || a.accuracy === undefined) return "—";
  return `${a.accuracy}% (${a.correct}/${a.scored})`;
}

function acc(summary, ds, arm) {
  const d = summary.datasets?.find((x) => x.ds === ds);
  const a = d?.[arm];
  return a && a.accuracy !== null && a.accuracy !== undefined ? a.accuracy : null;
}

// 差值:cur 与 prev(prev 是更早的一条)
function diffLines(cur, prev) {
  if (!prev) return "无(首次记录)";
  const lines = [];
  const warns = [];
  const cm = cur.meta || {}, pm = prev.meta || {};
  if (cm.n !== pm.n) warns.push(`n ${pm.n}→${cm.n}`);
  if (cm.model !== pm.model) warns.push(`model ${pm.model}→${cm.model}`);
  if (cm.endpoint !== pm.endpoint) warns.push("endpoint 变化");
  if (warns.length) lines.push(`⚠️ 与上次参数不同(${warns.join(", ")}),差值仅供参考`);
  let any = false;
  for (const ds of ["lme", "mab"]) {
    for (const arm of ["full", "bc"]) {
      const c = acc(cur.summary, ds, arm);
      const p = acc(prev.summary, ds, arm);
      if (c === null || p === null) continue;
      any = true;
      const d = +(c - p).toFixed(1);
      if (d === 0) lines.push(`${ds}/${arm}: 持平 ${c}%`);
      else lines.push(`${ds}/${arm}: ${d > 0 ? "+" : ""}${d} 分(${p}% → ${c}%)`);
    }
  }
  if (!any && lines.length === 0) lines.push("(无可对比指标)");
  return lines.join(";");
}

let out = "# billion-context 发版 benchmark 历史记录\n\n(最新在上;由 publish-report.sh 从 runs/ 全量重渲染,勿手改)\n\n";
for (let i = 0; i < runs.length; i++) {
  const { label, meta, summary } = runs[i];
  const prev = runs[i + 1]; // 更早的一条
  out += `## ${label}(${meta.timestamp || label})\n\n`;
  out += `- billion-context: **${meta.bili_version || "?"}**(image ${meta.image_id || "?"})\n`;
  out += `- 模型: ${meta.model || "?"} @ ${meta.endpoint || "?"}\n`;
  out += `- 规模: n=${meta.n ?? "?"} shards=${meta.shards ?? "?"} datasets=${meta.datasets || "?"}\n`;
  out += `- LME full: ${armStr(summary, "lme", "full")} | LME bc: ${armStr(summary, "lme", "bc")}\n`;
  out += `- MAB full: ${armStr(summary, "mab", "full")} | MAB bc: ${armStr(summary, "mab", "bc")}\n`;
  out += `- 与上次差值: ${diffLines(runs[i], prev)}\n`;
  out += `- 报告: reports/runs/${label}/report.md\n\n`;
}

const outPath = join(reportsDir, "LATEST.md");
writeFileSync(outPath, out);
console.log(`已渲染 ${outPath}(${runs.length} 条记录)`);