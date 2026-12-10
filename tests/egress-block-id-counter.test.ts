/**
 * #8402: the egress-on LOAD REBUILD reset the kernel's block/run-id counters.
 *
 * On the unified storage legs `nextBlockId`/`nextRunId` are table-owned
 * columns — but egress-on sessions freeze those legs (KDD #23), so the load
 * rebuild (rebuildEgressKstateOverlay) had nothing to restore the counters
 * from and they fell back to the kernel default (1). The next fold after a
 * restart then RE-MINTED ids the rebuilt blocks already occupied: the block
 * plane logged the collision as a U row instead of an I row, the displaced
 * block was never D-retired, and the egress view lost the fold's retirement
 * entirely — the gate's "each D batch stays within its fold target" coverage
 * group then reports "no D batch".
 *
 * The fix: egressBlockReplay tracks the id HIGH-WATER over every row it
 * walks — I+U+D alike, so a D-reaped id still counts — and the overlay
 * restores both counters at max+1 (only when the op log proves them: an
 * empty plane keeps the stored counters, the same discipline as blocks /
 * messageRefs).
 *
 * These tests pin:
 *   C1 — after a restart the counters come back at the high-water (b1/r1
 *        held → next 2), the second fold mints a FRESH id (b2/r2), and the
 *        plane logs it as an I row with ZERO U rows on the old block;
 *   C2 — a D-REAPED id still counts: the high-water never re-mints a
 *        retired id;
 *   C3 — negative: an EMPTY block plane leaves the counters to the stored
 *        legs (the overlay does not speak for what the op log does not
 *        prove — the pre-arm unified-leg window);
 *   C4 — negative: ids outside the bN/rN form never advance the derived
 *        counters (read-tolerance for foreign shapes);
 *   C5 — negative (#3617 both-directions): a session that NEVER restarts
 *        keeps its id sequence (b1→b2, r1→r2) and the steady-state write
 *        path still logs I, then I+D — the fix touches only the load path.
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
    egressStateRead,
    egressStateAt,
    egressRowHighWater,
    egressMaterializeState,
    egressFlowWalkBack,
} from "../src/storage/egress-state.ts";
import { egressAppendFoldTurn } from "../src/storage/egress-fold.ts";
import {
    egressBlockAppend,
    egressBlockView,
    egressBlockReplay,
    buildEgressBlockSnapshots,
    diffBlockSet,
    rebuildEgressKstateOverlay,
    type EgressBlockLedgerInput,
} from "../src/storage/egress-block.ts";
import {
    recordEgressTurn,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { allocateBlockId, allocateRunId, createInitialState, type CompressionState } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-counter-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-counter-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateViewAt: (sid, seq) => egressStateAt(db, sid, seq),
        egressStateMaxSeq: (sid) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
        egressStateMaxRid: (sid) => egressRowHighWater(db, sid),
        egressStateTruncateAfter: (sid, seq) => {
            const b = db.prepare(`DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?`).run(sid, seq);
            egressMaterializeState(db, sid, egressStateAt(db, sid, seq), Date.now());
            return Number(b.changes);
        },
        egressFlowWalkBack: (sid) => egressFlowWalkBack(db, sid),
        egressBlockView: (sid) => egressBlockView(db, sid),
        egressBlockAppendOps: (sid, ops, kstateJson, nowMs) => egressBlockAppend(db, sid, ops, kstateJson, nowMs),
        egressAppendFold: (sid, ops, baseSeq, nowMs, block) => egressAppendFoldTurn(db, sid, ops, nowMs, { baseSeq }, block),
    };
    return { db, store, dir };
}

function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const M = (id: string, text: string, role = "user") => ({ id, role, contentType: "text", text }) as EgressSourceMsg;
const blockFlowCount = (db: Harness["db"], sid: string) =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM egress_block_flow WHERE session_id = ?").get(sid) as { n: number }).n);
const blockMaxSeq = (db: Harness["db"], sid: string) =>
    Number((db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_block_flow WHERE session_id = ?").get(sid) as { mx: number }).mx);

/** A kernel block with CANONICAL ids (allocateBlockId/allocateRunId mint
 *  bN/rN) — what a real fold hands the recorder. */
