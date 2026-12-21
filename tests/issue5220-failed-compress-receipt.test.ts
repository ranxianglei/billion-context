import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config } from "acp-kernel";
import { createCore, createInitialState, assignRefs, emptyRefMap, defaultConfig } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { runCompressLoop, createResponsesAdapter, createOpenaiAdapter, createAnthropicAdapter, failedCallSignature, MAX_LOOP_ROUNDS } from "../src/loop/index.ts";
import { buildCompressSystemPrompt } from "../src/compress-tool.ts";
import { DEGENERATE_RETRY_NUDGE } from "../src/degenerate-retry.ts";
import type { CoreMessage } from "acp-kernel";

// #5220: a failed compress/decompress call must NEVER end the user's turn.
// Old contract (#156/#4186): ANY failed-only mutating round broke early with a
// fabricated "length" finish — cache-clean (#1548) but fatal: no client on any
// wire auto-continues "length" (OpenAI: no such convention; Anthropic: not even
// a legal stop reason), so one bad compress killed a running task mid-work
// (#5220 field report; #5179 is the same family's Anthropic symptom).
//
// New contract under test here (Responses wire):
//  1. first-time failure → ONE re-request carrying a plain assistant recovery
//     receipt whose bytes equal the ❌ marker already streamed to the client;
//     this round's ephemeral tool frames are stripped first, so they never
//     reach upstream (#1548/#4186 seam invariant preserved);
//  2. the model then DECIDES — this fixture ends the turn naturally;
//  3. resubmitting the identical failing call trips the restored #156
//     signature breaker (ping-pong → break); different args each round run to
//     MAX_LOOP_ROUNDS (the #3302 probe family keeps working, bounded);
//  4. visibility markers OFF: no client-visible bytes can anchor a receipt
//     (a receipt would be server-invisible bytes upstream, the seam #4186
//     forbids), so the retry goes out WITHOUT one: this round's frames are
//     stripped and the body is history + client-visible prose only. Breaking
//     with "length" instead handed the client an empty reply ("No answer was
//     returned"). Bounded by the same breaker / MAX_LOOP_ROUNDS as below.
//  5. failedCallSignature: argument order must not defeat repeat detection.
//  6. deduped-marker edge: when EVERY failure marker of a failed-only round was
//     already streamed in an earlier round (identical failure text, different
//     args), the receipt would be a zero-byte assistant message — strict wires
//     reject empty text blocks, so the re-request goes out WITHOUT a receipt
//     instead (still cache-clean; bounded by breaker / MAX_LOOP_ROUNDS).

function sse(type: string, data: unknown): string {
    return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function fcEvents(outputIndex: number, callId: string, name: string, args: string): string {
    return [
        sse("response.output_item.added", { item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name }, output_index: outputIndex }),
        sse("response.function_call_arguments.delta", { item_id: `fc_${callId}`, delta: args }),
        sse("response.output_item.done", { item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: args }, output_index: outputIndex }),
    ].join("");
}

const COMPLETED = sse("response.completed", { response: { id: "resp_done", status: "completed", output: [] } });

const SYS_PROMPT = buildCompressSystemPrompt();

function makeCtx(messages: CoreMessage[] = []): {
    core: ReturnType<typeof createCore>;
    config: Config;
    messages: CoreMessage[];
    session: Session;
    log: (m: string) => void;
    visibilityMarkers?: boolean;
} {
    return {
        core: createCore(),
        config: defaultConfig(200000),
        messages,
        session: {
            id: "issue5220-test",
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0 , compressCreditTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
            pendingRetrievals: [],
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
        },
        log: () => {},
    };
}

function textMsg(id: string, role: "user" | "assistant", text: string): CoreMessage {
    return { id, role, contentType: "text", text };
}

function withRefs(ctx: ReturnType<typeof makeCtx>): ReturnType<typeof makeCtx> {
    const res = assignRefs(ctx.messages, { existing: emptyRefMap(), nextIndex: 0 });
    ctx.session.state.messageRefs = res.map;
    return ctx;
}

async function drain(
    stream: ReadableStream<Uint8Array>,
    ctx: ReturnType<typeof makeCtx>,
    requestBody: Record<string, unknown>,
    requestOptions: { url: string; headers: Record<string, string> },
): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of runCompressLoop(stream, ctx, requestBody, requestOptions, createResponsesAdapter(), SYS_PROMPT)) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

