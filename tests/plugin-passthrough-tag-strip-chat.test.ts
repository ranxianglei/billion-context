import { test } from "node:test";
import assert from "node:assert/strict";
import { pipePluginChatWithStrip, pipePluginJson } from "../src/plugin.ts";
import { setLogCapture } from "../src/logger.ts";
import type { Session } from "../src/session.ts";

function makeSession(): Session {
    return {
        id: "testsess",
        protocol: "openai",
        upstreamOrigin: "http://127.0.0.1:9/v1",
        label: "test",
        createdAt: 0,
        lastUsedAt: 0,
        requests: 0,
        lastInputTokens: 0,
        stats: {},
        dirty: false,
    } as unknown as Session;
}

function makeRes(chunks: string[]) {
    return {
        writes: chunks,
        write(b: Buffer | string) {
            chunks.push(typeof b === "string" ? b : b.toString("utf8"));
            return true;
        },
        end(b?: Buffer | string) {
            if (b !== undefined) chunks.push(typeof b === "string" ? b : b.toString("utf8"));
        },
        once() {},
        destroyed: false,
        writableEnded: false,
    } as unknown as import("node:http").ServerResponse;
}

function streamOf(events: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    let i = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (i < events.length) {
                controller.enqueue(enc.encode(events[i]));
                i += 1;
            } else {
                controller.close();
            }
        },
    });
}

const TAG_OPEN = "\x3cacp tokens=\"247\" type=\"text\"\x3e";
const TAG_CLOSE = "\x3c/acp\x3e";

function chatChunk(delta: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
    return `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "qwen", choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`;
}

const DONE = "data: [DONE]\n\n";

const summaryHeader = "[Compressed conversation section]";
for (const protocol of ["openai", "anthropic", "google"] as const) {
    const frame = (text: string) => {
        if (protocol === "openai") return chatChunk({ content: text });
        if (protocol === "anthropic") return `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`;
        return `data: ${JSON.stringify({ candidates: [{ index: 0, content: { parts: [{ text }] } }] })}\n\n`;
    };
    const end = protocol === "openai" ? DONE : protocol === "anthropic"
        ? 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        : 'data: {"candidates":[{"index":0,"finishReason":"STOP"}]}\n\n';
    for (const [label, prefix, marker, keep] of [
        ["inline", "An inventory note quotes ", summaryHeader, true],
        ["line head", "Initial inventory report.\n", summaryHeader + " topic\n", false],
    ] as const) {
        test(`#5900: ${protocol} plugin SSE keeps the prose after the ${label} summary marker`, async () => {
            const tail = "The violet drawer still contains seven gears.";
            const out: string[] = [];
            await pipePluginChatWithStrip(streamOf([frame(prefix), frame(marker), frame(tail), end]), makeRes(out), protocol);
            assert.equal(out.join(""), frame(prefix) + (keep ? frame(marker) : "") + frame(tail) + end);
        });
    }
}

test("#5900: prose in another choice or in reasoning cannot legitimize a leading forged block", async () => {
    const choice = (index: number, delta: Record<string, unknown>) => chatChunk({}, { choices: [{ index, delta }] });
    const intro = choice(0, { content: "A literal quote: " });
    const reasoning = choice(1, { reasoning_content: "Signed channel " + summaryHeader });
    const args = choice(1, { tool_calls: [{ index: 0, function: { name: "read", arguments: JSON.stringify({ key: summaryHeader }) } }] });
    const quote = choice(0, { content: summaryHeader });
    const tail = choice(0, { content: " ends here." });
    const out: string[] = [];
    await pipePluginChatWithStrip(streamOf([intro, reasoning, choice(1, { content: summaryHeader }), args, quote, choice(1, { content: "forged body" }), tail, DONE]), makeRes(out), "openai");
    assert.equal(out.join(""), intro + reasoning + args + quote + tail + DONE);
});

