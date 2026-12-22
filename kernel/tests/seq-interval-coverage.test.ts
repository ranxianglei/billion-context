// #4316 layer 3 / #9120 — block coverage evidence migrates from content-hash
// id lists to unified-ledger seq ranges. The id path stays (unstamped
// traffic is byte-identical to today); the range path is additive and only
// ever claims what it can prove. #9120: a block's coverage is MULTIPLE
// rid(seq) intervals — one compression call can cover several disjoint
// segments (protected messages inside the fold range are holes), and a hole
// stays a hole instead of voiding the claim or being swallowed by a min/max
// span.
//
// Contracts staked (打桩):
//
//  S8   applyCompression over fully-stamped messages records the block's
//       coverage ranges (coveredRanges = the folded messages' min/max
//       ledgerSeq as ONE interval), and prune() suppresses ORIGINALS BY SEQ
//       even after every id was re-minted (the #4316 model-switch churn
//       shape: same messages, same seqs, brand-new content-hash ids).
//       Control: the same churned view WITHOUT stamps loses coverage
//       (documents today's hole).
//
//  S9   syncBlocks keeps a bounded block ACTIVE when the view carries its
//       seq coverage under re-minted ids (originals restored by a host that
//       re-stamps bytes). Control: unstamped churn deactivates the block.
//
//  S10  Honest degradation: a fold whose direct messages are not ALL stamped
//       records NO ranges (never guess a partial claim).
//
//  S11  Range merging is exact: a fold spanning a bounded consumed block
//       plus adjacent stamped messages records the contiguous union as ONE
//       interval; a fold spanning two blocks with a HOLE between them
//       records TWO intervals — the hole stays a hole (#9120: the retired
//       single [startSeq, endSeq] interval could not express this and voided
//       the claim instead).
//
//  S12  #9120 acceptance shape: a fold range with PROTECTED messages in the
//       middle truncates at the hole (kernel #3953) — the coverage claim
//       stops at the hole instead of stretching a min/max span over it, and
//       prune() keeps every protected-or-post-protected original visible
//       even under id churn (a swallowing span would have hidden them).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { prune } from "../src/prune.js";
import { syncBlocks } from "../src/sync.js";
import { defaultConfig } from "../src/config.js";
import type { CoreMessage } from "../src/types.js";

const LONG = "stamped ledger interval fixture body ";

function stampMsg(
  id: string,
  seq: number,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text: LONG.repeat(60), ledgerSeq: seq };
}

/** A stamped history: 60 messages, seqs 1..60, alternating roles. */
function stampedHistory(): { messages: CoreMessage[]; state: ReturnType<typeof createInitialState> } {
  const messages: CoreMessage[] = [];
  for (let i = 1; i <= 60; i++) {
    messages.push(stampMsg(`s${i}`, i, i % 2 ? "user" : "assistant"));
  }
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return { messages, state };
}

function fold(core: ReturnType<typeof createCore>, state: ReturnType<typeof createInitialState>, messages: CoreMessage[], startRef: string, endRef: string, summary: string, protectedMessageIds?: Set<string>) {
  return core.applyCompression({
    ranges: [{ startRef, endRef, summary, topic: "interval" }],
    messages,
    state,
    config: defaultConfig(),
    ...(protectedMessageIds ? { protectedMessageIds } : {}),
  });
}

