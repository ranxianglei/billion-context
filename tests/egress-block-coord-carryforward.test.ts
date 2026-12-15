/**
 * 2026-12-04 (#8242, owner ruling: coords computed ONCE at birth):
 * regression for the spurious `egress_block_flow` U rows.
 *
 * The bug: `buildEgressBlockSnapshots` re-resolved `startSeq`/`endSeq` EVERY
 * turn against the live egress view. The block's covered rids are one-shot,
 * and the first turn after a fold they are D-retired — gone from BOTH the
 * current live view AND this turn's pre-turn view — so re-resolution collapses
 * the coords to 0/0 (or, when the block's pinned head rid survives, regresses
 * them). `snapshotEqual` compares the coord fields, so each collapse/regression
 * emits a spurious U, and the collapsed value is written back to the
 * materialized state — permanently losing the birth coords.
 *
 * The fix (carry-forward): the stored block table (`prev`) is passed INTO the
 * build — an existing (non-reaped) block CARRIES its four coord fields forward
 * and is never re-resolved (when every block is carried, the view index is not
 * even built); only a brand-new block (I) resolves against the views.
 * Kernel-owned fields (active, one/full, …) still diff. The gate-side twin is
 * bit H9 in scripts/gate/ledger/assert.mjs (U/D rows never move the I-row
 * coords).
 *
 * These tests drive `buildEgressBlockSnapshots` + `diffBlockSet` directly —
 * the exact pair `ledgerEgressBlocks` (egress leg) and the unified-leg
 * recorder (store.ts) call every turn.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    buildEgressBlockSnapshots,
    diffBlockSet,
    type EgressBlockSnapshot,
} from "../src/storage/egress-block.ts";
import type { EgressViewRow } from "../src/storage/egress-state.ts";
import { createInitialState, type CompressionBlock, type CompressionState } from "acp-kernel";

/** A minimal valid egress view row (only rid/msgid/partNum matter to the
 *  coord resolver). */
function row(rid: number, msgid: string, partNum?: number): EgressViewRow {
    return {
        rid,
        msgid,
        partNum,
        tokens: 10,
        type: "user",
        bytes: JSON.stringify({ id: msgid, role: "user", content: "x" }),
    };
}

function block(over: Partial<CompressionBlock> = {}): CompressionBlock {
    return {
        blockId: "b1",
        runId: "r1",
        tier: 1,
        summary: "a summary",
        directMessageIds: ["a", "b", "c"],
        effectiveMessageIds: ["a", "b", "c"],
        directBlockIds: [],
        compressedTokens: 100,
        createdAt: 1_000,
        survivedCount: 0,
        generation: "young",
        active: true,
        ...over,
    };
}

function ledgerWith(b: CompressionBlock) {
    const state = createInitialState() as CompressionState;
    state.blocks = [b];
    const blockContents = new Map<string, { one: unknown | null; full: unknown }>([
        [b.blockId, { one: null, full: { text: "full block content", count: 3 } }],
    ]);
    return { state, blockContents };
}

// b1 covers rids 1-3 (elements a, b, c).
const B1 = block();
const LIVE = [row(1, "a"), row(2, "b"), row(3, "c")];

// Birth turn: the covered rids are all live → coords resolve to the span.
const BIRTH = buildEgressBlockSnapshots(ledgerWith(B1), LIVE);
const birthSnap = BIRTH.get("b1")!;

test("birth turn: coords resolve against the live view (rids 1-3)", () => {
    assert.equal(birthSnap.startSeq, 1);
    assert.equal(birthSnap.endSeq, 3);
    assert.equal(birthSnap.startMsgid, "a");
    assert.equal(birthSnap.endMsgid, "c");
});

test("full fold: WITHOUT the carry-forward the coords collapse to 0/0 and diff emits a spurious U", () => {
    // Negative control — the bug shape must still be reproducible WITHOUT the
    // carry-forward, or the regression tests below prove nothing. After the
    // fold, rids 1-3 are D-retired: gone from the live view AND from this
    // turn's pre-turn view (both empty of them — the incident shape).
    const postFoldView = [row(4, "d")]; // only the new message remains
    const current = buildEgressBlockSnapshots(ledgerWith(B1), postFoldView, []);
    const s = current.get("b1")!;
    assert.equal(s.startSeq, 0, "collapse: unresolvable against the post-fold view");
    assert.equal(s.endSeq, 0);

    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);
    const ops = diffBlockSet(prev, current);
    const u = ops.filter((o) => o.type === "U" && o.blockId === "b1");
    assert.equal(u.length, 1, "without the carry-forward the coord collapse emits a spurious U");
});

