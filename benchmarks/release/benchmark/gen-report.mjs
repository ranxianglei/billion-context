// gen-report.mjs — 汇总 LME + MAB 两套 benchmark 结果 → 统一报告(report.md + report.html + summary.json)
// 用法:node gen-report.mjs --results ../results --out ../results/UNIFIED
// 读每个数据集 results/<ds>/{full,bc}/*/metrics.json,聚合 full vs bc,出统一对比报告。
// 设计:确定性聚合(不依赖模型);垃圾 run(steps=0 且无输出)自动剔除并标注。
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith("--")) a[argv[i].slice(2)] = argv[++i];
  return a;
}

// 数据集定义:name → {dir, label, kind}
const DATASETS = [
  { key: "lme", dir: "lme-500", label: "LongMemEval-S(记忆问答)", kind: "qa" },
  { key: "mab", dir: "mab-500", label: "MemoryAgentBench(记忆问答)", kind: "qa" },
];

// 读一个数据集所有 metrics.json
function loadMetrics(resultsDir, dsDir) {
  const base = join(resultsDir, dsDir);
  if (!existsSync(base)) return { metrics: [], missing: true };
  const metrics = [];
  for (const arm of ["full", "bc"]) {
    const armDir = join(base, arm);
    if (!existsSync(armDir)) continue;
    for (const qid of readdirSync(armDir)) {
      const mf = join(armDir, qid, "metrics.json");
      if (!existsSync(mf)) continue;
      try { metrics.push(JSON.parse(readFileSync(mf, "utf8"))); } catch { /* 损坏跳过 */ }
    }
  }
  return { metrics, missing: false };
}

// 判断是否垃圾 run:模型压根没被调用(连接拒绝 ECONNREFUSED / argv E2BIG / 超时)→ steps=0 且无输出。
// 关键:不看 judge/grade/correct 是否存在——连接失败 run 也会写 grade=0 / correct=0(审计发现这正是漏判来源),
// 它们没有 sessionID、没触达模型,是基础设施噪声不是「答错」。真·模型失败(mincraft-pro 光想不干 spiral)是 steps≥1,不会被误杀。
function isGarbage(m) {
  if (m.error) return true;
  const steps = m.steps || 0;
  const out = m.tokens?.output || 0;
  if (steps === 0 && out === 0) return true;
  if (!m.sessionID && !m.sessionId) return true; // 没建立会话=没跑成
  return false;
}

// 聚合一个臂
function aggArm(metrics, arm) {
  // judged===false = 已注入已回答但判分未完成(上次崩溃/裁判失败)→ 不算有效样本,等 resume 补判后再聚合
  const rs = metrics.filter((m) => m.arm === arm && !isGarbage(m) && m.judged !== false);
  const garbage = metrics.filter((m) => m.arm === arm && isGarbage(m)).length;
  const n = rs.length;
  const mean = (f) => (n ? Math.round(rs.reduce((s, r) => s + (f(r) || 0), 0) / n) : 0);
  // 正确率:qa 用 correct;judge 有 label;code 用 grade.score
  let correct = 0, scored = 0, scoreSum = 0;
  for (const r of rs) {
    if (r.nQuestions !== undefined) {
      // MAB:每 metrics.json 是一例多题;correct=答对题数、scored=实际判出的题数(调用/裁判失败不计入分母,
      // 旧 metrics 无 scored 字段则退回 nQuestions)→ 按 QA 聚合(审计修:旧版把每例当单题)
      correct += r.correct || 0; scored += r.scored !== undefined ? r.scored : r.nQuestions;
    }
    else if (r.correct !== undefined) { correct += r.correct ? 1 : 0; scored++; }
    else if (r.judge?.label !== undefined) { correct += r.judge.label ? 1 : 0; scored++; }
    else if (r.grade?.score !== undefined) { scoreSum += r.grade.score; scored++; }
  }
  return {
    arm, n, garbage,
    accuracy: scored ? +((correct / scored) * 100).toFixed(1) : null,
    correct, scored,
    avgGradeScore: scored && correct === 0 ? +(scoreSum / scored).toFixed(3) : null,
    meanSteps: mean((r) => r.steps),
    meanCtx: mean((r) => r.contextInput),
    meanCacheRead: mean((r) => r.tokens?.cacheRead),
    meanOutput: mean((r) => r.tokens?.output),
    meanWallMs: mean((r) => r.wallClockMs),
    meanTotalTokens: mean((r) => r.totalTokens),
  };
}

