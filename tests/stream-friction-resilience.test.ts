import { test } from "node:test";
import assert from "node:assert/strict";
import { assignRefs, createCore, createInitialState, emptyRefMap, type Config, type CoreMessage } from "acp-kernel";
import { rewriteJsonResponse, rewriteJsonResponseAsync, applyRanges } from "../src/stream.ts";
import { rewriteOpenaiJsonResponse } from "../src/stream-openai.ts";
import { rewriteResponsesJsonResponse } from "../src/stream-responses.ts";
import { rewriteGoogleJsonResponseAsync } from "../src/stream-google.ts";
import type { Session } from "../src/session.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { storeUnpromptedGate } from "../src/unprompted-gate.ts";

function makeTestCtx(id = "test-friction", customMessages?: CoreMessage[]) {
    const core = createCore();
    const config = { modelContextLimit: 200000, compress: { minCompressRange: 100 } } as Config;
    const session: Session = {
        id,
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
    };
    const logs: string[] = [];
    const messages: CoreMessage[] = customMessages ?? [
        { id: "m1", role: "user" as const, contentType: "text" as const, text: "hello ".repeat(30) },
        { id: "m2", role: "assistant" as const, contentType: "text" as const, text: "world ".repeat(30) },
        { id: "m3", role: "user" as const, contentType: "text" as const, text: "next question" },
    ];
    return {
        ctx: {
            core,
            config,
            messages,
            session,
            log: (msg: string) => { logs.push(msg); },
        },
        logs,
    };
}

const INVALID_COMPRESS_ARGS = {
    content: "m99998–m99999\ninvalid non-existent range",
};

const VALID_COMPRESS_ARGS = {
    content: "m00001–m00002\nvalid summary of initial turns",
};

// ── Anthropic non-stream rewriter ─────────────────────────────────────────────

test("anthropic: proxy-only failed compress is suppressed and emits non-empty valid text block + records server-side failure streak", () => {
    const { ctx, logs } = makeTestCtx("anth-fail-only");
    const body = {
        id: "msg_test",
        type: "message",
        role: "assistant",
        content: [
            { type: "tool_use", id: "call_compress", name: "compress", input: INVALID_COMPRESS_ARGS },
        ],
        stop_reason: "tool_use",
    };

    const rewritten = rewriteJsonResponse(structuredClone(body), ctx) as {
        content: Array<{ type: string; text?: string }>;
        stop_reason: string;
    };

    assert.equal(rewritten.content.length, 1, "must not leave Anthropic content array empty");
    assert.deepEqual(rewritten.content[0], { type: "text", text: "" });
    assert.equal(rewritten.stop_reason, "end_turn");
    assert.ok(logs.some((l) => l.includes("[warn: proxy tool suppressed]")));
    assert.ok(Array.isArray(ctx.session.metadata.compressFailKeys) && ctx.session.metadata.compressFailKeys.length === 1, "server-side failure tracking remains intact");
});

test("anthropic: refused compress without FAILED substring (compress.requireNudge) is suppressed by structured outcome", () => {
    const { ctx } = makeTestCtx("anth-refused-nudge");
    ctx.session.state.messageRefs = assignRefs(ctx.messages, { existing: emptyRefMap(), nextIndex: 0 }).map;
    storeUnpromptedGate(ctx.session, { nudgeInjected: false, requireNudge: true, requireRecommendation: false });

    const body = {
        id: "msg_refused",
        type: "message",
        role: "assistant",
        content: [
            { type: "text", text: "Continuing task." },
            { type: "tool_use", id: "call_compress", name: "compress", input: VALID_COMPRESS_ARGS },
        ],
        stop_reason: "tool_use",
    };

    const rewritten = rewriteJsonResponse(structuredClone(body), ctx) as {
        content: Array<{ type: string; text?: string }>;
        stop_reason: string;
    };

    assert.deepEqual(rewritten.content, [{ type: "text", text: "Continuing task." }]);
    assert.equal(rewritten.stop_reason, "end_turn");
});

