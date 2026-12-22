/**
 * discussions/8312 (#8312 follow-up, owner-approved B2): the compress →
 * restart cycle must be lossless. The two bugs the owner reproduced by hand
 * (kill the proxy after a compress, restart, observe):
 *   1. EVERY block emitted a spurious U row — the load path rebuilds
 *      state.blocks but NOT blockContents, so buildEgressBlockSnapshots
 *      degraded `full` to {text: summary} and the degraded snapshot differed
 *      from the stored I row.
 *   2. the summary carrier (acp_summary_*) was re-injected into the context —
 *      the snapshot dropped the kernel's compressCallId, so the #4311
 *      duplicate-carrier skip in prune.ts could never fire.
 *
 * The fix (B2, owner ruling 2026-12-05 "不需要兼容历史"): the snapshot now
 * carries the kernel CompressionBlock VERBATIM (`block` field); the load
 * rebuild is an identity map, and content carries forward from the stored I/U
 * row when blockContents is empty. These tests pin:
 *   R1 — after a restart the rebuilt block is IDENTICAL to the kernel block
 *        (compressCallId / topic / generation / survivedCount ride through);
 *   R2 — the next fold after a restart emits ZERO U rows (content carries
 *        forward, no degradation), and the carried content is the REAL one;
 *   R3 — a pre-#8312 row (no `block` field) still reads without throwing
 *        (read-tolerance; pre-GA tables are drop-rebuilt, no migration owed).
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
    type EgressBlockOp,
    type EgressBlockSnapshot,
    type EgressBlockLedgerInput,
} from "../src/storage/egress-block.ts";
import {
    buildEgressViewRows,
    recordEgressTurn,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-restart-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-restart-"));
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
const blockUCount = (db: Harness["db"], sid: string, blockId: string) =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM egress_block_flow WHERE session_id = ? AND block_id = ? AND row_type = 'U'").get(sid, blockId) as { n: number }).n);
const blockMaxSeq = (db: Harness["db"], sid: string) =>
    Number((db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_block_flow WHERE session_id = ?").get(sid) as { mx: number }).mx);

/** A kernel block with the behavioral fields the curated snapshot used to
 *  drop — compressCallId (#4311 skip), topic, generation ("young"|"old"),
 *  survivedCount. This is what a real fold hands the recorder. */
const RICH_BLOCK_ID = "blk1";
function richKernelBlock(): Record<string, unknown> {
    return {
        blockId: RICH_BLOCK_ID,
        runId: "run-1",
        tier: 1,
        topic: "egress-plane",
        summary: "summary of a1, b1",
        directMessageIds: ["a1", "b1"],
        effectiveMessageIds: ["a1", "b1"],
        directBlockIds: [],
        compressedTokens: 100,
        createdAt: 1_000,
        survivedCount: 1,
        generation: "young",
        active: true,
        compressCallId: "call_abc4311",
    };
}
/** Real block content (what blockContents holds live; the carrier that must
 *  survive a restart, not degrade to {text: summary}). */
