import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage, CompressibleRange, NudgeDecision } from "acp-kernel";
import { createCore, createInitialState, assignRefs, emptyRefMap, defaultConfig } from "acp-kernel";
import { hideConsumedCompressCalls } from "acp-kernel";
import { parseCompressInput } from "../src/compress-tool.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";

// #8312 e2e: a real pipeline integration test for the t1→t2 distill lifecycle.
//
// Scenario the owner asked for (discussions/8308, "t1 的 compress 被 t2 压缩后应被移除"):
//   1. stuff the context with tier-1 compress folds (all t1),
//   2. force a tier-2 distill that consumes those t1 blocks,
//   3. assert the t1 compress carriers are removed from the live view while the
//      t2 carrier is kept — and that a presence-lost (not distilled) t1 is kept.
//
// This drives the REAL kernel fold (applyRanges) to build blocks — not hand-built
// state — so the assertion reflects what the pipeline actually produces. The only
// simulated step is the host's compressCallId binding (src/plugin.ts:253 /
// kernel compress-tools.ts:160), which applyRanges (the kernel primitive) does not
// perform because it has no tool-call context.

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void; logs: string[] };

function makeCtx(messages: CoreMessage[], overrides?: Record<string, unknown>): Ctx {
    const logs: string[] = [];
    const ctx: Ctx = {
        core: createCore(),
        config: defaultConfig(200000, overrides as never),
        messages,
        session: {
            id: "t1t2-e2e",
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
            pendingRetrievals: [],
        },
        log: (m: string) => { logs.push(m); },
        logs,
    };
    return ctx;
}

function withRefs(ctx: Ctx): Ctx {
    const res = assignRefs(ctx.messages, { existing: emptyRefMap(), nextIndex: 0, egressPlaneOn: false });
    ctx.session.state.messageRefs = res.map;
    return ctx;
}

function textMsg(id: string, role: "user" | "assistant", text: string): CoreMessage {
    return { id, role, contentType: "text", text };
}

function runApply(ctx: Ctx, args: unknown): string {
    return applyRanges(parseCompressInput(args), ctx).text;
}

function offerRange(startRef: string, endRef: string, count: number, tokens = 8000): CompressibleRange {
    return { startRef, endRef, count, tokens, chars: tokens * 4, toolPct: 0, textPct: 100 };
}
function setOffer(ctx: Ctx, ranges: CompressibleRange[]): void {
    ctx.lastNudge = { compressibleRanges: ranges, tier: null } as unknown as NudgeDecision;
}

function compressToolCall(id: string, toolCallId: string, text: string): CoreMessage {
    return { id, role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId, text };
}

const T1_SUMMARY = "TIER1-SUMMARY-PAYLOAD-LONG-ENOUGH-FOR-THE-KERNEL-MIN-LENGTH-CHECK";