test("anthropic: mixed failed proxy tool + real tool_use keeps only the real tool_use without synthetic empty text", () => {
    const { ctx } = makeTestCtx("anth-mixed");
    const realTool = { type: "tool_use", id: "call_real", name: "read_file", input: { path: "README.md" } };
    const body = {
        id: "msg_mixed",
        type: "message",
        role: "assistant",
        content: [
            { type: "tool_use", id: "call_compress", name: "compress", input: INVALID_COMPRESS_ARGS },
            realTool,
        ],
        stop_reason: "tool_use",
    };

    const rewritten = rewriteJsonResponse(structuredClone(body), ctx) as {
        content: Array<{ type: string; name?: string; text?: string }>;
        stop_reason: string;
    };

    assert.deepEqual(rewritten.content, [realTool]);
    assert.equal(rewritten.stop_reason, "tool_use");
});

test("anthropic: successful decompress whose restored content contains FAILED: and Compression FAILED is preserved (no false-positive data loss)", () => {
    const { ctx } = makeTestCtx("anth-decompress-fp", [
        { id: "m1", role: "user", contentType: "text", text: "build log: test FAILED: assertion error; Compression FAILED in child runner. ".repeat(10) },
        { id: "m2", role: "assistant", contentType: "text", text: "acknowledged failure trace. ".repeat(15) },
        { id: "m3", role: "user", contentType: "text", text: "restore the exact error log" },
    ]);
    ctx.session.state.messageRefs = assignRefs(ctx.messages, { existing: emptyRefMap(), nextIndex: 0 }).map;
    const folded = applyRanges(parseCompressInput(VALID_COMPRESS_ARGS), ctx);
    assert.equal(folded.outcome, "applied");

    const body = {
        id: "msg_decompress",
        type: "message",
        role: "assistant",
        content: [
            { type: "tool_use", id: "call_decompress", name: "decompress", input: { blockId: "b1" } },
        ],
        stop_reason: "tool_use",
    };

    const rewritten = rewriteJsonResponse(structuredClone(body), ctx) as {
        content: Array<{ type: string; text?: string }>;
        stop_reason: string;
    };

    const textBlocks = rewritten.content.filter((c) => c.type === "text");
    assert.equal(textBlocks.length, 1);
    assert.ok(textBlocks[0].text?.includes("test FAILED: assertion error"), `Expected restored text preserved, got: ${textBlocks[0].text}`);
    assert.ok(textBlocks[0].text?.includes("Compression FAILED in child runner"), `Expected restored text preserved, got: ${textBlocks[0].text}`);
    assert.equal(rewritten.stop_reason, "end_turn");
});

test("anthropic: failed decompress (outcome=failure) is suppressed while successful compress (outcome=applied) is preserved", async () => {
    const { ctx } = makeTestCtx("anth-decompress-fail");
    ctx.session.state.messageRefs = assignRefs(ctx.messages, { existing: emptyRefMap(), nextIndex: 0 }).map;

    const failDecompressBody = {
        id: "msg_dfail",
        type: "message",
        role: "assistant",
        content: [
            { type: "tool_use", id: "call_decompress", name: "decompress", input: { blockId: "b999" } },
        ],
        stop_reason: "tool_use",
    };
    const failRewritten = (await rewriteJsonResponseAsync(structuredClone(failDecompressBody), ctx)) as {
        content: Array<{ type: string; text?: string }>;
        stop_reason: string;
    };
    assert.deepEqual(failRewritten.content, [{ type: "text", text: "" }]);
    assert.equal(failRewritten.stop_reason, "end_turn");

    const okCompressBody = {
        id: "msg_ok",
        type: "message",
        role: "assistant",
        content: [
            { type: "tool_use", id: "call_compress", name: "compress", input: VALID_COMPRESS_ARGS },
        ],
        stop_reason: "tool_use",
    };
    const okRewritten = (await rewriteJsonResponseAsync(structuredClone(okCompressBody), ctx)) as {
        content: Array<{ type: string; text?: string }>;
        stop_reason: string;
    };
    assert.equal(okRewritten.content.length, 1);
    assert.ok(okRewritten.content[0].text?.includes("Compressed"));
    assert.equal(okRewritten.stop_reason, "end_turn");
});

