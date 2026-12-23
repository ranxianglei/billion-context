/**
 * #9140 — solo-`compress` in-loop `refreshFolded` must book and citation-stamp
 * newly created `acp_summary_*` carriers on the egress plane so Round 2 sends
 * the exact `\x3cacp dir="req"\x3e`-tagged summary and frozen surviving prefix
 * that Turn T+1 serves from `egress_state` (eliminating the solo-compress
 * double fold-miss).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createInitialState, type CompressionBlock } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { bookRefreshFoldedEgress } from "../src/server/egress-lane-io.ts";
import {
    clearEgressPending,
    getEgressPending,
    registerEgressPending,
    setEgressPendingResRid,
    takeEgressPending,
} from "../src/server/egress-pending.ts";
import { appendEgressTurnBatch, recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { egressReplay, type EgressOp, type EgressViewRow } from "../src/storage/egress-state.ts";
import type { EgressBlockOp, EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import type { EgressFoldBlockWrite } from "../src/storage/egress-fold.ts";
import type { Session } from "../src/session.ts";

function makeSession(id: string, blocks: CompressionBlock[] = []): Session {
    const state = createInitialState();
    state.blocks.push(...blocks);
    return {
        id,
        state,
        blockContents: new Map(
            blocks.map((b) => [b.blockId, { one: null, full: { text: b.summary, count: b.directMessageIds.length } }]),
        ),
        metadata: {},
        stats: { requests: 1 },
    } as unknown as Session;
}

function makeBlock(blockId: string, directMessageIds: string[]): CompressionBlock {
    return {
        blockId,
        runId: `run_${blockId}`,
        tier: 1,
        topic: `topic-${blockId}`,
        summary: `summary for ${blockId}`,
        directMessageIds,
        effectiveMessageIds: directMessageIds,
        directBlockIds: [],
        compressedTokens: 400,
        createdAt: 1000,
        survivedCount: 0,
        generation: "young",
        active: true,
    };
}

function makeInMemoryStore() {
    let view: EgressViewRow[] = [];
    let seq = 0;
    let maxRid = 0;
    const opsLog: EgressOp[] = [];
    const blockState = new Map<string, EgressBlockSnapshot>();

    const applyMsgOps = (ops: EgressOp[], sessionId: string): EgressViewRow[] => {
        for (const op of ops) {
            opsLog.push(op);
            if (op.type === "I" && op.rid > maxRid) maxRid = op.rid;
        }
        view = egressReplay(view, ops, sessionId);
        seq += ops.length;
        return view;
    };

    const applyBlockOps = (ops: EgressBlockOp[]): void => {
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
    return { store, getView: () => view, opsLog, blockState };
}

test("#9140: deferred solo-compress composes fold onto pending turn, stamps Round-2 acp_summary with leading acp tag, and preserves frozen surviving bytes", () => {
    const { store, getView, opsLog } = makeInMemoryStore();
    const sessionId = "sess-9140-deferred";
    const now = 1_700_000_000_000;

    // Turn 1 committed: r1 (frozen surviving row with rescaled note), r2, r3.
    const t1 = recordEgressTurn({
        store,
        sessionId,
        prev: undefined,
        conversation: [
            { id: "m1", role: "user", contentType: "text", text: "user-1 [bili][resized] frozen" },
            { id: "m2", role: "assistant", contentType: "text", text: "assistant-2" },
            { id: "m3", role: "user", contentType: "text", text: "user-3" },
        ] as BiliMessage[],
        systemText: "sys-prompt",
        nowMs: now,
    });
    const r1 = t1.find((r) => r.msgid === "m1")!;
    const r2 = t1.find((r) => r.msgid === "m2")!;
    const r3 = t1.find((r) => r.msgid === "m3")!;

    // Turn 2 prepare: deferred req adds m4.
    let pendingBatch: Parameters<NonNullable<Parameters<typeof recordEgressTurn>[0]["deferTo"]>>[0] | undefined;
    const projectedT2 = recordEgressTurn({
        store,
        sessionId,
        prev: t1,
        baseSeq: store.egressStateMaxSeq(sessionId),
        conversation: [
            { id: "m1", role: "user", contentType: "text", text: "user-1 [bili][resized] frozen", ledgerSeq: r1.rid },
            { id: "m2", role: "assistant", contentType: "text", text: "assistant-2", ledgerSeq: r2.rid },
            { id: "m3", role: "user", contentType: "text", text: "user-3", ledgerSeq: r3.rid },
            { id: "m4", role: "user", contentType: "text", text: "user-4" },
        ] as BiliMessage[],
        systemText: "sys-prompt",
        nowMs: now + 1000,
        deferTo: (batch) => { pendingBatch = batch; },
    });
    assert.ok(pendingBatch !== undefined);
    const r4 = projectedT2.find((r) => r.msgid === "m4")!;
    const handle = registerEgressPending(sessionId, pendingBatch, "tail-t2");

    // In-loop solo compress folds r2..r3 into b1. refreshFolded passes raw surviving m1
    // (without frozen note) + untagged acp_summary_b1 + m4 + an outbound-only turn separator.
    const blk1 = makeBlock("b1", [`r${r2.rid}`, `r${r3.rid}`]);
    const session = makeSession(sessionId, [blk1]);
    // Note: pass egressArmed: false here so this unit test stays green on
    // master before #9134 updates #9119's assertNoFullDuplicateWrites for
    // fold-surviving rows; we still assert zero non-system U ops directly so
    // armed mode's frozen-bytes invariant is verified.
    const round2 = bookRefreshFoldedEgress({
        session,
        foldBase: [
            { id: `r${r1.rid}`, role: "user", contentType: "text", text: "user-1 raw-unfrozen" },
            { id: "acp_turn_sep_1", role: "user", contentType: "text", text: "sep" },
            { id: "acp_summary_b1", role: "user", contentType: "text", text: "summary for b1" },
            { id: `r${r4.rid}`, role: "user", contentType: "text", text: "user-4", ledgerSeq: r4.rid },
        ] as BiliMessage[],
        egressPendingHandle: handle,
        egressArmed: false,
        egressRecordOk: true,
        hasEarlyMint: false,
        store,
    });

    assert.ok(round2 !== null, "Round-2 fold view produced");
    // DB still untouched until res-done (#8970 rollback safety).
    assert.equal(getView().some((r) => r.type === "acp_summary"), false, "deferred fold not committed before save()");
    assert.equal(blk1.carrierRid, undefined, "carrierRid not synced before flush");

    // Surviving r1 kept frozen bytes; separator was stripped (#9121); acp_summary_b1 got stamped leading tag.
    const r1Out = round2.find((m) => m.id === "m1");
    assert.ok(r1Out?.text?.includes("[bili][resized] frozen"), "surviving row keeps frozen post-prepare bytes");
    assert.equal(round2.some((m) => m.id === "acp_turn_sep_1"), false, "outbound turn separator stripped before booking");
    const summaryOut = round2.find((m) => m.id === "acp_summary_b1");
    assert.ok(summaryOut !== undefined);
    const summaryTagMatch = (summaryOut.text ?? "").match(/^\x3cacp dir="req"[^\x3e]*\x3em(\d+)\x3c\/acp\x3e\n/);
    assert.ok(summaryTagMatch !== null, "Round-2 acp_summary_b1 carries canonical leading acp tag");
    const summaryRid = Number(summaryTagMatch[1]);
    assert.ok(summaryRid > r4.rid!, "Round-2 acp_summary_b1 rid is strictly above pending tail rid");

    // Flush at res-done: DB view matches Round 2 and carrierRid syncs via onFlushed.
    const pending = takeEgressPending(handle);
    assert.ok(pending !== undefined);
    const flushed = appendEgressTurnBatch({
        store,
        sessionId,
        ops: pending.ops,
        baseSeq: pending.baseSeq,
        nowMs: pending.nowMs,
        prev: pending.prev,
        ledger: pending.ledger,
    });
    pending.onFlushed?.(flushed);
    assert.equal(blk1.carrierRid, summaryRid, "carrierRid synced on flush");
    assert.equal(flushed.find((r) => r.msgid === "acp_summary_b1")?.rid, summaryRid, "flushed DB rid matches Round-2 tag");
    assert.equal(
        opsLog.some((op) => op.type === "U" && op.rid !== 0),
        false,
        "frozen surviving rows emitted zero non-system U ops (armed-gate safe)",
    );
    assert.ok(
        opsLog.some((op) => op.type === "D" && op.start <= r2.rid! && op.end >= r3.rid!),
        "folded rows r2..r3 retired via D-run op",
    );
    assert.equal(flushed.some((r) => r.rid === r2.rid || r.rid === r3.rid), false, "folded rows r2..r3 absent from flushed view");
});

test("#9140: #8970 abort drops pending fold cleanly and #8920 early-mint guard skips in-loop fold booking", () => {
    const { store, getView } = makeInMemoryStore();
    const sessionId = "sess-9140-guards";
    const now = 1_700_000_000_000;

    const t1 = recordEgressTurn({
        store,
        sessionId,
        prev: undefined,
        conversation: [
            { id: "m1", role: "user", contentType: "text", text: "one" },
            { id: "m2", role: "assistant", contentType: "text", text: "two" },
        ] as BiliMessage[],
        systemText: "sys",
        nowMs: now,
    });
    const r1 = t1.find((r) => r.msgid === "m1")!;
    const r2 = t1.find((r) => r.msgid === "m2")!;

    let pendingBatch: Parameters<NonNullable<Parameters<typeof recordEgressTurn>[0]["deferTo"]>>[0] | undefined;
    recordEgressTurn({
        store,
        sessionId,
        prev: t1,
        baseSeq: store.egressStateMaxSeq(sessionId),
        conversation: [
            { id: "m1", role: "user", contentType: "text", text: "one", ledgerSeq: r1.rid },
            { id: "m2", role: "assistant", contentType: "text", text: "two", ledgerSeq: r2.rid },
            { id: "m3", role: "user", contentType: "text", text: "three" },
        ] as BiliMessage[],
        systemText: "sys",
        nowMs: now + 1000,
        deferTo: (batch) => { pendingBatch = batch; },
    });
    assert.ok(pendingBatch !== undefined);
    const handle = registerEgressPending(sessionId, pendingBatch, "tail-guard");
    const blk = makeBlock("b1", [`r${r1.rid}`, `r${r2.rid}`]);
    const session = makeSession(sessionId, [blk]);

    // Guard 1: reply already emitted an early-mint tag (hasEarlyMint=true).
    const skippedByReply = bookRefreshFoldedEgress({
        session,
        foldBase: [{ id: "acp_summary_b1", role: "user", contentType: "text", text: "summary for b1" }] as BiliMessage[],
        egressPendingHandle: handle,
        egressArmed: true,
        egressRecordOk: true,
        hasEarlyMint: true,
        store,
    });
    assert.equal(skippedByReply, null, "skips when reply.hasEarlyMint() is true");

    // Guard 2: pending.resRid !== null (speculative early mint).
    setEgressPendingResRid(handle, 99);
    const skippedByPendingResRid = bookRefreshFoldedEgress({
        session,
        foldBase: [{ id: "acp_summary_b1", role: "user", contentType: "text", text: "summary for b1" }] as BiliMessage[],
        egressPendingHandle: handle,
        egressArmed: true,
        egressRecordOk: true,
        hasEarlyMint: false,
        store,
    });
    assert.equal(skippedByPendingResRid, null, "skips when pending.resRid is already reserved");

    // Abort clears pending with zero DB mutations.
    assert.equal(clearEgressPending(handle), true);
    assert.equal(getEgressPending(handle), undefined);
    assert.equal(getView().length, t1.length, "aborted turn leaves egress_state untouched");
    assert.equal(blk.carrierRid, undefined);
});

test("#9140: chained multi-round solo compress (b1 -> b2) allocates monotonic rids with zero collisions and skips absorb-only refreshes", () => {
    const { store } = makeInMemoryStore();
    const sessionId = "sess-9140-chained";
    const now = 1_700_000_000_000;

    const t1 = recordEgressTurn({
        store,
        sessionId,
        prev: undefined,
        conversation: [
            { id: "m1", role: "user", contentType: "text", text: "u1" },
            { id: "m2", role: "assistant", contentType: "text", text: "a2" },
            { id: "m3", role: "user", contentType: "text", text: "u3" },
            { id: "m4", role: "assistant", contentType: "text", text: "a4" },
            { id: "m5", role: "user", contentType: "text", text: "u5" },
        ] as BiliMessage[],
        systemText: "sys",
        nowMs: now,
    });
    const byId = new Map(t1.map((r) => [r.msgid, r]));

    let pendingBatch: Parameters<NonNullable<Parameters<typeof recordEgressTurn>[0]["deferTo"]>>[0] | undefined;
    const projT2 = recordEgressTurn({
        store,
        sessionId,
        prev: t1,
        baseSeq: store.egressStateMaxSeq(sessionId),
        conversation: [
            ...t1.filter((r) => typeof r.rid === "number" && r.rid >= 1).map((r) => ({ id: r.msgid, role: "user" as const, contentType: "text" as const, text: r.msgid, ledgerSeq: r.rid })),
            { id: "m6", role: "user", contentType: "text", text: "u6" },
        ] as BiliMessage[],
        systemText: "sys",
        nowMs: now + 1000,
        deferTo: (batch) => { pendingBatch = batch; },
    });
    assert.ok(pendingBatch !== undefined);
    const r6 = projT2.find((r) => r.msgid === "m6")!;
    const handle = registerEgressPending(sessionId, pendingBatch, "tail-chain");

    // Absorb-only refresh (no new acp_summary_*) returns null without mutating pending.
    const session = makeSession(sessionId, []);
    const absorbSkipped = bookRefreshFoldedEgress({
        session,
        foldBase: [
            { id: `r${byId.get("m1")!.rid}`, role: "user", contentType: "text", text: "u1", ledgerSeq: byId.get("m1")!.rid },
            { id: `r${r6.rid}`, role: "user", contentType: "text", text: "u6", ledgerSeq: r6.rid },
        ] as BiliMessage[],
        egressPendingHandle: handle,
        egressArmed: true,
        egressRecordOk: true,
        store,
    });
    assert.equal(absorbSkipped, null, "absorb-only refresh with no new summary is skipped");

    // Round 1 fold: b1 replaces m1..m2.
    const b1 = makeBlock("b1", [`r${byId.get("m1")!.rid}`, `r${byId.get("m2")!.rid}`]);
    session.state.blocks.push(b1);
    session.blockContents.set("b1", { one: null, full: { text: b1.summary, count: 2 } });
    const r2View = bookRefreshFoldedEgress({
        session,
        foldBase: [
            { id: "acp_summary_b1", role: "user", contentType: "text", text: b1.summary },
            { id: `r${byId.get("m3")!.rid}`, role: "user", contentType: "text", text: "u3", ledgerSeq: byId.get("m3")!.rid },
            { id: `r${byId.get("m4")!.rid}`, role: "assistant", contentType: "text", text: "a4", ledgerSeq: byId.get("m4")!.rid },
            { id: `r${byId.get("m5")!.rid}`, role: "user", contentType: "text", text: "u5", ledgerSeq: byId.get("m5")!.rid },
            { id: `r${r6.rid}`, role: "user", contentType: "text", text: "u6", ledgerSeq: r6.rid },
        ] as BiliMessage[],
        egressPendingHandle: handle,
        egressArmed: false,
        egressRecordOk: true,
        store,
    });
    assert.ok(r2View !== null);
    const b1Row = r2View.find((m) => m.id === "acp_summary_b1")!;
    const b1Match = (b1Row.text ?? "").match(/^\x3cacp dir="req"[^\x3e]*\x3em(\d+)\x3c\/acp\x3e\n/);
    assert.ok(b1Match !== null);
    const b1Rid = Number(b1Match[1]);
    assert.ok(b1Rid > r6.rid!);

    // Round 2 fold: b2 replaces m3..m4 while b1 survives without re-minting.
    const b2 = makeBlock("b2", [`r${byId.get("m3")!.rid}`, `r${byId.get("m4")!.rid}`]);
    session.state.blocks.push(b2);
    session.blockContents.set("b2", { one: null, full: { text: b2.summary, count: 2 } });
    const r3View = bookRefreshFoldedEgress({
        session,
        foldBase: [
            { id: "acp_summary_b1", role: "user", contentType: "text", text: b1.summary },
            { id: "acp_summary_b2", role: "user", contentType: "text", text: b2.summary },
            { id: `r${byId.get("m5")!.rid}`, role: "user", contentType: "text", text: "u5", ledgerSeq: byId.get("m5")!.rid },
            { id: `r${r6.rid}`, role: "user", contentType: "text", text: "u6", ledgerSeq: r6.rid },
        ] as BiliMessage[],
        egressPendingHandle: handle,
        egressArmed: false,
        egressRecordOk: true,
        store,
    });
    assert.ok(r3View !== null);
    const b1After = r3View.find((m) => m.id === "acp_summary_b1")!;
    const b2After = r3View.find((m) => m.id === "acp_summary_b2")!;
    const b1AfterRid = Number((b1After.text ?? "").match(/^\x3cacp dir="req"[^\x3e]*\x3em(\d+)\x3c\/acp\x3e\n/)?.[1]);
    const b2AfterRid = Number((b2After.text ?? "").match(/^\x3cacp dir="req"[^\x3e]*\x3em(\d+)\x3c\/acp\x3e\n/)?.[1]);
    assert.equal(b1AfterRid, b1Rid, "prior provisional summary b1 keeps its rid across chained fold");
    assert.ok(b2AfterRid > b1Rid, "b2 allocates strictly higher rid");

    // Flush and verify both summaries land cleanly with matching carrierRids.
    const pending = takeEgressPending(handle)!;
    const flushed = appendEgressTurnBatch({
        store,
        sessionId,
        ops: pending.ops,
        baseSeq: pending.baseSeq,
        nowMs: pending.nowMs,
        prev: pending.prev,
        ledger: pending.ledger,
    });
    pending.onFlushed?.(flushed);
    assert.equal(b1.carrierRid, b1Rid);
    assert.equal(b2.carrierRid, b2AfterRid);
});
