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
import { buildFoldOps, egressReplay, EGRESS_SYSTEM_MSGID, EgressStateCorruptError, type EgressViewRow } from "../src/storage/egress-state.ts";
import { recordEgressTurn, recordEgressTurnDelta, recordEgressGenerationOrphan, EgressChainAnchorError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { stampEgressRids, stampFlowNumbers } from "../src/server/egress-lane-io.ts";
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
const TAG = (rid: number, tokens = 177) => `\x3cacp dir="req" tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;

let now = 1_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean } = {},
): void {
    // delta contract (recordEgressTurnDelta) — the production seam records a fresh tail via the
    // delta API; view-mode full-duplicate assertion does not apply (#9260).
    recordEgressTurnDelta(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? false,
    }));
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
function assertReplay(prev: EgressViewRow[], ops: ReturnType<typeof buildFoldOps>, next: EgressViewRow[]): void {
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
    const ops = buildFoldOps(prev, next, 0);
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
    assert.deepEqual(buildFoldOps(prev, next, 0), []);
});

// REMOVED (rid-only ruling 2026-12-18, #8877): the structural-key fallthrough
// guard is gone. A tag now binds purely by its declared rid; there is no
// "structural key disagrees" second pass to fall through to. A rid hit onto a
// different element (msgid change on a stable rid) is not a distinct path any
// more — rid IS the row identity. The rid-binding contract is covered by the
// tests below (full resend, drift, incremental).

// REMOVED (rid-only ruling 2026-12-18, #8877): the direction guard is gone.
// Binding is by rid alone — a declared rid binds its row regardless of
// req/res direction. Direction is recorded (birth-source decides it) but is
// never a binding guard. See the "direction follows SOURCE" test above, which
// still pins that direction is decided at record time, not by the diff.

test("rid-only: reordering rid-declared rows is a no-op — each row is found by its rid, position carries no meaning", () => {
    // prev: A(rid 1), B(rid 2). next swaps them, each declaring the other's
    // rid. rid-only binds each row to its declared rid (B'→rid 2, A'→rid 1),
    // bytes are equal, so NOTHING changes. The monotonicity repair that used
    // to force a moved row through D+I is gone (#8877): rid IS the identity.
    // The materialized view is queried ORDER BY rid, so a pure reorder never
    // reaches the wire — there is no "move" to express.
    const prev = [
        row("a1", 1, textBytes("a1", "A"), "req"),
        row("b1", 2, textBytes("b1", "B"), "req"),
    ];
    const next = [
        row("b1", undefined, textBytes("b1", "B"), "req", 2),
        row("a1", undefined, textBytes("a1", "A"), "req", 1),
    ];
    assert.deepEqual(buildFoldOps(prev, next, 0), []);
});

// REMOVED (rid-only ruling 2026-12-18, #8877): the PASS-2 positional fallback
// and the composite monotonicity repair are gone. The edit+insert+reorder shape
// this pinned no longer has a special path: each declared rid binds its row
// (b1→U on rid 2, a1→U on rid 1), the untagged w1 enters as I, and nothing is
// "blocked from binding backwards" because there is no ordering claim to cross.
// The plain edit→U contract is covered by the collision/3-part tests below.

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
    const ops = buildFoldOps(prev, next, 0, { reanchor: true });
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
    const ops = buildFoldOps(prev, next, 0, { reanchor: true });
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
    const ops = buildFoldOps(prev, next, 0, { reanchor: true });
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

// REMOVED (rid-only ruling 2026-12-18, #8877): a churn-FREE echo of an untagged
// orphan relied on the byte-pin / structural fallback to pair the echoed row
// with the stored one. Under rid-only an untagged row carries no identity, so
// it re-enters as I (churn) — the echo no longer "keeps its row", though its
// birth direction is still 'res' (decided at record time). Direction stability
// is pinned by the "direction follows its SOURCE" test above; the rid-binding
// echo contract (a TAGGED row keeps its rid and direction on resend) is pinned
// by "a full resend of tagged rows keeps every rid" below.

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

test("end-to-end: drifted bytes on a rid-declared row — the rid binds, the byte change is a U (no freeze, no churn)", () => {
    const st = openStore();
    const sid = "s-rid-drift";
    const tagged = TAG(1);
    turn(st, sid, [M("u1", tagged + "q")]);
    const before = flowRows(st, sid).length;
    // Drifted resend: same declared rid, different text. rid-only binds the row
    // by its rid (no churn — the row keeps rid 1), and because the bytes differ
    // the diff emits a U. The freeze layer that used to rewrite drifted bytes
    // back to the ledger is retired (#8767), so the U is written (record lane).
    turn(st, sid, [M("u1", tagged + "q DRIFTED")]);
    const after = stateRows(st, sid);
    assert.equal(after.length, stateRows(st, sid).length);
    assert.ok(after.find((r) => r.rid === 1)?.bytes?.includes("DRIFTED"), "the drifted bytes land on rid 1 via U");
    const us = dbOf(st)
        .prepare("SELECT rid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq")
        .all(sid) as Array<{ rid: number }>;
    assert.deepEqual(us.map((r) => r.rid), [1], "exactly one U, on rid 1");
    assert.equal(flowRows(st, sid).length, before + 1, "the U is the only new flow row (no D+I churn)");
});

test("end-to-end: an incremental client — the existing rid-tagged row keeps its rid; only the new row enters as I", () => {
    const st = openStore();
    const sid = "s-incremental";
    // The serve path stamps every recorded row with its rid tag, so an
    // incremental client echoes the existing row tagged and appends a new one.
    // rid-only: the tagged u1 binds to rid 1 (untouched), the untagged a1 has
    // no identity to bind and enters fresh as I.
    const tagged = TAG(1);
    turn(st, sid, [M("u1", tagged + "q")]);
    const before = flowRows(st, sid);
    turn(st, sid, [M("u1", tagged + "q"), M("a1", "a", "assistant")]);
    const after = flowRows(st, sid);
    assert.equal(after.length, before.length + 1, `only the new row enters, got ${JSON.stringify(after.slice(before.length))}`);
    const added = after[after.length - 1]!;
    assert.equal(added.row_type, "I");
    assert.equal(added.msgid, "a1");
    assert.equal(added.direction, "req");
    // The existing row is untouched: still rid 1, no D/U against it.
    assert.deepEqual(stateRows(st, sid).find((r) => r.msgid === "u1")?.rid, 1);
});

test("end-to-end armed: a tagged resend that drops a part — the dropped part's rid is NOT retired (#8908), the survivors keep their rids, the next turn converges", () => {
    const st = openStore();
    const sid = "s-armed-rank";
    // turn 1: ONE split message, three parts (m1 / m1#p1 / m1#p2 → element
    // "m1", partNum 0/1/2), rids 1/2/3. The recorded bytes carry the wire tags
    // (#8759 stamps them at record time), so the survivors' resend declares
    // rids 1 and 3.
    turn(st, sid, [
        M("m1", TAG(1) + "AAA", "assistant"),
        M("m1#p1", TAG(2) + "BBB", "assistant"),
        M("m1#p2", TAG(3) + "CCC", "assistant"),
    ]);
    const seqAfterT1 = (dbOf(st).prepare("SELECT COALESCE(MAX(op_seq),0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx;
    // turn 2 (ARMED): resend the survivors WITH their tags but DROP the middle
    // part. rid-only: m1 binds rid 1, m1#p2 binds rid 3 (bytes equal → no U).
    // #8908 retired the normal-path D: the dropped middle part's rid 2 is
    // simply never claimed again and is LEFT in the append-only flow (no D).
    // A non-system U here would be an armed fault, but there is none (the
    // survivors' bytes are unchanged).
    turn(st, sid, [
        M("m1", TAG(1) + "AAA", "assistant"),
        M("m1#p2", TAG(3) + "CCC", "assistant"),
    ], { armed: true });
    const flows = dbOf(st)
        .prepare("SELECT row_type, rid, payload FROM egress_flow WHERE session_id = ? AND op_seq > ? ORDER BY op_seq")
        .all(sid, seqAfterT1) as Array<{ row_type: string; rid: number | null; payload: string }>;
    assert.ok(!flows.some((r) => r.row_type === "U"), `no U op — the survivors' bytes are unchanged, got ${JSON.stringify(flows)}`);
    assert.ok(!flows.some((r) => r.row_type === "I"), "no I op — nothing re-enters; the survivors kept their rids");
    const dCount = (dbOf(st).prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'D'").get(sid) as { c: number }).c;
    assert.equal(dCount, 0, `no D — #8908 retired the normal-path D; the dropped part stays in the append-only flow, got ${dCount}`);
    const states = stateRows(st, sid);
    assert.deepEqual(states.map((r) => r.rid), [0, 1, 2, 3], "the ledger keeps the system carrier + all three rids (the dropped part is NOT retired under #8908)");
    // turn 3: the same conversation again — both survivors bind; the dropped
    // rid 2 is simply never referenced; zero ops (converged).
    const before = flowRows(st, sid).length;
    turn(st, sid, [
        M("m1", TAG(1) + "AAA", "assistant"),
        M("m1#p2", TAG(3) + "CCC", "assistant"),
    ]);
    assert.equal(flowRows(st, sid).length, before, "the repeated turn is silent: converged");
});

