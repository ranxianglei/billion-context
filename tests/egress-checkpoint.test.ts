/**
 * #7912 egress checkpoint ring: bounded replay, fast recovery, rollback
 * interface. Tests pin the CONTRACT:
 *   - write ring: every N ops a checkpoint is written (dual ring, same tx);
 *     keep K checkpoints, auto-evict oldest on write;
 *   - recovery: latest surviving checkpoint = floor; bytes by rid lookup;
 *     replay ONLY flow rows after the boundary (≤everyOps); prefix before
 *     the floor is NEVER replayed or judged;
 *   - rollback: single tx materializes both state replicas from the
 *     checkpoints + truncates both flows + usage stream to the boundary;
 *   - fork: both fork paths (whole-copy + point-fork) copy the checkpoint
 *     tables;
 *   - cross-version fixture: old-prefix + floor + new-suffix proves the
 *     prefix is not judged (the floor's id list is the truth, the prefix
 *     bytes are never replayed).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    egressStateAppend,
    egressStateView,
    egressStateRead,
    egressFork,
    egressFlowWalkBack,
    egressLatestCheckpoint,
    egressCheckpointAt,
    egressWriteCheckpoint,
    egressCheckpointRecover,
    buildViewAtFloor,
    EgressStateCorruptError,
    type EgressOp,
    type EgressViewRow,
    type InsertOp,
} from "../src/storage/egress-state.ts";
import {
    egressBlockAppend,
    egressBlockView,
    egressBlockStateRead,
    egressBlockCheckpointRecover,
    egressRollback,
    egressPointFork,
    type EgressBlockOp,
    type EgressBlockSnapshot,
} from "../src/storage/egress-block.ts";
import { egressUsageAppend, egressUsageRows } from "../src/storage/egress-usage.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-ckpt-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

// Small checkpoint knobs for the tests: every 5 ops, keep 3.
process.env.BILI_STORAGE_EGRESS_CHECKPOINT_EVERY_OPS = "5";
process.env.BILI_STORAGE_EGRESS_CHECKPOINT_KEEP = "3";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-ckpt-"));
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

const h = (m: string) => `h_${m}`;
const norm = (rows: EgressViewRow[]) => rows.map(({ rid, ...rest }) => rest);

/** Append N insert ops with sequential rids (1-based, dense). Returns the
 *  next rid to use (so the caller can continue the sequence). */
function appendInserts(db: Harness["db"], sid: string, n: number, startRid: number, nowMs: number): number {
    let nextRid = startRid;
    let prevRid: number | null = null;
    for (let i = 0; i < n; i++) {
        const rid = nextRid++;
        const op: InsertOp = {
            type: "I",
            rid,
            msgid: h(`m${rid}`),
            after: prevRid,
            tokens: 10,
            typeTag: "text",
            bytes: `bytes-${rid}`,
        };
        prevRid = rid;
        egressStateAppend(db, sid, [op], nowMs);
    }
    return nextRid;
}

function checkpointCount(db: Harness["db"], sessionId: string): number {
    const row = db.prepare("SELECT COUNT(DISTINCT ckpt_seq) AS c FROM egress_checkpoint WHERE session_id = ?").get(sessionId) as { c: number };
    return Number(row.c);
}

function flowRowCount(db: Harness["db"], sessionId: string): number {
    const row = db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?").get(sessionId) as { c: number };
    return Number(row.c);
}

test("write ring: checkpoint every N ops, keep K, auto-evict", () => {
    const h2 = open();
    try {
        const sid = "s-ckpt-ring";
        // Append 20 ops (every 5 → checkpoints at 5, 10, 15, 20; keep 3 → 5 is evicted).
        appendInserts(h2.db, sid, 20, 1, Date.now());
        // 4 checkpoints written (at 5, 10, 15, 20), keep 3 → oldest (5) evicted.
        assert.equal(checkpointCount(h2.db, sid), 3, "keep 3 checkpoints");
        const latest = egressLatestCheckpoint(h2.db, sid);
        assert.ok(latest, "latest checkpoint exists");
        assert.equal(latest!.opSeq, 20, "latest checkpoint at op 20");
        // The evicted checkpoint (5) is gone.
        assert.equal(egressCheckpointAt(h2.db, sid, 1), null, "ckpt 1 (op 5) evicted");
        assert.ok(egressCheckpointAt(h2.db, sid, 2), "ckpt 2 (op 10) survives");
        assert.ok(egressCheckpointAt(h2.db, sid, 3), "ckpt 3 (op 15) survives");
        assert.ok(egressCheckpointAt(h2.db, sid, 4), "ckpt 4 (op 20) survives");
        // The flow has all 20 rows (append-only, never truncated by the ring).
        assert.equal(flowRowCount(h2.db, sid), 20, "flow keeps all rows");
    } finally {
        close(h2);
    }
});