// A round where the model answers plain text and completes naturally — what
// round 2 looks like once the recovery receipt has told the model what failed.
const NATURAL_END_ROUND = [
    sse("response.created", { response: { id: "resp_2", status: "in_progress" } }),
    sse("response.output_item.added", { item: { type: "message", id: "msg_2", role: "assistant", status: "in_progress", content: [] }, output_index: 0 }),
    sse("response.content_part.added", { item_id: "msg_2", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
    sse("response.output_text.delta", { item_id: "msg_2", output_index: 0, content_index: 0, delta: "DONE-NATURAL-5220" }),
    sse("response.output_text.done", { item_id: "msg_2", output_index: 0, text: "DONE-NATURAL-5220" }),
    sse("response.output_item.done", { item: { type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "DONE-NATURAL-5220" }] }, output_index: 0 }),
    COMPLETED,
].join("");

// A failed-only compress round. seq=constant → every round resubmits the SAME
// failing call (T3, signature breaker); seq=round number → a fresh signature
// each round (T4, probe family). Invalid refs guarantee applyRanges FAILED.
function failingRound(seq: number): string {
    return [
        sse("response.created", { response: { id: `resp_${seq}`, status: "in_progress" } }),
        fcEvents(0, `call_seq${seq}`, "compress", JSON.stringify({ content: [{ startId: "b99", endId: "b99", summary: `${seq}${"x".repeat(50)}` }] })),
        COMPLETED,
    ].join("");
}

test("#5220 failedCallSignature: key order normalized, unknown names kept, raw fallback on bad JSON", () => {
    const a = failedCallSignature("compress", JSON.stringify({ startId: "m001", endId: "m002", summary: "s" }));
    const b = failedCallSignature("compress", JSON.stringify({ summary: "s", endId: "m002", startId: "m001" }));
    assert.equal(a, b, "argument key order does not defeat repeat detection");
    assert.notEqual(failedCallSignature("decompress", JSON.stringify({ x: 1 })), a, "tool name is part of the signature");
    const raw = "{not json";
    assert.equal(failedCallSignature("compress", raw), `compress:${raw}`, "unparseable arguments fall back to byte equality");
});

test("#5220 T1: first-time failed compress → exactly one recovery-receipt re-request; the model decides (natural end)", async () => {
    let n = 0;
    const bodies: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        n++;
        if (init?.body) bodies.push(String(init.body));
        return new Response(NATURAL_END_ROUND, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
        const ctx = withRefs(makeCtx([
            textMsg("u1", "user", "do the task"),
            textMsg("a1", "assistant", "working on it"),
        ]));
        // invalid refs → applyRanges returns FAILED, no block created
        const round1 = [
            sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
            fcEvents(0, "call_c5220", "compress", JSON.stringify({ content: [{ startId: "b99", endId: "b99", summary: "x".repeat(60) }] })),
            COMPLETED,
        ].join("");
        const out = await drain(
            new Response(round1, { status: 200 }).body!,
            ctx,
            { model: "gpt-4o", input: [], stream: true },
            { url: "http://mock", headers: {} },
        );
        assert.equal(n, 1, "first-time failure re-requests ONCE — no fabricated length end, no runaway loop");
        assert.ok(out.includes("❌"), "failure marker still streamed to the client");
        assert.ok(out.includes("DONE-NATURAL-5220"), "the MODEL's natural end-of-turn reached the client (the turn was NOT killed)");
        const body = bodies[0]!;
        assert.ok(body.includes("❌"), "retry body carries the recovery receipt as assistant text");
        assert.ok(!body.includes("function_call"), "this round's failed tool-call frame stays off the wire (#1548/#4186)");
        assert.ok(!body.includes("call_c5220"), "no call id from the stripped frames rides upstream");
        assert.ok(!body.includes("\"b99\""), "failing arguments ride upstream only inside the receiptless frame we stripped");
    } finally {
        globalThis.fetch = orig;
    }
});

test("#5220 long history: a failed compress reaches the recovery re-request without an argument limit", async () => {
    const messages = Array.from({ length: 250_000 }, (_, i) => textMsg(`m${i}`, i % 2 === 0 ? "user" : "assistant", `history ${i}`));
    const ctx = makeCtx(messages);
    const bodies: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        bodies.push(String(init?.body));
        return new Response(NATURAL_END_ROUND, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
        const out = await drain(
            new Response(failingRound(0), { status: 200 }).body!,
            ctx,
            { model: "gpt-4o", input: [], stream: true },
            { url: "http://mock", headers: {} },
        );
        assert.equal(bodies.length, 1);
        assert.ok(out.includes("DONE-NATURAL-5220"));
        const input = JSON.parse(bodies[0]).input as Array<{ role?: string; content?: unknown }>;
        assert.equal(input.filter((message) => message.role === "user").length, 125_000);
        assert.ok(bodies[0].includes("history 0"));
        assert.ok(bodies[0].includes("history 249999"));
        assert.ok(bodies[0].includes("❌"));
        assert.ok(!bodies[0].includes("function_call"));
        assert.ok(!bodies[0].includes("call_seq0"));
        assert.equal(messages.length, 250_000);
    } finally {
        globalThis.fetch = orig;
    }
});

