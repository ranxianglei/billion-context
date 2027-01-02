import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import type { Config, CompressionBlock, CoreMessage } from "../src/types.js";

// #10266 P4/P3: a big fold leaves small old gaps; once the big content is
// folded the total pending drops below the benefit floor and the pressure
// nudge stops firing, stranding the gaps permanently (the rid126-181 leak:
// 8728 tok left between b1[2,124] and b10[182,202]). The stranded-island
// backfill fires a T1 nudge for old gaps left behind by folds even when the
// total pending is below the normal floor, so old islands never leak.

function buildConfig(overrides: Partial<Config> = {}): Config {
  const base = {
    tiers: { enabled: true, tier2Trigger: 1000, tier3Trigger: 2000 },
    nudge: {
      maxContextLimitPct: 0.9,
      minContextLimitPct: 0.45,
      frequency: 1,
      iterationThreshold: 15,
      force: "soft" as const,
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
    compress: { minCompressRange: 5000, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 1000000,
  };
  return { ...base, ...overrides };
}

function msg(id: string, role: CoreMessage["role"], chars: number): CoreMessage {
  return { id, role, contentType: "text", text: "x".repeat(chars) };
}

// 14 old messages (~5950 tok total: >= minCompressRange 5000, < floor 10000)
// + 6 newest messages covered by the latest fold.
function makeMessages(): CoreMessage[] {
  const out: CoreMessage[] = [];
  for (let i = 1; i <= 20; i++) {
    const id = `m${String(i).padStart(5, "0")}`;
    out.push(msg(id, i % 2 === 1 ? "user" : "assistant", i <= 14 ? 1700 : 1700));
  }
  return out;
}

function newestBlock(messages: CoreMessage[]): CompressionBlock {
  const ids = messages.slice(14).map((m) => m.id); // m00015..m00020
  return {
    blockId: "b9",
    runId: "r9",
    tier: 1,
    summary: "y".repeat(400),
    directMessageIds: ids,
    effectiveMessageIds: ids,
    directBlockIds: [],
    compressedTokens: 400,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: "young",
    active: true,
    startRef: "m00015",
    endRef: "m00020",
  };
}

test("#10266 P4: stranded old gaps below the benefit floor still fire a T1 backfill nudge under pressure", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = makeMessages();
  let state = createInitialState();
  state = core.processTurn({ messages, state, config, tokenCount: 10000 }).state;
  state = { ...state, blocks: [newestBlock(messages)] };

  // usage 95% (pressure band), total T1 pending ~5950 < floor 10000.
  const turn = core.processTurn({ messages, state, config, tokenCount: 950000 });
  assert.equal(turn.nudge.breakdown.emergencyOverride, 0, "95% < 98% emergency");
  assert.equal(turn.nudge.breakdown.overLimit, 1, "95% >= 90% pressure band");
  assert.equal(
    turn.nudge.shouldInject,
    true,
    "stranded old gaps (~5950 tok >= minCompressRange 5000) must backfill even below the 10000 floor",
  );
  assert.equal(turn.nudge.tier, 1, "backfill targets T1 (raw gaps)");
  assert.match(turn.nudge.reason, /backfill/i);
});

test("#10266 P4: no stranded gaps (newest fold covers the tail, nothing older) → no backfill, suppression intact", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = makeMessages();
  let state = createInitialState();
  state = core.processTurn({ messages, state, config, tokenCount: 10000 }).state;
  // A block covering EVERYTHING → no compressible raw range, no stranded gap.
  const ids = messages.map((m) => m.id);
  const coverAll: CompressionBlock = {
    ...newestBlock(messages),
    blockId: "b1",
    directMessageIds: ids,
    effectiveMessageIds: ids,
    startRef: "m00001",
    endRef: "m00020",
    summary: "x".repeat(928),
    compressedTokens: 232,
  };
  state = { ...state, blocks: [coverAll] };
  const turn = core.processTurn({ messages, state, config, tokenCount: 950000 });
  assert.equal(turn.nudge.shouldInject, false, "232 < floor and no stranded gap → suppressed (#198)");
});

test("#10266 P4: below minContextLimitPct the backfill does not fire (no low-usage spam)", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = makeMessages();
  let state = createInitialState();
  state = core.processTurn({ messages, state, config, tokenCount: 10000 }).state;
  state = { ...state, blocks: [newestBlock(messages)] };
  // usage 40% < minContextLimitPct 45% and below pressure band → no backfill.
  const turn = core.processTurn({ messages, state, config, tokenCount: 400000 });
  assert.equal(turn.nudge.shouldInject, false, "below pressure + below minContextLimitPct → quiet");
});
