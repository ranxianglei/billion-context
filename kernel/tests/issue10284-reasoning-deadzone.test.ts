import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import type { Config, CoreMessage } from "../src/types.js";

// #10284: nudge went silent on reasoning-heavy sessions and the context
// exploded. The benefit/size floor measured VISIBLE chars only; a turn with a
// large thinkingTokens reasoning sidecar but little visible text was judged
// sub-threshold (T1 effective 0), so at usage 92-99% the min-benefit gate
// suppressed the nudge while ~50% of the context was reclaimable reasoning.
// The egress plane has no emergency-truncate valve (#9235), so suppression in
// the over-limit band had no fallback -> explosion. Fix: the floor measures
// ADDITIVE reclaimable mass = visible chars + reasoningTokens*4 consistently
// across recommend (mergeRangesToThreshold), nudge (pendingByTier) and apply
// (evaluateCompressRangeGate), so reasoning mass counts and the nudge fires.
// Additive (not max(chars,tokens*4)) preserves the #57/#70 CJK real-chars
// caliber for pure visible text.

const R = 8000; // reasoning tokens per call (host-projected thinkingTokens)

function buildConfig(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: {
      maxContextLimitPct: 0.75,
      minContextLimitPct: 0.45,
      frequency: 1,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.05,
      growthFloor: 6000,
      growthCap: 50000,
      minGrowthFloor: 5000,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.95,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    // Real benefit floor (chars). The bug only manifests with a nonzero floor.
    compress: { minCompressRange: 5000, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    egressPlaneOn: true,
    ...overrides,
  };
}

// Reasoning-heavy ordinary turns: tiny visible text, large thinkingTokens.
function turns(withReasoning: boolean): CoreMessage[] {
  const sidecar = withReasoning ? { thinkingTokens: R } : {};
  return [
    { id: "m0", role: "user", contentType: "text", text: "go" },
    { id: "m1", role: "assistant", contentType: "tool-call", toolName: "shell", toolCallId: "c1", text: "ls", ...sidecar },
    { id: "m2", role: "tool", contentType: "tool-result", toolCallId: "c1", text: "ok" },
    { id: "m3", role: "assistant", contentType: "text", text: "done" },
    { id: "m4", role: "user", contentType: "text", text: "next" },
    { id: "m5", role: "assistant", contentType: "tool-call", toolName: "read", toolCallId: "c2", text: "cat", ...sidecar },
    { id: "m6", role: "tool", contentType: "tool-result", toolCallId: "c2", text: "ok" },
    { id: "m7", role: "assistant", contentType: "text", text: "done" },
    { id: "m8", role: "user", contentType: "text", text: "latest" },
  ];
}

// Over-limit (90%) but NOT hard overflow (<100%): the dead-zone band where the
// egress plane has no truncate valve and the min-benefit gate used to suppress.
function runOverLimit(messages: CoreMessage[]) {
  const core = createCore();
  const config = buildConfig();
  let state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  state = core.processTurn({ messages, state, config, tokenCount: 10000 }).state;
  return core.processTurn({ messages, state, config, tokenCount: 90000 });
}

test("#10284: reasoning-heavy session nudges in the over-limit dead zone (egress, no truncate valve)", () => {
  const withR = runOverLimit(turns(true));
  assert.equal(withR.nudge.shouldInject, true, "reasoning mass must make the nudge fire at usage 90% on egress");
  assert.equal(withR.nudge.tier, 1, "reasoning mass is T1 raw compressible");
  assert.ok(
    withR.nudge.breakdown.pendingT1 >= 2 * R,
    `pendingT1 carries the reasoning floor (got ${withR.nudge.breakdown.pendingT1})`,
  );
  // The surfaced ranges carry the reasoning-bearing calls' reclaimable mass.
  const reasoningRanges = withR.nudge.compressibleRanges.filter((r) => r.tokens >= R);
  assert.ok(reasoningRanges.length >= 1, "reasoning-bearing turns surfaced as compressible");
});

test("#10284: control — genuinely low visible+reasoning mass still respects the benefit floor", () => {
  // No reasoning sidecar: tiny visible text only -> reclaimable mass below the
  // 5000 floor -> the nudge must NOT fire (the floor is not blanket-removed).
  const withoutR = runOverLimit(turns(false));
  assert.equal(withoutR.nudge.shouldInject, false, "low-mass session must not nudge (floor intact)");
});

test("#10284: apply gate accepts a reasoning-heavy range (recommend == apply, #847)", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = turns(true);
  let state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  state = core.processTurn({ messages, state, config, tokenCount: 10000 }).state;
  const turn = core.processTurn({ messages, state, config, tokenCount: 90000 });
  const range = turn.nudge.compressibleRanges.find((r) => r.tokens >= R);
  assert.ok(range, "a reasoning-heavy range is offered");
  // Folding the offered range must not be refused as below-min (the apply gate
  // uses the same reclaimable caliber as the recommender).
  const applied = core.applyCompression({
    state: turn.state,
    config,
    messages,
    ranges: [{ startRef: range!.startRef, endRef: range!.endRef, summary: "folded reasoning turn ".repeat(20) }],
  });
  // Assert the REAL outcome (Review B #1): a size-gate rejection surfaces as
  // result.errors ["Total compressible content too small ..."], not a
  // diagnostics field. The offered reasoning-heavy range must actually commit.
  assert.equal(applied.result.blocksCreated, 1, "reasoning-heavy range must fold (blocksCreated=1)");
  assert.deepEqual(applied.result.errors, [], "reasoning-heavy range must not be rejected below-min");
  assert.notEqual(applied.result.noop, true, "the fold must do real work, not no-op");
});
