// #9800 — the plan stage's endpoint-shape guards + the #9800 ruling on
// block/consumption protection. Per the #9800 ruling (user 2026-12-31), the
// compress-call (summary carrier) and block-consumption protection lives at the
// EXECUTOR, not here: a raw range that re-overlaps an active block or covers a
// carrier PASSES THROUGH the plan and folds there — the executor's re-fold keeps
// the overlapped same-tier block active (overlapping coexistence), and the F3
// backstop skips the block's compress carrier. The plan keeps ONLY the two
// endpoint-shape guards the executor cannot disambiguate on its own:
//   - summary-endpoint: an endpoint resolves to a rendered acp_summary_bN node.
//   - mixed-endpoints: one message ref + one block ref (ambiguous index span).
// The pass-through tests below are regression-guards: they lock in that ruling,
// so re-introducing a plan-level block/consumer exclusion turns them red.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { DefaultPlanStrategy } from "../src/plan-strategy.js";
import type {
  CompressionBlock,
  CompressionState,
  CoreMessage,
} from "../src/types.js";

function textMsg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function block(
  blockId: string,
  tier: CompressionBlock["tier"],
  directMessageIds: string[],
  startRef: string,
  endRef: string,
): CompressionBlock {
  return {
    blockId,
    runId: blockId,
    tier,
    summary: "x".repeat(40),
    directMessageIds,
    effectiveMessageIds: [...directMessageIds],
    directBlockIds: [],
    compressedTokens: 100,
    createdAt: 0,
    survivedCount: 0,
    generation: { kind: "single" },
    active: true,
    startRef,
    endRef,
  };
}

function stateWith(
  messages: CoreMessage[],
  blocks: CompressionBlock[],
): CompressionState {
  const state = createInitialState();
  const byRaw: Record<string, string> = {};
  messages.forEach((m, i) => {
    byRaw[m.id] = "m" + String(i + 1).padStart(5, "0");
  });
  state.messageRefs = {
    byRaw,
    byRef: Object.fromEntries(
      Object.entries(byRaw).map(([rawId, ref]) => [ref, rawId]),
    ),
  };
  state.blocks = blocks;
  return state;
}

const plan = new DefaultPlanStrategy();

