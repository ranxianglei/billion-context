import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { hideConsumedCompressCalls } from "../src/hide-consumed.js";
import { createInitialState } from "../src/state.js";
import type {
  CompressionBlock,
  CompressionState,
  Config,
  CoreMessage,
} from "../src/types.js";

// ---------------------------------------------------------------------------
// #8153 — three owner-ruled fixes for the late-session "compression stall":
//   MECH1: nudge percentage bands judge against the FULL window (bandBaseLimit)
//          instead of the output-headroom-reserved judging window.
//   MECH2: the 70-75% emergency band names a T2/T3 distillation when a
//          distillation tier has accumulated ≥ half the T1 threshold.
//   MECH3: line-form compress carriers retire — the newest successful exchange
//          keeps full args+receipt; older successful exchanges are stubbed to a
//          short pointer (call) + short success line (receipt).
// ---------------------------------------------------------------------------

function buildConfig(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: {
      maxContextLimitPct: 0.9,
      minContextLimitPct: 0.45,
      frequency: 1,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.05,
      growthFloor: 6000,
      growthCap: 50000,
      minGrowthFloor: 5000,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.98,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    ...overrides,
  };
}

function textMessage(
  role: CoreMessage["role"],
  id: string,
  text: string,
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function makeMessages(count: number): CoreMessage[] {
  return Array.from({ length: count }, (_, i) =>
    textMessage(
      i % 2 === 0 ? "user" : "assistant",
      `m${i}`,
      `message ${i} `.repeat(2000),
    ),
  );
}

// nudgeGrowthTokens = resolveAdaptiveGrowth(100000) = max(6000, 5000) = 6000
// growthFloor = max(5000, 0.45*6000) = 5000
// tierThresholds[1] = 6000; 0.5 * tierThresholds[1] = 3000

// ===========================================================================
// MECH1 — bandBaseLimit
// ===========================================================================

test("MECH1: bandBaseLimit is the nudge usage denominator (full-window base)", () => {
  const core = createCore();
  // reserved judging window 100000, full native window 200000.
  const config = buildConfig({ bandBaseLimit: 200000 });
  const messages = makeMessages(10);
  let state = createInitialState();
  state = core.processTurn({ messages, state, config, tokenCount: 10000 }).state;
  const turn = core.processTurn({
    messages,
    state,
    config,
    tokenCount: 150000,
  });
  // usage = 150000 / 200000 = 0.75 — NOT 150000 / 100000 = 1.5.
  assert.ok(
    Math.abs((turn.nudge?.contextUsage ?? 0) - 0.75) < 1e-9,
    `contextUsage should be 0.75 (150000/200000), got ${turn.nudge?.contextUsage}`,
  );
});

test("MECH1: no bandBaseLimit → usage = tokenCount / modelContextLimit (byte-identical)", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = makeMessages(10);
  let state = createInitialState();
  state = core.processTurn({ messages, state, config, tokenCount: 10000 }).state;
  const turn = core.processTurn({
    messages,
    state,
    config,
    tokenCount: 55000,
  });
  // usage = 55000 / 100000 = 0.55 (unchanged from before the fix).
  assert.ok(
    Math.abs((turn.nudge?.contextUsage ?? 0) - 0.55) < 1e-9,
    `contextUsage should be 0.55 (55000/100000), got ${turn.nudge?.contextUsage}`,
  );
});

test("MECH1: bandBaseLimit does not move the growth/pressure-benefit consumers (still reserved window)", () => {
  const core = createCore();
  // bandBaseLimit 200000 but the growth step is derived from the RESERVED
  // window (100000) — nudgeGrowthTokens stays 6000, not 12000.
  const config = buildConfig({ bandBaseLimit: 200000 });
  const messages = makeMessages(10);
  let state = createInitialState();
  state = core.processTurn({ messages, state, config, tokenCount: 10000 }).state;
  const turn = core.processTurn({
    messages,
    state,
    config,
    tokenCount: 150000,
  });
  assert.equal(
    turn.nudge?.breakdown.nudgeGrowthTokens,
    6000,
    "growth step still derived from the reserved window",
  );
});

// ===========================================================================
// MECH2 — emergency-band named distillation
// ===========================================================================

function t1Block(summaryChars: number, blockId = "b1"): CompressionBlock {
  return {
    blockId,
    runId: "r1",
    tier: 1,
    summary: "x".repeat(summaryChars),
    directMessageIds: ["m0"],
    effectiveMessageIds: ["m0"],
    directBlockIds: [],
    compressedTokens: summaryChars,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: "root",
    active: true,
  };
}

