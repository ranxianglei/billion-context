// lib/report.mjs — 汇总多臂多 run 的指标,出对比表。
//
// 四指标:质量(判分器 score/total)、耗时(wallClockMs)、调用步骤(steps)、花费(tokens)。
// 每臂多 run 时:质量取通过次数,耗时/步骤/tokens 取均值(并标注极差看稳定性)。
export function summarize(results) {
  const byArm = {};
  for (const m of results) {
    if (m.error) {
      (byArm[m.arm] ||= { errors: [] }).errors.push(m.error);
      continue;
    }
    (byArm[m.arm] ||= { runs: [] }).runs.push(m);
  }
  const out = {};
  for (const [arm, g] of Object.entries(byArm)) {
    const runs = g.runs || [];
    if (!runs.length) {
      out[arm] = { error: (g.errors || []).join("; ") };
      continue;
    }
    const mean = (f) => runs.reduce((s, m) => s + f(m), 0) / runs.length;
    // graded = 判分器真正跑过的 run(有数值 score)。空跑/光想不干(total=0)也计入,score=0 是真实失败。
    const graded = runs.filter((m) => m.grade && typeof m.grade.score === "number");
    // 单 run 通过率:passed/total(total=0 即没产出代码 → 0)。不能用 score/total(score 已归一化)。
    const runRate = (m) => {
      const g = m.grade;
      return g.total > 0 ? (g.passed || 0) / g.total : 0;
    };
    out[arm] = {
      runs: runs.length,
      quality: graded.length
        ? {
            passRate: graded.reduce((s, m) => s + runRate(m), 0) / graded.length,
            fullPass: graded.filter((m) => m.grade.total > 0 && (m.grade.passed || 0) >= m.grade.total).length,
            // 完成 = 判分器真跑起了断言(产出可编译代码,total>0)。区别于 fullPass(满分)。
            // 部分得分任务(如 mincraft-pro 78 断言)很难满分,用「完成」表示「真把任务干出可判分产物」。
            completed: graded.filter((m) => m.grade.total > 0).length,
            graded: graded.length,
            // 每个 run 的归一化得分(看稳定性/方差用)
            runScores: graded.map((m) => +(m.grade.score || 0).toFixed(3)),
          }
        : null,
      wallClockMs: mean((m) => m.wallClockMs || 0),
      steps: mean((m) => m.steps || 0),
      contextInput: mean((m) => m.contextInput || 0),
      tokensCacheRead: mean((m) => (m.tokens && m.tokens.cacheRead) || 0),
      tokensOutput: mean((m) => (m.tokens && m.tokens.output) || 0),
      totalTokens: mean((m) => m.totalTokens || 0),
      toolCalls: mean((m) => m.toolCallCount || 0),
      errors: g.errors || [],
    };
  }
  return out;
}

export function compare(results) {
  const s = summarize(results);
  const arms = Object.keys(s);
  const rows = [];
  const fmt = (n, d = 1) => (typeof n === "number" ? n.toFixed(d) : "—");
  const lines = ["| 指标 | " + arms.join(" | ") + " |", "|---|" + arms.map(() => "---|").join("")];
  const get = (arm, f) => (s[arm] && s[arm][f] != null ? f(s[arm]) : "—");

  const q = (arm) => (s[arm]?.quality ? `${fmt(s[arm].quality.passRate * 100, 0)}% (${s[arm].quality.completed}/${s[arm].quality.graded} 完成)` : "—");
  lines.push(`| 质量(断言通过率 / 完成 run 数) | ${arms.map((a) => q(a)).join(" | ")} |`);
  lines.push(`| 耗时(秒) | ${arms.map((a) => fmt((s[a]?.wallClockMs || 0) / 1000, 1)).join(" | ")} |`);
  lines.push(`| 调用步骤 | ${arms.map((a) => fmt(s[a]?.steps, 1)).join(" | ")} |`);
  lines.push(`| 上下文 tokens(模型处理总 prompt) | ${arms.map((a) => fmt(s[a]?.contextInput, 0)).join(" | ")} |`);
  lines.push(`| 其中缓存命中 | ${arms.map((a) => fmt(s[a]?.tokensCacheRead, 0)).join(" | ")} |`);
  lines.push(`| 输出 tokens | ${arms.map((a) => fmt(s[a]?.tokensOutput, 0)).join(" | ")} |`);
  lines.push(`| 总 tokens(花费) | ${arms.map((a) => fmt(s[a]?.totalTokens, 0)).join(" | ")} |`);
  lines.push(`| 工具调用 | ${arms.map((a) => fmt(s[a]?.toolCalls, 1)).join(" | ")} |`);

  const text = lines.join("\n");
  return { text, summary: s };
}