test("stampEgressRids: the create/reanchor round mints the rids the record will use — force-retire re-entry, the stamp follows (review F2)", () => {
    const st = openStore();
    const sid = "s-stamp-f2";
    // The preflight round of a create: the conversation is already recorded
    // (rids 1/2 under the system carrier's 0).
    turn(st, sid, [M("u1", "q"), M("a1", "a", "assistant")]);
    const view = st.egressStateView(sid);
    // stampEgressRids only ever touches egressStateView + egressStateMaxRid —
    // a two-method mock pins the stamp/diff agreement without the server.
    const mockStore = { egressStateView: () => view, egressStateMaxRid: () => 2 } as unknown as Parameters<typeof stampEgressRids>[0];
    type StampMsgs = Parameters<typeof stampEgressRids>[2];
    // The re-prepare round re-sends the SAME conversation. The serve path
    // stamps every recorded row with its rid tag, so the resent rows declare
    // rids 1/2 — rid-only binds them to the existing ledger rows (the byte-pin
    // fallback that used to match untagged resends is gone, #8877).
    const resent = [M("u1", TAG(1) + "q"), M("a1", TAG(2) + "a", "assistant")] as unknown as StampMsgs;
    // WITHOUT the flag: rid binding — the resent rows declare rids 1/2, so the
    // stamp keeps them (no reanchor, nothing is force-retired).
    const pinned = stampEgressRids(mockStore, sid, resent, undefined);
    assert.deepEqual(pinned.map((m) => m.ledgerSeq), [1, 2], "no reanchor: the rid-declared resend keeps the existing rids");
    // WITH reanchor (the create round): a create's conversation is FRESH — the
    // serve path has not stamped it, so it carries NO rid tags. The record's
    // diff force-retires the prev rows (reanchor && no declared rid) and mints
    // FRESH rids — the stamp MUST carry the fresh ones, or the response cites
    // retired rows and every echo the client sends back anchors on a rid the
    // ledger no longer serves (the F2 break: a client append then faults
    // envelope_reanchor and the session is spent).
    const resentFresh = [M("u1", "q"), M("a1", "a", "assistant")] as unknown as StampMsgs;
    const retired = stampEgressRids(mockStore, sid, resentFresh, undefined, { reanchor: true });
    assert.deepEqual(retired.map((m) => m.ledgerSeq), [3, 4], "reanchor: the stamp mints the fresh rids the record will use");
});

