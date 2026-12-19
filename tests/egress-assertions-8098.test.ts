/**
 * #8098: the egress hard assertions (owner rulings 2026-12-01/02) —
 *
 *  1. the ledger FREEZE (owner: "服务端是增量处理消息的 理论上服务端接受了后
 *     就固定式 客户端怎么变都不影响 只有客户端主动发update才是U"): a row the
 *     server accepted is FROZEN. A client resend that keeps the wire id but
 *     drifts the bytes (same role/type) is DROPPED — the ledger bytes win,
 *     NO U op is emitted, and the drifted bytes can never reach the model.
 *     A wire id REUSED for a different message (the field incident: a tool
 *     result's id re-minted onto a new assistant message, session
 *     01a23204, op_seq 116) is a 400-class identity fault.
 *  2. h_ content-hash ids (the disconnect remint: upstream cut → the client
 *     loses its msgids → the kernel content-hashes every message → the diff
 *     retires ALL host-id rows and re-bases the session under hash ids =
 *     permanent, unrecoverable identity loss). Since the 2026-12-09 owner
 *     ruling the gate is UNIVERSAL: ANY h_ msgid reaching an egress_flow
 *     write is a 400-class fault and the WHOLE request fails. AMENDED
 *     2026-12-10 (owner task — server-issued identity): the record path no
 *     longer MINTS h_ ops at all — buildEgressViewRows maps kernel
 *     content-hash ids to the server-issued "" identity (the rid IS the
 *     message number), so idless clients (pure proxy / MCP / no-envelope
 *     lanes) record instead of 400-ing. A host-id ledger still refuses h_
 *     turns (the recordEgressTurn pre-check, not armed-gated — a degraded
 *     request must never re-base it), and the writeFlowOps gate stays as
 *     the defense layer for any future writer. (The old #8098 shape only
 *     refused h_ ids that re-minted an existing row; the twin-less fold
 *     shape and the non-armed sessions are closed.)
 *  3. a ledger row may VANISH from the view only under a fold (its wire id
 *     is covered by the in-memory block set) or a reanchor (create). Any
 *     other disappearance = a client deleting history → 500-class
 *     invariant fault.
 *  4. a non-system U op is impossible by construction (the freeze drops
 *     every non-system drift before the diff; envelope v1 has no update
 *     command) — a firing invariant fault means the record path itself
 *     regressed.
 *  5. the system row is the ONE designed exception: a system-text change
 *     records as a +U (the cache-anchor refresh — owner-confirmed).
 *  6. buildEgressBlockSnapshots resolves #pN part ids by INT part number
 *     (owner: "partid 改成 int 而不是字符串"): a part-level wire id
 *     resolves exactly, a bare element id covers the element's rid range —
 *     before this fix every block's startSeq/endSeq stayed 0/0 and the
 *     block plane had no join to the flow clock.
 *
 * Faults are atomic: they throw BEFORE egressAppendTurn, so a refused turn
 * records NOTHING (the flow never advances past a fault).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, EgressInvariantFaultError, EGRESS_SYSTEM_MSGID, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { buildEgressBlockSnapshots, type EgressBlockLedgerInput } from "../src/storage/egress-block.ts";
import type { EgressViewRow } from "../src/storage/egress-state.ts";
import { repairResponsesAssistantOrdering } from "../src/server/responses-ordering.ts";
import { rebuildAppendPrefix } from "../src/server/envelope.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-8098-"));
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
/** rid-only ruling (2026-12-18): a recorded row carries its rid as a leading acp
 *  tag, exactly as the production stampEgressCitations does for every non-idless
 *  ledgerSeq>=1 row. Untagged rows have no rid identity and churn (D+I) under the
 *  rid-only diff — the accepted proxy/idless-lane behavior. These tests model the
 *  tagged host-ledger lanes, where the deletion invariants must hold. */
const TAG = (rid: number, tokens = 177) =>
    `\x3cacp tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;
let now = 1_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean; reanchor?: boolean; blockLedger?: EgressBlockLedgerInput } = {},
): EgressViewRow[] {
    return recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        blockLedger: opts.blockLedger,
        armed: opts.armed ?? true,
        reanchor: opts.reanchor ?? false,
    });
}
const flowCount = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(sid) as { n: number }).n);
const uRows = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT rid, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number; msgid: string }>);
/** The kernel h_ shape (deriveMessageId): "h_" + 16 hex. */
const H = (n: number) => `h_${n.toString(16).padStart(16, "0")}`;
/** A kernel block set (in-memory CompressionState shape) covering the given
 *  wire ids — what a fold hands the recorder. */
const fold = (blockId: string, ids: string[]): EgressBlockLedgerInput =>
    ({
        state: {
            blocks: [{ blockId, tier: 1, active: true, summary: `summary of ${ids.join(", ")}`, effectiveMessageIds: ids }],
        },
        blockContents: new Map(),
    }) as unknown as EgressBlockLedgerInput;

test("#8098-1: drift on a recorded row produces a U — the no-U freeze is retired (ruling 2026-12-18 ①)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-freeze";
    turn(st, sid, [M("a1", TAG(1) + "alpha"), M("b1", TAG(2) + "bravo")], { armed: false });
    turn(st, sid, [M("a1", TAG(1) + "ALPHA rewritten by the client"), M("b1", TAG(2) + "bravo"), M("c1", TAG(3) + "charlie")], { systemText: "SYS", armed: false });
    const db = dbOf(st);
    // a U op exists: the drift is recorded as an update (the old freeze dropped it)
    const u = uRows(db, sid);
    assert.equal(u.length, 1, `exactly one U op for the drifted row (got ${u.length})`);
    // the ledger now carries the client's bytes (U written directly — ruling ①)
    const a = st.egressStateView(sid).find((r) => r.msgid === "a1")!;
    assert.ok(a.bytes.includes("ALPHA rewritten"), `the U updated the row to the client's bytes (got: ${a.bytes.slice(0, 120)})`);
    // the rest of the turn recorded normally
    assert.ok(st.egressStateView(sid).some((r) => r.msgid === "c1"), "the fresh message still recorded");
});

