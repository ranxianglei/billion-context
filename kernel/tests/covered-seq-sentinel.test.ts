// PR #4725 N1 — the -1/-1 "no claim" covered-seq sentinel.
//
// Host storage (store.ts / mysql.ts boundsForCovered) writes start_seq=-1 /
// end_seq=-1 when a block's covered raw ids cannot be resolved to transcript
// rows (migrated pre-unified-storage folds whose raws never re-ingest). The
// sentinel is ABSENCE of a positional claim, not an interval: the historical
// endSeq >= startSeq guard alone let it pass as a real interval (and its
// [0,0] predecessor suppressed the seq-0 message as already folded — silent
// content loss on migrated installs, permanent because folded raws never
// re-ingest).
//
// Contracts staked:
//
//  N1a  coveredSeqIntervals skips the -1/-1 sentinel (and skips each bound
//       separately when only one is negative); [0,0] REMAINS a real claim —
//       a block can genuinely cover just seq 0, so no [0,0] special case.
//
//  N1b  syncBlocks' seq-presence path (blockSeqPresent) treats the sentinel
//       as absent: a block whose ids churned away and whose only "evidence"
//       is the sentinel deactivates, while the same block with a real
//       interval covering a visible stamp stays active.
import { test } from "node:test";
import assert from "node:assert/strict";
import { coveredSeqIntervals } from "../src/prune.js";
import { syncBlocks } from "../src/sync.js";
import { createCore } from "../src/compress.js";
import { assignRefs } from "../src/refs.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import type { CompressionBlock, CoreMessage } from "../src/types.js";

const LONG = "sentinel interval fixture body ";

function sentinelBlock(overrides: Partial<CompressionBlock> = {}): CompressionBlock {
  return {
    blockId: "b1",
    runId: "r1",
    tier: 1,
    topic: "sentinel",
    summary: "sentinel fold summary",
    directBlockIds: [],
    compressedTokens: 100,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: 1,
    active: true,
    ...overrides,
  };
}

test("N1a: coveredSeqIntervals skips the -1/-1 no-claim sentinel", () => {
  const state = createInitialState();
  state.blocks = [
    sentinelBlock({ blockId: "sentinel", startSeq: -1, endSeq: -1 }),
    sentinelBlock({ blockId: "real", startSeq: 4, endSeq: 9 }),
    sentinelBlock({ blockId: "zero", startSeq: 0, endSeq: 0 }),
  ];
  const intervals = coveredSeqIntervals(state);
  assert.deepEqual(
    intervals,
    [
      { start: 4, end: 9 },
      { start: 0, end: 0 },
    ],
    "sentinel contributes nothing; real intervals (incl. [0,0]) survive",
  );
});

test("N1a control: negative bounds skip even when the pair is not -1/-1", () => {
  const state = createInitialState();
  state.blocks = [
    sentinelBlock({ blockId: "neg-start", startSeq: -1, endSeq: 5 }),
    sentinelBlock({ blockId: "neg-end", startSeq: 2, endSeq: -3 }),
    sentinelBlock({ blockId: "unbounded" }),
  ];
  assert.deepEqual(coveredSeqIntervals(state), [], "no interval can claim anything through a negative bound");
});

test("N1b: syncBlocks seq-presence treats the sentinel as absent", () => {
  const state = createInitialState();
  // #9062: coverage is the seq interval alone (no id path exists). A stamp
  // inside a REAL interval would keep the block alive; the sentinel must not.
  state.blocks = [
    sentinelBlock({ blockId: "gone", startSeq: -1, endSeq: -1 }),
  ];
  const visible: CoreMessage[] = [
    { id: "fresh-1", role: "user", contentType: "text", text: LONG.repeat(40), ledgerSeq: 5 },
  ];
  const synced = syncBlocks(visible, state);
  assert.equal(synced.state.blocks[0]!.active, false, "sentinel is not presence evidence");
  assert.deepEqual(synced.deactivated, ["gone"]);

  // Control: the same shape with a real interval covering the visible stamp
  // stays active (the S9 contract, guarding against over-skipping).
  const control = createInitialState();
  control.blocks = [
    sentinelBlock({ blockId: "kept", startSeq: 0, endSeq: 10 }),
  ];
  const controlSynced = syncBlocks(visible, control);
  assert.equal(controlSynced.state.blocks[0]!.active, true, "real interval still claims presence");
});

test("N1c: fold-time coverage claim treats a sentinel block as no claim (#9062)", () => {
    // #9062 retires the effectiveMessageIds id-path: coverage is the seq
    // interval alone. A migrated block whose raws never re-ingest carries the
    // -1/-1 sentinel and NOTHING else, so it has no foldable content — it is
    // never a nested/consumed block (blockVisibleInRange is false) and never
    // resolvable as a range endpoint (resolveAnchorIndex throws "consumed").
    // Re-folding b7..b7 is therefore a SAFE NO-OP: no new block, and the store
    // can never gain a -1/-1 bound from the attempt.
    //
    // This closes the Round-2 F2 bug structurally. OLD: resolveCoverageInterval
    // let {start:-1,end:-1} pass as a real segment and its adjacency rule
    // (next.start <= merged.end + 1) merged a direct seq-0 stamp onto the
    // sentinel, freezing startSeq=-1 on the NEW block (prune/sync then skip it
    // forever). With no id-path a sentinel is never consumed, so that merge can
    // no longer occur; resolveCoverageInterval's negative-bound guard stays as
    // belt-and-suspenders.
    const core = createCore();
    const body = "fold-time sentinel claim fixture body ";
    const messages: CoreMessage[] = [];
    for (let i = 0; i < 10; i++) {
        messages.push({ id: `s${i}`, role: i % 2 ? "assistant" : "user", contentType: "text", text: body.repeat(60), ledgerSeq: i });
    }
    const state = createInitialState();
    state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
    const sentinel = sentinelBlock({
        blockId: "b7", tier: 2, topic: "migrated",
        startSeq: -1, endSeq: -1,
    });
    state.blocks.push(sentinel);
    const res = core.applyCompression({
        ranges: [{ startRef: "b7", endRef: "b7", topic: "claimcheck", summary: "fold-time sentinel claim summary long enough to satisfy the kernel minimum summary length gate" }],
        messages, state,
        // preserveRecentTokens must be 0 too: its default tail-budget would
        // protect this short 8-message corpus wholesale.
        config: defaultConfig(100_000, { preserveRecentMessages: 0, preserveRecentTokens: 0 }),
    });
    // #9062: the sentinel is inert at fold-time — no new block is produced.
    const claimBlock = res.state.blocks.find((b) => b.topic === "claimcheck");
    assert.equal(claimBlock, undefined, "a sentinel block has no foldable content; re-folding it is a safe no-op, not a new block");
    // The store must not gain a -1/-1 positional claim from the attempt (the
    // old bug froze startSeq=-1 on a NEW block). The sentinel keeps -1/-1 by
    // design and is never consumed by a fold.
    const sentinelAfter = res.state.blocks.find((b) => b.blockId === "b7");
    assert.equal(sentinelAfter?.active, true, "the sentinel block is never consumed by a fold");
    assert.equal(sentinelAfter?.startSeq, -1, "the sentinel keeps its -1/-1 no-claim marker");
    for (const b of res.state.blocks) {
        if (b.blockId === "b7") continue;
        assert.notEqual(b.startSeq, -1, "no new block inherits the sentinel start bound");
        assert.notEqual(b.endSeq, -1, "no new block inherits the sentinel end bound");
    }
});
