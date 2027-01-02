// #10137 — anchor localization by EXISTENCE, not liveness.
//
// #10019 (#9963) moved the anchor's LEGITIMACY to the append-only egress_flow
// (ever-issued = legitimate), but the anchor's POSITION/CUT, the reconcile
// scope, and the seed still rode the live view (egress_state, a deformable
// projection): a fold carrier takes the CURRENT max rid while sitting MID-view,
// so view rids are NOT monotonic and "first live row with rid >= anchorRid"
// drifts with folds. This file pins the three defect fixes:
//   1. cut: resolveAnchorSlot locates the fold D-range that retired the anchor
//      and cuts at the first live NON-CARRIER row above it — still-live rows
//      preceding the anchor's flow position are never dropped (multi-fold test).
//   2. reconcile: a dead anchor no longer SKIPS reconciliation — the scope is
//      the slot's RESIDENT live row (the covering carrier), so the orphan band
//      after it is retired (no duplicates, no resurrected folded content).
//   3. seed: an empty seed after a fold that covered the whole prefix is
//      legitimate (the carrier IS the seed's content) — assemble proceeds
//      instead of wedging the session with a "ledger corrupt" error.
// Plus the resolver's fail-closed branches (forged / inconsistent) and the
// #9496 anchor-lost path resolving dead cut rids through the same resolver.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    assembleIncrementalView,
    resolveAnchorSlot,
    IncrementalResendError,
} from "../src/server/egress-incremental.ts";
import type { EgressOpLogStore } from "../src/storage/egress-record.ts";

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";

const LOG = (): ((level: string, msg: string) => void) => () => {};

// --- mock rows -----------------------------------------------------------------

interface MockRow {
    rid?: number; msgid: string; partNum?: number; tokens: number; type: string;
    bytes: string; role?: string; direction?: "req" | "res";
}
const systemRow = (text: string): MockRow => ({ rid: 0, msgid: "egress-system", partNum: 0, tokens: 1, type: "system", bytes: text, role: "system", direction: "req" });
function coreRow(rid: number, id: string, role: "user" | "assistant", text: string, direction: "req" | "res"): MockRow {
    return { rid, msgid: id, partNum: 0, tokens: 1, type: "text", bytes: JSON.stringify({ id, role, contentType: "text", text }), role, direction };
}
/** A fold summary carrier: msgid acp_summary_<blockId>, type "acp_summary"
 *  (src/egress-fold-booking.ts) — a FIRST-CLASS live row, not the retired
 *  element, carrying its own (current-max-at-fold-time) rid. */
function carrierRow(rid: number, blockId: string, text: string): MockRow {
    const id = "acp_summary_" + blockId;
    return { rid, msgid: id, partNum: 0, tokens: 1, type: "acp_summary", bytes: JSON.stringify({ id, role: "assistant", contentType: "text", text }), role: "assistant", direction: "res" };
}

function mockStore(rows: MockRow[], issued: ReadonlySet<number> | ((rid: number) => boolean), foldRanges?: Array<{ start: number; end: number }>): EgressOpLogStore {
    const has = typeof issued === "function" ? issued : (rid: number) => issued.has(rid);
    return {
        egressStateView: () => rows as never,
        egressFlowHasRid: (_sid: string, rid: number) => has(rid),
        egressFoldRanges: () => foldRanges ?? [],
    } as unknown as EgressOpLogStore;
}

/** Manual probe hit (the probe itself is pinned elsewhere; assemble only reads
 *  these fields — same shape tests/repro-case2-dead-anchor.test.ts uses). */
function manualHit(anchorRid: number, extra: Record<string, unknown> = {}): never {
    return {
        anchorRid, anchorIndex: 0, total: 1, arrayKey: "messages",
        elementSpans: [], body: {} as never, imageProbeHit: true,
        protocol: "anthropic", bodySystemText: "",
        ...extra,
    } as never;
}

/** The multi-fold view used by the defect-1 pin. Rid-consistent history:
 *  rows 1..10 born (frontier 10); fold-one retires [3,4] with carrier rid 101
 *  spliced at the retired range's position; rows 102..110 born after; fold-two
 *  retires [8,9] with carrier rid 111 spliced at its position. View order:
 *  [sys, 1, 2, C1(101), 5, 6, 7, C2(111), 10] — rids NON-monotonic (101 sits
 *  mid-view above 5/6/7; 111 sits above 10), exactly the shape that breaks a
 *  position-based rid scan. */