test("#5900: nonempty Anthropic block start supplies the visible prefix for later deltas", async () => {
    const start = 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"The manual quotes "}}\n\n';
    const text = (v: string) => `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: v } })}\n\n`;
    const events = [start, text(summaryHeader), text(" in its example."), 'event: message_stop\ndata: {"type":"message_stop"}\n\n'];
    const out: string[] = [];
    await pipePluginChatWithStrip(streamOf(events), makeRes(out), "anthropic");
    assert.equal(out.join(""), events.join(""));
    let retries = 0;
    const prefix = start.replace("quotes ", "quotes this.\\n");
    const stop = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n';
    const line: string[] = [];
    await pipePluginChatWithStrip(streamOf([prefix, text(summaryHeader + "\n"), stop, events[3]]), makeRes(line), "anthropic", undefined, undefined, async () => { retries++; return null; });
    assert.equal(line.join(""), prefix + stop + events[3]);
    assert.equal(retries, 0, "the client already received real prose in the start frame");
});

test("#5900: a leading forged block still retries once and the retry can quote the header", async () => {
    const stop = chatChunk({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    const chunks = (parts: string[]) => streamOf([...parts.map(content => chatChunk({ content })), stop, DONE]);
    const parts = ["The manual quotes ", summaryHeader, " in its example."];
    const out: string[] = [];
    let retries = 0;
    await pipePluginChatWithStrip(chunks([summaryHeader, "forged contents"]), makeRes(out), "openai", undefined, undefined, async () => { retries++; return chunks(parts); });
    assert.equal(retries, 1);
    assert.equal(out.join(""), parts.map(content => chatChunk({ content })).join("") + stop + DONE);
});

test("plugin chat passthrough strips render tags from delta.content", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const events = [
        chatChunk({ role: "assistant" }),
        chatChunk({ content: `leading ${TAG_OPEN}m00042${TAG_CLOSE} trailing` }),
        chatChunk({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5 } }),
        DONE,
    ];
    await pipePluginChatWithStrip(streamOf(events), res, "openai", session);
    const text = out.join("");
    assert.ok(!text.includes("m00042"), "render tag content must not pass through");
    assert.ok(text.includes("leading  trailing"), "non-tag prose survives");
    assert.ok(text.includes("[DONE]"), "[DONE] forwarded");
    assert.equal((session.stats as Record<string, unknown>)["lastInputTokens"], 100, "usage still sampled from final chunk");
});

test("plugin chat passthrough strips tags split across deltas and flushes tail before [DONE]", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const events = [
        chatChunk({ content: `ok ${TAG_OPEN}m0` }),
        chatChunk({ content: `0042${TAG_CLOSE} tail` }),
        DONE,
    ];
    await pipePluginChatWithStrip(streamOf(events), res, "openai", session);
    const text = out.join("");
    assert.ok(!text.includes("m00042"), "split tag fully swallowed");
    assert.ok(text.includes("ok "), "first delta prose passes");
    assert.ok(text.includes("tail"), "post-tag tail flushed");
    const blocks = text.split("\n\n").filter((b) => b.trim().length > 0);
    const flushIdx = blocks.findIndex((b) => b.includes("tail"));
    const doneIdx = blocks.findIndex((b) => b.includes("[DONE]"));
    assert.ok(flushIdx !== -1 && doneIdx !== -1 && flushIdx < doneIdx, "flushed tail delta must precede [DONE]");
});

test("unified invariant: plugin chat passthrough leaves reasoning_content VERBATIM", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const events = [
        chatChunk({ reasoning_content: `think ${TAG_OPEN}m00007${TAG_CLOSE} done` }),
        DONE,
    ];
    await pipePluginChatWithStrip(streamOf(events), res, "openai", session);
    const text = out.join("");
    // Thinking channel: byte-verbatim — echo-shaped reasoning rides as-is.
    assert.ok(text.includes("m00007"), "reasoning rides verbatim (thinking channel)");
    assert.ok(text.includes("think "), "reasoning prose rides verbatim");
});

test("plugin chat passthrough drops a chunk whose delta stripped to empty", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const events = [
        chatChunk({ content: "real answer" }),
        chatChunk({ content: `${TAG_OPEN}m00123${TAG_CLOSE}${TAG_OPEN}m00124${TAG_CLOSE}` }),
        chatChunk({ content: "more" }),
        DONE,
    ];
    await pipePluginChatWithStrip(streamOf(events), res, "openai", session);
    const text = out.join("");
    assert.ok(!text.includes("m00123") && !text.includes("m00124"), "echo-only chunk stripped");
    const dataLines = text.split("\n").filter((l) => l.startsWith("data:")).filter((l) => !l.includes("[DONE]"));
    assert.equal(dataLines.length, 2, "echo-only chunk dropped; 'real answer' and 'more' forwarded");
    for (const l of dataLines) {
        assert.doesNotThrow(() => JSON.parse(l.slice(5).trim()), "every data line stays valid JSON");
    }
});

