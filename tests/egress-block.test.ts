/**
 * #7577: egress block flow/state — the block canonical history + materialized
 * live view (7773: the B base row is retired; reap = a D row carrying the
 * terminal snapshot; the state row is physically deleted).
 * Tests pin the CONTRACT:
 *   - materialized-view determinism: the live view is a DIRECT read
 *     (ORDER BY pos) — same op sequence → same block set, always (#9143:
 *     the load path reads the materialized table, never the ledger);
 *   - the three row types (I born, U state-change, D terminal with a full
 *     final snapshot) and their payload shapes;
 *   - point fork: 4-table copy preserves op_seq/rid, child inherits
 *     parent number space;
 *   - reap semantics: terminal D row (snapshot reaped=true) + physical state
 *     delete, instead of an UPDATE or an UPDATE-with-reaped-flag;
 *   - diffBlockSet: I for new, U for changed, D for live→gone.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    egressBlockAppend,
    egressBlockAppendBody,
    egressBlockView,
    egressForkAtOpSeq,
    diffBlockSet,
    serializeKstateResidual,
    EgressBlockCorruptError,
    type EgressBlockOp,
    type EgressBlockSnapshot,
} from "../src/storage/egress-block.ts";
import { egressAppendTurn, egressStateRead, egressStateView, egressResolveForkOpSeq, EgressStateCorruptError } from "../src/storage/egress-state.ts";
import type { CompressionBlock } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-block-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-block-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    return { db, dir };
}

function close(h: Harness): void {
    h.db.close();
    try {
        fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch { /* leaked temp dir on a Windows runner is harmless */ }
}

const snap = (over: Partial<EgressBlockSnapshot> = {}): EgressBlockSnapshot => ({
    tier: 1,
    coveredRanges: [{ start: 1, end: 5 }],
    supersedesBlockId: null,
    active: true,
    reaped: false,
    one: JSON.stringify({ text: "one-line summary", count: 3 }),
    full: JSON.stringify({ text: "full block content", count: 5 }),
    ...over,
});

function sysI(rid: number, bytes: string) {
    return { type: "I" as const, rid, msgid: rid === 0 ? "egress-system" : `m${rid}`, after: rid === 0 ? null : rid - 1, tokens: 1, typeTag: "text", bytes };
}

test("materialized view: I/U op sequence → same block set, deterministic", () => {
    const H = open();
    try {
        const S = "sess-1";
        egressBlockAppend(H.db, S, [
            { type: "I", blockId: "b1", snapshot: snap() },
            { type: "I", blockId: "b2", snapshot: snap({ tier: 2, coveredRanges: [{ start: 6, end: 10 }] }) },
        ], null, 1_000);
        // #9143: the live view is a DIRECT read of the materialized table —
        // no replay anywhere on the load path.
        const v1 = egressBlockView(H.db, S);
        assert.equal(v1.size, 2);
        assert.equal(v1.get("b1")!.active, true);
        egressBlockAppend(H.db, S, [
            { type: "U", blockId: "b1", snapshot: snap({ active: false, supersedesBlockId: "b2" }) },
        ], null, 2_000);
        // the U edited the state row IN PLACE — the next direct read sees it
        const v2 = egressBlockView(H.db, S);
        assert.equal(v2.size, 2);
        assert.equal(v2.get("b1")!.active, false);
        assert.equal(v2.get("b1")!.supersedesBlockId, "b2");
        assert.equal(v2.get("b2")!.active, true);
    } finally { close(H); }
});

test("reap = terminal D row with the full final snapshot; the state row is physically deleted (7773)", () => {
    const H = open();
    try {
        const S = "sess-1";
        egressBlockAppend(H.db, S, [
            { type: "I", blockId: "b1", snapshot: snap() },
            { type: "I", blockId: "b2", snapshot: snap({ tier: 2 }) },
        ], null, 1_000);
        // reap b1: the D row carries the terminal snapshot (reaped=true);
        // the D physically deletes the state row (#7773)
        egressBlockAppend(H.db, S, [
            { type: "D", blockId: "b1", snapshot: snap({ reaped: true, active: false }) },
        ], null, 2_000);
        // the live view loses the block — it is deleted, not flagged
        const after = egressBlockView(H.db, S);
        assert.equal(after.size, 1);
        assert.equal(after.has("b1"), false);
        assert.equal(after.get("b2")!.active, true);
        // the flow keeps both rows (append-only): I@1, I@2, D@3
        const rows = H.db.prepare("SELECT row_type FROM egress_block_flow WHERE session_id = ? ORDER BY op_seq").all(S) as { row_type: string }[];
        assert.deepEqual(rows.map((r) => r.row_type), ["I", "I", "D"]);
        // the D row's payload carries the terminal snapshot
        const dRow = H.db.prepare("SELECT block_id, payload FROM egress_block_flow WHERE session_id = ? AND row_type = 'D'").get(S) as { block_id: string; payload: string };
        const parsed = JSON.parse(dRow.payload);
        assert.equal(dRow.block_id, "b1");
        assert.equal(parsed.reaped, true);
        assert.equal(parsed.tier, 1, "the D row's payload carries the full final snapshot, not a marker");
    } finally { close(H); }
});

