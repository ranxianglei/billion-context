/**
 * discussions/8312: the fold write is ONE transaction — the message batch
 * (flow D/I/U) and the block batch (block I/U + kstate residual) commit
 * together or not at all. Pins:
 *   - happy path: both planes land in the same call; the block row's
 *     flow_op_seq watermark includes THIS turn's flow ops (only possible
 *     inside the shared transaction);
 *   - a corrupt block batch rolls the WHOLE fold back (the message batch
 *     vanishes with it — no half-fold);
 *   - recordEgressTurn with a fold-capable store takes the atomic path;
 *     with a legacy shim (no egressAppendFold) the two-phase path still
 *     works byte-for-byte;
 *   - a corrupt block batch at write time degrades to message-plane-only
 *     (the message plane must never be bricked by the block plane; the
 *     block ledger self-heals on the next turn's diff);
 *   - an unreadable block plane (egressBlockView throws) also keeps the
 *     message plane recording;
 *   - zero-op turns write nothing; block-only turns write the block batch
 *     with an empty message batch.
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
    diffEgressView,
    type EgressOp,
} from "../src/storage/egress-state.ts";
import { egressAppendFoldTurn } from "../src/storage/egress-fold.ts";
import {
    egressBlockAppend,
    egressBlockView,
    EgressBlockCorruptError,
    type EgressBlockOp,
    type EgressBlockSnapshot,
    type EgressBlockLedgerInput,
} from "../src/storage/egress-block.ts";
import {
    EGRESS_SYSTEM_MSGID,
    buildEgressViewRows,
    recordEgressTurn,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-fold-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}

function open(withFold = true): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-fold-"));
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
    };
    if (withFold) {
        store.egressAppendFold = (sid, ops, baseSeq, nowMs, block) => egressAppendFoldTurn(db, sid, ops, nowMs, { baseSeq }, block);
    }
    return { db, store, dir };
}

function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const M = (id: string, text: string, role = "user") => ({ id, role, contentType: "text", text }) as EgressSourceMsg;

// rid-only ruling 2026-12-18: tag rows by position so idle turns are stable
// (the structural matching that pinned untagged rows is gone).
const TAG = (rid: number, tokens = 177) =>
    `\x3cacp dir="req" tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;
const flowCount = (db: Harness["db"], sid: string) =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(sid) as { n: number }).n);
const stateCount = (db: Harness["db"], sid: string) =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM egress_state WHERE session_id = ?").get(sid) as { n: number }).n);
const blockFlowCount = (db: Harness["db"], sid: string) =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM egress_block_flow WHERE session_id = ?").get(sid) as { n: number }).n);
const blockStateCount = (db: Harness["db"], sid: string) =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM egress_block_state WHERE session_id = ?").get(sid) as { n: number }).n);
const flowMaxSeq = (db: Harness["db"], sid: string) =>
    Number((db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx);
const blockMaxWatermark = (db: Harness["db"], sid: string) =>
    Number((db.prepare("SELECT COALESCE(MAX(flow_op_seq), 0) AS mx FROM egress_block_flow WHERE session_id = ?").get(sid) as { mx: number }).mx);

const snap = (over: Partial<EgressBlockSnapshot> = {}): EgressBlockSnapshot => ({
    tier: 1,
    startMsgid: "m00001",
    startSeq: 1,
    endMsgid: "m00005",
    endSeq: 5,
    supersedesBlockId: null,
    active: true,
    reaped: false,
    one: JSON.stringify({ text: "one-line summary", count: 3 }),
    full: JSON.stringify({ text: "full block content", count: 5 }),
    ...over,
});

/** A kernel block set (in-memory CompressionState shape) covering the given
 *  wire ids — what a fold hands the recorder (same shape as the 8098 suite). */
const foldLedger = (blockId: string, ids: string[], summary = `summary of ${ids.join(", ")}`): EgressBlockLedgerInput =>
    ({
        state: {
            blocks: [{ blockId, tier: 1, active: true, summary, effectiveMessageIds: ids }],
        },
        blockContents: new Map(),
    }) as unknown as EgressBlockLedgerInput;

let now = 1_000;
function turn(
    H: Harness,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; blockLedger?: EgressBlockLedgerInput; fold?: boolean } = {},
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
        fold: opts.fold,
        armed: false,
    });
}

test("#8312-1: the fold write is atomic — message batch and block batch land together, block watermark covers this turn's flow ops", () => {
    const H = open();
    try {
        const S = "s-fold-atomic";
        const next = buildEgressViewRows([M("a1", "alpha"), M("b1", "bravo")], "SYS");
        const ops = diffEgressView([], next, 0);
        assert.ok(ops.length >= 2);
        const stamped = egressAppendFoldTurn(H.db, S, ops, now, { baseSeq: 0 }, { ops: [{ type: "I", blockId: "b1", snapshot: snap() }], kstateJson: JSON.stringify({ blocks: [] }) });
        // message plane landed
        assert.equal(flowCount(H.db, S), ops.length, "every flow op landed");
        assert.equal(stateCount(H.db, S), stamped.length, "the materialized view matches the stamped rows");
        // block plane landed IN THE SAME CALL
        const blocks = egressBlockView(H.db, S);
        assert.equal(blocks.size, 1, "the block batch committed with the message batch");
        assert.ok(blocks.has("b1"));
        // the dual-clock watermark: the block row's flow_op_seq is THIS
        // turn's max flow op_seq — only possible if the block half ran
        // inside the same transaction (the flow rows were uncommitted).
        assert.equal(blockMaxWatermark(H.db, S), flowMaxSeq(H.db, S), "block flow_op_seq watermark == this turn's flow max (same transaction)");
        assert.equal(blockStateCount(H.db, S), 1);
    } finally {
        close(H);
    }
});