test("full fold: WITH the carry-forward the coords stay at birth and no U is emitted", () => {
    const postFoldView = [row(4, "d")];
    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);
    const current = buildEgressBlockSnapshots(ledgerWith(B1), postFoldView, [], prev);

    const s = current.get("b1")!;
    assert.equal(s.startSeq, 1, "carried forward from birth");
    assert.equal(s.endSeq, 3);
    assert.equal(s.startMsgid, "a");
    assert.equal(s.endMsgid, "c");

    const ops = diffBlockSet(prev, current);
    assert.deepEqual(ops.filter((o) => o.blockId === "b1"), [], "no block op for b1 after the carry-forward");
});

test("partial fold: the pinned head survives, the rest retire — the carry-forward prevents the regression", () => {
    // The incident's b1: its pinned first rid (1 = m00001) survives every turn,
    // but the rest (rids 2-3) are D-retired. Without the carry-forward the
    // coords regress (endSeq 3 → 1); with it they stay at birth.
    const partialView = [row(1, "a")]; // only the pinned head survives

    const noCarry = buildEgressBlockSnapshots(ledgerWith(B1), partialView, []);
    assert.equal(noCarry.get("b1")!.endSeq, 1, "without the carry-forward the coords regress to the last resolvable rid");

    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);
    const current = buildEgressBlockSnapshots(ledgerWith(B1), partialView, [], prev);
    assert.equal(current.get("b1")!.endSeq, 3, "carried back to the birth bound");
    const ops = diffBlockSet(prev, current);
    assert.deepEqual(ops.filter((o) => o.blockId === "b1"), [], "no block op after the carry-forward");
});

test("a fresh block still carries resolved coords even when the table is not empty", () => {
    // The carry-forward must NOT blanket-freeze: a brand-new block (absent
    // from prev) resolves against the views and emits I with fresh coords.
    const prev = new Map<string, EgressBlockSnapshot>([["b0", birthSnap]]);
    const current = buildEgressBlockSnapshots(ledgerWith(B1), LIVE, undefined, prev);

    const s = current.get("b1")!;
    assert.equal(s.startSeq, 1);
    assert.equal(s.endSeq, 3);

    const ops = diffBlockSet(prev, current);
    const i = ops.filter((o) => o.type === "I" && o.blockId === "b1");
    assert.equal(i.length, 1, "fresh block emits I with resolved coords");
    assert.equal(i[0]!.snapshot.startSeq, 1);
    assert.equal(i[0]!.snapshot.endSeq, 3);
});

test("a reaped prev entry never carries forward (defensive)", () => {
    // egressBlockView never returns reaped rows (they are physically
    // deleted), so this pins the defensive branch: a reaped snapshot handed
    // in as prev must NOT freeze the block — it resolves fresh.
    const postFoldView = [row(4, "d")];
    const prev = new Map<string, EgressBlockSnapshot>([["b1", { ...birthSnap, reaped: true }]]);
    const current = buildEgressBlockSnapshots(ledgerWith(B1), postFoldView, [], prev);
    const s = current.get("b1")!;
    assert.equal(s.startSeq, 0, "reaped prev → fresh resolution (0/0 against the post-fold view)");
    assert.equal(s.endSeq, 0);
});

