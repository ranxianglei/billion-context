import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config, CoreMessage } from "acp-kernel";
import { createCore, createInitialState } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { runCompressLoop, createOpenaiAdapter } from "../src/loop/index.ts";
import type { ParsedStreamEvent } from "../src/loop/index.ts";

// #9877: the [DONE] branch yielded done(finishReason:"stop") unconditionally,
// overwriting the upstream finish_reason the finish chunk had already emitted
// (length / content_filter). The fallback must only fire when no finish chunk
// produced a done event, and real-tool-call passthrough rounds stay byte-exact.

function makeCtx(id: string): {
    core: ReturnType<typeof createCore>;
    config: Config;
    messages: CoreMessage[];
    session: Session;
    log: (m: string) => void;
    protocol: "openai";
} {
    return {
        core: createCore(),
        config: { modelContextLimit: 200000 } as Config,
        messages: [],
        session: {
            id,
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0 },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
        },
        log: () => {},
        protocol: "openai",
    };
}

const frame = (delta: Record<string, unknown>, finishReason?: string) =>
    `data: ${JSON.stringify({
        id: "c1",
        object: "chat.completion.chunk",
        created: 1,
        model: "gpt",
        choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
    })}\n\n`;

async function drainLoop(round1: string): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of runCompressLoop(
        new Response(round1, { status: 200 }).body!,
        makeCtx("openai-finish-reason"),
        { model: "gpt", messages: [], stream: true },
        { url: "http://mock", headers: {} },
        createOpenaiAdapter({ model: "gpt" }),
    )) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
}

async function collectEvents(round1: string): Promise<ParsedStreamEvent[]> {
    const adapter = createOpenaiAdapter({ model: "gpt" });
    const events: ParsedStreamEvent[] = [];
    for await (const ev of adapter.parseStream(new Response(round1, { status: 200 }).body!, 1)) events.push(ev);
    return events;
}

for (const reason of ["length", "content_filter", "stop"]) {
    test(`openai loop: upstream finish_reason=${reason} reaches the client unchanged (#9877)`, async () => {
        const round1 =
            frame({ role: "assistant" }) +
            frame({ content: "partial reply" }) +
            frame({}, reason) +
            "data: [DONE]\n\n";
        const out = await drainLoop(round1);
        const finishCount = (out.match(new RegExp(`"finish_reason":"${reason}"`, "g")) || []).length;
        assert.equal(finishCount, 1, `expected exactly one finish_reason:${reason} on the wire:\n${out}`);
        if (reason !== "stop") {
            assert.ok(!out.includes('"finish_reason":"stop"'), `[DONE] overwrote ${reason} with stop:\n${out}`);
        }
        assert.ok(out.includes("data: [DONE]"), "[DONE] terminator present");
    });
}

test("openai adapter: finish_reason=length yields a single done event, not a stop override (#9877)", async () => {
    const round1 = frame({ content: "partial" }) + frame({}, "length") + "data: [DONE]\n\n";
    const events = await collectEvents(round1);
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1, `expected exactly one done event, got ${dones.length}`);
    assert.equal(dones[0].kind === "done" && dones[0].finishReason, "length");
});

test("openai adapter: [DONE] without a finish chunk still falls back to finish_reason=stop (#9877 negative)", async () => {
    const round1 = frame({ role: "assistant" }) + frame({ content: "hello" }) + "data: [DONE]\n\n";
    const events = await collectEvents(round1);
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1, "the [DONE] fallback done event must survive when no finish chunk arrived");
    assert.equal(dones[0].kind === "done" && dones[0].finishReason, "stop");
    const out = await drainLoop(round1);
    assert.equal((out.match(/"finish_reason":"stop"/g) || []).length, 1, "fallback completion carries finish_reason:stop once");
});

test("openai loop: real tool-call round stays verbatim (raw finish chunk + [DONE], no synthetic completion) (#9877)", async () => {
    const round1 =
        frame({ role: "assistant" }) +
        frame({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }] }) +
        frame({}, "tool_calls") +
        "data: [DONE]\n\n";
    const out = await drainLoop(round1);
    assert.ok(out.includes("bash"), "tool call fragment forwarded verbatim");
    assert.ok(out.includes('"finish_reason":"tool_calls"'), "upstream finish chunk forwarded verbatim");
    assert.equal((out.match(/data: \[DONE\]/g) || []).length, 1, "exactly one [DONE] frame");
    assert.ok(!out.includes("chatcmpl-proxy"), "no synthetic completion on a passthrough tool-call round");
    const events = await collectEvents(round1);
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1, "single done event on a tool-call round");
    assert.equal(dones[0].kind === "done" && dones[0].finishReason, "tool_calls");
    assert.equal(dones[0].kind === "done" && dones[0].suppressCompletion, true);
});