test("#5220 T3: identical failing call resubmitted → #156 signature breaker stops at round 2", async () => {
    let n = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
        n++;
        return new Response(failingRound(0), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
        const ctx = withRefs(makeCtx([textMsg("u1", "user", "task")]));
        const out = await drain(
            new Response(failingRound(0), { status: 200 }).body!,
            ctx,
            { model: "gpt-4o", input: [], stream: true },
            { url: "http://mock", headers: {} },
        );
        assert.equal(n, 1, "round 2 repeats the EXACT failing signature → breaker ends the turn after one re-request");
        assert.ok(/event: response\.completed/.test(out), "graceful completion (not degenerate empty)");
        assert.ok(out.includes("❌"), "receipt surfaced");
    } finally {
        globalThis.fetch = orig;
    }
});

test("#5220 T4: DIFFERENT failing args every round → no breaker, runs to MAX_LOOP_ROUNDS (probe family survives, bounded)", async () => {
    let n = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
        n++;
        return new Response(failingRound(n), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
        const ctx = withRefs(makeCtx([textMsg("u1", "user", "task")]));
        const out = await drain(
            new Response(failingRound(0), { status: 200 }).body!,
            ctx,
            { model: "gpt-4o", input: [], stream: true },
            { url: "http://mock", headers: {} },
        );
        assert.equal(n, MAX_LOOP_ROUNDS - 1, "every round carries a first-seen signature; only the round limit bounds the turn");
        assert.ok(/event: response\.completed/.test(out), "graceful completion at the limit (not degenerate empty)");
    } finally {
        globalThis.fetch = orig;
    }
});

test("#5220 T5: visibilityMarkers=false → one re-request WITHOUT a receipt or this round's frames; the model answers", async () => {
    let n = 0;
    const bodies: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        n++;
        if (init?.body) bodies.push(String(init.body));
        return new Response(NATURAL_END_ROUND, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
        const ctx = withRefs(makeCtx([textMsg("u1", "user", "task")]));
        ctx.visibilityMarkers = false;
        const out = await drain(
            new Response(failingRound(0), { status: 200 }).body!,
            ctx,
            { model: "gpt-4o", input: [], stream: true },
            { url: "http://mock", headers: {} },
        );
        assert.equal(n, 1, "markers off → the model gets another chance instead of a fabricated length end");
        assert.ok(out.includes("DONE-NATURAL-5220"), "the model's answer reached the client");
        assert.ok(!out.includes("❌"), "no marker was ever surfaced in this mode");
        const body = bodies[0]!;
        assert.ok(!body.includes("❌") && !body.includes("[ACP]"), "no receipt rides upstream: the client never saw one (#4186 seam)");
        assert.ok(!body.includes("function_call"), "this round's failed tool-call frame stays off the wire (#1548/#4186)");
        assert.ok(!body.includes("call_seq0"), "no call id from the stripped frames rides upstream");
        assert.ok(!body.includes("\"b99\""), "the failing arguments stay off the wire");
        assert.deepEqual(assistantTexts(body), [], "nothing the client did not receive is added as assistant text");
    } finally {
        globalThis.fetch = orig;
    }
});

function partText(p: unknown): string {
    if (typeof p === "object" && p !== null && "text" in p) {
        const t = (p as { text: unknown }).text;
        return typeof t === "string" ? t : "";
    }
    return "";
}

function assistantTexts(body: string): string[] {
    const parsed = JSON.parse(body) as { input?: Array<{ type?: string; role?: string; content?: unknown }> };
    return (parsed.input ?? [])
        .filter((it) => it.type === "message" && it.role === "assistant")
        .map((it) => {
            const c = it.content;
            if (Array.isArray(c)) return c.map(partText).join("");
            return typeof c === "string" ? c : "";
        });
}

