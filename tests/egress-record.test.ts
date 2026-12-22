/**
 * Egress op-log RECORDING (seg 3, proposal discussions/7398, #6785 perf
 * work): shadow recording of the outbound conversation view as sparse ops.
 * Pinned contract:
 *   - buildEgressViewRows determinism (same inputs → same rows; content
 *     edit → bytes change only; system block row present);
 *   - turn 1 = one +I per row; turn 2 tail append = exactly ONE +I op;
 *   - the four upper-layer shapes produce the expected op batches
 *     (append / nudge-excluded / fold = -D + +I summary / edit = FAULT:
 *     a full-conversation rewrite of an accepted rid throws at prepare time
 *     — 2026-12-22 owner ruling: full-mode duplicate writes must fault early);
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
import { EGRESS_SYSTEM_MSGID, EgressInvariantFaultError, buildEgressViewRows, recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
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
// [rid-only ruling 2026-12-18] production's stampEgressCitations mints a
// leading acp citation tag carrying the row's rid (the row's IDENTITY under
// rid-only diff). These tests call recordEgressTurn directly, bypassing that
// stamping — so to exercise the real rid-binding path (rather than the
// untagged churn path) the rows are tagged here with the rid the diff will
// assign them positionally on turn 1 (system=0, then 1,2,3… in order).
const TAG = (rid: number, tokens = 177) => `\x3cacp dir="req" tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;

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

test("buildEgressViewRows: a carrier carrying ledgerSeq gets its rid from it (#9004)", () => {
  const withSeq = { id: "acp_summary_b1", role: "system" as const, contentType: "text" as const, text: "[Compressed conversation section] kept", ledgerSeq: 5 };
  const noSeq = { id: "acp_summary_b2", role: "system" as const, contentType: "text" as const, text: "[Compressed conversation section] old" };
  const rows = buildEgressViewRows([withSeq, noSeq], undefined);
  const byId = new Map(rows.map((r) => [r.msgid, r]));
  assert.equal(byId.get("acp_summary_b1")!.rid, 5, "ledgerSeq → rid (binds by rid, no msgid)");
  assert.equal(byId.get("acp_summary_b2")!.rid, undefined, "no ledgerSeq → no rid (a legacy block books fresh on its first record)");
  assert.equal(byId.get("acp_summary_b1")!.type, "acp_summary");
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
        const t1 = [M("a", TAG(1) + "one"), M("b", TAG(2) + "two", "assistant")];
        let view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: t1, systemText: "SYS", nowMs: 1000 });
        assert.equal(view.length, 3);
        let rows = H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?").get(S) as { c: number };
        assert.equal(rows.c, 3, "flow has one +I row per view row");
        assert.equal(view.every((r) => typeof r.rid === "number" && r.rid >= 0), true, "every row carries its rid (the sole number; the system row is sentinel 0)");

        const t2 = [t1[0], t1[1], M("c", TAG(3) + "three")];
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
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [M("a", TAG(1) + "1"), M("b", TAG(2) + "2"), M("c", TAG(3) + "3"), M("d", TAG(4) + "4"), M("e", TAG(5) + "5")], systemText: "SYS", nowMs: 1000 });
        // fold: b..d replaced by one summary row
        const folded = [M("a", TAG(1) + "1"), M("acp_summary_9", "…", "assistant"), M("e", TAG(5) + "5")];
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
        view = recordEgressTurn({ store: spy, sessionId: S, prev: view, conversation: folded, systemText: "SYS", nowMs: 2000, fold: true });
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

test("recording: content edit of one row on the FULL record path faults (owner ruling 2026-12-22: a full-conversation rewrite of an accepted rid is a full-mode bug — the 2026-12-18 write-the-U ruling is superseded on this lane)", () => {
    const H = open();
    try {
        const S = "sess-r3";
        const store = H.store;
        const view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [M("a", TAG(1) + "1"), M("b", TAG(2) + "2", "assistant"), M("c", TAG(3) + "3")], systemText: "SYS", nowMs: 1000 });
        // turn 2 edits row b's bytes. b carries TAG(2) so it binds to itself by rid;
        // the bytes differ, so the diff emits a U — and under the 2026-12-22 owner
        // ruling that U FAULTS at prepare time: a full (non-incremental) record
        // rewriting an accepted (frozen) rid is a full-mode bug, caught early.
        assert.throws(
            () => recordEgressTurn({ store, sessionId: S, prev: view, conversation: [M("a", TAG(1) + "1"), M("b", TAG(2) + "2-edited", "assistant"), M("c", TAG(3) + "3")], systemText: "SYS", nowMs: 2000 }),
            (err: unknown) => err instanceof EgressInvariantFaultError && /unauthorized update on ledger row rid 2/.test(err.message),
        );
        // the rejected rewrite leaves the ledger frozen: no U row was written
        // and row b keeps its accepted bytes.
        const uRows = H.db.prepare("SELECT rid, bytes FROM egress_flow WHERE session_id = ? AND row_type = 'U'").all(S) as { rid: number | null; bytes: string | null }[];
        assert.equal(uRows.length, 0, "the rejected rewrite wrote no U row");
        const bRow = H.db.prepare("SELECT bytes FROM egress_flow WHERE session_id = ? AND row_type = 'I' AND rid = 2 ORDER BY op_seq LIMIT 1").get(S) as { bytes: string };
        assert.ok(!bRow.bytes.includes("2-edited"), "row b keeps its accepted bytes — the edit never reached the ledger");
    } finally {
        close(H);
    }
});

test("record-only: wire id re-minted onto a different (role,type) → fresh I under rid-only, no D (#8908)", () => {
    const H = open();
    try {
        const S = "sess-remint-ro";
        const store = H.store;
        const view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [M("a1", "the tool result", "tool")], systemText: "SYS", nowMs: 1000 });
        // rid-only: an untagged row carries no rid identity, so a re-minted copy does
        // not bind to the old row — it enters as a fresh I. #8908 retired the
        // normal-path D: the old row is LEFT in the append-only flow (no D) and the
        // new copy enters as I. (The armed twin still 400s via the restored U check.)
        recordEgressTurn({ store, sessionId: S, prev: view, conversation: [M("a1", "a brand-new assistant message", "assistant")], systemText: "SYS", nowMs: 2000 });
        const uCount = (H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(S) as { c: number }).c;
        assert.equal(uCount, 0, "no U row — the re-mint enters fresh instead of updating");
        const dCount = (H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'D'").get(S) as { c: number }).c;
        assert.equal(dCount, 0, "no D — #8908 retired the normal-path D; the re-mint enters as a fresh I and the old row stays in the append-only flow");
    } finally {
        close(H);
    }
});

test("record-only: identity-less (\"\") rows carry no rid identity → a resend enters fresh I, no D (#8908)", () => {
    const H = open();
    try {
        const S = "sess-u-drop";
        const store = H.store;
        // "" ids (#8949: the codec mints no identity on the egress plane) demote
        // to msgid "" (server-issued identity, #8514/#8781) and carry no rid tag —
        // under rid-only they have no row identity, so even a resend of identical
        // bytes enters as a fresh I. #8908 retired the normal-path D: the old rows
        // are LEFT in the append-only flow (no D) and the resend enters as I.
        // (#8949: the codec mints "", never an h_ content hash, on the egress
        // plane — the empty marker is the production idless identity.)
        const textA = { id: "", role: "assistant", contentType: "text", text: "aaa" };
        const textB = { id: "", role: "assistant", contentType: "text", text: "bbb" };
        const view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [textA, textB], systemText: "SYS", nowMs: 1000 });
        recordEgressTurn({ store, sessionId: S, prev: view, conversation: [textA, textB], systemText: "SYS", nowMs: 2000 });
        const uCount = (H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(S) as { c: number }).c;
        assert.equal(uCount, 0, "no U — idless rows enter fresh, they do not update");
        const dCount = (H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'D'").get(S) as { c: number }).c;
        assert.equal(dCount, 0, "no D — #8908 retired the normal-path D; the resend enters as a fresh I and the old rows stay in the append-only flow");
    } finally {
        close(H);
    }
});
test("recording: nudge-shaped churn is EXCLUDED (ephemeral rows never recorded)", () => {
    const H = open();
    try {
        const S = "sess-r4";
        const store = H.store;
        let view = recordEgressTurn({ store, sessionId: S, prev: undefined, conversation: [M("a", TAG(1) + "1"), M("b", TAG(2) + "2", "assistant")], systemText: "SYS", nowMs: 1000 });
        // the prepare layer passes processedMessages (kernel view) — the
        // nudge is appended AFTER this seam by design, so it is structurally
        // absent; pin that the recorder's contract is the kernel view shape:
        view = recordEgressTurn({ store, sessionId: S, prev: view, conversation: [M("a", TAG(1) + "1"), M("b", TAG(2) + "2", "assistant")], systemText: "SYS", nowMs: 2000 });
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
        const t1 = [M("a", TAG(1) + "one"), M("p1", TAG(2) + "two", "assistant"), M("p2", TAG(3) + "three")];
        let view = recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined, conversation: t1, systemText: "SYS", nowMs: 1000,
            refMap: { byRaw: { a: "m00002", p1: "BLOCKED", p2: "BLOCKED" } },
        });
        assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "system sentinel 0 + three messages = rids 1..3, dense, no citations");
        // turn 2: a fresh reply is appended — it takes the next rid (5),
        // regardless of what the kernel ledger calls it
        const t2 = [M("a", TAG(1) + "one"), M("p1", TAG(2) + "two", "assistant"), M("p2", TAG(3) + "three"), M("r", TAG(4) + "four", "assistant")];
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
