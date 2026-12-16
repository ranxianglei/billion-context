/**
 * #8774 — rid-first row identity + explicit req/res direction.
 *
 * Three contracts this issue adds on top of the structural diff:
 *  1. DIRECTION is recorded, never inferred: every flow/state row carries
 *     'req' (the client sent it) or 'res' (the server capture path generated
 *     it) — decided at record time by WHERE the row came from, not by a diff
 *     after the fact, and not by the msgid "" sentinel (which now means only
 *     "no client identity").
 *  2. IDENTITY comes BEFORE change detection: a next row whose text declares
 *     a rid in its own leading acp tag (the tag stampEgressCitations mints
 *     from the row's rid, #8759) IS the live row with that rid — the diff
 *     compares bytes, it never re-mints ("assigned once and never re-minted —
 *     byte churn cannot renumber citations", kernel/src/refs.ts). Untagged
 *     rows keep the structural matching: idless/proxy lanes never get tags,
 *     and an incremental client sends only new messages.
 *  3. CREATE semantics follow the rid: a reanchor turn that declares NO row
 *     identities retires every row and re-enters fresh (the system carrier
 *     survives); a create WITH rid tags keeps the cited rows' identities and
 *     retires only what the create does not cite.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { diffEgressView, EGRESS_SYSTEM_MSGID, type EgressViewRow } from "../src/storage/egress-state.ts";
import { recordEgressTurn, recordEgressGenerationOrphan, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-rid-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;

const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
/** A server-generated response: recorded as an orphan (empty msgid) → 'res'. */
const orphan = (id: string, text: string, role: "assistant" = "assistant") =>
    ({ ...M(id, text, role), orphan: true }) as EgressSourceMsg;
/** The acp citation tag shape stampEgressCitations mints (#8759) — the row's
 *  rid made visible on the wire. \x3c/\x3e escapes per the repo source rule. */