const MULTI_ROWS: MockRow[] = [
    systemRow("SYS"),
    coreRow(1, "u1", "user", "row1text", "req"),
    coreRow(2, "a2", "assistant", "row2text", "res"),
    carrierRow(101, "fold1", "fold-one carrier"),
    coreRow(5, "u5", "user", "row5text", "req"),
    coreRow(6, "a6", "assistant", "row6text", "res"),
    coreRow(7, "u7", "user", "row7text", "req"),
    carrierRow(111, "fold2", "fold-two carrier"),
    coreRow(10, "a10", "assistant", "row10text", "res"),
];
const MULTI_ISSUED = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 101, 111]);
const MULTI_RANGES = [{ start: 3, end: 4 }, { start: 8, end: 9 }];

// --- resolveAnchorSlot: the one wheel ------------------------------------------

test("resolveAnchorSlot: a LIVE anchor resolves to its view index (master behavior)", () => {
    const st = mockStore(MULTI_ROWS, MULTI_ISSUED, MULTI_RANGES);
    const slot = resolveAnchorSlot({ view: MULTI_ROWS as never, st, sessionId: "s", anchorRid: 2 });
    assert.deepEqual(slot, { kind: "live", idx: 2 });
});

test("resolveAnchorSlot: a NEVER-ISSUED rid (forged) fails closed", () => {
    const st = mockStore(MULTI_ROWS, MULTI_ISSUED, MULTI_RANGES);
    assert.deepEqual(resolveAnchorSlot({ view: MULTI_ROWS as never, st, sessionId: "s", anchorRid: 99 }), { kind: "forged" });
    // rid < 1 (system/tools sentinels) can never be an anchor.
    assert.deepEqual(resolveAnchorSlot({ view: MULTI_ROWS as never, st, sessionId: "s", anchorRid: 0 }), { kind: "forged" });
});

test("resolveAnchorSlot: a fold-retired anchor cuts at the FIRST LIVE NON-CARRIER row above its D-range (carrier-inclusive seed)", () => {
    const st = mockStore(MULTI_ROWS, MULTI_ISSUED, MULTI_RANGES);
    // Anchor 9 died in fold-two's range [8,9]. The first live non-carrier row
    // above 9 is rid 10 (view idx 8) → cut BEFORE it (idx 7 = carrier C2):
    // the seed keeps 1,2,C1,5,6,7 AND C2 (the anchor's flow-sanctioned
    // survivor). A position-based rid scan would have hit C1 (rid 101 ≥ 9)
    // first and cut at idx 2 — dropping still-live 5,6,7 (#10137 defect 1).
    const slot = resolveAnchorSlot({ view: MULTI_ROWS as never, st, sessionId: "s", anchorRid: 9 });
    assert.equal(slot.kind, "folded");
    if (slot.kind !== "folded") return;
    assert.equal(slot.cutIdx, 7);
    assert.equal(slot.residentRid, 111); // the covering carrier is the resident
    assert.equal(slot.coverStart, 8);
    assert.equal(slot.coverEnd, 9);
});

test("resolveAnchorSlot: nothing live above the D-range → the cut falls at the view's last row (carrier-only seed is legitimate)", () => {
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "row1text", "req"), carrierRow(101, "fold1", "fold-one carrier")];
    const st = mockStore(rows, new Set([1, 2, 3, 101]), [{ start: 2, end: 3 }]);
    const slot = resolveAnchorSlot({ view: rows as never, st, sessionId: "s", anchorRid: 3 });
    assert.equal(slot.kind, "folded");
    if (slot.kind !== "folded") return;
    assert.equal(slot.cutIdx, 2); // view.length - 1 = the carrier
    assert.equal(slot.residentRid, 101);
});

test("resolveAnchorSlot: issued but no D-range covers it and not live → inconsistent (never a guess)", () => {
    const st = mockStore(MULTI_ROWS, MULTI_ISSUED, []);
    // rid 9 is issued (birth row) but the flow reports NO fold ranges → the
    // position cannot be located from existence → loud failure, not a guess.
    assert.deepEqual(resolveAnchorSlot({ view: MULTI_ROWS as never, st, sessionId: "s", anchorRid: 9 }), { kind: "inconsistent" });
});

// --- defect 1: the cut keeps still-live rows preceding the anchor -------------