// #8098-2 (wire id reused for a different message → 400) REMOVED (owner
// ruling 2026-12-17, freeze retirement): the 400 was the freeze's identity
// tripwire (egress-record.ts, retired with applyEgressFreeze). Row identity
// is the rid now — a re-minted client id is not a fault surface.

test("#8098-5: a ledger row vanishing without a fold or reanchor → 500-class invariant fault", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-drop";
    turn(st, sid, [M("a1", TAG(1) + "alpha"), M("b1", TAG(2) + "bravo"), M("c1", TAG(3) + "charlie")]);
    const before = flowCount(dbOf(st), sid);
    // the client dropped b1 from the view (history it was told to keep)
    assert.throws(
        () => turn(st, sid, [M("a1", TAG(1) + "alpha"), M("c1", TAG(3) + "charlie")]),
        (err: unknown) => err instanceof EgressInvariantFaultError && /disappeared from the view/.test(err.message),
    );
    assert.equal(flowCount(dbOf(st), sid), before, "nothing recorded — the flow refuses to advance past a deletion");
});

test("#8098-6: reanchor (create) — the client's fresh truth retires old rows by diff (no invariant fault)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-reanchor";
    turn(st, sid, [M("a1", "alpha"), M("b1", "bravo")]);
    const view = turn(st, sid, [M("z1", "zeta")], { reanchor: true });
    assert.ok(view.some((r) => r.msgid === "z1"), "the fresh truth recorded");
    assert.ok(!view.some((r) => r.msgid === "a1" || r.msgid === "b1"), "the retired rows are gone (create = reanchor, the D gate is exempt)");
});

test("#8098-6b: fork/branch shape — the client re-points at a branch point: the tail retires as a suffix D-run (legitimate, #7658 T2/T8)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-fork";
    turn(st, sid, [M("a1", "alpha"), M("b1", "bravo"), M("c1", "charlie"), M("d1", "delta")]);
    // the forked child's first turn: the inherited prefix plus a fresh cell —
    // everything after the branch point retires
    const view = turn(st, sid, [M("a1", "alpha"), M("b1", "bravo"), M("n1", "niner")]);
    assert.ok(view.some((r) => r.msgid === "n1"), "the fresh cell recorded");
    assert.ok(!view.some((r) => r.msgid === "c1" || r.msgid === "d1"), "the tail retired (suffix D-run — a fork, not a deletion)");
});

test("#8098-6c: client-side fold shape — the host folded its own state: a middle D-run flanked by the summary carrier (legitimate, #7658 T5)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-cfold";
    turn(st, sid, [M("a1", TAG(1) + "alpha"), M("b1", TAG(2) + "bravo"), M("c1", TAG(3) + "charlie"), M("d1", TAG(4) + "delta"), M("e1", TAG(5) + "echo")]);
    // pi's own compaction: the middle is replaced by the summary carrier,
    // the tail survives — the carrier is inserted EXACTLY where the run retired
    const view = turn(st, sid, [M("a1", TAG(1) + "alpha"), M("s1", "fold summary of b1 c1"), M("d1", TAG(4) + "delta"), M("e1", TAG(5) + "echo")]);
    assert.ok(view.some((r) => r.msgid === "s1"), "the carrier recorded");
    assert.ok(!view.some((r) => r.msgid === "b1" || r.msgid === "c1"), "the folded middle retired");
    assert.ok(view.some((r) => r.msgid === "d1") && view.some((r) => r.msgid === "e1"), "the uncovered tail survived");
    // the contrast: the SAME middle drop with NO flanking carrier (the client
    // silently deleted history and appended at the tail) is still a 500 fault
    const st2 = openStore();
    const sid2 = "s-cfold-bad";
    turn(st2, sid2, [M("a1", TAG(1) + "alpha"), M("b1", TAG(2) + "bravo"), M("c1", TAG(3) + "charlie"), M("d1", TAG(4) + "delta"), M("e1", TAG(5) + "echo")]);
    assert.throws(
        () => turn(st2, sid2, [M("a1", TAG(1) + "alpha"), M("d1", TAG(4) + "delta"), M("e1", TAG(5) + "echo"), M("n1", "niner")]),
        (err: unknown) => err instanceof EgressInvariantFaultError && /disappeared from the view/.test(err.message),
    );
});

