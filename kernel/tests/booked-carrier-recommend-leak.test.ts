import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { buildCompressibleRanges } from "../src/recommend.js";
import { DefaultPlanStrategy } from "../src/plan-strategy.js";
import type { Config, CoreMessage } from "../src/types.js";

// Empty-compression leak (#9963 follow-up): a BOOKED ledger carrier — the
// acp_summary_bN row rebuilt verbatim from egress bytes — carries neither
// summaryOfBlockId nor toolCallId, and its text starts with the rendered <acp>
// tag (ledger bytes ARE the final wire JSON), so the recommender's
// SUMMARY_HEADER startsWith, isLiveCheckpointCarrier (needs summaryOfBlockId),
// and the #9800 measure-3 toolCallId scan ALL miss it. It leaked in as the START
// endpoint of every offered range; the plan door (isSummaryEndpoint) then
// rejected every such range → a 0-block no-op whose recovery hint re-advertised
// the same doomed range (self-sustaining loop → nudge suppression) while ~114K
// of genuinely foldable content sat untouched. The recommender must skip the
// carrier with the SAME id-based predicate the plan door uses, so ranges start
// at the first real message after it and every offer applies cleanly.

function config(): Config {
  return {
    tiers: { enabled: false },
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
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 20000, minSummaryLength: 1 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
  } as Config;
}

function msg(id: string, text: string, role: CoreMessage["role"] = "user"): CoreMessage {
  return { id, role, contentType: "text", text };
}

/** Fold a head into an active block, then rebuild the visible array the way the
 *  egress serve path does: the booked carrier (no summaryOfBlockId/toolCallId,
 *  <acp>-prefixed text) followed by fresh uncovered messages. */
function buildBookedCarrierScenario() {
  const core = createCore();
  let state = createInitialState();
  const head: CoreMessage[] = [
    msg("1", "h".repeat(2000)),
    msg("2", "a".repeat(2000), "assistant"),
    msg("3", "t".repeat(2000)),
    msg("4", "b".repeat(2000), "assistant"),
    msg("5", "u".repeat(2000)),
  ];
  state.messageRefs = assignRefs(head, { existing: state.messageRefs, nextIndex: 1 }).map;
  const first = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00005", summary: "head distillation" }],
    messages: head,
    state,
    config: config(),
  });
  assert.equal(first.result.blocksCreated, 1);
  state = first.state;
  const blockB1 = state.blocks[0]!;
  assert.ok(blockB1.active, "the folded block is active");

  // The booked ledger carrier: exact egress-rebuild shape. NO summaryOfBlockId,
  // NO toolCallId, role system, contentType text, text starting with the <acp>
  // tag (NOT the SUMMARY_HEADER) — every legacy carrier guard misses it.
  const carrier: CoreMessage = {
    id: `acp_summary_${blockB1.blockId}`,
    role: "system",
    contentType: "text",
    text: `<acp tokens="2.6K" type="text">m00256</acp>\n[Compressed conversation section] head distillation`,
  };
  const tail: CoreMessage[] = [
    msg("6", "q".repeat(3000)),
    msg("7", "r".repeat(3000), "assistant"),
    msg("8", "s".repeat(3000)),
    msg("9", "t".repeat(3000), "assistant"),
    msg("10", "v".repeat(3000)),
    msg("11", "w".repeat(3000), "assistant"),
  ];
  const messages = [carrier, ...tail];
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 6 }).map;
  const carrierRef = state.messageRefs.byRaw[carrier.id]!;
  assert.ok(carrierRef, "the carrier has a ref (it is a visible ledger row)");
  return { core, state, messages, carrier, carrierRef };
}

test("booked ledger carrier is never a recommended range endpoint; fresh content after it is advertised and applies cleanly", () => {
  const { core, state, messages, carrierRef } = buildBookedCarrierScenario();
  const cfg = config();
  const { compressible } = buildCompressibleRanges(messages, state, cfg);
  assert.ok(compressible.length > 0, "the fresh uncovered tail must still be advertised (not H2)");
  for (const r of compressible) {
    assert.notEqual(r.startRef, carrierRef, `carrier ${carrierRef} must not be a range START (the leak)`);
    assert.notEqual(r.endRef, carrierRef, `carrier ${carrierRef} must not be a range END`);
  }
  // recommend↔plan agreement: the plan door must accept every advertised range
  // (before the fix every offer started at the carrier and was summary-endpoint
  // rejected → the empty-plan no-op loop).
  const plan = new DefaultPlanStrategy().plan({
    candidates: compressible,
    messages,
    config: cfg,
    state,
  });
  assert.equal(plan.rejected.length, 0, `no advertised range may be plan-rejected: ${JSON.stringify(plan.rejected)}`);
  assert.equal(plan.ranges.length, compressible.length);
  // …and each applies cleanly (the executor folds real content, not a no-op).
  for (const r of plan.ranges) {
    const applied = core.applyCompression({
      ranges: [{ startRef: r.startRef, endRef: r.endRef, summary: "steady-state fold" }],
      messages,
      state: structuredClone(state),
      config: cfg,
    });
    assert.equal(applied.result.errors.length, 0, `advertised ${r.startRef}-${r.endRef} failed to apply: ${applied.result.errors.join("; ")}`);
    assert.ok((applied.result.blocksCreated ?? 0) > 0, "the fold must create a block, not a 0-block no-op");
  }
});

test("a range manually submitted starting at the booked carrier is still plan-rejected (the door is unchanged)", () => {
  const { state, messages, carrierRef } = buildBookedCarrierScenario();
  const lastRef = state.messageRefs.byRaw["11"]!;
  const plan = new DefaultPlanStrategy().plan({
    candidates: [{ startRef: carrierRef, endRef: lastRef, tokens: 100, chars: 400, count: 7 } as never],
    messages,
    config: config(),
    state,
  });
  assert.equal(plan.ranges.length, 0, "a carrier-start range is rejected by the door");
  assert.ok(plan.rejected.some((x) => x.reason === "summary-endpoint"), "rejection reason is summary-endpoint");
});