// Baseline at 82000 so growthSinceReference stays under the 5000 floor;
// tokenCount 86000 → usage 0.86, inside [0.85, 0.9) (the emergency band).
function emergencyBandState(
  summaryChars: number,
): { state: CompressionState; messages: CoreMessage[] } {
  const messages = makeMessages(30);
  const state = createInitialState();
  state.blocks.push(t1Block(summaryChars));
  return { state, messages };
}

test("MECH2: usage in [maxPct-0.05, maxPct) + T2 pending >= half T1 threshold → named T2 distillation", () => {
  const core = createCore();
  const config = buildConfig({ preserveRecentMessages: 30 });
  const { state: seeded, messages } = emergencyBandState(12000);
  // Stamp the baseline at 82000 (high) so the growth leg stays quiet.
  let state = core.processTurn({
    messages,
    state: seeded,
    config,
    tokenCount: 82000,
  }).state;
  // Re-inject the block (processTurn may have synced it out) and fire the band.
  state = { ...state, blocks: [t1Block(12000)] };
  const turn = core.processTurn({
    messages,
    state,
    config,
    tokenCount: 86000,
  });
  assert.equal(turn.nudge?.shouldInject, true, "emergency band injects");
  assert.equal(turn.nudge?.tier, 2, "names the T2 distillation");
  assert.equal(
    turn.nudge?.breakdown.emergencyBand,
    1,
    "emergencyBand flag set (honest 'Context at N%' voice)",
  );
  assert.ok(
    (turn.nudge?.tierTargetBlocks?.length ?? 0) >= 1,
    "target T1 blocks listed",
  );
});

test("MECH2: T2/T3 pending below half the T1 threshold → no inject (byte-identical to before)", () => {
  const core = createCore();
  const config = buildConfig({ preserveRecentMessages: 30 });
  const { state: seeded, messages } = emergencyBandState(1000); // ~250 tok < 3000
  let state = core.processTurn({
    messages,
    state: seeded,
    config,
    tokenCount: 82000,
  }).state;
  state = { ...state, blocks: [t1Block(1000)] };
  const turn = core.processTurn({
    messages,
    state,
    config,
    tokenCount: 86000,
  });
  assert.equal(
    turn.nudge?.shouldInject,
    false,
    "below the mass bar → no emergency-band injection",
  );
  assert.equal(
    turn.nudge?.breakdown.emergencyBand,
    0,
    "emergencyBand flag clear",
  );
});

test("MECH2: usage below the band (< maxPct-0.05) → no inject even with large T2", () => {
  const core = createCore();
  const config = buildConfig({ preserveRecentMessages: 30 });
  const { state: seeded, messages } = emergencyBandState(12000);
  let state = core.processTurn({
    messages,
    state: seeded,
    config,
    tokenCount: 82000,
  }).state;
  state = { ...state, blocks: [t1Block(12000)] };
  // usage 0.80 < 0.85 → below the band.
  const turn = core.processTurn({
    messages,
    state,
    config,
    tokenCount: 80000,
  });
  assert.equal(
    turn.nudge?.shouldInject,
    false,
    "below the band → no injection",
  );
  assert.equal(turn.nudge?.breakdown.emergencyBand, 0);
});

test("MECH2: usage >= maxContextLimitPct → original pressure path (not the emergency band)", () => {
  const core = createCore();
  const config = buildConfig({ preserveRecentMessages: 30 });
  // 24000 chars → ~6000 tok, above minPressureBenefit (max(5000, 1% of 100000) = 5000)
  // so the pressure branch's minimum-benefit gate passes.
  const { state: seeded, messages } = emergencyBandState(24000);
  let state = core.processTurn({
    messages,
    state: seeded,
    config,
    tokenCount: 82000,
  }).state;
  state = { ...state, blocks: [t1Block(24000)] };
  // usage 0.92 >= 0.90 → pressure band, not the emergency band.
  const turn = core.processTurn({
    messages,
    state,
    config,
    tokenCount: 92000,
  });
  assert.equal(turn.nudge?.shouldInject, true, "pressure band still injects");
  assert.equal(
    turn.nudge?.breakdown.emergencyBand,
    0,
    "pressure path does not set the emergencyBand flag",
  );
  assert.equal(turn.nudge?.breakdown.overLimit, 1, "overLimit flag set");
});

// ===========================================================================
// MECH3 — line-form carrier retirement
// ===========================================================================