test("#8098-6d: part-trim — a volatile PART of a message drops while the element's siblings survive (legitimate: pi omits historical reasoning_content on re-send; #8098 T1b 500)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-parttrim";
    // a multi-part assistant element: the reasoning head (msgid c1, no partId)
    // plus two parts that share the element msgid (partNum 1/2 — wire ids c1#p1 / c1#p2)
    turn(st, sid, [
        M("c1", TAG(1) + "head reasoning", "assistant", "reasoning"),
        M("c1#p1", TAG(2) + "text", "assistant", "text"),
        M("c1#p2", TAG(3) + "tool-call", "assistant", "tool-call"),
        M("t1", TAG(4) + "tool result", "tool", "tool-result"),
    ]);
    // pi's openai-completions converter sends reasoning_content only for the
    // LATEST turn — the NEXT request's view lacks the head row but keeps the
    // element's parts → the head D's, its element msgid still has live siblings
    const before = flowCount(dbOf(st), sid);
    const view = turn(st, sid, [
        M("c1#p1", TAG(2) + "text", "assistant", "text"),
        M("c1#p2", TAG(3) + "tool-call", "assistant", "tool-call"),
        M("t1", TAG(4) + "tool result", "tool", "tool-result"),
    ]);
    assert.ok(view.some((r) => r.msgid === "c1" && r.partNum === 1), "the element's surviving part stayed live");
    assert.ok(!view.some((r) => r.msgid === "c1" && r.partNum === undefined), "the volatile head row retired from the LIVE view");
    // no fault fired: the D gate saw siblings under the same element msgid →
    // a part-trim, not a deletion. (The head row's bytes remain in the
    // append-only flow — D only removes it from the live state.)
    assert.ok(flowCount(dbOf(st), sid) >= before, "the turn recorded (no invariant fault on a part-trim)");
    // the CONTRAST: dropping the WHOLE element (every row of the msgid) has no
    // surviving sibling → still a 500-class invariant fault
    const st2 = openStore();
    const sid2 = "s-parttrim-bad";
    turn(st2, sid2, [M("c1", TAG(1) + "head", "assistant", "reasoning"), M("c1#p1", TAG(2) + "text", "assistant", "text"), M("y1", TAG(3) + "tail")]);
    assert.throws(
        () => turn(st2, sid2, [M("y1", TAG(3) + "tail")]),
        (err: unknown) => err instanceof EgressInvariantFaultError && /disappeared from the view/.test(err.message),
    );
});

test("#8098-7 (2026-12-10 amendment — server-issued identity): an IDLESS ledger takes h_ sources as server-issued rows — recorded under msgid \"\", the rid IS the identity", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-degrade";
    // the 2026-12-09 ruling refused every h_ at the flow write. The
    // 2026-12-10 owner task supersedes it for the case the plane exists
    // for: a client WITHOUT stable ids (pure proxy / MCP / idless lanes).
    // An EMPTY ledger has no host ids to protect — the kernel's content-hash
    // id is a fingerprint, buildEgressViewRows maps it to the server-issued
    // "" identity, and the rid diffEgressView allocates is the message's
    // number (the ACP tag). The turn records; nothing is lost on restart.
    const view = turn(st, sid, [M(H(7), "idless first row")], { armed: false });
    assert.ok(flowCount(dbOf(st), sid) > 0, "the idless turn recorded");
    const row = view.find((r) => r.msgid !== EGRESS_SYSTEM_MSGID);
    assert.ok(row, "the row is in the view");
    assert.equal(row!.msgid, "", "the msgid column carries the server-issued \"\" identity");
    assert.equal(row!.rid, 1, "the rid (message number) is the server-issued identity");
    assert.ok(!view.some((r) => r.msgid.startsWith("h_")), "no content-hash id ever entered the ledger");
});

test("#8098-amendment (server-issued identity): distinct \"\" tool results must NOT trip the collision gate — \"\" is the server placeholder, the dispatched rid is the identity", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-tool-reuse";
    const tool = (n: number, callId: string, text: string) =>
        ({ id: H(n), role: "tool", contentType: "tool-result", text, toolCallId: callId }) as unknown as EgressSourceMsg;
    // Turn 1: the first tool result records under the server-issued "" identity
    // (an idless ledger takes h_ sources as server-issued rows — #8098-7).
    turn(st, sid, [tool(1, "callA", "result A")], { armed: true });
    // Turn 2: a SECOND tool result (fresh toolCallId) joins. Its structural key
    // (tc:callB) differs from the ledger's (tc:callA), but BOTH carry the
    // server-issued "" wire id at the same position. Pre-fix the #8098
    // collision gate read the shared "" as "a wire id reused for a different
    // message" → 400 on the session's second tool result. But "" is not a
    // client-supplied identity — the dispatched rid + structural key is — so
    // distinct tool results must record, not fault.
    const view = turn(st, sid, [tool(1, "callA", "result A"), tool(2, "callB", "result B")], { armed: true });
    const toolRows = view.filter((r) => r.role === "tool");
    assert.equal(toolRows.length, 2, `both tool results recorded (got ${toolRows.length})`);
    assert.ok(toolRows.some((r) => r.bytes.includes("callA")), "tool A is in the ledger");
    assert.ok(toolRows.some((r) => r.bytes.includes("callB")), "tool B is in the ledger");
});

test("#8098-9: the system row is the one designed U (cache-anchor refresh — owner-confirmed)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-system";
    turn(st, sid, [M("a1", "alpha")], { systemText: "SYS v1" });
    turn(st, sid, [M("a1", "alpha")], { systemText: "SYS v2" });
    const db = dbOf(st);
    const u = uRows(db, sid);
    assert.equal(u.length, 1, "exactly ONE U — the system row");
    assert.equal(u[0]!.msgid, EGRESS_SYSTEM_MSGID, "the U is on the system row (rid 0)");
    assert.equal(u[0]!.rid, 0, "system row sentinel rid 0");
    const sys = st.egressStateView(sid).find((r) => r.msgid === EGRESS_SYSTEM_MSGID)!;
    assert.equal(sys.bytes, "SYS v2", "the system row carries the new bytes (the freeze exempts it)");
});