test("assemble: #10137 defect 1 — a dead anchor under stacked folds keeps EVERY still-live row preceding its flow position", () => {
    // Client cites dead anchor 9 (retired by fold-two [8,9]). Pre-fix the cut
    // scanned the live view for the first rid ≥ 9 and hit carrier C1 (rid 101,
    // mid-view) — seeding only [sys, 1, 2] and DROPPING still-live 5, 6, 7
    // (the model missed a chunk this turn). The flow-decided cut keeps 5, 6, 7
    // AND both carriers.
    const st = mockStore(MULTI_ROWS, MULTI_ISSUED, MULTI_RANGES);
    const v = assembleIncrementalView({ hit: manualHit(9), st, sessionId: "s", log: LOG() });
    assert.ok(v !== null);
    const seedText = JSON.stringify(v.seed ?? []);
    assert.match(seedText, /row5text/, "still-live row 5 (preceding the anchor's flow position) stays in the seed (#10137 defect 1)");
    assert.match(seedText, /row6text/, "still-live row 6 stays in the seed (#10137 defect 1)");
    assert.match(seedText, /row7text/, "still-live row 7 stays in the seed (#10137 defect 1)");
    assert.match(seedText, /fold-one carrier/, "the earlier fold's carrier stays in the seed");
    assert.match(seedText, /fold-two carrier/, "the anchor's OWN covering carrier is in the seed (flow-sanctioned survivor — a different row from the dead element)");
    assert.doesNotMatch(seedText, /row10text/, "row 10 sits ABOVE the anchor's flow position — it is tail territory, not seed");
});

// --- defect 2: a dead anchor no longer skips reconciliation -------------------

test("assemble: #10137 defect 2 — a dead-but-behind anchor RECONCILES, scoped by the slot's resident (the covering carrier)", () => {
    // View: [sys, r1(1), C(101, covers [2,3]), r2(4), r3(5)]. The client cites
    // dead anchor 2; the server's last issued anchor is 5 (a reply was booked
    // after the client's anchor and its delivery was lost → r2/r3 are orphans).
    // Pre-fix (#10019) a dead anchor SKIPPED the reconcile — the orphan band
    // stayed live forever and the resent tail re-booked as fresh rids
    // (duplicates / resurrected folded content). Now the reconcile fires with
    // the slot RESIDENT (the covering carrier, rid 101 — a LIVE row buildReconcileOps
    // can scope) as the reconcile anchor.
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "row1text", "req"),
        carrierRow(101, "fold1", "fold-one carrier"),
        coreRow(4, "a4", "assistant", "row4text", "res"),
        coreRow(5, "a5", "assistant", "row5text", "res"),
    ];
    const st = mockStore(rows, new Set([1, 2, 3, 4, 5, 101]), [{ start: 2, end: 3 }]);
    const v = assembleIncrementalView({ hit: manualHit(2), st, sessionId: "s", log: LOG(), lastAnchorRid: 5 });
    assert.equal(v.reconcile, true, "a dead-but-behind anchor must reconcile (#10137 defect 2 — never skip)");
    assert.equal(v.reconcileAnchorRid, 101, "the reconcile scope is the slot RESIDENT (the covering carrier — a live row), not the dead rid");
    const seedText = JSON.stringify(v.seed ?? []);
    assert.match(seedText, /row1text/, "the seed keeps the rows before the anchor's slot");
    assert.match(seedText, /fold-one carrier/, "the seed keeps the covering carrier");
});

test("assemble: #10137 defect 2 — a dead anchor AT the issued anchor does not reconcile (not behind)", () => {
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "row1text", "req"),
        carrierRow(101, "fold1", "fold-one carrier"),
        coreRow(4, "a4", "assistant", "row4text", "res"),
    ];
    const st = mockStore(rows, new Set([1, 2, 3, 4, 101]), [{ start: 2, end: 3 }]);
    // lastAnchorRid === the dead anchor's own rid (2): the client is exactly at
    // the server's last issued anchor → no orphan band → no reconcile, no fail.
    const v = assembleIncrementalView({ hit: manualHit(2), st, sessionId: "s", log: LOG(), lastAnchorRid: 2 });
    assert.ok(v !== null);
    assert.ok(v.reconcile !== true, "an anchor equal to the issued one is not behind — no reconcile");
});

// --- defect 3: an empty seed after a full-cover fold is legitimate -------------

test("assemble: #10137 defect 3 — a fold that covered the whole prefix yields an EMPTY seed and assemble PROCEEDS (no wedge)", () => {
    // View holds only the system row: the fold retired everything at/below the
    // anchor's slot and the carrier itself was later folded away (or the cut
    // landed on head rows). Pre-fix this threw "the egress ledger prefix did
    // not rebuild into a usable seed" — the session wedged exactly like #9963
    // with a misleading corruption error. An empty seed is a legitimate
    // existence-based state: the model continues from the tail.
    const rows = [systemRow("SYS")];
    const st = mockStore(rows, new Set([1, 2]), [{ start: 1, end: 2 }]);
    const v = assembleIncrementalView({ hit: manualHit(1), st, sessionId: "s", log: LOG() });
    assert.ok(v !== null, "an empty seed must PROCEED, not wedge the session (#10137 defect 3)");
    assert.equal(v.seedCount, 0);
    assert.equal(v.core.length, 0);
});