const TAG = (rid: number, tokens = 177) => `\x3cacp tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;

let now = 1_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean } = {},
): void {
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? false,
    });
}
/** Flow rows for a session, in op order (now including the direction column). */
const flowRows = (st: EgressOpLogStore, sid: string) =>
    dbOf(st)
        .prepare("SELECT op_seq, row_type, rid, msgid, direction FROM egress_flow WHERE session_id = ? ORDER BY op_seq")
        .all(sid) as Array<{ op_seq: number; row_type: string; rid: number; msgid: string; direction: string | null }>;
/** Live state rows, in rid order. */
const stateRows = (st: EgressOpLogStore, sid: string) =>
    dbOf(st)
        .prepare("SELECT rid, msgid, direction, bytes FROM egress_state WHERE session_id = ? ORDER BY rid")
        .all(sid) as Array<{ rid: number; msgid: string; direction: string; bytes: string }>;

// --- unit-level row builders for the diff tests ---

const row = (msgid: string, rid: number | undefined, bytes: string, direction: "req" | "res", declaredRid?: number): EgressViewRow => ({
    msgid,
    ...(rid !== undefined ? { rid } : {}),
    tokens: 1,
    type: "text",
    bytes,
    direction,
    ...(declaredRid !== undefined ? { declaredRid } : {}),
});
const sysRow = (rid: number | undefined, bytes: string): EgressViewRow => ({
    msgid: EGRESS_SYSTEM_MSGID,
    ...(rid !== undefined ? { rid } : {}),
    tokens: 9,
    type: "system",
    role: "system",
    bytes,
    direction: "req",
});
const textBytes = (id: string, text: string) => JSON.stringify({ id, role: "user", contentType: "text", text });

const numOf = (o: object, k: string): number => (o as Record<string, unknown>)[k] as number;
const strOf = (o: object, k: string): string | undefined => (o as Record<string, unknown>)[k] as string | undefined;

// ---------------------------------------------------------------------------
// 1. RID-FIRST IDENTITY — identity before change detection
// ---------------------------------------------------------------------------

test("rid-first: a tagged row IS the live row with that rid — bytes drift is a U, never D+I churn", () => {
    const prev = [
        row("u1", 3, textBytes("u1", "q"), "req"),
        row("a1", 4, textBytes("a1", "old answer"), "req"),
    ];
    const next = [
        row("u1", undefined, textBytes("u1", "q"), "req", 3),               // unchanged, declares rid 3
        row("a1", undefined, textBytes("a1", "EDITED answer"), "req", 4),   // drifted, declares rid 4
    ];
    const ops = diffEgressView(prev, next, 0);
    // One U on the declared rid — no D, no I: the row kept its identity.
    assert.equal(ops.length, 1, `expected a single U, got ${JSON.stringify(ops)}`);
    assert.equal(ops[0]!.type, "U");
    assert.equal(numOf(ops[0]!, "rid"), 4);
});

test("rid-first: a full resend of unchanged tagged rows produces ZERO ops (the churn killer)", () => {
    const prev = [
        row("u1", 1, textBytes("u1", "q"), "req"),
        row("a1", 2, textBytes("a1", "a"), "req"),
    ];
    const next = [
        row("u1", undefined, textBytes("u1", "q"), "req", 1),
        row("a1", undefined, textBytes("a1", "a"), "req", 2),
    ];
    assert.deepEqual(diffEgressView(prev, next, 0), []);
});

test("rid-first guard: a tag whose structural key disagrees falls through to structural matching (#8098-13 shape change stays D+I)", () => {
    const prev = [row("a1", 4, textBytes("a1", "x"), "req")];
    // Declares rid 4, but a DIFFERENT element — the rid hit must not bind
    // across elements; a structural change keeps its D+I semantics.
    const next = [row("b1", undefined, textBytes("b1", "x"), "req", 4)];
    const ops = diffEgressView(prev, next, 0);
    assert.equal(ops.length, 2, `expected D+I, got ${JSON.stringify(ops)}`);
    const d = ops.find((o) => o.type === "D");
    const ins = ops.find((o) => o.type === "I");
    assert.ok(d !== undefined && d.type === "D" && numOf(d, "start") === 4);
    assert.ok(ins !== undefined && ins.type === "I");
    assert.equal(numOf(ins!, "rid"), 5);
    assert.equal(strOf(ins!, "msgid"), "b1");
});

test("direction guard: a tag never binds across req/res — the mismatched tag falls through to content matching", () => {
    // Two "" rows (no client identity), same structural key, distinct rids:
    // a captured 'res' orphan and an idless 'req' row.
    const prev = [
        row("", 5, textBytes("resRow", "Y"), "res"),
        row("", 6, textBytes("reqRow", "X"), "req"),
    ];
    // A 'res' row declaring rid 6 (the 'req' row's rid) carrying the RES
    // row's bytes. Without the direction guard the tag would hijack rid 6
    // (U on 6, D on 5); with the guard the tag is ignored and content
    // matching pairs the row with the res row it equals (no op, D on 6).
    const next = [row("", undefined, textBytes("resRow", "Y"), "res", 6)];
    const ops = diffEgressView(prev, next, 0);
    assert.equal(ops.length, 1, `expected only the D of the unclaimed req row, got ${JSON.stringify(ops)}`);
    assert.equal(ops[0]!.type, "D");
    assert.equal(numOf(ops[0]!, "start"), 6);
});

test("rid-first guard: the binding stays monotonic — an out-of-order tag falls through to structural matching", () => {
    // prev: A(rid 1), B(rid 2). next swaps them, each declaring the other's
    // rid. The spine must remain an order-preserving subsequence: the second
    // (out-of-order) tag cannot bind backwards; it falls through, and the
    // structural passes decide (bytes-equal pin / fallback), never a rid
    // renumber against the spine.
    const prev = [
        row("a1", 1, textBytes("a1", "A"), "req"),
        row("b1", 2, textBytes("b1", "B"), "req"),
    ];
    const next = [
        row("b1", undefined, textBytes("b1", "B"), "req", 2),
        row("a1", undefined, textBytes("a1", "A"), "req", 1),
    ];
    const ops = diffEgressView(prev, next, 0);
    // Both rows still present with equal bytes: the bytes-equal pin rescues
    // the out-of-order row, so the two-row set is stable — zero ops.
    assert.deepEqual(ops, [], `a monotonic fall-through must stay silent, got ${JSON.stringify(ops)}`);
});

// ---------------------------------------------------------------------------
// 2. CREATE SEMANTICS — the rid decides every row's fate
// ---------------------------------------------------------------------------

test("create (no rid declared): a reanchor retires every conversation row and re-enters fresh; the system carrier survives as a U", () => {
    const prev = [
        sysRow(0, "SYS-v1"),
        row("u1", 1, textBytes("u1", "q"), "req"),
        row("a1", 2, textBytes("a1", "a"), "req"),
    ];
    const next = [
        sysRow(undefined, "SYS-v2"),                            // changed system text → its U (the only allowed U)
        row("x1", undefined, textBytes("x1", "fresh"), "req"),  // untagged: no identity claim
        row("x2", undefined, textBytes("x2", "fresh2"), "req"),
    ];
    const ops = diffEgressView(prev, next, 0, { reanchor: true });
    // Force-retire: the whole old conversation goes as ONE D-run …
    const ds = ops.filter((o) => o.type === "D");
    assert.equal(ds.length, 1, `expected one D-run, got ${JSON.stringify(ops)}`);
    assert.equal(numOf(ds[0]!, "start"), 1);
    assert.equal(numOf(ds[0]!, "end"), 2);
    // … the system carrier matches positionally (bytes changed → U on rid 0) …
    const us = ops.filter((o) => o.type === "U");
    assert.equal(us.length, 1);
    assert.equal(numOf(us[0]!, "rid"), 0);
    // … and every fresh row enters as I with the next free rids.
    const ins = ops.filter((o) => o.type === "I");
    assert.equal(ins.length, 2);
    assert.equal(numOf(ins[0]!, "rid"), 3);
    assert.equal(numOf(ins[1]!, "rid"), 4);
});

test("create (rid declared): cited rows keep their identity; uncited rows retire; new rows enter", () => {
    const prev = [
        sysRow(0, "SYS"),
        row("u1", 1, textBytes("u1", "q"), "req"),
        row("a1", 2, textBytes("a1", "a"), "req"),
    ];
    const next = [
        sysRow(undefined, "SYS"),                             // unchanged carrier
        row("a1", undefined, textBytes("a1", "a"), "req", 2),  // cites rid 2 — keeps identity, no op
        row("n1", undefined, textBytes("n1", "new"), "req"),   // new, untagged → I
    ];
    const ops = diffEgressView(prev, next, 0, { reanchor: true });
    // A declared rid switches force-retire OFF: the rid-first pass runs.
    assert.equal(ops.length, 2, `expected D(u1)+I(n1), got ${JSON.stringify(ops)}`);
    const d = ops.find((o) => o.type === "D");
    assert.ok(d !== undefined && d.type === "D");
    assert.equal(numOf(d!, "start"), 1);
    assert.equal(numOf(d!, "end"), 1);
    const ins = ops.find((o) => o.type === "I");
    assert.ok(ins !== undefined && ins.type === "I");
    assert.equal(numOf(ins!, "rid"), 3);
    assert.equal(strOf(ins!, "msgid"), "n1");
});

test("a declared rid switches force-retire OFF — cited rows keep identity, an uncited 'res' row enters fresh", () => {
    const prev = [sysRow(0, "SYS"), row("u1", 1, textBytes("u1", "q"), "req")];
    const next = [
        sysRow(undefined, "SYS"),
        row("u1", undefined, textBytes("u1", "q"), "req", 1),   // cites rid 1 — kept, no op
        row("a1", undefined, textBytes("a1", "a"), "res", 2),   // captured reply, rid 2 not in prev → I
    ];
    const ops = diffEgressView(prev, next, 0, { reanchor: true });
    assert.equal(ops.length, 1, `expected only the fresh I, got ${JSON.stringify(ops)}`);
    assert.equal(ops[0]!.type, "I");
    assert.equal(numOf(ops[0]!, "rid"), 2);
    assert.equal(strOf(ops[0]!, "direction"), "res", "the I op carries the row's recorded direction");
});

// ---------------------------------------------------------------------------
// 3. DIRECTION — recorded at record time, in BOTH tables
// ---------------------------------------------------------------------------

test("direction: request rows land as 'req', capture orphans as 'res' — in BOTH flow and state", () => {
    const st = openStore();
    const sid = "s-direction";
    turn(st, sid, [M("u1", "q")]);
    recordEgressGenerationOrphan({
        store: st,
        sessionId: sid,
        message: orphan("h_0000000000000009", "the answer"),
        nowMs: (now += 1_000),
    });
    const flows = flowRows(st, sid);
    const states = stateRows(st, sid);
    // Every row's direction follows its SOURCE: "" (capture) → 'res', else 'req'.
    for (const r of flows) {
        if (r.row_type === "I") assert.equal(r.direction, r.msgid === "" ? "res" : "req", `flow row ${r.op_seq}`);
    }
    for (const r of states) assert.equal(r.direction, r.msgid === "" ? "res" : "req", `state row rid ${r.rid}`);
    // The capture orphan exists and is 'res' — decided at record time by its
    // SOURCE (the capture path), never inferred from a diff.
    const orphanFlows = flows.filter((r) => r.row_type === "I" && r.msgid === "");
    assert.ok(orphanFlows.length >= 1, `expected a capture orphan, got ${JSON.stringify(flows)}`);
    for (const r of orphanFlows) assert.equal(r.direction, "res");
});

test("direction: the echoed orphan keeps its birth direction 'res' (a diff never rewrites it)", () => {
    const st = openStore();
    const sid = "s-direction-echo";
    turn(st, sid, [M("u1", "q"), orphan("h_0000000000000005", "the answer")]);
    const before = stateRows(st, sid);
    // Echo: the client resends; the kernel re-mints h_ and the row arrives as
    // the SAME row (bytes identical) — direction unchanged.
    turn(st, sid, [M("u1", "q"), M("h_0000000000000005", "the answer", "assistant")]);
    const after = stateRows(st, sid);
    assert.equal(after.length, before.length);
    const resRow = after.find((r) => r.msgid === "");
    assert.ok(resRow, "the orphan row must survive the echo");
    assert.equal(resRow.direction, "res");
});

// ---------------------------------------------------------------------------
// 4. END-TO-END through recordEgressTurn — the wire-level contracts
// ---------------------------------------------------------------------------

test("end-to-end: a full resend of tagged rows keeps every rid — zero new flow rows", () => {
    const st = openStore();
    const sid = "s-rid-resend";
    const tagged = TAG(1); // the rid stampEgressRids will mint for the first row
    turn(st, sid, [M("u1", tagged + "q")]);
    const before = flowRows(st, sid);
    assert.equal(before.filter((r) => r.row_type === "I").length, 2); // system + u1(rid 1)
    // The client resends the conversation verbatim (tags included — the
    // serve path delivers the recorded bytes). Identity first: the rid hit
    // binds the row, the bytes are equal, NOTHING changes.
    turn(st, sid, [M("u1", tagged + "q")]);
    const after = flowRows(st, sid);
    assert.equal(after.length, before.length, `resend must be silent, got: ${JSON.stringify(after.slice(before.length))}`);
});

test("end-to-end: drifted bytes on a rid-declared row — the ledger wins (freeze), no churn", () => {
    const st = openStore();
    const sid = "s-rid-drift";
    const tagged = TAG(1);
    turn(st, sid, [M("u1", tagged + "q")]);
    const before = stateRows(st, sid);
    // Drifted resend: same declared rid, different text. The freeze layer
    // rewrites the row's bytes back to the ledger's BEFORE the diff — the
    // rid identity holds, no D+I, and the live bytes never change.
    turn(st, sid, [M("u1", tagged + "q DRIFTED")]);
    const after = stateRows(st, sid);
    assert.equal(after.length, before.length);
    assert.equal(after.find((r) => r.rid === 1)?.bytes, before.find((r) => r.rid === 1)?.bytes);
});

test("end-to-end: an incremental client (untagged, new rows only) enters as I; existing rows untouched", () => {
    const st = openStore();
    const sid = "s-incremental";
    turn(st, sid, [M("u1", "q")]);
    const before = flowRows(st, sid);
    turn(st, sid, [M("u1", "q"), M("a1", "a", "assistant")]);
    const after = flowRows(st, sid);
    assert.equal(after.length, before.length + 1);
    const added = after[after.length - 1]!;
    assert.equal(added.row_type, "I");
    assert.equal(added.msgid, "a1");
    assert.equal(added.direction, "req");
});