import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import type { Config, CoreMessage } from "../src/types.js";

function config(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 2, tier3Trigger: 4 },
    nudge: {
      maxContextLimitPct: 0.55,
      minContextLimitPct: 0.45,
      frequency: 5,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.05,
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
  } as Config;
}

function msg(id: string, text: string, role: CoreMessage["role"] = "user"): CoreMessage {
  return { id, role, contentType: "text", text };
}

function assignAll(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return state;
}

function turns(n: number): CoreMessage[] {
  const out: CoreMessage[] = [];
  for (let i = 1; i <= n; i++) {
    out.push(msg("u" + i, "question " + i));
    out.push(msg("a" + i, "answer " + i, "assistant"));
  }
  return out;
}

// #9753: WHY did t2 not fire in the gate? The count path is OFF by default
// (tier2Trigger 1000) and the big-window marathon never built pressure, so a
// 6-turn run only ever made ~5 tier-1 blocks. This test pins the trigger
// contract: with a LOW tier2Trigger + enough tier-1 summary MASS to clear the
// min-pressure-benefit floor + high usage (pressure), decideNudge routes to
// T2 distillation. Surfaces the real decision path via core.processTurn.
test("#9753: t2 distillation triggers under pressure with enough tier-1 summary mass", () => {
  const core = createCore();
  const cfg = config();
  const messages = turns(4); // u1 a1 u2 a2 u3 a3 u4 a4
  let state = assignAll(messages);

  // Fold into TWO active tier-1 blocks, each with a LARGE summary so the
  // tier-2 pending mass (sum of tier-1 summary tokens) clears the
  // min-pressure-benefit floor (max(5000, limit*0.01) = 5000 here).
  const big = "x".repeat(24000); // ~6000 tokens each => ~12000 tier-2 pending
  const res = core.applyCompression({
    ranges: [
      { startRef: "m00001", endRef: "m00004", summary: big, topic: "batch-a" },
      { startRef: "m00005", endRef: "m00008", summary: big, topic: "batch-b" },
    ],
    messages,
    state,
    config: cfg,
  });
  assert.deepEqual(res.result.errors, [], "applyCompression must not error");
  state = res.state;

  const t1 = state.blocks.filter((b) => b.active && b.tier === 1);
  assert.equal(t1.length, 2, "need exactly 2 active tier-1 blocks to seed t2");

  // High usage => pressure. decideNudge should route to T2 (max pending,
  // tier-1 pending ~0 because everything is folded/covered).
  const turn = core.processTurn({ messages, state, config: cfg, tokenCount: 92_000 });
  assert.equal(
    turn.nudge.tier,
    2,
    "expected the nudge to route to T2 distillation, got tier=" +
      turn.nudge.tier +
      " reason=" +
      turn.nudge.reason,
  );
});

// Counter-case: the DEFAULT tier2Trigger (1000) means a handful of tier-1
// blocks never build count-ready t2 — this is the gate's situation. With the
// default trigger and modest mass, the nudge must NOT claim t2 is ready.
test("#9753: default tier2Trigger (1000) does NOT make a few t1 blocks count-ready", () => {
  const core = createCore();
  const cfg = config({ tiers: { enabled: true, tier2Trigger: 1000, tier3Trigger: 2000 } });
  const messages = turns(4);
  let state = assignAll(messages);
  const res = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00008", summary: "small recap", topic: "a" }],
    messages,
    state,
    config: cfg,
  });
  state = res.state;
  const t1 = state.blocks.filter((b) => b.active && b.tier === 1);
  assert.equal(t1.length, 1, "one tier-1 block seeded");
  // 1 block << 1000 => count path is not ready; with modest mass the nudge
  // must not route to t2 on the strength of the count alone.
  const turn = core.processTurn({ messages, state, config: cfg, tokenCount: 92_000 });
  assert.notEqual(
    turn.nudge.tier,
    2,
    "with tier2Trigger=1000 and 1 small t1 block, t2 must not be count-ready (got tier=" +
      turn.nudge.tier +
      ")",
  );
});

// THE pressure test: count path is OFF (tier2Trigger=1000, only 2 blocks), so
// t2 can ONLY fire via the token-pressure/mass path. Same high usage as the
// counter-case above, but the tier-1 summary MASS clears the min-pressure-
// benefit floor. If this routes to tier 2, t2 is pressure-driven (not count).
test("#9753: t2 fires by PRESSURE+MASS alone with the count path OFF (tier2Trigger=1000)", () => {
  const core = createCore();
  const cfg = config({ tiers: { enabled: true, tier2Trigger: 1000, tier3Trigger: 2000 } });
  const messages = turns(4);
  let state = assignAll(messages);
  const big = "x".repeat(24000); // ~6000 tok each => ~12000 tier-2 pending > minBenefit 5000
  const res = core.applyCompression({
    ranges: [
      { startRef: "m00001", endRef: "m00004", summary: big, topic: "batch-a" },
      { startRef: "m00005", endRef: "m00008", summary: big, topic: "batch-b" },
    ],
    messages,
    state,
    config: cfg,
  });
  assert.deepEqual(res.result.errors, [], "applyCompression must not error");
  state = res.state;
  const t1 = state.blocks.filter((b) => b.active && b.tier === 1);
  assert.equal(t1.length, 2, "2 active tier-1 blocks — but 2 << tier2Trigger 1000, count path OFF");
  const turn = core.processTurn({ messages, state, config: cfg, tokenCount: 92_000 });
  assert.equal(
    turn.nudge.tier,
    2,
    "t2 MUST fire via pressure+mass alone (count path off); got tier=" +
      turn.nudge.tier +
      " reason=" +
      turn.nudge.reason,
  );
});