test("#9013 ingressEgressRows: the fork case binds by rid ALONE on the stamp leg — a reminted id never mints a phantom number (the two legs agree)", () => {
    const st = openStore();
    const sid = "s-ingress-fork-9013";
    // The ledger holds a row at rid 5 under the host's element id.
    const view: EgressViewRow[] = [
        { msgid: EGRESS_SYSTEM_MSGID, tokens: 1, type: "system", bytes: "sys", rid: 0, direction: "req" },
        { msgid: "host-x", tokens: 3, type: "text", bytes: JSON.stringify({ id: "host-x", role: "user", contentType: "text", text: "hello" }), rid: 5, direction: "req", opSeq: 2 },
    ];
    const mockStore = { egressStateView: () => view, egressStateMaxRid: () => 5 } as unknown as Parameters<typeof stampEgressRids>[0];
    type StampMsgs = Parameters<typeof stampEgressRids>[2];
    // The fork re-sends the SAME row (same rid tag 5) under a fresh element id.
    // The record leg (upsertEgressRows) binds it by rid; the stamp leg MUST
    // agree. Before #9013 the msgid-agreement guard here diverged from the
    // record leg and minted a phantom ledgerSeq the ledger never claimed — the
    // kernel prompt then cited a number the ledger did not serve.
    const reminted = [M("child-x", TAG(5) + "hello")] as unknown as StampMsgs;
    const stamped = stampEgressRids(mockStore, sid, reminted, undefined);
    assert.equal(stamped[0]!.ledgerSeq, 5, "the reminted row binds the EXISTING rid 5 — no phantom number");
});