test("a raw message-ref range overlapping an active block passes through the plan (#9800 ruling: executor re-fold keeps the block active)", () => {
  // m00001 fresh, m00002..m00004 in an active tier-1 block, m00005..m00006 fresh.
  // #9800 ruling: block-consumption protection lives at the EXECUTOR — the
  // re-fold keeps the overlapped block active (coverage may coexist) — so the
  // plan does NOT drop this range; it folds the range's cells and leaves the
  // block in place. Dropping it wholesale here is what caused the A2/A3 stub
  // regression (the new content was dropped too).
  const messages = [
    textMsg("a1", "fresh"),
    textMsg("b1", "block"),
    textMsg("b2", "block"),
    textMsg("b3", "block"),
    textMsg("c1", "fresh"),
    textMsg("c2", "fresh"),
  ];
  const blocks = [block("blk1", 1, ["b1", "b2", "b3"], "m00002", "m00004")];
  const state = stateWith(messages, blocks);
  const result = plan.plan({
    candidates: [{ startRef: "m00002", endRef: "m00005" }], // overlaps m00002..m00004
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 1, "overlapping raw range passes through the plan");
  assert.equal(result.rejected.length, 0, "no plan-level rejection");
});

test("a raw message-ref range over fresh messages (no block overlap) is kept", () => {
  // m00001..m00002 in an active tier-1 block, m00003..m00004 fresh.
  const messages = [
    textMsg("a1", "block"),
    textMsg("a2", "block"),
    textMsg("c1", "fresh"),
    textMsg("c2", "fresh"),
  ];
  const blocks = [block("blk1", 1, ["a1", "a2"], "m00001", "m00002")];
  const state = stateWith(messages, blocks);
  const result = plan.plan({
    candidates: [{ startRef: "m00003", endRef: "m00004" }], // fresh, no overlap
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 1, "fresh range must be kept");
  assert.equal(result.ranges[0].startRef, "m00003");
  assert.equal(result.ranges[0].endRef, "m00004");
});

test("a block-id (distillation) range is never excluded even if it spans blocks", () => {
  const messages = [textMsg("a1", "x"), textMsg("a2", "x")];
  const blocks = [block("blk1", 1, ["a1", "a2"], "m00001", "m00002")];
  const state = stateWith(messages, blocks);
  const result = plan.plan({
    candidates: [{ startRef: "b1", endRef: "b2" }], // block refs = distillation
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 1, "block-id distillation range is kept");
});

test("multiple candidates: all pass through the plan now (#9800 ruling)", () => {
  const messages = [
    textMsg("a1", "block"), // m00001
    textMsg("a2", "block"), // m00002
    textMsg("c1", "fresh"), // m00003
    textMsg("c2", "fresh"), // m00004
    textMsg("d1", "fresh"), // m00005
    textMsg("d2", "fresh"), // m00006
  ];
  const blocks = [block("blk1", 1, ["a1", "a2"], "m00001", "m00002")];
  const state = stateWith(messages, blocks);
  const result = plan.plan({
    candidates: [
      { startRef: "m00001", endRef: "m00002" }, // overlaps block -> passes through (executor re-fold)
      { startRef: "m00003", endRef: "m00004" }, // fresh -> kept
      { startRef: "m00005", endRef: "m00006" }, // fresh -> kept
    ],
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 3, "every candidate passes through the plan");
  assert.deepEqual(
    result.ranges.map((r) => r.startRef),
    ["m00001", "m00003", "m00005"],
  );
  assert.equal(result.rejected.length, 0, "no plan-level rejection");
});

// #9800 carrier protection moved to the EXECUTOR (F3 backstop). The plan used to
// force-exclude a raw range that covered an active block's summary carrier; per
// the ruling it now passes the range through and the executor skips the carrier
// (the block's only in-flow summary stays visible). This is a regression-guard:
// re-adding a plan-level carrier exclusion turns it red.
test("a raw range covering an active block's summary carrier passes through the plan (#9800 ruling: executor F3 backstop skips the carrier)", () => {
  // blk1 covers m00001..m00002 (a1,a2); its carrier exchange (toolCallId tc1)
  // is m00003/m00004; m00005..m00006 are fresh.
  const messages: CoreMessage[] = [
    textMsg("a1", "block"), // m00001
    textMsg("a2", "block"), // m00002
    { id: "carrierCall", role: "assistant", contentType: "tool-call", text: "the summary", toolCallId: "tc1" }, // m00003
    { id: "carrierResult", role: "tool", contentType: "tool-result", text: "ok", toolCallId: "tc1" }, // m00004
    textMsg("c1", "fresh"), // m00005
    textMsg("c2", "fresh"), // m00006
  ];
  const blocks: CompressionBlock[] = [
    { ...block("blk1", 1, ["a1", "a2"], "m00001", "m00002"), compressCallId: "tc1" },
  ];
  const state = stateWith(messages, blocks);
  // Range over the carrier exchange only — does NOT overlap the block span
  // (m00001..m00002). The plan passes it through; the executor's F3 backstop
  // skips the carrier so the summary survives in the flow table.
  const result = plan.plan({
    candidates: [{ startRef: "m00003", endRef: "m00004" }],
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 1, "range covering a carrier passes through the plan");
  assert.equal(result.rejected.length, 0, "no plan-level rejection");
});

test("a raw range after an active carrier (fresh only) is kept (#9800 carrier half)", () => {
  const messages: CoreMessage[] = [
    textMsg("a1", "block"), // m00001
    textMsg("a2", "block"), // m00002
    { id: "carrierCall", role: "assistant", contentType: "tool-call", text: "the summary", toolCallId: "tc1" }, // m00003
    { id: "carrierResult", role: "tool", contentType: "tool-result", text: "ok", toolCallId: "tc1" }, // m00004
    textMsg("c1", "fresh"), // m00005
    textMsg("c2", "fresh"), // m00006
  ];
  const blocks: CompressionBlock[] = [
    { ...block("blk1", 1, ["a1", "a2"], "m00001", "m00002"), compressCallId: "tc1" },
  ];
  const state = stateWith(messages, blocks);
  // Fresh range entirely after the carrier — must be kept.
  const result = plan.plan({
    candidates: [{ startRef: "m00005", endRef: "m00006" }],
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 1, "fresh range after the carrier must be kept");
  assert.equal(result.ranges[0].startRef, "m00005");
  assert.equal(result.ranges[0].endRef, "m00006");
});

// #9800 reversed endpoints: the executor's resolveBoundaries swaps reversed refs
// (boundaries.ts) and normalizes case, so a reversed range folds the same cells
// a forward range would. The plan no longer pre-normalizes / pre-excludes; it
// passes the range through and the executor handles the order. Regression-guard.
test("a reversed range passes through the plan (#9800 ruling: executor normalizes endpoint order)", () => {
  // Same fixture as the carrier-half test: blk1 spans m00001..m00002, its carrier
  // exchange (tc1) is m00003/m00004, m00005..m00006 are fresh.
  const messages: CoreMessage[] = [
    textMsg("a1", "block"), // m00001
    textMsg("a2", "block"), // m00002
    { id: "carrierCall", role: "assistant", contentType: "tool-call", text: "the summary", toolCallId: "tc1" }, // m00003
    { id: "carrierResult", role: "tool", contentType: "tool-result", text: "ok", toolCallId: "tc1" }, // m00004
    textMsg("c1", "fresh"), // m00005
    textMsg("c2", "fresh"), // m00006
  ];
  const blocks: CompressionBlock[] = [
    { ...block("blk1", 1, ["a1", "a2"], "m00001", "m00002"), compressCallId: "tc1" },
  ];
  const state = stateWith(messages, blocks);
  // Reversed range m00006..m00003 (startRef > endRef). The executor normalizes it
  // to [m00003, m00006] and its F3 backstop skips the carrier; the plan passes it
  // through untouched.
  const result = plan.plan({
    candidates: [{ startRef: "m00006", endRef: "m00003" }],
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 1, "reversed range passes through the plan");
  assert.equal(result.rejected.length, 0, "no plan-level rejection");
});

// #9800 (summary-node door review): a rendered-summary node (acp_summary_bN) is a
// system/text message whose ref sits OUTSIDE its block's recorded span. A range
// starting at it slips past the span-overlap and carrier logic, but the
// executor's index-based nesting (blockVisibleInRange) still consumes the block,
// deleting the summary with zero errors. The plan must reject any range whose
// endpoint is a rendered-summary node (the recommender never proposes one).
test("a range starting at a rendered summary node is excluded (#9800 summary-node door)", () => {
  const messages: CoreMessage[] = [
    textMsg("a1", "block"), // m00001
    textMsg("a2", "block"), // m00002
    { id: "acp_summary_blk1", role: "system", contentType: "text", text: "summary" }, // m00003
    textMsg("c1", "fresh"), // m00004
    textMsg("c2", "fresh"), // m00005
  ];
  const blocks: CompressionBlock[] = [block("blk1", 1, ["a1", "a2"], "m00001", "m00002")];
  const state = stateWith(messages, blocks);
  const result = plan.plan({
    candidates: [
      { startRef: "m00003", endRef: "m00004" }, // starts at the summary node -> reject
      { startRef: "m00004", endRef: "m00005" }, // fresh, touches no summary node -> keep
    ],
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 1, "only the fresh range survives");
  assert.equal(result.ranges[0].startRef, "m00004");
  assert.equal(result.ranges[0].endRef, "m00005");
});

// #9800 (correctness review): the summary-node door must canonicalize the ref
// before the byRef lookup — an UPPERCASE summary ref (M00003) must not slip past
// the door via a case-sensitive lookup miss (byRef keys are canonical lowercase).
test("a range starting at an UPPERCASE rendered summary node is excluded (#9800 summary-node door case)", () => {
  const messages: CoreMessage[] = [
    textMsg("a1", "block"), // m00001
    textMsg("a2", "block"), // m00002
    { id: "acp_summary_blk1", role: "system", contentType: "text", text: "summary" }, // m00003
    textMsg("c1", "fresh"), // m00004
    textMsg("c2", "fresh"), // m00005
  ];
  const blocks: CompressionBlock[] = [block("blk1", 1, ["a1", "a2"], "m00001", "m00002")];
  const state = stateWith(messages, blocks);
  const result = plan.plan({
    candidates: [{ startRef: "M00003", endRef: "M00004" }], // uppercase summary ref -> reject
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 0, "uppercase summary ref must be excluded (canonicalized before the byRef lookup)");
  assert.equal(result.rejected[0]?.reason, "summary-endpoint", "the summary-endpoint guard must fire");
});

// #9800 F1: an UPPERCASE message ref must parse as a message ref (refToIndex
// lowercases), not slip past as a block-id distillation. Per the ruling the plan
// no longer excludes it; the executor canonicalizes case, so it folds normally.
// Regression-guard.
test("an uppercase message ref passes through the plan (#9800 ruling: executor canonicalizes case via refToIndex)", () => {
  const messages: CoreMessage[] = [
    textMsg("a1", "block"), // m00001
    textMsg("a2", "block"), // m00002
    { id: "carrierCall", role: "assistant", contentType: "tool-call", text: "the summary", toolCallId: "tc1" }, // m00003
    { id: "carrierResult", role: "tool", contentType: "tool-result", text: "ok", toolCallId: "tc1" }, // m00004
    textMsg("c1", "fresh"), // m00005
    textMsg("c2", "fresh"), // m00006
  ];
  const blocks: CompressionBlock[] = [
    { ...block("blk1", 1, ["a1", "a2"], "m00001", "m00002"), compressCallId: "tc1" },
  ];
  const state = stateWith(messages, blocks);
  const result = plan.plan({
    candidates: [{ startRef: "M00003", endRef: "M00004" }], // uppercase, covers the carrier
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 1, "uppercase ref passes through the plan");
  assert.equal(result.rejected.length, 0, "no plan-level rejection");
});

// #9800 F2 (committed case): a MIXED message/block endpoint is ambiguous (the
// executor resolves the block endpoint to an index span the plan's ref arithmetic
// cannot validate), so reject rather than silently exempt. This guard REMAINS.
test("a mixed message/block range is excluded (#9800 F2)", () => {
  const messages: CoreMessage[] = [
    textMsg("a1", "block"), // m00001
    textMsg("a2", "block"), // m00002
    { id: "carrierCall", role: "assistant", contentType: "tool-call", text: "the summary", toolCallId: "tc1" }, // m00003
    { id: "carrierResult", role: "tool", contentType: "tool-result", text: "ok", toolCallId: "tc1" }, // m00004
  ];
  const blocks: CompressionBlock[] = [
    { ...block("blk1", 1, ["a1", "a2"], "m00001", "m00002"), compressCallId: "tc1" },
  ];
  const state = stateWith(messages, blocks);
  const result = plan.plan({
    candidates: [{ startRef: "m00003", endRef: "b1" }], // mixed m..b
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 0, "mixed message/block range must be excluded");
});

// #9800 F4: the plan records each refused range WITH its reason (no silent
// drops) — the model path can tell the caller, the passive path can log. After
// the #9800 ruling the only raw-range refusal left is mixed-endpoints; the
// carrier-covering and block-overlapping ranges now pass through.
test("plan records each rejected range with its reason (#9800 F4)", () => {
  const messages: CoreMessage[] = [
    textMsg("a1", "block"), // m00001
    textMsg("a2", "block"), // m00002
    { id: "carrierCall", role: "assistant", contentType: "tool-call", text: "the summary", toolCallId: "tc1" }, // m00003
    { id: "carrierResult", role: "tool", contentType: "tool-result", text: "ok", toolCallId: "tc1" }, // m00004
    textMsg("c1", "fresh"), // m00005
    textMsg("c2", "fresh"), // m00006
  ];
  const blocks: CompressionBlock[] = [
    { ...block("blk1", 1, ["a1", "a2"], "m00001", "m00002"), compressCallId: "tc1" },
  ];
  const state = stateWith(messages, blocks);
  const result = plan.plan({
    candidates: [
      { startRef: "m00003", endRef: "m00004" }, // covers the carrier -> passes through (executor F3 skips it)
      { startRef: "m00001", endRef: "m00002" }, // overlaps blk1 span -> passes through (executor re-fold)
      { startRef: "m00003", endRef: "b1" }, // mixed m..b -> refused
      { startRef: "m00005", endRef: "m00006" }, // fresh -> kept
    ],
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 3, "carrier-covering, block-overlapping, and fresh ranges all pass through");
  assert.deepEqual(
    result.ranges.map((r) => r.startRef),
    ["m00003", "m00001", "m00005"],
  );
  assert.equal(result.rejected.length, 1, "only the mixed-endpoint range is refused");
  assert.equal(
    result.rejected[0]?.range.startRef + ".." + result.rejected[0]?.range.endRef,
    "m00003..b1",
  );
  assert.equal(result.rejected[0]?.reason, "mixed-endpoints");
});