test("plugin chat passthrough keeps sibling text when one field is a pure tag echo (#463)", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const events = [
        chatChunk({ content: "real answer", reasoning_content: `${TAG_OPEN}m00044${TAG_CLOSE}` }),
        DONE,
    ];
    await pipePluginChatWithStrip(streamOf(events), res, "openai", session);
    const text = out.join("");
    // Unified invariant: reasoning_content is verbatim (thinking channel);
    // only the visible content channel is managed.
    assert.ok(text.includes("m00044"), "echo-only reasoning sibling rides verbatim (thinking channel)");
    assert.ok(text.includes("real answer"), "sibling field with real content must survive");
});

test("unified invariant: all-echo content + verbatim reasoning keeps the chunk (reasoning alone no longer drops it)", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const events = [
        chatChunk({ content: `${TAG_OPEN}m00123${TAG_CLOSE}`, reasoning_content: `${TAG_OPEN}m00124${TAG_CLOSE}` }),
        DONE,
    ];
    await pipePluginChatWithStrip(streamOf(events), res, "openai", session);
    const text = out.join("");
    // Unified invariant: content is managed (pure echo -> stripped), reasoning
    // is verbatim — so the chunk survives carrying the reasoning field alone.
    assert.ok(!text.includes("m00123"), "content echo still stripped");
    assert.ok(text.includes("m00124"), "reasoning echo rides verbatim (thinking channel)");
    const dataLines = text.split("\n").filter((l) => l.startsWith("data:")).filter((l) => !l.includes("[DONE]"));
    assert.equal(dataLines.length, 1, "chunk survives carrying the verbatim reasoning field");
});

test("plugin chat passthrough keeps tool_calls deltas byte-identical", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const toolChunk = chatChunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "compress", arguments: "{\"content\":[]}" } }] });
    const plain = chatChunk({ content: "plain text no tags" });
    const events = [plain, toolChunk, chatChunk({}, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }), DONE];
    await pipePluginChatWithStrip(streamOf(events), res, "openai", session);
    const text = out.join("");
    assert.ok(text.includes(toolChunk.trim()), "tool_calls delta untouched");
    assert.ok(text.includes(plain.trim()), "clean delta untouched");
});

test("plugin chat passthrough strips a tag streamed in tokenizer-sized fragments (#468)", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const whole = `ok ${TAG_OPEN}m00042${TAG_CLOSE} tail`;
    const micro = whole.match(/.{1,4}/g) ?? [];
    const events = [...micro.map((piece) => chatChunk({ content: piece })), DONE];
    await pipePluginChatWithStrip(streamOf(events), res, "openai", session);
    const text = out.join("");
    assert.ok(!text.includes("m00042"), "micro-fragmented tag never reassembles downstream");
    assert.ok(!text.includes("\x3cacp") && !text.includes("\x3c/acp"), "no tag fragment survives");
    const joined = text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .filter((l) => !l.includes("[DONE]"))
        .map((l) => JSON.parse(l.slice(5).trim()) as { choices?: Array<{ delta?: { content?: string } }> })
        .map((c) => c.choices?.[0]?.delta?.content ?? "")
        .join("");
    assert.equal(joined, "ok  tail", "surrounding prose reassembles to the tag-free text");
    const dataLines = text.split("\n").filter((l) => l.startsWith("data:")).filter((l) => !l.includes("[DONE]"));
    for (const l of dataLines) {
        assert.doesNotThrow(() => JSON.parse(l.slice(5).trim()), "every forwarded data line stays valid JSON");
    }
});