test("#9029 ingressEgressRows: a corrupt (unreadable) view fails closed — the stamp leg propagates the fault instead of passing un-stamped rows to the kernel", () => {
    // A view that cannot be read (state corruption — e.g. a pos jump, which
    // egressStateView rejects with EgressStateCorruptError). The per-row rid
    // pass is the AUTHORITATIVE numbering leg and has no id-path fallback on
    // the egress plane: returning the input untouched would hand the kernel
    // rows carrying NO ledgerSeq, which the kernel ref allocator then faults on
    // with a misleading "missing ledgerSeq" error (#9029) — or, before that
    // fix, silently minted its own numbers (the flow/kernel divergence this
    // retires). Fail closed: the corruption surfaces HERE, at the leg that read
    // the view, not downstream as a phantom-numbering fault. (The compress
    // face no longer reads the view at all — since #9052 it bakes the row's
    // STRUCTURED rid at source (stampFlowNumbers), so there is nothing here
    // to fail open.)
    const corruptView = () => {
        throw new EgressStateCorruptError("s-9029-failclosed", "pos jump 7 != 3");
    };
    const mockStore = { egressStateView: corruptView, egressStateMaxRid: () => 0 } as unknown as Parameters<typeof stampEgressRids>[0];
    type StampMsgs = Parameters<typeof stampEgressRids>[2];
    const msgs = [M("u1", "q")] as unknown as StampMsgs;
    assert.throws(
        () => stampEgressRids(mockStore, "s-9029-failclosed", msgs, undefined),
        /egress-state corrupt/,
        "a corrupt view fails closed at the stamp leg — the fault propagates instead of un-stamped rows reaching the kernel",
    );
});

test("#9052 stampFlowNumbers: the compress face bakes the row's STRUCTURED rid — no store, no view, no table, no id parsing; h_ and host rows are numbered exactly like every other row", () => {
    // #9052 retired the msgid-keyed table AND the id-parse attempt that first
    // replaced it: the rid is a STRUCTURED field on the flow row (row.rid),
    // baked onto the core as ledgerSeq. The rid never comes from parsing an id
    // string, so an h_ or host id row is numbered exactly as precisely as an
    // r<rid> row — the record leg numbers EVERY row (#8908) and the number
    // travels WITH the row. The fail-open vs fail-closed asymmetry with the
    // authoritative rid leg (ingressEgressRows) is gone with the view read:
    // there is no view here to fail on. (replaces the #9030 fail-open pin)
    type Rebuilt = Parameters<typeof stampFlowNumbers>[0];
    const rebuilt = [
        M("r1", "q"),
        M("h_0000000000000003", "a legacy content hash"),
        M("u3", "a legacy host id"),
        M("acp_summary_b7", "the carrier", "assistant"),
    ] as unknown as Rebuilt;
    const rows: EgressViewRow[] = [
        { msgid: "", rid: 1, tokens: 1, type: "text", bytes: "", direction: "req" },
        { msgid: "", rid: 2, tokens: 1, type: "text", bytes: "", direction: "req" },
        { msgid: "u3", rid: 3, tokens: 1, type: "text", bytes: "", direction: "req" },
        { msgid: "", rid: 4, tokens: 1, type: "acp_summary", bytes: "", direction: "req" },
    ];
    // #9514 review-B Finding 1: the carrier's ref is issued against its
    // msgid handle at record time — byRaw holds the handle, so the stamp
    // keeps it. The host row (u3) has no handle → re-keys like any other.
    const byRaw = { acp_summary_b7: "m00004" };
    const out = stampFlowNumbers(rebuilt, rows, byRaw, new Set<string>());
    assert.equal(out[0]!.ledgerSeq, 1, "the r1 row bakes structured rid 1");
    assert.equal(out[1]!.ledgerSeq, 2, "an h_ id row bakes its row's structured rid 2 — never parsed, never degraded");
    assert.equal(out[2]!.ledgerSeq, 3, "a host id row bakes its row's structured rid 3");
    assert.equal(out[2]!.id, "r3", "an unkeyed host id row re-keys to r<rid> — byRaw holds no handle for it (#9514 review-B Finding 1)");
    assert.equal(out[1]!.id, "r2", "a non-carrier row re-keys to its kernel-space id r<rid>");
    assert.equal(out[3]!.id, "acp_summary_b7", "the carrier keeps its kernel identity — its byRaw key is the msgid handle, not r<rid> (#9514)");
    assert.equal(out[3]!.ledgerSeq, 4, "the carrier still carries its booked rid — it never re-enters fresh and drifts (#9004/#9010)");
    // the reference contract: a row with no usable rid passes its element
    // through untouched, and a no-op run returns the SAME array reference.
    const noRidRows: EgressViewRow[] = [{ msgid: "", tokens: 1, type: "text", bytes: "", direction: "req" }];
    const noRidMsgs = [M("r9", "x")] as unknown as Rebuilt;
    const passthrough = stampFlowNumbers(noRidMsgs, noRidRows, {}, new Set<string>());
    assert.equal(passthrough[0], noRidMsgs[0], "a row with no usable rid passes its element through untouched");
    assert.equal(stampFlowNumbers(out, rows, byRaw, new Set<string>()), out, "a no-op re-bake returns the same array reference");
});

