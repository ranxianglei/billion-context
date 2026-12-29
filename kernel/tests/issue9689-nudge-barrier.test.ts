import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore, enterNudge, exitNudge } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import type { Config, CoreMessage } from "../src/types.js";

// #9689 phase 3: the nudge barrier. Mirrors the compress barrier contract:
// the decision layer (decideNudge) is PURE — it reads nudge state only through
// enterNudge and never mutates it; the execution layer (nudgeNode) stamps and
// writes back via exitNudge. These tests guard that the input state is never
// mutated by the decision layer (the estimateHoldStreak mutation is the exact
// regression this refactor removed).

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

test("nudge barrier endpoints: enterNudge reads the view, exitNudge writes a fresh state", () => {
  const state = createInitialState();
  state.nudge.lastNudgeShownTokens = 12345;
  const view = enterNudge(state);
  assert.equal(view.lastNudgeShownTokens, 12345, "enterNudge exposes the nudge view");
  const next = { ...view, lastNudgeShownTokens: 999 };
  const out = exitNudge(state, next);
  assert.equal(out.nudge.lastNudgeShownTokens, 999, "exitNudge writes the stamped view");
  assert.equal(state.nudge.lastNudgeShownTokens, 12345, "input state untouched");
  assert.notEqual(out, state, "exitNudge returns a fresh object");
});

test("nudge barrier: an estimate-source turn does not mutate the input nudge view (decideNudge is pure)", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = makeMessages(10);
  const state = createInitialState();
  // Seed a non-zero estimate hold so the pure-vs-mutating distinction is observable.
  state.nudge.estimateHoldStreak = 3;
  const inputNudgeBefore = structuredClone(state.nudge);
  const turn = core.processTurn({
    messages,
    state,
    config,
    tokenCount: 10000,
    tokenCountSource: "estimate",
  });
  // BARRIER: the input state's nudge view is untouched by the decision layer.
  assert.deepStrictEqual(
    state.nudge,
    inputNudgeBefore,
    "input state.nudge not mutated by the pure decision layer",
  );
  assert.equal(state.nudge.estimateHoldStreak, 3, "input hold streak untouched");
  // The computed next nudge lands on the RETURNED state only.
  assert.equal(
    turn.state.nudge.estimateHoldStreak,
    4,
    "hold streak advanced on the returned state",
  );
});