test("#8098-10: buildEgressBlockSnapshots — #pN part ids resolve by int part number (startSeq/endSeq are real rids, not 0/0)", { timeout: 60_000 }, () => {
    const row = (rid: number, msgid: string, partNum: number | undefined, bytes = "x"): EgressViewRow =>
        ({ rid, msgid, ...(partNum !== undefined ? { partNum } : {}), tokens: 1, type: "text", bytes });
    // sys(0) + u1(1) + the assistant element a1: head(2) + two parts(3,4)
    const view = [row(0, EGRESS_SYSTEM_MSGID, undefined, "SYS"), row(1, "u1", undefined), row(2, "a1", undefined), row(3, "a1", 1), row(4, "a1", 2)];
    const snap = (blockId: string, ids: string[], retired?: EgressViewRow[]) =>
        buildEgressBlockSnapshots(fold(blockId, ids), view, retired).get(blockId)!;
    // part-level ids: exact resolution
    const p = snap("b-parts", ["a1#p1", "a1#p2"]);
    assert.equal(p.startSeq, 3, "first #p1 rid resolved (was 0 before the fix — the block plane lost its join to the flow clock)");
    assert.equal(p.endSeq, 4, "last #p2 rid resolved");
    assert.equal(p.startMsgid, "a1#p1");
    assert.equal(p.endMsgid, "a1#p2");
    // a bare element id covers the element's whole rid range (head part included)
    const e = snap("b-element", ["a1"]);
    assert.equal(e.startSeq, 2, "bare element id → the head part's rid");
    assert.equal(e.endSeq, 4, "…through the last part's rid");
    // mixed: part id + bare element id of the same element — min/max over the union
    const m = snap("b-mixed", ["a1#p1", "a1"]);
    assert.equal(m.startSeq, 2);
    assert.equal(m.endSeq, 4);
    // a covered id already retired from the LIVE view by this turn's D ops
    // (the fold shape): the pre-turn view (the `retired` argument) still
    // carries the part rows' one-shot rids
    const f = snap("b-folded", ["a1", "a1#p1", "a1#p2"], view);
    assert.equal(f.startSeq, 2, "a retired part id still resolves against the pre-turn view");
    assert.equal(f.endSeq, 4);
    // an id with no row at all keeps the unknown-bounds shape (the ingest
    // contract — 0/0, never a guess)
    const none = snap("b-none", ["zz1"]);
    assert.equal(none.startSeq, 0);
    assert.equal(none.endSeq, 0);
});

test("#8098-11: end-to-end fold through the DB — the block plane rows carry real seq bounds (the two tables join)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-e2e-fold";
    turn(st, sid, [M("u1", "hello"), M("a1", "reasoning…", "assistant"), M("a1#p1", "the answer", "assistant"), M("b1", "bye")]);
    turn(st, sid, [M("acp_summary_y2", "fold summary"), M("b1", "bye")], { blockLedger: fold("blk1", ["u1", "a1", "a1#p1"]) });
    const db = dbOf(st);
    const stateRow = db.prepare("SELECT payload, flow_op_seq FROM egress_block_state WHERE session_id = ? AND block_id = ?").get(sid, "blk1") as { payload: string; flow_op_seq: number };
    const p = JSON.parse(stateRow.payload) as Record<string, unknown>;
    assert.equal(p["startSeq"], 1, "startSeq = the first covered rid (u1) — non-zero, joins to egress_state.rid (was 0 before the fix)");
    assert.equal(p["endSeq"], 3, "endSeq = the last covered rid (a1#p1) — the #pN fix resolves part rows");
    assert.equal(p["startMsgid"], "u1");
    assert.equal(p["endMsgid"], "a1#p1");
    // the JOIN: every covered rid exists in the flow (append-only — the D
    // rows never remove the I rows, so the retired ids still join back)
    const joined = db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ? AND rid BETWEEN ? AND ?").get(sid, 1, 3) as { n: number };
    assert.equal(joined.n, 3, `the covered rids join back to the flow (${joined.n} rows)`);
    // dual clocks: the block row's flow watermark points at the flow's
    // current high water at write time (op_seq is dense from 1)
    const flowTotal = flowCount(db, sid);
    assert.equal(stateRow.flow_op_seq, flowTotal, "flow_op_seq = the flow's MAX(op_seq) at the block write");
});

// --- T1 review findings (regression) -------------------------------------