test("recovery: floor + bounded replay, prefix never judged", () => {
    const h2 = open();
    try {
        const sid = "s-ckpt-recover";
        // Append 12 ops (checkpoints at 5, 10; keep 3 → both survive).
        appendInserts(h2.db, sid, 12, 1, Date.now());
        // Corrupt the state table (simulate state loss).
        h2.db.prepare("DELETE FROM egress_state WHERE session_id = ?").run(sid);
        // Recovery: egressStateRead should use the latest checkpoint (op 10)
        // as the floor and replay only the suffix (ops 11, 12).
        const view = egressStateRead(h2.db, sid);
        assert.equal(view.length, 12, "recovered 12 rows");
        // The view should match the original (all 12 inserts).
        for (let i = 0; i < 12; i++) {
            assert.equal(view[i].msgid, h(`m${i + 1}`), `row ${i} msgid`);
            assert.equal(view[i].bytes, `bytes-${i + 1}`, `row ${i} bytes`);
        }
        // The state table is re-materialized.
        const stateRows = h2.db.prepare("SELECT COUNT(*) AS c FROM egress_state WHERE session_id = ?").get(sid) as { c: number };
        assert.equal(Number(stateRows.c), 12, "state re-materialized with 12 rows");
    } finally {
        close(h2);
    }
});

test("recovery: no checkpoint → full-history replay (3.4 backstop)", () => {
    const h2 = open();
    try {
        const sid = "s-ckpt-nofloor";
        // Append 3 ops (less than everyOps=5, so no checkpoint is written).
        appendInserts(h2.db, sid, 3, 1, Date.now());
        // Corrupt the state table.
        h2.db.prepare("DELETE FROM egress_state WHERE session_id = ?").run(sid);
        // No checkpoint exists → full-history replay.
        const view = egressStateRead(h2.db, sid);
        assert.equal(view.length, 3, "recovered 3 rows via full replay");
        for (let i = 0; i < 3; i++) {
            assert.equal(view[i].msgid, h(`m${i + 1}`), `row ${i} msgid`);
        }
    } finally {
        close(h2);
    }
});

test("rollback: materialize state + truncate flows to boundary", () => {
    const h2 = open();
    try {
        const sid = "s-ckpt-rollback";
        // Append 12 ops (checkpoints at 5, 10).
        appendInserts(h2.db, sid, 12, 1, Date.now());
        // Append a usage event.
        egressUsageAppend(h2.db, sid, [{ type: "M", at: Date.now() }]);
        // Rollback to checkpoint 1 (op 5).
        const { opSeq, blockOpSeq } = egressRollback(h2.db, sid, 1);
        assert.equal(opSeq, 5, "rollback to op 5");
        assert.equal(blockOpSeq, 0, "no block ops");
        // The view should have 5 rows (the first 5 inserts).
        const view = egressStateRead(h2.db, sid);
        assert.equal(view.length, 5, "5 rows after rollback");
        for (let i = 0; i < 5; i++) {
            assert.equal(view[i].msgid, h(`m${i + 1}`), `row ${i} msgid`);
        }
        // The flow is truncated to 5 rows.
        assert.equal(flowRowCount(h2.db, sid), 5, "flow truncated to 5 rows");
        // The usage stream is truncated (the event at the current time is after the boundary).
        const usageRows = egressUsageRows(h2.db, sid);
        assert.equal(usageRows.length, 0, "usage stream truncated");
    } finally {
        close(h2);
    }
});

