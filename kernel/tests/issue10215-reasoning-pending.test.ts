import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { countMessageTokens, defaultCountTokens } from "../src/tokenize.js";
import type { Config, CoreMessage } from "../src/types.js";

// #10215 stage 3 (4b): the reasoning floor is ORDINARY reasoning attached to
// ordinary shell/read/edit/grep calls (decisive verification: the problem
// session has ZERO compress calls). With 方案B (INV1 turn-integrity withdrawal
// removed, stage 2) an ordinary fully-compressible turn folds its reasoning
// atomically, so the reasoning mass enters recommendedRanges and pendingByTier
// T1 counts it — the nudge / acp-status no longer have a reasoning blind spot.
// These tests prove the mass is counted and surfaced, with and without.

const R = 8000; // reasoning mass per call (host-projected thinkingTokens)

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

// Two ordinary assistant turns, each a shell/read tool-call carrying reasoning
// (thinkingTokens sidecar — the verified problem-session shape: reasoning_content
// on tool-calls), its paired tool-result, and a closing assistant text. A final
// user message keeps the reasoning turns off the latest-message edge.
function ordinaryTurns(withReasoning: boolean): CoreMessage[] {
  const tt = withReasoning ? R : undefined;
  const sidecar = tt !== undefined ? { thinkingTokens: tt } : {};
  return [
    { id: "m0", role: "user", contentType: "text", text: "do the task" },
    { id: "m1", role: "assistant", contentType: "tool-call", toolName: "shell", toolCallId: "c1", text: "run ls", ...sidecar },
    { id: "m2", role: "tool", contentType: "tool-result", toolCallId: "c1", text: "file list output here" },
    { id: "m3", role: "assistant", contentType: "text", text: "turn 1 done" },
    { id: "m4", role: "user", contentType: "text", text: "next" },
    { id: "m5", role: "assistant", contentType: "tool-call", toolName: "read", toolCallId: "c2", text: "read f", ...sidecar },
    { id: "m6", role: "tool", contentType: "tool-result", toolCallId: "c2", text: "file contents here" },
    { id: "m7", role: "assistant", contentType: "text", text: "turn 2 done" },
    { id: "m8", role: "user", contentType: "text", text: "latest question" },
  ];
}

function runHardOverflow(messages: CoreMessage[]) {
  const core = createCore();
  const config = buildConfig();
  let state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  // First turn stamps a baseline; second turn is a hard overflow (150% of the
  // 100000 window) so the 4a HARD-OVERFLOW min-benefit bypass is in play.
  state = core.processTurn({ messages, state, config, tokenCount: 10000 }).state;
  return core.processTurn({ messages, state, config, tokenCount: 150000 });
}

test("4b: ordinary reasoning mass on shell/read calls is counted in pendingT1", () => {
  const withR = runHardOverflow(ordinaryTurns(true));
  const withoutR = runHardOverflow(ordinaryTurns(false));

  // The nudge fires at hard overflow and targets T1 (raw compressible mass).
  assert.equal(withR.nudge.shouldInject, true, "hard overflow must nudge");
  assert.equal(withR.nudge.tier, 1, "reasoning mass is T1 raw compressible");
  assert.match(withR.nudge.reason ?? "", /HARD-OVERFLOW/, "4a bypass label");

  // The reasoning mass (2 calls x R) is counted: pendingT1 rises by exactly 2R.
  const delta = withR.nudge.breakdown.pendingT1 - withoutR.nudge.breakdown.pendingT1;
  assert.equal(delta, 2 * R, "pendingT1 must include the full ordinary reasoning mass");
  assert.ok(
    withR.nudge.breakdown.pendingT1 >= 2 * R,
    "pendingT1 carries at least the reasoning floor",
  );

  // The surfaced compressible ranges carry the reasoning-bearing calls' mass.
  const rangeTokens = withR.nudge.compressibleRanges.reduce((s, r) => s + r.tokens, 0);
  assert.equal(rangeTokens, withR.nudge.breakdown.pendingT1, "ranges sum == pendingT1");
  const reasoningRanges = withR.nudge.compressibleRanges.filter((r) => r.tokens >= R);
  assert.equal(reasoningRanges.length, 2, "both reasoning-bearing turns are surfaced as compressible");
});

test("4b: reasoning is visible to acp-status via compressibleRanges tokens", () => {
  const turn = runHardOverflow(ordinaryTurns(true));
  // acp-status renders the same recommendedRanges the nudge consumes; each
  // reasoning-bearing range's metered tokens include the thinking payload.
  const first = turn.nudge.compressibleRanges.find((r) => r.startRef === "m00001");
  assert.ok(first, "first turn range surfaced");
  const baseFirst = countMessageTokens({ text: "do the task" })
    + countMessageTokens({ text: "run ls" })
    + countMessageTokens({ text: "file list output here" })
    + countMessageTokens({ text: "turn 1 done" });
  assert.equal(first!.tokens, baseFirst + R, "range tokens include the call's reasoning sidecar");
});

test("4b: separate contentType:reasoning message mass is counted in pendingT1", () => {
  // The wire codecs also mint reasoning as a standalone assistant reasoning
  // message (types.ts:5-6). Its visible text is metered like any message; with
  // INV1 removed it folds with its turn and is counted, not withdrawn.
  const reasoningText = "deep reasoning step ".repeat(800); // ~ large visible mass
  const reasoningTokens = defaultCountTokens(reasoningText);
  const messages: CoreMessage[] = [
    { id: "m0", role: "user", contentType: "text", text: "do the task" },
    { id: "m1", role: "assistant", contentType: "reasoning", text: reasoningText },
    { id: "m2", role: "assistant", contentType: "tool-call", toolName: "shell", toolCallId: "c1", text: "run ls" },
    { id: "m3", role: "tool", contentType: "tool-result", toolCallId: "c1", text: "file list output here" },
    { id: "m4", role: "assistant", contentType: "text", text: "turn 1 done" },
    { id: "m5", role: "user", contentType: "text", text: "latest question" },
  ];
  const stripped: CoreMessage[] = messages.filter((m) => m.contentType !== "reasoning");
  const withR = runHardOverflow(messages);
  const withoutR = runHardOverflow(stripped);
  assert.equal(withR.nudge.shouldInject, true);
  const delta = withR.nudge.breakdown.pendingT1 - withoutR.nudge.breakdown.pendingT1;
  assert.equal(delta, reasoningTokens, "standalone reasoning message mass is counted in pendingT1");
});