test("plugin anthropic passthrough strips a tag streamed in tokenizer-sized fragments (#468)", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const whole = `ok ${TAG_OPEN}m00042${TAG_CLOSE} tail`;
    const micro = whole.match(/.{1,4}/g) ?? [];
    const events = [
        ...micro.map((piece) => `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } })}\n\n`),
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`,
    ];
    await pipePluginChatWithStrip(streamOf(events), res, "anthropic", session);
    const text = out.join("");
    assert.ok(!text.includes("m00042"), "micro-fragmented tag never reassembles downstream");
    assert.ok(!text.includes("\x3cacp") && !text.includes("\x3c/acp"), "no tag fragment survives");
    const joined = text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => JSON.parse(l.slice(5).trim()) as { delta?: { type?: string; text?: string } })
        .filter((ev) => ev.delta?.type === "text_delta")
        .map((ev) => ev.delta?.text ?? "")
        .join("");
    assert.equal(joined, "ok  tail", "surrounding prose reassembles to the tag-free text");
});

test("plugin chat passthrough resolves held tail at stream end without [DONE]", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const events = [chatChunk({ content: `prose ${TAG_OPEN}m0` })];
    await pipePluginChatWithStrip(streamOf(events), res, "openai", session);
    const text = out.join("");
    assert.ok(text.includes("prose "), "clean prefix passes");
    assert.ok(!text.includes("m0"), "unclosed tag content dropped at stream end");
});

test("plugin anthropic passthrough strips render tags from text_delta but keeps signed thinking_delta byte-for-byte (#1960)", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const events = [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 42 } } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: `hmm ${TAG_OPEN}m00009${TAG_CLOSE}` } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: `hi ${TAG_OPEN}m00010${TAG_CLOSE} bye` } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ];
    await pipePluginChatWithStrip(streamOf(events), res, "anthropic", session);
    const text = out.join("");
    // #1960/KDD#10: signed thinking rides byte-for-byte — rewriting it desyncs
    // its signature and bricks replay. Only the text channel is stripped.
    assert.ok(text.includes("m00009"), "signed thinking_delta stays byte-for-byte (#1960)");
    assert.ok(!text.includes("m00010"), "render tags stripped from the text channel");
    assert.ok(text.includes("hi  bye"), "text prose survives");
    assert.ok(text.includes("hmm "), "thinking prose survives");
    assert.equal((session.stats as Record<string, unknown>)["lastInputTokens"], 42, "usage sampled from message_start");
});

test("plugin anthropic passthrough strips tags split across deltas and flushes before message_delta", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const events = [
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `ok ${TAG_OPEN}m0` } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `0042${TAG_CLOSE} tail` } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`,
    ];
    await pipePluginChatWithStrip(streamOf(events), res, "anthropic", session);
    const text = out.join("");
    assert.ok(!text.includes("m00042"), "split tag swallowed");
    assert.ok(text.includes("tail"), "tail flushed before message_delta");
    const blocks = text.split("\n\n").filter((b) => b.trim().length > 0);
    const flushIdx = blocks.findIndex((b) => b.includes("tail"));
    const msgDeltaIdx = blocks.findIndex((b) => b.includes("message_delta"));
    assert.ok(flushIdx !== -1 && msgDeltaIdx !== -1 && flushIdx < msgDeltaIdx, "flushed tail precedes message_delta");
    const flushBlock = blocks[flushIdx] ?? "";
    assert.ok(flushBlock.includes("text_delta"), "synthetic flush event is a text_delta");
});

test("plugin JSON passthrough strips render tags for openai protocol", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const body = JSON.stringify({ choices: [{ message: { content: `x ${TAG_OPEN}m00005${TAG_CLOSE}` } }], usage: { prompt_tokens: 2 } });
    await pipePluginJson(streamOf([body]), res as unknown as import("node:http").ServerResponse, session, "openai");
    const text = out.join("");
    const parsed = JSON.parse(text) as { choices: Array<{ message: { content: string } }> };
    assert.ok(!text.includes("m00005"), "tag stripped from non-streaming chat body");
    assert.equal(parsed.choices[0]?.message.content, "x ", "prose survives");
    assert.equal((session.stats as Record<string, unknown>)["lastInputTokens"], 2, "usage still sampled");
});

test("plugin JSON passthrough strips render tags for anthropic protocol", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const body = JSON.stringify({ content: [{ type: "text", text: `y ${TAG_OPEN}m00006${TAG_CLOSE}` }], usage: { input_tokens: 3 } });
    await pipePluginJson(streamOf([body]), res as unknown as import("node:http").ServerResponse, session, "anthropic");
    const text = out.join("");
    const parsed = JSON.parse(text) as { content: Array<{ text: string }> };
    assert.ok(!text.includes("m00006"), "tag stripped from non-streaming anthropic body");
    assert.equal(parsed.content[0]?.text, "y ", "prose survives");
});

