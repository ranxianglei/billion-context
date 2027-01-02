import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import type { Config, CoreMessage } from "../src/types.js";

// #2886 history: neverPreserveRecentTools used to drop big-result tools from
// the recent-zone `visible` set, so computeProtectedRefs kept (tool-call,
// tool-result) pairs SYMMETRIC per zone membership. #9792 (owner-directed
// 2026-12-31) REMOVED the recent zone entirely — there is no zone left to
// pair within, and computeProtectedRefs yields the empty set for every shape
// (pinned below). The orphan-safety concern that motivated the pairing (a
// result folding while its call stays visible → strict Responses validators
// reject with HTTP 400) is now handled at APPLY time by the #684 turn-integrity
// gate (unit-projection.ts), which withdraws orphan function_calls regardless
// of any protection set — pinned by the applyCompression row below.

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function toolCall(id: string, toolName: string, toolCallId: string): CoreMessage {
  return { id, role: "assistant", contentType: "tool-call", toolName, toolCallId };
}

function toolResult(
  id: string,
  toolName: string | undefined,
  text: string,
  toolCallId: string,
): CoreMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    ...(toolName ? { toolName } : {}),
    toolCallId,
    text,
  };
}

function config(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: {
      maxContextLimitPct: 0.55,
      minContextLimitPct: 0.45,
      frequency: 5,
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
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    ...overrides,
  };
}

function seededState(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  return state;
}

test("the #2886 recent-zone pairing is gone with #9792 — no co-protection for any pair shape", async () => {
  const { computeProtectedRefs } = await import("../src/recommend.js");
  // Three shapes the removed zone-pairing used to co-protect:
  // (a) call in the last-2 window, paired result excluded by name list;
  // (b) reverse direction — only the tail result inside a last-1 window;
  // (c) unnamed result (lost backfill) paired by toolCallId alone.
  const shapes: CoreMessage[][] = [
    [
      msg("a", "old alpha context"),
      toolCall("b", "pwsh", "c1"),
      toolResult("c", "read", "x".repeat(200), "c1"),
      msg("d", "latest user intent gamma"),
    ],
    [
      msg("a", "old alpha context"),
      msg("x", "older assistant beta"),
      toolCall("b", "custom_tool", "c1"),
      toolResult("c", "custom_tool", "y".repeat(200), "c1"),
    ],
    [
      msg("a", "old alpha context"),
      toolCall("b", "grep", "c1"),
      toolResult("c", undefined, "z".repeat(200), "c1"),
    ],
  ];
  const windowSizes = [2, 1, 1];
  for (let i = 0; i < shapes.length; i++) {
    const messages = shapes[i]!;
    const state = seededState(messages);
    const refs = computeProtectedRefs(
      messages,
      state,
      config({ preserveRecentMessages: windowSizes[i]! }),
    );
    assert.equal(
      refs.size,
      0,
      `shape ${i + 1}: the recent zone is gone — no pair co-protection`,
    );
  }
});

test("does NOT over-protect: an older pair outside the recent zone stays fully compressible (#2886)", async () => {
  const { computeProtectedRefs } = await import("../src/recommend.js");
  // A read call+result that has aged OUT of the recent window must remain
  // compressible — pair-awareness must only ADD protection to pairs already
  // touching the zone, never drag older big results into it.
  const messages: CoreMessage[] = [
    toolCall("b", "read", "c1"),
    toolResult("c", "read", "spent body " + "x".repeat(200), "c1"),
    msg("d", "newer user delta"),
    msg("e", "even newer assistant epsilon"),
    msg("f", "latest user zeta"),
  ];
  const state = seededState(messages);
  const refs = computeProtectedRefs(messages, state, config({ preserveRecentMessages: 2 }));

  // visible excludes b,c (read); window covers e,f (+ last user f). Neither
  // half of the aged-out pair is in the zone, so neither should be protected.
  assert.ok(!refs.has("m00001"), "aged-out read call stays compressible");
  assert.ok(!refs.has("m00002"), "aged-out read result stays compressible");
});

test("applyCompression does not strand an orphan function_call — the pair folds atomically (#2886/#9792)", () => {
  const core = createCore();
  // Bulk head that genuinely folds, then an asymmetric pair: the call's name
  // ("pwsh") was protectable, the result's name ("read") was excluded from the
  // old zone. #9792 removed the zone, so there is no co-protection carve: the
  // range folds the WHOLE span — call and result fold TOGETHER, which is
  // orphan-free by construction. (The reverse shape — a range covering the
  // result but not its call — is caught at apply time by the #684
  // turn-integrity gate, which withdraws the orphan call.)
  const messages: CoreMessage[] = [
    msg("bulk1", "first detailed work item alpha content"),
    msg("bulk2", "second detailed work item beta content"),
    msg("bulk3", "third detailed work item gamma content"),
    msg("bulk4", "fourth detailed work item delta content"),
    toolCall("call", "pwsh", "c1"),
    toolResult("result", "read", "file body " + "x".repeat(300), "c1"),
    msg("last", "latest user intent theta"),
  ];
  const state = seededState(messages);
  const result = core.applyCompression({
    ranges: [
      { startRef: "m00001", endRef: "m00006", summary: "fold the spent head", topic: "head" },
    ],
    messages,
    state,
    config: config({ preserveRecentMessages: 2 }),
  });

  assert.equal(result.result.errors.length, 0, `unexpected errors: ${result.result.errors.join("; ")}`);
  assert.ok(result.result.blocksCreated >= 1, "the bulk head still compresses");
  const block = result.state.blocks[result.state.blocks.length - 1]!;
  const folded = new Set(block.effectiveMessageIds);
  // The orphan condition is: the result folded while its call stayed visible.
  assert.ok(
    !(folded.has("result") && !folded.has("call")),
    "orphan: result was folded while its paired call stayed visible",
  );
  // Post-#9792 the whole range folds: both halves move together…
  assert.ok(folded.has("call"), "the call folds with the range");
  assert.ok(folded.has("result"), "the result folds with the range — pair intact");
  // …and the message outside the range stays visible.
  assert.ok(!folded.has("last"), "message outside the range stays visible");
});
