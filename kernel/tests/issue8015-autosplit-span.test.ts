// A mixed-tier merge trims the kept higher-tier block's ids out of the new
// block's coverage (auto-split, #7770). The block recorded the REQUESTED refs
// as its ledger span, so with a message-ref range the stored span claimed
// messages the kept block still owns: two active blocks with overlapping
// ledger spans, and a refold of the real coverage was judged
// "partially covered" (refold.ts containment).
//
// Pinned here: a trimmed fold records the covered frontier; the kept block's
// refs are not inside the new block's span; an untouched fold keeps the
// requested refs verbatim (control).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { resolveBlockSpan } from "../src/block-map.js";
import { blockCoveredIds } from "../src/state.js";
import { refToIndex } from "../src/refs.js";
import type { CompressionState, CoreMessage } from "../src/types.js";

function corpus(): CoreMessage[] {
  // #9062: every message carries its ledgerSeq (1-based position == ref
  // number), so each fold proves a contiguous rid interval — the same
  // stamped traffic the egress plane produces.
  return Array.from({ length: 40 }, (_, i) => ({
    id: `id${i}`,
    role: (i % 2 ? "assistant" : "user") as CoreMessage["role"],
    contentType: "text" as const,
    text: `message ${i} ` + "x".repeat(300),
    ledgerSeq: i + 1,
  }));
}

function config() {
  return defaultConfig(200000, {
    preserveRecentMessages: 2,
    preserveRecentTokens: 0,
    tiers: { enabled: true, tier2Trigger: 2, tier3Trigger: 3 },
    compress: { minCompressRange: 100, maxSummaryLength: 20000, minSummaryLength: 10 },
  });
}

function seed(messages: CoreMessage[]): CompressionState {
  return createCore().processTurn({
    messages,
    state: createInitialState(),
    config: config(),
    tokenCount: 100,
  }).state;
}

test("a message-ref auto-split records the covered frontier, not the request", () => {
  const core = createCore();
  const messages = corpus();
  let state = seed(messages);
  const ref = (id: string) => state.messageRefs.byRaw[id]!;
  const fold = (a: string, b: string, label: string) => {
    const r = core.applyCompression({
      ranges: [{ startRef: a, endRef: b, summary: `${label} ` + "s".repeat(60) }],
      messages,
      state,
      config: config(),
    });
    assert.equal(r.result.errors.length, 0, r.result.errors.join("; "));
    state = r.state;
    return r;
  };
  // b1 [2,9] and b2 [10,18] are contiguous, so their merge proves one
  // interval [2,18] — the #7770 strip of the kept block's coverage needs
  // blockCoveredIds(kept) to be provable too.
  fold(ref("id1"), ref("id8"), "b1");
  fold(ref("id9"), ref("id17"), "b2");
  fold("b1", "b2", "b3"); // tier-2 block spanning m00002..m00018
  fold(ref("id19"), ref("id25"), "b4");

  // message-ref range that covers the t2 block AND the t1 block: auto-split
  fold("m00002", "m00026", "mixed");
  const created = state.blocks[state.blocks.length - 1]!;
  const kept = state.blocks.find((b) => b.blockId === "b3")!;
  const span = resolveBlockSpan(created, state.messageRefs.byRaw)!;
  const keptSpan = resolveBlockSpan(kept, state.messageRefs.byRaw)!;

  assert.equal(kept.active, true, "the kept block stays active");
  assert.ok(
    refToIndex(span.startRef)! > refToIndex(keptSpan.endRef)!,
    `the new block must not claim the kept block's refs: span ${span.startRef}..${span.endRef} vs kept ${keptSpan.startRef}..${keptSpan.endRef}`,
  );
  // every ref inside the recorded span is actually covered by the block
  const owned = new Set(
    [...blockCoveredIds(messages, created)].map((id) =>
      state.messageRefs.byRaw[id],
    ),
  );
  for (let n = refToIndex(span.startRef)!; n <= refToIndex(span.endRef)!; n++) {
    const refText = `m${String(n).padStart(5, "0")}`;
    assert.ok(
      owned.has(refText),
      `recorded span ${span.startRef}..${span.endRef} covers ${refText}, which the block does not own`,
    );
  }
});

test("an untouched fold keeps the requested refs verbatim (control)", () => {
  const core = createCore();
  const messages = corpus();
  let state = seed(messages);
  const r = core.applyCompression({
    ranges: [{ startRef: "m00002", endRef: "m00010", summary: "plain " + "s".repeat(60) }],
    messages,
    state,
    config: config(),
  });
  assert.equal(r.result.errors.length, 0, r.result.errors.join("; "));
  const block = r.state.blocks[r.state.blocks.length - 1]!;
  assert.equal(block.startRef, "m00002");
  assert.equal(block.endRef, "m00010");
});