test("#8312 e2e: t1 compress carriers consumed by a t2 distill are removed; t2 kept", () => {
    // 12 raw messages — a realistic conversation corpus to fold.
    const msgs = Array.from({ length: 12 }, (_, i) => textMsg(`raw_${i + 1}`, i % 2 === 0 ? "user" : "assistant", "x".repeat(3000)));
    const ctx = withRefs(makeCtx(msgs, { preserveRecentMessages: 2, preserveRecentTokens: 0 }));
    ctx.session.stats.lastInputTokens = 120000;

    // 1. Stuff the context with tier-1 folds: m1–m4 → b1, m5–m8 → b2.
    setOffer(ctx, [offerRange("m00001", "m00004", 4), offerRange("m00005", "m00008", 4)]);
    const r1 = runApply(ctx, { content: [{ startId: "m00001", endId: "m00004", summary: T1_SUMMARY }] });
    assert.ok(r1.startsWith("[Compressed"), `t1 fold 1 failed: ${r1.slice(0, 120)}`);
    const r2 = runApply(ctx, { content: [{ startId: "m00005", endId: "m00008", summary: T1_SUMMARY }] });
    assert.ok(r2.startsWith("[Compressed"), `t1 fold 2 failed: ${r2.slice(0, 120)}`);

    // t1 folds produced two live tier-1 blocks.
    const preState = ctx.session.state;
    const preB1 = preState.blocks.find((b) => b.blockId === "b1")!;
    const preB2 = preState.blocks.find((b) => b.blockId === "b2")!;
    assert.ok(preB1 && preB2, "t1 folds must create b1 and b2");
    assert.equal(preB1.tier, 1);
    assert.equal(preB2.tier, 1);
    assert.equal(preB1.active, true, "t1 blocks live before the distill");
    assert.equal(preB2.active, true);

    // 2. Bind compressCallId the way the host does (applyRanges has no tool-call
    //    ctx). applyRanges clones + reassigns state on every call (stream.ts:1687);
    //    the clone PRESERVES compressCallId, so host-side bindings survive folds.
    preB1.compressCallId = "call-t1-a";
    preB2.compressCallId = "call-t1-b";

    // 3. Force a tier-2 distill that consumes b1 and b2 (b-ref form).
    const r3 = runApply(ctx, { content: `b1–b2 tier-two distillation\n${T1_SUMMARY}` });
    assert.ok(r3.startsWith("[Compressed"), `t2 distill failed: ${r3.slice(0, 120)}`);

    // applyRanges reassigned ctx.session.state to a fresh clone — re-read it.
    const state = ctx.session.state;
    // The host binds the distill carrier's callId after the t2 call returns.
    state.blocks.find((b) => b.blockId === "b3")!.compressCallId = "call-t2";

    const b1 = state.blocks.find((b) => b.blockId === "b1")!;
    const b2 = state.blocks.find((b) => b.blockId === "b2")!;
    const b3 = state.blocks.find((b) => b.blockId === "b3")!;
    assert.ok(b3, "t2 distill must create b3");
    assert.equal(b3.tier, 2);
    assert.deepEqual([...b3.directBlockIds].sort(), ["b1", "b2"], "b3 must directly consume b1 and b2");
    assert.equal(b1.active, false, "b1 consumed by the distill");
    assert.equal(b2.active, false, "b2 consumed by the distill");
    assert.equal(b1.compressCallId, "call-t1-a", "host compressCallId binding survives the distill clone");

    // 4. Build the live message view: the two t1 carriers + the t2 carrier.
    const messages: CoreMessage[] = [
        compressToolCall("mc-a", "call-t1-a", `{ "content": [{ "startId": "m00001", "endId": "m00004", "summary": "${T1_SUMMARY}" }] }`),
        compressToolCall("mc-b", "call-t1-b", `{ "content": [{ "startId": "m00005", "endId": "m00008", "summary": "${T1_SUMMARY}" }] }`),
        compressToolCall("mc-d", "call-t2", `{ "content": "b1–b2 tier-two distillation" }`),
        ...msgs,
    ];

    // 5. Run the real hide logic on the FINAL state.
    const result = hideConsumedCompressCalls(state, messages);
    const keptCallIds = result.messages.filter((m) => m.toolName === "compress").map((m) => m.toolCallId);

    // ASSERTION (the owner's): t1 carriers consumed by t2 are removed; t2 kept.
    assert.ok(!keptCallIds.includes("call-t1-a"), "t1 carrier call-t1-a must be removed (consumed by b3)");
    assert.ok(!keptCallIds.includes("call-t1-b"), "t1 carrier call-t1-b must be removed (consumed by b3)");
    assert.ok(keptCallIds.includes("call-t2"), "t2 carrier call-t2 must be kept");
});

test("#8312 e2e: a presence-lost t1 (NOT distilled) is kept — the #8319 ratchet guard", () => {
    const msgs = Array.from({ length: 12 }, (_, i) => textMsg(`raw_${i + 1}`, i % 2 === 0 ? "user" : "assistant", "x".repeat(3000)));
    const ctx = withRefs(makeCtx(msgs, { preserveRecentMessages: 2, preserveRecentTokens: 0 }));
    ctx.session.stats.lastInputTokens = 120000;

    // One t1 fold → b1, then make it presence-lost WITHOUT a distill consuming it
    // (the block is dropped from state — its messages vanished from the live view).
    setOffer(ctx, [offerRange("m00001", "m00004", 4)]);
    const r1 = runApply(ctx, { content: [{ startId: "m00001", endId: "m00004", summary: T1_SUMMARY }] });
    assert.ok(r1.startsWith("[Compressed"), `t1 fold failed: ${r1.slice(0, 120)}`);
    const state = ctx.session.state;
    const b1 = state.blocks.find((b) => b.blockId === "b1")!;
    b1.compressCallId = "call-t1";
    // Presence-lost: block removed from state entirely (no directBlockIds consumer).
    state.blocks = state.blocks.filter((b) => b.blockId !== "b1");

    const messages: CoreMessage[] = [
        compressToolCall("mc-t1", "call-t1", `{ "content": [{ "startId": "m00001", "endId": "m00004", "summary": "${T1_SUMMARY}" }] }`),
        ...msgs,
    ];

    const result = hideConsumedCompressCalls(state, messages);
    const keptCallIds = result.messages.filter((m) => m.toolName === "compress").map((m) => m.toolCallId);
    // #8319 guard: the carrier for a presence-lost block is KEPT (hiding it would
    // strand the summary and trip the syncBlocks ratchet). Only distilled t1 is removed.
    assert.ok(keptCallIds.includes("call-t1"), "presence-lost t1 carrier must be kept (#8319 ratchet guard)");
});