function block(overrides: Partial<CompressionBlock>): CompressionBlock {
  return {
    blockId: "b0",
    runId: "r0",
    tier: 1,
    summary: "summary",
    directMessageIds: [],
    effectiveMessageIds: [],
    directBlockIds: [],
    createdAt: 1000,
    survivedCount: 0,
    generation: "young",
    active: true,
    ...overrides,
  };
}

function callMsg(
  text: string,
  toolCallId: string,
  id: string,
): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId,
    text,
  };
}

function receiptMsg(
  text: string,
  toolCallId: string,
  id: string,
): CoreMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolName: "compress",
    toolCallId,
    text,
  };
}

// A line-form compress call: content is a plain string "m00001–m00010 T\n<summary>".
function lineFormCall(start: string, end: string, topic: string, summary: string): string {
  return JSON.stringify({ content: `${start}–${end} ${topic}\n${summary}` });
}

function twoSuccessState(): CompressionState {
  const state = createInitialState();
  state.blocks.push(
    block({
      blockId: "b1",
      compressCallId: "call1",
      startRef: "m00001",
      endRef: "m00010",
    }),
    block({
      blockId: "b2",
      compressCallId: "call2",
      startRef: "m00011",
      endRef: "m00020",
    }),
  );
  return state;
}

test("MECH3: newest successful line-form exchange keeps full args+receipt; older one is stubbed", () => {
  const state = twoSuccessState();
  const longSummary = "S".repeat(4000);
  const messages: CoreMessage[] = [
    callMsg(lineFormCall("m00001", "m00010", "T1", longSummary), "call1", "mc1"),
    receiptMsg(
      "[Compressed m00001-m00010 → 1 block(s), ~1000 tokens saved.]",
      "call1",
      "mr1",
    ),
    callMsg(lineFormCall("m00011", "m00020", "T2", longSummary), "call2", "mc2"),
    receiptMsg(
      "[Compressed m00011-m00020 → 1 block(s), ~1000 tokens saved.]",
      "call2",
      "mr2",
    ),
  ];

  const { messages: out } = hideConsumedCompressCalls(state, messages);
  assert.equal(out.length, 4, "no messages hidden (both blocks active)");

  const call1 = out[0]!;
  const receipt1 = out[1]!;
  const call2 = out[2]!;
  const receipt2 = out[3]!;

  // Newest (call2) keeps full args + full receipt.
  assert.equal(call2.text, lineFormCall("m00011", "m00020", "T2", longSummary));
  assert.equal(
    receipt2.text,
    "[Compressed m00011-m00020 → 1 block(s), ~1000 tokens saved.]",
  );

  // Older (call1) is stubbed: short pointer with the real block id + short receipt.
  const stubbedCall = JSON.parse(call1.text!) as { content: string };
  assert.ok(
    stubbedCall.content.includes("m00001–m00010"),
    "stub keeps the range header",
  );
  assert.ok(stubbedCall.content.includes("b1"), "stub names the block id");
  assert.ok(
    stubbedCall.content.length < 200,
    `stub is short (${stubbedCall.content.length} chars)`,
  );
  assert.ok(!stubbedCall.content.includes("SSSS"), "full summary removed");
  assert.ok(
    receipt1.text!.startsWith("[Compressed "),
    "receipt keeps the success prefix",
  );
  assert.ok(receipt1.text!.includes("b1"), "receipt names the block id");
  assert.ok(receipt1.text!.length < 200, "receipt stub is short");
});

test("MECH3: idempotent — a second pass over the stubbed output is byte-identical", () => {
  const state = twoSuccessState();
  const longSummary = "S".repeat(4000);
  const messages: CoreMessage[] = [
    callMsg(lineFormCall("m00001", "m00010", "T1", longSummary), "call1", "mc1"),
    receiptMsg(
      "[Compressed m00001-m00010 → 1 block(s), ~1000 tokens saved.]",
      "call1",
      "mr1",
    ),
    callMsg(lineFormCall("m00011", "m00020", "T2", longSummary), "call2", "mc2"),
    receiptMsg(
      "[Compressed m00011-m00020 → 1 block(s), ~1000 tokens saved.]",
      "call2",
      "mr2",
    ),
  ];

  const first = hideConsumedCompressCalls(state, messages);
  const second = hideConsumedCompressCalls(state, first.messages);
  assert.deepEqual(
    second.messages.map((m) => m.text),
    first.messages.map((m) => m.text),
    "second pass is byte-identical",
  );
});