test("rollback: invalidates checkpoints newer than the target (no silent undo)", () => {
    const h2 = open();
    try {
        const sid = "s-ckpt-rollback-invalidate";
        // ops 1,2: insert m1, m2 → live {1, 2}.
        appendInserts(h2.db, sid, 2, 1, Date.now());
        // ckpt 1 at op 2, live set {1, 2} — the LARGER set (rollback target).
        egressWriteCheckpoint(h2.db, sid, 2, 0);
        // op 3: delete m2 (rid 2) → live {1}. The D row lands AFTER ckpt 1.
        egressStateAppend(h2.db, sid, [{ type: "D", start: 2, end: 2 }], Date.now());
        // ckpt 2 at op 3, live set {1} — the SMALLER set (the newer ckpt).
        egressWriteCheckpoint(h2.db, sid, 3, 0);
        assert.equal(checkpointCount(h2.db, sid), 2, "two checkpoints before rollback");
        // Rollback to ckpt 1 (op 2): the D row (op 3) is vacated. The newer
        // checkpoint describes the post-rollback state and must be
        // invalidated — otherwise a later state loss recovers from it and
        // silently undoes the rollback (m2 lost).
        egressRollback(h2.db, sid, 1);
        assert.equal(checkpointCount(h2.db, sid), 1, "newer checkpoint invalidated by the rollback");
        // A later state loss must recover the ROLLED-BACK live set {1, 2},
        // not the newer checkpoint's {1}.
        h2.db.prepare("DELETE FROM egress_state WHERE session_id = ?").run(sid);
        const view = egressStateRead(h2.db, sid);
        assert.equal(view.length, 2, "recovery after rollback restores the rolled-back live set (m2 alive)");
        const msgids = view.map((r) => r.msgid).sort();
        assert.deepEqual(msgids, [h("m1"), h("m2")].sort(), "m1 and m2 both alive after rollback+recovery");
    } finally {
        close(h2);
    }
});

test("fork: whole-copy copies checkpoint tables", () => {
    const h2 = open();
    try {
        const parent = "s-ckpt-fork-parent";
        const child = "s-ckpt-fork-child";
        // Append 12 ops to the parent (checkpoints at 5, 10).
        appendInserts(h2.db, parent, 12, 1, Date.now());
        // Fork the parent to the child.
        egressFork(h2.db, parent, child);
        // The child should have the same checkpoints.
        const childLatest = egressLatestCheckpoint(h2.db, child);
        assert.ok(childLatest, "child has a checkpoint");
        assert.equal(childLatest!.opSeq, 10, "child checkpoint at op 10");
        assert.equal(checkpointCount(h2.db, child), 2, "child has 2 checkpoints");
        // The child's view should match the parent's.
        const parentView = egressStateRead(h2.db, parent);
        const childView = egressStateRead(h2.db, child);
        assert.deepEqual(norm(childView), norm(parentView), "child view matches parent");
    } finally {
        close(h2);
    }
});

test("fork: point-fork copies checkpoints within the watermark", () => {
    const h2 = open();
    try {
        const parent = "s-ckpt-pointfork-parent";
        const child = "s-ckpt-pointfork-child";
        // Append 12 ops to the parent (checkpoints at 5, 10).
        appendInserts(h2.db, parent, 12, 1, Date.now());
        // Point-fork at wm=7 (only checkpoint 1 at op 5 is within the watermark).
        egressPointFork(h2.db, parent, child, 7);
        // The child should have only checkpoint 1 (op 5).
        const childLatest = egressLatestCheckpoint(h2.db, child);
        assert.ok(childLatest, "child has a checkpoint");
        assert.equal(childLatest!.opSeq, 5, "child checkpoint at op 5 (within wm=7)");
        assert.equal(checkpointCount(h2.db, child), 1, "child has 1 checkpoint");
    } finally {
        close(h2);
    }
});

test("cross-version fixture: a prefix that fails current validation is never judged", () => {
    const h2 = open();
    try {
        const sid = "s-ckpt-crossver";
        // ops 1,2: insert m1, m2 → live {1, 2}.
        appendInserts(h2.db, sid, 2, 1, Date.now());
        // op 3: delete m2 (rid 2) → live {1}. m2's I row (op 2) is now OUT of
        // the live set, so buildViewAtFloor will never touch it.
        egressStateAppend(h2.db, sid, [{ type: "D", start: 2, end: 2 }], Date.now());
        // Checkpoint at op 3: floor live set = {1} (rid 1 only).
        egressWriteCheckpoint(h2.db, sid, 3, 0);
        // Corrupt the PREFIX row op 2 (m2's I row) with a malformed payload —
        // it simulates an old-version row that fails current-version
        // validation. It is NOT in the floor's live set, so the floor
        // recovery ignores it; a full-history replay would die on it.
        h2.db.prepare("UPDATE egress_flow SET payload = 'MALFORMED' WHERE session_id = ? AND op_seq = 2").run(sid);
        // op 4: a healthy suffix insert (m3, after m1).
        egressStateAppend(h2.db, sid, [{ type: "I", rid: 3, msgid: h("m3"), after: 1, tokens: 10, typeTag: "text", bytes: "bytes-3" }], Date.now());
        // Corrupt the state table (simulate state loss).
        h2.db.prepare("DELETE FROM egress_state WHERE session_id = ?").run(sid);
        // Recovery MUST succeed: the floor (op 3, live set {1}) is the truth;
        // only the suffix (op 4) is replayed. The corrupt prefix row (op 2)
        // is NEVER replayed or judged — a full-history replay would have
        // thrown on its malformed payload.
        const view = egressStateRead(h2.db, sid);
        assert.equal(view.length, 2, "recovered 2 rows (m1 from the floor + m3 from the suffix)");
        const msgids = view.map((r) => r.msgid).sort();
        assert.deepEqual(msgids, [h("m1"), h("m3")].sort(), "m2 (deleted before the floor) is absent; the corrupt prefix was not judged");
    } finally {
        close(h2);
    }
});