const REAL_FULL = { text: "REAL FULL CONTENT that must survive the restart", count: 5 };
const REAL_ONE = { text: "one-line", count: 3 };
function richLedger(): EgressBlockLedgerInput {
    return {
        state: { blocks: [richKernelBlock()] },
        blockContents: new Map([[RICH_BLOCK_ID, { one: REAL_ONE, full: REAL_FULL }]]),
    } as unknown as EgressBlockLedgerInput;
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

test("#8312-R1: after a restart the rebuilt block is IDENTICAL to the kernel block (B2 verbatim)", () => {
    const H = open();
    try {
        const S = "s-restart-verbatim";
        // turn 1: the messages the fold will cover.
        turn(H, S, [M("a1", "alpha"), M("b1", "bravo")]);
        // the fold: a rich kernel block + real content lands as an I row.
        turn(H, S, [M("acp_summary_blk1", "summary of a1, b1", "assistant"), M("a1", "alpha"), M("b1", "bravo")], { blockLedger: richLedger() });
        const stored = egressBlockView(H.db, S).get(RICH_BLOCK_ID);
        assert.ok(stored, "the block I row is in the materialized table");
        assert.ok(stored.block, "the snapshot carries the verbatim kernel block");
        assert.equal(stored.block.compressCallId, "call_abc4311");

        // --- the restart ---
        const { blocks } = restart(H, S);
        assert.equal(blocks.length, 1, "exactly one block rebuilds");
        const rb = blocks[0];
        // The #4311 precondition: compressCallId survives (the curated path
        // dropped it → the duplicate-carrier skip could never fire).
        assert.equal(rb.compressCallId, "call_abc4311", "compressCallId rides through the restart (#4311 skip works)");
        // topic / generation / survivedCount — all dropped or corrupted by the
        // curated path (topic: undefined, generation fabricated to 1).
        assert.equal(rb.topic, "egress-plane", "topic survives (was hardcoded undefined)");
        assert.equal(rb.generation, "young", "generation survives verbatim (was fabricated to 1)");
        assert.equal(rb.survivedCount, 1, "survivedCount survives");
        assert.equal(rb.summary, "summary of a1, b1");
        assert.equal(rb.runId, "run-1");
        assert.deepEqual(rb.effectiveMessageIds, ["a1", "b1"]);
        assert.equal(rb.active, true);
    } finally {
        close(H);
    }
});

test("#8312-R2: the next fold after a restart emits ZERO U rows — content carries forward, no degradation", () => {
    const H = open();
    try {
        const S = "s-restart-zeroU";
        turn(H, S, [M("a1", "alpha"), M("b1", "bravo")]);
        turn(H, S, [M("acp_summary_blk1", "summary of a1, b1", "assistant"), M("a1", "alpha"), M("b1", "bravo")], { blockLedger: richLedger() });
        const blocksBefore = blockFlowCount(H.db, S);
        assert.equal(blocksBefore, 1, "one I row before the restart");

        // --- the restart: state.blocks rebuilds, blockContents is EMPTY ---
        const { blocks } = restart(H, S);
        // The next fold: the kernel hands the rebuilt state with an EMPTY
        // blockContents map (it is not persisted for egress sessions).
        const ledger = { state: { blocks }, blockContents: new Map() } as unknown as EgressBlockLedgerInput;
        const prevBlocks = egressBlockView(H.db, S);
        const current = buildEgressBlockSnapshots(ledger, prevBlocks);
        const ops = diffBlockSet(prevBlocks, current);

        // The carried content is the REAL one — not the degraded {text: summary}.
        const cur = current.get(RICH_BLOCK_ID);
        assert.ok(cur, "the block is still in the current set");
        assert.deepEqual(JSON.parse(cur.full), REAL_FULL, "full carries the REAL content forward (no {text:summary} degradation)");
        assert.deepEqual(JSON.parse(cur.one as string), REAL_ONE, "one carries forward");
        // No U row: the carried snapshot is identical to the stored I row on
        // every field snapshotEqual compares.
        assert.equal(ops.filter((o) => o.type === "U").length, 0, "ZERO U rows after a restart (phenomenon 1 fixed)");

        // End-to-end: a real turn after the restart writes no block U either.
        const before = blockFlowCount(H.db, S);
        turn(H, S, [M("acp_summary_blk1", "summary of a1, b1", "assistant"), M("a1", "alpha"), M("b1", "bravo"), M("c1", "charlie")], { blockLedger: ledger });
        assert.equal(blockFlowCount(H.db, S), before, "a post-restart turn adds no block row");
        assert.equal(blockUCount(H.db, S, RICH_BLOCK_ID), 0, "no U row for blk1 across the restart");
    } finally {
        close(H);
    }
});

test("#8312-R3: a pre-#8312 row (no `block` field) still reads without throwing (read-tolerance)", () => {
    const H = open();
    try {
        const S = "s-restart-legacy";
        // A snapshot in the OLD shape — curated fields, no verbatim `block`.
        const legacy: EgressBlockOp = {
            type: "I",
            blockId: "legacy1",
            snapshot: {
                tier: 1,
                coveredRanges: [{ start: 1, end: 2 }],
                supersedesBlockId: null,
                active: true,
                reaped: false,
                one: null,
                full: JSON.stringify({ text: "legacy full", count: 1 }),
                summaryText: "legacy summary",
                runId: "run-old",
                effectiveMessageIds: ["m1"],
                directMessageIds: ["m1"],
                directBlockIds: [],
                compressedTokens: 10,
                createdAt: 500,
                survivedCount: 2,
                generation: null,
            },
        };
        egressBlockAppend(H.db, S, [legacy], JSON.stringify({ blocks: [] }), now);
        // Replay + rebuild must not throw; the legacy curated path fills in.
        const { blocks } = restart(H, S);
        assert.equal(blocks.length, 1, "the legacy row rebuilds");
        assert.equal(blocks[0].blockId, "legacy1");
        assert.equal(blocks[0].summary, "legacy summary");
        assert.equal(blocks[0].runId, "run-old");
        assert.equal(blocks[0].survivedCount, 2);
        // The legacy path's known artifacts (documented, not fixed for old rows):
        assert.equal(blocks[0].topic, undefined, "legacy rows keep topic:undefined (pre-GA, drop-rebuilt)");
        assert.equal(blocks[0].generation, 1, "legacy rows fabricate generation:1 (pre-GA, drop-rebuilt)");
    } finally {
        close(H);
    }
});

test("#9120-R1: a pre-#9120 row (startSeq/endSeq span, no coveredRanges) reads via the compat shim", () => {
    const H = open();
    try {
        const S = "s-restart-legacy-span";
        // An OLD-shape snapshot as stored before #9120 — a single span plus
        // msgid coords, no coveredRanges. parseSnapshot's shim lifts
        // startSeq/endSeq into the one-interval form; the msgid coords are
        // ignored (retired, not migrated).
        const legacy = {
            type: "I",
            blockId: "legacy-span",
            snapshot: {
                tier: 1,
                startMsgid: "m1",
                startSeq: 1,
                endMsgid: "m2",
                endSeq: 2,
                supersedesBlockId: null,
                active: true,
                reaped: false,
                one: null,
                full: JSON.stringify({ text: "legacy span full", count: 1 }),
                summaryText: "legacy span summary",
                runId: "run-old-span",
                effectiveMessageIds: ["m1", "m2"],
                directMessageIds: ["m1", "m2"],
                directBlockIds: [],
                compressedTokens: 10,
                createdAt: 500,
                survivedCount: 0,
                generation: null,
            },
        } as unknown as EgressBlockOp;
        egressBlockAppend(H.db, S, [legacy], JSON.stringify({ blocks: [] }), now);
        const { blocks } = restart(H, S);
        assert.equal(blocks.length, 1, "the legacy-span row rebuilds");
        assert.deepEqual(blocks[0].coveredRanges, [{ start: 1, end: 2 }], "the old single span lifts into the multi-interval form");
    } finally {
        close(H);
    }
});

test("#9120-R2: an unproven legacy row (startSeq/endSeq 0/0, no coveredRanges) reads as [] — no phantom claim", () => {
    const H = open();
    try {
        const S = "s-restart-unproven";
        // The honest "unproven fold" shape stored before #9120: no coveredRanges
        // and the 0/0 sentinel span. The shim must NOT lift 0/0 into a
        // [{start:0,end:0}] phantom claim — the docs (deprecations,
        // egress-block-flow) promise "a 0/0 row reads as []".
        const unproven = {
            type: "I",
            blockId: "unproven-span",
            snapshot: {
                tier: 1,
                startMsgid: null,
                startSeq: 0,
                endMsgid: null,
                endSeq: 0,
                supersedesBlockId: null,
                active: true,
                reaped: false,
                one: null,
                full: JSON.stringify({ text: "unproven full", count: 1 }),
                summaryText: "unproven summary",
                runId: "run-unproven",
                effectiveMessageIds: [],
                directMessageIds: [],
                directBlockIds: [],
                compressedTokens: 10,
                createdAt: 500,
                survivedCount: 0,
                generation: null,
            },
        } as unknown as EgressBlockOp;
        egressBlockAppend(H.db, S, [unproven], JSON.stringify({ blocks: [] }), now);
        const { blocks } = restart(H, S);
        assert.equal(blocks.length, 1, "the unproven row rebuilds");
        assert.deepEqual(blocks[0].coveredRanges, [], "0/0 reads as [] — no phantom coverage claim");
    } finally {
        close(H);
    }
});