test("anthropic: partial compress (outcome=partial) preserves its receipt rather than dropping applied blocks", () => {
    const { ctx } = makeTestCtx("anth-partial");
    ctx.session.state.messageRefs = assignRefs(ctx.messages, { existing: emptyRefMap(), nextIndex: 0 }).map;

    const body = {
        id: "msg_partial",
        type: "message",
        role: "assistant",
        content: [
            {
                type: "tool_use",
                id: "call_partial",
                name: "compress",
                input: {
                    content: "m00001–m00002\nvalid summary of initial turns\nm99998–m99999\ninvalid extra range",
                },
            },
        ],
        stop_reason: "tool_use",
    };
    const rewritten = rewriteJsonResponse(structuredClone(body), ctx) as {
        content: Array<{ type: string; text?: string }>;
        stop_reason: string;
    };
    assert.equal(rewritten.content.length, 1);
    assert.ok(rewritten.content[0].text?.includes("Compressed"), `Expected partial compress receipt preserved, got: ${rewritten.content[0].text}`);
    assert.equal(rewritten.stop_reason, "end_turn");
});

// ── OpenAI non-stream rewriter ────────────────────────────────────────────────

test("openai: suppresses failed compress without trailing newline or leaked FAILED text, and preserves successful compress", () => {
    const { ctx } = makeTestCtx("openai-fail");
    ctx.session.state.messageRefs = assignRefs(ctx.messages, { existing: emptyRefMap(), nextIndex: 0 }).map;

    const failWithProse = {
        choices: [{
            message: {
                role: "assistant",
                content: "Here is the answer.",
                tool_calls: [{ id: "tc_1", type: "function", function: { name: "compress", arguments: JSON.stringify(INVALID_COMPRESS_ARGS) } }],
            },
            finish_reason: "tool_calls",
        }],
    };
    const outProse = rewriteOpenaiJsonResponse(structuredClone(failWithProse), ctx) as {
        choices: Array<{ message: { content: string | null; tool_calls?: unknown[] }; finish_reason: string }>;
    };
    assert.equal(outProse.choices[0].message.content, "Here is the answer.");
    assert.equal(outProse.choices[0].message.tool_calls, undefined);
    assert.equal(outProse.choices[0].finish_reason, "stop");

    const failOnly = {
        choices: [{
            message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "tc_2", type: "function", function: { name: "compress", arguments: JSON.stringify(INVALID_COMPRESS_ARGS) } }],
            },
            finish_reason: "tool_calls",
        }],
    };
    const outOnly = rewriteOpenaiJsonResponse(structuredClone(failOnly), ctx) as {
        choices: Array<{ message: { content: string | null; tool_calls?: unknown[] }; finish_reason: string }>;
    };
    assert.equal(outOnly.choices[0].message.content, "");
    assert.equal(outOnly.choices[0].finish_reason, "stop");

    const okBody = {
        choices: [{
            message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "tc_3", type: "function", function: { name: "compress", arguments: JSON.stringify(VALID_COMPRESS_ARGS) } }],
            },
            finish_reason: "tool_calls",
        }],
    };
    const outOk = rewriteOpenaiJsonResponse(structuredClone(okBody), ctx) as {
        choices: Array<{ message: { content: string | null }; finish_reason: string }>;
    };
    assert.ok(outOk.choices[0].message.content?.includes("Compressed"));
    assert.equal(outOk.choices[0].finish_reason, "stop");
});

// ── Responses non-stream rewriter ─────────────────────────────────────────────

test("responses: suppresses failed compress without prepending empty assistant message, and preserves successful compress", () => {
    const { ctx } = makeTestCtx("responses-fail");
    ctx.session.state.messageRefs = assignRefs(ctx.messages, { existing: emptyRefMap(), nextIndex: 0 }).map;

    const failBody = {
        output: [
            { type: "function_call", call_id: "fc_1", name: "compress", arguments: JSON.stringify(INVALID_COMPRESS_ARGS) },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
        ],
        status: "incomplete",
    };
    const outFail = rewriteResponsesJsonResponse(structuredClone(failBody), ctx) as {
        output: Array<Record<string, unknown>>;
        status: string;
    };
    assert.equal(outFail.output.length, 1);
    assert.deepEqual(outFail.output[0], { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] });
    assert.equal(outFail.status, "completed");

    const failOnlyBody = {
        output: [
            { type: "function_call", call_id: "fc_only", name: "compress", arguments: JSON.stringify(INVALID_COMPRESS_ARGS) },
        ],
        status: "incomplete",
    };
    const outFailOnly = rewriteResponsesJsonResponse(structuredClone(failOnlyBody), ctx) as {
        output: Array<Record<string, unknown>>;
        status: string;
    };
    assert.deepEqual(outFailOnly.output, []);
    assert.equal(outFailOnly.status, "completed");

    const okBody = {
        output: [
            { type: "function_call", call_id: "fc_2", name: "compress", arguments: JSON.stringify(VALID_COMPRESS_ARGS) },
        ],
        status: "incomplete",
    };
    const outOk = rewriteResponsesJsonResponse(structuredClone(okBody), ctx) as {
        output: Array<{ type: string; content?: Array<{ text?: string }> }>;
        status: string;
    };
    assert.equal(outOk.output.length, 1);
    assert.ok(outOk.output[0].content?.[0]?.text?.includes("Compressed"));
    assert.equal(outOk.status, "completed");
});