function buildReport(resultsDir) {
  const generatedAt = new Date().toISOString();
  const sections = [];
  let anyData = false;
  const summaryRows = [];

  for (const ds of DATASETS) {
    const { metrics, missing } = loadMetrics(resultsDir, ds.dir);
    if (missing || metrics.length === 0) {
      sections.push(`## ${ds.label}\n\n_尚未跑或无数据_(目录 results/${ds.dir})\n`);
      summaryRows.push({ ds: ds.label, full: "—", bc: "—", note: "未跑" });
      continue;
    }
    anyData = true;
    const full = aggArm(metrics, "full");
    const bc = aggArm(metrics, "bc");
    const fmt = (a, f) => (a ? f(a) : "—");
    sections.push(`## ${ds.label}

| 指标 | full(不用) | bc(用) |
|---|---|---|
| 有效样本 | ${full.n}(弃垃圾 ${full.garbage}) | ${bc.n}(弃垃圾 ${bc.garbage}) |
| 准确率 | ${full.accuracy !== null ? full.accuracy + "% (" + full.correct + "/" + full.scored + ")" : "—"} | ${bc.accuracy !== null ? bc.accuracy + "% (" + bc.correct + "/" + bc.scored + ")" : "—"} |
${full.avgGradeScore !== null || bc.avgGradeScore !== null ? `| 平均得分 | ${full.avgGradeScore ?? "—"} | ${bc.avgGradeScore ?? "—"} |\n` : ""}| 平均步骤 | ${full.meanSteps} | ${bc.meanSteps} |
| 平均上下文 tokens | ${full.meanCtx} | ${bc.meanCtx} |
| 平均缓存命中 | ${full.meanCacheRead} | ${bc.meanCacheRead} |
| 平均输出 tokens | ${full.meanOutput} | ${bc.meanOutput} |
| 平均总 tokens | ${full.meanTotalTokens} | ${bc.meanTotalTokens} |
| 平均耗时 | ${(full.meanWallMs / 1000).toFixed(1)}s | ${(bc.meanWallMs / 1000).toFixed(1)}s |
`);
    summaryRows.push({
      ds: ds.label,
      full: full.accuracy !== null ? `${full.accuracy}%` : (full.avgGradeScore ?? "—"),
      bc: bc.accuracy !== null ? `${bc.accuracy}%` : (bc.avgGradeScore ?? "—"),
      note: `full ${full.n} / bc ${bc.n}`,
    });
  }

  // 统一汇总
  let summary = `# billion-context benchmark 统一报告\n\n生成:${generatedAt}\n\n`;
  summary += `> A/B 对比:同模型(qwen4-35b-a3b)、同任务、同判分器,唯一变量 = 带不带 billion-context(plugin)。\n> 垃圾 run(steps=0 且无输出,超时/争用废数据)已自动剔除。\n\n`;
  summary += `## 总览\n\n| 数据集 | full | bc | 样本 |\n|---|---|---|---|\n`;
  for (const r of summaryRows) summary += `| ${r.ds} | ${r.full} | ${r.bc} | ${r.note} |\n`;
  summary += "\n";
  if (anyData) summary += sections.join("\n");
  else summary += "_两套数据集均无数据。先跑 run-all.sh。_\n";

  return { summary, generatedAt, summaryRows };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const resultsDir = resolve(args.results || join(__dirname, "..", "results"));
  const outDir = resolve(args.out || join(resultsDir, "UNIFIED"));
  mkdirSync(outDir, { recursive: true });
  const { summary, generatedAt, summaryRows } = buildReport(resultsDir);
  writeFileSync(join(outDir, "report.md"), summary);

  // HTML 报告页(简单样式,可浏览器打开)
  const html = `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>billion-context benchmark</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:900px;margin:40px auto;padding:0 20px;color:#222;line-height:1.6}
h1{border-bottom:2px solid #0969da;padding-bottom:8px}h2{margin-top:32px;color:#0969da}
table{border-collapse:collapse;width:100%;margin:12px 0}th,td{border:1px solid #d0d7de;padding:6px 12px;text-align:left}
th{background:#f6f8fa}tr:nth-child(even){background:#fafbfc}blockquote{border-left:4px solid #0969da;margin:16px 0;padding:8px 16px;background:#f6f8fa;color:#57606a}
code{background:#f6f8fa;padding:2px 6px;border-radius:3px}</style></head><body>
${summary.replace(/^# (.+)$/gm, "<h1>$1</h1>").replace(/^## (.+)$/gm, "<h2>$1</h2>").replace(/^> (.+)$/gm, "<blockquote>$1</blockquote>").replace(/\|(.+)\|\n\|[-| ]+\|\n((\|.+\|\n?)+)/g, (m, head, body) => {
    const th = "<tr>" + head.split("|").filter(Boolean).map((c) => `<th>${c.trim()}</th>`).join("") + "</tr>";
    const trs = body.trim().split("\n").map((row) => "<tr>" + row.split("|").filter(Boolean).map((c) => `<td>${c.trim()}</td>`).join("") + "</tr>").join("");
    return `<table>${th}${trs}</table>`;
  })}
</body></html>`;
  writeFileSync(join(outDir, "report.html"), html);

  // 机器可读汇总(发版对比/归档用):每数据集双臂的关键指标
  const machine = { generatedAt, datasets: [] };
  for (const ds of DATASETS) {
    const { metrics, missing } = loadMetrics(resultsDir, ds.dir);
    if (missing || metrics.length === 0) { machine.datasets.push({ ds: ds.key, label: ds.label, ran: false }); continue; }
    const full = aggArm(metrics, "full");
    const bc = aggArm(metrics, "bc");
    machine.datasets.push({ ds: ds.key, label: ds.label, ran: true, full, bc });
  }
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(machine, null, 2) + "\n");

  console.log(`[gen-report] 报告已写:${join(outDir, "report.md")} + report.html + summary.json`);
  console.log(summary);
}

main();