test("a legitimate state change (full content) still diffs with carried coords", () => {
    // The carry-forward touches ONLY the four coord fields — a real state
    // change must still produce a U, or the block plane goes blind.
    const postFoldView = [row(4, "d")];
    const staleLedger = ledgerWith(B1); // full = 3-count content
    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);

    // Advance the block's full content: same carried coords, but a genuinely
    // different `full`.
    const bumped = { ...staleLedger };
    (bumped.blockContents.get("b1") as { one: unknown | null; full: unknown }).full = { text: "distilled", count: 1 };
    const currentBumped = buildEgressBlockSnapshots(bumped, postFoldView, [], prev);

    const ops = diffBlockSet(prev, currentBumped);
    const u = ops.filter((o) => o.type === "U" && o.blockId === "b1");
    assert.equal(u.length, 1, "a real full-content change still emits a U");
    // …and the coords in that U stay at birth, not collapsed:
    assert.equal(u[0]!.snapshot.startSeq, 1);
    assert.equal(u[0]!.snapshot.endSeq, 3);
    assert.equal(u[0]!.snapshot.startMsgid, "a");
    assert.equal(u[0]!.snapshot.endMsgid, "c");
});

// ---------------------------------------------------------------------------
// 2026-12-16 (audit F8 / gate R3b): idless (record-only) sessions resolve the
// coords through their citation-space core id (bytes.id). Every row carries
// msgid "" — the msgid-keyed index missed every covered id and the coords
// collapsed to the 0/0 unknown-bounds shape: the record-only variant of the
// #8098 lost-join class ("the block plane lost its join to the flow clock").
// ---------------------------------------------------------------------------

/** An idless view row: msgid "" (the plane issued no host id); the element's
 *  citation-space key lives in bytes.id (the kernel's content-hash mint). */
function idlessRow(rid: number, coreId: string, partNum?: number): EgressViewRow {
    return {
        rid,
        msgid: "",
        partNum,
        tokens: 10,
        type: "user",
        bytes: JSON.stringify({ id: coreId, role: "user", content: "x" }),
    };
}

test("idless birth: covered ids resolve via bytes.id when every msgid is '' (R3b/F8)", () => {
    const B = block({ blockId: "b9", effectiveMessageIds: ["h_aaa", "h_bbb", "h_ccc"], directMessageIds: ["h_aaa", "h_bbb", "h_ccc"] });
    const view = [idlessRow(1, "h_aaa"), idlessRow(2, "h_bbb"), idlessRow(3, "h_ccc")];
    const snap = buildEgressBlockSnapshots(ledgerWith(B), view).get("b9")!;
    assert.equal(snap.startSeq, 1);
    assert.equal(snap.endSeq, 3);
    assert.equal(snap.startMsgid, "h_aaa");
    assert.equal(snap.endMsgid, "h_ccc");
});

test("idless part rows: a bare element id spans the part rid range, #pN resolves exactly", () => {
    // A split element: the part rows share the element's core id; the wire id
    // renders as elem#pN (renderCoreId) and the coverage uses that form.
    const B = block({ blockId: "b9", effectiveMessageIds: ["h_split", "h_split#p1"], directMessageIds: [] });
    const view = [idlessRow(1, "h_split", 0), idlessRow(2, "h_split", 1), idlessRow(3, "h_other")];
    const snap = buildEgressBlockSnapshots(ledgerWith(B), view).get("b9")!;
    assert.equal(snap.startSeq, 1, "bare element id spans the part rid range");
    assert.equal(snap.endSeq, 2);
});

test("idless fold birth: D-retired coverage still resolves against the retired view", () => {
    // The fold shape: the covered rids D-retire in the SAME turn — they live
    // in the pre-turn (retired) view, not the live one.
    const B = block({ blockId: "b9", effectiveMessageIds: ["h_aaa", "h_bbb"], directMessageIds: [] });
    const retired = [idlessRow(1, "h_aaa"), idlessRow(2, "h_bbb")];
    const view = [idlessRow(3, "h_new")];
    const snap = buildEgressBlockSnapshots(ledgerWith(B), view, retired).get("b9")!;
    assert.equal(snap.startSeq, 1);
    assert.equal(snap.endSeq, 2);
});

test("idless coverage absent from BOTH views honestly keeps 0/0 (msgid bounds survive)", () => {
    const B = block({ blockId: "b9", effectiveMessageIds: ["h_gone"], directMessageIds: [] });
    const view = [idlessRow(1, "h_aaa")];
    const snap = buildEgressBlockSnapshots(ledgerWith(B), view, []).get("b9")!;
    assert.equal(snap.startSeq, 0);
    assert.equal(snap.endSeq, 0);
    assert.equal(snap.startMsgid, "h_gone", "the msgid bound remains the self-contained key");
});
