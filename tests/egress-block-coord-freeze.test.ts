/**
 * 2026-12-04 (owner ruling: a folded block's coords are frozen at birth):
 * regression for the spurious `egress_block_flow` U rows.
 *
 * The bug: `buildEgressBlockSnapshots` re-resolves `startSeq`/`endSeq` EVERY
 * turn against the live egress view. The block's covered rids are one-shot,
 * and the first turn after a fold they are D-retired — gone from BOTH the
 * current live view AND this turn's pre-turn view — so re-resolution collapses
 * the coords to 0/0 (or, when the block's pinned head rid survives, regresses
 * them). `snapshotEqual` compares the coord fields, so each collapse/regression
 * emits a spurious U, and the collapsed value is written back to the
 * materialized state — permanently losing the birth coords.
 *
 * The fix (`freezeBlockCoords`): an existing (non-reaped) block keeps the four
 * coord fields it already stored; only a brand-new block (I) carries freshly
 * resolved coords. Kernel-owned fields (active, one/full, …) still diff.
 *
 * These tests drive `buildEgressBlockSnapshots` + `freezeBlockCoords` +
 * `diffBlockSet` directly — the exact trio `ledgerEgressBlocks` (egress leg)
 * and the unified-leg recorder (store.ts) call every turn.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    buildEgressBlockSnapshots,
    diffBlockSet,
    freezeBlockCoords,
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

test("full fold: WITHOUT freeze the coords collapse to 0/0 and diff emits a spurious U", () => {
    // After the fold, rids 1-3 are D-retired: gone from the live view AND from
    // this turn's pre-turn view (both empty of them — the incident shape).
    const postFoldView = [row(4, "d")]; // only the new message remains
    const current = buildEgressBlockSnapshots(ledgerWith(B1), postFoldView, []);
    const s = current.get("b1")!;
    assert.equal(s.startSeq, 0, "collapse: unresolvable against the post-fold view");
    assert.equal(s.endSeq, 0);

    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);
    const ops = diffBlockSet(prev, current);
    const u = ops.filter((o) => o.type === "U" && o.blockId === "b1");
    assert.equal(u.length, 1, "without the freeze the coord collapse emits a spurious U");
});

test("full fold: WITH freeze the coords stay at birth and no U is emitted", () => {
    const postFoldView = [row(4, "d")];
    const current = buildEgressBlockSnapshots(ledgerWith(B1), postFoldView, []);
    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);
    freezeBlockCoords(prev, current);

    const s = current.get("b1")!;
    assert.equal(s.startSeq, 1, "frozen at birth");
    assert.equal(s.endSeq, 3);
    assert.equal(s.startMsgid, "a");
    assert.equal(s.endMsgid, "c");

    const ops = diffBlockSet(prev, current);
    assert.deepEqual(ops.filter((o) => o.blockId === "b1"), [], "no block op for b1 after the freeze");
});

test("partial fold: the pinned head survives, the rest retire — freeze prevents the regression", () => {
    // The incident's b1: its pinned first rid (1 = m00001) survives every turn,
    // but the rest (rids 2-3) are D-retired. Without the freeze the coords
    // regress (endSeq 3 → 1); with it they stay at birth.
    const partialView = [row(1, "a")]; // only the pinned head survives
    const current = buildEgressBlockSnapshots(ledgerWith(B1), partialView, []);
    assert.equal(current.get("b1")!.endSeq, 1, "regresses to the last resolvable rid");

    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);
    const uBefore = diffBlockSet(prev, current).filter((o) => o.type === "U" && o.blockId === "b1");
    assert.equal(uBefore.length, 1, "without the freeze the regression emits a spurious U");

    freezeBlockCoords(prev, current);
    assert.equal(current.get("b1")!.endSeq, 3, "frozen back to the birth bound");
    const ops = diffBlockSet(prev, current);
    assert.deepEqual(ops.filter((o) => o.blockId === "b1"), [], "no block op after the freeze");
});

test("a fresh block still carries resolved coords (freeze leaves new blocks alone)", () => {
    const prev = new Map<string, EgressBlockSnapshot>(); // empty table
    const current = buildEgressBlockSnapshots(ledgerWith(B1), LIVE);
    freezeBlockCoords(prev, current);

    const s = current.get("b1")!;
    assert.equal(s.startSeq, 1);
    assert.equal(s.endSeq, 3);

    const ops = diffBlockSet(prev, current);
    const i = ops.filter((o) => o.type === "I" && o.blockId === "b1");
    assert.equal(i.length, 1, "fresh block emits I with resolved coords");
    assert.equal(i[0]!.snapshot.startSeq, 1);
    assert.equal(i[0]!.snapshot.endSeq, 3);
});

test("a legitimate state change (generation/full) still diffs after the freeze", () => {
    // The freeze touches ONLY the four coord fields — a real state change must
    // still produce a U, or the block plane goes blind.
    const postFoldView = [row(4, "d")];
    const staleLedger = ledgerWith(B1); // generation young, full = 3-count content
    const current = buildEgressBlockSnapshots(staleLedger, postFoldView, []);
    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);

    // Advance the block's full content (the generation bump): same coords that
    // would collapse, but a genuinely different `full`.
    const bumped = { ...staleLedger };
    (bumped.blockContents.get("b1") as { one: unknown | null; full: unknown }).full = { text: "distilled", count: 1 };
    const currentBumped = buildEgressBlockSnapshots(bumped, postFoldView, []);
    freezeBlockCoords(prev, currentBumped);

    const ops = diffBlockSet(prev, currentBumped);
    const u = ops.filter((o) => o.type === "U" && o.blockId === "b1");
    assert.equal(u.length, 1, "a real full-content change still emits a U");
    // …and the coords in that U stay frozen, not collapsed:
    assert.equal(u[0]!.snapshot.startSeq, 1);
    assert.equal(u[0]!.snapshot.endSeq, 3);
    void current;
});
