import { test } from "node:test";
import assert from "node:assert/strict";
import { TurnStrategy } from "../src/turn-strategy.js";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { prune, isRenderedSummaryMessage, isSummaryMessageId } from "../src/prune.js";
import { classifyTurnMessages } from "../src/turn-anchors.js";
import { defaultCountTokens } from "../src/tokenize.js";
import type { Config, CoreMessage } from "../src/types.js";

function config(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: { maxContextLimitPct: 0.55, minContextLimitPct: 0.45, frequency: 5, iterationThreshold: 15, force: "soft", growthRatio: 0.05 },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    ...overrides,
  } as Config;
}
function msg(id: string, text: string, role: CoreMessage["role"] = "user"): CoreMessage {
  return { id, role, contentType: "text", text };
}
function assignAll(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return state;
}
function fiveTurns(): CoreMessage[] {
  const out: CoreMessage[] = [];
  for (let i = 1; i <= 5; i++) {
    out.push(msg(`u${i}`, `question ${i} ${"x".repeat(120)}`));
    out.push(msg(`a${i}`, `answer ${i} ${"y".repeat(120)}`, "assistant"));
  }
  return out;
}
function fold(messages: CoreMessage[], state: ReturnType<typeof assignAll>, ranges: { startRef: string; endRef: string }[]) {
  const core = createCore();
  return core.applyCompression({
    ranges: ranges.map((r) => ({ startRef: r.startRef, endRef: r.endRef, summary: "recap " + "s".repeat(40), topic: "t" })),
    messages, state, config: config({ turnAligned: true }),
  });
}

test("Bug A: the fold carrier is a USER message, detected as a summary, never a turn anchor", () => {
  const messages = fiveTurns();
  const state = assignAll(messages);
  const result = fold(messages, state, [{ startRef: "m00001", endRef: "m00008" }]);
  assert.equal(result.result.errors.length, 0);
  const pruned = prune(messages, result.state);
  const carrier = pruned.find((m) => isSummaryMessageId(m.id));
  assert.ok(carrier, "a summary carrier must be present after the fold");
  assert.equal(carrier!.role, "user", "carrier must be user-role (protocol-safe), not system");
  assert.ok(isRenderedSummaryMessage(carrier!), "user-role carrier still detected as a rendered summary");
  const { anchors } = classifyTurnMessages(pruned, result.state, new Set());
  assert.ok(!anchors.has(carrier!.id), "carrier must never be a turn anchor");
});

test("Bug B: turn fold protects the ACTIVE (last) user turn anchor; completed anchors still fold (#9753)", () => {
  const messages = fiveTurns();
  const state = assignAll(messages);
  const strategy = new TurnStrategy();
  const proposal = strategy.propose({
    view: { messages, blocks: [] }, state,
    config: config({ turnAligned: true }), countTokens: defaultCountTokens,
  });
  assert.ok(proposal.ranges.length >= 1, "need a recommended range");
  const result = fold(messages, state, proposal.ranges.map((r) => ({ startRef: r.startRef, endRef: r.endRef })));
  assert.equal(result.result.errors.length, 0, "fold must not error");
  const block = result.state.blocks.find((b) => b.active);
  const covered = block?.effectiveMessageIds ?? [];
  for (const id of ["u1", "u2", "u3", "u4"]) {
    assert.ok(covered.includes(id), `completed anchor ${id} should fold (#9753)`);
  }
  assert.ok(!covered.includes("u5"), "the ACTIVE last user turn anchor u5 must NOT be folded (Bug B)");
  const pruned = prune(messages, result.state);
  assert.ok(pruned.some((m) => m.id === "u5"), "the active user request u5 must remain in the pruned view");
});
