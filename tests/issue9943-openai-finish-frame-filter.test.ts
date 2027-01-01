// #9943: the openai finish_reason frame bypassed the prose filter/
// normalization pipeline (rawBuf handed straight to meta) and a proxy-only
// round lost the finish frame's prose entirely (absorb -> finish settles and
// clears pending -> frame pushed to rawToolChunks and never replayed).
// #9484: the tag-echo machine is disarmed by default under the egress plane;
// this file pins its ARMED behavior (switch on; the plane stays at default).
process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "1";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOpenaiAdapter } from "../src/loop/index.ts";
import type { CompressLoopAdapter, ParsedStreamEvent } from "../src/loop/index.ts";
import { runCompressLoop } from "../src/loop/index.ts";
import { createCore, createInitialState } from "acp-kernel";
import type { Config, CoreMessage } from "acp-kernel";
import type { Session } from "../src/session.ts";

const TAG = "\x3cacp tokens=\"2\" type=\"text\"\x3em00001\x3c/acp\x3e";
const TAG_JSON = JSON.stringify(TAG).slice(1, -1);

async function collect(adapter: CompressLoopAdapter, body: string): Promise<ParsedStreamEvent[]> {
    const events: ParsedStreamEvent[] = [];
    for await (const ev of adapter.parseStream(new Response(body, { status: 200 }).body!, 1)) events.push(ev);
    return events;
}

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

async function drainLoop(round1: string): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of runCompressLoop(
        new Response(round1, { status: 200 }).body!,
        makeCtx("openai-finish-frame-9943"),
        { model: "gpt", messages: [], stream: true },
        { url: "http://mock", headers: {} },
        createOpenaiAdapter({ model: "gpt" }),
    )) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
}

function clientBytes(events: ParsedStreamEvent[]): string {
    return events.map((e) => {
        const b = (e as { raw?: Buffer; chunk?: Buffer });
        return (b.raw ?? b.chunk)?.toString("utf8") ?? "";
    }).join("");
}

function sse(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

const realFrame = sse({
    choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, id: "call_r", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } }] },
        finish_reason: null,
    }],
});

test("#9943 mixed round: proxy tool_call fragment on the finish frame never leaks to the client", async () => {
    const adapter = createOpenaiAdapter({ model: "gpt" });
    const events = await collect(
        adapter,
        sse({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }) +
            realFrame +
            sse({
                choices: [{
                    index: 0,
                    delta: { tool_calls: [{ index: 1, id: "call_p", type: "function", function: { name: "bili_compress", arguments: '{"content":[]}' } }] },
                    finish_reason: "tool_calls",
                }],
            }) +
            "data: [DONE]\n\n",
    );
    const out = clientBytes(events);
    assert.ok(out.includes('"call_r"'), `real tool call survives, got: ${out}`);
    assert.ok(out.includes("a.ts"), `real tool args survive, got: ${out}`);
    assert.ok(!out.includes("bili_compress"), `proxy tool_call fragment must not leak, got: ${out}`);
    assert.ok(!out.includes('"call_p"'), `proxy tool_call id must not leak, got: ${out}`);
    assert.equal((out.match(/"finish_reason":"tool_calls"/g) ?? []).length, 1, `finish_reason preserved exactly once, got: ${out}`);
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1);
    assert.equal(dones[0].kind === "done" && dones[0].finishReason, "tool_calls");
    assert.equal(dones[0].kind === "done" && dones[0].suppressCompletion, true);
});

test("#9943 mixed round: tag-echo in finish frame content is filtered and the frame stays valid", async () => {
    const adapter = createOpenaiAdapter({ model: "gpt" });
    const events = await collect(
        adapter,
        sse({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }) +
            realFrame +
            sse({
                choices: [{
                    index: 0,
                    delta: {
                        content: `before ${TAG} after`,
                        tool_calls: [{ index: 1, id: "call_p", type: "function", function: { name: "bili_compress", arguments: "{}" } }],
                    },
                    finish_reason: "tool_calls",
                }],
            }) +
            "data: [DONE]\n\n",
    );
    const out = clientBytes(events);
    assert.ok(!out.includes(TAG_JSON), `render tag echo must be filtered from the finish frame, got: ${out}`);
    assert.ok(out.includes("after"), `filtered prose survives, got: ${out}`);
    assert.ok(!out.includes("bili_compress"), `proxy fragment stripped, got: ${out}`);
    assert.equal((out.match(/"finish_reason":"tool_calls"/g) ?? []).length, 1, `finish_reason preserved once, got: ${out}`);
});