// m00001 ("task") and m00003 ("done") are both 4 chars, so compressing either
// alone fails with byte-identical text ("Total compressible content too small
// (4 chars across 1 range(s)…)") while carrying DIFFERENT signatures (different
// refs + summaries). Round 2's marker is therefore deduped against round 1's —
// exactly the shape where the receipt would be empty.
test("#5220 T6: deduped markers → re-request WITHOUT an empty assistant frame (strict wires reject zero-byte turns)", async () => {
    let n = 0;
    const bodies: string[] = [];
    const orig = globalThis.fetch;
    // round 2: same-size single-ref range (m00003), different summary → fresh
    // signature, byte-identical failure text → marker deduped, receipt empty.
    const round2 = [
        sse("response.created", { response: { id: "resp_2f", status: "in_progress" } }),
        fcEvents(0, "call_r2", "compress", JSON.stringify({ content: [{ startId: "m00003", endId: "m00003", summary: "2".padEnd(51, "x") }] })),
        COMPLETED,
    ].join("");
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        n++;
        if (init?.body) bodies.push(String(init.body));
        return new Response(n === 1 ? round2 : NATURAL_END_ROUND, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
        const ctx = withRefs(makeCtx([
            textMsg("u1", "user", "task"),
            textMsg("a1", "assistant", "ok working"),
            textMsg("u2", "user", "done"),
        ]));
        const round1 = [
            sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
            fcEvents(0, "call_r1", "compress", JSON.stringify({ content: [{ startId: "m00001", endId: "m00001", summary: "1".padEnd(51, "x") }] })),
            COMPLETED,
        ].join("");
        const out = await drain(
            new Response(round1, { status: 200 }).body!,
            ctx,
            { model: "gpt-4o", input: [], stream: true },
            { url: "http://mock", headers: {} },
        );
        assert.equal(n, 2, "round 2's failure has a fresh signature → not stuck → re-requested again; round 3 ends naturally");
        assert.ok(out.includes("DONE-NATURAL-5220"), "the turn survived the deduped-failure round");
        const r1Texts = assistantTexts(bodies[0]!);
        assert.ok(r1Texts.some((t) => t.includes("❌")), "round 1's receipt still rides upstream (stable prefix)");
        for (let i = 0; i < bodies.length; i++) {
            const texts = assistantTexts(bodies[i]!);
            assert.ok(!texts.some((t) => t.trim().length === 0), `re-request ${i + 1}: no zero-byte assistant frame rides upstream (empty text blocks are illegal on strict wires)`);
        }
    } finally {
        globalThis.fetch = orig;
    }
});

// Markers off on the OpenAI chat wire, the field shape: compress.visibilityMarkers
// false, a compress call refused with "Summary too short (N chars, min 400)". The
// old break emitted finish_reason "length" with zero content, which the client
// rendered as "No answer was returned".
function oaChunk(data: unknown): string {
    return `data: ${JSON.stringify(data)}\n\n`;
}

function oaCompressRound(callId: string, summary: string): string {
    const args = JSON.stringify({ content: [{ startId: "m00001", endId: "m00002", summary }] });
    return [
        oaChunk({ id: callId, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: callId, type: "function", function: { name: "compress", arguments: args } }] }, finish_reason: null }] }),
        oaChunk({ id: callId, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } }),
        "data: [DONE]\n\n",
    ].join("");
}

const OA_ANSWER_ROUND = [
    oaChunk({ id: "c_answer", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ANSWER-MARKERS-OFF" }, finish_reason: null }] }),
    oaChunk({ id: "c_answer", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 } }),
    "data: [DONE]\n\n",
].join("");

function oaClientView(out: string): { content: string; finishReasons: unknown[] } {
    let content = "";
    const finishReasons: unknown[] = [];
    for (const line of out.split("\n")) {
        if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
        const event = JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: unknown }; finish_reason?: unknown }> };
        for (const choice of event.choices ?? []) {
            if (typeof choice.delta?.content === "string") content += choice.delta.content;
            if (choice.finish_reason !== null && choice.finish_reason !== undefined) finishReasons.push(choice.finish_reason);
        }
    }
    return { content, finishReasons };
}

type ChatMessage = { role?: string; content?: unknown; tool_calls?: unknown };

function assertCleanChatRetry(body: string, label: string): void {
    const messages = (JSON.parse(body) as { messages?: ChatMessage[] }).messages ?? [];
    assert.ok(!messages.some((m) => m.role === "tool"), `${label}: no tool result frame rides upstream (#1548/#4186)`);
    assert.ok(!messages.some((m) => m.tool_calls !== undefined), `${label}: no tool-call frame rides upstream (#1548/#4186)`);
    assert.equal(messages.filter((m) => m.role === "assistant").length, 2, `${label}: only the client's own assistant history, no added assistant text`);
    assert.equal(messages.at(-1)?.role, "user", `${label}: the body ends at the client's last user message`);
    for (const needle of ["Summary too short", "[ACP]", "❌", "call_markers_off"]) {
        assert.ok(!body.includes(needle), `${label}: ${JSON.stringify(needle)} must not ride upstream`);
    }
}