test("plugin JSON passthrough stays byte-identical for tag-free bodies", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const session = makeSession();
    const body = JSON.stringify({ choices: [{ message: { content: "clean" } }], usage: { prompt_tokens: 2 } });
    await pipePluginJson(streamOf([body]), res as unknown as import("node:http").ServerResponse, session, "openai");
    assert.equal(out.join(""), body, "tag-free chat body byte-identical");
});

test("plugin passthrough strips typo'd acplike tags from anthropic text (#673)", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    const echo = "\x3cacpi tokens=\"36\" type=\"text\"\x3em00473\x3c/acpi\x3e";
    const parts: string[] = [];
    for (let i = 0; i < echo.length; i += 5) parts.push(echo.slice(i, i + 5));
    const events: string[] = [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
        ...parts.map((p) => `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: p } })}\n\n`),
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ];
    await pipePluginChatWithStrip(streamOf(events), res as unknown as import("node:http").ServerResponse, "anthropic", makeSession());
    const text = out.join("");
    assert.ok(!text.includes("acpi"), "typo'd tag must not leak to the client");
    assert.ok(!text.includes("m00473"), "tag ref must not leak to the client");
});

test("plugin passthrough warns on degenerate typo-tag-only anthropic turn (#673)", async () => {
    const logs: string[] = [];
    setLogCapture((_level, msg) => { logs.push(msg); });
    try {
        const out: string[] = [];
        const res = makeRes(out);
        const echo = "\x3cacpi tokens=\"36\" type=\"text\"\x3em00473\x3c/acpi\x3e";
        const parts: string[] = [];
        for (let i = 0; i < echo.length; i += 5) parts.push(echo.slice(i, i + 5));
        const events: string[] = [
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan the next step" } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } })}\n\n`,
            ...parts.map((p) => `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: p } })}\n\n`),
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ];
        await pipePluginChatWithStrip(streamOf(events), res as unknown as import("node:http").ServerResponse, "anthropic", makeSession());
        assert.ok(logs.some((l) => l.includes("[degenerate-turn]")), `expected degenerate-turn warn, got: ${logs.join(" | ")}`);
    } finally {
        setLogCapture(null);
    }
});

test("plugin passthrough does not warn on a clean anthropic turn (#673)", async () => {
    const logs: string[] = [];
    setLogCapture((_level, msg) => { logs.push(msg); });
    try {
        const out: string[] = [];
        const res = makeRes(out);
        const events: string[] = [
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "All done." } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ];
        await pipePluginChatWithStrip(streamOf(events), res as unknown as import("node:http").ServerResponse, "anthropic", makeSession());
        assert.ok(out.join("").includes("All done."), "clean text survives");
        assert.ok(!logs.some((l) => l.includes("[degenerate-turn]")), "no warn on clean turn");
    } finally {
        setLogCapture(null);
    }
});

test("plugin passthrough does not warn when openai turn ends with tool_calls (#673)", async () => {
    const logs: string[] = [];
    setLogCapture((_level, msg) => { logs.push(msg); });
    try {
        const out: string[] = [];
        const res = makeRes(out);
        const events: string[] = [
            chatChunk({ role: "assistant" }),
            chatChunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "f", arguments: "{}" } }] }),
            `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "qwen", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
            DONE,
        ];
        await pipePluginChatWithStrip(streamOf(events), res as unknown as import("node:http").ServerResponse, "openai", makeSession());
        assert.ok(!logs.some((l) => l.includes("[degenerate-turn]")), "tool call present: not degenerate");
    } finally {
        setLogCapture(null);
    }
});

test("plugin passthrough warns on degenerate zero-text openai stop turn (#673)", async () => {
    const logs: string[] = [];
    setLogCapture((_level, msg) => { logs.push(msg); });
    try {
        const out: string[] = [];
        const res = makeRes(out);
        const events: string[] = [
            chatChunk({ role: "assistant" }),
            `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "qwen", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
            DONE,
        ];
        await pipePluginChatWithStrip(streamOf(events), res as unknown as import("node:http").ServerResponse, "openai", makeSession());
        assert.ok(logs.some((l) => l.includes("[degenerate-turn]")), `expected degenerate-turn warn, got: ${logs.join(" | ")}`);
    } finally {
        setLogCapture(null);
    }
});