test("point fork: the block set aligns to the FLOW watermark via flow_op_seq (dual clocks)", () => {
    const H = open();
    try {
        const P = "parent";
        // flow point 1
        egressAppendTurn(H.db, P, [
            { type: "I", rid: 1, msgid: "m00001", after: null, tokens: 3, typeTag: "text", bytes: "a" },
        ], 1_000, { baseSeq: 0 });
        // block born — its flow_op_seq pointer is 1 (flow's MAX at write time)
        egressBlockAppend(H.db, P, [
            { type: "I", blockId: "b1", snapshot: snap() },
        ], null, 1_500);
        // flow point 2
        egressAppendTurn(H.db, P, [
            { type: "I", rid: 2, msgid: "m00002", after: 1, tokens: 4, typeTag: "text", bytes: "b" },
        ], 2_000, { baseSeq: 1 });
        // block updated at flow point 2
        egressBlockAppend(H.db, P, [
            { type: "U", blockId: "b1", snapshot: snap({ active: false }) },
        ], null, 2_500);
        // pointer sanity: I row → 1, U row → 2
        const ptrs = H.db.prepare("SELECT row_type, flow_op_seq FROM egress_block_flow WHERE session_id = ? ORDER BY op_seq").all(P) as { row_type: string; flow_op_seq: number }[];
        assert.deepEqual(ptrs.map((r) => [r.row_type, r.flow_op_seq]), [["I", 1], ["U", 2]]);
        // #9355: a point fork cuts the ledger at the fork-point op_seq watermark
        // (the anchor message's BIRTH I-op) instead of copying the parent's
        // post-branch tail (pure insert...select + replay). The block set aligns
        // via flow_op_seq (dual clocks): only the I row (flow_op_seq 1 <= W) is
        // copied, the U row (flow_op_seq 2 > W, the parent's post-branch edit) is not.
        const wChild = egressResolveForkOpSeq(H.db, P, { rid: 1 })!;
        egressForkAtOpSeq(H.db, P, "child", wChild);
        assert.deepEqual(
            H.db.prepare("SELECT rid FROM egress_flow WHERE session_id = ? ORDER BY rid").all("child").map((r) => (r as { rid: number }).rid),
            [1],
            "the point-fork child's flow is the prefix up to the watermark",
        );
        assert.equal(egressBlockView(H.db, "child").get("b1")!.active, true, "the child inherits the block's birth state, not the parent's post-branch edit");
        // fork-to-now (watermark=null) -> includes the parent's post-branch U edit.
        egressForkAtOpSeq(H.db, P, "child2", null);
        assert.equal(egressBlockView(H.db, "child2").get("b1")!.active, false);
        // the child's block clock is ITS OWN: after a fork-to-now it appends
        // independently of the parent's block clock position.
        egressBlockAppend(H.db, "child2", [
            { type: "I", blockId: "b2", snapshot: snap({ tier: 2 }) },
        ], null, 3_000);
        assert.equal(egressBlockView(H.db, "child2").size, 2);
    } finally { close(H); }
});