test("MECH3: failed receipts are untouched (not stubbed, not hidden)", () => {
  const state = twoSuccessState();
  const longSummary = "S".repeat(4000);
  const messages: CoreMessage[] = [
    callMsg(lineFormCall("m00001", "m00010", "T1", longSummary), "call1", "mc1"),
    receiptMsg(
      "[Compression FAILED: range already covered]",
      "call1",
      "mr1",
    ),
    callMsg(lineFormCall("m00011", "m00020", "T2", longSummary), "call2", "mc2"),
    receiptMsg(
      "[Compressed m00011-m00020 → 1 block(s), ~1000 tokens saved.]",
      "call2",
      "mr2",
    ),
  ];

  const { messages: out } = hideConsumedCompressCalls(state, messages);
  // call1's receipt is a FAILURE → call1 is not a "successful" exchange → not
  // stubbed (it stays full, like before the fix).
  const call1 = out.find((m) => m.toolCallId === "call1" && m.contentType === "tool-call")!;
  assert.equal(
    call1.text,
    lineFormCall("m00001", "m00010", "T1", longSummary),
    "failed exchange keeps full args (not a success to retire)",
  );
});

test("MECH3: the 'latest' is the latest VISIBLE exchange — a hidden (inactive) newest does not steal the keep", () => {
  // b1 (call1) is ACTIVE → kept; b2 (call2) is INACTIVE → hidden. call2 is the
  // newest in message order but hidden, so call1 is the latest VISIBLE success
  // and must keep full args + receipt (not be stubbed).
  const state = createInitialState();
  state.blocks.push(
    block({ blockId: "b1", compressCallId: "call1", startRef: "m00001", endRef: "m00010", active: true }),
    block({ blockId: "b2", compressCallId: "call2", startRef: "m00011", endRef: "m00020", active: false }),
  );
  const longSummary = "S".repeat(4000);
  const messages: CoreMessage[] = [
    callMsg(lineFormCall("m00001", "m00010", "T1", longSummary), "call1", "mc1"),
    receiptMsg("[Compressed m00001-m00010 → 1 block(s), ~1000 tokens saved.]", "call1", "mr1"),
    callMsg(lineFormCall("m00011", "m00020", "T2", longSummary), "call2", "mc2"),
    receiptMsg("[Compressed m00011-m00020 → 1 block(s), ~1000 tokens saved.]", "call2", "mr2"),
  ];

  const { messages: out } = hideConsumedCompressCalls(state, messages);
  // call2 + receipt2 are hidden (b2 inactive) → only call1 + receipt1 remain.
  assert.equal(out.length, 2, "inactive exchange hidden");
  const call1 = out.find((m) => m.toolCallId === "call1" && m.contentType === "tool-call")!;
  assert.equal(
    call1.text,
    lineFormCall("m00001", "m00010", "T1", longSummary),
    "latest VISIBLE success keeps full args (a hidden newer one does not steal the keep)",
  );
});

test("MECH3: array-form (legacy) line-form-untouched — still goes through the old stub path", () => {
  const state = twoSuccessState();
  const longSummary = "S".repeat(4000);
  // Legacy JSON array form for call1 (NOT line form) — the old 200-char stub
  // path still applies; the new line-form stub must not touch it.
  const arrayForm = JSON.stringify({
    content: [
      { startId: "m00001", endId: "m00010", topic: "T1", summary: longSummary },
    ],
  });
  const messages: CoreMessage[] = [
    callMsg(arrayForm, "call1", "mc1"),
    receiptMsg(
      "[Compressed m00001-m00010 → 1 block(s), ~1000 tokens saved.]",
      "call1",
      "mr1",
    ),
    callMsg(lineFormCall("m00011", "m00020", "T2", longSummary), "call2", "mc2"),
    receiptMsg(
      "[Compressed m00011-m00020 → 1 block(s), ~1000 tokens saved.]",
      "call2",
      "mr2",
    ),
  ];

  const { messages: out } = hideConsumedCompressCalls(state, messages);
  const call1 = out.find((m) => m.toolCallId === "call1" && m.contentType === "tool-call")!;
  const parsed = JSON.parse(call1.text!) as { content: unknown[] };
  // The array form is compacted by the OLD path (summary stubbed to 200 chars).
  const entry = parsed.content[0] as { summary: string };
  assert.equal(entry.summary.length, 200, "array form uses the old 200-char stub");
  assert.ok(entry.summary.endsWith("…"));
});
