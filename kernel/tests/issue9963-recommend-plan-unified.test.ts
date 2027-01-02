import assert from "node:assert/strict";
import { test } from "node:test";
import { createCore } from "../src/compress.js";
import { DefaultPlanStrategy } from "../src/plan-strategy.js";
import { defaultConfig } from "../src/config.js";
import { createInitialState } from "../src/state.js";
import { assignRefs, emptyRefMap } from "../src/refs.js";
import type { CompressionBlock, CoreMessage } from "../src/types.js";

function msg(id: string, text: string, role: CoreMessage["role"] = "assistant"): CoreMessage {
  return { id, role, contentType: "text", text } as CoreMessage;
}
function blk(id: string, start: number, end: number): CompressionBlock {
  const eff = Array.from({ length: end - start + 1 }, (_, i) => `r${start + i}`);
  return { blockId: id, runId: "run", tier: 1, summary: `summary ${id}`, directMessageIds: eff, effectiveMessageIds: eff, directBlockIds: [], coveredRanges: [{ start, end }], compressedTokens: 100, createdAt: 1, survivedCount: eff.length, generation: 1, active: true };
}
const carrier = (id: string): CoreMessage => ({ id, role: "user", contentType: "text", text: "[Compressed conversation section]\nfolded" } as CoreMessage);

test("#9963 root fix: every recommended range is accepted by the fold plan on the same view", () => {
  const live = Array.from({ length: 12 }, (_, i) => msg(`u${i + 1}`, "x".repeat(400), i % 2 ? "assistant" : "user"));
  const foldView: CoreMessage[] = [...live.slice(0, 12), carrier("acp_summary_b1"), ...Array.from({ length: 30 }, (_, i) => msg(`p${i + 1}`, "y".repeat(400), i % 2 ? "assistant" : "user"))];
  const clientView: CoreMessage[] = [...live.slice(0, 12), msg("client-13", "z".repeat(400), "user"), ...Array.from({ length: 30 }, (_, i) => msg(`p${i + 1}`, "y".repeat(400), i % 2 ? "assistant" : "user"))];
  const state = createInitialState();
  const refs = assignRefs(foldView, { existing: emptyRefMap(), nextIndex: 1 });
  state.messageRefs = refs.map;
  state.blocks = [blk("b1", 1, 12)];
  const core = createCore();
  const cfg = defaultConfig(262144, { preserveRecentMessages: 0, preserveRecentTokens: 0 });
  const res = core.processTurn({ messages: clientView, applyView: foldView, state, config: cfg, tokenCount: 60000, tokenCountSource: "tiktoken" });
  const ranges = res.nudge?.compressibleRanges ?? [];
  assert.ok(ranges.length > 0, "should recommend foldable content after the carrier");
  const plan = new DefaultPlanStrategy();
  for (const r of ranges) {
    const out = plan.plan({ candidates: [r], candidateProtectedRefs: new Set(), messages: foldView, state, config: cfg });
    assert.equal(out.rejected.length, 0, `range ${r.startRef}–${r.endRef} must be plan-accepted on the fold view (no summary-endpoint/mixed); got ${JSON.stringify(out.rejected)} — this is the no-op loop`);
  }
});

test("#9963 root fix: the fold plan rejects a carrier-start range (the door the recommender now shares)", () => {
  const live = Array.from({ length: 12 }, (_, i) => msg(`u${i + 1}`, "x".repeat(400), i % 2 ? "assistant" : "user"));
  const foldView: CoreMessage[] = [...live, carrier("acp_summary_b1"), ...Array.from({ length: 30 }, (_, i) => msg(`p${i + 1}`, "y".repeat(400), i % 2 ? "assistant" : "user"))];
  const state = createInitialState();
  const refs = assignRefs(foldView, { existing: emptyRefMap(), nextIndex: 1 });
  state.messageRefs = refs.map;
  state.blocks = [blk("b1", 1, 12)];
  const plan = new DefaultPlanStrategy();
  const out = plan.plan({ candidates: [{ startRef: "m00013", endRef: "m00019" }], candidateProtectedRefs: new Set(), messages: foldView, state, config: defaultConfig(262144) });
  assert.equal(out.ranges.length, 0);
  assert.ok(out.rejected.some((x) => x.reason === "summary-endpoint"), "carrier-start range must be rejected summary-endpoint");
});
