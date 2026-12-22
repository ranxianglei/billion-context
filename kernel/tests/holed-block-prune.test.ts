// #9062 C1 — the CONSUME side of the multi-interval coverage contract.
//
// A holed fold (a compression range whose covered substrate has a gap — e.g.
// a system/tool sidecar inside the range that the kernel splits around) records
// its coverage as DISJOINT rid intervals (`intervals`), never a min-max
// bounding span (S11: a holed block must carry no `startSeq`/`endSeq`). The
// consume side (prune) must honour those intervals EXACTLY:
//
//   - messages inside a recorded interval are covered → pruned (they live on
//     in the block's summary);
//   - messages in a HOLE are NOT covered → they stay visible.
//
// This pins both directions. Under the old single-interval model a holed block
// carried no coverage at all, so prune kept everything (under-prune: the hole
// was indistinguishable from "nothing folded"); an over-reaching bounding span
// would have done the opposite (over-prune: swallowing the hole). Neither is
// acceptable — the disjoint intervals are the exact claim.
import { test } from "node:test";
import assert from "node:assert/strict";
import { prune } from "../src/prune.js";
import { createInitialState } from "../src/state.js";
import type { CompressionBlock, CoreMessage } from "../src/types.js";

function makeBlock(
  overrides: Partial<CompressionBlock> & { blockId: string },
): CompressionBlock {
  return {
    runId: "r1",
    tier: 1,
    summary: "summary",
    directBlockIds: [],
    createdAt: 0,
    survivedCount: 0,
    generation: "young",
    active: true,
    ...overrides,
  };
}

function seqMsg(id: string, seq: number): CoreMessage {
  return { id, role: "assistant", contentType: "text", text: id, ledgerSeq: seq };
}

// A holed block: covers seq [1,2] and [5,6], hole at [3,4]. NO startSeq /
// endSeq bounding (a holed fold must never carry one — S11).
function holedBlock(): CompressionBlock {
  return makeBlock({
    blockId: "b1",
    summary: "holed block summary",
    intervals: [
      { start: 1, end: 2 },
      { start: 5, end: 6 },
    ],
  });
}

const SIX = [1, 2, 3, 4, 5, 6].map((s) => seqMsg(`m${s}`, s));

test("#9062 C1: holed block prunes its interval members, keeps the hole", () => {
  const state = createInitialState();
  state.blocks.push(holedBlock());
  const result = prune(SIX, state, { injectSummaries: false });
  // Covered (seq 1,2,5,6) pruned; the hole (seq 3,4) survives — exact claim,
  // no over-prune (swallowing the hole) and no under-prune (keeping covered).
  assert.deepEqual(
    result.map((m) => m.id),
    ["m3", "m4"],
  );
});

test("#9062 C1: a holed block still renders its summary carrier (#3640/#3641)", () => {
  const state = createInitialState();
  state.blocks.push(holedBlock());
  const result = prune(SIX, state); // injectSummaries defaults to true
  const carrier = result.find((m) => m.id === "acp_summary_b1");
  assert.ok(carrier, "an active holed block owes its summary render even though it has no bounding span");
  // The hole stays visible next to the carrier; the interval members are gone.
  assert.ok(result.some((m) => m.id === "m3"), "hole message m3 survives");
  assert.ok(result.some((m) => m.id === "m4"), "hole message m4 survives");
  assert.equal(result.find((m) => m.id === "m1"), undefined, "covered m1 pruned");
  assert.equal(result.find((m) => m.id === "m5"), undefined, "covered m5 pruned");
});