function anSse(data: { type: string; [key: string]: unknown }): string {
    return `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
}

// lead: output streamed before the compress call (a text block or a signed
// thinking block), the shape that left an assistant prefill in the retry body.
function anCompressRound(callId: string, summary: string, lead?: "text" | "thinking"): string {
    const args = JSON.stringify({ content: [{ startId: "m00001", endId: "m00002", summary }] });
    const leadBlock = lead === "text"
        ? [
            anSse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
            anSse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "PREFILL-PROSE-BEFORE-COMPRESS" } }),
            anSse({ type: "content_block_stop", index: 0 }),
        ]
        : lead === "thinking"
            ? [
                anSse({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
                anSse({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "PREFILL-THINKING-BEFORE-COMPRESS" } }),
                anSse({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "PREFILL-SIGNATURE" } }),
                anSse({ type: "content_block_stop", index: 0 }),
            ]
            : [];
    const toolIndex = leadBlock.length > 0 ? 1 : 0;
    return [
        anSse({ type: "message_start", message: { id: `msg_${callId}`, type: "message", role: "assistant", content: [], usage: { input_tokens: 100, output_tokens: 0 } } }),
        ...leadBlock,
        anSse({ type: "content_block_start", index: toolIndex, content_block: { type: "tool_use", id: callId, name: "compress", input: {} } }),
        anSse({ type: "content_block_delta", index: toolIndex, delta: { type: "input_json_delta", partial_json: args } }),
        anSse({ type: "content_block_stop", index: toolIndex }),
        anSse({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }),
        anSse({ type: "message_stop" }),
    ].join("");
}

// Strict upstream: models that reject assistant prefill answer a body ending on
// an assistant message with a 400 instead of continuing it.
function strictAnthropicNoPrefill(_n: number, body: string): string | Response {
    const messages = (JSON.parse(body) as { messages?: Array<{ role?: string }> }).messages ?? [];
    if (messages.at(-1)?.role === "assistant") {
        return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "This model does not support assistant message prefill. The conversation must end with a user message." } }), { status: 400, headers: { "content-type": "application/json" } });
    }
    return AN_ANSWER_ROUND;
}

const AN_ANSWER_ROUND = [
    anSse({ type: "message_start", message: { id: "msg_answer", type: "message", role: "assistant", content: [], usage: { input_tokens: 100, output_tokens: 0 } } }),
    anSse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    anSse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ANSWER-MARKERS-OFF" } }),
    anSse({ type: "content_block_stop", index: 0 }),
    anSse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
    anSse({ type: "message_stop" }),
].join("");

function anClientView(out: string): { text: string; stopReasons: unknown[] } {
    let text = "";
    const stopReasons: unknown[] = [];
    for (const line of out.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const event = JSON.parse(line.slice(6)) as { type?: string; delta?: { type?: string; text?: unknown; stop_reason?: unknown } };
        if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && typeof event.delta.text === "string") text += event.delta.text;
        if (event.type === "message_delta") stopReasons.push(event.delta?.stop_reason);
    }
    return { text, stopReasons };
}

function assertCleanAnthropicRetry(body: string, label: string): void {
    const messages = (JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
    const blockTypes = messages.flatMap((m) => Array.isArray(m.content) ? (m.content as Array<{ type?: string }>).map((b) => b.type) : []);
    assert.ok(!blockTypes.includes("tool_use") && !blockTypes.includes("tool_result"), `${label}: no tool_use/tool_result frame rides upstream (#1548/#4186)`);
    assert.equal(messages.filter((m) => m.role === "assistant").length, 2, `${label}: only the client's own assistant history, no added assistant text`);
    assert.equal(messages.at(-1)?.role, "user", `${label}: the body ends at the client's last user message`);
    for (const needle of ["Summary too short", "[ACP]", "❌", "call_markers_off"]) {
        assert.ok(!body.includes(needle), `${label}: ${JSON.stringify(needle)} must not ride upstream`);
    }
}

async function runMarkersOffChat(
    nextRound: (n: number, body: string) => string | Response,
    wire: "openai" | "anthropic" | "responses-text" = "openai",
    firstRound?: string,
): Promise<{ out: string; bodies: string[]; logs: string[] }> {
    const bodies: string[] = [];
    const logs: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        const body = String(init?.body);
        bodies.push(body);
        const next = nextRound(bodies.length, body);
        return typeof next === "string" ? new Response(next, { status: 200, headers: { "content-type": "text/event-stream" } }) : next;
    }) as typeof fetch;
    try {
        const base = withRefs(makeCtx([
            textMsg("u1", "user", `first question ${"alpha ".repeat(1000)}`),
            textMsg("a1", "assistant", `first answer ${"beta ".repeat(1000)}`),
            textMsg("u2", "user", "second question"),
            textMsg("a2", "assistant", "second answer"),
            textMsg("u3", "user", "what is the status?"),
        ]));
        base.config.compress.minSummaryLength = 400;
        const textProtocol = wire === "responses-text";
        const ctx = { ...base, protocol: textProtocol ? "responses" as const : wire, textProtocol, visibilityMarkers: false, debug: true, log: (m: string) => { logs.push(m); } };
        const requestBody = wire === "anthropic"
            ? { model: "claude-opus-5-5", stream: true, max_tokens: 1024, messages: [] }
            : textProtocol
                ? { model: "gpt-4o", input: [], stream: true }
                : { model: "gpt-5", stream: true, messages: [] };
        const adapter = wire === "anthropic" ? createAnthropicAdapter(requestBody) : textProtocol ? createResponsesAdapter(true) : createOpenaiAdapter(requestBody);
        const chunks: Buffer[] = [];
        const first = firstRound ?? (wire === "anthropic" ? anCompressRound : oaCompressRound)("call_markers_off_1", "short summary");
        for await (const chunk of runCompressLoop(new Response(first, { status: 200 }).body!, ctx, requestBody, { url: "http://mock", headers: {} }, adapter, SYS_PROMPT)) {
            chunks.push(chunk);
        }
        return { out: Buffer.concat(chunks).toString("utf8"), bodies, logs };
    } finally {
        globalThis.fetch = orig;
    }
}