// --- the #9496 anchor-lost path resolves dead cut rids through the same wheel --

test("assemble: #9496 anchor-lost — a FOLD-RETIRED fork stamp cuts at its flow position instead of hard-failing", () => {
    // The fork element's own stamp (anchorLostRid=2) names a row fold-one
    // retired ([2,3]); the issued anchor (lastAnchorRid=1) is behind it.
    // Pre-#10137 the cut rode the live view: the dead stamp resolved to no
    // live row and the fallback hard-failed ("no live ledger cut rid"). Now the
    // SAME resolver places the dead stamp by its D-range: cut before rid 4
    // (carrier-inclusive), the fork element re-enters via the tail
    // (tailStartOffset 0 — its row is dead).
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "row1text", "req"),
        carrierRow(101, "fold1", "fold-one carrier"),
        coreRow(4, "a4", "assistant", "row4text", "res"),
    ];
    const st = mockStore(rows, new Set([1, 2, 3, 4, 101]), [{ start: 2, end: 3 }]);
    const v = assembleIncrementalView({
        hit: manualHit(-1, { anchorLost: true, anchorLostRid: 2 }),
        st, sessionId: "s", log: LOG(), lastAnchorRid: 1,
    });
    assert.ok(v !== null, "a fold-retired fork stamp must resolve through the flow, not hard-fail (#9496 + #10137)");
    const seedText = JSON.stringify(v.seed ?? []);
    assert.match(seedText, /row1text/, "the seed keeps the rows before the fork's flow position");
    assert.match(seedText, /fold-one carrier/, "the covering carrier is in the seed");
});

test("assemble: #9496 anchor-lost — a FORGED fork stamp and a never-issued anchor both hard-fail (rule 0)", () => {
    // Neither candidate resolves: the fork stamp (77) was never issued, and the
    // anchor (55) was never issued either — both fail the flow LEGITIMACY check
    // (forged) → loud failure, never a silent full parse. (The divergence
    // variant — issued in the flow but unlocatable — is pinned by the next
    // test.)
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "row1text", "req")];
    const st = mockStore(rows, new Set(), []);
    assert.throws(
        () => assembleIncrementalView({
            hit: manualHit(-1, { anchorLost: true, anchorLostRid: 77 }),
            st, sessionId: "s", log: LOG(), lastAnchorRid: 55,
        }),
        IncrementalResendError,
        "no usable cut rid → hard fail (rule 0: no silent full parse)",
    );
});

test("assemble: #9496 anchor-lost — an ISSUED-but-unlocatable cut rid (no D-range, not live) also hard-fails (divergence, rule 0)", () => {
    // The fork stamp (3) and the anchor (5) were BOTH booked in the flow, but
    // NO D-range retired either and neither is live — a state/flow divergence
    // on the anchor-lost path too: the resolver refuses to guess a position →
    // loud failure, never a silent full parse.
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "row1text", "req")];
    const st = mockStore(rows, new Set([1, 2, 3, 4, 5]), []);
    assert.throws(
        () => assembleIncrementalView({
            hit: manualHit(-1, { anchorLost: true, anchorLostRid: 3 }),
            st, sessionId: "s", log: LOG(), lastAnchorRid: 5,
        }),
        IncrementalResendError,
        "an issued-but-unlocatable cut rid must hard-fail on the anchor-lost path too (#10137)",
    );
});

test("assemble: #10137 — a slot whose resident is a HEAD row (carrier-less fold retired everything below the anchor) skips reconcile and self-heals", () => {
    // #8312-flagged folds book NO carrier (src/egress-fold-booking.ts:343-346).
    // If such a fold retires everything below the anchor, the cut scan's first
    // above-range non-carrier row can be view[1] → cutIdx = 0 (system row) →
    // residentRid = 0 (< 1) → no live row to scope the orphan band → reconcile
    // skipped with a warn, plain upsert, self-heal on the next save()'s fresh
    // anchor. The empty seed (defect 3) proceeds — no wedge.
    const rows = [systemRow("SYS")];
    const st = mockStore(rows, new Set([1, 2]), [{ start: 1, end: 2 }]);
    const v = assembleIncrementalView({
        hit: manualHit(1), st, sessionId: "s", log: LOG(), lastAnchorRid: 2,
    });
    assert.ok(v, "assemble proceeds (no wedge)");
    assert.ok(!v.reconcile, "no resident live row → reconcile skipped (self-heal)");
    assert.equal(v.seedCount, 0, "the whole prefix was folded — an empty seed is legitimate (defect 3)");
});

