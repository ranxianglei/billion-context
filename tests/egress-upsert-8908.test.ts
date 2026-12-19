/**
 * #8908 — the record path's per-row upsert (upsertEgressRows) replaces
 * diffEgressView's full structural diff on the persistence leg. These tests pin
 * the CONTRACT:
 *   - a bound row (declared acp tag rid, else the ingress-stamped r<rid>) whose
 *     bytes are unchanged emits NO op; changed bytes emit U (never I, never a
 *     new number — the rid is stable);
 *   - an unbound row enters fresh (I) above the frontier with a dense,
 *     monotonic, never-reused rid;
 *   - a prev row the client trimmed is NEVER traversed and emits NO D — D is
 *     produced only by the compress fold (#8896), so the D-gate's "client
 *     deleted history it was told to keep" fault is retired (issue #8908 pt 5);
 *   - the two binding guards mirror diffEgressView exactly (#8841 direction,
 *     #8841 fork cutoff) — a rejected bind enters fresh, it does not corrupt the
 *     state. The msgid-agreement guard is retired with #8960: rid is the
 *     identity and the msgid column is write-once metadata, not part of binding;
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
    EGRESS_SYSTEM_MSGID,
    type EgressOp,
    type EgressViewRow,
    type InsertOp,
    type UpdateOp,
    type DeleteOp,
} from "../src/storage/egress-state.ts";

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
    const next = [stampedRow(5, '{"id":"r5","role":"user","text":"a"}', { declaredRid: 5 }), freshRow('{"id":"acp_flow","role":"user","text":"b"}')];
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
    assert.equal(u.msgid, EGRESS_SYSTEM_MSGID);
});

test("#8841 direction guard: a req rid does not bind a res row → fresh I", () => {
    const bytes = '{"id":"r5","role":"user","text":"x"}';
    const prev = [stampedRow(5, bytes, { direction: "req" })];
    const next = [stampedRow(5, bytes, { direction: "res", declaredRid: 5 })];
    const ops = upsertEgressRows(prev, next, 5);
    assert.equal(countType(ops, "U"), 0, "direction mismatch must not bind");
    assert.equal(countType(ops, "I"), 1, "the rejected bind enters fresh");
    assert.equal((ops[0] as InsertOp).rid, 6);
});

test("#8841 fork cutoff: a rid past the fork point does not bind → fresh I", () => {
    const bytes = '{"id":"r7","role":"user","text":"x"}';
    const prev = [stampedRow(7, bytes)];
    const next = [stampedRow(7, bytes, { declaredRid: 7 })];
    // Fork point at rid 5: rid 7 is a post-fork occurrence, not the child's lineage.
    const ops = upsertEgressRows(prev, next, 7, { matchCutoffRid: 5 });
    assert.equal(countType(ops, "U"), 0);
    assert.equal(countType(ops, "I"), 1);
});

test("rid-only binding (#8960): a declared rid binds even when the msgid column differs — U on that rid, write-once msgid kept", () => {
    // A tag whose rid points at a live row. rid IS the identity (#8960 — the
    // msgid-agreement guard is retired), so the row binds to rid 5 even though
    // its msgid ("") differs from the bound row's ("host-x"). Bytes differ → U
    // on rid 5, carrying the BOUND row's write-once msgid ("host-x"), NOT the
    // incoming "". No fresh row, no corrupting msgid divergence in the flow.
    const prev = [stampedRow(5, '{"id":"r5","role":"user","text":"a"}')];
    const next = [freshRow('{"id":"acp_flow","role":"user","text":"b"}', { declaredRid: 5 })];
    // Force a msgid disagreement: give prev a non-empty msgid that next lacks.
    prev[0].msgid = "host-x";
    next[0].msgid = "";
    const ops = upsertEgressRows(prev, next, 5);
    assert.equal(countType(ops, "U"), 1, "the declared rid binds by rid alone");
    assert.equal(countType(ops, "I"), 0, "no fresh row — it bound to rid 5");
    const u = ops[0] as UpdateOp;
    assert.equal(u.rid, 5);
    assert.equal(u.msgid, "host-x", "the U carries the bound row's write-once msgid, not the incoming one");
});

test("reply rows allocate ABOVE the ingress-stamped request rids (no number reuse)", () => {
    // Empty store frontier (nothing persisted yet), but ingress already stamped
    // request rows at rid 10..12. The kernel appends a reply row with no rid.
    const prev: EgressViewRow[] = [];
    const next = [
        stampedRow(10, '{"id":"r10","role":"user","text":"q1"}'),
        stampedRow(11, '{"id":"r11","role":"assistant","text":"q2"}'),
        freshRow('{"id":"acp_flow","role":"assistant","text":"reply"}', { direction: "res" }),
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
        freshRow('{"id":"acp_flow","role":"user","text":"b"}'),
        freshRow('{"id":"acp_flow","role":"user","text":"c"}'),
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
        freshRow('{"id":"acp_flow","role":"assistant","text":"reply"}', { direction: "res" }),
    ];
    const ops = upsertEgressRows(prev, next, 3);
    assert.equal(countType(ops, "D"), 0, "prev rows are never traversed for retirement");
    assert.equal(countType(ops, "U"), 0, "unchanged bound rows emit nothing");
    const iRids = ops.filter(o => o.type === "I").map(o => (o as InsertOp).rid);
    assert.deepEqual(iRids, [4, 5, 6], "ingress-stamped rids 4,5 STAND (kernel saw r4/r5); reply takes 6 above them");
    assert.equal((ops[0] as InsertOp).after, 3, "the first fresh row anchors on the last bound row");
});