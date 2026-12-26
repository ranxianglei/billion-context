// lib/metrics.mjs — 解析 `opencode run --format json` 的 JSONL,产出 benchmark 指标。
//
// JSONL 每行一个事件;关键事件 step_finish 带 { cost, tokens:{input,output,reasoning,cache:{read,write}} }。
//
// ⚠ token 语义(实测确认,2026-12-07):opencode 的 tokens.input = 未缓存的 prompt tokens,
//   tokens.cache.read = 缓存命中的 prompt tokens。**模型实际处理的总上下文 = input + cache.read**。
//   (sglang 原生 prompt_tokens=总量、cached_tokens=子集;opencode 把 prompt 拆成 非缓存input + 缓存read。)
//   冷跑:input=7060 cache.read=0;热跑(同 prompt):input=788 cache.read=6272;总上下文恒=7060。
//   所以"花费/上下文"必须用 contextInput = input + cache.read,不能用裸 input(否则热跑严重低估)。
//
// 四指标来源:
//   调用步骤 = step_finish 事件数(agent 轮数)
//   耗时     = harness 量的 wall-clock(另存 per-event 时间戳备用)
//   花费     = token 用量(本地模型 opencode cost=0,故以 token 计;contextInput=总 prompt 上下文,压缩主攻这个)
//   质量     = 判分器(另算)
import fs from "node:fs";

export function parseJsonl(text) {
  const events = [];
  for (const line of String(text).split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      events.push(JSON.parse(t));
    } catch {
      /* 忽略非 JSON 行(进度日志等) */
    }
  }
  return events;
}

export function extractMetrics(events, { wallClockMs } = {}) {
  let steps = 0;
  let sessionID = null;
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let cost = 0;
  let finalText = "";
  const eventTypes = {};
  const toolCalls = [];

  for (const ev of events) {
    if (ev.sessionID && !sessionID) sessionID = ev.sessionID;
    const part = ev.part || {};
    const type = ev.type || part.type || "?";
    eventTypes[type] = (eventTypes[type] || 0) + 1;

    if (type === "step_finish" || type === "step-finish") {
      steps++;
      const tk = part.tokens || {};
      tokens.input += tk.input || 0;
      tokens.output += tk.output || 0;
      tokens.reasoning += tk.reasoning || 0;
      tokens.cacheRead += (tk.cache && tk.cache.read) || 0;
      tokens.cacheWrite += (tk.cache && tk.cache.write) || 0;
      cost += part.cost || 0;
    }
    if (type === "text" && part.text) finalText += part.text;
    // 工具调用(不同版本事件名可能不同,宽松匹配)
    if (/tool/i.test(type)) toolCalls.push(part.tool || part.name || type);
  }

  // 模型实际处理的总 prompt 上下文 = 非缓存 input + 缓存命中 cache.read(压缩主攻这个)。
  // 总 tokens = 总 prompt 上下文 + 输出(本地模型花费的算力代理)。
  const contextInput = tokens.input + tokens.cacheRead;
  return {
    steps,
    sessionID,
    tokens,
    contextInput,
    totalTokens: contextInput + tokens.output,
    cost,
    wallClockMs: wallClockMs ?? null,
    toolCallCount: toolCalls.length,
    eventTypes,
    finalText: finalText.slice(0, 4000),
  };
}