function kernelBlock(blockId: string, runId: string, msgIds: string[]): Record<string, unknown> {
    return {
        blockId,
        runId,
        tier: 1,
        summary: `summary of ${msgIds.join(", ")}`,
        directMessageIds: msgIds,
        effectiveMessageIds: msgIds,
        directBlockIds: [],
        compressedTokens: 100,
        createdAt: 1_000,
        survivedCount: 1,
        generation: "young",
        active: true,
        compressCallId: `call_${blockId}`,
    };
}
function ledgerWith(blocks: Array<Record<string, unknown>>): EgressBlockLedgerInput {
    return { state: { blocks }, blockContents: new Map() } as unknown as EgressBlockLedgerInput;
}

let now = 1_000;
function turn(
    H: Harness,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; blockLedger?: EgressBlockLedgerInput } = {},
): ReturnType<EgressOpLogStore["egressAppendTurn"]> {
    return recordEgressTurn({
        store: H.store,
        sessionId: sid,
        prev: H.store.egressStateView(sid),
        baseSeq: H.store.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        blockLedger: opts.blockLedger,
        armed: false,
    });
}

/** Simulate a restart: replay the block flow + rebuild the kstate overlay
 *  (exactly what shadow.ts viewFor does on load for an egress-on session). */
function restart(H: Harness, sid: string): { blocks: Array<Record<string, unknown>>; overlay: Record<string, unknown> } {
    const replay = egressBlockReplay(H.db, sid, blockMaxSeq(H.db, sid));
    const overlay = rebuildEgressKstateOverlay(replay, H.store.egressStateView(sid));
    return { blocks: (overlay.blocks ?? []) as Array<Record<string, unknown>>, overlay };
}

test("#8402-C1: restart restores the counter high-water — the next fold mints a FRESH id (I row, not a collision U)", () => {
    const H = open();
    try {
        const S = "s-8402-remint";
        turn(H, S, [M("a1", "alpha"), M("b1", "bravo")]);
        // Fold 1: kernel block b1 (runId r1) lands as an I row.
        turn(H, S, [M("acp_summary_b1", "summary of a1, b1", "assistant"), M("a1", "alpha"), M("b1", "bravo")], { blockLedger: ledgerWith([kernelBlock("b1", "r1", ["a1", "b1"])]) });
        assert.equal(blockFlowCount(H.db, S), 1, "one I row before the restart");

        // --- the restart: the overlay must restore the counters ---
        const { blocks, overlay } = restart(H, S);
        assert.equal(overlay.nextBlockId, 2, "nextBlockId = highest block id ever held + 1 (was the kernel default 1)");
        assert.equal(overlay.nextRunId, 2, "nextRunId = highest run id ever held + 1 (was the kernel default 1)");

        // The rebuilt state + a second fold: the kernel mints b2/r2 — fresh ids.
        const state: CompressionState = createInitialState();
        Object.assign(state, overlay);
        assert.equal(allocateBlockId(state), "b2", "the second fold mints b2, NOT a re-minted b1");
        assert.equal(allocateRunId(state), "r2", "the second fold's run mints r2, NOT a re-minted r1");

        // The plane logs b2 as an I row — and b1 does NOT turn into a U row
        // (the pre-fix collision signature: same id, changed snapshot).
        const prevBlocks = egressBlockView(H.db, S);
        const view = egressStateRead(H.db, S);
        const ledger2 = ledgerWith([...blocks, kernelBlock("b2", "r2", ["c1", "d1"])]);
        const current = buildEgressBlockSnapshots(ledger2, view, undefined, prevBlocks);
        const ops = diffBlockSet(prevBlocks, current);
        assert.ok(ops.some((o) => o.type === "I" && o.blockId === "b2"), "the fresh block b2 emits an I row");
        assert.equal(ops.filter((o) => o.type === "U" && o.blockId === "b1").length, 0, "b1 stays untouched — no collision U");
    } finally {
        close(H);
    }
});

test("#8402-C2: a D-REAPED id still counts — the high-water never re-mints a retired id", () => {
    const H = open();
    try {
        const S = "s-8402-reaped";
        turn(H, S, [M("a1", "alpha"), M("b1", "bravo")]);
        turn(H, S, [M("acp_summary_b1", "summary of a1, b1", "assistant"), M("a1", "alpha"), M("b1", "bravo")], { blockLedger: ledgerWith([kernelBlock("b1", "r1", ["a1", "b1"])]) });
        // A later fold consumes b1: it leaves the live set → D row (terminal snapshot).
        const stored = egressBlockView(H.db, S).get("b1");
        assert.ok(stored, "b1 is live before the reap");
        egressBlockAppend(H.db, S, [{ type: "D", blockId: "b1", snapshot: { ...stored, active: false, reaped: true } }], "{}", now);
        assert.equal(egressBlockView(H.db, S).size, 0, "the live set is empty after the reap");

        const replay = egressBlockReplay(H.db, S, blockMaxSeq(H.db, S));
        assert.equal(replay.blocks.size, 0, "replay returns the LIVE set only");
        assert.equal(replay.maxBlockNum, 1, "the D row's id still counts toward the high-water");
        assert.equal(replay.maxRunNum, 1, "the runId of the I/U rows counts");
        const overlay = rebuildEgressKstateOverlay(replay, H.store.egressStateView(S));
        assert.equal(overlay.nextBlockId, 2, "a retired id is NEVER re-minted");
    } finally {
        close(H);
    }
});

