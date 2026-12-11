import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createInitialState, type CompressionBlock, type CompressionState, type CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { stripKernelSummaries } from "../src/server.ts";
import { reconcilePluginFoldCallIds } from "../src/plugin.ts";
import { judgeInboundOutbound } from "../src/invariant-judge.ts";
import { _setStoreForTest } from "../src/persist.ts";
import type { Session } from "../src/session.ts";

_setStoreForTest(new (await import("../src/persist.ts")).SessionStore({ enabled: false }));

function msg(partial: Partial<BiliMessage> & { id: string }): BiliMessage {
    return { role: "user", contentType: "text", text: "x", ...partial } as BiliMessage;
}
const summaryMsg = (blockId: string): BiliMessage => msg({ id: `acp_summary_${blockId}`, role: "system", text: "summary" });
const tailMsg = (n: number): BiliMessage => msg({ id: `u${n}`, text: "tail" });
const toolCallMsg = (toolCallId: string, toolName: string, text: string): BiliMessage =>
    msg({ id: `tc_${toolCallId}`, role: "assistant", contentType: "tool-call", toolCallId, toolName, text });

function makeState(blocks: Array<Partial<CompressionBlock>>): CompressionState {
    const s = createInitialState();
    s.blocks = blocks.map((b, i) => ({ blockId: `b${i}`, ...b }) as CompressionBlock);
    return s;
}

