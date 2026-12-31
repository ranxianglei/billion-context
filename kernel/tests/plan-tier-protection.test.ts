// #9800 measure 4 — the plan stage force-excludes candidate ranges that would
// consume an active compression block ("t1 does not consume t1"). A raw
// message-ref range overlapping an active block is dropped; a range over fresh
// messages, or a block-id (distillation) range, is kept.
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

test("a raw message-ref range overlapping an active block is excluded (#9800 t1-no-t1)", () => {
  // m00001 fresh, m00002..m00004 in an active tier-1 block, m00005..m00006 fresh.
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
  assert.equal(result.ranges.length, 0, "overlapping raw range must be excluded");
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

test("multiple candidates: only the block-overlapping one is excluded", () => {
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
      { startRef: "m00001", endRef: "m00002" }, // overlaps block → excluded
      { startRef: "m00003", endRef: "m00004" }, // fresh → kept
      { startRef: "m00005", endRef: "m00006" }, // fresh → kept
    ],
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 2, "only the overlapping range is excluded");
  assert.deepEqual(
    result.ranges.map((r) => r.startRef),
    ["m00003", "m00005"],
  );
});

// #9800 MAJOR-1 (review): the block-span overlap check alone does NOT protect a
// block's SUMMARY CARRIER. The carrier (the compress tool-call exchange that
// holds the block's only in-flow summary) is appended AFTER the content it
// carries, so its ref is structurally OUTSIDE the block's startRef..endRef span.
// A raw range over the carrier therefore slips past consumesActiveBlock — the
// carrier check in plan() must catch it (folding the carrier deletes the
// still-active block's summary from the egress flow table).
test("a raw range covering an active block's summary carrier is excluded even when it avoids the block span (#9800 carrier half)", () => {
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
  // (m00001..m00002), so consumesActiveBlock alone would NOT catch it.
  const result = plan.plan({
    candidates: [{ startRef: "m00003", endRef: "m00004" }],
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 0, "range covering an active carrier must be excluded");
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
  // Fresh range entirely after the carrier — must be kept (the carrier check
  // only excludes ranges that actually span a carrier ref).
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

// #9800 (reversed-endpoint review): the plan guards compare ref intervals as
// [rStart, rEnd]. A REVERSED range (startRef > endRef) makes that interval empty,
// so a carrier slips past the guard — but the executor's resolveBoundaries swaps
// reversed refs and folds the carrier anyway. The plan must normalize endpoint
// order before the block-overlap / carrier-coverage checks.
test("a reversed range covering an active carrier is excluded (#9800 reversed endpoints)", () => {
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
  // Reversed range m00006..m00003 (startRef > endRef). Normalized it covers
  // [m00003, m00006] — includes the carrier (m00003/m00004) and does NOT overlap
  // the block span (m00001..m00002), so only the (normalized) carrier check can
  // catch it. Pre-fix the empty [6,3] interval let it through and the executor
  // folded the carrier (summary lost from the egress flow table).
  const result = plan.plan({
    candidates: [{ startRef: "m00006", endRef: "m00003" }],
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 0, "reversed range covering an active carrier must be excluded");
});

// #9800 (summary-node door review): a rendered-summary node (acp_summary_bN) is a
// system/text message whose ref sits OUTSIDE its block's recorded span. A range
// starting at it slips past the span-overlap and carrier guards, but the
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

// #9800 F1 (committed case): an UPPERCASE message ref must parse as a message ref
// (refToIndex lowercases), not slip past the guards as a block-id distillation.
test("an uppercase message ref covering an active carrier is excluded (#9800 F1)", () => {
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
  assert.equal(result.ranges.length, 0, "uppercase ref covering an active carrier must be excluded");
});

// #9800 F2 (committed case): a MIXED message/block endpoint is ambiguous (the
// executor resolves the block endpoint to an index span the plan's ref arithmetic
// cannot validate), so reject rather than silently exempt.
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
// drops) — the model path can tell the caller, the passive path can log.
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
      { startRef: "m00003", endRef: "m00004" }, // covers the carrier
      { startRef: "m00001", endRef: "m00002" }, // overlaps blk1 span
      { startRef: "m00003", endRef: "b1" }, // mixed m..b
      { startRef: "m00005", endRef: "m00006" }, // fresh -> kept
    ],
    candidateProtectedRefs: new Set<string>(),
    messages,
    state,
    config: defaultConfig(),
  });
  assert.equal(result.ranges.length, 1, "only the fresh range survives");
  assert.equal(result.ranges[0].startRef, "m00005");
  assert.equal(result.rejected.length, 3, "three ranges refused, each with a reason");
  const bySpan = new Map(
    result.rejected.map((r) => [r.range.startRef + ".." + r.range.endRef, r.reason]),
  );
  assert.equal(bySpan.get("m00003..m00004"), "covers-active-carrier");
  assert.equal(bySpan.get("m00001..m00002"), "consumes-active-block");
  assert.equal(bySpan.get("m00003..b1"), "mixed-endpoints");
});