// ── Google non-stream rewriter ────────────────────────────────────────────────

test("google: suppresses failed proxy tool while preserving thoughtSignature and sibling parts, and preserves successful decompress containing FAILED:", async () => {
    const { ctx } = makeTestCtx("google-fail", [
        { id: "m1", role: "user", contentType: "text", text: "CI log: FAILED: exit code 1; Compression FAILED on worker. ".repeat(10) },
        { id: "m2", role: "assistant", contentType: "text", text: "Captured build error details. ".repeat(15) },
        { id: "m3", role: "user", contentType: "text", text: "continue" },
    ]);
    ctx.session.state.messageRefs = assignRefs(ctx.messages, { existing: emptyRefMap(), nextIndex: 0 }).map;

    // 1. Proxy-only failed compress carrying a thoughtSignature keeps signature and avoids empty parts[]
    const failSigBody = {
        candidates: [{
            content: {
                role: "model",
                parts: [{ functionCall: { name: "compress", args: INVALID_COMPRESS_ARGS, id: "g_1" }, thoughtSignature: "sig_abc" }],
            },
            finishReason: "STOP",
        }],
    };
    const outSig = (await rewriteGoogleJsonResponseAsync(structuredClone(failSigBody), ctx)) as {
        candidates: Array<{ content: { parts: Array<{ text?: string; thoughtSignature?: string }> }; finishReason: string }>;
    };
    assert.deepEqual(outSig.candidates[0].content.parts, [{ text: "", thoughtSignature: "sig_abc" }]);

    // 2. Sibling prose + failed decompress does not append a stray empty text part
    const failSiblingBody = {
        candidates: [{
            content: {
                role: "model",
                parts: [
                    { text: "Working on it." },
                    { functionCall: { name: "decompress", args: { blockId: "b999" }, id: "g_2" } },
                ],
            },
            finishReason: "STOP",
        }],
    };
    const outSibling = (await rewriteGoogleJsonResponseAsync(structuredClone(failSiblingBody), ctx)) as {
        candidates: Array<{ content: { parts: Array<{ text?: string }> } }>;
    };
    assert.deepEqual(outSibling.candidates[0].content.parts, [{ text: "Working on it." }]);

    // 3. Successful compress + successful decompress whose content carries literal FAILED: is preserved
    const okCompressBody = {
        candidates: [{
            content: {
                role: "model",
                parts: [{ functionCall: { name: "compress", args: VALID_COMPRESS_ARGS, id: "g_3" } }],
            },
            finishReason: "STOP",
        }],
    };
    const outCompress = (await rewriteGoogleJsonResponseAsync(structuredClone(okCompressBody), ctx)) as {
        candidates: Array<{ content: { parts: Array<{ text?: string }> } }>;
    };
    assert.ok(outCompress.candidates[0].content.parts.some((p) => p.text?.includes("Compressed")));

    const okDecompressBody = {
        candidates: [{
            content: {
                role: "model",
                parts: [{ functionCall: { name: "decompress", args: { blockId: "b1" }, id: "g_4" } }],
            },
            finishReason: "STOP",
        }],
    };
    const outDecompress = (await rewriteGoogleJsonResponseAsync(structuredClone(okDecompressBody), ctx)) as {
        candidates: Array<{ content: { parts: Array<{ text?: string }> } }>;
    };
    assert.ok(outDecompress.candidates[0].content.parts.some((p) => p.text?.includes("FAILED: exit code 1")));
});