test("walk-back: a surviving floor bounds the scan to the suffix", () => {
    const h2 = open();
    try {
        const sid = "s-ckpt-walkback";
        // ops 1-5: insert m1..m5 → checkpoint at op 5 (floor, live {1..5}).
        appendInserts(h2.db, sid, 5, 1, Date.now());
        // op 6: a healthy suffix insert (m6).
        egressStateAppend(h2.db, sid, [{ type: "I", rid: 6, msgid: h("m6"), after: 5, tokens: 10, typeTag: "text", bytes: "bytes-6" }], Date.now());
        // Corrupt op 6 into a delete of a missing rid: applyRow throws on it.
        h2.db.prepare("UPDATE egress_flow SET row_type = 'D', payload = ? WHERE session_id = ? AND op_seq = 6").run(JSON.stringify({ start: 99, end: 99 }), sid);
        // Walk-back: the floor (op 5) is the starting point; the scan covers
        // only the suffix (op > 5). The first suffix row (op 6) does not
        // apply → the newest healthy prefix is the floor's prefix (op 5).
        const wb = egressFlowWalkBack(h2.db, sid);
        assert.ok(wb, "walk-back found a healthy prefix");
        assert.equal(wb!.seq, 5, "healthy prefix ends at the floor boundary (the corrupt op 6 is excluded)");
        assert.equal(wb!.view.length, 5, "the floor's live set (m1..m5) is the healthy view");
        const msgids = wb!.view.map((r) => r.msgid).sort();
        assert.deepEqual(msgids, [h("m1"), h("m2"), h("m3"), h("m4"), h("m5")].sort(), "m1..m5 alive, the corrupt m6 excluded");
    } finally {
        close(h2);
    }
});

test("block checkpoint: write ring + recovery", () => {
    const h2 = open();
    try {
        const sid = "s-ckpt-block";
        // Append 5 message ops (checkpoint at op 5, 0 blocks yet).
        appendInserts(h2.db, sid, 5, 1, Date.now());
        // Append 6 block ops.
        const blockOps: EgressBlockOp[] = Array.from({ length: 6 }, (_, i) => ({
            type: "I" as const,
            blockId: `b${i + 1}`,
            snapshot: {
                tier: 1,
                startMsgid: h(`m${i + 1}`),
                startSeq: i + 1,
                endMsgid: h(`m${i + 1}`),
                endSeq: i + 1,
                supersedesBlockId: null,
                active: true,
                reaped: false,
                one: null,
                full: "",
            },
        }));
        for (const op of blockOps) {
            egressBlockAppend(h2.db, sid, [op], null, Date.now());
        }
        // Append 5 more message ops (checkpoint at op 10, 6 blocks).
        appendInserts(h2.db, sid, 5, 6, Date.now());
        // The latest checkpoint (at op 10) should have 6 blocks.
        const latest = egressLatestCheckpoint(h2.db, sid);
        assert.ok(latest, "checkpoint exists");
        assert.equal(latest!.opSeq, 10, "latest checkpoint at op 10");
        assert.equal(latest!.blockIds.length, 6, "block checkpoint has 6 blocks (at op 10)");
        // Corrupt the block state table (malformed payload → EgressBlockCorruptError).
        h2.db.prepare("DELETE FROM egress_block_state WHERE session_id = ?").run(sid);
        h2.db.prepare("INSERT INTO egress_block_state (session_id, block_id, pos, op_seq, flow_op_seq, payload, created_at) VALUES (?, ?, 0, 1, 0, 'CORRUPTED', ?)").run(sid, "corrupt", Date.now());
        // Recovery: egressBlockStateRead should use the checkpoint floor.
        const blocks = egressBlockStateRead(h2.db, sid);
        assert.equal(blocks.size, 6, "recovered 6 blocks");
        // The block state is re-materialized.
        const stateRows = h2.db.prepare("SELECT COUNT(*) AS c FROM egress_block_state WHERE session_id = ?").get(sid) as { c: number };
        assert.equal(Number(stateRows.c), 6, "block state re-materialized with 6 rows");
    } finally {
        close(h2);
    }
});