test("S8: stamped fold records the ledger ranges and survives id churn", () => {
  const core = createCore();
  const { messages, state } = stampedHistory();

  const res = fold(
    core, state, messages, "m00007", "m00020",
    "interval fold covering stamped messages seven through twenty with a summary long enough to satisfy the kernel minimum summary length gate for sure",
  );
  const block = res.state.blocks.find((b) => b.topic === "interval");
  assert.ok(block?.active, "fold must produce an active block");

  // (a) The block carries its coverage as ONE range (#9120 field).
  assert.deepEqual(block!.coveredRanges, [{ start: 7, end: 20 }],
    "coveredRanges = folded min..max ledgerSeq");
  // The retired #4316 fields are gone from new blocks.
  assert.equal((block as unknown as { startSeq?: unknown }).startSeq, undefined,
    "startSeq is retired (#9120)");
  assert.equal((block as unknown as { endSeq?: unknown }).endSeq, undefined,
    "endSeq is retired (#9120)");

  // (b) #4316 churn shape: the host re-sent every message with brand-new
  // content-hash ids (model switch / re-stamp) but the ledger seqs held.
  const churned: CoreMessage[] = messages.map((m, i) => ({
    ...m,
    id: `remint-${i}-${m.id}`,
  }));
  const pruned = prune(churned, res.state);
  const churnedFolded = pruned.filter(
    (m) => m.id.startsWith("remint-6-") || (m.ledgerSeq !== undefined && m.ledgerSeq >= 7 && m.ledgerSeq <= 20),
  );
  // The covered originals (seq 7..20) must be suppressed BY SEQ — they are
  // gone from the pruned view (only the injected summary carrier remains).
  assert.equal(
    churnedFolded.length, 0,
    "re-minted originals inside the coverage must stay folded (seq claim)",
  );
  assert.ok(
    pruned.some((m) => m.ledgerSeq === 6),
    "message just below the coverage stays visible",
  );
  assert.ok(
    pruned.some((m) => m.ledgerSeq === 21),
    "message just above the coverage stays visible",
  );

  // Control (documents today's hole): the same churned view WITHOUT stamps
  // loses coverage — the id path cannot match re-minted ids.
  const unstampedChurn = churned.map(({ ledgerSeq: _drop, ...rest }) => rest);
  const control = prune(unstampedChurn, res.state);
  assert.ok(
    control.some((m) => m.id.startsWith("remint-6-") || m.id === "remint-6-s7"),
    "control: unstamped churned original is NOT suppressed (id path miss)",
  );
});

test("S9: syncBlocks keeps a bounded block alive across stamped id churn", () => {
  const core = createCore();
  const { messages, state } = stampedHistory();

  const res = fold(
    core, state, messages, "m00007", "m00020",
    "sync interval fold: stamped messages seven through twenty folded so syncBlocks must keep the block alive when the seq coverage is present under re-minted ids",
  );
  const block = res.state.blocks.find((b) => b.topic === "interval");
  assert.ok(block?.active);

  // The host restored the originals with re-minted ids, no summary carrier.
  const churned: CoreMessage[] = messages.map((m, i) => ({
    ...m,
    id: `restore-${i}-${m.id}`,
  }));
  const synced = syncBlocks(churned, res.state);
  const after = synced.state.blocks.find((b) => b.blockId === block!.blockId);
  assert.equal(after?.active, true, "seq coverage present ⇒ block stays active");

  // Control: unstamped churn deactivates (documents the id-path behavior).
  const unstamped = churned.map(({ ledgerSeq: _drop, ...rest }) => rest);
  const controlSync = syncBlocks(unstamped, res.state);
  const controlBlock = controlSync.state.blocks.find((b) => b.blockId === block!.blockId);
  assert.equal(controlBlock?.active, false, "no ids, no stamps ⇒ block deactivates");
});

test("S10: partial stamping records no ranges (never guess)", () => {
  const core = createCore();
  const { messages, state } = stampedHistory();
  // Punch the stamp off one message inside the would-be fold range.
  const holey = messages.map((m) =>
    m.id === "s13" ? { ...m, ledgerSeq: undefined } : m,
  );
  const res = fold(
    core, state, holey, "m00007", "m00020",
    "partial stamp fold: one message in the range carries no ledger stamp so the block must honestly record no coverage ranges at all",
  );
  const block = res.state.blocks.find((b) => b.topic === "interval");
  assert.ok(block?.active);
  assert.equal(block!.coveredRanges, undefined, "no ranges when any folded message is unstamped");
});

