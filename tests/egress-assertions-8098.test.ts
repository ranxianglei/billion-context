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
 *  3. [RETIRED by #8908] a ledger row may VANISH from the view only under a
 *     fold (its wire id is covered by the in-memory block set) or a reanchor
 *     (create). Any other disappearance = a client deleting history → 500-class
 *     invariant fault. — #8908 retires the D-gate entirely: the normal record
 *     path is a per-row rid upsert that emits NO D, so a row the client trims
 *     is simply never re-bound (it stays in the append-only flow, out of the
 *     live view) and NEVER faults. "客户端裁剪历史不再被主动拦截" is the stated
 *     win. The tests that pinned this fault (#8098-5, 6b/6c/6d/6f/6h + their
 *     *-contrast, #8152 + #8152-contrast) are removed; the legitimate compress
 *     D-run (the only D source left, #8896) stays proven end-to-end by
 *     egress-fork-host-e2e T12 and the fold-shape case in egress-record.test.ts.
 *  4. a non-system U op is impossible by construction (the freeze drops
 *     every non-system drift before the diff; envelope v1 has no update
 *     command) — a firing invariant fault means the record path itself
 *     regressed.
 *  5. the system row is the ONE designed exception: a system-text change
 *     records as a +U (the cache-anchor refresh — owner-confirmed).
 *  6. buildEgressBlockSnapshots gives every block a real join to the flow
 *     clock (coveredRanges, the kernel's multi-interval rid proof — never
 *     empty for a proven fold). The mechanism moved three times: #8098
 *     resolved #pN part ids by INT part number, #9052 first parsed the rid
 *     out of the coverage id, and #9120 (owner ruling: "禁止正则解析") reads
 *     the kernel's OWN proven coverage — CompressionBlock.coveredRanges,
 *     recorded only when the fold proved the claim exact. An unproven fold
 *     honestly keeps the empty-ranges shape ([] = no claim).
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
import { recordEgressTurnDelta, recordEgressFoldDelta, EgressInvariantFaultError, EGRESS_SYSTEM_MSGID, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { buildEgressBlockSnapshots, type EgressBlockLedgerInput } from "../src/storage/egress-block.ts";
import type { EgressViewRow } from "../src/storage/egress-state.ts";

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
    `\x3cacp dir="req" tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;
let now = 1_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean; reanchor?: boolean; blockLedger?: EgressBlockLedgerInput } = {},
): EgressViewRow[] {
    // #9232 (turn-delta): the helper records through the production seam's
    // delta contract (recordEgressTurnDelta) — same ops the seam lands; the
    // armed U-gate (provenance or fault) is the guard, not the view assertion.
    return recordEgressTurnDelta(planEgressTurn({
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
    }));
}
const flowCount = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(sid) as { n: number }).n);
const uRows = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT rid, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number; msgid: string | null }>);
/** The kernel h_ shape (deriveMessageId): "h_" + 16 hex. */
const H = (n: number) => `h_${n.toString(16).padStart(16, "0")}`;
/** A kernel block set (in-memory CompressionState shape) covering the given
 *  wire ids — what a fold hands the recorder. `coords` is the kernel's proof
 *  of the covered ranges (coveredRanges); omit it for an unproven fold. */
const fold = (blockId: string, ids: string[], coords?: { coveredRanges: Array<{ start: number; end: number }> }): EgressBlockLedgerInput =>
    ({
        state: {
            blocks: [{ blockId, tier: 1, active: true, summary: `summary of ${ids.join(", ")}`, effectiveMessageIds: ids, ...(coords ?? {}) }],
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


test("#8098-6: reanchor (create) — the client's fresh truth retires old rows by diff (no invariant fault)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-reanchor";
    turn(st, sid, [M("a1", "alpha"), M("b1", "bravo")]);
    const view = turn(st, sid, [M("z1", "zeta")], { reanchor: true });
    assert.ok(view.some((r) => r.msgid === "z1"), "the fresh truth recorded");
    assert.ok(!view.some((r) => r.msgid === "a1" || r.msgid === "b1"), "the retired rows are gone (create = reanchor, the D gate is exempt)");
});




test("#8098-7 (2026-12-10 amendment — server-issued identity; #8949 fixture): an IDLESS ledger takes identity-less (\"\") sources as server-issued rows — recorded under msgid \"\", the rid IS the identity", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-degrade";
    // the 2026-12-09 ruling refused every h_ at the flow write. The
    // 2026-12-10 owner task supersedes it for the case the plane exists
    // for: a client WITHOUT stable ids (pure proxy / MCP / idless lanes).
    // An EMPTY ledger has no host ids to protect — #8949: the codec mints
    // "" (no identity yet, never an h_ content hash) on the egress plane,
    // buildEgressViewRows maps it to the server-issued "" identity, and the
    // rid buildFoldOps allocates is the message's number (the ACP tag). The
    // turn records; nothing is lost on restart.
    const view = turn(st, sid, [M("", "idless first row")], { armed: false });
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
        ({ id: `r${n}`, role: "tool", contentType: "tool-result", text, toolCallId: callId }) as unknown as EgressSourceMsg;
    // Turn 1: the first tool result records under the server-issued "" identity
    // (an idless ledger takes r<rid> sources as server-issued rows — #8098-7).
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
    // #9013: the U flow row carries NO msgid — rid 0 IS the system address.
    assert.equal(u[0]!.msgid, null, "the U flow row writes NULL msgid (rid is the sole address)");
    assert.equal(u[0]!.rid, 0, "system row sentinel rid 0");
    const sys = st.egressStateView(sid).find((r) => r.msgid === EGRESS_SYSTEM_MSGID)!;
    assert.equal(sys.bytes, "SYS v2", "the system row carries the new bytes (the freeze exempts it)");
});

test("#8098-10: buildEgressBlockSnapshots — coverage is the kernel's proven ranges (#9120), an unproven fold carries none", { timeout: 60_000 }, () => {
    const snap = (blockId: string, ids: string[], coords?: { coveredRanges: Array<{ start: number; end: number }> }) =>
        buildEgressBlockSnapshots(fold(blockId, ids, coords)).get(blockId)!;
    // a kernel-PROVEN block carries its proven ranges (the kernel recorded
    // coveredRanges because every direct folded message carried a ledgerSeq)
    const p = snap("b-parts", ["r3#p1", "r4#p2"], { coveredRanges: [{ start: 3, end: 4 }] });
    assert.deepEqual(p.coveredRanges, [{ start: 3, end: 4 }], "the kernel-proven ranges (the msgid span lane is retired)");
    // a bare id is just the self-contained msgid key — the coverage comes from
    // the kernel proof, not from the id (no parsing, owner ruling)
    const e = snap("b-element", ["r3"], { coveredRanges: [{ start: 3, end: 3 }] });
    assert.deepEqual(e.coveredRanges, [{ start: 3, end: 3 }]);
    // the fold shape: the covered ids D-retire in the SAME turn — the coverage
    // is the kernel proof, so resolution needs no view (pre-#9052 the
    // pre-turn view was unioned into the index for exactly this)
    const f = snap("b-folded", ["r2", "r3#p1"], { coveredRanges: [{ start: 2, end: 3 }] });
    assert.deepEqual(f.coveredRanges, [{ start: 2, end: 3 }], "a D-retired coverage still carries its proven ranges");
    // an UNPROVEN fold (no coveredRanges) honestly carries NO ranges (the
    // ingest contract — empty, never a guess); the ids remain the
    // self-contained key (ruling 7439-2)
    const none = snap("b-none", ["zz1"]);
    assert.deepEqual(none.coveredRanges, []);
    assert.deepEqual(none.effectiveMessageIds, ["zz1"], "the ids remain the self-contained key");
});

test("#8098-11: end-to-end fold through the DB — the block plane rows carry real seq bounds (the two tables join)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-e2e-fold";
    // #9120: the fold block carries the kernel's proven multi-interval
    // coverage (coveredRanges) — the coverage the record leg writes, read
    // structurally (no id parsing). The conversation carries the flow's own
    // ids (r<rid>).
    turn(st, sid, [M("r1", "hello"), M("r2", "reasoning…", "assistant"), M("r3#p1", "the answer", "assistant"), M("r4", "bye")]);
    // #9232: the fold booking lands the DELTA (deleted/inserted/updated), not a
    // full re-record — the covered rows retire via D, the summary arrives via
    // I, the untouched survivor stays silent (bytes-equal → no op).
    recordEgressFoldDelta({
        store: st,
        sessionId: sid,
        foldSrc: [M("r1", "hello"), M("r2", "reasoning…", "assistant"), M("r3#p1", "the answer", "assistant"), M("r4", "bye")],
        deletedIds: ["r1", "r2", "r3#p1"],
        inserted: [{ afterId: "r4", message: M("acp_summary_y2", "fold summary") }],
        updated: [{ id: "r4", message: M("r4", "bye") }],
        systemText: "SYS",
        nowMs: (now += 1_000),
        blockLedger: fold("blk1", ["r1", "r2", "r3#p1"], { coveredRanges: [{ start: 1, end: 3 }] }),
    });
    const db = dbOf(st);
    const stateRow = db.prepare("SELECT payload, flow_op_seq FROM egress_block_state WHERE session_id = ? AND block_id = ?").get(sid, "blk1") as { payload: string; flow_op_seq: number };
    const p = JSON.parse(stateRow.payload) as Record<string, unknown>;
    assert.deepEqual(p["coveredRanges"], [{ start: 1, end: 3 }], "coveredRanges = the kernel-proven coverage (r1..r3) — joins to egress_state.rid");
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
    // wireIndex is a volatile wire-element position stamp — the wire codecs
    // re-stamp it on every request. buildEgressViewRows strips it at WRITE time
    // (it is not message content), so the re-stamp never reaches the recorded
    // bytes. The raw-bytes diff (ruling 2026-12-18 ①) therefore sees pure
    // content: a re-stamped wireIndex is NOT a drift — no U op, and the armed
    // no-U gate stays green. (Persisting it re-minted the row on every
    // incremental resend and 500'd the armed lane — the rid-1 U fault.)
    const before = flowCount(dbOf(st), sid);
    const view = turn(st, sid, [MS("a1", TAG(1) + "alpha", "user", 9), MS("b1", TAG(2) + "bravo", "assistant", 10), M("c1", TAG(3) + "charlie")], { armed: false });
    assert.ok(view.length > 0, "the turn recorded (no invariant fault on a sidecar drift)");
    const db = dbOf(st);
    assert.equal(uRows(db, sid).length, 0, "a re-stamped wireIndex is not content drift — no U op (wireIndex is stripped at write time, bytes stay pure)");
    const a = st.egressStateView(sid).find((r) => r.msgid === "a1")!;
    assert.ok(!a.bytes.includes("wireIndex"), `recorded bytes carry no wireIndex (got: ${a.bytes.slice(0, 120)})`);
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
    // The armed U check must exempt it (isIdRemintU — the SAME
    // exemption the chain guard below uses). Without it, the client's faithful
    // resend re-mints this migration U every turn and the gate rejects it
    // before anything is written: a permanent 500 loop on a legacy idless row
    // that can never converge. Ruling ① still WRITES the migration U.
    const t2 = turn(st, sid, [M("r1", TAG(1) + "legacy body", "assistant")], { armed: true });
    assert.ok(t2.length >= 1, "turn 2 records without faulting — the migration U is exempted by isIdRemintU");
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
    // migration exemption (isIdRemintU — a pure id change) must accept the #p1
    // part suffix, else the armed U check faults 500 on every resend of a
    // faithful legacy client that can never converge.
    const t2 = turn(st, sid, [M("r1#p1", TAG(1) + "legacy part body", "assistant")], { armed: true });
    assert.ok(t2.length >= 1, "turn 2 records without faulting — the part migration U is exempted by isIdRemintU");
    const u = uRows(dbOf(st), sid);
    assert.ok(u.some((r) => r.rid === 1), "the part migration U is WRITTEN on rid 1 (ruling ①), not faulted");
});