test("markers off, OpenAI chat: a failed-only compress round does not end the turn with an empty length reply; the model answers", async () => {
    const { out, bodies, logs } = await runMarkersOffChat(() => OA_ANSWER_ROUND);
    assert.ok(logs.some((l) => l.includes("Summary too short (13 chars, min 400)")), "fixture reproduces the field failure");
    const view = oaClientView(out);
    assert.ok(
        !(view.finishReasons.at(-1) === "length" && view.content === ""),
        `the turn must not end with an empty "length" reply; got finish_reason=${JSON.stringify(view.finishReasons)} content=${JSON.stringify(view.content)}`,
    );
    assert.equal(bodies.length, 1, "exactly one re-request");
    assert.equal(view.content, "ANSWER-MARKERS-OFF", "the model's answer reached the client");
    assert.deepEqual(view.finishReasons, ["stop"], "the upstream's own finish reason, not a fabricated one");
    assert.ok(!out.includes("[ACP]") && !out.includes("❌"), "markers stay hidden from the client");
    assertCleanChatRetry(bodies[0]!, "re-request 1");
});

// The production route is the Anthropic Messages wire, where the fabricated
// "length" reaches the client as stop_reason "max_tokens" (#5179).
test("markers off, Anthropic: a failed-only compress round does not end the turn with an empty max_tokens reply; the model answers", async () => {
    const { out, bodies, logs } = await runMarkersOffChat(() => AN_ANSWER_ROUND, "anthropic");
    assert.ok(logs.some((l) => l.includes("Summary too short (13 chars, min 400)")), "fixture reproduces the field failure");
    const view = anClientView(out);
    assert.ok(
        !(view.stopReasons.at(-1) === "max_tokens" && view.text === ""),
        `the turn must not end with an empty "max_tokens" reply; got stop_reason=${JSON.stringify(view.stopReasons)} text=${JSON.stringify(view.text)}`,
    );
    assert.equal(bodies.length, 1, "exactly one re-request");
    assert.equal(view.text, "ANSWER-MARKERS-OFF", "the model's answer reached the client");
    assert.deepEqual(view.stopReasons, ["end_turn"], "the upstream's own stop reason, not a fabricated one");
    assert.ok(!out.includes("[ACP]") && !out.includes("❌"), "markers stay hidden from the client");
    assertCleanAnthropicRetry(bodies[0]!, "re-request 1");
});

// Markers off: the retry re-sends this round's request with none of this
// round's output. Output kept before the failed call ended the body on an
// assistant prefill, which a no-prefill model answers with a 400.
for (const lead of ["text", "thinking"] as const) {
    test(`markers off, Anthropic no-prefill upstream: ${lead} before a failed compress is not replayed; one re-request ends on the client's last user message`, async () => {
        const { out, bodies } = await runMarkersOffChat(strictAnthropicNoPrefill, "anthropic", anCompressRound("call_markers_off_1", "short summary", lead));
        assert.equal(bodies.length, 1, "exactly one re-request: no 400, no degraded strip-and-retry");
        const messages = (JSON.parse(bodies[0]!) as { messages: Array<{ role?: string; content?: unknown }> }).messages;
        assert.equal(messages.at(-1)?.role, "user", "the retry body ends on a user message, not an assistant prefill");
        assert.ok(JSON.stringify(messages.at(-1)?.content).includes("what is the status?"), "and that message is the client's last one");
        assert.ok(!bodies[0]!.includes("PREFILL-"), "none of this round's output rides upstream");
        assertCleanAnthropicRetry(bodies[0]!, "re-request 1");
        const view = anClientView(out);
        assert.ok(view.text.includes("ANSWER-MARKERS-OFF"), "the model's answer reached the client");
        assert.deepEqual(view.stopReasons, ["end_turn"]);
        assert.ok(!out.includes("event: error"), "no error terminal");
    });
}