test("S11: range merging is exact — adjacent union recorded, hole kept as a separate interval", () => {
  const core = createCore();
  const { messages, state } = stampedHistory();

  // b1 over [7..20].
  const first = fold(
    core, state, messages, "m00007", "m00020",
    "first bounded block over stamped messages seven through twenty, long enough summary text for the kernel minimum summary length gate",
  );
  const b1 = first.state.blocks.find(
    (b) => b.active && b.coveredRanges?.length === 1 && b.coveredRanges[0]!.start === 7 && b.coveredRanges[0]!.end === 20,
  );
  assert.ok(b1, "b1 must exist and be bounded");

  // Merge case: a fold whose range starts AT block b1's boundary and ends
  // above it (b1..m00025) consumes b1 and adds the adjacent stamped messages
  // — the contiguous union [7..25] must be recorded as ONE interval.
  const adjacent = fold(
    core, first.state, messages, b1!.blockId, "m00025",
    "boundary fold from block one up through message twenty-five so the merged coverage forms one contiguous interval from seven through twenty-five",
  );
  const merged = adjacent.state.blocks.find((b) => b.active && b.coveredRanges?.some((r) => r.end === 25));
  assert.ok(merged, "boundary+adjacent fold produces a bounded block");
  assert.deepEqual(merged!.coveredRanges, [{ start: 7, end: 25 }],
    "adjacent union merges into ONE interval");

  // Hole case (independent fixture): two bounded blocks with the middle of
  // the history DELETED by the host between them (the #4316 mid-history
  // truncation world). A fold spanning both records the EXACT union as TWO
  // intervals — #9120: the hole between them stays a hole (the retired
  // single interval could not express this and voided the claim instead).
  const fresh = stampedHistory();
  const left = fold(
    core, fresh.state, fresh.messages, "m00007", "m00015",
    "left bounded block over stamped messages seven through fifteen with a long enough summary text for the kernel gate",
  );
  const leftBlock = left.state.blocks.find(
    (b) => b.active && b.coveredRanges?.length === 1 && b.coveredRanges[0]!.start === 7 && b.coveredRanges[0]!.end === 15,
  );
  assert.ok(leftBlock);
  const right = fold(
    core, left.state, fresh.messages, "m00025", "m00035",
    "right bounded block over stamped messages twenty-five through thirty-five with a long enough summary text for the kernel gate",
  );
  const rightBlock = right.state.blocks.find(
    (b) => b.active && b.coveredRanges?.length === 1 && b.coveredRanges[0]!.start === 25 && b.coveredRanges[0]!.end === 35,
  );
  assert.ok(rightBlock);

  const holeyView = fresh.messages.filter(
    (m) => !(m.ledgerSeq !== undefined && m.ledgerSeq >= 18 && m.ledgerSeq <= 22),
  );
  const bridged = fold(
    core, right.state, holeyView, "m00007", "m00035",
    "fold across two bounded blocks whose coverage has a hole between them: the result records the exact union as two intervals and the hole stays uncovered",
  );
  const bridge = bridged.state.blocks.find(
    (b) => b.active && b.directBlockIds.includes(leftBlock!.blockId) && b.directBlockIds.includes(rightBlock!.blockId),
  );
  assert.ok(bridge, "the spanning fold consumed both bounded blocks");
  assert.deepEqual(bridge!.coveredRanges, [{ start: 7, end: 17 }, { start: 23, end: 35 }],
    "hole between segments ⇒ TWO intervals, exact union (#9120)");
});

test("S12: #9120 acceptance — protected messages inside the fold range are never swallowed by the coverage claim", () => {
  const core = createCore();
  const { messages, state } = stampedHistory();

  // The issue's shape: a fold range whose middle holds PROTECTED messages
  // (不许压、必须原样保留). Kernel #3953 semantics: the fold truncates at
  // the first protected message — everything from there on (protected and
  // post-protected alike) stays visible. The coverage claim must stop at
  // the hole: ONE interval [7..17], never a swallowing [7..35] span.
  const res = fold(
    core, state, messages, "m00007", "m00035",
    "fold across a protected hole: messages eighteen through twenty stay visible so the coverage records only the prefix interval and never a swallowing span",
    new Set(["m00018", "m00019", "m00020"]),
  );
  const block = res.state.blocks.find((b) => b.topic === "interval");
  assert.ok(block?.active, "fold must produce an active block");
  assert.deepEqual(block!.coveredRanges, [{ start: 7, end: 17 }],
    "coverage stops at the protected hole — never [7,35]");
  // The protected originals are NOT claimed as folded.
  for (const id of ["s18", "s19", "s20"]) {
    assert.ok(!block!.effectiveMessageIds.includes(id),
      `protected message ${id} must not be claimed as folded`);
  }

  // The #9120 swallow shape: under id churn the seq path must keep every
  // message at/after the hole visible (a min/max span claim would suppress
  // them — the retired host record stretched start..end over effectiveMessageIds
  // min/max and swallowed exactly these).
  const churned: CoreMessage[] = messages.map((m, i) => ({
    ...m,
    id: `churn-${i}-${m.id}`,
  }));
  const pruned = prune(churned, res.state);
  for (const seq of [18, 19, 20, 35]) {
    assert.ok(
      pruned.some((m) => m.ledgerSeq === seq),
      `protected-or-post-protected seq ${seq} stays visible under churn (not swallowed)`,
    );
  }
  // The covered prefix stays folded.
  assert.ok(!pruned.some((m) => m.ledgerSeq !== undefined && m.ledgerSeq >= 7 && m.ledgerSeq <= 17),
    "covered prefix 7..17 stays folded");
});