test("#8098-12: sidecar-only drift (wireIndex restamped, content identical) — frozen silently, no U op, no fault (T1 review finding 3 + the U-gate interplay)", { timeout: 60_000 }, () => {
    const MS = (id: string, text: string, role: "user" | "assistant" | "tool", wireIndex: number) =>
        ({ id, role, text, wireIndex }) as EgressSourceMsg;
    const st = openStore();
    const sid = "s-sidecar";
    turn(st, sid, [MS("a1", TAG(1) + "alpha", "user", 0), MS("b1", TAG(2) + "bravo", "assistant", 1)], { armed: false });
    // The kernel re-stamps wireIndex on every request (wirePinGroups). The old
    // freeze model normalized the volatile sidecar away (ledger bytes won, no U).
    // With the freeze retired (ruling 2026-12-18 ①) the diff compares raw bytes,
    // so a re-stamped sidecar now surfaces as a U — recorded directly in the
    // record-only lane. (armed lanes would 500 on the non-system U.)
    const before = flowCount(dbOf(st), sid);
    const view = turn(st, sid, [MS("a1", TAG(1) + "alpha", "user", 9), MS("b1", TAG(2) + "bravo", "assistant", 10), M("c1", TAG(3) + "charlie")], { armed: false });
    assert.ok(view.length > 0, "the turn recorded (no invariant fault on a sidecar drift)");
    const db = dbOf(st);
    assert.equal(uRows(db, sid).length, 2, "sidecar drift on both rows surfaces as two U ops (the freeze that normalized them is retired)");
    const a = st.egressStateView(sid).find((r) => r.msgid === "a1")!;
    assert.ok(a.bytes.includes('"wireIndex":9'), `the U adopted the re-stamped sidecar (got: ${a.bytes.slice(0, 120)})`);
    assert.ok(flowCount(db, sid) > before, "the turn's fresh rows recorded normally");
});

test("#8098-13: part-structure change (1 row → 2 parts, drifted bytes) — D+I, not a U-500 (T1 review finding 4: the diff spine must key by (msgid, partNum), not msgid alone)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-partsplit";
    turn(st, sid, [M("a1", "alpha"), M("y1", "tail")]);
    // the element a1 now arrives as two parts whose bytes differ from the
    // old single row: the old (msgid-only) spine would have matched a1 →
    // byte drift → U op → the U-gate 500. The (msgid, partNum) spine sees a
    // retirement (D) + two insertions (I) instead; the D gate exempts it
    // (the element's siblings survive).
    const before = flowCount(dbOf(st), sid);
    const view = turn(st, sid, [M("a1#p1", "ALPHA part 1"), M("a1#p2", "ALPHA part 2"), M("y1", "tail")]);
    assert.ok(view.some((r) => r.partNum === 1) && view.some((r) => r.partNum === 2), "both parts recorded");
    assert.equal(uRows(dbOf(st), sid).length, 0, "no U op for a part-structure change (D+I instead)");
    assert.ok(flowCount(dbOf(st), sid) > before, "the turn recorded (no invariant fault)");
});

test("#8098-6f: the compress exchange the kernel hid is a designed D, not a fault (T3/T5 incidents; hideConsumedCompressCalls #3769)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-compress-exchange";
    // The kernel's compress tool turn, exactly as recorded in T3 (f44e5249):
    // the call message = reasoning head + text part + tool-call part, then
    // the receipt tool result. The fold materializes on the NEXT request and
    // the kernel strips call + receipt from the model view — their ledger
    // rows D out UNCOVERED (the fold covered only the older rows).
    const callCore = (id: string, contentType: string | undefined, text: string, extra: object = {}) =>
        ({ id, role: "assistant", contentType, text, ...extra }) as EgressSourceMsg;
    turn(st, sid, [
        M("u1", "u"),
        callCore("f44e5249", undefined, "thinking…"),
        callCore("f44e5249#p1", undefined, "nudge body"),
        callCore("f44e5249#p2", "tool-call", "compress the log", { toolCallId: "call_17cc736f8", toolName: "compress" }),
        { id: "a3ec239a", role: "tool", contentType: "tool-result", toolCallId: "call_17cc736f8", text: "[Compressed m00001–m00010 → 1 block(s), ~100 tokens saved. Skipped range: m00011–m00012 were protected (recent)." } as never,
    ]);
    assert.equal(st.egressStateView(sid).length, 6, "system + u1 + 3 call rows + receipt recorded");

    // Fold materializes: the client re-sends with a summary carrier and the
    // whole compress exchange GONE (the kernel hid it). Call element's 3
    // rows + the receipt all D — none covered by the fold (u1 only) → the
    // compress-exchange exemption must keep this from 500-ing.
    const view = turn(st, sid, [M("u1", "u"), M("acp_summary_b1", "summary text")], {
        blockLedger: fold("blk1", ["u1"]),
    });
    const rows = st.egressStateView(sid);
    assert.ok(rows.some((r) => r.msgid === "acp_summary_b1"), "summary carrier live");
    assert.ok(!rows.some((r) => r.msgid === "f44e5249") && !rows.some((r) => r.msgid === "a3ec239a"), "exchange retired");
});

test("#8098-6f-contrast: a PLAIN tool call+result disappearing from the MIDDLE (no fold) is still a hard 500", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-plain-tool-gone";
    turn(st, sid, [
        M("u1", TAG(1) + "u"),
        { id: "c1", role: "assistant", contentType: "tool-call", text: TAG(2) + "run it", toolCallId: "call_99", toolName: "bash" } as never,
        { id: "t1", role: "tool", contentType: "tool-result", toolCallId: "call_99", text: TAG(3) + "ok done" } as never,
        M("y1", TAG(4) + "tail"),
    ]);
    // The client drops a plain bash call + result from the MIDDLE of the
    // history (a suffix run would be a legitimate fork/branch/truncate): no
    // fold covers them, no reanchor, not a suffix, no flank, no compress
    // exchange → loud 500.
    assert.throws(
        () => turn(st, sid, [M("u1", TAG(1) + "u"), M("y1", TAG(4) + "tail")]),
        /disappeared from the view with its whole element/,
    );
});

