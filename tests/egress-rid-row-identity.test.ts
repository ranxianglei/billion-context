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
 *     a rid in its own leading acp tag (the tag stampEgressOpCitations mints
 *     from the row's rid, #8759) IS the live row with that rid — the diff
 *     compares bytes, it never re-mints ("assigned once and never re-minted —
 *     byte churn cannot renumber citations", kernel/src/refs.ts). #8822: the
 *     rid is the ONLY identity mechanism — the structural-key / byte-matching
 *     fallbacks are retired (client rows carry no msgid after the pin removal,
 *     so structural keys all collide and mismatch). An UNTAGGED row is NEW: it
 *     enters as +I on a frontier rid; prev rows the view does not declare retire
 *     via the -D run. Production resends are tagged (the swap re-serves the
 *     recorded, tagged ledger bytes), so existing rows bind and stay put.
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
import { diffEgressView, egressReplay, EGRESS_SYSTEM_MSGID, type EgressViewRow } from "../src/storage/egress-state.ts";
import { recordEgressTurn, recordEgressGenerationOrphan, EgressChainAnchorError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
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
/** The acp citation tag shape stampEgressOpCitations mints at record time (#8759, #8856) — the row's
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

/** The diff contract (#8774 review M1): replaying the ops over `prev`
 *  reproduces `next` EXACTLY — same row order, same identities, same bytes,
 *  same directions. A non-monotonic composite spine used to emit zero ops for
 *  a reorder and diverge the replay permanently (silent, no fault). */
const view = (rows: EgressViewRow[]) =>
    rows.map((r) => ({ rid: r.rid ?? null, msgid: r.msgid, bytes: r.bytes, direction: r.direction ?? null }));
function assertReplay(prev: EgressViewRow[], ops: ReturnType<typeof diffEgressView>, next: EgressViewRow[]): void {
    const replayed = egressReplay(prev, ops, "s");
    assert.deepEqual(view(replayed), view(next), `replay must reproduce next exactly; ops=${JSON.stringify(ops)}`);
}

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
    assertReplay(prev, ops, next);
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

test("direction guard: a tag never binds across req/res — the mismatched row re-enters fresh (#8822 retires content matching)", () => {
    // Two "" rows (no client identity), distinct rids: a captured 'res' orphan
    // and an idless 'req' row.
    const prev = [
        row("", 5, textBytes("resRow", "Y"), "res"),
        row("", 6, textBytes("reqRow", "X"), "req"),
    ];
    // A 'res' row declaring rid 6 (the 'req' row's rid) carrying the RES
    // row's bytes. The direction guard HOLDS: the tag does not hijack rid 6
    // (a 'req' row is not an edited 'res' row). With content matching retired
    // (#8822), the mismatched row stays unbound — it re-enters as a fresh I,
    // and both unbound prev rows retire through the D-run.
    const next = [row("", undefined, textBytes("resRow", "Y"), "res", 6)];
    const ops = diffEgressView(prev, next, 0);
    assert.equal(ops.length, 2, `expected the D-run + the fresh I, got ${JSON.stringify(ops)}`);
    const d = ops.find((o) => o.type === "D");
    const ins = ops.find((o) => o.type === "I");
    assert.ok(d !== undefined && d.type === "D" && numOf(d, "start") === 5 && numOf(d, "end") === 6, `expected D(5,6), got ${JSON.stringify(ops)}`);
    assert.ok(ins !== undefined && ins.type === "I");
    assert.equal(strOf(ins!, "direction"), "res");
    assertReplay(prev, ops, next);
});

test("composite-spine monotonicity: a tagged reorder cannot cross the rid-first claim — the out-of-order row re-enters as D+I (move semantics), replay == next", () => {
    // prev: A(rid 1), B(rid 2). next swaps them, each declaring the other's
    // rid. rid-first binds B'→B (the client-declared identity); PASS 1 would
    // pin A'→A BACKWARDS across that claim — the composite repair drops the
    // weaker binding, so the moved row retires (D) and re-enters fresh (I),
    // exactly like the untagged move path. The zero-op answer this shape used
    // to produce silently diverged the replay forever (review M1).
    const prev = [
        row("a1", 1, textBytes("a1", "A"), "req"),
        row("b1", 2, textBytes("b1", "B"), "req"),
    ];
    const next = [
        row("b1", undefined, textBytes("b1", "B"), "req", 2),
        row("a1", undefined, textBytes("a1", "A"), "req", 1),
    ];
    const ops = diffEgressView(prev, next, 0);
    // Move = D+I: A retires (rid 1), the swapped-in copy re-enters fresh.
    const ds = ops.filter((o) => o.type === "D");
    const ins = ops.filter((o) => o.type === "I");
    assert.equal(ds.length, 1, `expected one D-run, got ${JSON.stringify(ops)}`);
    assert.equal(numOf(ds[0]!, "start"), 1);
    assert.equal(numOf(ds[0]!, "end"), 1);
    assert.equal(ins.length, 1, `expected one I, got ${JSON.stringify(ops)}`);
    assert.equal(numOf(ins[0]!, "rid"), 3);
    assert.equal(strOf(ins[0]!, "msgid"), "a1");
    assertReplay(prev, ops, next);
});

test("composite-spine monotonicity: a PASS 2 fallback cannot bind below an earlier rid-first claim — edit + insert + reorder shape, replay == next", () => {
    // prev: a1(1), b1(2). next: b1 EDITED declaring rid 2 (rid-first binds
    // it → U), a new untagged row w1, then a1 EDITED declaring rid 1 — the
    // tag is blocked from binding backwards, and PASS 2 would bind a1' to
    // prev[0] (U), crossing the earlier claim. The repair drops it: a1'
    // re-enters as I, prev[0] retires via D.
    const prev = [
        row("a1", 1, textBytes("a1", "A"), "req"),
        row("b1", 2, textBytes("b1", "B"), "req"),
    ];
    const next = [
        row("b1", undefined, textBytes("b1", "B-EDITED"), "req", 2),
        row("w1", undefined, textBytes("w1", "W"), "req"),
        row("a1", undefined, textBytes("a1", "A-EDITED"), "req", 1),
    ];
    const ops = diffEgressView(prev, next, 0);
    const us = ops.filter((o) => o.type === "U");
    const ds = ops.filter((o) => o.type === "D");
    assert.equal(us.length, 1, `expected the b1 edit as the only U, got ${JSON.stringify(ops)}`);
    assert.equal(numOf(us[0]!, "rid"), 2);
    assert.equal(ds.length, 1, `expected one D-run (a1 retired), got ${JSON.stringify(ops)}`);
    assert.equal(numOf(ds[0]!, "start"), 1);
    assert.equal(numOf(ds[0]!, "end"), 1);
    const a1Ins = ops.filter((o) => o.type === "I").find((o) => strOf(o, "msgid") === "a1");
    assert.ok(a1Ins !== undefined, `expected a1' to re-enter as I, got ${JSON.stringify(ops)}`);
    assertReplay(prev, ops, next);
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
    assertReplay(prev, ops, next);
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
    assertReplay(prev, ops, next);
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
    assertReplay(prev, ops, next);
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

test("direction: an echoed orphan retires and the echo re-enters as 'req' — the diff never rewrites a direction (#8822)", () => {
    const st = openStore();
    const sid = "s-direction-echo";
    turn(st, sid, [M("u1", "q"), orphan("h_0000000000000005", "the answer")]);
    const before = stateRows(st, sid);
    // The capture orphan is 'res' — decided at RECORD time by its source.
    const orphanBefore = before.find((r) => r.msgid === "");
    assert.ok(orphanBefore, "the capture orphan must exist");
    assert.equal(orphanBefore.direction, "res");
    // Echo: the client resends the reply as a normal (non-orphan) message, so
    // it is direction 'req'. Under #8822 the untagged echo does not bind the
    // 'res' orphan (the direction guard keeps them apart); the orphan retires
    // and the echo re-enters as a fresh 'req' row. A direction is recorded at
    // record time and never rewritten by the diff.
    turn(st, sid, [M("u1", "q"), M("h_0000000000000005", "the answer", "assistant")]);
    const after = stateRows(st, sid);
    const echoRow = after.find((r) => r.msgid === "");
    assert.ok(echoRow, "the echoed reply must be in the view");
    assert.equal(echoRow.direction, "req");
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

test("end-to-end: a tagged incremental client keeps the existing rids; only the new row enters as I (#8822)", () => {
    const st = openStore();
    const sid = "s-incremental";
    // Turn 1 records u1 (rid 1). Its bytes carry the rid tag exactly as the
    // serve path delivers them (the swap re-serves the recorded tagged bytes).
    turn(st, sid, [M("u1", TAG(1) + "q")]);
    const before = flowRows(st, sid);
    // Turn 2 resends the tagged existing row — it binds rid 1 with identical
    // bytes (no U) — plus one new row. Only the new row enters; the existing
    // row is untouched. (#8822: the rid is the identity, so an existing row
    // must carry its tag to be recognised; an untagged resend re-enters fresh.)
    turn(st, sid, [M("u1", TAG(1) + "q"), M("a1", "a", "assistant")]);
    const after = flowRows(st, sid);
    assert.equal(after.length, before.length + 1);
    const added = after[after.length - 1]!;
    assert.equal(added.row_type, "I");
    assert.equal(added.msgid, "a1");
    assert.equal(added.direction, "req");
});

test("end-to-end armed: a tagged collision-group resend that drops a part — rid-based identity retires exactly the dropped part; no 500 (part-trim exemption), the next turn converges (#8822)", () => {
    const st = openStore();
    const sid = "s-armed-rank";
    // turn 1: ONE split message, three parts (m1 / m1#p1 / m1#p2 → element
    // "m1", partNum 0/1/2) — rids 1/2/3. The recorded bytes carry the rid tags,
    // so the survivors' resend declares rids 1 and 3.
    turn(st, sid, [
        M("m1", TAG(1) + "AAA", "assistant"),
        M("m1#p1", TAG(2) + "BBB", "assistant"),
        M("m1#p2", TAG(3) + "CCC", "assistant"),
    ]);
    const seqAfterT1 = (dbOf(st).prepare("SELECT COALESCE(MAX(op_seq),0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx;
    // turn 2 (ARMED — the client's lane): resend the survivors WITH their tags
    // but DROP the middle part (m1#p1, rid 2). Under #8822 the rid IS the
    // identity: m1 binds rid 1, m1#p2 binds rid 3, and the dropped m1#p1
    // retires through its own D(2,2). The D-gate's part-trim exemption allows
    // it (the retired row's element "m1" still has survivors), so no 500 — and
    // no U/I op is born (the survivors kept their rids and bytes).
    turn(st, sid, [
        M("m1", TAG(1) + "AAA", "assistant"),
        M("m1#p2", TAG(3) + "CCC", "assistant"),
    ], { armed: true });
    const flows = dbOf(st)
        .prepare("SELECT row_type, rid, payload FROM egress_flow WHERE session_id = ? AND op_seq > ? ORDER BY op_seq")
        .all(sid, seqAfterT1) as Array<{ row_type: string; rid: number | null; payload: string }>;
    assert.ok(!flows.some((r) => r.row_type === "U"), `no U op — the survivors kept their rids and bytes, got ${JSON.stringify(flows)}`);
    assert.ok(!flows.some((r) => r.row_type === "I"), "no I op — nothing re-enters; the survivors kept their rids");
    const dRows = dbOf(st)
        .prepare("SELECT payload FROM egress_flow WHERE session_id = ? AND row_type = 'D' ORDER BY op_seq")
        .all(sid) as Array<{ payload: string }>;
    assert.equal(dRows.length, 1, `exactly one D, got ${JSON.stringify(dRows)}`);
    assert.deepEqual(JSON.parse(dRows[0]!.payload), { start: 2, end: 2 }, "the dropped part (rid 2) retires through its own D");
    const states = stateRows(st, sid);
    assert.deepEqual(states.map((r) => r.rid), [0, 1, 3], "the ledger keeps the system carrier + the two surviving rids");
    // turn 3: the same conversation again — the survivors bind, rid 2 is
    // already retired; zero ops (converged).
    const before = flowRows(st, sid).length;
    turn(st, sid, [
        M("m1", TAG(1) + "AAA", "assistant"),
        M("m1#p2", TAG(3) + "CCC", "assistant"),
    ]);
    assert.equal(flowRows(st, sid).length, before, "the repeated turn is silent: converged");
});

test("stampEgressRids: the create/reanchor round mints the rids the record will use — a tagged resend keeps rids, force-retire re-entry mints fresh (#8822, review F2)", () => {
    const st = openStore();
    const sid = "s-stamp-f2";
    // The preflight round of a create: the conversation is already recorded
    // (rids 1/2 under the system carrier's 0). The recorded bytes carry the
    // rid tags exactly as production serves them (the swap re-serves the
    // recorded tagged bytes), so a resend declares rids 1/2.
    turn(st, sid, [M("u1", TAG(1) + "q"), M("a1", TAG(2) + "a", "assistant")]);
    const view = st.egressStateView(sid);
    // stampEgressRids only ever touches egressStateView + egressStateMaxRid —
    // a two-method mock pins the stamp/diff agreement without the server.
    const mockStore = { egressStateView: () => view, egressStateMaxRid: () => 2 } as unknown as Parameters<typeof stampEgressRids>[0];
    type StampMsgs = Parameters<typeof stampEgressRids>[2];
    // WITHOUT the flag: the resend declares rids 1/2 (the swap re-served the
    // recorded tagged bytes), so the diff's rid-first pass binds them and the
    // stamp keeps rids 1/2 — the stamp and the record diff are the same
    // function, so the record re-binds the same rows.
    const resent = [M("u1", TAG(1) + "q"), M("a1", TAG(2) + "a", "assistant")] as unknown as StampMsgs;
    const pinned = stampEgressRids(mockStore, sid, resent, undefined);
    assert.deepEqual(pinned.map((m) => m.ledgerSeq), [1, 2], "a tagged resend binds the existing rids");
    // WITH reanchor (the create round): a create client has no tags yet, so the
    // resend is untagged — the record's diff force-retires both rows and mints
    // FRESH rids. The stamp MUST carry the fresh ones, or the response cites
    // retired rows and every echo the client sends back anchors on a rid the
    // ledger no longer serves (the F2 break: a client append then faults
    // envelope_reanchor and the session is spent).
    const untagged = [M("u1", "q"), M("a1", "a", "assistant")] as unknown as StampMsgs;
    const retired = stampEgressRids(mockStore, sid, untagged, undefined, { reanchor: true });
    assert.deepEqual(retired.map((m) => m.ledgerSeq), [3, 4], "reanchor: the stamp mints the fresh rids the record will use");
});

test("chain guard: the server-driven reanchor round is exempt — a create carrying previous_response_id re-prepares (retire + re-record) instead of faulting chain_anchor_unresolved (review B Minor-1)", () => {
    const st = openStore();
    const sid = "s-chain-reanchor";
    // Round 1: the bootstrap create records (all I — empty prev, no D, the
    // chain guard never fires). These rows are never served: the request's
    // forward has not happened yet.
    turn(st, sid, [M("u1", "q"), M("a1", "a", "assistant")]);
    // Round 2: the internal re-prepare of the SAME create envelope (the
    // preflight fold's runPrepare(true) — isReprepare=true bypasses the
    // create fence — re-runs prepare under the lock). reanchor=true
    // (cmd=create), chainDeclared=true (previous_response_id rides the body),
    // prev = round 1's rows, the resend untagged → forceRetire retires
    // everything and re-records fresh. Pre-fix this faulted 400
    // chain_anchor_unresolved on the force-retire D-run — a false positive on
    // a server-internal artifact (round 1 was never served; the guard's
    // recovery is unactionable on a create anyway — the fence rejects the
    // resend). The guard now exempts reanchor turns.
    const view = recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: [M("u1", "q"), M("a1", "a", "assistant")],
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: true,
        reanchor: true,
        chainDeclared: true,
    });
    // The system carrier survives by position (rid 0); the conversation rows
    // re-enter with FRESH rids (force-retire). No fault.
    assert.deepEqual(
        view.filter((r) => r.rid !== undefined && r.rid > 0).map((r) => r.rid),
        [3, 4],
        "the re-prepare mints fresh rids",
    );
    const flows = flowRows(st, sid);
    assert.ok(flows.some((f) => f.row_type === "D" && f.rid === null), "round 1's rows retired via a D-run");
    assert.deepEqual(
        stateRows(st, sid).map((r) => r.rid),
        [0, 3, 4],
        "the live view is the re-prepare's rows",
    );
});

test("chain guard still fires on a CLIENT-driven chain turn: an append declaring previous_response_id whose diff retires a row faults chain_anchor_unresolved and records nothing (the 2026-12-10 ruling stands)", () => {
    const st = openStore();
    const sid = "s-chain-append";
    turn(st, sid, [M("u1", "q"), M("a1", "a", "assistant")]);
    const before = flowRows(st, sid).length;
    // A tail-only resend (a1 gone) WITH a chain declaration and NO reanchor:
    // the diff would retire rid 2 → the guard must fault BEFORE any write
    // (recovery: resend the full input without previous_response_id).
    assert.throws(
        () =>
            recordEgressTurn({
                store: st,
                sessionId: sid,
                prev: st.egressStateView(sid),
                baseSeq: st.egressStateMaxSeq(sid),
                conversation: [M("u1", "q")],
                systemText: "SYS",
                nowMs: (now += 1_000),
                armed: false,
                reanchor: false,
                chainDeclared: true,
            }),
        EgressChainAnchorError,
        "the chain declaration is unverifiable and the diff retires a row",
    );
    assert.equal(flowRows(st, sid).length, before, "nothing was recorded — the fault precedes any write");
});