function makeSession(): Session {
    return {
        id: `mcp-carrier-${randomUUID()}`,
        meta: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 15000, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
}

test("stripKernelSummaries recognizes mcp__bili__compress with line-format content", () => {
    const lineArgs = JSON.stringify({ content: "m00150–m00220 topic\nConcise summary body" });
    const messages = [
        summaryMsg("b1"),
        toolCallMsg("call_mcp_1", "mcp__bili__compress", lineArgs),
        tailMsg(0),
    ];
    const state = makeState([
        { blockId: "b1", active: true, compressCallId: "plugin_1001", startRef: "m00150", endRef: "m00220" },
    ]);
    assert.deepEqual(stripKernelSummaries(messages, state).map((m) => m.id), ["tc_call_mcp_1", "u0"]);
});

test("stripKernelSummaries keeps anchor fail-safe when multiple calls or blocks claim the same range", () => {
    const lineArgs = JSON.stringify({ content: "m00150–m00220 topic\nSummary body" });

    // Ambiguity 1: two distinct compress calls quote the same range.
    const twoCalls = [
        summaryMsg("b1"),
        toolCallMsg("call_1", "mcp__bili__compress", lineArgs),
        toolCallMsg("call_2", "mcp__bili__compress", lineArgs),
        tailMsg(0),
    ];
    const singleBlock = makeState([
        { blockId: "b1", active: true, compressCallId: "plugin_1001", startRef: "m00150", endRef: "m00220" },
    ]);
    assert.deepEqual(
        stripKernelSummaries(twoCalls, singleBlock).map((m) => m.id),
        ["acp_summary_b1", "tc_call_1", "tc_call_2", "u0"],
    );

    // Ambiguity 1b: bare "compress" positive control + two-call ambiguity guard
    // (pins the ambiguity guard independently of MCP tool-name recognition).
    const oneBareCall = [
        summaryMsg("b1"),
        toolCallMsg("call_bare_1", "compress", lineArgs),
        tailMsg(0),
    ];
    assert.deepEqual(
        stripKernelSummaries(oneBareCall, singleBlock).map((m) => m.id),
        ["tc_call_bare_1", "u0"],
    );
    const twoBareCalls = [
        summaryMsg("b1"),
        toolCallMsg("call_bare_1", "compress", lineArgs),
        toolCallMsg("call_bare_2", "compress", lineArgs),
        tailMsg(0),
    ];
    assert.deepEqual(
        stripKernelSummaries(twoBareCalls, singleBlock).map((m) => m.id),
        ["acp_summary_b1", "tc_call_bare_1", "tc_call_bare_2", "u0"],
    );

    // Ambiguity 2: two active blocks share the same startRef/endRef.
    const oneCall = [
        summaryMsg("b1"),
        summaryMsg("b2"),
        toolCallMsg("call_1", "mcp__bili__compress", lineArgs),
        tailMsg(0),
    ];
    const twoBlocks = makeState([
        { blockId: "b1", active: true, compressCallId: "plugin_1001", startRef: "m00150", endRef: "m00220" },
        { blockId: "b2", active: true, compressCallId: "plugin_1002", startRef: "m00150", endRef: "m00220" },
    ]);
    assert.deepEqual(
        stripKernelSummaries(oneCall, twoBlocks).map((m) => m.id),
        ["acp_summary_b1", "acp_summary_b2", "tc_call_1", "u0"],
    );
});

test("reconcilePluginFoldCallIds unwraps JSON-serialized MCP structuredContent receipts", () => {
    const session = makeSession();
    const block: CompressionBlock = {
        blockId: "b1",
        runId: "run_b1",
        tier: 1,
        summary: "summary",
        directMessageIds: [],
        effectiveMessageIds: [],
        directBlockIds: [],
        compressedTokens: 1000,
        createdAt: Date.now(),
        survivedCount: 0,
        generation: "young",
        active: true,
        compressCallId: "plugin_fold_42",
        startRef: "m00150",
        endRef: "m00220",
    };
    session.state.blocks.push(block);

    const structuredReceipt = JSON.stringify({
        text: "[Compressed 1 range]\n · b1 full summary (m00150–m00220): task setup",
        outcome: "applied",
        blocksCreated: 1,
    });
    const messages: CoreMessage[] = [
        {
            id: "tc_1",
            role: "assistant",
            contentType: "tool-call",
            toolCallId: "toolu_mcp_42",
            toolName: "mcp__bili__compress",
            text: JSON.stringify({ content: "m00150–m00220 task setup\nsummary body" }),
        },
        {
            id: "tr_1",
            role: "tool",
            contentType: "tool-result",
            toolCallId: "toolu_mcp_42",
            toolName: "mcp__bili__compress",
            text: structuredReceipt,
        },
    ];

    const changed = reconcilePluginFoldCallIds(session, messages);
    assert.equal(changed, 1);
    assert.equal(block.compressCallId, "toolu_mcp_42");
});

test("invariant-judge recognizes MCP JSON structuredContent compress receipt as a valid fold carrier", () => {
    const structuredReceipt = JSON.stringify({
        text: "[Compressed 1 range]\n · b1 full summary (m00002–m00003): old work",
        outcome: "applied",
        blocksCreated: 1,
    });
    const entry: CoreMessage[] = [
        { id: "m1", role: "user", contentType: "text", text: "first prompt" },
        { id: "m2", role: "assistant", contentType: "text", text: "old step 1" },
        { id: "m3", role: "user", contentType: "text", text: "old step 2" },
        {
            id: "m4",
            role: "assistant",
            contentType: "tool-call",
            toolCallId: "toolu_mcp_1",
            toolName: "mcp__bili__compress",
            text: JSON.stringify({ content: "m00002–m00003 old work\nfolded summary" }),
        },
        {
            id: "m5",
            role: "tool",
            contentType: "tool-result",
            toolCallId: "toolu_mcp_1",
            toolName: "mcp__bili__compress",
            text: structuredReceipt,
        },
        { id: "m6", role: "user", contentType: "text", text: "next task" },
    ];
    // Outbound dropped folded m2 & m3; the MCP compress call + structuredContent receipt remain.
    const exit: CoreMessage[] = [entry[0]!, entry[3]!, entry[4]!, entry[5]!];
    const coveredIds = new Set(["m2", "m3"]);
    const verdict = judgeInboundOutbound(entry, exit, { coveredIds });
    assert.equal(verdict.ok, true, `expected I1 pass with structuredContent receipt, got ${JSON.stringify(verdict.violations)}`);

    // Negative control: refused structuredContent receipt must NOT mark the folded regime.
    const refusedExit: CoreMessage[] = [
        entry[0]!,
        entry[3]!,
        { ...entry[4]!, text: JSON.stringify({ text: "[Compression FAILED: nothing compressed]", outcome: "refused" }) },
        entry[5]!,
    ];
    const refusedVerdict = judgeInboundOutbound(entry, refusedExit, { coveredIds });
    assert.equal(refusedVerdict.ok, false, "refused structuredContent receipt must not pass I1");
});