test("#9943 mixed round: reasoning alias key on the finish frame is normalized to reasoning_content", async () => {
    const adapter = createOpenaiAdapter({ model: "gpt" });
    const events = await collect(
        adapter,
        sse({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }) +
            realFrame +
            sse({
                choices: [{
                    index: 0,
                    delta: { reasoning: "think-finish" },
                    finish_reason: "tool_calls",
                }],
            }) +
            "data: [DONE]\n\n",
    );
    const out = clientBytes(events);
    assert.ok(out.includes('"reasoning_content":"think-finish"'), `alias normalized to reasoning_content, got: ${out}`);
    assert.ok(!out.includes('"reasoning":"think-finish"'), `legacy alias key must not leak, got: ${out}`);
});

test("#9943 proxy-only round: finish frame with proxy tool_call + prose delivers the prose on the wire", async () => {
    const adapter = createOpenaiAdapter({ model: "gpt" });
    const events = await collect(
        adapter,
        sse({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }) +
            sse({
                choices: [{
                    index: 0,
                    delta: {
                        content: "final words",
                        tool_calls: [{ index: 0, id: "call_p", type: "function", function: { name: "bili_compress", arguments: "{}" } }],
                    },
                    finish_reason: "tool_calls",
                }],
            }),
    );
    const out = clientBytes(events);
    assert.equal((out.match(/final words/g) ?? []).length, 1, `finish-frame prose reaches the client exactly once, got: ${out}`);
    assert.ok(!out.includes("bili_compress"), `proxy call must not leak, got: ${out}`);
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1);
    assert.equal(dones[0].kind === "done" && dones[0].finishReason, "tool_calls");
});

test("#9943 proxy-only round: finish frame prose is filtered through tag-echo and the proxy call stays off the wire", async () => {
    const adapter = createOpenaiAdapter({ model: "gpt" });
    const round1 =
        sse({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }) +
            sse({
                choices: [{
                    index: 0,
                    delta: {
                        content: `keep ${TAG} once`,
                        tool_calls: [{ index: 0, id: "call_p", type: "function", function: { name: "bili_compress", arguments: "{}" } }],
                    },
                    finish_reason: "length",
                }],
            });
    const events = await collect(adapter, round1);
    const parsedOut = clientBytes(events);
    assert.ok(!parsedOut.includes(TAG_JSON), `tag echo filtered on the proxy-only finish frame, got: ${parsedOut}`);
    assert.ok(parsedOut.includes("keep") && parsedOut.includes("once"), `filtered prose arrives, got: ${parsedOut}`);
    assert.ok(!parsedOut.includes("bili_compress"), `proxy call must not leak on the wire, got: ${parsedOut}`);
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1);
    assert.equal(dones[0].kind === "done" && dones[0].finishReason, "length");
});

test("#9943 negative: [DONE] without any finish frame still falls back to finish_reason=stop", async () => {
    const adapter = createOpenaiAdapter({ model: "gpt" });
    const events = await collect(
        adapter,
        sse({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }) +
            sse({ choices: [{ index: 0, delta: { content: "plain" }, finish_reason: null }] }) +
            "data: [DONE]\n\n",
    );
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1);
    assert.equal(dones[0].kind === "done" && dones[0].finishReason, "stop");
});

test("#9943 negative: a clean real-round finish frame is forwarded byte-exact (no needless rewrite)", async () => {
    const adapter = createOpenaiAdapter({ model: "gpt" });
    const finish = sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    const events = await collect(
        adapter,
        sse({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }) +
            realFrame +
            finish +
            "data: [DONE]\n\n",
    );
    const out = clientBytes(events);
    assert.ok(out.includes(finish.trim()), `clean finish frame forwarded byte-exact, got: ${out}`);
});

function assembleContent(out: string): { content: string; contentAfterFinish: boolean } {
    let content = "";
    let seenFinish = false;
    let contentAfterFinish = false;
    for (const line of out.split("\n")) {
        if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
        const parsed = JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }> };
        const c = parsed.choices?.[0];
        if (!c) continue;
        if (c.finish_reason) {
            seenFinish = true;
            if (typeof c.delta?.content === "string") content += c.delta.content;
            continue;
        }
        if (typeof c.delta?.content === "string") {
            if (seenFinish) contentAfterFinish = true;
            content += c.delta.content;
        }
    }
    return { content, contentAfterFinish };
}

for (const tail of ["tail <", "完成\n好"]) {
    test(`#9943 mixed round: a filter-held tail on the finish frame keeps content order (${JSON.stringify(tail)})`, async () => {
        const round1 =
            sse({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }) +
            realFrame +
            sse({ choices: [{ index: 0, delta: { content: tail }, finish_reason: "tool_calls" }] }) +
            "data: [DONE]\n\n";
        const out = await drainLoop(round1);
        const { content, contentAfterFinish } = assembleContent(out);
        assert.equal(content, tail, `content bytes keep arrival order, got: ${out}`);
        assert.equal(contentAfterFinish, false, `no content frame after the finish_reason frame, got: ${out}`);
    });
}
