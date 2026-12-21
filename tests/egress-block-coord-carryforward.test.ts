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
 * 2026-12-21 (#9052): resolution now PARSES the coverage ids — the rid is
 * inherent to the id (`r<rid>`, or `r<rid>#p<ordinal>` with the element
 * being the part row's own rid), so the coords no longer depend on view
 * membership at all: the collapse class is structurally dead (a D-retired
 * id parses just as well), and the msgid-keyed index (+ its bytes-id
 * fallback and pre-turn retired-view union) is gone. The carry-forward
 * stays the owner ruling — coords are a birth fact, so a block whose
 * coverage later changes (distillation) keeps its birth coords. Legacy ids
 * (host element ids, h_ hashes) carry no rid and honestly keep the 0/0
 * unknown-bounds shape. These tests drive `buildEgressBlockSnapshots` +
 * `diffBlockSet` directly — the exact pair the record legs call every turn.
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

// b1 covers flow ids r1..r3 → rids 1-3. The parse needs no view: the rid
// lives in the id.
const B1 = block();
const BIRTH = buildEgressBlockSnapshots(ledgerWith(B1));
const birthSnap = BIRTH.get("b1")!;

test("birth turn: coords parse from the coverage ids (r1..r3)", () => {
    assert.equal(birthSnap.startSeq, 1);
    assert.equal(birthSnap.endSeq, 3);
    assert.equal(birthSnap.startMsgid, "r1");
    assert.equal(birthSnap.endMsgid, "r3");
});

test("the fold shape: D-retired coverage still parses — view membership no longer gates the coords (#9052)", () => {
    // The incident's resolution input: the covered ids D-retire in the SAME
    // turn the block is built. Pre-#9052 the resolver unioned the pre-turn
    // view into its index; now the rid lives in the id, so re-resolution is
    // identical — the collapse class (#8242) is structurally dead.
    const again = buildEgressBlockSnapshots(ledgerWith(B1)).get("b1")!;
    assert.equal(again.startSeq, 1, "the covered ids parse regardless of view membership");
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
    // in as prev must NOT freeze the block — it resolves fresh (by parse;
    // pre-#9052 the fresh resolution collapsed to 0/0 without the views).
    const prev = new Map<string, EgressBlockSnapshot>([["b1", { ...birthSnap, reaped: true }]]);
    const current = buildEgressBlockSnapshots(ledgerWith(B1), prev).get("b1")!;
    assert.equal(current.startSeq, 1, "reaped prev → fresh resolution (the parse does not need the view)");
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
// #9052: the parse is total over the modern id space and honest about the
// legacy one — a coverage id with no rid in it keeps the 0/0 unknown-bounds
// shape (the msgids remain the self-contained keys, ruling 7439-2).
// ---------------------------------------------------------------------------

test("split parts: r<rid>#p<ordinal> parses through its element (the part's own rid)", () => {
    const B = block({ blockId: "b9", effectiveMessageIds: ["r2#p1", "r3"], directMessageIds: [] });
    const snap = buildEgressBlockSnapshots(ledgerWith(B)).get("b9")!;
    assert.equal(snap.startSeq, 2, "r2#p1's element (r2) IS the part row's rid");
    assert.equal(snap.endSeq, 3);
    assert.equal(snap.startMsgid, "r2#p1");
    assert.equal(snap.endMsgid, "r3");
});

test("legacy ids (host element ids, h_ hashes) honestly keep 0/0 — msgid bounds survive", () => {
    // Pre-#8781/#8997 shapes: no rid in the id. The 0/0 unknown-bounds shape
    // is the honest answer (ingest's contract for unresolvable coverage);
    // their way back onto the flow numbering is the h_→r<rid> migration
    // (#8997) / carrier retirement (#8279 §8.3).
    const host = block({ blockId: "b-host", effectiveMessageIds: ["a", "b"], directMessageIds: [] });
    const hs = buildEgressBlockSnapshots(ledgerWith(host)).get("b-host")!;
    assert.equal(hs.startSeq, 0);
    assert.equal(hs.endSeq, 0);
    assert.equal(hs.startMsgid, "a", "the msgid bound remains the self-contained key");
    assert.equal(hs.endMsgid, "b");
    const hash = block({ blockId: "b-hash", effectiveMessageIds: ["h_0000000000000001"], directMessageIds: [] });
    const hsn = buildEgressBlockSnapshots(ledgerWith(hash)).get("b-hash")!;
    assert.equal(hsn.startSeq, 0);
    assert.equal(hsn.endSeq, 0);
    assert.equal(hsn.startMsgid, "h_0000000000000001");
});