test("#8312-2: a corrupt block batch rolls the WHOLE fold back — the message batch vanishes with it (no half-fold)", () => {
    const H = open();
    try {
        const S = "s-fold-rollback";
        const next = buildEgressViewRows([M("a1", "alpha")], "SYS");
        const ops = diffEgressView([], next, 0);
        // D on a missing block = the corrupt-batch shape egressBlockAppendBody
        // rejects during validation (before any write inside the transaction).
        assert.throws(
            () => egressAppendFoldTurn(H.db, S, ops, now, { baseSeq: 0 }, { ops: [{ type: "D", blockId: "ghost", snapshot: snap() }], kstateJson: null }),
            (err: unknown) => err instanceof EgressBlockCorruptError,
        );
        assert.equal(flowCount(H.db, S), 0, "the message batch rolled back with the block batch");
        assert.equal(stateCount(H.db, S), 0, "the materialized view rolled back too");
        assert.equal(blockFlowCount(H.db, S), 0, "no block rows survived");
        assert.equal(blockStateCount(H.db, S), 0);
    } finally {
        close(H);
    }
});

test("#8312-3: recordEgressTurn with a fold-capable store — fold turn lands flow D+I and the block I in one call", () => {
    const H = open();
    try {
        const S = "s-fold-record";
        turn(H, S, [M("a1", "alpha"), M("b1", "bravo")]);
        const before = flowCount(H.db, S);
        assert.equal(before, 3, "system + two messages");
        // the fold turn: the covered messages are replaced by the carrier.
        const stamped = turn(H, S, [M("acp_summary_blk1", "summary of a1, b1", "assistant"), M("c1", "charlie")], { blockLedger: foldLedger("blk1", ["a1", "b1"]), fold: true });
        const after = flowCount(H.db, S);
        assert.ok(after > before, "the fold turn appended flow ops");
        // the covered rows are gone from the live view, the carrier is in.
        const view = H.store.egressStateView(S);
        assert.ok(!view.some((r) => r.msgid === "a1"), "covered row D'd from the live view");
        assert.ok(!view.some((r) => r.msgid === "b1"));
        assert.ok(view.some((r) => r.msgid === "acp_summary_blk1"), "the carrier I'd into the live view");
        assert.equal(stamped.length, view.length);
        // the block batch committed in the SAME call (not a turn late).
        const blocks = egressBlockView(H.db, S);
        assert.ok(blocks.has("blk1"), "the summary block is in the block table the moment the fold lands");
        assert.equal(blockMaxWatermark(H.db, S), flowMaxSeq(H.db, S), "block watermark covers this turn (one transaction)");
    } finally {
        close(H);
    }
});

test("#8312-4: an unchanged turn writes nothing; a block-only turn writes just the block batch", () => {
    const H = open();
    try {
        const S = "s-fold-idle";
        turn(H, S, [M("a1", TAG(1) + "alpha")]);
        const before = flowCount(H.db, S);
        // identical conversation + identical ledger → zero ops, zero writes.
        const same = turn(H, S, [M("a1", TAG(1) + "alpha")], { blockLedger: foldLedger("blk1", ["a1"]) });
        assert.equal(flowCount(H.db, S), before, "an idle turn appends nothing");
        assert.equal(blockStateCount(H.db, S), 1, "the first ledger pass landed the block");
        assert.ok(H.store.egressStateView(S).some((r) => r.msgid === "a1"));
        assert.equal(same.length, H.store.egressStateView(S).length);
        // second identical ledger pass → nothing new in either plane.
        const blocksBefore = blockFlowCount(H.db, S);
        turn(H, S, [M("a1", TAG(1) + "alpha")], { blockLedger: foldLedger("blk1", ["a1"]) });
        assert.equal(flowCount(H.db, S), before, "still no flow ops");
        assert.equal(blockFlowCount(H.db, S), blocksBefore, "no duplicate block ops");
    } finally {
        close(H);
    }
});

test("#8312-5: a legacy shim (no egressAppendFold) keeps the two-phase path — both planes still land", () => {
    const H = open(false);
    try {
        const S = "s-fold-legacy";
        turn(H, S, [M("a1", "alpha"), M("b1", "bravo")]);
        turn(H, S, [M("acp_summary_blk1", "summary of a1, b1", "assistant"), M("c1", "charlie")], { blockLedger: foldLedger("blk1", ["a1", "b1"]), fold: true });
        const view = H.store.egressStateView(S);
        assert.ok(!view.some((r) => r.msgid === "a1"), "fold recorded through the legacy path");
        assert.ok(view.some((r) => r.msgid === "acp_summary_blk1"));
        assert.ok(egressBlockView(H.db, S).has("blk1"), "the block ledger landed (separate transaction)");
    } finally {
        close(H);
    }
});

