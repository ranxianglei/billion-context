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
        const t1 = [M("a", "one"), M("b", "two", "assistant")];
        let view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: t1, systemText: "SYS", nowMs: 1000 });
        assert.equal(view.length, 3);
        let rows = H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?").get(S) as { c: number };
        assert.equal(rows.c, 3, "flow has one +I row per view row");
        assert.equal(view.every((r) => typeof r.rid === "number" && r.rid >= 0), true, "every row carries its rid (the sole number; the system row is sentinel 0)");

        const t2 = [t1[0], t1[1], M("c", "three")];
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
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [M("a", "1"), M("b", "2"), M("c", "3"), M("d", "4"), M("e", "5")], systemText: "SYS", nowMs: 1000 });
        // fold: b..d replaced by one summary row
        const folded = [M("a", "1"), M("acp_summary_9", "…", "assistant"), M("e", "5")];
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
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [M("a", "1"), M("b", "2", "assistant"), M("c", "3")], systemText: "SYS", nowMs: 1000 });
        const bTurn1Bytes = view.find((r) => r.msgid === "b")!.bytes;
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [M("a", "1"), M("b", "2-edited", "assistant"), M("c", "3")], systemText: "SYS", nowMs: 2000 });
        const rows = H.db.prepare("SELECT row_type, msgid FROM egress_flow WHERE session_id = ? AND op_seq > 4").all(S) as { row_type: string; msgid: string | null }[];
        assert.equal(rows.length, 0, "the edit produced NO op — the row is frozen, not updated in place");
        const uCount = (H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(S) as { c: number }).c;
        assert.equal(uCount, 0, "no U row exists in the table");
        const b = egressStateView(H.db, S).find((r) => r.msgid === "b")!;
        assert.equal(b.bytes, bTurn1Bytes, `the frozen row keeps the turn-1 bytes exactly (got: ${b.bytes.slice(0, 120)})`);
        assert.ok(!b.bytes.includes("2-edited"), "the client's edited bytes never entered the ledger");
        // the next turn resending the same edited copy still records nothing —
        // the freeze is stable across turns (this is the proxy echo-drift shape)
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [M("a", "1"), M("b", "2-edited", "assistant"), M("c", "3")], systemText: "SYS", nowMs: 3000 });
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
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [M("a1", "the tool result", "tool")], systemText: "SYS", nowMs: 1000 });
        // The same scenario on an armed turn throws EgressIdentityFaultError
        // (#8098-2). Record-only must not brick the generic client (#8450):
        // the row syncs to the ledger identity and the re-mint is logged once.
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [M("a1", "a brand-new assistant message", "assistant")], systemText: "SYS", nowMs: 2000 });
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