test("fold trigger: checkpointOnFold writes a checkpoint on a block I op", () => {
    const h2 = open();
    try {
        const sid = "s-ckpt-fold-trigger";
        process.env.BILI_STORAGE_EGRESS_CHECKPOINT_ON_FOLD = "1";
        try {
            // 2 message ops (below everyOps=5, no periodic checkpoint).
            appendInserts(h2.db, sid, 2, 1, Date.now());
            assert.equal(checkpointCount(h2.db, sid), 0, "no checkpoint before the fold");
            // A fold: a block I op → the fold trigger writes a checkpoint.
            egressBlockAppend(h2.db, sid, [{
                type: "I" as const,
                blockId: "b1",
                snapshot: { tier: 1, startMsgid: h("m1"), startSeq: 1, endMsgid: h("m1"), endSeq: 1, supersedesBlockId: null, active: true, reaped: false, one: null, full: "" },
            }], null, Date.now());
            assert.equal(checkpointCount(h2.db, sid), 1, "fold trigger wrote a checkpoint");
            const blkCkpt = h2.db.prepare("SELECT COUNT(*) AS c FROM egress_block_checkpoint WHERE session_id = ?").get(sid) as { c: number };
            assert.equal(Number(blkCkpt.c), 1, "block ring holds the folded block");
            // A non-fold (block U op) does NOT trigger another checkpoint.
            egressBlockAppend(h2.db, sid, [{
                type: "U" as const,
                blockId: "b1",
                snapshot: { tier: 1, startMsgid: h("m1"), startSeq: 1, endMsgid: h("m2"), endSeq: 2, supersedesBlockId: null, active: true, reaped: false, one: null, full: "" },
            }], null, Date.now());
            assert.equal(checkpointCount(h2.db, sid), 1, "a block U op (no fold) does not trigger a checkpoint");
        } finally {
            delete process.env.BILI_STORAGE_EGRESS_CHECKPOINT_ON_FOLD;
        }
    } finally {
        close(h2);
    }
});

test("egressCheckpointRecover: bounded replay with validation", () => {
    const h2 = open();
    try {
        const sid = "s-ckpt-bounded";
        // Append 10 ops (checkpoint at 5).
        appendInserts(h2.db, sid, 10, 1, Date.now());
        // Get the checkpoint floor (op 5).
        const floor = egressCheckpointAt(h2.db, sid, 1);
        assert.ok(floor, "checkpoint exists");
        assert.equal(floor!.opSeq, 5, "floor at op 5");
        // Corrupt the state table.
        h2.db.prepare("DELETE FROM egress_state WHERE session_id = ?").run(sid);
        // Bounded recovery: build the floor view + replay the suffix (ops 6-10).
        const view = egressCheckpointRecover(h2.db, sid, floor!);
        assert.equal(view.length, 10, "recovered 10 rows");
        for (let i = 0; i < 10; i++) {
            assert.equal(view[i].msgid, h(`m${i + 1}`), `row ${i} msgid`);
        }
    } finally {
        close(h2);
    }
});

test("buildViewAtFloor: id list + flow byte lookup", () => {
    const h2 = open();
    try {
        const sid = "s-ckpt-buildview";
        // Append 5 ops (checkpoint at 5).
        appendInserts(h2.db, sid, 5, 1, Date.now());
        // Get the checkpoint floor (op 5).
        const floor = egressCheckpointAt(h2.db, sid, 1);
        assert.ok(floor, "checkpoint exists");
        // Build the view at the floor.
        const view = buildViewAtFloor(h2.db, sid, floor!);
        assert.equal(view.length, 5, "5 rows at the floor");
        for (let i = 0; i < 5; i++) {
            assert.equal(view[i].msgid, h(`m${i + 1}`), `row ${i} msgid`);
            assert.equal(view[i].bytes, `bytes-${i + 1}`, `row ${i} bytes`);
        }
    } finally {
        close(h2);
    }
});