test("#9514 reviews B-1/A-F7: stampFlowNumbers keeps live AND tombstoned kernel identities; genuinely-unkeyed rows re-key to r<rid>", () => {
    type Rebuilt = Parameters<typeof stampFlowNumbers>[0];
    const rebuilt = [
        M("host-abc", "a host-pinned row"),
        M("acp_summary_b7", "the carrier"),
        M("ghost-handle", "a compaction-tombstoned handle"),
        M("stray-id", "a shape the kernel never keyed"),
    ] as unknown as Rebuilt;
    const rows: EgressViewRow[] = [
        { msgid: "host-abc", rid: 3, tokens: 1, type: "text", bytes: "", direction: "req" },
        { msgid: "", rid: 4, tokens: 1, type: "acp_summary", bytes: "", direction: "req" },
        { msgid: "ghost-handle", rid: 5, tokens: 1, type: "text", bytes: "", direction: "req" },
        { msgid: "stray-id", rid: 6, tokens: 1, type: "text", bytes: "", direction: "req" },
    ];
    // live: byRaw holds the host handle and the carrier handle. Tombstoned:
    // compaction pruned the ghost's byRaw entry and its ref went to deadRefs
    // (#9355 B1 — isCitedRow's deadRef arm still cites it, so the stamp must
    // keep the handle: the child replays the bytes id). Stray: never keyed.
    const byRaw = { "host-abc": "m00003", acp_summary_b7: "m00004" };
    const deadRefs = new Set(["m00005"]);
    const out = stampFlowNumbers(rebuilt, rows, byRaw, deadRefs);
    assert.equal(out[0]!.id, "host-abc", "a byRaw-keyed host row keeps its identity — re-keying would split one row three ways and #9029 the forked child");
    assert.equal(out[0]!.ledgerSeq, 3, "the kept host row still bakes its structured rid");
    assert.equal(out[1]!.id, "acp_summary_b7", "the carrier keeps its handle identity (#9514)");
    assert.equal(out[1]!.ledgerSeq, 4);
    assert.equal(out[2]!.id, "ghost-handle", "a TOMBSTONED handle keeps its identity — the kernel keyed it once (the deadRef arm cites it); re-keying splits the seed from the bytes and hard-throws the child (#9514 review-A F7)");
    assert.equal(out[2]!.ledgerSeq, 5);
    assert.equal(out[3]!.id, "r6", "a genuinely-unkeyed shape re-keys like any other row");
    assert.equal(out[3]!.ledgerSeq, 6);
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
    const view = recordEgressTurn(planEgressTurn({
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
    }));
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

test("chain guard still fires on a CLIENT-driven chain turn: an append declaring previous_response_id whose record would rewrite a ledger row faults chain_anchor_unresolved and records nothing (the 2026-12-10 ruling stands; #8908: the live trigger is the content-rewrite U — the retire-D trigger is retired with the normal-path D)", () => {
    const st = openStore();
    const sid = "s-chain-append";
    // rid-tag both rows so they bind across turns by rid (the #8908 identity).
    turn(st, sid, [M("u1", TAG(1) + "q"), M("a1", TAG(2) + "a", "assistant")]);
    const before = flowRows(st, sid).length;
    // A content-rewrite resend (u1's bytes drift q→q2) WITH a chain declaration
    // and NO reanchor: recording this turn would REWRITE an existing ledger row
    // (a non-system U) → the guard must fault BEFORE any write (recovery: resend
    // the full input without previous_response_id). #8908 retired the normal-path
    // D, so the old "diff retires a row" trigger is gone; the rewrite (U) trigger
    // is the live one and the 2026-12-10 ruling still stands for it.
    assert.throws(
        () =>
            recordEgressTurn(planEgressTurn({
                store: st,
                sessionId: sid,
                prev: st.egressStateView(sid),
                baseSeq: st.egressStateMaxSeq(sid),
                conversation: [M("u1", TAG(1) + "q2"), M("a1", TAG(2) + "a", "assistant")],
                systemText: "SYS",
                nowMs: (now += 1_000),
                armed: false,
                reanchor: false,
                chainDeclared: true,
            })),
        EgressChainAnchorError,
        "the chain declaration is unverifiable and the record would rewrite a ledger row",
    );
    assert.equal(flowRows(st, sid).length, before, "nothing was recorded — the fault precedes any write");
});
