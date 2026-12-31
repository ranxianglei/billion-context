// #9800 measure 3 — compress carrier messages (the tool-call exchange holding a
// still-active block's only in-flow summary) must be HOLES in the recommender:
// buildCompressibleRanges must never advertise a range spanning one. Folding a
// carrier deletes the summary from the egress flow table (the pruned view renders
// no anchor while the call is visible, so the summary exists only in the call).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCompressibleRanges } from "../src/recommend.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import type { Config, CoreMessage, CompressionBlock } from "../src/types.js";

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
  };
}

function refNum(ref: string): number { return Number(ref.slice(1)); }
function spans(ranges: { startRef: string; endRef: string }[]): [string, string][] {
  return ranges.map((r) => [r.startRef, r.endRef]);
}

// Active block b1 whose summary carrier is the compress exchange (toolCallId tc1).
// b1's folded content ('folded') is NOT in the visible view; the carrier and
// fresh messages around it are.
function carrierSetup() {
  const messages: CoreMessage[] = [
    { id: "c0", role: "assistant", contentType: "text", text: "x".repeat(2000) },
    { id: "carrierCall", role: "assistant", contentType: "tool-call", text: "the summary", toolCallId: "tc1" },
    { id: "carrierResult", role: "tool", contentType: "tool-result", text: "ok", toolCallId: "tc1" },
    { id: "c1", role: "assistant", contentType: "text", text: "x".repeat(2000) },
  ];
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  const blk: CompressionBlock = {
    blockId: "b1", runId: "r1", tier: 1, active: true, topic: "", summary: "covered region",
    directMessageIds: ["folded"], effectiveMessageIds: ["folded"], directBlockIds: [],
    compressedTokens: 0, createdAt: Date.now(), survivedCount: 0, generation: { kind: "single" },
    compressCallId: "tc1",
  };
  state.blocks = [blk];
  return { messages, state };
}

test("#9800 measure 3: buildCompressibleRanges never advertises a range spanning an active compress carrier", () => {
  const { messages, state } = carrierSetup();
  const { compressible } = buildCompressibleRanges(messages, state, config());
  // Derive the carrier refs from the fixture (not hardcoded) so shifting the
  // fixture cannot silently turn this into a no-op.
  const carrierNums = [
    state.messageRefs.byRaw["carrierCall"],
    state.messageRefs.byRaw["carrierResult"],
  ].map(refNum);
  // Negative: no advertised range may span a carrier ref.
  for (const r of compressible) {
    const s = refNum(r.startRef);
    const e = refNum(r.endRef);
    for (const n of carrierNums) {
      assert.ok(!(s <= n && n <= e), "range " + r.startRef + ".." + r.endRef + " must not span carrier ref m0000" + n);
    }
  }
  // Positive: the messages around the carrier are still advertised — guards
  // against a degenerate "treat everything as a hole" implementation that
  // returns zero ranges and trivially passes the negative check.
  const advertised = new Set(spans(compressible).map((pair) => pair[0]));
  assert.ok(advertised.has("m00001"), "c0 before the carrier must still be advertised");
  assert.ok(advertised.has("m00004"), "c1 after the carrier must still be advertised");
});
