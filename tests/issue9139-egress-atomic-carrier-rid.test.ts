/**
 * #9139 — fold transactions must persist CompressionBlock.carrierRid atomically
 * inside appendEgressTurnBatch -> computeFoldBlockPlan -> buildEgressBlockSnapshots
 * instead of leaving carrierRid undefined until a follow-up turn emits a redundant
 * block U op.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createInitialState, type CompressionBlock, type CoreMessage } from "acp-kernel";
import {
    buildEgressBlockSnapshots,
    type EgressBlockLedgerInput,
    type EgressBlockOp,
    type EgressBlockSnapshot,
} from "../src/storage/egress-block.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { egressReplay, type EgressOp, type EgressViewRow } from "../src/storage/egress-state.ts";
import type { EgressFoldBlockWrite } from "../src/storage/egress-fold.ts";

function makeBlock(blockId: string, carrierRid?: number): CompressionBlock {
    return {
        blockId,
        runId: "r1",
        tier: 1,
        topic: "fold-topic",
        summary: "summary body",
        directMessageIds: ["r1", "r2"],
        effectiveMessageIds: ["r1", "r2"],
        directBlockIds: [],
        compressedTokens: 500,
        createdAt: 1000,
        survivedCount: 0,
        generation: "young",
        active: true,
        ...(carrierRid !== undefined ? { carrierRid } : {}),
    };
}

function makeInMemoryFoldStore() {
    let view: EgressViewRow[] = [];
    let seq = 0;
    let maxRid = 0;
    const blockState = new Map<string, EgressBlockSnapshot>();
    const recordedBlockBatches: EgressBlockOp[][] = [];

    const applyMsgOps = (ops: EgressOp[], sessionId: string): EgressViewRow[] => {
        for (const op of ops) {
            if (op.type === "I" && op.rid > maxRid) maxRid = op.rid;
        }
        view = egressReplay(view, ops, sessionId);
        seq += ops.length;
        return view;
    };

    const applyBlockOps = (ops: EgressBlockOp[]): void => {
        recordedBlockBatches.push(ops);
        for (const op of ops) {
            if (op.type === "D") blockState.delete(op.blockId);
            else blockState.set(op.blockId, op.snapshot);
        }
    };

    const store: EgressOpLogStore = {
        egressStateView: () => view,
        egressStateMaxSeq: () => seq,
        egressStateMaxRid: () => maxRid,
        egressAppendTurn: (sessionId, ops) => applyMsgOps(ops, sessionId),
        egressBlockView: () => new Map(blockState),
        egressBlockAppendOps: (_sessionId, ops) => {
            applyBlockOps(ops);
            return ops.map((_, i) => i + 1);
        },
        egressAppendFold: (sessionId, ops, _expectedSeq, _nowMs, blockWrite: EgressFoldBlockWrite | null) => {
            const nextView = applyMsgOps(ops, sessionId);
            if (blockWrite !== null) applyBlockOps(blockWrite.ops);
            return nextView;
        },
    };
    return { store, blockState, recordedBlockBatches };
}

test("#9139: buildEgressBlockSnapshots stamps carrierRid without mutating the caller CompressionBlock", () => {
    const state = createInitialState();
    const blk = makeBlock("b1");
    state.blocks.push(blk);
    const ledger: EgressBlockLedgerInput = {
        state,
        blockContents: new Map([["b1", { one: null, full: { text: "summary body", count: 2 } }]]),
    };

    const snaps = buildEgressBlockSnapshots(ledger, undefined, new Map([["b1", 42]]));
    const snap = snaps.get("b1");
    assert.ok(snap !== undefined, "snapshot created for b1");
    assert.equal(snap.block?.carrierRid, 42, "persisted snapshot carries booked carrierRid");
    assert.equal(blk.carrierRid, undefined, "caller CompressionBlock is not mutated in place");
});

test("#9139: fold transaction persists carrierRid atomically in I op and subsequent turn emits zero block U ops", () => {
    const { store, blockState, recordedBlockBatches } = makeInMemoryFoldStore();
    const sessionId = "sess-9139-atomic";
    const now = 1_700_000_000_000;

    // Turn 1: book initial messages r1, r2, r3.
    const t1 = recordEgressTurn({
        store,
        sessionId,
        prev: undefined,
        conversation: [
            { id: "m1", role: "user", contentType: "text", text: "first" },
            { id: "m2", role: "assistant", contentType: "text", text: "second" },
            { id: "m3", role: "user", contentType: "text", text: "third" },
        ] as CoreMessage[],
        systemText: "sys",
        nowMs: now,
    });
    assert.ok(t1.length >= 4);

    // Turn 2 (fold): replace r1..r2 with acp_summary_b1 (carrierRid not yet set on blk).
    const state = createInitialState();
    const blk = makeBlock("b1"); // carrierRid === undefined before recordEgressTurn returns
    state.blocks.push(blk);
    const ledger: EgressBlockLedgerInput = {
        state,
        blockContents: new Map([["b1", { one: null, full: { text: "summary body", count: 2 } }]]),
    };
    const r3 = t1.find((r) => r.msgid === "m3");
    assert.ok(r3 !== undefined);

    const t2 = recordEgressTurn({
        store,
        sessionId,
        prev: t1,
        conversation: [
            { id: "acp_summary_b1", role: "user", contentType: "text", text: "summary body" },
            { id: "m3", role: "user", contentType: "text", text: "third", ledgerSeq: r3.rid } as CoreMessage,
        ] as CoreMessage[],
        systemText: "sys",
        nowMs: now + 1000,
        fold: true,
        blockLedger: ledger,
    });

    const summaryRow = t2.find((r) => r.type === "acp_summary");
    assert.ok(summaryRow !== undefined && typeof summaryRow.rid === "number" && summaryRow.rid > 0, "summary carrier booked in fold turn");
    assert.equal(recordedBlockBatches.length, 1, "fold wrote exactly one atomic block batch");
    assert.equal(recordedBlockBatches[0]!.length, 1);
    assert.equal(recordedBlockBatches[0]![0]!.type, "I");
    assert.equal(
        blockState.get("b1")?.block?.carrierRid,
        summaryRow.rid,
        "egress_block_state I snapshot carries carrierRid atomically in the fold txn",
    );

    // Simulate post-return syncCarrierRidsFromLedger and run Turn 3 with a new user message.
    blk.carrierRid = summaryRow.rid;
    const t3 = recordEgressTurn({
        store,
        sessionId,
        prev: t2,
        conversation: [
            { id: "acp_summary_b1", role: "user", contentType: "text", text: "summary body", ledgerSeq: summaryRow.rid } as CoreMessage,
            { id: "m3", role: "user", contentType: "text", text: "third", ledgerSeq: r3.rid } as CoreMessage,
            { id: "m4", role: "user", contentType: "text", text: "fourth" },
        ] as CoreMessage[],
        systemText: "sys",
        nowMs: now + 2000,
        blockLedger: ledger,
    });
    assert.ok(t3.length > t2.length);
    assert.equal(
        recordedBlockBatches.length,
        1,
        "subsequent turn must emit zero redundant block U ops when carrierRid was persisted atomically",
    );
});