test("assemble: #10137 — a NESTED fold (the covering carrier itself later retired) resolves through the live view; reconcile scopes to the LATEST carrier (slot resident)", () => {
    // History: rows 1..105 born; fold-one retired [3,4] → carrier C1(101);
    // fold-two retired [101,105] (C1 + rows 102..105) → carrier C2(106)
    // spliced at C1's position. The client's dead anchor (3) is covered by
    // fold-one's range [3,4] — whose carrier C1 is GONE (retired by fold-two).
    // The resolver scans LIVE rows only, so it lands on C2 (the chain's latest
    // carrier at that position) and reconcile scopes to C2's rid — the e2e
    // dead-anchor-with-carrier reconcile pin.
    const rows: MockRow[] = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "row1text", "req"),
        coreRow(2, "a2", "assistant", "row2text", "res"),
        carrierRow(106, "fold2", "nested-fold carrier summary"),
        coreRow(5, "u5", "user", "row5text", "req"),
        coreRow(6, "a6", "assistant", "row6text", "res"),
    ];
    const issued = new Set([1, 2, 3, 4, 5, 6, 101, 102, 103, 104, 105, 106]);
    const st = mockStore(rows, issued, [{ start: 3, end: 4 }, { start: 101, end: 105 }]);
    // Resolver: covering range [3,4] ([101,105] does not cover 3); the first
    // live NON-CARRIER above it is row 5 → cutIdx = C2's index (3), resident
    // = C2's rid (106).
    const slot = resolveAnchorSlot({ view: rows as never, st, sessionId: "s", anchorRid: 3 });
    assert.deepEqual(slot, { kind: "folded", cutIdx: 3, residentRid: 106, coverStart: 3, coverEnd: 4 });
    // Assemble: dead anchor 3 behind last-issued 6 → reconcile fires, scoped
    // to the resident C2(106) — a LIVE row, so buildReconcileOps (which
    // requires a live anchor row) can scope the orphan band after it.
    const v = assembleIncrementalView({
        hit: manualHit(3), st, sessionId: "s", log: LOG(), lastAnchorRid: 6,
    });
    assert.ok(v, "assemble proceeds");
    assert.equal(v.reconcile, true, "dead anchor reconciles (defect 2)");
    assert.equal(v.reconcileAnchorRid, 106, "reconcile scoped to the LATEST carrier (slot resident), not the dead rid");
    const seedDump = v.seed.map((m: unknown) => JSON.stringify(m)).join("\n");
    assert.ok(/nested-fold carrier summary/.test(seedDump), "seed carries the chain's latest carrier");
    assert.ok(/row1text/.test(seedDump) && /row2text/.test(seedDump), "seed keeps the pre-anchor live rows");
    assert.ok(!/row5text/.test(seedDump), "post-anchor live rows are NOT in the seed (orphan band's domain)");
});

test("assemble: #10137 — a FORWARD-dead anchor (rid above every live row) seeds the whole view and proceeds (no reconcile)", () => {
    // History: rows 1..5 born; the fold retired [3,5]. The client's last-seen
    // anchor (5) is dead AND above every live rid → nothing lives above the
    // range → the cut lands at the view end: seed = the whole view, no
    // reconcile (the anchor is not behind last-issued), proceed.
    const rows: MockRow[] = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "row1text", "req"),
        coreRow(2, "a2", "assistant", "row2text", "res"),
    ];
    const st = mockStore(rows, new Set([1, 2, 3, 4, 5]), [{ start: 3, end: 5 }]);
    const slot = resolveAnchorSlot({ view: rows as never, st, sessionId: "s", anchorRid: 5 });
    assert.deepEqual(slot, { kind: "folded", cutIdx: 2, residentRid: 2, coverStart: 3, coverEnd: 5 });
    const v = assembleIncrementalView({
        hit: manualHit(5), st, sessionId: "s", log: LOG(), lastAnchorRid: 5,
    });
    assert.ok(v, "assemble proceeds");
    assert.ok(!v.reconcile, "anchor not behind last-issued → no reconcile");
    assert.equal(v.seedCount, 2, "seed = the whole live view (both rows precede the anchor's flow position)");
});
