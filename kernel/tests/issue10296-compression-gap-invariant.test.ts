import { test } from "node:test";
import assert from "node:assert/strict";
import { assertNoCompressionGap } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { defaultCountTokens } from "../src/tokenize.js";
import type { Config, CoreMessage, ContextRanges } from "../src/types.js";

function config(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: { maxContextLimitPct: 0.55, minContextLimitPct: 0.45, frequency: 5, iterationThreshold: 15, force: "soft", growthRatio: 0.05 },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 5000, maxSummaryLength: 0, minSummaryLength: 0 },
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
// Two complete turns of substantial text — a genuinely foldable region.
function foldableRegion(): CoreMessage[] {
  return [
    msg("u1", "question one " + "x".repeat(3000)),
    msg("a1", "answer one " + "y".repeat(3000), "assistant"),
    msg("u2", "question two " + "x".repeat(3000)),
    msg("a2", "answer two " + "y".repeat(3000), "assistant"),
  ];
}
function setup(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return state;
}
const region = (startRef: string, endRef: string) => ({ startRef, endRef, startIndex: 0, endIndex: 0, count: 0, tokens: 0, chars: 0, toolPct: 0, textPct: 100, userMsgs: 0 });
function ctxRanges(messages: CoreMessage[]): ContextRanges {
  return { compressible: [region("m00001", "m00004")], protected: [] } as unknown as ContextRanges;
}

test("#10296 gap invariant FIRES when a foldable region is stranded (no recommended range spans it)", () => {
  const messages = foldableRegion();
  const state = setup(messages);
  assert.throws(
    () => assertNoCompressionGap({
      contextRanges: ctxRanges(messages),
      recommendedRanges: [], // funnel offered NOTHING — the dead zone
      buildArray: messages, screenArray: messages,
      state, config: config(), countTokens: defaultCountTokens,
    }),
    /#10296 compression-gap/,
  );
});

test("#10296 gap invariant stays SILENT when the offer spans the region (healthy)", () => {
  const messages = foldableRegion();
  const state = setup(messages);
  assert.doesNotThrow(() => assertNoCompressionGap({
    contextRanges: ctxRanges(messages),
    recommendedRanges: [{ startRef: "m00001", endRef: "m00004" }],
    buildArray: messages, screenArray: messages,
    state, config: config(), countTokens: defaultCountTokens,
  }));
});

test("#10296 gap invariant ignores sub-threshold regions (< minCompressRange)", () => {
  const messages = [msg("u1", "short " + "x".repeat(50)), msg("a1", "short " + "y".repeat(50), "assistant"), msg("u2", "short"), msg("a2", "short", "assistant")];
  const state = setup(messages);
  assert.doesNotThrow(() => assertNoCompressionGap({
    contextRanges: ctxRanges(messages),
    recommendedRanges: [],
    buildArray: messages, screenArray: messages,
    state, config: config(), countTokens: defaultCountTokens,
  }));
});

test("#10296 gap invariant does NOT false-positive on a carrier-only region (mass excluded)", () => {
  // A summary carrier is not foldable into itself; its text must not count as mass.
  const messages: CoreMessage[] = [
    { id: "acp_summary_b1", role: "user", contentType: "text", text: "recap " + "s".repeat(6000) },
    msg("u2", "question " + "x".repeat(3000)),
    msg("a2", "answer " + "y".repeat(3000), "assistant"),
  ];
  const state = setup(messages);
  // Region spanning ONLY the carrier (m00001) — non-carrier mass = 0 < threshold.
  const cr = { compressible: [region("m00001", "m00001")], protected: [] } as unknown as ContextRanges;
  assert.doesNotThrow(() => assertNoCompressionGap({
    contextRanges: cr, recommendedRanges: [],
    buildArray: messages, screenArray: messages,
    state, config: config(), countTokens: defaultCountTokens,
  }));
});

test("#10296 gap invariant does NOT false-positive on a projection-fatal region (splits a tool pair)", () => {
  // Region ends on a tool_call whose result lies outside the span → projection fatal.
  const messages: CoreMessage[] = [
    msg("u1", "question " + "x".repeat(3000)),
    { id: "a1", role: "assistant", contentType: "tool_call", text: "call", toolName: "shell", toolCallId: "call_x" },
    { id: "t1", role: "tool", contentType: "tool_result", text: "result " + "z".repeat(3000), toolName: "shell", toolCallId: "call_x" },
    msg("a2", "answer " + "y".repeat(3000), "assistant"),
  ];
  const state = setup(messages);
  // m00001..m00002 cuts the call (m00002) from its result (m00003) → fatal split.
  const cr = { compressible: [region("m00001", "m00002")], protected: [] } as unknown as ContextRanges;
  assert.doesNotThrow(() => assertNoCompressionGap({
    contextRanges: cr, recommendedRanges: [],
    buildArray: messages, screenArray: messages,
    state, config: config(), countTokens: defaultCountTokens,
  }));
});


test("#10296 gap invariant FIRES on a PARTIALLY-offered region (tail offered, head stranded)", () => {
  // The #10296 shape: the funnel offers the tail of a compressible region but
  // strands its head. An any-overlap spanned test would miss this; the uncovered-
  // run logic must catch the stranded head.
  const messages = foldableRegion(); // m00001..m00004, two complete turns
  const state = setup(messages);
  assert.throws(
    () => assertNoCompressionGap({
      contextRanges: ctxRanges(messages),
      recommendedRanges: [{ startRef: "m00003", endRef: "m00004" }], // tail only
      buildArray: messages, screenArray: messages,
      state, config: config(), countTokens: defaultCountTokens,
    }),
    /#10296 compression-gap/,
  );
});

test("#10296 gap invariant FIRES on reasoning mass (thinkingTokens sidecar pushes a text-light region over threshold)", () => {
  // Visible text is tiny, but the reasoning sidecar is large reclaimable mass.
  const messages: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "q " + "x".repeat(100) },
    { id: "a1", role: "assistant", contentType: "text", text: "a " + "y".repeat(100), thinkingTokens: 2000 },
  ];
  const state = setup(messages);
  const cr = { compressible: [region("m00001", "m00002")], protected: [] } as unknown as ContextRanges;
  assert.throws(
    () => assertNoCompressionGap({
      contextRanges: cr, recommendedRanges: [],
      buildArray: messages, screenArray: messages,
      state, config: config(), countTokens: defaultCountTokens,
    }),
    /#10296 compression-gap/,
  );
});