test("#8312-6: a corrupt block batch at write time degrades to message-plane-only — the fold still records, the block plane self-heals next turn", () => {
    const H = open();
    try {
        const S = "s-fold-degrade";
        // Inject the failure AT THE WRITE: the plan computes fine, the block
        // half rejects inside the transaction (exactly the shape a concurrent
        // corruptor produces). The shim throws after the real fold rolled
        // back, simulating the caller-visible error.
        const realFold = H.store.egressAppendFold!;
        H.store.egressAppendFold = (sid, ops, baseSeq, nowMs, block) => {
            if (block !== null && block.ops.length > 0) throw new EgressBlockCorruptError(sid, "injected block-batch corruption");
            return realFold(sid, ops, baseSeq, nowMs, block);
        };
        turn(H, S, [M("a1", "alpha")]);
        const stamped = turn(H, S, [M("acp_summary_blk1", "summary of a1", "assistant"), M("c1", "charlie")], { blockLedger: foldLedger("blk1", ["a1"]), fold: true });
        // the message plane landed (degraded retry) — no throw, fold recorded.
        const view = H.store.egressStateView(S);
        assert.ok(!view.some((r) => r.msgid === "a1"), "the message batch landed despite the block failure");
        assert.ok(view.some((r) => r.msgid === "acp_summary_blk1"));
        assert.equal(stamped.length, view.length);
        // the block plane is EMPTY this turn (the batch was rejected)...
        assert.equal(blockStateCount(H.db, S), 0, "the corrupt block batch never landed");
        // ...and self-heals: restore the real fold, next turn diffs the
        // missing block and lands it.
        H.store.egressAppendFold = realFold;
        turn(H, S, [M("acp_summary_blk1", "summary of a1", "assistant"), M("c1", "charlie"), M("d1", "delta")], { blockLedger: foldLedger("blk1", ["a1"]) });
        assert.ok(egressBlockView(H.db, S).has("blk1"), "the block ledger self-healed on the next turn");
    } finally {
        close(H);
    }
});

test("#8312-7: an unreadable block plane (egressBlockView throws) keeps the message plane recording", () => {
    const H = open();
    try {
        const S = "s-fold-unreadable";
        H.store.egressBlockView = () => {
            throw new EgressBlockCorruptError(S, "injected unreadable block plane");
        };
        turn(H, S, [M("a1", TAG(1) + "alpha")]);
        const before = flowCount(H.db, S);
        // plan computation catches the unreadable plane → undefined → the
        // message batch still lands through the plain append.
        turn(H, S, [M("a1", TAG(1) + "alpha"), M("b1", TAG(2) + "bravo")], { blockLedger: foldLedger("blk1", ["a1"]) });
        assert.ok(flowCount(H.db, S) > before, "the message batch landed despite the unreadable block plane");
        assert.ok(H.store.egressStateView(S).some((r) => r.msgid === "b1"));
        // an idle turn with an unreadable plane returns the prev view.
        const idleBefore = flowCount(H.db, S);
        const idle = turn(H, S, [M("a1", TAG(1) + "alpha"), M("b1", TAG(2) + "bravo")], { blockLedger: foldLedger("blk1", ["a1"]) });
        assert.equal(flowCount(H.db, S), idleBefore, "no throw, no write");
        assert.ok(Array.isArray(idle));
    } finally {
        close(H);
    }
});

test("#8312-8: a refold that changes only its summary emits a block U through recordEgressTurn", () => {
    const H = open();
    try {
        const S = "s-fold-refold-summary";
        turn(H, S, [M("a1", "alpha"), M("b1", "bravo")]);
        const conversation = [M("acp_summary_blk1", "old summary", "assistant"), M("c1", "charlie")];
        turn(H, S, conversation, { blockLedger: foldLedger("blk1", ["a1", "b1"], "old summary") });
        const before = blockFlowCount(H.db, S);
        assert.equal(before, 1, "the initial fold block is I");

        // Same block id and coverage, new summary: the kernel refolds the
        // existing block in place. The message view is unchanged, so only the
        // block ledger may advance.
        turn(H, S, conversation, { blockLedger: foldLedger("blk1", ["a1", "b1"], "new summary") });

        const rows = H.db.prepare(
            "SELECT row_type, payload FROM egress_block_flow WHERE session_id = ? ORDER BY op_seq",
        ).all(S) as { row_type: string; payload: string }[];
        assert.deepEqual(rows.map((r) => r.row_type), ["I", "U"]);
        assert.equal(JSON.parse(rows[1]!.payload).summaryText, "new summary");
        assert.equal(egressBlockView(H.db, S).get("blk1")!.summaryText, "new summary");
    } finally {
        close(H);
    }
});
