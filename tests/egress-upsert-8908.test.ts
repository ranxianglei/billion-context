/**
 * #8908 — the record path's per-row upsert (upsertEgressRows) replaces
 * buildFoldOps's full structural diff on the persistence leg. These tests pin
 * the CONTRACT:
 *   - a bound row (declared acp tag rid, else the ingress-stamped r<rid>) whose
 *     bytes are unchanged emits NO op; changed bytes emit U (never I, never a
 *     new number — the rid is stable);
 *   - an unbound row enters fresh (I) above the frontier with a dense,
 *     monotonic, never-reused rid;
 *   - a prev row the client trimmed is NEVER traversed and emits NO D — D is
 *     produced only by the compress fold (#8896), so the D-gate's "client
 *     deleted history it was told to keep" fault is retired (issue #8908 pt 5);
 *   - the binding guard (#8841 direction) mirrors buildFoldOps — a rejected
 *     bind enters fresh, it does not corrupt the state. (#9013 retired msgid
 *     agreement; #9350 retired the #8841 fork cutoff.)
 *   - reply rows allocated after the kernel start above the request-row rids
 *     the ingress leg already stamped (those are above the store frontier but
 *     not yet in the DB), so a reply I never reuses a request row's number.
 *
 * Pure-function tests: EgressViewRow arrays are built directly, no DB.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    upsertEgressRows,
    buildFoldOps,
    egressReplay,
    EGRESS_SYSTEM_MSGID,
    type EgressOp,
    type EgressViewRow,
    type InsertOp,
    type UpdateOp,
    type DeleteOp,
} from "../src/storage/egress-state.ts";
import { isTagOnlyU } from "../src/storage/egress-record.ts";
import { createSession, syncCarrierRidsFromLedger } from "../src/session.ts";
import type { CompressionBlock } from "acp-kernel";

// A row as buildEgressViewRows would emit it for a server-issued r<rid> row
// that the ingress leg has already stamped (rid set, bytes carry the r<rid> id).
function stampedRow(rid: number, bytes: string, opts?: {
    role?: string; direction?: "req" | "res"; declaredRid?: number; tokens?: number;
}): EgressViewRow {
    return {
        rid,
        msgid: "",
        tokens: opts?.tokens ?? Math.ceil(bytes.length / 4),
        type: "text",
        bytes,
        role: opts?.role ?? "user",
        direction: opts?.direction ?? "req",
        declaredRid: opts?.declaredRid,
    };
}

// A fresh row (no rid yet) as it arrives from the client / kernel output.
function freshRow(bytes: string, opts?: {
    role?: string; direction?: "req" | "res"; declaredRid?: number; tokens?: number;
}): EgressViewRow {
    return {
        msgid: "",
        tokens: opts?.tokens ?? Math.ceil(bytes.length / 4),
        type: "text",
        bytes,
        role: opts?.role ?? "user",
        direction: opts?.direction ?? "req",
        declaredRid: opts?.declaredRid,
    };
}

function systemRow(bytes: string): EgressViewRow {
    return { msgid: EGRESS_SYSTEM_MSGID, tokens: 10, type: "system", bytes, role: "system", direction: "req" };
}

// A rendered summary carrier as buildEgressViewRows emits it: kernel id
// acp_summary_bN, type "acp_summary", NO rid (the kernel never issues one).
function carrierRow(msgid: string, bytes: string, opts?: { rid?: number; tokens?: number }): EgressViewRow {
    const row: EgressViewRow = {
        msgid,
        tokens: opts?.tokens ?? Math.ceil(bytes.length / 4),
        type: "acp_summary",
        bytes,
        role: "system",
        direction: "req",
    };
    if (opts?.rid !== undefined) row.rid = opts.rid;
    return row;
}

function onlyOps(ops: EgressOp[]): EgressOp[] { return ops; }
function countType(ops: EgressOp[], t: string): number { return ops.filter(o => o.type === t).length; }

test("bound row, bytes unchanged → no op at all", () => {
    const bytes = '{"id":"r5","role":"user","text":"hi"}';
    const prev = [stampedRow(5, bytes)];
    // Client echoes the row back with its declared acp tag rid (=5).
    const next = [stampedRow(5, bytes, { declaredRid: 5 })];
    const ops = upsertEgressRows(prev, next, 5);
    assert.equal(ops.length, 0, `expected no ops, got ${JSON.stringify(ops)}`);
});

test("bound row, bytes changed → U with the SAME rid (never a new number)", () => {
    const prev = [stampedRow(5, '{"id":"r5","role":"user","text":"old"}')];
    const next = [stampedRow(5, '{"id":"r5","role":"user","text":"new"}', { declaredRid: 5 })];
    const ops = upsertEgressRows(prev, next, 5);
    assert.equal(ops.length, 1);
    const u = ops[0] as UpdateOp;
    assert.equal(u.type, "U");
    assert.equal(u.rid, 5, "U must keep the bound rid");
    assert.match(u.bytes, /new/);
});

test("unbound row → I above the frontier, dense + monotonic", () => {
    const prev = [stampedRow(5, '{"id":"r5","role":"user","text":"a"}')];
    const next = [stampedRow(5, '{"id":"r5","role":"user","text":"a"}', { declaredRid: 5 }), freshRow('{"id":"","role":"user","text":"b"}')];
    const ops = upsertEgressRows(prev, next, 5);
    assert.equal(countType(ops, "I"), 1);
    const i = ops[0] as InsertOp;
    assert.equal(i.type, "I");
    assert.equal(i.rid, 6, "fresh row takes the number above the frontier");
    assert.equal(i.after, 5, "I anchors on the preceding row");
});

test("prev row the client trimmed → NOT traversed, NO D emitted (#8908 pt 5)", () => {
    const prev = [
        stampedRow(1, '{"id":"r1","role":"user","text":"a"}'),
        stampedRow(2, '{"id":"r2","role":"user","text":"b"}'),
        stampedRow(3, '{"id":"r3","role":"user","text":"c"}'),
    ];
    // Client trimmed row 2 (and only row 1 + 3 remain).
    const next = [
        stampedRow(1, '{"id":"r1","role":"user","text":"a"}', { declaredRid: 1 }),
        stampedRow(3, '{"id":"r3","role":"user","text":"c"}', { declaredRid: 3 }),
    ];
    const ops = upsertEgressRows(prev, next, 3);
    assert.equal(countType(ops, "D"), 0, "the upsert never emits D — D is compress-fold-only");
    assert.equal(countType(ops, "U"), 0, "unchanged rows emit nothing");
    assert.equal(countType(ops, "I"), 0);
    assert.equal(ops.length, 0);
});

test("system row: unchanged → no op; changed → U at rid 0", () => {
    const sb = 'SYS';
    const prev = [systemRow(sb)];
    let ops = upsertEgressRows(prev, [systemRow(sb)], 0);
    assert.equal(ops.length, 0, "unchanged system row emits nothing");
    ops = upsertEgressRows(prev, [systemRow('SYS2')], 0);
    assert.equal(ops.length, 1);
    const u = ops[0] as UpdateOp;
    assert.equal(u.rid, 0, "system row is the rid-0 sentinel");
    // #9013: the U carries no msgid — rid 0 IS the system sentinel address.
});

test("#8841 direction guard (tag-declared row): a req declaredRid does not bind a res row → fresh I", () => {
    // #9276: a row stamped with a server-issued r<rid> binds by that rid and the
    // direction guard yields to the rid claim — so this exercises the guard on a
    // TAG-DECLARED row (declaredRid, no stamped rid), where the direction decides.
    const bytes = '{"id":"r5","role":"user","text":"x"}';
    const prev = [stampedRow(5, bytes, { direction: "req" })];
    const next = [freshRow(bytes, { direction: "res", declaredRid: 5 })];
    const ops = upsertEgressRows(prev, next, 5);
    assert.equal(countType(ops, "U"), 0, "direction mismatch must not bind");
    assert.equal(countType(ops, "I"), 1, "the rejected bind enters fresh");
    assert.equal((ops[0] as InsertOp).rid, 6);
});

test("#9350: the bind-time fork cutoff is GONE — a declaredRid row binds by its booked rid, a stale matchCutoffRid no longer rejects it", () => {
    const bytes = '{"id":"r7","role":"user","text":"x"}';
    const prev = [stampedRow(7, bytes)];
    const next = [stampedRow(7, bytes, { declaredRid: 7 })];
    // #9302 made forks membership-based (a child's egress_base_rid is NULL), so the
    // bind-time cutoff was already inert for forks; its only live effect was rejecting
    // a booked echo's re-entry (#9350 — the assistant-res echo of an anchor-less resend).
    // Removed: rid 7 binds to its booked row (identical bytes → no-op), NOT a fresh I.
    const ops = upsertEgressRows(prev, next, 7, { matchCutoffRid: 5 });
    assert.equal(countType(ops, "U"), 0, "identical bytes → no-op");
    assert.equal(countType(ops, "I"), 0, "the row binds to rid 7 — no fresh I (#9350)");
});

test("#9013 rid-only bind: a re-rendered slot with a different (or no) msgid binds by its rid tag — one +U, never a fresh I", () => {
    // The fork case the issue was filed for: the child's clean context
    // re-renders the same row under a different msgid (or an idless client has
    // none) — the server-stamped rid tag survives. rid is the sole identity:
    // the row binds to rid 5, its bytes update, and no second row enters.
    const prev = [stampedRow(5, '{"id":"r5","role":"user","text":"a"}')];
    prev[0].msgid = "host-x";
    const next = [stampedRow(5, '{"id":"r5","role":"user","text":"b"}', { declaredRid: 5 })];
    next[0].msgid = "";
    const ops = upsertEgressRows(prev, next, 5);
    assert.equal(countType(ops, "U"), 1, "the rid tag binds — msgid disagreement never blocks the bind (#9013)");
    assert.equal(countType(ops, "I"), 0, "the row is not re-entered as fresh");
    assert.equal((ops[0] as { rid: number }).rid, 5);
});

test("reply rows allocate ABOVE the ingress-stamped request rids (no number reuse)", () => {
    // Empty store frontier (nothing persisted yet), but ingress already stamped
    // request rows at rid 10..12. The kernel appends a reply row with no rid.
    const prev: EgressViewRow[] = [];
    const next = [
        stampedRow(10, '{"id":"r10","role":"user","text":"q1"}'),
        stampedRow(11, '{"id":"r11","role":"assistant","text":"q2"}'),
        freshRow('{"id":"","role":"assistant","text":"reply"}', { direction: "res" }),
    ];
    const ops = upsertEgressRows(prev, next, 0);
    // First two bind to nothing (empty prev) → I at 10, 11 (the stamped numbers
    // are preserved, not re-allocated). Reply → I at 12 (above the stamped max).
    assert.equal(countType(ops, "I"), 3);
    const rids = ops.map(o => (o as InsertOp).rid);
    assert.deepEqual(rids, [10, 11, 12], `reply must start above the stamped request frontier`);
});

test("fresh rid is never reused after a bind consumes it", () => {
    const prev = [stampedRow(1, '{"id":"r1","role":"user","text":"a"}')];
    const next = [
        stampedRow(1, '{"id":"r1","role":"user","text":"a"}', { declaredRid: 1 }),
        freshRow('{"id":"","role":"user","text":"b"}'),
        freshRow('{"id":"","role":"user","text":"c"}'),
    ];
    const ops = upsertEgressRows(prev, next, 1);
    const rids = ops.filter(o => o.type === "I").map(o => (o as InsertOp).rid);
    assert.deepEqual(rids, [2, 3], "fresh rids are dense + monotonic above the frontier");
});

test("ingress-stamped request rids PRESERVE their numbers over a NON-EMPTY prev — the number the kernel saw (r<rid>) IS the number the ledger claims", () => {
    // Live view rid 1..3 persisted (ridHighWater=3). The ingress leg stamped the
    // two fresh request rows at rid 4, 5 (contiguous above the frontier). The
    // kernel appended a reply row (no rid). The upsert must NOT renumber the
    // ingress-stamped rows even though the allocation counter is walked up over
    // their numbers first — it claims 4, 5 and puts the reply at 6. (Without
    // preservation the counter would hand out 6, 7, 8 and the ledger would
    // contradict the r<rid> the kernel rendered.)
    const prev = [
        stampedRow(1, '{"id":"r1","role":"user","text":"a"}'),
        stampedRow(2, '{"id":"r2","role":"assistant","text":"b"}'),
        stampedRow(3, '{"id":"r3","role":"user","text":"c"}'),
    ];
    const next = [
        stampedRow(1, '{"id":"r1","role":"user","text":"a"}', { declaredRid: 1 }),
        stampedRow(2, '{"id":"r2","role":"assistant","text":"b"}', { declaredRid: 2 }),
        stampedRow(3, '{"id":"r3","role":"user","text":"c"}', { declaredRid: 3 }),
        stampedRow(4, '{"id":"r4","role":"user","text":"q1"}'),
        stampedRow(5, '{"id":"r5","role":"assistant","text":"q2"}'),
        freshRow('{"id":"","role":"assistant","text":"reply"}', { direction: "res" }),
    ];
    const ops = upsertEgressRows(prev, next, 3);
    assert.equal(countType(ops, "D"), 0, "prev rows are never traversed for retirement");
    assert.equal(countType(ops, "U"), 0, "unchanged bound rows emit nothing");
    const iRids = ops.filter(o => o.type === "I").map(o => (o as InsertOp).rid);
    assert.deepEqual(iRids, [4, 5, 6], "ingress-stamped rids 4,5 STAND (kernel saw r4/r5); reply takes 6 above them");
    assert.equal((ops[0] as InsertOp).after, 3, "the first fresh row anchors on the last bound row");
});

// ── #9003: the record-leg upsert must not re-enter a fold-owned summary carrier ──

test("fold-owned carrier (acp_summary, no rid) is NOT re-entered by the record-leg upsert (#9003) — the fold (#8896) booked it once; re-entry minted a fresh rid every turn and forked the upstream prefix (the gate's 266-carrier / 0-D prompt-cache death)", () => {
    const carrierBytes = '{"id":"acp_summary_b1","role":"system","text":"[Compressed conversation section] kept"}';
    // The fold booked the carrier at rid 5 (buildFoldOps — the only D path).
    const prev: EgressViewRow[] = [
        stampedRow(4, '{"id":"r4","role":"user","text":"a"}'),
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),
    ];
    // A later normal turn re-renders the SAME carrier — now carrying its booked rid
    // (the kernel stamps block.carrierRid onto it as ledgerSeq, #9004) — plus one
    // genuinely-new message after the fold.
    const next: EgressViewRow[] = [
        stampedRow(4, '{"id":"r4","role":"user","text":"a"}', { declaredRid: 4 }),
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),
        freshRow('{"id":"","role":"user","text":"new"}'),
    ];
    const ops = upsertEgressRows(prev, next, 5);
    assert.equal(countType(ops, "I"), 1, `only the genuinely-new message may enter; the carrier must not re-enter, got ${JSON.stringify(ops)}`);
    assert.equal(countType(ops, "U"), 0, "the fold-owned carrier never re-enters as U either");
    const i = ops[0] as InsertOp;
    assert.equal(i.typeTag, "text", "the one op is the new message, not the carrier");
    assert.equal(i.after, 5, "the row after the carrier anchors on the carrier's BOOKED rid, not the row before the fold");
    assert.equal(i.rid, 6, "the new message takes the number above the booked-carrier frontier");
});

test("a fold session does NOT accumulate carriers across turns (#9003) — every turn re-renders the same carrier; the ledger keeps exactly one no matter how many turns pass", () => {
    const carrierMsgid = "acp_summary_b1";
    const carrierBytes = '{"id":"acp_summary_b1","role":"system","text":"[Compressed conversation section] kept"}';
    // The ledger as the fold left it: one real row + the booked carrier.
    let ledger: EgressViewRow[] = [
        { rid: 4, msgid: "", tokens: 3, type: "text", bytes: '{"id":"r4","role":"user","text":"a"}', role: "user", direction: "req" },
        { rid: 5, msgid: carrierMsgid, tokens: 10, type: "acp_summary", bytes: carrierBytes, role: "system", direction: "req" },
    ];
    const echo = (r: EgressViewRow): EgressViewRow => ({ ...r, declaredRid: r.rid });
    let carrierOps = 0;
    for (let turn = 0; turn < 5; turn++) {
        // Kernel re-render: the real row, the carrier at its fold position
        // (carrying its booked rid via ledgerSeq, #9004), every message after the
        // fold (echoed with its rid), then this turn's new message.
        const afterFold = ledger.filter(r => typeof r.rid === "number" && r.rid > 5);
        const next: EgressViewRow[] = [
            echo(ledger.find(r => r.rid === 4)!),
            carrierRow(carrierMsgid, carrierBytes, { rid: 5 }),
            ...afterFold.map(echo),
            freshRow(`{"id":"","role":"user","text":"m${turn}"}`),
        ];
        const frontier = Math.max(...ledger.map(r => r.rid ?? 0));
        const ops = upsertEgressRows(ledger, next, frontier);
        carrierOps += ops.filter(o => o.type === "I" && (o as InsertOp).typeTag === "acp_summary").length;
        ledger = egressReplay(ledger, ops, "s");
    }
    assert.equal(carrierOps, 0, "no normal turn may re-enter the fold-owned carrier as I");
    assert.equal(ledger.filter(r => r.type === "acp_summary").length, 1, `exactly ONE carrier across 5 turns, got ${ledger.filter(r => r.type === "acp_summary").length}`);
    assert.equal(ledger.filter(r => r.type === "text").length, 6, "the real row + 5 new messages");
});

test("the fold-owned carrier produces NO op of any type (I, U, or D) across turns — booked once by the fold, the record-leg upsert never touches it (#9003)", () => {
    const carrierMsgid = "acp_summary_b1";
    const carrierBytes = '{"id":"acp_summary_b1","role":"system","text":"[Compressed conversation section] kept"}';
    let ledger: EgressViewRow[] = [
        { rid: 4, msgid: "", tokens: 3, type: "text", bytes: '{"id":"r4","role":"user","text":"a"}', role: "user", direction: "req" },
        { rid: 5, msgid: carrierMsgid, tokens: 10, type: "acp_summary", bytes: carrierBytes, role: "system", direction: "req" },
    ];
    const echo = (r: EgressViewRow): EgressViewRow => ({ ...r, declaredRid: r.rid });
    for (let turn = 0; turn < 4; turn++) {
        const afterFold = ledger.filter(r => typeof r.rid === "number" && r.rid > 5);
        const next: EgressViewRow[] = [
            echo(ledger.find(r => r.rid === 4)!),
            carrierRow(carrierMsgid, carrierBytes, { rid: 5 }),
            ...afterFold.map(echo),
            freshRow(`{"id":"","role":"user","text":"m${turn}"}`),
        ];
        const frontier = Math.max(...ledger.map(r => r.rid ?? 0));
        const ops = upsertEgressRows(ledger, next, frontier);
        const carrierRid = ledger.find(r => r.type === "acp_summary")?.rid;
        const carrierTouched = ops.filter(o => {
            if (o.type === "D") return false;
            // #9013: a U carries no msgid — match the carrier's U by its rid.
            return (o.type === "U" && o.rid === carrierRid) || (o.type === "I" && (o.msgid === carrierMsgid || o.typeTag === "acp_summary"));
        });
        assert.equal(carrierTouched.length, 0, `turn ${turn}: the carrier must produce no op of any type, got ${JSON.stringify(ops)}`);
        assert.equal(countType(ops, "D"), 0, `turn ${turn}: the record-leg upsert never emits D (only the fold does, #8908)`);
        ledger = egressReplay(ledger, ops, "s");
    }
    assert.equal(ledger.filter(r => r.type === "acp_summary").length, 1, "exactly one carrier survives every turn");
});

test("a forked carrier binds to the branch's booked rid (ledgerSeq), so rows after it anchor there and not the stale branch's (#9003 / #9004)", () => {
    const carrierBytes = '{"id":"acp_summary_b1","role":"system","text":"[Compressed conversation section] kept"}';
    // A fork booked acp_summary_b1 twice: rid 5 (an earlier branch) and rid 50
    // (the continuing branch). Both persist. The continuing branch's block carries
    // carrierRid=50 (ledgerSeq), so the re-rendered carrier carries rid 50 and
    // binds BY RID to the continuing branch — not the stale one. The retired
    // msgid last-wins lookup #9016 left is gone; the carrier's own rid decides.
    const prev: EgressViewRow[] = [
        stampedRow(4, '{"id":"r4","role":"user","text":"a"}'),
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),
        carrierRow("acp_summary_b1", carrierBytes, { rid: 50 }),
    ];
    const next: EgressViewRow[] = [
        stampedRow(4, '{"id":"r4","role":"user","text":"a"}', { declaredRid: 4 }),
        carrierRow("acp_summary_b1", carrierBytes, { rid: 50 }),
        freshRow('{"id":"","role":"user","text":"new"}'),
    ];
    const ops = upsertEgressRows(prev, next, 50);
    assert.equal(countType(ops, "I"), 1, `only the new message enters, got ${JSON.stringify(ops)}`);
    assert.equal(countType(ops, "U"), 0, "the carrier emits no U");
    assert.equal(countType(ops, "D"), 0, "the record-leg upsert never emits D");
    const i = ops[0] as InsertOp;
    assert.equal(i.typeTag, "text", "the one op is the new message, not a carrier");
    assert.equal(i.after, 50, "rows after the carrier anchor on the branch's booked carrier rid (50), not the stale one");
    assert.equal(i.rid, 51, "the new message takes the number above the frontier");
});

test("an UNBOOKED carrier (a fold path that does not book: preflight / loop-core / empty-ledger first turn) enters ONCE as a fresh I — it must never vanish from ledger/wire (egress-serve byte identity) — and every later turn skips it (#9003 follow-up)", () => {
    const carrierBytes = '{"id":"acp_summary_b1","role":"system","text":"[Compressed conversation section] kept"}';
    // Turn 1: empty ledger, the carrier is in next, nobody booked it yet.
    const ops1 = upsertEgressRows([], [carrierRow("acp_summary_b1", carrierBytes)], 0);
    assert.equal(countType(ops1, "I"), 1, `the unbooked carrier must book once as a fresh I, got ${JSON.stringify(ops1)}`);
    assert.equal((ops1[0] as InsertOp).typeTag, "acp_summary");
    let ledger = egressReplay([], ops1, "s");
    assert.equal(ledger.filter(r => r.type === "acp_summary").length, 1, "the carrier is on the ledger from turn 1");
    // Turn 2+: the booked carrier's rid was written back (block.carrierRid via
    // sync, #9004), so the re-rendered carrier carries it and binds BY RID — only
    // genuinely-new rows enter.
    const bookedCarrierRid = (ops1[0] as InsertOp).rid;
    let carrierOps = 0;
    for (let turn = 0; turn < 3; turn++) {
        const next: EgressViewRow[] = [
            carrierRow("acp_summary_b1", carrierBytes, { rid: bookedCarrierRid }),
            freshRow(`{"id":"","role":"user","text":"m${turn}"}`),
        ];
        const frontier = Math.max(...ledger.map(r => r.rid ?? 0));
        const ops = upsertEgressRows(ledger, next, frontier);
        carrierOps += ops.filter(o => o.type === "I" && (o as InsertOp).typeTag === "acp_summary").length;
        ledger = egressReplay(ledger, ops, "s");
    }
    assert.equal(carrierOps, 0, "once booked, the carrier never re-enters — the accumulation fix holds for the fall-through path too");
    assert.equal(ledger.filter(r => r.type === "acp_summary").length, 1, `exactly ONE carrier across turns, got ${ledger.filter(r => r.type === "acp_summary").length}`);
    assert.equal(ledger.filter(r => r.type === "text").length, 3, "the 3 new messages");
});

test("a fold booking AFTER the upsert already booked an unbooked carrier converges to ONE carrier row — buildFoldOps retires the upsert-booked row and enters the fold's own; no duplicate ever lands on the wire (#9003 follow-up)", () => {
    const carrierBytes = '{"id":"acp_summary_b1","role":"system","text":"[Compressed conversation section] kept"}';
    // The upsert booked the carrier (fresh I) on a path where the fold did not.
    const ops1 = upsertEgressRows([], [
        stampedRow(4, '{"id":"r4","role":"user","text":"a"}'),
        carrierRow("acp_summary_b1", carrierBytes),
    ], 0);
    let ledger = egressReplay([], ops1, "s");
    // Later the MCP compress fold books the SAME carrier (fold:true → buildFoldOps).
    const next: EgressViewRow[] = [
        stampedRow(4, '{"id":"r4","role":"user","text":"a"}', { declaredRid: 4 }),
        carrierRow("acp_summary_b1", carrierBytes),
    ];
    const frontier = Math.max(...ledger.map(r => r.rid ?? 0));
    const ops2 = buildFoldOps(ledger, next, frontier, {});
    ledger = egressReplay(ledger, ops2, "s");
    assert.equal(ledger.filter(r => r.type === "acp_summary").length, 1, `exactly ONE carrier after the fold converges, got ${ledger.filter(r => r.type === "acp_summary").length}: ${JSON.stringify(ledger.map(r => [r.type, r.rid, r.msgid]))}`);
    assert.equal(countType(ops2, "I"), 1, "the fold enters its own carrier");
    assert.equal(countType(ops2, "D"), 1, "the fold retires the upsert-booked carrier row (the D-gate's flanked-by-carrier exemption)");
});

// ── #9014: the fork cutoff is evaluated BY VIEW POSITION, not by numeric rid ──
// egress_base_rid (the tail) is the rid of the LAST view element IN VIEW ORDER,
// which deliberately skips higher-numbered mid-view rows (fold carriers,
// re-inserted rows) that sit EARLIER in the view. A numeric `existing.rid <= cut`
// rejects those rows and re-mints them every turn (the perpetual re-insert loop
// that also blocks #9004). The position guard lets a row at or before the tail
// bind even when its rid is above the tail's.

test("a mid-view carrier (rid ABOVE the tail's) binds by VIEW POSITION, not numeric rid (#9014) — the carrier sits earlier in the view than the tail but carries a higher rid; the numeric cutoff would reject it and re-insert it every turn", () => {
    const carrierBytes = '{"id":"acp_summary_b1","role":"system","text":"[Compressed conversation section] kept"}';
    // The fold booked the carrier at rid 5 (fresh I, above the frontier) but it
    // landed at the FRONT of the view (where the retired run was). The tail
    // (egress_base_rid) is the LAST view element's rid: u4@4 — LOWER than the
    // carrier's rid. View order: [carrier@5, u3@3, u4@4].
    const prev: EgressViewRow[] = [
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),          // position 0, rid 5 > tail
        stampedRow(3, '{"id":"r3","role":"user","text":"c"}'),            // position 1
        stampedRow(4, '{"id":"r4","role":"user","text":"d"}'),            // position 2 = tail (rid 4)
    ];
    // A later normal turn re-renders the SAME carrier (carrying its booked rid via
    // ledgerSeq, #9004) + echoed rows + one new message.
    const next: EgressViewRow[] = [
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),           // booked rid (ledgerSeq)
        stampedRow(3, '{"id":"r3","role":"user","text":"c"}', { declaredRid: 3 }),
        stampedRow(4, '{"id":"r4","role":"user","text":"d"}', { declaredRid: 4 }),
        freshRow('{"id":"","role":"user","text":"e"}'),
    ];
    // matchCutoffRid = 4 (the tail's rid). Without the position guard the carrier
    // (rid 5 > 4) is rejected and re-inserted every turn.
    const ops = upsertEgressRows(prev, next, 5, { matchCutoffRid: 4 });
    assert.equal(countType(ops, "I"), 1, `only the genuinely-new message may enter; the mid-view carrier must NOT re-enter, got ${JSON.stringify(ops)}`);
    assert.equal(countType(ops, "U"), 0, "the carrier emits no U");
    assert.equal(countType(ops, "D"), 0, "the record-leg upsert never emits D");
    const i = ops[0] as InsertOp;
    assert.equal(i.typeTag, "text", "the one op is the new message, not the carrier");
    // The carrier bound to its booked rid 5 (view position 0 <= cutPos 2): after
    // replay the ledger keeps exactly ONE carrier at its booked rid — it did NOT
    // re-enter (a rejected carrier would mint a fresh number every turn, the
    // #9014 perpetual re-insert loop).
    const ledger = egressReplay(prev, ops, "s");
    assert.equal(ledger.filter(r => r.type === "acp_summary").length, 1, `exactly ONE carrier on the ledger, got ${ledger.filter(r => r.type === "acp_summary").length}`);
    assert.equal(ledger.find(r => r.type === "acp_summary")!.rid, 5, "the carrier kept its booked rid — it bound, it did not re-enter");
});

test("a non-carrier mid-view row (rid ABOVE the tail's) binds by VIEW POSITION on the record leg too (#9014) — a re-inserted survivor carrying a higher rid must not be re-minted every turn when the numeric cutoff rejects it", () => {
    const midBytes = '{"id":"r5","role":"user","text":"mid"}';
    // A re-inserted mid-view survivor: rid 5 (ABOVE the tail's rid 4) sitting
    // EARLIER in the view. View order: [mid@5, u3@3, u4@4] — the tail (and
    // egress_base_rid) is u4@4, LOWER than mid's rid. This is the non-carrier
    // twin of the carrier case above: the fold/re-insert loop does not care
    // whether the row is a summary carrier or an ordinary message.
    const prev: EgressViewRow[] = [
        stampedRow(5, midBytes),                                          // position 0, rid 5 > tail
        stampedRow(3, '{"id":"r3","role":"user","text":"c"}'),            // position 1
        stampedRow(4, '{"id":"r4","role":"user","text":"d"}'),            // position 2 = tail (rid 4)
    ];
    // A later turn echoes the SAME rows (with their declared tag rids) + one new message.
    const next: EgressViewRow[] = [
        stampedRow(5, midBytes, { declaredRid: 5 }),
        stampedRow(3, '{"id":"r3","role":"user","text":"c"}', { declaredRid: 3 }),
        stampedRow(4, '{"id":"r4","role":"user","text":"d"}', { declaredRid: 4 }),
        freshRow('{"id":"","role":"user","text":"e"}'),
    ];
    // matchCutoffRid = 4 (the tail's rid). The numeric cutoff rejects mid (5 > 4)
    // and re-inserts it; the position guard lets it bind (position 0 <= cutPos 2).
    const ops = upsertEgressRows(prev, next, 5, { matchCutoffRid: 4 });
    assert.equal(countType(ops, "I"), 1, "only the genuinely-new message may enter; the mid-view row must NOT be re-inserted (the numeric cutoff would emit a duplicate I)");
    assert.equal(countType(ops, "U"), 0, "no row changed content");
    assert.equal(countType(ops, "D"), 0, "the record-leg upsert never emits D");
    // The mid-view row bound to its rid (view position 0 <= cutPos 2): after
    // replay the ledger keeps exactly ONE "mid" row at rid 5 — it did NOT
    // re-enter. Under the numeric cutoff the rejected row takes the
    // "reallocates instead" path (insRid = ++rid) every turn, and since the
    // upsert emits no D the old row stays: the #9014 perpetual re-insert loop
    // on a NON-carrier row.
    const ledger = egressReplay(prev, ops, "s");
    const midRows = ledger.filter(r => typeof r.bytes === "string" && r.bytes.includes('"text":"mid"'));
    assert.equal(midRows.length, 1, "exactly ONE mid-view row on the ledger");
    assert.equal(midRows[0].rid, 5, "the mid-view row kept its rid — it bound, it did not re-enter");
});

test("the cutoff falls back to the NUMERIC compare when the cutoff row is retired (not in the live view) (#9014) — rows before the cut bind, a rejected carrier is skipped not re-minted (#9004)", () => {
    const carrierBytes = '{"id":"acp_summary_b1","role":"system","text":"[Compressed conversation section] kept"}';
    // The tail row (rid 4) is NOT in prev (retired) → cutPos is undefined → the
    // numeric compare is the fallback.
    const prev: EgressViewRow[] = [
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),          // position 0
        stampedRow(3, '{"id":"r3","role":"user","text":"c"}'),            // position 1
    ];
    const next: EgressViewRow[] = [
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),           // booked rid (ledgerSeq)
        stampedRow(3, '{"id":"r3","role":"user","text":"c CHANGED"}', { declaredRid: 3 }),
    ];
    const ops = upsertEgressRows(prev, next, 5, { matchCutoffRid: 4 });
    // cutPos undefined → numeric fallback. u3 (rid 3 <= cut 4) is BEFORE the cut →
    // binds; its content changed → a U. The carrier (rid 5 > cut 4) is rejected —
    // and the #9004 skip fallback holds it (NO re-mint: re-minting a rejected
    // carrier re-opens #9003's accumulation loop, see the two-turn test below).
    // So exactly ONE op lands: the u3 U. No I (the carrier is not re-minted).
    assert.equal(countType(ops, "I"), 0, `a rejected carrier must NOT re-mint (skip fallback); u3 binds before the cut — got ${JSON.stringify(ops)}`);
    assert.equal(countType(ops, "D"), 0, "the record-leg upsert never emits D");
    assert.equal(countType(ops, "U"), 1, `u3 (before the cut) binds and its content change is a U — got ${JSON.stringify(ops)}`);
    assert.equal((ops[0] as { rid: number }).rid, 3, "u3 binds to its booked rid 3");
    const ledger = egressReplay(prev, ops, "s");
    assert.equal(ledger.filter(r => r.type === "acp_summary").length, 1, "exactly ONE carrier (not re-minted)");
    assert.equal(ledger.find(r => r.type === "acp_summary")!.rid, 5, "carrier kept its booked rid");
});

test("#9350: the bind-time position guard is GONE — a re-rendered row binds by its booked rid regardless of view position", () => {
    // prev = [u3@3 (pos0), u4@4 (pos1=tail), u6@6 (pos2)]. next re-renders all three
    // with declaredRid. The old position guard rejected u6 (pos2 > cutPos 1) → fresh I.
    // #9350 removed the bind-time cutoff: u6 binds to its booked rid 6 (identical bytes
    // → no-op), no fresh I.
    const prev: EgressViewRow[] = [
        stampedRow(3, '{"id":"r3","role":"user","text":"c"}'),            // position 0
        stampedRow(4, '{"id":"r4","role":"user","text":"d"}'),            // position 1 = tail
        stampedRow(6, '{"id":"r6","role":"user","text":"f"}'),            // position 2, AFTER tail
    ];
    const next: EgressViewRow[] = [
        stampedRow(3, '{"id":"r3","role":"user","text":"c"}', { declaredRid: 3 }),
        stampedRow(4, '{"id":"r4","role":"user","text":"d"}', { declaredRid: 4 }),
        stampedRow(6, '{"id":"r6","role":"user","text":"f"}', { declaredRid: 6 }),
    ];
    const ops = upsertEgressRows(prev, next, 6, { matchCutoffRid: 4 });
    // #9350: no position guard — u3/u4/u6 all bind to their booked rids; identical
    // bytes → no-ops. No fresh I.
    assert.equal(countType(ops, "U"), 0, "all bind with unchanged bytes (no U)");
    assert.equal(countType(ops, "I"), 0, "u6 binds to its booked rid 6 — no fresh I (#9350)");
});

// ── #9004: the carrier binds by its booked rid in the PRODUCTION stamped path ──
// In production the fold's carrier I op is citation-stamped (stampEgressOpCitations,
// #8856): the ledger row's bytes carry a leading `<acp …>m<rid></acp>` tag. The
// kernel re-renders the carrier UNTAGGED every turn, so the record-leg upsert sees
// a stamped-prev vs untagged-next byte difference and emits a U. That U is TAG-ONLY
// (content-identical once the leading tag is stripped), so isTagOnlyU (#8856) drops
// it before the write — the ledger row never churns. This test pins BOTH halves at
// the upsert level: the carrier BINDS by its booked rid (it does not re-enter), and
// the emitted U is tag-only (so #8856's filter retires it, no ledger churn).

test("a STAMPED ledger carrier still binds by its booked rid, and the stamped→untagged diff is a TAG-ONLY U that isTagOnlyU (#8856) drops (#9004) — no ledger churn across turns", () => {
    const carrierBody = "[Compressed conversation section] kept";
    const carrierBytes = JSON.stringify({ id: "acp_summary_b1", role: "system", text: carrierBody });
    // The fold booked the carrier at rid 5 AND stampEgressOpCitations tagged its
    // recorded bytes (#8856): the ledger row carries `<acp …>m00005</acp>\n<body>`.
    const stampedText = `<acp dir="req" tokens="20" type="summary">m00005</acp>\n${carrierBody}`;
    const stampedCarrierBytes = JSON.stringify({ id: "acp_summary_b1", role: "system", text: stampedText });
    const prev: EgressViewRow[] = [
        carrierRow("acp_summary_b1", stampedCarrierBytes, { rid: 5 }),       // position 0, STAMPED bytes
        stampedRow(4, '{"id":"r4","role":"user","text":"d"}'),               // position 1 = tail (rid 4)
    ];
    // A later normal turn re-renders the SAME carrier — carrying its booked rid
    // (ledgerSeq, #9004) and untagged (the kernel never tags it) — plus one
    // genuinely-new message after the fold.
    const next: EgressViewRow[] = [
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),               // booked rid, untagged
        stampedRow(4, '{"id":"r4","role":"user","text":"d"}', { declaredRid: 4 }),
        freshRow('{"id":"","role":"user","text":"new"}'),
    ];
    const ops = upsertEgressRows(prev, next, 5, { matchCutoffRid: 4 });
    // The carrier BINDS by its booked rid (view position 0 <= cutPos 1): it does NOT
    // re-enter as a fresh I. Only the genuinely-new message enters.
    const iOps = ops.filter(o => o.type === "I") as InsertOp[];
    assert.equal(iOps.length, 1, `only the genuinely-new message may enter; the stamped carrier must bind, got ${JSON.stringify(ops)}`);
    assert.equal(iOps[0].typeTag, "text", "the one I is the new message, not the carrier");
    assert.equal(countType(ops, "D"), 0, "the record-leg upsert never emits D");
    // The stamped→untagged diff emits exactly ONE U, on the carrier's booked rid,
    // carrying the untagged re-render bytes.
    const uOps = ops.filter(o => o.type === "U") as UpdateOp[];
    assert.equal(uOps.length, 1, `the stamped→untagged carrier diff emits exactly one U, got ${JSON.stringify(ops)}`);
    assert.equal(uOps[0].rid, 5, "the U is on the carrier's booked rid");
    assert.equal(uOps[0].bytes, carrierBytes, "the U carries the untagged re-render bytes");
    // Drive the REAL production isTagOnlyU (#8856) — not a local re-implementation
    // of the strip regex — so this test catches production stripper / content-equality
    // drift, not just the single-tag case it hand-rolls (#9004 review). The stamped
    // ledger row and the untagged re-render differ ONLY by the leading citation tag,
    // so isTagOnlyU returns true and the U is dropped before the write — no churn.
    assert.equal(isTagOnlyU(uOps[0], prev), true, "the REAL isTagOnlyU (#8856) classifies the stamped→untagged carrier U as tag-only and drops it before the write — no ledger churn");
});

// ── #9004 / review P1: a REJECTED carrier bind must NOT re-mint (accumulation) ──
// The reachable fault window: egress_base_rid (the cutoff) points at a row that is
// no longer in the live view (retired), and the carrier's booked rid sits above
// that stale base, so the numeric fallback rejects the bind. Re-minting would
// re-open #9003's accumulation loop (the upsert emits no D, so the old booked row
// stays, the carrier's ledgerSeq points at it again, rejected again, +1
// carrier/turn — the 266-carrier/0-D ledger → prompt-cache death). The #9004 skip
// fallback holds the carrier at its booked rid instead. This test pins the
// two-turn immunity.

test("a REJECTED carrier (stale-cutoff window: the cutoff row is retired and the carrier's booked rid sits above it) does NOT accumulate across turns — the #9004 skip fallback holds it at its booked rid instead of re-minting every turn (#9004)", () => {
    const carrierBytes = '{"id":"acp_summary_b1","role":"system","text":"[Compressed conversation section] kept"}';
    // Stale-cutoff window: the cutoff (matchCutoffRid=4) points at a row NOT in the
    // live view (retired), and the carrier's booked rid (5) is above that stale
    // base. cutPos is undefined → the numeric fallback rejects the carrier bind
    // (5 > 4). prev holds ONLY the booked carrier.
    const prev: EgressViewRow[] = [
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),   // position 0, booked rid 5
    ];
    const next: EgressViewRow[] = [
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),   // booked rid (ledgerSeq)
    ];
    // Turn 1: the carrier carries its booked rid 5 (ledgerSeq), the bind is
    // rejected (5 > stale cut 4, cutPos undefined), and the skip fallback holds it
    // — NO fresh I, the booked row is left intact. Without the skip fallback this
    // mints a fresh I (++rid).
    const ops1 = upsertEgressRows(prev, next, 5, { matchCutoffRid: 4 });
    assert.equal(countType(ops1, "I"), 0, `a rejected carrier must NOT re-mint (skip fallback), got ${JSON.stringify(ops1)}`);
    assert.equal(countType(ops1, "D"), 0, "the record-leg upsert never emits D");
    let ledger = egressReplay(prev, ops1, "s");
    assert.equal(ledger.filter(r => r.type === "acp_summary").length, 1, `exactly ONE carrier after turn 1, got ${ledger.filter(r => r.type === "acp_summary").length}`);
    assert.equal(ledger.find(r => r.type === "acp_summary")!.rid, 5, "the carrier kept its booked rid");
    // Turn 2: the same stale-cutoff window against the SAME prev (no ops landed).
    // The carrier must STILL not accumulate — this is the regression the #9003
    // skip had and a naive #9004 bind-by-rid re-opened.
    const ops2 = upsertEgressRows(prev, next, 5, { matchCutoffRid: 4 });
    assert.equal(countType(ops2, "I"), 0, `a rejected carrier must STILL not re-mint on turn 2, got ${JSON.stringify(ops2)}`);
    ledger = egressReplay(prev, ops2, "s");
    assert.equal(ledger.filter(r => r.type === "acp_summary").length, 1, `exactly ONE carrier after turn 2 — NO accumulation across turns, got ${ledger.filter(r => r.type === "acp_summary").length}`);
    assert.equal(ledger.find(r => r.type === "acp_summary")!.rid, 5, "the carrier is still at its booked rid after two turns");
});

// ── #9004 / review P2-4: the after-chain runs THROUGH a bound carrier ──
// A carrier is now a first-class flow row. The row that follows it in the view
// must chain onto the CARRIER's booked rid (the carrier sets `last`), not onto a
// stale or reused number. This pins the carrier's participation in the flow's
// after-chain — the property every rid-addressing path (citation, replay, block
// coordinates) relies on.

test("a fresh row immediately AFTER a bound carrier chains onto the carrier's booked rid — the carrier sets `last`, so the row following it is anchored at the carrier, above the frontier (#9004)", () => {
    const carrierBytes = '{"id":"acp_summary_b1","role":"system","text":"[Compressed conversation section] kept"}';
    // The fold booked the carrier at rid 5; it is the only prev row (the frontier).
    const prev: EgressViewRow[] = [
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),   // position 0, booked rid 5
    ];
    // A later turn re-renders the carrier (carrying its booked rid via ledgerSeq,
    // #9004) followed IMMEDIATELY by a genuinely-new message — nothing sits
    // between them in the view.
    const next: EgressViewRow[] = [
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),   // booked rid (ledgerSeq)
        freshRow('{"id":"","role":"user","text":"new"}'),         // the row right after the carrier
    ];
    const ops = upsertEgressRows(prev, next, 5);
    // The carrier BINDS by its booked rid (no cutoff to reject it); only the new
    // message enters as a fresh I.
    const iOps = ops.filter(o => o.type === "I") as InsertOp[];
    assert.equal(iOps.length, 1, `only the new message enters; the carrier binds, got ${JSON.stringify(ops)}`);
    // The new row chains onto the CARRIER's rid: the carrier set `last`, so the
    // row after it is anchored at the carrier — the after-chain runs THROUGH it.
    assert.equal(iOps[0].after, 5, `the fresh row after the carrier anchors to the carrier's booked rid (5), got after=${iOps[0].after}`);
    // And it lands ABOVE the frontier — the carrier's number is never reused.
    assert.ok(iOps[0].rid > 5, `the fresh row takes a rid above the carrier's (frontier 5), got rid=${iOps[0].rid}`);
});

// ── #9004 / review P2-1: the ledgerSeq STEADY STATE — a carrier that CARRIES its
// booked rid (stamped from block.carrierRid by buildEgressViewRows) binds BY RID as
// an ordinary flow row. This is THE path every carrier now takes (the msgid-keyed
// lookup #9016 left is gone); it pins what syncCarrierRidsFromLedger + ledgerSeq
// produce: the carrier is a first-class flow row, no special case.
test("a carrier carrying its booked rid via ledgerSeq binds BY RID as an ordinary flow row — no re-mint and the flow continuing through it (#9004 steady state)", () => {
    const carrierBytes = '{"id":"acp_summary_b1","role":"system","text":"[Compressed conversation section] kept"}';
    // The fold booked the carrier at rid 5. On a later turn the kernel re-renders it
    // and buildEgressViewRows stamps the booked rid from block.carrierRid (ledgerSeq),
    // so `next`'s carrier row carries rid 5 — it is NOT rid-less.
    const prev: EgressViewRow[] = [
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),   // booked row, rid 5
    ];
    const next: EgressViewRow[] = [
        carrierRow("acp_summary_b1", carrierBytes, { rid: 5 }),   // ledgerSeq-derived rid 5
        freshRow('{"id":"","role":"user","text":"new"}'),         // a new message follows
    ];
    const ops = upsertEgressRows(prev, next, 5);
    // The carrier binds BY RID (r.rid set → it is an ordinary flow row). It does
    // NOT re-enter. Only the genuinely-new message enters as a fresh I.
    const iOps = ops.filter(o => o.type === "I") as InsertOp[];
    assert.equal(iOps.length, 1, `only the new message enters; the ledgerSeq carrier binds by rid, got ${JSON.stringify(ops)}`);
    assert.equal(iOps[0].typeTag, "text", "the one I is the new message, not the carrier");
    assert.equal(iOps[0].after, 5, "the new message chains onto the carrier's booked rid");
    assert.equal(countType(ops, "D"), 0, "the record-leg upsert never emits D");
    // Ledger: exactly ONE carrier, still at its booked rid — no second carrier, no re-mint.
    const ledger = egressReplay(prev, ops, "s");
    assert.equal(ledger.filter(r => r.type === "acp_summary").length, 1, `exactly ONE carrier, got ${ledger.filter(r => r.type === "acp_summary").length}`);
    assert.equal(ledger.find(r => r.type === "acp_summary")!.rid, 5, "the carrier is still at its booked rid");
});

// A minimal CompressionBlock for the carrier-rid write-back test (#9004).
function mkBlock(blockId: string, overrides: Partial<CompressionBlock> = {}): CompressionBlock {
    return {
        blockId, runId: "carrier-rid-sync", tier: 1, summary: `summary ${blockId}`,
        directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
        compressedTokens: 100, createdAt: Date.parse("2026-11-01T00:00:00Z"), survivedCount: 0,
        generation: "young", active: true, ...overrides,
    };
}

test("syncCarrierRidsFromLedger writes the booked carrier rid back onto the block, idempotently, with guards (#9004)", () => {
    // A just-folded / legacy block: no carrierRid yet.
    const session = createSession("carrier-rid-sync");
    session.state.blocks = [mkBlock("b1")];
    // The fold's booked view carries the carrier at its fresh rid.
    const view: EgressViewRow[] = [
        { type: "acp_summary", msgid: "acp_summary_b1", rid: 5, tokens: 20, bytes: "{}", role: "system", direction: "req" },
    ];
    syncCarrierRidsFromLedger(session, view);
    assert.equal(session.state.blocks[0].carrierRid, 5, "the booked rid is written back onto the block");

    // Idempotent: re-syncing the same booked rid is a no-op (no churn).
    syncCarrierRidsFromLedger(session, view);
    assert.equal(session.state.blocks[0].carrierRid, 5, "idempotent — the rid is unchanged");

    // A re-fold books a NEW rid: the block follows it.
    syncCarrierRidsFromLedger(session, [
        { type: "acp_summary", msgid: "acp_summary_b1", rid: 9, tokens: 20, bytes: "{}", role: "system", direction: "req" },
    ]);
    assert.equal(session.state.blocks[0].carrierRid, 9, "a re-fold's new booked rid overwrites");

    // Guards never clobber a booked rid: rid 0 / negative, non-carrier rows, unknown blockId.
    syncCarrierRidsFromLedger(session, [
        { type: "acp_summary", msgid: "acp_summary_b1", rid: 0, tokens: 0, bytes: "{}", role: "system", direction: "req" },
        { type: "acp_summary", msgid: "acp_summary_b1", rid: -3, tokens: 0, bytes: "{}", role: "system", direction: "req" },
        { type: "text", msgid: "", rid: 11, tokens: 0, bytes: "{}", role: "user", direction: "req" },
        { type: "acp_summary", msgid: "acp_summary_nosuch", rid: 12, tokens: 0, bytes: "{}", role: "system", direction: "req" },
    ]);
    assert.equal(session.state.blocks[0].carrierRid, 9, "guards (rid<1, non-carrier, unknown block) never overwrite");

    // Empty view is a no-op.
    syncCarrierRidsFromLedger(session, []);
    assert.equal(session.state.blocks[0].carrierRid, 9, "empty view is a no-op");
});

test("#9021 rid-first bind: a divergent declared tag on a server-stamped row binds by its server rid, never fresh-I a colliding number", () => {
    // The incremental arm (#8966) can re-render a ledger-booked seed row with a
    // re-minted ref tag: the row's server rid is r2, but its leading acp tag now
    // declares m3. Binding by the tag (declaredRid-first) would miss the live r2
    // row and fresh-I the stamped r2 number — colliding with the live rid 2
    // (egressReplay "duplicate row id 2", which #8921 used to soft-drop the whole
    // req batch). Binding rid-first (r.rid ?? r.declaredRid) binds r2 -> U.
    const prev = [stampedRow(2, '{"id":"r2","role":"user","text":"old"}')];
    const next = [stampedRow(2, '{"id":"r2","role":"user","text":"new"}', { declaredRid: 3 })];
    const ops = upsertEgressRows(prev, next, 2);
    assert.equal(countType(ops, "I"), 0, "the divergent-tag row binds by its server rid, never fresh-I");
    assert.equal(countType(ops, "U"), 1, "bytes changed on the bound rid -> exactly one U");
    assert.equal((ops[0] as UpdateOp).rid, 2, "U keeps the bound rid 2");
    // Replay must not fault (no duplicate-row collision).
    const ledger = egressReplay(prev, ops, "s-9021b");
    assert.equal(ledger.length, 1, "the bound row stays a single rid-2 row");
    assert.equal(ledger[0].rid, 2);
});

test("#9021 fresh-I collision guard: a tag-declared rid that is already live is reallocated above the frontier, never re-stood", () => {
    // Force the fresh-I path with a live declared rid. #9276 made rid-STAMPED rows
    // bind by their rid (the direction guard yields to the rid claim), so the
    // rejected-bind path is now exercised on a TAG-DECLARED row (declaredRid, no
    // stamped rid): the bind is rejected by the #8841 direction guard, so the row
    // must NOT stand its live number (rid 2); the guard reallocates it above the
    // frontier. (The guard is the belt-and-suspenders that keeps egressReplay from
    // ever seeing a duplicate row id.)
    const prev = [stampedRow(2, '{"id":"r2","role":"user","text":"x"}', { direction: "res" })];
    const next = [freshRow('{"id":"r2","role":"user","text":"y"}', { direction: "req", declaredRid: 2 })];
    const ops = upsertEgressRows(prev, next, 2);
    assert.equal(countType(ops, "U"), 0, "direction mismatch must not bind");
    const i = ops.find((o) => o.type === "I") as InsertOp | undefined;
    assert.ok(i, "the rejected bind enters fresh");
    assert.notEqual(i!.rid, 2, "fresh-I must not re-stand the live rid 2");
    assert.ok(i!.rid > 2, "fresh-I reallocates above the frontier");
    // The replay must not fault.
    egressReplay(prev, ops, "s-9021a");
});

test("#9021 fresh-I collision guard (consumed set): two rows stamped with the SAME rid in one pass — the second reallocates above the frontier, never re-stands (egressReplay stays duplicate-free)", () => {
    // Both rows arrive stamped with rid 5 (a divergent-tag re-mint can stamp the
    // same fresh number onto two rows). prev is EMPTY, so for the second row both
    // `existing === undefined` and `!prevByRid.has(5)` hold — only the per-pass
    // `consumed` set (NIT-1) stops it from re-standing rid 5. Under the old guard
    // (existing===undefined && r.rid>=1, no consumed check) BOTH rows stood rid 5
    // → egressReplay "duplicate row id 5" → the whole req batch soft-dropped
    // (#9021 silent history loss). This test FAILS on the old guard.
    const prev: EgressViewRow[] = [];
    const next = [
        stampedRow(5, '{"id":"r5","role":"user","text":"a"}'),
        stampedRow(5, '{"id":"r5","role":"user","text":"b"}'),
    ];
    const ops = upsertEgressRows(prev, next, 4);
    const ins = ops.filter((o) => o.type === "I") as InsertOp[];
    assert.equal(ins.length, 2, "both rows enter fresh (no prev to bind)");
    assert.equal(ins[0].rid, 5, "the first row stands its stamped rid 5");
    assert.notEqual(ins[1].rid, 5, "the second row must NOT re-stand rid 5 (consumed guard)");
    assert.ok(ins[1].rid > 5, "the second row reallocates above the frontier");
    // The replayed ledger must be duplicate-free (egressReplay faults on a dup rid).
    const ledger = egressReplay(prev, ops, "s-9021-consumed");
    const rids = ledger.map((l) => l.rid);
    assert.equal(new Set(rids).size, rids.length, "no duplicate rid in the replayed ledger");
});
