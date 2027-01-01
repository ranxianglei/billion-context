// #9726: after the refold mechanism's removal, recompressing an already-covered
// range is the kernel's idempotent no-op receipt on BOTH host shapes — the
// pruned proxy (covered refs hidden from the view → "consumed") and the
// full-log host (nothing hidden → every counted range resolves "ok"). The
// full-log twin used to fall into the "too small, combine more" size arm that
// named no cover (#402's refold suffix named it, and that suffix died with the
// mechanism); now, when EVERY counted range is fully covered by active blocks,
// it routes to the same already-compressed no-op receipt. Mixed batches (a
// covered span + an uncovered span under the threshold) keep the refusal —
// there is real work left to re-plan.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import type { Config, CoreMessage } from "../src/types.js";

const LIMIT = 872_000;

function config(compress: Config["compress"]): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger:10 },
    nudge: {
      maxContextLimitPct: 0.75,
      minContextLimitPct: 0.05,
      frequency: 1,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.06,
      growthFloor: 50_000,
      growthCap: 50_000,
      minGrowthFloor: 22_500,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.98,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress,
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: LIMIT,
  };
}

function text(id: string, role: CoreMessage["role"], len = 3000): CoreMessage {
  return { id, role, contentType: "text", text: "x".repeat(len) };
}

function seed(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return state;
}

function foldCovered(messages: CoreMessage[]) {
  const core = createCore();
  const state = seed(messages);
  const folded = core.applyCompression({
    ranges: [{ startRef: "m00002", endRef: "m00004", summary: "work recap" }],
    messages,
    state,
    config: config({ minCompressRange: 100, maxSummaryLength: 20000, minSummaryLength: 1 }),
  });
  assert.equal(folded.result.errors.length, 0, folded.result.errors.join("; "));
  assert.equal(folded.result.blocksCreated, 1);
  return { core, folded };
}

test("#9726: full-log host — covered-span resubmit below the threshold is the idempotent no-op receipt naming the covering block", () => {
  const messages = [text("u0", "user"), text("a1", "assistant"), text("a2", "assistant"), text("a3", "assistant")];
  const { core, folded } = foldCovered(messages);
  const blockId = folded.state.blocks.find((b) => b.active)!.blockId;

  // Same span again with nothing hidden from the view, under a threshold the
  // (covered) text cannot reach: every counted range is fully covered.
  const retry = core.applyCompression({
    ranges: [{ startRef: "m00002", endRef: "m00004", summary: "work recap v2" }],
    messages,
    state: folded.state,
    config: config({ minCompressRange: 10000, maxSummaryLength: 20000, minSummaryLength: 1 }),
  });

  assert.equal(retry.result.errors.length, 0, retry.result.errors.join("; "));
  assert.equal(retry.result.blocksCreated, 0);
  assert.equal(retry.result.noop, true);
  const receipt = retry.result.warnings.join(" ");
  assert.match(receipt, /already compressed/, receipt);
  assert.ok(receipt.includes(blockId), `receipt must name the covering block ${blockId}: ${receipt}`);
  assert.match(receipt, /do not resend these ranges/);
  // The covered block is NOT rewritten — the refold in-place update is gone.
  assert.equal(retry.state.blocks.find((b) => b.active)!.summary, "work recap");
});

test("#9726: pruned host — covered-span resubmit (refs hidden) stays the #4521 no-op receipt", () => {
  const messages = [text("u0", "user"), text("a1", "assistant"), text("a2", "assistant"), text("a3", "assistant")];
  const { core, folded } = foldCovered(messages);

  const retry = core.applyCompression({
    ranges: [{ startRef: "m00002", endRef: "m00004", summary: "work recap v2" }],
    messages: [messages[0]!],
    state: folded.state,
    config: config({ minCompressRange: 100, maxSummaryLength: 20000, minSummaryLength: 1 }),
  });

  assert.equal(retry.result.errors.length, 0, retry.result.errors.join("; "));
  assert.equal(retry.result.blocksCreated, 0);
  assert.equal(retry.result.noop, true);
  assert.match(retry.result.warnings.join(" "), /already compressed/);
});

test("#9726: mixed batch (covered span + uncovered span under the threshold) keeps the refusal", () => {
  const messages = [
    text("u0", "user"),
    text("a1", "assistant"),
    text("a2", "assistant"),
    text("a3", "assistant"),
    text("u4", "user"),
  ];
  const { core, folded } = foldCovered(messages);

  // 9000 (covered) + 3000 (uncovered) = 12000 < 15000 → the gate fires, but
  // not every counted range is covered → size refusal, no no-op receipt.
  const retry = core.applyCompression({
    ranges: [
      { startRef: "m00002", endRef: "m00004", summary: "recap" },
      { startRef: "m00005", endRef: "m00005", summary: "tiny note" },
    ],
    messages,
    state: folded.state,
    config: config({ minCompressRange: 15000, maxSummaryLength: 20000, minSummaryLength: 1 }),
  });

  assert.equal(retry.result.blocksCreated, 0);
  assert.notEqual(retry.result.noop, true);
  const all = [...retry.result.errors, ...retry.result.warnings].join(" ");
  assert.match(all, /too small/i, all);
});
