/**
 * 2026-12-04 (#8242, owner ruling: coords computed ONCE at birth):
 * regression for the spurious `egress_block_flow` U rows.
 *
 * The bug: `buildEgressBlockSnapshots` re-resolved `startSeq`/`endSeq` EVERY
 * turn against the live egress view. The block's covered rids are one-shot,
 * and the first turn after a fold they are D-retired — gone from the view —
 * so re-resolution collapsed the coords to 0/0 (or regressed them when the
 * pinned head survived). `snapshotEqual` compares the coord fields, so each
 * collapse/regression emits a spurious U, and the collapsed value is written
 * back to the materialized state — permanently losing the birth coords.
 *
 * The fix (carry-forward): the stored block table (`prev`) is passed INTO the
 * build — an existing (non-reaped) block CARRIES its four coord fields
 * forward and is never re-resolved; only a brand-new block (I) resolves.
 * Kernel-owned fields (active, one/full, …) still diff. The gate-side twin is
 * bit H9 in scripts/gate/ledger/assert.mjs (U/D rows never move the I-row
 * coords).
 *
 * 2026-12-21 (#9052): coords are now the kernel's OWN proof of the fold's
 * coverage — CompressionBlock.startSeq/endSeq, recorded ONLY when the fold
 * could prove the claim exact (every direct folded message carried a
 * ledgerSeq). The build reads those structured fields directly: no id
 * parsing, no view membership, and the msgid-keyed index (+ its bytes-id
 * fallback and pre-turn retired-view union) is gone. The carry-forward
 * stays the owner ruling — coords are a birth fact, so a block whose
 * coverage later changes (distillation) keeps its birth coords. A block the
 * kernel did NOT prove honestly keeps the 0/0 unknown-bounds shape. These
 * tests drive `buildEgressBlockSnapshots` + `diffBlockSet` directly — the
 * exact pair the record legs call every turn.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    buildEgressBlockSnapshots,
    diffBlockSet,
    type EgressBlockSnapshot,
} from "../src/storage/egress-block.ts";
import { createInitialState, type CompressionBlock, type CompressionState } from "acp-kernel";

function block(over: Partial<CompressionBlock> = {}): CompressionBlock {
    return {
        blockId: "b1",
        runId: "r1",
        tier: 1,
        summary: "a summary",
        directMessageIds: ["r1", "r2", "r3"],
        effectiveMessageIds: ["r1", "r2", "r3"],
        // #9052: the kernel's proof of the covered range — the coords the
        // build reads (recorded ONLY when the fold proved the claim exact).
        startSeq: 1,
        endSeq: 3,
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

// b1 covers flow ids r1..r3 → the kernel proved the range [1,3] (startSeq/
// endSeq). The build reads those fields — no view, no id parse.
const B1 = block();
const BIRTH = buildEgressBlockSnapshots(ledgerWith(B1));
const birthSnap = BIRTH.get("b1")!;

test("birth turn: coords are the kernel-proven range (r1..r3 → [1,3])", () => {
    assert.equal(birthSnap.startSeq, 1);
    assert.equal(birthSnap.endSeq, 3);
    assert.equal(birthSnap.startMsgid, "r1");
    assert.equal(birthSnap.endMsgid, "r3");
});

test("the fold shape: D-retired coverage still resolves — view membership no longer gates the coords (#9052)", () => {
    // The incident's resolution input: the covered ids D-retire in the SAME
    // turn the block is built. Pre-#9052 the resolver unioned the pre-turn
    // view into its index; now the coords are the kernel-proven startSeq/
    // endSeq, so re-resolution is identical — the collapse class (#8242) is
    // structurally dead.
    const again = buildEgressBlockSnapshots(ledgerWith(B1)).get("b1")!;
    assert.equal(again.startSeq, 1, "the kernel-proven coords hold regardless of view membership");
    assert.equal(again.endSeq, 3);
    // …and with the birth table present, the carry-forward keeps them anyway.
    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);
    const ops = diffBlockSet(prev, buildEgressBlockSnapshots(ledgerWith(B1), prev));
    assert.deepEqual(ops.filter((o) => o.blockId === "b1"), [], "no block op for b1 — birth coords carry, parse agrees");
});

test("a coverage change still carries the birth coords (owner ruling #8242)", () => {
    // Distillation changed the block's coverage — coords are a birth fact:
    // the stored ones win, the new coverage does not move them.
    const changed = block({ effectiveMessageIds: ["r9", "r10"], directMessageIds: ["r9", "r10"] });
    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);
    const current = buildEgressBlockSnapshots(ledgerWith(changed), prev).get("b1")!;
    assert.equal(current.startSeq, 1, "carried forward from birth — the new coverage does not move the coords");
    assert.equal(current.endSeq, 3);
    assert.equal(current.startMsgid, "r1");
    assert.equal(current.endMsgid, "r3");
});

test("a fresh block resolves by parse even when the table is not empty", () => {
    // The carry-forward must NOT blanket-freeze: a brand-new block (absent
    // from prev) resolves and emits I with parsed coords.
    const prev = new Map<string, EgressBlockSnapshot>([["b0", birthSnap]]);
    const current = buildEgressBlockSnapshots(ledgerWith(B1), prev).get("b1")!;
    assert.equal(current.startSeq, 1);
    assert.equal(current.endSeq, 3);
    const ops = diffBlockSet(prev, buildEgressBlockSnapshots(ledgerWith(B1), prev));
    const i = ops.filter((o) => o.type === "I" && o.blockId === "b1");
    assert.equal(i.length, 1, "fresh block emits I with resolved coords");
    assert.equal(i[0]!.snapshot.startSeq, 1);
    assert.equal(i[0]!.snapshot.endSeq, 3);
});

test("a reaped prev entry never carries forward (defensive)", () => {
    // egressBlockView never returns reaped rows (they are physically
    // deleted), so this pins the defensive branch: a reaped snapshot handed
    // in as prev must NOT freeze the block — it resolves fresh (from the
    // kernel-proven coords; no view needed).
    const prev = new Map<string, EgressBlockSnapshot>([["b1", { ...birthSnap, reaped: true }]]);
    const current = buildEgressBlockSnapshots(ledgerWith(B1), prev).get("b1")!;
    assert.equal(current.startSeq, 1, "reaped prev → fresh resolution (the kernel-proven coords need no view)");
    assert.equal(current.endSeq, 3);
});

test("a legitimate state change (full content) still diffs with carried coords", () => {
    // The carry-forward touches ONLY the four coord fields — a real state
    // change must still produce a U, or the block plane goes blind.
    const staleLedger = ledgerWith(B1);
    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);
    // Advance the block's full content: same carried coords, but a genuinely
    // different `full`.
    const bumped = { ...staleLedger };
    (bumped.blockContents.get("b1") as { one: unknown | null; full: unknown }).full = { text: "distilled", count: 1 };
    const currentBumped = buildEgressBlockSnapshots(bumped, prev).get("b1")!;
    const ops = diffBlockSet(prev, buildEgressBlockSnapshots(bumped, prev));
    const u = ops.filter((o) => o.type === "U" && o.blockId === "b1");
    assert.equal(u.length, 1, "a real full-content change still emits a U");
    // …and the coords in that U stay at birth, not collapsed:
    assert.equal(u[0]!.snapshot.startSeq, 1);
    assert.equal(u[0]!.snapshot.endSeq, 3);
    assert.equal(u[0]!.snapshot.startMsgid, "r1");
    assert.equal(u[0]!.snapshot.endMsgid, "r3");
    assert.ok(currentBumped);
});

// ---------------------------------------------------------------------------
// #9052: coords are the kernel's proof — a block the kernel did NOT prove
// (no startSeq/endSeq) honestly keeps the 0/0 unknown-bounds shape (the
// msgids remain the self-contained keys, ruling 7439-2). Coverage ids are
// never parsed, so their shape (part ids, legacy host/h_ ids) is irrelevant.
// ---------------------------------------------------------------------------

test("an unproven block (no kernel coords) honestly keeps 0/0 — msgid bounds survive", () => {
    // The kernel records startSeq/endSeq ONLY when the fold proved the claim
    // exact. An unattested fold leaves them absent — the honest 0/0 shape
    // (ingest's contract for unresolvable coverage).
    const B = block({ blockId: "b-unproven", effectiveMessageIds: ["a", "b"], directMessageIds: [], startSeq: undefined, endSeq: undefined });
    const snap = buildEgressBlockSnapshots(ledgerWith(B)).get("b-unproven")!;
    assert.equal(snap.startSeq, 0);
    assert.equal(snap.endSeq, 0);
    assert.equal(snap.startMsgid, "a", "the msgid bound remains the self-contained key");
    assert.equal(snap.endMsgid, "b");
});

test("coverage id shape does not gate the coords — they are the kernel proof, not a parse", () => {
    // Part ids / legacy ids in the coverage never move the coords: those come
    // from the kernel-proven startSeq/endSeq. (Pre-#9052 the build parsed the
    // ids; now a coverage id is just the self-contained msgid key.)
    const B = block({ blockId: "b9", effectiveMessageIds: ["r2#p1", "r3"], directMessageIds: [], startSeq: 2, endSeq: 3 });
    const snap = buildEgressBlockSnapshots(ledgerWith(B)).get("b9")!;
    assert.equal(snap.startSeq, 2, "the kernel-proven range, regardless of the coverage id shape");
    assert.equal(snap.endSeq, 3);
    assert.equal(snap.startMsgid, "r2#p1");
    assert.equal(snap.endMsgid, "r3");
});