test("record-only: freeze/diff pairing divergence on an idless key drops the stray U — fresh-row I survives the drop, U==0, converges (run3 vector, F2)", () => {
    const H = open();
    try {
        const S = "sess-u-drop";
        const store = H.store;
        // h_-root ids demote to msgid "" (server-issued identity, #8514) —
        // every non-tool row then shares ONE structural key (role is not part
        // of the key), the shape where the freeze's arrival-order cursor and
        // the diff's two-pass spine can diverge (run3: 17× in one lane).
        const textA = { id: "h_000000000000000a", role: "assistant", contentType: "text", text: "aaa" };
        const textB = { id: "h_000000000000000b", role: "assistant", contentType: "text", text: "bbb" };
        const toolCall = { id: "h_000000000000000c", role: "assistant", contentType: "tool-call", toolCallId: "tc1", text: "call-args" };
        // F2 (round-4 review): run3's REAL harm was legitimate I rows dying
        // with the batch — a fresh row riding the same batch as a dropped U.
        // A tool-call shape keeps its OWN structural key (tc:), so the text
        // group's freeze cursor pairing — and the divergence — reproduce
        // exactly as without it.
        const toolCall2 = { id: "h_000000000000000d", role: "assistant", contentType: "tool-call", toolCallId: "tc2", text: "call-args-2" };
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [textA, textB, toolCall], systemText: "SYS", nowMs: 1000 });
        assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "turn-1 rids: sys 0, textA 1, textB 2, tool 3");
        // The echo drops textB and moves the tool row ahead of the text rows:
        // PASS 1 pins the tool row to ledger index 3 (the global pointer jumps
        // past textA), so textA's byte-equal occurrence sits behind the
        // pointer; PASS 2 then steals textB's occurrence (its bytes are not in
        // unmatchedBytes) → a U op is born that the freeze never saw. The drop
        // must remove the U; the paired D and the rest of the batch survive
        // (the throw version of this guard killed the WHOLE batch → run3 lost
        // every user/tool I row after its first hit).
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [toolCall, textA, toolCall2], systemText: "SYS", nowMs: 2000 });
        const flow = H.db.prepare("SELECT row_type, rid, payload, bytes FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(S) as { row_type: string; rid: number | null; payload: string; bytes: string | null }[];
        const uRows = flow.filter((r) => r.row_type === "U");
        assert.equal(uRows.length, 0, "the stray U was dropped — no U row in the table (no-U contract)");
        const dRows = flow.filter((r) => r.row_type === "D");
        // F3 (round-4 review): the EXACT D{1,1} / D{2,2}+I shapes pinned below
        // are CURRENT-BEHAVIOR pins of the divergent pairing. The kernel fix
        // for the freeze/diff divergence (follow-up F1: PASS 2 must not match
        // a different-bytes occurrence when a byte-equal one exists in the
        // group) would legitimately change them — turn-2 becomes a true move
        // (D+I carrying the survivor's bytes) and still satisfies the
        // CONTRACT assertions: U==0 + batch survival + convergence.
        assert.equal(dRows.length, 1, "the batch survived: the paired D op was recorded");
        const d = JSON.parse(dRows[0]!.payload) as { start: number; end: number };
        assert.equal(d.start, 1);
        assert.equal(d.end, 1, "the D retires textA's original rid (the pairing artifact is visible, not hidden)");
        // F2: the fresh row riding the SAME batch as the dropped U — its I op
        // must survive the drop (run3's real harm: legitimate I rows died with
        // the whole batch when the tripwire threw).
        const iFresh = flow.find((r) => r.row_type === "I" && r.bytes !== null && r.bytes.includes("tc2"));
        assert.ok(iFresh, "the fresh tool row's I op survived alongside the dropped U (F2)");
        assert.equal(iFresh.rid, 4, "the fresh row took rid 4 (turn-1 used 0..3)");
        const state = egressStateView(H.db, S);
        assert.ok(state.some((r) => r.rid === 2 && r.bytes.includes("bbb")), "the ledger's surviving row is untouched");
        assert.ok(!state.some((r) => r.rid === 1), "the retired rid left the state");
        // The NEXT echo: the freeze rewrites textA's bytes to the ledger's
        // (the survivor keeps the server's byte identity), the diff retires
        // the stale occurrences as ONE D span, and re-enters BOTH the frozen
        // survivor and the tool row the pointer jump pushed past PASS 1 —
        // three ops, still no U, and the echo after that is silent again.
        // F3 (round-4 review): the exact span / rid numbers below pin the
        // CURRENT divergent pairing's churn; the F1 kernel fix would
        // legitimately reshape them (the contract is U==0 + batch survival
        // + convergence, which any correct pairing satisfies).
        const seqBefore = (H.db.prepare("SELECT COALESCE(MAX(op_seq),0) AS mx FROM egress_flow WHERE session_id = ?").get(S) as { mx: number }).mx;
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [toolCall, textA, toolCall2], systemText: "SYS", nowMs: 3000 });
        const newOps = H.db.prepare("SELECT row_type, rid, payload, bytes FROM egress_flow WHERE session_id = ? AND op_seq > ? ORDER BY op_seq").all(S, seqBefore) as { row_type: string; rid: number | null; payload: string; bytes: string | null }[];
        assert.equal(newOps.length, 3, "the repeated echo re-enters as D-span + frozen survivor + pushed-past tool row");
        assert.deepEqual(JSON.parse(newOps[0]!.payload), { start: 2, end: 4 }, "the stale occurrences retire in one D span");
        assert.equal(newOps[1]!.row_type, "I");
        assert.equal(newOps[1]!.rid, 5, "the frozen survivor re-enters under a fresh rid (4 went to toolCall2 in turn 2)");
        assert.ok(newOps[1]!.bytes!.includes("h_000000000000000b"), "the re-entered row carries the LEDGER's bytes (server identity wins)");
        assert.ok(!newOps[1]!.bytes!.includes("aaa"), "the survivor's own text never entered — the freeze held");
        assert.equal(newOps[2]!.row_type, "I", "the pushed-past tool row re-enters too");
        assert.ok(newOps[2]!.bytes!.includes("h_000000000000000d"), "its bytes are unchanged (same tool call, fresh rid)");
        // And then it goes quiet: the echo after re-entry is stable.
        const seq2 = (H.db.prepare("SELECT COALESCE(MAX(op_seq),0) AS mx FROM egress_flow WHERE session_id = ?").get(S) as { mx: number }).mx;
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [toolCall, textA, toolCall2], systemText: "SYS", nowMs: 4000 });
        const added = (H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND op_seq > ?").get(S, seq2) as { c: number }).c;
        assert.equal(added, 0, "the echo after re-entry is stable: zero ops");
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
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [M("a", "1"), M("b", "2", "assistant")], systemText: "SYS", nowMs: 1000 });
        // the prepare layer passes processedMessages (kernel view) — the
        // nudge is appended AFTER this seam by design, so it is structurally
        // absent; pin that the recorder's contract is the kernel view shape:
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [M("a", "1"), M("b", "2", "assistant")], systemText: "SYS", nowMs: 2000 });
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
        const t1 = [M("a", "one"), M("p1", "two", "assistant"), M("p2", "three")];
        let view = recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined, conversation: t1, systemText: "SYS", nowMs: 1000,
            refMap: { byRaw: { a: "m00002", p1: "BLOCKED", p2: "BLOCKED" } },
        });
        assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "system sentinel 0 + three messages = rids 1..3, dense, no citations");
        // turn 2: a fresh reply is appended — it takes the next rid (5),
        // regardless of what the kernel ledger calls it
        const t2 = [M("a", "one"), M("p1", "two", "assistant"), M("p2", "three"), M("r", "four", "assistant")];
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