test("#9355: a U edit on a PREFIX row recorded AFTER post-branch rows must not leak the tail — the cut is by op_seq watermark (the anchor's BIRTH I-op), never the anchor's last write", () => {
    const H = open();
    try {
        const P = "b1-parent";
        // sys(rid0)@op1, a(rid1)@op2, b(rid2)@op3 — the prefix up to the fork point.
        egressAppendTurn(H.db, P, [
            { type: "I", rid: 0, msgid: "egress-system", after: null, tokens: 1, typeTag: "system", bytes: "sys" },
            { type: "I", rid: 1, msgid: "m1", after: 0, tokens: 2, typeTag: "text", bytes: "a" },
            { type: "I", rid: 2, msgid: "m2", after: 1, tokens: 3, typeTag: "text", bytes: "b" },
        ], 1_000, { baseSeq: 0 });
        // post-branch tail: c(rid3)@op4, d(rid4)@op5.
        egressAppendTurn(H.db, P, [
            { type: "I", rid: 3, msgid: "m3", after: 2, tokens: 4, typeTag: "text", bytes: "c" },
            { type: "I", rid: 4, msgid: "m4", after: 3, tokens: 5, typeTag: "text", bytes: "d" },
        ], 2_000, { baseSeq: 3 });
        // A U edit on prefix row b (rid2) lands at op6 — AFTER the tail rows. The
        // anchor's BIRTH op_seq (3) is the watermark, so flow <= 3 = [sys, a, b] and
        // the tail (c, d) plus b's late edit are all excluded. (Anchoring on the
        // anchor's LAST write — MAX(op_seq WHERE rid=2)=6 — would inflate the
        // watermark past the tail and leak rid 3,4 into the child: the #9302
        // review-B1 shape. Birth is the clean historical point.)
        egressAppendTurn(H.db, P, [
            { type: "U", rid: 2, bytes: "b-edited" },
        ], 3_000, { baseSeq: 5 });
        const parentFlowMax = (H.db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS m FROM egress_flow WHERE session_id = ?").get(P) as { m: number }).m;
        assert.ok(parentFlowMax > 3, "the U edit must land above the anchor's birth for this to be a real interleave");
        const w = egressResolveForkOpSeq(H.db, P, { rid: 2 })!;
        assert.equal(w, 3, "the anchor's birth I-op is the watermark, not its late U edit at op6");
        egressForkAtOpSeq(H.db, P, "b1-child", w);
        const childRids = H.db.prepare("SELECT rid FROM egress_state WHERE session_id = ? ORDER BY rid").all("b1-child").map((r) => (r as { rid: number }).rid);
        assert.deepEqual(childRids, [0, 1, 2], "the child must NOT leak the post-branch tail (rid 3,4) despite the U on rid2 landing after them");
        // the child's served view is the prefix as of the anchor's birth; b's late
        // edit (op6) is a post-fork-point event and is excluded (op_seq trade-off:
        // birth is clean, the late edit belongs to the parent's later history).
        const childView = egressStateView(H.db, "b1-child");
        assert.deepEqual(childView.map((r) => r.rid), [0, 1, 2]);
        assert.equal(childView[2]!.bytes, "b", "the anchor is reproduced as of its birth; its late U edit is excluded");
        assert.doesNotThrow(() => egressStateRead(H.db, "b1-child"), "the child's state passes the twin invariant");
    } finally { close(H); }
});

test("#9355 review sys_in: a U edit on the system row (rid 0) changes the typed sys_in column while the I op's payload keeps the BIRTH sysIn — the op_seq fork replays the U so the child SERVES the current sys_in, and the verbatim-copied flow preserves the birth payload", () => {
    const H = open();
    try {
        const P = "sysin-parent";
        // The system row (rid 0) is born with the client's RAW system text "SYS_OLD"
        // (payload.sysIn = birth). A mid-session system change re-stamps the typed sys_in
        // column to "SYS_NEW" via a U op — the payload column keeps the BIRTH value
        // (the current-vs-birth split, #8949 for role, same shape for sys_in).
        egressAppendTurn(H.db, P, [
            { type: "I", rid: 0, msgid: "egress-system", after: null, tokens: 1, typeTag: "system", bytes: "assembled-out", sysIn: "SYS_OLD" },
            { type: "I", rid: 1, msgid: "m1", after: 0, tokens: 2, typeTag: "text", bytes: "a" },
        ], 1_000, { baseSeq: 0 });
        egressAppendTurn(H.db, P, [
            { type: "U", rid: 0, bytes: "assembled-out", sysIn: "SYS_NEW" },
        ], 2_000, { baseSeq: 2 });
        // the parent state row carries CURRENT sys_in; its payload preserves BIRTH.
        const pState = H.db.prepare("SELECT sys_in, payload FROM egress_state WHERE session_id = ? AND rid = 0").get(P) as { sys_in: string; payload: string };
        assert.equal(pState.sys_in, "SYS_NEW", "the U edit updated the typed sys_in column");
        assert.equal(JSON.parse(pState.payload).sysIn, "SYS_OLD", "the payload column preserves the BIRTH sysIn");
        // #9355: fork at the op_seq watermark that includes the system U edit -
        // the child's state is rebuilt by replay, so the SERVED sys_in column is
        // the parent's CURRENT value (SYS_NEW), while the verbatim-copied I op's
        // payload keeps the BIRTH sysIn (#8949 current-vs-birth split: the serving
        // path egressSystemInput reads the column; the ledger payload is history).
        const wSys = (H.db.prepare("SELECT op_seq AS m FROM egress_flow WHERE session_id = ? AND row_type = 'U' AND rid = 0").get(P) as { m: number }).m;
        egressForkAtOpSeq(H.db, P, "sysin-child", wSys);
        const cState = H.db.prepare("SELECT sys_in, payload FROM egress_state WHERE session_id = ? AND rid = 0").get("sysin-child") as { sys_in: string; payload: string };
        assert.equal(cState.sys_in, "SYS_NEW", "the child's served sys_in is the PARENT'S CURRENT value (replay applied the system U), not the stale birth one");
        assert.equal(JSON.parse(cState.payload).sysIn, "SYS_OLD", "the verbatim-copied I op's payload keeps the BIRTH sysIn (the ledger is history; the served column is current)");
    } finally { close(H); }
});

test("#9355: a ghost conversation rid (numeric but absent from the parent ledger) resolves to null — the fork route fails loud 409 FORK_POINT_STALE, never silently repositions (rule 0)", () => {
    const H = open();
    try {
        const P = "ghost-parent";
        egressAppendTurn(H.db, P, [
            { type: "I", rid: 0, msgid: "egress-system", after: null, tokens: 1, typeTag: "system", bytes: "sys" },
            { type: "I", rid: 1, msgid: "m1", after: 0, tokens: 2, typeTag: "text", bytes: "a" },
        ], 1_000, { baseSeq: 0 });
        // rid 99 is a phantom ledgerSeq (a degenerate/corrupt parent or a fallback
        // source emitting a numeric rid the ledger never recorded). The anchor
        // resolution returns null (no I-op for that rid), so the fork route fails
        // loud (409 FORK_POINT_STALE) instead of silently forking at a wrong
        // position. (The membership-completeness assertion that guarded this at the
        // storage layer is gone - op_seq fork copies a contiguous prefix, so there
        // is no rid set to validate; the resolution layer is the single gate.)
        assert.equal(egressResolveForkOpSeq(H.db, P, { rid: 99 }), null, "a ghost rid has no I-op - resolution returns null");
        assert.equal(egressResolveForkOpSeq(H.db, P, { rid: 1 }), 2, "a real rid resolves to its birth I-op op_seq");
    } finally { close(H); }
});

test("#9355 review B: a fold gives its summary carrier a high rid at a low view position — the op_seq cut never drops the summary (it is in the contiguous prefix), and the child's state pos stays dense", () => {
    const H = open();
    try {
        const P = "fold-parent";
        // sys(rid0) + m1..m5(rid1..5).
        egressAppendTurn(H.db, P, [
            { type: "I", rid: 0, msgid: "egress-system", after: null, tokens: 1, typeTag: "system", bytes: "sys" },
            { type: "I", rid: 1, msgid: "m1", after: 0, tokens: 2, typeTag: "text", bytes: "m1" },
            { type: "I", rid: 2, msgid: "m2", after: 1, tokens: 2, typeTag: "text", bytes: "m2" },
            { type: "I", rid: 3, msgid: "m3", after: 2, tokens: 2, typeTag: "text", bytes: "m3" },
            { type: "I", rid: 4, msgid: "m4", after: 3, tokens: 2, typeTag: "text", bytes: "m4" },
            { type: "I", rid: 5, msgid: "m5", after: 4, tokens: 2, typeTag: "text", bytes: "m5" },
        ], 1_000, { baseSeq: 0 });
        // A compression fold: retire m1,m2 (rid1-2) and insert the summary carrier with a
        // FRESH high rid (6) anchored at the FRONT (after:0). The summary now sits at a LOW
        // view position (pos1) with a HIGH rid — rid order has diverged from view order.
        // Parent view (pos order) = [sys(0), summary(6), m3(3), m4(4), m5(5)].
        egressAppendTurn(H.db, P, [
            { type: "D", start: 1, end: 2 },
            { type: "I", rid: 6, msgid: "acp_summary_b0", after: 0, tokens: 9, typeTag: "acp_summary", bytes: "SUMMARY" },
        ], 2_000, { baseSeq: 6 });
        // #9355: fork at the summary carrier's BIRTH op_seq. The contiguous
        // prefix flow <= W includes the fold's D (retiring m1,m2) and the summary
        // I, so the child's state is [sys, summary, m3, m4, m5] - the summary is
        // NOT dropped (an rid-range cut rid<=3 would have dropped the high-rid
        // summary and gapped pos), pos stays dense, and the twin invariant holds.
        const wFold = egressResolveForkOpSeq(H.db, P, { rid: 6 })!;
        assert.equal(wFold, 8, "the summary carrier's birth I-op is the watermark");
        egressForkAtOpSeq(H.db, P, "fold-child", wFold);
        const childRows = H.db.prepare("SELECT rid, pos, msgid FROM egress_state WHERE session_id = ? ORDER BY pos").all("fold-child") as { rid: number; pos: number; msgid: string }[];
        assert.deepEqual(childRows.map((r) => r.pos), [0, 1, 2, 3, 4], "the child's state pos must stay dense (no gap)");
        assert.deepEqual(childRows.map((r) => r.rid), [0, 6, 3, 4, 5], "the child keeps the system row, the fold summary (high rid, low pos), and the post-fold messages");
        assert.ok(childRows.some((r) => r.msgid === "acp_summary_b0"), "the fold summary carrier is NOT dropped by the cut");
        // The child's served view reads cleanly and passes the twin invariant.
        assert.deepEqual(egressStateView(H.db, "fold-child").map((r) => r.rid), [0, 6, 3, 4, 5]);
        assert.doesNotThrow(() => egressStateRead(H.db, "fold-child"));
    } finally { close(H); }
});

test("fork-to-now: the child inherits the parent's four tables verbatim (a)", () => {
    const H = open();
    try {
        const P = "parent-a";
        // two message turns (flow ops 1, 2)
        egressAppendTurn(H.db, P, [
            { type: "I", rid: 1, msgid: "m00001", after: null, tokens: 3, typeTag: "text", bytes: "hello" },
        ], 1_000, { baseSeq: 0 });
        egressAppendTurn(H.db, P, [
            { type: "I", rid: 2, msgid: "m00002", after: 1, tokens: 4, typeTag: "text", bytes: "there" },
        ], 2_000, { baseSeq: 1 });
        // a block birth (block op 1 on the block's OWN clock; flow_op_seq 2)
        egressBlockAppend(H.db, P, [{ type: "I", blockId: "blk_1", snapshot: snap() }], null, 3_000);
        // a fold: delete both messages → compaction in the same write
        egressAppendTurn(H.db, P, [
            { type: "D", start: 1, end: 2 },
        ], 4_000, { baseSeq: 2 });

        // The FLOW clock is the reference clock for fork watermarks (dual
        // clocks) — the block table's own op_seq space is self-contained.
        const parentMax = (H.db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS m FROM egress_flow WHERE session_id = ?").get(P) as { m: number }).m;
        const C = "child-a";
        // #9355: fork-to-now is watermark=null (whole-table verbatim copy). The
        // parent's fold retired every state row, so a point cut would have nothing
        // live to copy - fork-to-now copies the four tables byte-identically.
        egressForkAtOpSeq(H.db, P, C, null);

        // every one of the four tables is byte-identical to the parent's
        for (const [table, cols] of [
            ["egress_flow", "op_seq, row_type, rid, msgid, payload, bytes, created_at"],
            ["egress_block_flow", "op_seq, flow_op_seq, row_type, block_id, payload, created_at"],
            ["egress_state", "rid, msgid, pos, tokens, type, role, ts, sys_in, bytes, created_at"],
            ["egress_block_state", "block_id, pos, op_seq, flow_op_seq, payload, created_at"],
        ] as const) {
            const q = (id: string) => H.db.prepare(`SELECT ${cols} FROM ${table} WHERE session_id = ? ORDER BY 1, 2`).all(id);
            assert.deepEqual(q(C), q(P));
        }
        // the child continues the FLOW clock past the parent's high water
        egressAppendTurn(H.db, C, [
            { type: "I", rid: 3, msgid: "m00009", after: null, tokens: 2, typeTag: "text", bytes: "after fork" },
        ], 9_000, { baseSeq: parentMax });
        const childMax = (H.db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS m FROM egress_flow WHERE session_id = ?").get(C) as { m: number }).m;
        assert.equal(childMax, parentMax + 1);
        assert.equal(egressBlockView(H.db, C).get("blk_1")!.active, true);

        // #9355: a point fork CUTS the ledger at the fork-point op_seq watermark
        // (pure insert...select + replay). P2 below exercises a point fork
        // (child-a-point) against fork-to-now (C3).
        const P2 = "parent-a2";
        egressAppendTurn(H.db, P2, [
            { type: "I", rid: 1, msgid: "m00001", after: null, tokens: 3, typeTag: "text", bytes: "hello" },
        ], 1_000, { baseSeq: 0 });
        egressAppendTurn(H.db, P2, [
            { type: "I", rid: 2, msgid: "m00002", after: 1, tokens: 4, typeTag: "text", bytes: "there" },
        ], 2_000, { baseSeq: 1 });
        // blk_1's flow_op_seq pointer is 2 - it "exists at flow point 2"
        egressBlockAppend(H.db, P2, [{ type: "I", blockId: "blk_1", snapshot: snap() }], null, 3_000);
        // #9355: a point fork at the anchor's BIRTH op_seq (rid 1 < the parent's
        // last message) cuts at the fork point - the child's flow is the prefix
        // [rid 1], and blk_1 (flow_op_seq 2 > W, the parent's post-branch block)
        // is not copied.
        const wPoint = egressResolveForkOpSeq(H.db, P2, { rid: 1 })!;
        egressForkAtOpSeq(H.db, P2, "child-a-point", wPoint);
        assert.deepEqual(
            H.db.prepare("SELECT rid FROM egress_flow WHERE session_id = ? ORDER BY rid").all("child-a-point").map((r) => (r as { rid: number }).rid),
            [1],
        );
        assert.equal((H.db.prepare("SELECT COUNT(*) AS c FROM egress_block_flow WHERE session_id = ?").get("child-a-point") as { c: number }).c, 0);
        // ... while fork-to-now (watermark=null) still copies the block row.
        const C3 = "child-a-point2";
        egressForkAtOpSeq(H.db, P2, C3, null);
        assert.equal((H.db.prepare("SELECT COUNT(*) AS c FROM egress_block_flow WHERE session_id = ?").get(C3) as { c: number }).c, 1);
    } finally { close(H); }
});

test("interleave regression (the review-critical bug): flow stays DENSE when message and block ops alternate", () => {
    const H = open();
    try {
        const S = "sess-interleave";
        // turn 1: two messages
        egressAppendTurn(H.db, S, [
            { type: "I", rid: 1, msgid: "m00001", after: null, tokens: 3, typeTag: "text", bytes: "a" },
            { type: "I", rid: 2, msgid: "m00002", after: 1, tokens: 4, typeTag: "text", bytes: "b" },
        ], 1_000, { baseSeq: 0 });
        // a fold turn lands a block at SAVE time (production write order:
        // message rows at prepare, block rows at save)
        egressBlockAppend(H.db, S, [{ type: "I", blockId: "blk_1", snapshot: snap() }], null, 1_500);
        // turn 2: a NEW message after the block rows — under the OLD shared
        // clock this row would have landed at op 4 (block took op 3), and
        // applyOps' density check (`op_seq === prevSeq + 1`) threw "jumps
        // from 2 to 4" on every subsequent egress read.
        egressAppendTurn(H.db, S, [
            { type: "I", rid: 3, msgid: "m00003", after: 2, tokens: 5, typeTag: "text", bytes: "c" },
        ], 2_000, { baseSeq: 2 });
        // ALL egress reads must work on the interleaved session — this is
        // exactly what broke in production (read threw, recoverEgressBase
        // truncated the just-written row every turn, the log froze).
        const view = egressStateView(H.db, S);
        assert.deepEqual(view.map((r) => r.msgid), ["m00001", "m00002", "m00003"]);
        // the flow table itself is dense: 1,2,3 — the block rows never
        // consumed a flow number
        const seqs = (H.db.prepare("SELECT op_seq FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(S) as { op_seq: number }[]).map((r) => r.op_seq);
        assert.deepEqual(seqs, [1, 2, 3]);
        // the block table numbered ITSELF: its own op 1, flow pointer 2
        const blk = H.db.prepare("SELECT op_seq, flow_op_seq FROM egress_block_flow WHERE session_id = ?").get(S) as { op_seq: number; flow_op_seq: number };
        assert.equal(blk.op_seq, 1);
        assert.equal(blk.flow_op_seq, 2);
    } finally { close(H); }
});

test("corrupt: the read path catches a missing flow twin and a state pos gap", () => {
    // #9143: the load reads the MATERIALIZED table, so the corruption the
    // read path must catch lives in the state table and in the state↔flow
    // link — not in a replayed flow prefix.
    const H = open();
    try {
        const S = "sess-block-twin";
        for (const [blockId, tier] of [["b1", 1], ["b2", 2], ["b3", 3]] as const) {
            egressBlockAppend(H.db, S, [
                { type: "I", blockId, snapshot: snap({ tier }) },
            ], null, 1_000 * tier);
        }
        // delete b2's I row in the flow → its state row has NO I twin:
        // the direct read fails loud (the twin check), never serves a
        // state row the ledger cannot vouch for.
        H.db.prepare("DELETE FROM egress_block_flow WHERE session_id = ? AND op_seq = 2").run(S);
        // NOTE: the twin check only fires on a COLD read — the verification
        // read inside egressBlockAppendBody runs BEFORE the write, so the
        // cache lags the tampering by exactly this one batch. A future
        // post-write view read would warm the cache and mask flow-only
        // corruption (this test would then fail loudly — by design).
        assert.throws(() => egressBlockView(H.db, S), EgressBlockCorruptError);
    } finally { close(H); }
    // a gap in the state table's OWN pos sequence (dense by construction)
    const H2 = open();
    try {
        const S = "sess-block-pos";
        for (const [blockId, tier] of [["b1", 1], ["b2", 2], ["b3", 3]] as const) {
            egressBlockAppend(H2.db, S, [
                { type: "I", blockId, snapshot: snap({ tier }) },
            ], null, 1_000 * tier);
        }
        H2.db.prepare("DELETE FROM egress_block_state WHERE session_id = ? AND pos = 1").run(S);
        assert.throws(() => egressBlockView(H2.db, S), EgressBlockCorruptError);
    } finally { close(H2); }
});

test("diffBlockSet: I for new, U for changed, D for live→gone (snapshot reaped=true)", () => {
    const prev = new Map<string, EgressBlockSnapshot>();
    const next = new Map<string, EgressBlockSnapshot>();
    prev.set("b1", snap());
    prev.set("b2", snap({ tier: 2 }));
    next.set("b1", snap({ active: false })); // changed
    next.set("b3", snap({ tier: 3 })); // new
    // b2 is gone (live→gone)
    const ops = diffBlockSet(prev, next);
    const byBlock = new Map(ops.map((o) => [o.blockId, o]));
    assert.equal(byBlock.get("b1")!.type, "U");
    assert.equal(byBlock.get("b1")!.snapshot.active, false);
    assert.equal(byBlock.get("b3")!.type, "I");
    assert.equal(byBlock.get("b2")!.type, "D");
    assert.equal(byBlock.get("b2")!.snapshot.reaped, true);
    assert.equal(byBlock.get("b2")!.snapshot.tier, 2, "the D snapshot is the full final state of the block");
});

test("diffBlockSet: a rewritten summary (same id and coverage) emits U", () => {
    const block = (summary: string, runId: string): CompressionBlock => ({
        blockId: "b1",
        runId,
        tier: 1,
        summary,
        directMessageIds: ["a", "b"],
        effectiveMessageIds: ["a", "b"],
        directBlockIds: [],
        compressedTokens: 20,
        createdAt: 1_000,
        survivedCount: 0,
        generation: "young",
        active: true,
    });
    const prev = new Map<string, EgressBlockSnapshot>([["b1", snap({
        summaryText: "first summary",
        runId: "run-1",
        effectiveMessageIds: ["a", "b"],
        block: block("first summary", "run-1"),
    })]]);
    const next = new Map<string, EgressBlockSnapshot>([["b1", snap({
        summaryText: "rewritten summary",
        runId: "run-2",
        effectiveMessageIds: ["a", "b"],
        block: block("rewritten summary", "run-2"),
    })]]);

    const ops = diffBlockSet(prev, next);
    assert.equal(ops.length, 1);
    assert.equal(ops[0]!.type, "U");
    assert.equal(ops[0]!.blockId, "b1");
    assert.equal(ops[0]!.snapshot.summaryText, "rewritten summary");
});

test("corrupt: duplicate I throws", () => {
    const H = open();
    try {
        const S = "sess-1";
        egressBlockAppend(H.db, S, [
            { type: "I", blockId: "b1", snapshot: snap() },
        ], null, 1_000);
        assert.throws(() => {
            egressBlockAppend(H.db, S, [
                { type: "I", blockId: "b1", snapshot: snap() },
            ], null, 2_000);
        }, EgressBlockCorruptError);
    } finally { close(H); }
});

test("corrupt: U on missing target throws", () => {
    const H = open();
    try {
        const S = "sess-1";
        assert.throws(() => {
            egressBlockAppend(H.db, S, [
                { type: "U", blockId: "b1", snapshot: snap() },
            ], null, 1_000);
        }, EgressBlockCorruptError);
    } finally { close(H); }
});

test("corrupt: D on missing target throws", () => {
    const H = open();
    try {
        const S = "sess-1";
        assert.throws(() => {
            egressBlockAppend(H.db, S, [
                { type: "D", blockId: "b1", snapshot: snap({ reaped: true }) },
            ], null, 1_000);
        }, EgressBlockCorruptError);
    } finally { close(H); }
});


test("#9151 follow-up: block-table kstate_json is a WRITE-ONLY historical snapshot — the full kernel residual is persisted (owner ruling: keep the column + write it, never read it back)", () => {
    const H = open();
    try {
        const S = "sess-kstate-snap";
        const ops: EgressBlockOp[] = [{ type: "I", blockId: "blk_a", snapshot: snap() }];
        const state = {
            viewLatches: { m1: { text: "latched" } },
            absorbed: { m2: { replacement: "x" } },
            stats: { turns: 3, calls: 1 },
            nudge: { atRefSeq: 5, atRawId: 2 },
            nextRuleId: 7,
        };
        const kstateJson = serializeKstateResidual(state as unknown as Parameters<typeof serializeKstateResidual>[0]);
        egressBlockAppend(H.db, S, ops, kstateJson, 1_000);
        // the snapshot landed on BOTH block tables, byte-identical to the residual
        const stateRow = H.db.prepare("SELECT kstate_json FROM egress_block_state WHERE session_id = ? AND block_id = ?").get(S, "blk_a") as { kstate_json: string } | undefined;
        const flowRow = H.db.prepare("SELECT kstate_json FROM egress_block_flow WHERE session_id = ? AND row_type = ?").get(S, "I") as { kstate_json: string } | undefined;
        assert.ok(stateRow, "egress_block_state row exists");
        assert.equal(stateRow!.kstate_json, kstateJson, "state-table snapshot == serialized residual");
        assert.ok(flowRow, "egress_block_flow row exists");
        assert.equal(flowRow!.kstate_json, kstateJson, "flow-table snapshot == serialized residual");
        // the residual captures BOTH the growth-set (retired) fields and the constants —
        // a historical snapshot can restore the kernel state of that era
        const parsed = JSON.parse(stateRow!.kstate_json);
        assert.ok("viewLatches" in parsed, "retired field viewLatches captured");
        assert.ok("absorbed" in parsed, "retired field absorbed captured");
        assert.equal(parsed.stats.turns, 3, "constant stats captured");
        assert.equal(parsed.nextRuleId, 7, "constant nextRuleId captured");
    } finally { close(H); }
});

test("#9355 review A/B2a: block-plane cut — same-turn block ops copied; post-fork block U excluded; a late prefix message U is also excluded (it is a post-fork-point event)", () => {
    const H = open();
    try {
        const P = "b2a";
        egressAppendTurn(H.db, P, [sysI(0, "sys"), sysI(1, "a"), sysI(2, "b")], 1_000, { baseSeq: 0 });
        egressBlockAppendBody(H.db, P, [
            { type: "I", blockId: "blkA", snapshot: snap({ full: JSON.stringify({ v: "A-t1" }) }) },
            { type: "I", blockId: "blkB", snapshot: snap({ full: JSON.stringify({ v: "B-t1" }) }) },
        ], null, 1_100);
        egressAppendTurn(H.db, P, [sysI(3, "c")], 2_000, { baseSeq: 3 });
        egressBlockAppendBody(H.db, P, [
            { type: "U", blockId: "blkA", snapshot: snap({ full: JSON.stringify({ v: "A-t2-postfork" }) }) },
        ], null, 2_100);
        // a LATE edit to a PREFIX message row (rid1) — prefix history, must be kept.
        egressAppendTurn(H.db, P, [{ type: "U", rid: 1, bytes: "a-edited" }], 3_000, { baseSeq: 4 });
        // fork after the 2nd message: prefix = [sys, a, b] (anchor b's birth).
        const wB2a = egressResolveForkOpSeq(H.db, P, { rid: 2 })!;
        egressForkAtOpSeq(H.db, P, "b2a-child", wB2a);
        const cv = egressBlockView(H.db, "b2a-child");
        assert.deepEqual([...cv.keys()].sort(), ["blkA", "blkB"], "both prefix blocks live in the child");
        assert.equal(JSON.parse(cv.get("blkA")!.full).v, "A-t1", "the post-fork block U edit is NOT in the child");
        const sv = egressStateRead(H.db, "b2a-child");
        assert.deepEqual(sv.map((r) => r.rid), [0, 1, 2], "message prefix intact");
        assert.equal(sv[1]!.bytes, "a", "the late prefix message U (a post-fork-point event) is excluded - op_seq birth is the clean cut");
        const pv = egressBlockView(H.db, P);
        assert.equal(JSON.parse(pv.get("blkA")!.full).v, "A-t2-postfork", "parent keeps its post-fork edit");
    } finally { close(H); }
});

test("#9302 review A/B2b: fold AT the fork point — block reap (D) honored; carrier block live; retired messages stay retired", () => {
    const H = open();
    try {
        const P = "b2b";
        egressAppendTurn(H.db, P, [sysI(0, "sys"), sysI(1, "a"), sysI(2, "b")], 1_000, { baseSeq: 0 });
        egressBlockAppendBody(H.db, P, [
            { type: "I", blockId: "blkOld", snapshot: snap({ full: JSON.stringify({ v: "old" }) }) },
        ], null, 1_100);
        egressAppendTurn(H.db, P, [
            { type: "D", start: 1, end: 2 },
            { type: "I", rid: 3, msgid: "acp_summary_carrier", after: 0, tokens: 9, typeTag: "summary", bytes: "summary-carrier" },
        ], 2_000, { baseSeq: 3 });
        egressBlockAppendBody(H.db, P, [
            { type: "D", blockId: "blkOld", snapshot: snap({ reaped: true, full: JSON.stringify({ v: "old" }) }) },
            { type: "I", blockId: "blkNew", snapshot: snap({ full: JSON.stringify({ v: "new" }) }) },
        ], null, 2_100);
        const wB2b = egressResolveForkOpSeq(H.db, P, { rid: 3 })!;
        egressForkAtOpSeq(H.db, P, "b2b-child", wB2b);
        const cv = egressBlockView(H.db, "b2b-child");
        assert.deepEqual([...cv.keys()], ["blkNew"], "reaped block stays reaped in the child; carrier block live");
        const sv = egressStateRead(H.db, "b2b-child");
        assert.deepEqual(sv.map((r) => r.rid), [0, 3], "fold survives the cut");
    } finally { close(H); }
});

test("#9302 review A/B2c: block-plane B1 — post-branch block ops excluded even when a late prefix message U inflates the flow op_seq", () => {
    const H = open();
    try {
        const P = "b2c";
        egressAppendTurn(H.db, P, [sysI(0, "sys"), sysI(1, "a")], 1_000, { baseSeq: 0 });
        egressBlockAppendBody(H.db, P, [
            { type: "I", blockId: "blkA", snapshot: snap({ full: JSON.stringify({ v: "A-t1" }) }) },
        ], null, 1_100);
        egressAppendTurn(H.db, P, [sysI(2, "b"), sysI(3, "c")], 2_000, { baseSeq: 2 });
        egressBlockAppendBody(H.db, P, [
            { type: "U", blockId: "blkA", snapshot: snap({ full: JSON.stringify({ v: "A-postfork" }) }) },
            { type: "I", blockId: "blkB", snapshot: snap({ full: JSON.stringify({ v: "B-postfork" }) }) },
        ], null, 2_100);
        // a LATE prefix U (rid1) inflates the flow op_seq above the post-branch block ops —
        // a flow_op_seq <= watermark cut would leak them; the membership cut does not.
        egressAppendTurn(H.db, P, [{ type: "U", rid: 1, bytes: "a-edited" }], 3_000, { baseSeq: 4 });
        const wB2c = egressResolveForkOpSeq(H.db, P, { rid: 1 })!;
        egressForkAtOpSeq(H.db, P, "b2c-child", wB2c);
        const cv = egressBlockView(H.db, "b2c-child");
        assert.deepEqual([...cv.keys()], ["blkA"], "post-fork block born after the fork point does NOT leak");
        assert.equal(JSON.parse(cv.get("blkA")!.full).v, "A-t1", "post-fork U edit on blkA does NOT leak");
        const sv = egressStateRead(H.db, "b2c-child");
        assert.deepEqual(sv.map((r) => r.rid), [0, 1], "message prefix [sys, a] only");
    } finally { close(H); }
});

test("#9302 review A/B2d: a reaped-then-reborn block across the cut lands at its live tail position (replay parity with the append body)", () => {
    const H = open();
    try {
        const P = "b2d";
        egressAppendTurn(H.db, P, [sysI(0, "sys"), sysI(1, "a")], 1_000, { baseSeq: 0 });
        egressBlockAppendBody(H.db, P, [
            { type: "I", blockId: "blkX", snapshot: snap({ full: JSON.stringify({ gen: 1 }) }) },
            { type: "I", blockId: "blkY", snapshot: snap({ full: JSON.stringify({ gen: 1 }) }) },
        ], null, 1_100);
        egressBlockAppendBody(H.db, P, [
            { type: "D", blockId: "blkX", snapshot: snap({ reaped: true, full: JSON.stringify({ gen: 1 }) }) },
        ], null, 1_200);
        egressBlockAppendBody(H.db, P, [
            { type: "I", blockId: "blkX", snapshot: snap({ full: JSON.stringify({ gen: 2 }) }) },
        ], null, 1_300);
        egressAppendTurn(H.db, P, [sysI(2, "b")], 2_000, { baseSeq: 2 });
        const wB2d = egressResolveForkOpSeq(H.db, P, { rid: 2 })!;
        egressForkAtOpSeq(H.db, P, "b2d-child", wB2d);
        const cv = egressBlockView(H.db, "b2d-child");
        assert.deepEqual([...cv.keys()], ["blkY", "blkX"], "reborn blkX lands AFTER blkY (birth order), matching the parent");
        const pv = egressBlockView(H.db, P);
        assert.deepEqual([...pv.keys()], ["blkY", "blkX"], "same order as parent");
    } finally { close(H); }
});

test("#9355 review C/gen-2: a block copied into a point-forked child keeps its liveness across a SECOND (gen-2) fork — the child's flow PRESERVES the parent's op_seq, so the gen-2 cut needs NO renumbering (the membership fork's dense-renumber bug cannot occur)", () => {
    const H = open();
    try {
        const P = "gen2-parent";
        // turn1: sys(rid0) + m1..m4(rid1..4). flow ops 1..5.
        egressAppendTurn(H.db, P, [sysI(0, "sys"), sysI(1, "m1"), sysI(2, "m2"), sysI(3, "m3"), sysI(4, "m4")], 1_000, { baseSeq: 0 });
        // A compression fold: retire m1,m2 (rid1-2), insert the summary carrier with a FRESH
        // high rid (5) at the FRONT (after:0). view (pos order) = [sys(0), summary(5), m3(3),
        // m4(4)] — op order has diverged from view order. flow ops 6..7.
        egressAppendTurn(H.db, P, [
            { type: "D", start: 1, end: 2 },
            { type: "I", rid: 5, msgid: "acp_summary_b0", after: 0, tokens: 9, typeTag: "acp_summary", bytes: "SUMMARY" },
        ], 2_000, { baseSeq: 5 });
        // A block born right AFTER the fold — its flow_op_seq pointer = the parent flow
        // watermark at write time = 7 (the summary's op). flow ops (block pool) 1.
        egressBlockAppendBody(H.db, P, [
            { type: "I", blockId: "blkA", snapshot: snap({ full: JSON.stringify({ v: "A" }) }) },
        ], null, 2_100);
        // two more messages AFTER the block (they extend the view past the gen-2 fork point).
        egressAppendTurn(H.db, P, [
            { type: "I", rid: 6, msgid: "m5", after: 4, tokens: 2, typeTag: "text", bytes: "m5" },
            { type: "I", rid: 7, msgid: "m6", after: 6, tokens: 2, typeTag: "text", bytes: "m6" },
        ], 3_000, { baseSeq: 7 });
        // gen-1 fork: the WHOLE current view [sys, summary, m3, m4, m5, m6] - fork
        // at the parent's high water.
        const wGen1 = (H.db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS m FROM egress_flow WHERE session_id = ?").get(P) as { m: number }).m;
        egressForkAtOpSeq(H.db, P, "gen2-c1", wGen1);
        const c1 = egressBlockView(H.db, "gen2-c1");
        assert.deepEqual([...c1.keys()], ["blkA"], "the block is live in the gen-1 child");
        // gen-2 fork: a SHORTER prefix [sys, summary, m3, m4] - fork gen2-c1 at the
        // summary carrier's op_seq. #9355: the gen-1 child's flow PRESERVES the
        // parent's op_seq (never renumbered), so the gen-2 cut compares against the
        // SAME op_seq space as blkA's flow_op_seq pointer - the block survives with
        // NO renumbering (the membership fork had to renumber because it densified
        // the child's flow; op_seq fork does not, so review C's bug cannot occur).
        const wGen2 = egressResolveForkOpSeq(H.db, "gen2-c1", { rid: 5 })!;
        assert.equal(wGen2, 7, "gen2-c1 preserves the parent's op_seq - the summary is still at op 7");
        egressForkAtOpSeq(H.db, "gen2-c1", "gen2-c2", wGen2);
        const c2 = egressBlockView(H.db, "gen2-c2");
        assert.deepEqual([...c2.keys()], ["blkA"], "the block SURVIVES the gen-2 fork - its flow_op_seq pointer is in the preserved op_seq space, not dropped");
        assert.equal(JSON.parse(c2.get("blkA")!.full).v, "A", "the block content survives the gen-2 fork");
    } finally { close(H); }
});