test("#8098-6h: a kernel summary carrier re-rendered away is a designed D, not a fault (T3/T5 resume incidents; reserved prefix)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-carrier-rerender";
    // The kernel renders block summaries as rows under its RESERVED msgid
    // prefix (validateMsgIds rejects it — clients cannot mint these). After
    // the first fold the session carries b1's carrier row.
    turn(st, sid, [M("u1", "u"), M("acp_summary_b1", "summary text"), M("m2", "m")]);
    assert.equal(st.egressStateView(sid).length, 4, "system + 3 rows recorded");
    // Fold reconciliation re-derives the carrier set: b1's carrier row
    // retires from the model view and the NEW carrier b2 is appended at the
    // TAIL (deliberately NOT at b1's position, so the flank exemption cannot
    // fire). b1's D run: middle (not suffix), not covered, not flanked, not
    // a compress exchange → only the carrier exemption keeps this alive.
    const view = turn(st, sid, [M("u1", "u"), M("m2", "m"), M("acp_summary_b2", "summary text v2")]);
    const rows = st.egressStateView(sid);
    assert.ok(!rows.some((r) => r.msgid === "acp_summary_b1"), "old carrier retired");
    assert.ok(rows.some((r) => r.msgid === "acp_summary_b2"), "new carrier live");
});

test("#8098-6h-contrast: the carrier exemption is prefix-specific — a client-minted lookalike id vanishing from the middle is still a hard 500", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-carrier-lookalike";
    turn(st, sid, [M("u1", TAG(1) + "u"), M("acpsummary_b1", TAG(2) + "not a carrier (no reserved prefix)"), M("m2", TAG(3) + "m")]);
    // Same shape as 6h but the id misses the reserved prefix by one
    // underscore → it is client-minted, its disappearance from the middle
    // of the history is a deletion → loud 500.
    assert.throws(
        () => turn(st, sid, [M("u1", TAG(1) + "u"), M("m2", TAG(3) + "m")]),
        /disappeared from the view with its whole element/,
    );
});

function orderedAssistantRun() {
    const messages = [
        { id: "call", role: "assistant", contentType: "tool-call", text: "lookup" },
        { id: "reply", role: "assistant", contentType: "text", text: "answer" },
    ] as const;
    const ordered = repairResponsesAssistantOrdering([...messages], [...messages]);
    assert.equal(ordered.slots.length, 1);
    return ordered;
}

test("#8645: armed history survives retirement and re-minting of an ordering separator", () => {
    const st = openStore();
    const sid = "s-retire-sep";
    const ordered = orderedAssistantRun();
    const first = turn(st, sid, ordered.messages);
    const marker = ordered.slots[0]!.core;
    const stable = first.filter(r => r.msgid !== marker.id);
    const without = ordered.messages.filter(m => m !== marker);
    for (let i = 0; i < 2; i++) {
        const view = turn(st, sid, without);
        assert.deepEqual(view.map(r => r.rid), stable.map(r => r.rid));
        assert.ok(!st.egressStateView(sid).some(r => r.msgid === marker.id));
        turn(st, sid, orderedAssistantRun().messages);
    }
});

test("#8645: an armed append freezes the original marker bytes before retirement", () => {
    const st = openStore();
    const sid = "s-sep-append";
    const ordered = orderedAssistantRun();
    const id = ordered.slots[0]!.id;
    const first = turn(st, sid, ordered.messages);
    const original = first.find(r => r.msgid === id)!;
    const anchor = first.find(r => r.msgid === "reply");
    assert.ok(anchor?.rid);
    const { prefix } = rebuildAppendPrefix(sid, anchor.rid, undefined);
    assert.equal(typeof prefix.find(m => m.id === id)?.wireIndex, "number");
    const appended = [...prefix, M("next", "next question")];
    turn(st, sid, appended);
    const frozen = st.egressStateView(sid).find(r => r.rid === original.rid);
    assert.equal(frozen?.bytes, original.bytes);
    const view = turn(st, sid, appended.filter(m => m.id !== id));
    assert.deepEqual(view.map(r => r.msgid), [EGRESS_SYSTEM_MSGID, "call", "reply", "next"]);
});

test("#8645: pre-upgrade marker bytes still retire between real host rows", () => {
    const st = openStore();
    const sid = "s-sep-legacy";
    const text = "[The exchange between these two assistant turns was compressed.]";
    const legacy = {
        id: "acp_turn_sep_12", role: "user", contentType: "text", text,
        rawResponsesItem: { type: "message", role: "user", content: text },
    };
    const head = M("u1", "start");
    const tail = M("u2", "end");
    turn(st, sid, [head, legacy, tail]);
    assert.deepEqual(turn(st, sid, [head, tail]).map(r => r.msgid), [EGRESS_SYSTEM_MSGID, "u1", "u2"]);
});

test("#8645: a separator cannot hide an adjacent client deletion or a client lookalike", () => {
    const st = openStore();
    const marker = orderedAssistantRun().slots[0]!.core;
    const cases = [
        [marker, M("client", "keep")],
        [M(marker.id, "keep")],
        [{ ...marker, wireIndex: 1 }],
        [{ ...marker, id: "acp_turn_sep_client" }],
    ];
    for (const [index, middle] of cases.entries()) {
        const sid = `s-sep-guard-${index}`;
        const head = M("head", "start");
        const tail = M("tail", "end");
        turn(st, sid, [head, ...middle, tail]);
        const seq = st.egressStateMaxSeq(sid);
        assert.throws(() => turn(st, sid, [head, tail]), (err: unknown) =>
            err instanceof EgressInvariantFaultError && err.message.includes(`msgid ${middle.at(-1)!.id})`));
        assert.equal(st.egressStateMaxSeq(sid), seq);
    }
});

