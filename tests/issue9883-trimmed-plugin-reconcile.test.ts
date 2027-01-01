// billion-context#9883 regression (review A): the proxy-side carrier-identity
// consumers must key on the range the call REQUESTED, not the block's actual
// covered frontier. After #9883 startRef/endRef record actual coverage, which
// integrity withdrawal / carrier protection can shrink below the request. A
// trimmed legacy plugin fold (synthetic plugin_<ts> id) re-sent by the host
// quotes the REQUESTED range; keying on the covered frontier missed the match,
// so reconcile failed and the acp_summary anchor rode the wire ALONGSIDE the
// live carrier — duplicating the summary (the exact bloat class #9883 fixes).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createInitialState, type CoreMessage, type CompressionBlock } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";
import { _setStoreForTest } from "../src/persist.ts";
import { reconcilePluginFoldCallIds, isPluginFoldCallId } from "../src/plugin.ts";
import { stripKernelSummaries } from "../src/server.ts";

_setStoreForTest(new (await import("../src/persist.ts")).SessionStore({ enabled: true }));

function makeSession(): Session {
    return {
        id: `issue9883-${randomUUID()}`,
        meta: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 15000, compressCreditTokens: 0, contextTokens: 0 },
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
    };
}

// A trimmed fold: actual coverage m8..m10, request m5..m10 (leading residue withdrawn).
function trimmedBlock(o: Partial<CompressionBlock> = {}): CompressionBlock {
    return {
        blockId: "b1", runId: "run_b1", tier: 1, summary: "summary",
        directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
        compressedTokens: 1000, createdAt: Date.now(), survivedCount: 0,
        generation: "young", active: true, compressCallId: "plugin_fold_1",
        startRef: "m00008", endRef: "m00010",
        requestedStartRef: "m00005", requestedEndRef: "m00010",
        ...o,
    } as CompressionBlock;
}

function toolCall(id: string, text: string): CoreMessage {
    return { id: `tc_${id}`, role: "assistant", contentType: "tool-call", toolCallId: id, toolName: "compress", text };
}
function toolResult(id: string, text: string): CoreMessage {
    return { id: `tr_${id}`, role: "tool", contentType: "tool-result", toolCallId: id, text };
}
const RECEIPT = "[Compressed 1 range]\n · b1 full summary (m00005–m00010): task setup";

test("#9883: trimmed plugin fold reconciles to the re-sent carrier quoting the REQUESTED range", () => {
    const session = makeSession();
    const block = trimmedBlock();
    session.state.blocks.push(block);
    assert.ok(isPluginFoldCallId(block.compressCallId));
    // Host re-sends the compress call quoting the REQUESTED range m5..m10.
    const args = JSON.stringify({ content: [{ startId: "m00005", endId: "m00010", summary: "task setup" }] });
    const messages: CoreMessage[] = [toolCall("call_real", args), toolResult("call_real", RECEIPT)];
    const changed = reconcilePluginFoldCallIds(session, messages);
    assert.equal(changed, 1, "reconcile must match by requested range, not covered frontier");
    assert.equal(block.compressCallId, "call_real");
    assert.ok(!isPluginFoldCallId(block.compressCallId));
});

test("#9883: legacy trimmed block without requested refs falls back to startRef/endRef for reconcile", () => {
    const session = makeSession();
    // Pre-#9883 persistence: startRef/endRef hold the request; no requested refs.
    const block = trimmedBlock({ startRef: "m00005", endRef: "m00010", requestedStartRef: undefined, requestedEndRef: undefined });
    session.state.blocks.push(block);
    const args = JSON.stringify({ content: [{ startId: "m00005", endId: "m00010", summary: "task setup" }] });
    const messages: CoreMessage[] = [toolCall("call_real", args), toolResult("call_real", RECEIPT)];
    assert.equal(reconcilePluginFoldCallIds(session, messages), 1, "legacy fallback keeps reconcile working");
    assert.equal(block.compressCallId, "call_real");
});

// --- stripKernelSummaries half ---
function bmsg(partial: Partial<BiliMessage> & { id: string }): BiliMessage {
    return { role: "user", contentType: "text", text: "x", ...partial } as BiliMessage;
}
const summaryAnchor = (blockId: string): BiliMessage => bmsg({ id: `acp_summary_${blockId}`, role: "system", text: "summary" });
const bToolCall = (id: string, args: string): BiliMessage => bmsg({ id: `tc_${id}`, role: "assistant", contentType: "tool-call", toolCallId: id, toolName: "compress", text: args });

test("#9883: trimmed plugin fold's anchor is stripped when the re-sent carrier quotes the REQUESTED range", () => {
    const state = createInitialState();
    state.blocks.push(trimmedBlock());
    const args = JSON.stringify({ content: [{ startId: "m00005", endId: "m00010", summary: "s" }] });
    const messages = [summaryAnchor("b1"), bToolCall("call_real", args), bmsg({ id: "u0", text: "tail" })];
    const out = stripKernelSummaries(messages, state);
    // The live carrier quotes the request -> anchor is redundant -> stripped (no duplication).
    assert.deepEqual(out.map((m) => m.id), ["tc_call_real", "u0"], "anchor must be stripped, not duplicated");
});

test("#9883: legacy trimmed block without requested refs still strips via fallback", () => {
    const state = createInitialState();
    state.blocks.push(trimmedBlock({ startRef: "m00005", endRef: "m00010", requestedStartRef: undefined, requestedEndRef: undefined }));
    const args = JSON.stringify({ content: [{ startId: "m00005", endId: "m00010", summary: "s" }] });
    const messages = [summaryAnchor("b1"), bToolCall("call_real", args), bmsg({ id: "u0", text: "tail" })];
    const out = stripKernelSummaries(messages, state);
    assert.deepEqual(out.map((m) => m.id), ["tc_call_real", "u0"]);
});