test("#8402-C3 negative: an EMPTY block plane leaves the counters to the stored legs (no clobber)", () => {
    const H = open();
    try {
        const S = "s-8402-empty";
        turn(H, S, [M("a1", "alpha"), M("b1", "bravo")]);
        assert.equal(blockMaxSeq(H.db, S), 0, "no block rows");
        const replay = egressBlockReplay(H.db, S, 0);
        assert.equal(replay.maxBlockNum, 0);
        assert.equal(replay.maxRunNum, 0);
        const overlay = rebuildEgressKstateOverlay(replay, H.store.egressStateView(S));
        assert.equal("nextBlockId" in overlay, false, "the overlay does not speak for an empty plane — the stored counters (pre-arm unified-leg window) survive");
        assert.equal("nextRunId" in overlay, false);
    } finally {
        close(H);
    }
});

test("#8402-C4 negative: ids outside the bN/rN form never advance the derived counters (read-tolerance)", () => {
    const H = open();
    try {
        const S = "s-8402-noncanon";
        turn(H, S, [M("a1", "alpha"), M("b1", "bravo")]);
        turn(H, S, [M("acp_summary_blk1", "summary of a1, b1", "assistant"), M("a1", "alpha"), M("b1", "bravo")], { blockLedger: ledgerWith([kernelBlock("blk1", "run-1", ["a1", "b1"])]) });
        const replay = egressBlockReplay(H.db, S, blockMaxSeq(H.db, S));
        assert.equal(replay.maxBlockNum, 0, "a non-bN id cannot collide with allocateBlockId's output — not tracked");
        assert.equal(replay.maxRunNum, 0, "a non-rN id cannot collide with allocateRunId's output — not tracked");
        const overlay = rebuildEgressKstateOverlay(replay, H.store.egressStateView(S));
        assert.equal("nextBlockId" in overlay, false);
        assert.equal("nextRunId" in overlay, false);
    } finally {
        close(H);
    }
});

test("#8402-C5 negative (#3617): a session that NEVER restarts keeps its id sequence — I, then I+D, no counter interference", () => {
    const H = open();
    try {
        const S = "s-8402-norestart";
        const state: CompressionState = createInitialState();
        // Fold 1 (no restart): b1/r1.
        const id1 = allocateBlockId(state);
        const run1 = allocateRunId(state);
        assert.equal(id1, "b1");
        assert.equal(run1, "r1");
        turn(H, S, [M("a1", "alpha"), M("b1", "bravo")]);
        turn(H, S, [M("acp_summary_b1", "summary of a1, b1", "assistant"), M("a1", "alpha"), M("b1", "bravo")], { blockLedger: ledgerWith([kernelBlock(id1, run1, ["a1", "b1"])]) });
        // Fold 2 (still no restart): the sequence advances on its own.
        const id2 = allocateBlockId(state);
        const run2 = allocateRunId(state);
        assert.equal(id2, "b2", "the sequence advances without a restart");
        assert.equal(run2, "r2");
        // Fold 2 retires b1 (gone from the kernel block set) and births b2.
        turn(H, S, [M("acp_summary_b2", "summary of c1", "assistant"), M("c1", "charlie")], { blockLedger: ledgerWith([kernelBlock(id2, run2, ["c1"])]) });
        const rows = H.db.prepare("SELECT row_type, block_id FROM egress_block_flow WHERE session_id = ? ORDER BY op_seq ASC").all(S) as Array<{ row_type: string; block_id: string }>;
        assert.deepEqual(
            rows.map((r) => `${r.row_type}:${r.block_id}`),
            ["I:b1", "I:b2", "D:b1"],
            "the retirement is logged as D and the fresh block as I — the load-path fix does not touch the steady-state write path",
        );
    } finally {
        close(H);
    }
});