test("markers off, Responses hybrid: a rejected textual compress trigger is not replayed upstream and never reaches the client", async () => {
    const args = JSON.stringify({ content: [{ startId: "m00001", endId: "m00002", summary: "TEXTUAL-SUMMARY-ARGS" }] });
    const round1 = [
        sse("response.created", { response: { id: "resp_t1", status: "in_progress" } }),
        sse("response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_t", output_index: 0, delta: `Tidying up. \x3cacp_compress\x3e${args}\x3c/acp_compress\x3e` }),
        COMPLETED,
    ].join("");
    const { out, bodies, logs } = await runMarkersOffChat(() => NATURAL_END_ROUND, "responses-text", round1);
    assert.ok(logs.some((l) => l.includes("Summary too short (20 chars, min 400)")), "fixture: the textual compress ran and was rejected");
    assert.equal(bodies.length, 1, "exactly one re-request");
    const body = bodies[0]!;
    assert.ok(!body.includes("acp_compress"), "the textual trigger, which the client never saw, stays off the wire");
    assert.ok(!body.includes("TEXTUAL-SUMMARY-ARGS"), "the rejected summary arguments stay off the wire");
    assert.ok(!body.includes("function_call"), "no tool frame for the extracted call rides upstream");
    const texts = assistantTexts(body);
    assert.equal(texts.length, 2, "only the client's own assistant history, no added assistant text");
    assert.ok(!texts.some((t) => t.includes("Tidying up.")), "this round's prose is not replayed");
    assert.ok(!out.includes("acp_compress") && !out.includes("TEXTUAL-SUMMARY-ARGS"), "the client stream shows no trigger");
    assert.ok(out.includes("DONE-NATURAL-5220"), "the model's answer reached the client");
});

// An in-round retry (#732 degenerate here; #413 continuation and #2303/#3905
// stalled-tail share the shape) sends roundBody = core + one nudge that is
// never committed to coreMessages. When that attempt ends in a failed-only
// compress round, the markers-off retry re-sends the same request, nudge
// included: without it the model sees the input that already produced the
// stalled output, and the one-shot retry budget is spent.
const AN_SILENT_THOUGHT = [
    anSse({ type: "message_start", message: { id: "msg_silent", type: "message", role: "assistant", content: [], usage: { input_tokens: 100, output_tokens: 0 } } }),
    anSse({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
    anSse({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "SILENT-THOUGHT" } }),
    anSse({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SILENT-SIGNATURE" } }),
    anSse({ type: "content_block_stop", index: 0 }),
    anSse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }),
    anSse({ type: "message_stop" }),
].join("");

const AN_STATUS_ROUND = [
    anSse({ type: "message_start", message: { id: "msg_status", type: "message", role: "assistant", content: [], usage: { input_tokens: 100, output_tokens: 0 } } }),
    anSse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_status_ok", name: "acp_status", input: {} } }),
    anSse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }),
    anSse({ type: "content_block_stop", index: 0 }),
    anSse({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }),
    anSse({ type: "message_stop" }),
].join("");

const bodyMessages = (body: string): unknown[] => (JSON.parse(body) as { messages: unknown[] }).messages;

test("markers off, Anthropic: after an in-round degenerate retry, the receiptless retry re-sends that retry's request, nudge included", async () => {
    const { out, bodies } = await runMarkersOffChat((n) => n === 1 ? anCompressRound("call_markers_off_2", "short summary") : AN_ANSWER_ROUND, "anthropic", AN_SILENT_THOUGHT);
    assert.equal(bodies.length, 2, "the degenerate retry, then exactly one receiptless retry");
    const attempt = bodyMessages(bodies[0]!);
    assert.ok(JSON.stringify(attempt.at(-1)).includes(DEGENERATE_RETRY_NUDGE), "fixture: the in-round retry carried the degenerate nudge");
    assert.deepEqual(bodyMessages(bodies[1]!), attempt, "the receiptless retry re-sends the request that produced the failed round, nudge included");
    assert.ok(anClientView(out).text.includes("ANSWER-MARKERS-OFF"), "the model's answer reached the client");
});

