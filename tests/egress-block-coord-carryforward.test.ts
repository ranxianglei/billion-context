/**
 * 2026-12-04 (#8242, owner ruling: coords computed ONCE at birth):
 * regression for the spurious `egress_block_flow` U rows.
 *
 * The bug: `buildEgressBlockSnapshots` re-resolved coverage EVERY turn
 * against the live egress view. The block's covered rids are one-shot, and
 * the first turn after a fold they are D-retired — gone from the view — so
 * re-resolution collapsed the coords to 0/0 (or regressed them when the
 * pinned head survived). `snapshotEqual` compares the coord fields, so each
 * collapse/regression emits a spurious U, and the collapsed value is written
 * back to the materialized state — permanently losing the birth coords.
 *
 * The fix (carry-forward): the stored block table (`prev`) is passed INTO the
 * build — an existing (non-reaped) block CARRIES its birth coverage forward
 * and is never re-resolved; only a brand-new block (I) resolves. Kernel-owned
 * fields (active, one/full, …) still diff. The gate-side twin is bit H9 in
 * scripts/gate/ledger/assert.mjs (U/D rows never move the I-row coords).
 *
 * 2026-12-21 (#9052): coords are the kernel's OWN proof of the fold's
 * coverage — recorded ONLY when the fold could prove the claim exact. The
 * build reads the structured proof directly: no id parsing, no view
 * membership, and the msgid-keyed index (+ its bytes-id fallback and
 * pre-turn retired-view union) is gone. The carry-forward stays the owner
 * ruling — coords are a birth fact, so a block whose coverage later changes
 * (distillation) keeps its birth coords. A block the kernel did NOT prove
 * honestly carries NO ranges (empty = unknown bounds). These tests drive
 * `buildEgressBlockSnapshots` + `diffBlockSet` directly — the exact pair
 * the record legs call every turn.
 *
 * 2026-12-22 (#9120): the coverage IS the kernel's MULTI-INTERVAL proof —
 * CompressionBlock.coveredRanges (rid/ledgerSeq space, a hole inside the
 * fold range stays a hole). The four coordinate fields (startMsgid/
 * endMsgid/startSeq/endSeq) are RETIRED: no msgid span, no min/max collapse.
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
        // #9120: the kernel's proof of the covered ranges — multiple rid
        // intervals (recorded ONLY when the fold proved the claim exact).
        coveredRanges: [{ start: 1, end: 3 }],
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

// b1 covers flow ids r1..r3 → the kernel proved the range [1,3]
// (coveredRanges). The build reads those intervals — no view, no id parse.
const B1 = block();
const BIRTH = buildEgressBlockSnapshots(ledgerWith(B1));
const birthSnap = BIRTH.get("b1")!;

test("birth turn: coverage is the kernel-proven ranges (r1..r3 → [{1,3}])", () => {
    assert.deepEqual(birthSnap.coveredRanges, [{ start: 1, end: 3 }]);
});

test("the fold shape: D-retired coverage still resolves — view membership no longer gates the coords (#9052)", () => {
    // The incident's resolution input: the covered ids D-retire in the SAME
    // turn the block is built. Pre-#9052 the resolver unioned the pre-turn
    // view into its index; now the coords are the kernel-proven
    // coveredRanges, so re-resolution is identical — the collapse class
    // (#8242) is structurally dead.
    const again = buildEgressBlockSnapshots(ledgerWith(B1)).get("b1")!;
    assert.deepEqual(again.coveredRanges, [{ start: 1, end: 3 }], "the kernel-proven ranges hold regardless of view membership");
    // …and with the birth table present, the carry-forward keeps them anyway.
    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);
    const ops = diffBlockSet(prev, buildEgressBlockSnapshots(ledgerWith(B1), prev));
    assert.deepEqual(ops.filter((o) => o.blockId === "b1"), [], "no block op for b1 — birth coords carry, parse agrees");
});

test("a coverage change still carries the birth coords (owner ruling #8242)", () => {
    // Distillation changed the block's coverage — coords are a birth fact:
    // the stored ones win, the new coverage does not move them.
    const changed = block({ effectiveMessageIds: ["r9", "r10"], directMessageIds: ["r9", "r10"], coveredRanges: [{ start: 9, end: 10 }] });
    const prev = new Map<string, EgressBlockSnapshot>([["b1", birthSnap]]);
    const current = buildEgressBlockSnapshots(ledgerWith(changed), prev).get("b1")!;
    assert.deepEqual(current.coveredRanges, [{ start: 1, end: 3 }], "carried forward from birth — the new coverage does not move the coords");
});

test("a fresh block resolves by parse even when the table is not empty", () => {
    // The carry-forward must NOT blanket-freeze: a brand-new block (absent
    // from prev) resolves and emits I with the kernel-proven ranges.
    const prev = new Map<string, EgressBlockSnapshot>([["b0", birthSnap]]);
    const current = buildEgressBlockSnapshots(ledgerWith(B1), prev).get("b1")!;
    assert.deepEqual(current.coveredRanges, [{ start: 1, end: 3 }]);
    const ops = diffBlockSet(prev, buildEgressBlockSnapshots(ledgerWith(B1), prev));
    const i = ops.filter((o) => o.type === "I" && o.blockId === "b1");
    assert.equal(i.length, 1, "fresh block emits I with resolved coords");
    assert.deepEqual(i[0]!.snapshot.coveredRanges, [{ start: 1, end: 3 }]);
});

test("a reaped prev entry never carries forward (defensive)", () => {
    // egressBlockView never returns reaped rows (they are physically
    // deleted), so this pins the defensive branch: a reaped snapshot handed
    // in as prev must NOT freeze the block — it resolves fresh (from the
    // kernel-proven ranges; no view needed).
    const prev = new Map<string, EgressBlockSnapshot>([["b1", { ...birthSnap, reaped: true }]]);
    const current = buildEgressBlockSnapshots(ledgerWith(B1), prev).get("b1")!;
    assert.deepEqual(current.coveredRanges, [{ start: 1, end: 3 }], "reaped prev → fresh resolution (the kernel proof needs no view)");
});

test("a legitimate state change (full content) still diffs with carried coords", () => {
    // The carry-forward touches ONLY the coverage — a real state change must
    // still produce a U, or the block plane goes blind.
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
    assert.deepEqual(u[0]!.snapshot.coveredRanges, [{ start: 1, end: 3 }]);
    assert.ok(currentBumped);
});

// ---------------------------------------------------------------------------
// #9052/#9120: coverage is the kernel's proof — a block the kernel did NOT
// prove (no coveredRanges) honestly carries NO ranges (empty = unknown
// bounds; the effectiveMessageIds remain the self-contained identity, ruling
// 7439-2). Coverage ids are never parsed, so their shape (part ids, legacy
// host/h_ ids) is irrelevant.
// ---------------------------------------------------------------------------

test("an unproven block (no kernel proof) honestly carries no ranges", () => {
    // The kernel records coveredRanges ONLY when the fold proved the claim
    // exact. An unattested fold leaves them absent — the honest empty shape
    // (the multi-interval form of the old 0/0 no-claim sentinel).
    const B = block({ blockId: "b-unproven", effectiveMessageIds: ["a", "b"], directMessageIds: [], coveredRanges: undefined });
    const snap = buildEgressBlockSnapshots(ledgerWith(B)).get("b-unproven")!;
    assert.deepEqual(snap.coveredRanges, []);
    assert.deepEqual(snap.effectiveMessageIds, ["a", "b"], "the ids remain the self-contained key");
});

test("coverage id shape does not gate the coords — they are the kernel proof, not a parse", () => {
    // Part ids / legacy ids in the coverage never move the coords: those come
    // from the kernel-proven coveredRanges. (Pre-#9052 the build parsed the
    // ids; now a coverage id is just the self-contained msgid key.)
    const B = block({ blockId: "b9", effectiveMessageIds: ["r2#p1", "r3"], directMessageIds: [], coveredRanges: [{ start: 2, end: 3 }] });
    const snap = buildEgressBlockSnapshots(ledgerWith(B)).get("b9")!;
    assert.deepEqual(snap.coveredRanges, [{ start: 2, end: 3 }], "the kernel-proven ranges, regardless of the coverage id shape");
});

test("a multi-interval coverage (hole) survives the build verbatim (#9120)", () => {
    // The whole point of #9120: a fold whose proof has a hole (protected
    // messages inside the range) records MULTIPLE intervals — the build must
    // never collapse them into a min/max span.
    const B = block({ blockId: "b-hole", coveredRanges: [{ start: 7, end: 17 }, { start: 23, end: 35 }] });
    const snap = buildEgressBlockSnapshots(ledgerWith(B)).get("b-hole")!;
    assert.deepEqual(snap.coveredRanges, [{ start: 7, end: 17 }, { start: 23, end: 35 }]);
    // …and the carry-forward keeps the multi-interval shape too.
    const prev = new Map<string, EgressBlockSnapshot>([["b-hole", snap]]);
    const again = buildEgressBlockSnapshots(ledgerWith(B), prev).get("b-hole")!;
    assert.deepEqual(again.coveredRanges, [{ start: 7, end: 17 }, { start: 23, end: 35 }]);
});
