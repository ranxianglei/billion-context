import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { summaryMessageId } from "../src/prune.js";
import { assignRefs } from "../src/refs.js";
import type { CompressionState, Config, CoreMessage } from "../src/types.js";

// Regression tests for billion-context-pi#199: a message-ref range whose
// entire content is already owned by active block(s) — the range spans only
// a rendered summary plus always-protected compress tool pairs — must NOT
// create a block. The real session looped 33 times: each call produced an
// empty same-tier rewrite (directMessageIds: []) that reported
// blocksCreated=1 (fake success) while the model's view stayed identical,
// so it repeated the identical call forever.

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function toolCallMsg(
  id: string,
  toolName: string,
  callId: string,
  args: string,
): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName,
    toolCallId: callId,
    text: args,
  };
}

function toolResultMsg(id: string, callId: string, text: string): CoreMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolCallId: callId,
    text,
  };
}

function config(overrides: Partial<Config> = {}): Config {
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
      tier2GrowthMultiplier: 1.5,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: ["compress"],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    ...overrides,
  };
}

function makeState(
  specs: {
    blockId: string;
    startSeq?: number;
    endSeq?: number;
  }[],
): CompressionState {
  const state = createInitialState();
  state.blocks = specs.map((spec) => ({
    blockId: spec.blockId,
    runId: "r1",
    tier: 1 as const,
    topic: undefined,
    summary: `T1 summary for ${spec.blockId}.`,
    // #9062: coverage is the rid interval itself — a spec without
    // startSeq/endSeq seeds a block that covers nothing (no msgid fallback).
    // The fixtures below fold pre-prune originals whose rows are absent from
    // the post-prune view, so no ledger interval can be proven for them; the
    // guards here key off the summary anchor, not coverage.
    ...(spec.startSeq !== undefined && spec.endSeq !== undefined
      ? { startSeq: spec.startSeq, endSeq: spec.endSeq }
      : {}),
    directBlockIds: [],
    compressedTokens: 100,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: "young" as const,
    active: true,
  }));
  state.nextBlockId = specs.length + 1;
  return state;
}

// The looped session's post-prune view shape: the only messages left between
// the two anchors are the rendered summary of the active block and the
// always-protected compress tool-call pairs bracketing it.
function loopedView(): CoreMessage[] {
  return [
    toolCallMsg("raw-1", "compress", "call-1", '{"content":[]}'),
    toolResultMsg("tool-1", "call-1", "▣ ACP | 70K → 12K tokens"),
    msg(summaryMessageId("b1"), "T1 summary for b1.", "system"),
    toolCallMsg("raw-6", "compress", "call-2", '{"content":[]}'),
    toolResultMsg("tool-2", "call-2", "▣ ACP | 57K → 55K tokens"),
  ];
}

function withRefs(
  messages: CoreMessage[],
  state: CompressionState,
): CompressionState {
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  return state;
}

test("#199: message-ref range that only re-wraps an active block is rejected, not fake-success", () => {
  const core = createCore();
  const cfg = config();
  const messages = loopedView();
  const state = withRefs(
    messages,
    makeState([
      {
        blockId: "b1",
      },
    ]),
  );
  const startRef = state.messageRefs.byRaw["raw-1"]!;
  const endRef = state.messageRefs.byRaw["tool-2"]!;

  const applied = core.applyCompression({
    ranges: [{ startRef, endRef, summary: "S".repeat(80) }],
    messages,
    state,
    config: cfg,
  });

  // #4521: the re-wrap attempt is now the covered no-op — still zero blocks,
  // b1 untouched, but delivered as a success-shaped receipt with the
  // block-id guidance in warnings[] (the old hard error is exactly what the
  // looping session kept re-sending into 33 times).
  assert.equal(applied.result.blocksCreated, 0, "must not create a block");
  assert.equal(applied.result.errors.length, 0);
  assert.equal(applied.result.noop, true);
  const w = applied.result.warnings.join(" ");
  assert.match(w, /already covered by active block\(s\) b1/);
  assert.match(w, /b1\.\.b1|block ID/i);
  assert.match(w, /do not resend this range/);
  assert.equal(applied.state.blocks.length, 1, "no wrapper block appended");
  assert.equal(applied.state.blocks[0]!.active, true, "b1 must stay active");
});

test("#199: promote via block-boundary refs (b1..b1) still works after the guard", () => {
  const core = createCore();
  const cfg = config();
  const messages = loopedView();
  const state = withRefs(
    messages,
    makeState([
      {
        blockId: "b1",
      },
    ]),
  );

  const applied = core.applyCompression({
    ranges: [{ startRef: "b1", endRef: "b1", summary: "S".repeat(80) }],
    messages,
    state,
    config: cfg,
  });

  assert.deepEqual(applied.result.errors, []);
  assert.equal(applied.result.blocksCreated, 1);
  const newBlock = applied.state.blocks[applied.state.blocks.length - 1]!;
  assert.equal(newBlock.tier, 2);
  assert.deepEqual(newBlock.directBlockIds, ["b1"]);
  assert.equal(
    applied.state.blocks[0]!.active,
    false,
    "b1 consumed by promote",
  );
});

test("#199: message-ref range that pulls in NEW messages plus a nested block is still allowed", () => {
  const core = createCore();
  const cfg = config();
  // #9062: stamped with ledgerSeq (rid) by 1-based position, like production
  // hosts. raw-9 (seq 4) is the only foldable message in the range — the
  // compress pairs are protected and the summary anchors b1.
  const messages = [
    ...loopedView().slice(0, 3),
    msg("raw-9", "x".repeat(6000)),
    ...loopedView().slice(3),
  ].map((m, i) => ({ ...m, ledgerSeq: i + 1 }));
  const state = withRefs(
    messages,
    makeState([
      {
        blockId: "b1",
      },
    ]),
  );
  const startRef = state.messageRefs.byRaw["raw-1"]!;
  const endRef = state.messageRefs.byRaw["tool-2"]!;

  const applied = core.applyCompression({
    ranges: [{ startRef, endRef, summary: "S".repeat(80) }],
    messages,
    state,
    config: cfg,
  });

  assert.deepEqual(applied.result.errors, []);
  assert.equal(applied.result.blocksCreated, 1);
  const newBlock = applied.state.blocks[applied.state.blocks.length - 1]!;
  // #9062: coverage is the rid interval. The new block consumed b1, whose
  // pre-prune originals are absent from the view and carry no ledger interval
  // — resolveCoverageInterval refuses to guess across an unbounded consumed
  // block, so the new block records NO interval and provably covers nothing
  // (the state-prune "unproven block" pattern). The fold itself is still
  // verified: blocksCreated=1 + no errors means the only foldable message
  // (raw-9) was consumed — had it been dropped the range would have noop'd
  // (empty filtered set) instead of creating a block.
  assert.equal(newBlock.startSeq, undefined, "unprovable merge — no interval");
  assert.equal(newBlock.endSeq, undefined, "unprovable merge — no interval");
  assert.deepEqual(newBlock.directBlockIds, ["b1"]);
});
