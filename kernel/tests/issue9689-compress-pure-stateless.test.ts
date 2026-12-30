import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCore,
  compressPure,
  enterCompression,
  exitCompression,
} from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import type { Config, CoreMessage } from "../src/types.js";

function msg(id: string, text: string, role: CoreMessage["role"] = "assistant"): CoreMessage {
  return { id, role, contentType: "text", text };
}

function config(): Config {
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
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
  };
}

// Build a realistic post-compression state via the real adapter, then extract
// the compression-domain inputs for compressPure.
function buildState() {
  const core = createCore();
  const state = createInitialState();
  const ids = ["u1", "a1", "b1", "c1", "d1", "e1", "f1", "g1", "h1", "i1"];
  const messages = ids.map((id) => msg(id, "lorem ipsum dolor sit amet ".repeat(20)));
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  const res = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00005", summary: "recap of the first span" }],
    messages,
    state,
    config: config(),
  });
  return { core, state: res.state, messages, res };
}

function pureInput(state: ReturnType<typeof createInitialState>, messages: CoreMessage[]) {
  return {
    messages,
    blocks: state.blocks,
    messageRefs: state.messageRefs,
    ranges: [{ startRef: "m00006", endRef: "m00010", summary: "recap of the second span" }],
    config: config(),
    deadRefs: state.deadRefs,
    hiddenOrphanRefs: state.hiddenOrphanRefs,
    nextBlockId: state.nextBlockId,
    nextRunId: state.nextRunId,
    compressionCount: state.stats.compressionCount,
    now: 12345,
  };
}

test("setup: the adapter compresses the first span into one block", () => {
  const { res } = buildState();
  assert.equal(res.result.blocksCreated, 1, "baseline compression creates one block");
});

test("compressPure is deterministic: same input -> identical output (statelessness)", () => {
  const { state, messages } = buildState();
  const input = pureInput(state, messages);
  const out1 = compressPure(input);
  const out2 = compressPure(input);
  assert.deepStrictEqual(out2, out1, "two calls with the same input must be byte-identical");
  // The input must not be mutated by either call.
  assert.equal(state.blocks.length, 1, "input blocks not mutated");
  assert.equal(state.stats.compressionCount, 1, "input stats not mutated");
  assert.equal(state.nextBlockId, input.nextBlockId, "input nextBlockId not mutated");
});

test("compressPure committed product creates a block and carries no pressure fields", () => {
  const { state, messages } = buildState();
  const input = pureInput(state, messages);
  const out = compressPure(input);
  assert.equal(out.kind, "committed", "fresh span compresses through the pure core");
  if (out.kind === "committed") {
    assert.ok(out.blocksCreated >= 1, "expected at least one block");
    assert.equal(out.blocks.length, 2, "two blocks after compressing the second span");
  }
  // The pure result carries ONLY compression-domain products; no pressure field
  // (nudge / latches / timestamps / sweep) ever appears in it.
  const outKeys = Object.keys(out);
  const forbidden = [
    "nudge",
    "terminalStreak",
    "viewLatches",
    "emergencyTruncateLatch",
    "renderDeferredRefs",
    "tsStamps",
    "pendingOrphanSweepMinRef",
    "sweptOrphanCallIds",
  ];
  for (const key of forbidden) {
    assert.ok(!outKeys.includes(key), "compressPure result must not contain pressure field " + key);
  }
});

test("barrier: enterCompression exposes only the consumer view; exitCompression preserves the producer domain", () => {
  const { state } = buildState();
  // Seed producer-side fields with distinctive values so we can prove the
  // barrier never touches them.
  state.nudge.lastNudgeShownTokens = 4242;
  state.stats.compressionCount = 7;
  state.terminalStreak = 3;
  state.tsStamps = { m00001: 111, m00002: 222 };

  // enterCompression: the view carries exactly the six consumer fields and none
  // of the producer domain.
  const view = enterCompression(state);
  const viewKeys = Object.keys(view).sort();
  assert.deepStrictEqual(viewKeys, [
    "blocks",
    "deadRefs",
    "hiddenOrphanRefs",
    "messageRefs",
    "nextBlockId",
    "nextRunId",
  ]);
  for (const producerField of [
    "nudge",
    "stats",
    "terminalStreak",
    "tsStamps",
    "tokenSnapshot",
    "rules",
    "viewLatches",
    "emergencyTruncateLatch",
    "renderDeferredRefs",
    "pendingOrphanSweepMinRef",
    "sweptOrphanCallIds",
    "absorbed",
  ]) {
    assert.ok(
      !viewKeys.includes(producerField),
      "enterCompression view must not carry producer field " + producerField,
    );
  }

  // exitCompression: writes the consumer product back and leaves the producer
  // domain byte-identical.
  const product = { blocks: [], deadRefs: undefined, nextBlockId: 99, nextRunId: 88 };
  exitCompression(state, product);
  assert.deepEqual(state.blocks, [], "consumer blocks written back");
  assert.equal(state.nextBlockId, 99, "nextBlockId written back");
  assert.equal(state.nextRunId, 88, "nextRunId written back");
  // Producer domain untouched by the barrier.
  assert.equal(state.nudge.lastNudgeShownTokens, 4242, "nudge untouched by barrier");
  assert.equal(state.stats.compressionCount, 7, "stats untouched by barrier");
  assert.equal(state.terminalStreak, 3, "terminalStreak untouched by barrier");
  assert.deepEqual(state.tsStamps, { m00001: 111, m00002: 222 }, "tsStamps untouched by barrier");
});
