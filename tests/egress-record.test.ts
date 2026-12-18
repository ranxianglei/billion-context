/**
 * Egress op-log RECORDING (seg 3, proposal discussions/7398, #6785 perf
 * work): shadow recording of the outbound conversation view as sparse ops.
 * Pinned contract:
 *   - buildEgressViewRows determinism (same inputs → same rows; content
 *     edit → bytes change only; system block row present);
 *   - turn 1 = one +I per row; turn 2 tail append = exactly ONE +I op;
 *   - the four upper-layer shapes produce the expected op batches
 *     (append / nudge-excluded / fold = -D + +I summary / edit = FROZEN:
 *     zero ops, the ledger's bytes win — 2026-12-16 owner ruling: a U row
 *     in the record-only table is an error, drift is dropped + logged);
 *   - a -D batch physically deletes the state rows (7773 materialized
 *     view — there is no compaction step, no base row; the flow keeps its
 *     full history and its letter alphabet is I/D/U);
 *   - #3617 both directions: with the rollout key off the recorder is not
 *     called (zero rows) — asserted at the gate level (egressPlaneGateOn
 *     default) since the wiring sits behind it in prepare-openai.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    egressAppendTurn,
    egressFlowWalkBack,
    egressMaterializeState,
    egressStateAt,
    egressStateRead,
    egressStateView,
    type EgressOp,
} from "../src/storage/egress-state.ts";
import { EGRESS_SYSTEM_MSGID, buildEgressViewRows, recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import { egressPlaneGateOn } from "../src/knobs.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-record-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-record-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateViewAt: (sid, seq) => egressStateAt(db, sid, seq),
        egressStateMaxSeq: (sid) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
        egressStateTruncateAfter: (sid, seq) => {
            const b = db.prepare(`DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?`).run(sid, seq);
            egressMaterializeState(db, sid, egressStateAt(db, sid, seq), Date.now());
            return Number(b.changes);
        },
        egressFlowWalkBack: (sid) => egressFlowWalkBack(db, sid),
    };
    return { db, store, dir };
}

function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true });
}

const M = (id: string, text: string, role = "user") => ({ id, role, contentType: "text", text });
// #8822: a production row carries its kernel-assigned `<acp ...>ref</acp>` tag,
// and the diff's rid-first pass binds a row to its previous occurrence by the
// RID DECLARED in that tag (egressDeclaredRid → refToIndex). These fixtures
// mirror that production shape so the suite pins the rid-first contract, not
// the retired byte/structural pinning. TAG stamps rid as the m<rid> ref.
const TAG = (rid: number, text: string) =>
    `<acp tokens="4" type="text">m${String(rid).padStart(5, "0")}</acp>\n${text}`;
// Text-row convenience: M() with the production acp tag baked into the text.
const MT = (rid: number, id: string, text: string, role = "user") => ({ id, role, contentType: "text", text: TAG(rid, text) });

test("buildEgressViewRows: deterministic, system row first, content-edit visible", () => {
    const conv = [M("a", "hello"), M("b", "world", "assistant")];
    const r1 = buildEgressViewRows(conv, "SYS");
    const r2 = buildEgressViewRows([M("a", "hello"), M("b", "world", "assistant")], "SYS");
    assert.deepEqual(r1, r2, "same inputs → identical rows");
    assert.equal(r1[0].msgid, EGRESS_SYSTEM_MSGID, "system row carries the constant msgid (no hash)");
    assert.equal(r1.length, 3);
    assert.equal(r1[1].msgid, "a");
    assert.equal(r1[1].type, "text");
    const edited = buildEgressViewRows([M("a", "hello"), M("b", "EDITED", "assistant")], "SYS");
    assert.equal(edited[2].bytes !== r1[2].bytes, true, "content edit changes bytes");
    assert.equal(edited[2].msgid, "b", "msgid stable across the edit");
    assert.deepEqual(buildEgressViewRows([], undefined), []);
    // summary rows are typed acp_summary
    const s = buildEgressViewRows([M("acp_summary_1", "…", "assistant")], undefined);
    assert.equal(s[0].type, "acp_summary");
});

test("buildEgressViewRows: a #pN part-split coarsens to ONE shared element msgid (Path A, #7836)", () => {
    // The kernel splits one message into part-cores m1 / m1#p1 / m1#p2
    // (#pN). The op-log msgid must be the ELEMENT id (m1) for every part —
    // storage aligns with the protocol (the client resends "m1"), no #pN in
    // the stored msgid. Non-split ids pass through unchanged.
    const rows = buildEgressViewRows([M("m1", "a"), M("m1#p1", "b"), M("m1#p2", "c")], undefined);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => r.msgid), ["m1", "m1", "m1"], "all parts share the element msgid");
    assert.equal(new Set(rows.map((r) => r.bytes)).size, 3, "each part keeps its own bytes (never merged)");
    assert.equal(buildEgressViewRows([M("solo", "x")], undefined)[0].msgid, "solo", "non-split id unchanged");
});

test("round-trip: a multi-part turn stores N rows under one element msgid and rebuilds to the original cores (Path A hard gate)", () => {
    const H = open();
    try {
        const S = "sess-rt";
        const cores = [M("m1", "part-a"), M("m1#p1", "part-b"), M("m1#p2", "part-c")];
        const view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: cores, systemText: undefined, nowMs: 1000 });
        // The op-log column msgid is the ELEMENT id for all three parts
        // (shared), while the RECORDED bytes keep each core's #pN id.
        assert.deepEqual(view.map((r) => r.msgid), ["m1", "m1", "m1"], "stored msgid is the shared element id");
        const rebuilt = rebuildCoreFromLog(view);
        assert.ok(rebuilt, "rebuild succeeds (lossless)");
        assert.deepEqual(
            rebuilt!.map((m) => m.id),
            ["m1", "m1#p1", "m1#p2"],
            "the rebuild recovers each part's original #pN core id (from bytes) — kernel identity intact",
        );
    } finally {
        close(H);
    }
});

test("recording: turn1 = full +I batch; turn2 tail append = exactly one +I", () => {
    const H = open();
    try {
        const S = "sess-r1";
        const t1 = [MT(1, "a", "one"), MT(2, "b", "two", "assistant")];
        let view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: t1, systemText: "SYS", nowMs: 1000 });
        assert.equal(view.length, 3);
        let rows = H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?").get(S) as { c: number };
        assert.equal(rows.c, 3, "flow has one +I row per view row");
        assert.equal(view.every((r) => typeof r.rid === "number" && r.rid >= 0), true, "every row carries its rid (the sole number; the system row is sentinel 0)");

        const t2 = [t1[0], t1[1], MT(3, "c", "three")];
        view = recordEgressTurn({ store: H.store, sessionId: S, prev: view, conversation: t2, systemText: "SYS", nowMs: 2000 });
        // 2026-11-29 re-cut: the system row is sentinel rid 0; turn1's rows
        // are system=0, a=1, b=2 — the new tail row is 3.
        const added = H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND op_seq > 3").get(S) as { c: number };
        assert.equal(added.c, 1, "tail append records exactly ONE new op row");
        const last = H.db.prepare("SELECT row_type, msgid FROM egress_flow WHERE session_id = ? ORDER BY op_seq DESC LIMIT 1").get(S) as { row_type: string; msgid: string };
        assert.deepEqual({ row_type: last.row_type, msgid: last.msgid }, { row_type: "I", msgid: "c" });
        assert.deepEqual(egressStateView(H.db, S).map((r) => r.msgid), [EGRESS_SYSTEM_MSGID, "a", "b", "c"]);
    } finally {
        close(H);
    }
});

test("recording: fold shape = -D range + +I summary, state rows physically deleted (7773)", () => {
    const H = open();
    try {
        const S = "sess-r2";
        const store = H.store;
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [MT(1, "a", "1"), MT(2, "b", "2"), MT(3, "c", "3"), MT(4, "d", "4"), MT(5, "e", "5")], systemText: "SYS", nowMs: 1000 });
        // fold: b..d replaced by one summary row
        const folded = [MT(1, "a", "1"), M("acp_summary_9", "…", "assistant"), MT(5, "e", "5")];
        // read the op list through the store: the -D physically deletes the
        // b..d rows from the MATERIALIZED state view (7773 — there is no
        // compaction step); the FLOW keeps its full history (append-only)
        const batches: EgressOp[][] = [];
        const spy: EgressOpLogStore = {
            ...store,
            egressAppendTurn: (sid, ops, baseSeq, nowMs) => {
                batches.push(ops);
                return store.egressAppendTurn(sid, ops, baseSeq, nowMs);
            },
        };
        view = recordEgressTurn({ store: spy, sessionId: S, prev: view, conversation: folded, systemText: "SYS", nowMs: 2000 });
        const ops = batches[0];
        assert.ok(ops !== undefined && ops.length > 0, "the fold was recorded");
        const types = ops.map((o) => o.type);
        assert.ok(types.includes("D"), "fold emits a -D");
        assert.ok(types.includes("I"), "fold emits a +I for the summary");
        assert.equal(view.length, 4);
        // state = the live view exactly: 4 rows (system + a + summary + e),
        // b..d physically gone in the same write as the ops
        const stateCount = H.db.prepare("SELECT COUNT(*) AS c FROM egress_state WHERE session_id = ?").get(S) as { c: number };
        assert.equal(stateCount.c, 4, "the state table holds only the live rows");
        const flowRows = H.db.prepare("SELECT row_type FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(S) as { row_type: string }[];
        assert.deepEqual(flowRows.map((r) => r.row_type), ["I", "I", "I", "I", "I", "I", "D", "I"], "the flow is append-only: turn 1's six +I rows (system + a..e), then the fold's D + I — no B row in this form (7773)");
        assert.equal(egressStateView(H.db, S).length, 4, "view has the system row + a + summary + e");
        assert.deepEqual(egressStateView(H.db, S).map((r) => r.msgid), view.map((r) => r.msgid), "view survives the fold byte-identical");
    } finally {
        close(H);
    }
});

test("recording: content edit of one row is FROZEN — zero ops, ledger bytes win (2026-12-16 owner ruling: a U row in the record-only table is an error)", () => {
    const H = open();
    try {
        const S = "sess-r3";
        const store = H.store;
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [MT(1, "a", "1"), MT(2, "b", "2", "assistant"), MT(3, "c", "3")], systemText: "SYS", nowMs: 1000 });
        const bTurn1Bytes = view.find((r) => r.msgid === "b")!.bytes;
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [MT(1, "a", "1"), MT(2, "b", "2-edited", "assistant"), MT(3, "c", "3")], systemText: "SYS", nowMs: 2000 });
        const rows = H.db.prepare("SELECT row_type, msgid FROM egress_flow WHERE session_id = ? AND op_seq > 4").all(S) as { row_type: string; msgid: string | null }[];
        assert.equal(rows.length, 0, "the edit produced NO op — the row is frozen, not updated in place");
        const uCount = (H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(S) as { c: number }).c;
        assert.equal(uCount, 0, "no U row exists in the table");
        const b = egressStateView(H.db, S).find((r) => r.msgid === "b")!;
        assert.equal(b.bytes, bTurn1Bytes, `the frozen row keeps the turn-1 bytes exactly (got: ${b.bytes.slice(0, 120)})`);
        assert.ok(!b.bytes.includes("2-edited"), "the client's edited bytes never entered the ledger");
        // the next turn resending the same edited copy still records nothing —
        // the freeze is stable across turns (this is the proxy echo-drift shape)
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [MT(1, "a", "1"), MT(2, "b", "2-edited", "assistant"), MT(3, "c", "3")], systemText: "SYS", nowMs: 3000 });
        const added = (H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND op_seq > 4").get(S) as { c: number }).c;
        assert.equal(added, 0, "a repeated drifted resend stays op-free");
        assert.ok(view.some((r) => r.msgid === "b" && r.bytes === bTurn1Bytes), "the returned view carries the frozen bytes");
    } finally {
        close(H);
    }
});

test("record-only: wire id re-minted onto a different (role,type) → ledger identity wins, no fault, no U (2026-12-16; the armed twin 400s — #8098-2)", () => {
    const H = open();
    try {
        const S = "sess-remint-ro";
        const store = H.store;
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [MT(1, "a1", "the tool result", "tool")], systemText: "SYS", nowMs: 1000 });
        // The same scenario on an armed turn throws EgressIdentityFaultError
        // (#8098-2). Record-only must not brick the generic client (#8450):
        // the row syncs to the ledger identity and the re-mint is logged once.
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [MT(1, "a1", "a brand-new assistant message", "assistant")], systemText: "SYS", nowMs: 2000 });
        const uCount = (H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(S) as { c: number }).c;
        assert.equal(uCount, 0, "no U row");
        const a = egressStateView(H.db, S).find((r) => r.msgid === "a1")!;
        assert.equal(a.role, "tool", "the live row kept its ledger identity");
        assert.ok(a.bytes.includes("the tool result"), "the ledger's bytes win");
        assert.ok(!a.bytes.includes("brand-new"), "the re-minted copy never entered the ledger");
    } finally {
        close(H);
    }
});

test("record-only: a dropped row's D and a fresh row's I ride ONE batch — no U, the fresh I survives, stable rows keep their rids (run3 vector, F2; #8822 rid-first)", () => {
    const H = open();
    try {
        const S = "sess-u-drop";
        const store = H.store;
        // #8822: a row binds to its previous occurrence by the rid DECLARED in
        // its kernel `<acp>` tag (the h_ root id still demotes to msgid "" —
        // server-issued identity, #8514 — but the identity the diff pairs on is
        // the rid, not a structural key). The byte/structural pinning is gone:
        // an absent row records a D, a brand-new row records an I, and the two
        // ride ONE batch. F2 (run3's real harm): a legitimate I row must not die
        // with the whole batch when a drop rides alongside it.
        const textA = { id: "h_000000000000000a", role: "assistant", contentType: "text", text: TAG(1, "aaa") };
        const textB = { id: "h_000000000000000b", role: "assistant", contentType: "text", text: TAG(2, "bbb") };
        const toolCall = { id: "h_000000000000000c", role: "assistant", contentType: "tool-call", toolCallId: "tc1", text: TAG(3, "call-args") };
        // F2: the fresh row riding the SAME batch as a drop — its I op must
        // survive. It declares the rid the frontier is about to hand it (the
        // production stamper does exactly this), so the NEXT echo binds it.
        const toolCall2 = { id: "h_000000000000000d", role: "assistant", contentType: "tool-call", toolCallId: "tc2", text: TAG(4, "call-args-2") };
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [textA, textB, toolCall], systemText: "SYS", nowMs: 1000 });
        assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "turn-1 rids: sys 0, textA 1, textB 2, tool 3");
        const seqAfterT1 = (H.db.prepare("SELECT COALESCE(MAX(op_seq),0) AS mx FROM egress_flow WHERE session_id = ?").get(S) as { mx: number }).mx;
        // turn 2: textB is dropped and a fresh tool row (toolCall2) is appended.
        // textA + toolCall bind by their declared rids and stay put; textB (rid 2)
        // is absent → one D span; toolCall2 → one I at the next fresh rid. ONE
        // batch, no U.
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [textA, toolCall, toolCall2], systemText: "SYS", nowMs: 2000 });
        const flow = H.db.prepare("SELECT row_type, rid, payload, bytes FROM egress_flow WHERE session_id = ? AND op_seq > ? ORDER BY op_seq").all(S, seqAfterT1) as { row_type: string; rid: number | null; payload: string; bytes: string | null }[];
        const uRows = flow.filter((r) => r.row_type === "U");
        assert.equal(uRows.length, 0, "no U row — the no-U contract holds under #8822 rid-first identity");
        const dRows = flow.filter((r) => r.row_type === "D");
        assert.equal(dRows.length, 1, "the batch survived: the drop's D op was recorded");
        const d = JSON.parse(dRows[0]!.payload) as { start: number; end: number };
        assert.equal(d.start, 2);
        assert.equal(d.end, 2, "the dropped row (textB, rid 2) retired in one D span");
        // F2: the fresh row riding the SAME batch — its I op must survive.
        const iFresh = flow.find((r) => r.row_type === "I" && r.bytes !== null && r.bytes.includes("tc2"));
        assert.ok(iFresh, "the fresh tool row's I op survived alongside the drop (F2)");
        assert.equal(iFresh.rid, 4, "the fresh row took the next fresh rid 4 (turn-1 used 0..3)");
        const state = egressStateView(H.db, S);
        assert.ok(state.some((r) => r.rid === 1 && r.bytes.includes("aaa")), "textA kept its rid and its own content (nothing lost)");
        assert.ok(state.some((r) => r.rid === 3 && r.bytes.includes("call-args")), "the untouched tool row kept its rid");
        assert.ok(!state.some((r) => r.rid === 2), "the retired rid left the state");
        // The repeated echo meets a ledger that AGREES with it: every row binds
        // by its declared rid (the fresh row is already recorded) → zero ops.
        const seqBefore = (H.db.prepare("SELECT COALESCE(MAX(op_seq),0) AS mx FROM egress_flow WHERE session_id = ?").get(S) as { mx: number }).mx;
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [textA, toolCall, toolCall2], systemText: "SYS", nowMs: 3000 });
        const newOps = H.db.prepare("SELECT row_type, rid, payload, bytes FROM egress_flow WHERE session_id = ? AND op_seq > ? ORDER BY op_seq").all(S, seqBefore) as { row_type: string; rid: number | null; payload: string; bytes: string | null }[];
        assert.equal(newOps.length, 0, "the repeated echo is silent: every row binds by rid, the fresh row is already recorded");
        const uFinal = (H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(S) as { c: number }).c;
        assert.equal(uFinal, 0, "still zero U rows");
    } finally {
        close(H);
    }
});

test("recording: nudge-shaped churn is EXCLUDED (ephemeral rows never recorded)", () => {
    const H = open();
    try {
        const S = "sess-r4";
        const store = H.store;
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [MT(1, "a", "1"), MT(2, "b", "2", "assistant")], systemText: "SYS", nowMs: 1000 });
        // the prepare layer passes processedMessages (kernel view) — the
        // nudge is appended AFTER this seam by design, so it is structurally
        // absent; pin that the recorder's contract is the kernel view shape:
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [MT(1, "a", "1"), MT(2, "b", "2", "assistant")], systemText: "SYS", nowMs: 2000 });
        const added = H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND op_seq > 3").get(S) as { c: number };
        assert.equal(added.c, 0, "identical view → zero ops");
    } finally {
        close(H);
    }
});

test("recording: rids are dense, one-shot, and never re-issued — kernel citations play no part (2026-11-28 owner ruling)", () => {
    const H = open();
    try {
        const S = "sess-rcite";
        // turn 1: three messages → the system row takes sentinel rid 0 and
        // the messages the fresh rids (1,2,3). A refs ledger may still be
        // passed by callers (the argument survives as a no-op marker), but it
        // has NO effect: rows are allocated densely, never onto citations.
        const t1 = [MT(1, "a", "one"), MT(2, "p1", "two", "assistant"), MT(3, "p2", "three")];
        let view = recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined, conversation: t1, systemText: "SYS", nowMs: 1000,
            refMap: { byRaw: { a: "m00002", p1: "BLOCKED", p2: "BLOCKED" } },
        });
        assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "system sentinel 0 + three messages = rids 1..3, dense, no citations");
        // turn 2: a fresh reply is appended — it takes the next rid (5),
        // regardless of what the kernel ledger calls it
        const t2 = [MT(1, "a", "one"), MT(2, "p1", "two", "assistant"), MT(3, "p2", "three"), MT(4, "r", "four", "assistant")];
        view = recordEgressTurn({
            store: H.store, sessionId: S, prev: view, conversation: t2, systemText: "SYS", nowMs: 2000,
            refMap: { byRaw: { a: "m00002", p1: "BLOCKED", p2: "BLOCKED", r: "m00003" } },
        });
        const byMsg = new Map(view.map((r) => [r.msgid, r.rid]));
        assert.equal(byMsg.get("r"), 4, "the fresh row takes the next fresh rid — no citation, no re-homing");
        assert.equal(byMsg.get("a"), 1, "existing rows keep their rids");
        // turn 3: no view change → zero ops, no rid churn
        view = recordEgressTurn({
            store: H.store, sessionId: S, prev: view, conversation: t2.map((m) => m), systemText: "SYS", nowMs: 3000,
            refMap: { byRaw: { a: "m00005", p1: "m00006", p2: "m00007", r: "m00008" } },
        });
        const byMsg3 = new Map(view.map((r) => [r.msgid, r.rid]));
        assert.equal(byMsg3.get("a"), 1, "a changed citation never moves a row's rid");
        assert.equal((H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?").get(S) as { c: number }).c, 5, "turn 1's 4 +I rows + turn 2's one +I; turn 3 wrote nothing");
    } finally {
        close(H);
    }
});

test("#3617 negative direction: the plane can be forced OFF → gate never opens", () => {
    const saved = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    try {
        // this branch bakes egressPlane into the built-in plan at percent 0 —
        // the rollback path is the forced "0" (the env always wins over the
        // config tiers). With the env at 0 the single plane gate
        // (egressPlaneGateOn) sees it OFF and records no rows. The documented
        // force-on is env "1" or config `egressPlane: true`.
        assert.equal(egressPlaneGateOn(), false, "forced 0 resolves OFF");
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
        assert.equal(egressPlaneGateOn(), true, "explicit 1 (the documented force-on) opens the gate");
    } finally {
        if (saved === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = saved;
    }
});