test("#8152: a mid-element fold start retires the element's uncovered prefix rows (head + parts before the range) — designed D, not a fault", { timeout: 60_000 }, () => {
    // Incident 01a23745 (issue #8152): the second compress fold started at
    // m00023 = 1090ecc9#p2 — MID-element. The kernel's block ledger covers
    // only p2..p7 (per-part wire ids, exactly as b1's payload in the live
    // DB: ["ced5a200#p1".."#p6", ...]). But the fold rendering replaces the
    // WHOLE element with its block carrier, so the ledger diff sees the
    // head (rid 21) AND p1 (rid 22) D out uncovered. The old check queried
    // only the part-rendered id: head passed via the part→bare add, p1
    // faulted → EgressInvariantFaultError 500 on EVERY retry (the same D
    // shape repeats each turn) → the session bricked permanently; the
    // block-plane I ops for b2–b5 never recorded ("compressed twice,
    // database shows once" — the throw aborted the batch before
    // egressAppendTurn/ledgerEgressBlocks).
    const st = openStore();
    const sid = "s-mid-element-fold";
    const asst = (id: string, text: string, extra: object = {}) =>
        ({ id, role: "assistant", text, ...extra }) as EgressSourceMsg;
    turn(st, sid, [
        M("u1", "task"),
        // a1: 8 rows (head + p1..p7) — the fold range starts at p2.
        asst("a1", "head reasoning"),
        asst("a1#p1", "t1"), asst("a1#p2", "t2"), asst("a1#p3", "t3"), asst("a1#p4", "t4"),
        asst("a1#p5", "t5"), asst("a1#p6", "t6"), asst("a1#p7", "t7"),
        M("m1", "filler"),
        // p1: the incident's m00035 shape — the head was EXCLUDED from the
        // fold (protected, "stays visible"), its parts WERE folded; the
        // renderer retires the whole element with the carrier anyway.
        asst("p1", "protected head"),
        asst("p1#p1", "x1"), asst("p1#p2", "x2"), asst("p1#p3", "x3"),
        asst("p1#p4", "x4"), asst("p1#p5", "x5"), asst("p1#p6", "x6"),
        M("n1", "filler"),
        // w1: survives the fold (the incident's rid 89 shape — a row AFTER
        // the D span that stays in the view). Without it the D run would
        // end at the prev tail → (a) suffix exemption, or (with the new
        // tail anchored at u1) the (b) flank exemption — both would mask
        // the per-row coverage check this test exists for.
        M("w1", "survivor after the fold span"),
    ]);
    assert.equal(st.egressStateView(sid).length, 1 + 1 + 8 + 1 + 7 + 1 + 1, "system + 19 rows recorded");
    // The fold turn: a1, m1, p1, n1 all retire (one contiguous D run that
    // ends BEFORE the survivor w1), a fresh tail lands AFTER w1 (the
    // incident's new rows anchored at rid 89, not at u1). NO summary
    // carrier in the recorded conversation — exactly the incident shape
    // (the [diag] next-view had 24 rows, zero acp_summary_ rows; the
    // carrier rides at a level the conversation record excludes).
    const view = turn(st, sid, [
        M("u1", "task"),
        M("w1", "survivor after the fold span"),
        asst("k1", "reasoning"),
        asst("k1#p1", "compress the middle", { contentType: "tool-call", toolCallId: "call_8152", toolName: "compress" }),
        { id: "r1", role: "tool", contentType: "tool-result", toolCallId: "call_8152", text: "[Compressed m00023–m00047 → 1 block(s), ~70000 tokens saved. Excluded 1 protected message(s) m00035 from compression range." } as never,
    ], {
        blockLedger: fold("b2", [
            "a1#p2", "a1#p3", "a1#p4", "a1#p5", "a1#p6", "a1#p7", "m1",
            "p1#p1", "p1#p2", "p1#p3", "p1#p4", "p1#p5", "p1#p6", "n1",
        ]),
    });
    // The prefix rows retired DESIGNED — no fault. Pre-fix, the run's row
    // a1#p1 faulted here (covered held "a1#p2".."a1#p7" + bare "a1", so the
    // head passed but p1 queried "a1#p1" and missed — the incident's rid 22).
    assert.ok(!view.some((r) => r.msgid === "a1") && !view.some((r) => r.msgid === "p1"), "fold-touched elements retired from the live view");
    assert.ok(view.some((r) => r.msgid === "w1"), "survivor keeps its row");
    // (state-view rows carry msgid + partNum as separate fields; #pN is a
    // rendered form, not a stored msgid)
    assert.ok(view.some((r) => r.msgid === "k1" && r.partNum === 1), "fresh tail's part row recorded");
    // And the block plane caught up — the incident's "compressed twice, DB
    // shows once" was the throw skipping ledgerEgressBlocks:
    const db = dbOf(st);
    const blk = (db.prepare("SELECT row_type, block_id FROM egress_block_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as Array<{ row_type: string; block_id: string | null }>);
    assert.ok(blk.some((o) => o.row_type === "I" && o.block_id === "b2"), `the second fold's block op recorded (got: ${JSON.stringify(blk)})`);
});

test("#8152-contrast: the element-granular exemption is element-specific — an UNCOVERED multi-part element vanishing in the same fold turn is still a hard 500", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-mid-element-fold-contrast";
    const asst = (id: string, text: string) => ({ id, role: "assistant", text }) as EgressSourceMsg;
    turn(st, sid, [
        M("u1", TAG(1) + "task"),
        asst("a1", TAG(2) + "head reasoning"),
        asst("a1#p1", TAG(3) + "t1"), asst("a1#p2", TAG(4) + "t2"), asst("a1#p3", TAG(5) + "t3"),
        // z1: a sibling multi-part element the fold did NOT cover.
        asst("z1", TAG(6) + "z head"), asst("z1#p1", TAG(7) + "z1 part"),
        M("n1", TAG(8) + "filler"),
        M("w1", TAG(9) + "survivor after the fold span"),
    ]);
    // Same fold as the #8152 test (a1 from p2 + n1) — but the client ALSO
    // drops z1 in full: no covered row of z1 exists, so the bare-id
    // fallback has nothing to match → the gate still catches the deletion.
    // w1 survives AFTER the span (keeps the D run off the (a) suffix
    // exemption) and the new tail anchors at w1, not u1 (off the (b) flank
    // exemption) — so the per-row check this contrast proves against is
    // actually the one that runs.
    assert.throws(
        () => turn(st, sid, [
            M("u1", TAG(1) + "task"),
            M("w1", TAG(9) + "survivor after the fold span"),
            M("k1", "tail"),
        ], {
            blockLedger: fold("b2", ["a1#p2", "a1#p3", "n1"]),
        }),
        (err: unknown) => err instanceof EgressInvariantFaultError && /disappeared from the view with its whole element/.test(err.message),
    );
});

// ---- #8781 id-migration exemption (dual-agent review fix, 2026-12-18) -----
test("a PURE h_→r<rid> id migration U on an armed lane is exempt — no permanent 500 loop", () => {
    const st = openStore();
    const sid = "s-id-migration-exempt";
    // Turn 1: a legacy row recorded with the kernel h_ fingerprint id and
    // tagged with its rid (the stampEgressCitations shape for a non-idless
    // row) — the PRE-#8781 shape: bytes.id is the h_ hash, msgid demoted "".
    // (the default systemText "SYS" also records a rid-0 system row, so turn 1
    // emits the system I + the message I.)
    const t1 = turn(st, sid, [M(H(1), TAG(1) + "legacy body", "assistant")], { armed: true });
    assert.ok(t1.length >= 1, "turn 1 records the legacy h_ row");
    // Turn 2: the SAME row after stampEgressRids rewrote the kernel h_ id to
    // the server-issued r<rid> — bytes identical apart from the id field. This
    // is a PURE id migration (#8781 owner ruling), not content drift.
    //
    // The armed U check must exempt it (isServerIdMigrationU — the SAME
    // exemption the chain guard below uses). Without it, the client's faithful
    // resend re-mints this migration U every turn and the gate rejects it
    // before anything is written: a permanent 500 loop on a legacy idless row
    // that can never converge. Ruling ① still WRITES the migration U.
    const t2 = turn(st, sid, [M("r1", TAG(1) + "legacy body", "assistant")], { armed: true });
    assert.ok(t2.length >= 1, "turn 2 records without faulting — the migration U is exempted by isServerIdMigrationU");
    const u = uRows(dbOf(st), sid);
    assert.ok(u.some((r) => r.rid === 1), "the migration U is WRITTEN on rid 1 (ruling ①), not faulted, not dropped");
});

test("a PURE h_…#p1 → r<rid>#p1 PART id migration U on an armed lane is exempt — no permanent 500 loop (fix-2 HIGH-#2)", () => {
    const st = openStore();
    const sid = "s-id-migration-part-exempt";
    // Turn 1: a legacy multi-part split row recorded with the kernel h_ PART id
    // (h_<hex>#p1) — the PRE-#8781 shape for a part element. bytes.id carries the
    // #p1 part suffix that the base-shape EGRESS_H_ROOT_RE alone does not match
    // (store.ts EGRESS_MINTED_PIN_ID_RE is the shape that does).
    const t1 = turn(st, sid, [M(H(1) + "#p1", TAG(1) + "legacy part body", "assistant")], { armed: true });
    assert.ok(t1.length >= 1, "turn 1 records the legacy h_ part row");
    // Turn 2: the SAME part row after stampEgressRids rewrote h_<hex>#p1 to the
    // server-issued r<rid>#p1 — bytes identical apart from the id field. The
    // migration exemption must accept the #p1 part suffix (MIGRATION_H_ID_RE /
    // MIGRATION_R_ID_RE), else the armed U check faults 500 on every resend of a
    // faithful legacy client that can never converge.
    const t2 = turn(st, sid, [M("r1#p1", TAG(1) + "legacy part body", "assistant")], { armed: true });
    assert.ok(t2.length >= 1, "turn 2 records without faulting — the part migration U is exempted by isServerIdMigrationU");
    const u = uRows(dbOf(st), sid);
    assert.ok(u.some((r) => r.rid === 1), "the part migration U is WRITTEN on rid 1 (ruling ①), not faulted");
});
