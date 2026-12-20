/**
 * #8960 — POSITION matching for the unconfirmed TAIL (owner ruling 2026-12-20).
 *
 * A request row that carries NO rid evidence (no declared acp tag, no
 * server-issued r<rid>) and sits AFTER the last rid-bearing row is the tail the
 * client re-sent because the success response that would have carried its rid
 * never arrived. The record path binds it by POSITION — the i-th such row pairs
 * with the first still-unbound prev request row — and CONTENT confirms
 * (contentEq, modulo the record-time tag layer):
 *   - equal      → absorbed (no op): the re-sent tail row IS the recorded row;
 *   - differs on a PRE row (rid ABOVE a positive confirmation line, with
 *                  bindPreRows) → an in-place U: the row is recorded but not yet
 *                  accepted, so its bytes are NOT frozen — the client's edit
 *                  updates it (#8960 "allow tail U"); the armed gate exempts
 *                  exactly this shape (rid > base);
 *   - differs elsewhere (an accepted/done row, or no confirmation line) → the
 *                  row enters fresh (I); accepted bytes stay frozen.
 *
 * Scope is deliberately NARROW (the "正面撞 #8955" resolution): only TAIL
 * request rows with no rid. A no-rid request row that is NOT tail (it sits at or
 * before the last rid-bearing row) is never position-bound — it enters fresh,
 * exactly as #8953 left it. msgid and h_ never participate: a forked session's
 * changed msgids and a byte-edited row's changed hash cannot hijack a bind.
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
} from "../src/storage/egress-state.ts";

// A prev row as it sits in the recorded ledger (rid assigned, content stored).
function recordedRow(rid: number, bytes: string, opts?: {
    direction?: "req" | "res"; partNum?: number; msgid?: string;
}): EgressViewRow {
    return {
        rid,
        msgid: opts?.msgid ?? "",
        tokens: Math.ceil(bytes.length / 4),
        type: "text",
        bytes,
        role: "user",
        direction: opts?.direction ?? "req",
        partNum: opts?.partNum,
    };
}

// An incoming row with NO rid evidence (client re-send / kernel output).
function freshRow(bytes: string, opts?: {
    direction?: "req" | "res"; partNum?: number; msgid?: string;
}): EgressViewRow {
    return {
        msgid: opts?.msgid ?? "",
        tokens: Math.ceil(bytes.length / 4),
        type: "text",
        bytes,
        role: "user",
        direction: opts?.direction ?? "req",
        declaredRid: undefined,
        partNum: opts?.partNum,
    };
}

// An incoming row the ingress leg already stamped with a server rid (r<rid>).
function stampedRow(rid: number, bytes: string, opts?: {
    direction?: "req" | "res";
}): EgressViewRow {
    return {
        rid,
        msgid: "",
        tokens: Math.ceil(bytes.length / 4),
        type: "text",
        bytes,
        role: "user",
        direction: opts?.direction ?? "req",
    };
}

const eq = (a: string, b: string) => a === b;
const countType = (ops: EgressOp[], t: string) => ops.filter(o => o.type === t).length;

test("stateless re-send: every tail req row absorbs, zero ops", () => {
    const prev = [recordedRow(1, "AAA"), recordedRow(2, "BBB"), recordedRow(3, "CCC")];
    const next = [freshRow("AAA"), freshRow("BBB"), freshRow("CCC")];
    const ops = upsertEgressRows(prev, next, 3, { contentEq: eq });
    assert.equal(ops.length, 0, "all three tail rows absorb — no I, no U");
    assert.deepEqual(next.map(r => r.rid), [1, 2, 3], "bound back to their recorded rids");
});

test("stateless append: the new tail row enters fresh above the frontier", () => {
    const prev = [recordedRow(1, "AAA"), recordedRow(2, "BBB")];
    const next = [freshRow("AAA"), freshRow("BBB"), freshRow("DDD")];
    const ops = upsertEgressRows(prev, next, 2, { contentEq: eq });
    assert.equal(countType(ops, "I"), 1);
    assert.equal(countType(ops, "U"), 0);
    assert.equal((ops[0] as { rid: number }).rid, 3, "the new row takes the next dense number");
    assert.deepEqual(next.map(r => r.rid), [1, 2, 3]);
});

test("served-log tail: rid rows bind by rid, the trailing no-rid req absorbs by position", () => {
    const prev = [recordedRow(1, "AAA"), recordedRow(2, "DDD")];
    // row 1 comes back stamped (r1 → binds by rid); the tail DDD has no rid.
    const next = [stampedRow(1, "AAA"), freshRow("DDD")];
    const ops = upsertEgressRows(prev, next, 2, { contentEq: eq });
    assert.equal(ops.length, 0, "rid row binds, tail row absorbs — no ops");
    assert.equal(next[1].rid, 2, "the tail no-rid row position-matched prev row 2");
});

test("a no-rid req row that is NOT tail is never position-bound (scope guard)", () => {
    // The last rid-bearing row is index 1, so the no-rid row at index 0 is not
    // the tail — it must enter fresh even though its content matches prev row 1.
    const prev = [recordedRow(1, "AAA"), recordedRow(2, "BBB")];
    const next = [freshRow("AAA"), stampedRow(2, "BBB")];
    const ops = upsertEgressRows(prev, next, 2, { contentEq: eq });
    assert.equal(countType(ops, "I"), 1, "the non-tail no-rid row enters fresh");
    assert.equal(countType(ops, "U"), 0);
    assert.equal(next[0].rid, 3, "fresh number above the frontier, NOT a bind to rid 1");
});

test("part split enters fresh — a positional bind never guesses an edit (no U)", () => {
    // prev row 1 was one part; it comes back as two parts plus the tail. The
    // part rows mismatch on partNum → fresh; the tail's content differs → fresh.
    const prev = [recordedRow(1, "AAA"), recordedRow(2, "YYY")];
    const next = [
        freshRow("AAA", { partNum: 1 }),
        freshRow("AAA", { partNum: 2 }),
        freshRow("YYY"),
    ];
    const ops = upsertEgressRows(prev, next, 2, { contentEq: eq });
    assert.equal(countType(ops, "U"), 0, "position matching NEVER emits a U");
    assert.equal(countType(ops, "I"), 3, "all three enter fresh");
});

test("mid-delete: the surviving head absorbs, the shifted row enters fresh (held pit)", () => {
    // q2 was deleted by the client; q3 now sits at q2's position. Content does
    // not match → q3 enters fresh. This is the known mid-list pit the tail scope
    // does not try to solve (it would be content-guessing); the row is not U'd.
    const prev = [recordedRow(1, "AAA"), recordedRow(2, "BBB"), recordedRow(3, "CCC")];
    const next = [freshRow("AAA"), freshRow("CCC")];
    const ops = upsertEgressRows(prev, next, 3, { contentEq: eq });
    assert.equal(next[0].rid, 1, "the unchanged head still absorbs");
    assert.equal(countType(ops, "U"), 0);
    assert.equal(countType(ops, "I"), 1, "the shifted row enters fresh, never a U");
});

test("a changed tail row with NO confirmation line enters fresh — no U", () => {
    // No matchCutoffRid (base unset / first turn). The position path only U's a
    // PRE row when a POSITIVE confirmation line exists (rid > cut > 0, the
    // bindPreRows case). With no line there is nothing to update against, so an
    // edited tail enters fresh. The confirmed-line case is covered below.
    const prev = [recordedRow(1, "AAA"), recordedRow(2, "BBB")];
    const next = [freshRow("AAA"), freshRow("BBB-EDITED")];
    const ops = upsertEgressRows(prev, next, 2, { contentEq: eq });
    assert.equal(countType(ops, "U"), 0, "no confirmation line → no in-place update");
    assert.equal(countType(ops, "I"), 1);
    assert.deepEqual(next.map(r => r.rid), [1, 3], "head absorbed, edited tail is fresh above the frontier");
});

test("a fold carrier is never position-bound (carrier rebind deferred, #8960)", () => {
    // acp_summary_* rows are fold artifacts bound by their server-reserved
    // msgid, not by position. The carrier rebind path is a separate concern the
    // owner deferred; position matching must not touch them.
    const prev = [recordedRow(1, "AAA"), recordedRow(2, "SUMMARY", { msgid: "acp_summary_1" })];
    const next = [freshRow("AAA"), freshRow("SUMMARY", { msgid: "acp_summary_1" })];
    const ops = upsertEgressRows(prev, next, 2, { contentEq: eq });
    // The carrier has no rid evidence and is excluded from position binding → fresh.
    assert.equal(countType(ops, "I"), 1, "the carrier enters fresh (not position-bound)");
    assert.notEqual(next[1].rid, 2, "the carrier did NOT bind to the prev carrier by position");
});

test("system row (rid 0) is untouched by position matching", () => {
    const prev = [
        { msgid: EGRESS_SYSTEM_MSGID, tokens: 5, type: "system", bytes: "SYS", role: "system", direction: "req" } as EgressViewRow,
        recordedRow(1, "AAA"),
    ];
    const next = [
        { msgid: EGRESS_SYSTEM_MSGID, tokens: 5, type: "system", bytes: "SYS", role: "system", direction: "req" } as EgressViewRow,
        freshRow("AAA"),
    ];
    const ops = upsertEgressRows(prev, next, 1, { contentEq: eq });
    assert.equal(ops.length, 0, "system row unchanged, tail req absorbs");
    assert.equal(next[0].rid, 0, "system row keeps sentinel rid 0");
    assert.equal(next[1].rid, 1);
});

test("fork cutoff: a tail row never position-binds a post-cut prev row", () => {
    // #8841 fork cutoff symmetry — a child whose first turn did not re-anchor
    // must not position-bind onto the parent's tail lineage (rid above the cut).
    const prev = [recordedRow(1, "AAA"), recordedRow(7, "BBB")];
    const next = [freshRow("AAA"), freshRow("BBB")];
    const ops = upsertEgressRows(prev, next, 7, { contentEq: eq, matchCutoffRid: 5 });
    // AAA (rid 1 ≤ cut) absorbs; BBB (rid 7 > cut) is refused → fresh.
    assert.equal(next[0].rid, 1, "the pre-cut tail row absorbs");
    assert.equal(countType(ops, "U"), 0);
    assert.equal(countType(ops, "I"), 1, "the post-cut row enters fresh, never binds the parent tail");
    assert.ok((next[1].rid ?? 0) > 5, "the refused row takes a number above the cut");
});

// ── #8960 bindPreRows: the unconfirmed tail the production record leg binds ──
// base = the ack watermark. A tail row ABOVE the line (rid > base) is recorded
// but NOT yet accepted; bindPreRows lets it position-absorb (and U on an edit)
// instead of entering a fresh duplicate every re-send.

test("bindPreRows: an unacked tail row absorbs above the confirmation line (no duplicate)", () => {
    // base=1 — only rid 1 is acked; rids 2,3 are the UNCONFIRMED tail. The client
    // re-sent its whole conversation; with bindPreRows every tail row absorbs.
    const prev = [recordedRow(1, "AAA"), recordedRow(2, "BBB"), recordedRow(3, "CCC")];
    const next = [freshRow("AAA"), freshRow("BBB"), freshRow("CCC")];
    const ops = upsertEgressRows(prev, next, 3, { contentEq: eq, matchCutoffRid: 1, bindPreRows: true });
    assert.equal(ops.length, 0, "every re-sent tail row absorbs — no I, no U");
    assert.deepEqual(next.map(r => r.rid), [1, 2, 3]);
});

test("bindPreRows: an edited unacked tail row updates in place (U on a PRE row)", () => {
    // base=1; the client re-sent the tail and edited the last message. rid 3 is
    // above the line (a PRE row — recorded but not yet accepted), so the edit is
    // an in-place U, not a fresh duplicate. This is the #8960 "allow tail U"
    // handling; the armed gate exempts exactly this shape (rid > base).
    const prev = [recordedRow(1, "AAA"), recordedRow(2, "BBB"), recordedRow(3, "CCC")];
    const next = [freshRow("AAA"), freshRow("BBB"), freshRow("CCC-EDITED")];
    const ops = upsertEgressRows(prev, next, 3, { contentEq: eq, matchCutoffRid: 1, bindPreRows: true });
    assert.equal(countType(ops, "U"), 1, "the edited PRE row is updated in place");
    assert.equal(countType(ops, "I"), 0, "no fresh duplicate row");
    const u = ops.find(op => op.type === "U");
    assert.equal(u?.rid, 3, "the U targets the PRE row's rid");
    assert.equal(u?.bytes, "CCC-EDITED");
    assert.deepEqual(next.map(r => r.rid), [1, 2, 3]);
});

test("bindPreRows: an edited ACCEPTED row (at/below the line) stays frozen — fresh I, no U", () => {
    // base=3 — every row is ACCEPTED (acked). The client re-sent with the last
    // message edited. Accepted bytes are frozen: the edit enters a fresh row, it
    // is NOT a U (the 2026-12-18 freeze ruling still holds for accepted rows).
    const prev = [recordedRow(1, "AAA"), recordedRow(2, "BBB"), recordedRow(3, "CCC")];
    const next = [freshRow("AAA"), freshRow("BBB"), freshRow("CCC-EDITED")];
    const ops = upsertEgressRows(prev, next, 3, { contentEq: eq, matchCutoffRid: 3, bindPreRows: true });
    assert.equal(countType(ops, "U"), 0, "an accepted row is never U'd");
    assert.equal(countType(ops, "I"), 1, "the edit enters fresh");
    assert.equal(next[0].rid, 1);
    assert.equal(next[1].rid, 2);
    assert.ok((next[2].rid ?? 0) > 3, "the edited accepted row is fresh above the frontier");
});