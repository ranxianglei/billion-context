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
 *   - kstate sidecar: bounded residual snapshot at row-write time, read
 *     back with ONE bounded flow point query — a D-tail session's residual
 *     exists only in the flow (#9143);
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
    egressBlockView,
    egressBlockKstateResidual,
    egressBlockKstateSource,
    egressBlockReplayPaged,
    egressPointFork,
    diffBlockSet,
    EgressBlockCorruptError,
    type EgressBlockOp,
    type EgressBlockSnapshot,
} from "../src/storage/egress-block.ts";
import { egressAppendTurn, egressStateView } from "../src/storage/egress-state.ts";
import type { CompressionBlock } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-block-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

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
        // #9133: the paged replay agrees at each op_seq (the utility still
        // exists for fork/rollback reconstruction, off the load path)
        const r1 = egressBlockReplayPaged(H.db, S, 2);
        assert.equal(r1.blocks.size, 2);
        assert.equal(r1.blocks.get("b1")!.active, true);
        const r2 = egressBlockReplayPaged(H.db, S, 3);
        assert.equal(r2.blocks.size, 2);
        assert.equal(r2.blocks.get("b1")!.active, false);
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
        // the batch ALSO stamps a residual (#9143: the D physically deletes
        // the state row, so the D batch is the residual's LAST home)
        egressBlockAppend(H.db, S, [
            { type: "D", blockId: "b1", snapshot: snap({ reaped: true, active: false }) },
        ], JSON.stringify({ stats: { reaps: 1 } }), 2_000);
        // the live view loses the block — it is deleted, not flagged
        const after = egressBlockView(H.db, S);
        assert.equal(after.size, 1);
        assert.equal(after.has("b1"), false);
        assert.equal(after.get("b2")!.active, true);
        // the flow keeps both rows (append-only): I@1, I@2, D@3
        const rows = H.db.prepare("SELECT row_type FROM egress_block_flow WHERE session_id = ? ORDER BY op_seq").all(S) as { row_type: string }[];
        assert.deepEqual(rows.map((r) => r.row_type), ["I", "I", "D"]);
        // #9143 boundary: b1's state row is physically gone, yet the residual
        // stamped by the D batch is still reachable — ONE bounded point query
        // on the flow (the materialized table cannot answer a D-tail session)
        assert.equal(egressBlockKstateResidual(H.db, S), JSON.stringify({ stats: { reaps: 1 } }));
        // #9133: the paged replay sees the block only before the D
        const before = egressBlockReplayPaged(H.db, S, 2);
        assert.equal(before.blocks.has("b1"), true);
        const atD = egressBlockReplayPaged(H.db, S, 3);
        assert.equal(atD.blocks.has("b1"), false);
        assert.equal(atD.blocks.get("b2")!.active, true);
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
        // fork at FLOW watermark 1 → only the I row is in scope (flow_op_seq <= 1)
        egressPointFork(H.db, P, "child", 1);
        const childView = egressBlockView(H.db, "child");
        assert.equal(childView.size, 1);
        assert.equal(childView.get("b1")!.active, true);
        // fork-to-now at FLOW watermark 2 (parent's flow MAX) → includes the U
        egressPointFork(H.db, P, "child2", 2);
        assert.equal(egressBlockView(H.db, "child2").get("b1")!.active, false);
        // the child's block clock is ITS OWN: it inherited block op 1, so the
        // next append numbers op 2 in the child's space (independent of the
        // parent's block clock position)
        egressBlockAppend(H.db, "child", [
            { type: "I", blockId: "b2", snapshot: snap({ tier: 2 }) },
        ], null, 3_000);
        assert.equal(egressBlockView(H.db, "child").size, 2);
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
        egressPointFork(H.db, P, C, parentMax);

        // every one of the four tables is byte-identical to the parent's
        for (const [table, cols] of [
            ["egress_flow", "op_seq, row_type, rid, msgid, payload, bytes, created_at"],
            ["egress_block_flow", "op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at"],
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

        // a TRUE point fork (wm < flow high water) replays: tables truncated
        // at the FLOW watermark; block rows align via flow_op_seq. Use a
        // separate non-folded parent so the watermark lands before the fold
        // and the flow rows 1,2 are still the fork's source.
        const P2 = "parent-a2";
        egressAppendTurn(H.db, P2, [
            { type: "I", rid: 1, msgid: "m00001", after: null, tokens: 3, typeTag: "text", bytes: "hello" },
        ], 1_000, { baseSeq: 0 });
        egressAppendTurn(H.db, P2, [
            { type: "I", rid: 2, msgid: "m00002", after: 1, tokens: 4, typeTag: "text", bytes: "there" },
        ], 2_000, { baseSeq: 1 });
        // blk_1's flow_op_seq pointer is 2 — it "exists at flow point 2"
        egressBlockAppend(H.db, P2, [{ type: "I", blockId: "blk_1", snapshot: snap() }], null, 3_000);
        const C2 = "child-a-point";
        egressPointFork(H.db, P2, C2, 1); // at flow point 1, before the block's flow point
        assert.equal((H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?").get(C2) as { c: number }).c, 1);
        assert.equal((H.db.prepare("SELECT COUNT(*) AS c FROM egress_block_flow WHERE session_id = ?").get(C2) as { c: number }).c, 0, "the block's flow point is 2, past wm=1");
        // at flow point 2 the block IS in scope
        const C3 = "child-a-point2";
        egressPointFork(H.db, P2, C3, 2);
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
        // #9133: the paged replay's own op_seq density check catches the gap too
        assert.throws(() => egressBlockReplayPaged(H.db, S, 3), EgressBlockCorruptError);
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

test("kstate sidecar: bounded residual snapshot at row-write time", () => {
    const H = open();
    try {
        const S = "sess-1";
        const kstate = JSON.stringify({ viewLatches: {}, stats: { requests: 1 } });
        egressBlockAppend(H.db, S, [
            { type: "I", blockId: "b1", snapshot: snap() },
        ], kstate, 1_000);
        // #9143: the residual comes back with ONE bounded point query on
        // the flow (PK (session_id, op_seq), IS NOT NULL, ORDER BY op_seq
        // DESC, LIMIT 1) — not a ledger replay.
        assert.equal(egressBlockKstateResidual(H.db, S), kstate);
        // #9133: the paged replay's sidecar (last non-null up to op_seq) agrees
        assert.equal(egressBlockReplayPaged(H.db, S, 1).kstate, kstate);
    } finally { close(H); }
});

test("#9143 residual point query: a D-tail session (every block reaped) still carries its residual", () => {
    // The issue's boundary: the materialized table physically deletes a D
    // row's state row, so when a session's LAST block op is a reap, the
    // residual exists ONLY in the append-only flow. The bounded point query
    // is the one read that still answers it.
    const H = open();
    try {
        const S = "sess-dtail";
        const k1 = JSON.stringify({ stats: { requests: 1 } });
        const k2 = JSON.stringify({ stats: { requests: 2 }, nextRuleId: 7 });
        egressBlockAppend(H.db, S, [
            { type: "I", blockId: "b1", snapshot: snap() },
            { type: "I", blockId: "b2", snapshot: snap({ tier: 2 }) },
        ], k1, 1_000);
        // reap BOTH blocks — the D rows delete the state rows, so the
        // materialized table ends EMPTY …
        egressBlockAppend(H.db, S, [
            { type: "D", blockId: "b1", snapshot: snap({ reaped: true, active: false }) },
            { type: "D", blockId: "b2", snapshot: snap({ tier: 2, reaped: true, active: false }) },
        ], k2, 2_000);
        assert.equal(egressBlockView(H.db, S).size, 0, "the materialized table is empty");
        // … but the D batch's residual is still reachable (last non-null
        // wins), and the load source assembles both reads.
        assert.equal(egressBlockKstateResidual(H.db, S), k2);
        const source = egressBlockKstateSource(H.db, S);
        assert.equal(source.blocks.size, 0);
        assert.equal(source.kstate, k2);
    } finally { close(H); }
});

test("#9143 residual point query: last non-null wins; null stamps are skipped", () => {
    const H = open();
    try {
        const S = "sess-nulls";
        const k1 = JSON.stringify({ stats: { requests: 1 } });
        // a null stamp (frozen legacy legs and test fixtures write null) —
        // the point query skips it and returns the PREVIOUS non-null
        // sidecar, exactly like the old replay's "last non-null wins".
        egressBlockAppend(H.db, S, [
            { type: "I", blockId: "b1", snapshot: snap() },
        ], k1, 1_000);
        egressBlockAppend(H.db, S, [
            { type: "U", blockId: "b1", snapshot: snap({ active: false }) },
        ], null, 2_000);
        assert.equal(egressBlockKstateResidual(H.db, S), k1);
        // a later non-null stamp wins again
        const k2 = JSON.stringify({ stats: { requests: 2 } });
        egressBlockAppend(H.db, S, [
            { type: "U", blockId: "b1", snapshot: snap({ active: true }) },
        ], k2, 3_000);
        assert.equal(egressBlockKstateResidual(H.db, S), k2);
    } finally { close(H); }
});

test("#9143 load source: an empty session reads as { empty blocks, null residual }", () => {
    const H = open();
    try {
        const source = egressBlockKstateSource(H.db, "sess-never-written");
        assert.equal(source.blocks.size, 0);
        assert.equal(source.kstate, null);
    } finally { close(H); }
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

test("diffBlockSet: a refold that changes only its summary emits U", () => {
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
        summaryText: "refolded summary",
        runId: "run-2",
        effectiveMessageIds: ["a", "b"],
        block: block("refolded summary", "run-2"),
    })]]);

    const ops = diffBlockSet(prev, next);
    assert.equal(ops.length, 1);
    assert.equal(ops[0]!.type, "U");
    assert.equal(ops[0]!.blockId, "b1");
    assert.equal(ops[0]!.snapshot.summaryText, "refolded summary");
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