// The nudge belongs to roundBody, not to the round that added it: a second,
// different failed-only round re-sends a request that still carries it.
test("markers off, Anthropic: two different failed compress rounds after a degenerate retry both re-send the nudge", async () => {
    const { out, bodies } = await runMarkersOffChat(
        (n) => n === 1 ? anCompressRound("call_markers_off_2", "short summary") : n === 2 ? anCompressRound("call_markers_off_3", "another short summary") : AN_ANSWER_ROUND,
        "anthropic",
        AN_SILENT_THOUGHT,
    );
    assert.equal(bodies.length, 3, "the degenerate retry, then one receiptless retry per failed round");
    const attempt = bodyMessages(bodies[0]!);
    assert.ok(JSON.stringify(attempt.at(-1)).includes(DEGENERATE_RETRY_NUDGE), "fixture: the in-round retry carried the degenerate nudge");
    assert.deepEqual(bodyMessages(bodies[1]!), attempt, "first receiptless retry: same request, nudge included");
    assert.deepEqual(bodyMessages(bodies[2]!), attempt, "second receiptless retry: same request, nudge still included");
    assert.ok(anClientView(out).text.includes("ANSWER-MARKERS-OFF"), "the model's answer reached the client");
});

// Negative control: an ordinary re-request (a successful proxy tool result)
// is rebuilt from coreMessages and never carries the nudge.
test("markers off, Anthropic: an ordinary tool-result re-request after a receiptless retry does not carry the nudge", async () => {
    const { out, bodies } = await runMarkersOffChat(
        (n) => n === 1 ? anCompressRound("call_markers_off_2", "short summary") : n === 2 ? AN_STATUS_ROUND : AN_ANSWER_ROUND,
        "anthropic",
        AN_SILENT_THOUGHT,
    );
    assert.equal(bodies.length, 3, "degenerate retry, receiptless retry, then the ordinary tool-result re-request");
    assert.ok(bodies[1]!.includes(DEGENERATE_RETRY_NUDGE), "fixture: the receiptless retry carried the nudge");
    assert.ok(bodies[2]!.includes("call_status_ok"), "fixture: the third body is the ordinary rebuild with the acp_status pair");
    assert.ok(!bodies[2]!.includes(DEGENERATE_RETRY_NUDGE), "the ordinary rebuild leaves the nudge out");
    assert.ok(anClientView(out).text.includes("ANSWER-MARKERS-OFF"), "the model's answer reached the client");
});

// Residual, pinned so it stays visible: with markers off the model never sees
// a failure receipt. A model that keeps answering with compress calls still
// ends the turn in an empty "length": at the #156 breaker (identical call), or
// at MAX_LOOP_ROUNDS (a new call each round). In the second case the session
// compress breaker arms at 3 consecutive failures; from the 4th its refusal is
// not a FAILED status line, so it rides the normal re-request as a tool result
// that tells the model to continue without compressing.
test("markers off, OpenAI chat residual: an identical failing compress on the retry trips the breaker and ends with an empty length", async () => {
    const { out, bodies } = await runMarkersOffChat(() => oaCompressRound("call_markers_off_repeat", "short summary"));
    const view = oaClientView(out);
    assert.equal(bodies.length, 1, "one retry, then the #156 signature breaker");
    assert.deepEqual(view.finishReasons, ["length"]);
    assert.equal(view.content, "");
    assertCleanChatRetry(bodies[0]!, "re-request 1");
});

test("markers off, OpenAI chat residual: a new failing compress every round runs to MAX_LOOP_ROUNDS and ends with an empty length", async () => {
    const { out, bodies } = await runMarkersOffChat((n) => oaCompressRound(`call_markers_off_${n + 1}`, `short summary ${n + 1}`));
    const view = oaClientView(out);
    assert.equal(bodies.length, MAX_LOOP_ROUNDS - 1, "every retry carries a first-seen signature; only the round limit ends the turn");
    assert.deepEqual(view.finishReasons, ["length"]);
    assert.equal(view.content, "");
    bodies.slice(0, 3).forEach((body, i) => assertCleanChatRetry(body, `re-request ${i + 1}`));
    assert.equal(new Set(bodies.slice(0, 3)).size, 1, "the receiptless retries are byte-identical");
    const refusal = ((JSON.parse(bodies[3]!) as { messages: ChatMessage[] }).messages).find((m) => m.role === "tool");
    assert.ok(typeof refusal?.content === "string" && refusal.content.includes("circuit breaker is still armed") && refusal.content.includes("continue your task without compressing"), "from the 4th failure the session breaker's refusal reaches the model as a tool result");
    for (const body of bodies) assert.ok(!body.includes("Summary too short") && !body.includes("[ACP]"), "no failure receipt or marker rides upstream");
});
