// #9484: the tag-echo machine is disarmed by default under the egress plane
// (eg mode — the server holds exact message identities there, so the
// shape-guessing strip is retired behind a switch). This file pins the
// machine's ARMED behavior: declare the armed environment explicitly
// (switch on; the plane stays at its default).
process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "1";
// #9558: the egress plane is DEFAULT-ON (2026-12-09 owner ruling) and #9434
// refuses a turn with no op-log backend (rule 0: no silent degradation). The
// old `SessionStore({ enabled: false })` harness therefore 500s every request
// before the strip pipe ever runs. Migrate to the eg-on harness shape used by
// tests/issue8932-plugin-res-acp-e2e.test.ts: a real hermetic store so the
// plane has its backend, and declare the plane explicitly (same as #8932).
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { activeThrottleHolds, _resetUpstreamThrottleForTest } from "../src/upstream-throttle.ts";
import { LEADING_ACP_TAG_RE } from "../src/storage/egress-record.ts";
import { ANCHOR_TAG_STRIP_RE } from "../src/server/egress-anchor.ts";

// Render-tag pieces are assembled from hex escapes so no literal tag sequence
// appears in this file's source.
const LT = "\x3c";
const GT = "\x3e";
const TAG = (id: string, tokens = 177) => `${LT}acp dir="req" tokens="${tokens}" type="text"${GT}${id}${LT}/acp${GT}`;
const OPEN_MARK = `${LT}acp `;
const CLOSE_MARK = `${LT}/acp${GT}`;

// #9558: the egress plane stamps every booked reply with two INTENTIONAL
// artifacts — a res citation tag prepended to the first text (#8920: the client
// reads each message's rid off the wire) and a wire anchor on the reasoning
// channel (#9036/#9470: the incremental probe's fork point). Per the owner's
// ruling both ride verbatim and the HOST strips them at render time. These tests
// pin the TAG-ECHO behavior (echoed req tags stripped, prose intact), so
// simulate that host strip at each assertion point — the same pattern
// tests/issue8932-plugin-res-acp-e2e.test.ts uses. A no-op when a reply is not
// stamped (e.g. a side request), so it is safe on every lane.
function hostVisible(s: string): string {
    return s.replace(LEADING_ACP_TAG_RE, "").replace(ANCHOR_TAG_STRIP_RE, "");
}

interface Harness {
    proxyPort: number;
    upstreamPort: number;
    hits(): number;
    close(): Promise<void>;
}

// #9558: one hermetic data root for the whole file. The egress plane is
// default-ON and #9434 refuses a turn with no op-log backend, so the store
// must be a REAL enabled SessionStore (same shape as the #8932 harness).
const harnessDir = mkdtempSync(join(tmpdir(), "bili-9558-tagstrip-"));

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function openaiChunk(data: unknown): string {
    return `data: ${JSON.stringify(data)}\n\n`;
}

async function startHarness(
    compress: { injectTool: boolean; injectNudge: boolean },
    scripts: string[][],
    json: boolean,
    statuses: number[] = [],
): Promise<Harness> {
    let call = 0;
    const upstream = http.createServer((req, res) => {
        req.on("data", () => {});
        req.on("end", () => {
            const status = statuses[call] ?? 200;
            res.writeHead(status, { "content-type": status === 429 ? "application/json" : json ? "application/json" : "text/event-stream" });
            const script = scripts[Math.min(call, scripts.length - 1)]!;
            call += 1;
            for (const line of script) res.write(line);
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    return (async () => {
        await once(upstream, "listening");
        const upstreamPort = (upstream.address() as AddressInfo).port;
        _setStoreForTest(new SessionStore({ dir: join(harnessDir, "sessions"), enabled: true, debounceMs: 15 }));
        setRegistryForTest({});
        const proxy = await startServer({
            port: 0,
            host: "127.0.0.1",
            upstream: "http://127.0.0.1",
            routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "claude-test": { context: 400_000 }, "gpt-test": { context: 400_000 } } } },
            modelContextLimit: 400_000,
            kernelConfig: defaultConfig(400_000),
            promptCache: { routing: "auto" },
            compress,
            sessionHeader: "x-acp-session",
            log: false,
            debug: false,
            passthrough: false,
            autoUpdate: false,
            compat: { roles: {} },
            streamErrorShape: "protocol",
            passthroughSource: null,
            autoRestartOnUpdate: false,
            updateTag: "latest",
            advisoryCheck: false,
            releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        } as ProxyOptions);
        await once(proxy, "listening");
        const proxyPort = (proxy.address() as AddressInfo).port;
        return {
            proxyPort,
            upstreamPort,
            hits: () => call,
            close: async () => {
                proxy.close();
                proxy.closeIdleConnections?.();
                await once(proxy, "close");
                upstream.close();
                upstream.closeIdleConnections?.();
                await once(upstream, "close");
            },
        };
    })();
}

function tagEchoAnthropicScript(): string[] {
    const full = `好的，总结如下 ${TAG("m00155")}${TAG("m00155", 44)}${TAG("m00156", 33)}另外 5 « 6 成立${TAG("m00157")}完毕`;
    const splitAt = [7, 20, 26, 41, 48, 60];
    const parts: string[] = [];
    let prev = 0;
    for (const s of splitAt) {
        parts.push(full.slice(prev, s));
        prev = s;
    }
    parts.push(full.slice(prev));
    return [
        anthropicSse("message_start", { type: "message_start", message: { id: "msg_ninj_1", role: "assistant", usage: { input_tokens: 20 } } }),
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        ...parts.map((p) => anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: p } })),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }),
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ];
}

function tagEchoOpenAiScript(): string[] {
    const full = `title: ${TAG("m00009", 12)}summary ok`;
    const parts = [full.slice(0, 6), full.slice(6, 22), full.slice(22)];
    const base = { id: "chatcmpl_ninj", object: "chat.completion.chunk", created: 1, model: "gpt-test" };
    return [
        openaiChunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }),
        ...parts.map((p) => openaiChunk({ ...base, choices: [{ index: 0, delta: { content: p } }] })),
        openaiChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
    ];
}

function cleanAnthropicText(raw: string): string {
    return [...raw.matchAll(/"type":"text_delta","text":"((?:[^"\\]|\\.)*)"/g)]
        .map((m) => JSON.parse(`"${m[1]}"`) as string)
        .join("");
}

function cleanOpenAiContent(raw: string): string {
    let out = "";
    for (const line of raw.split("\n")) {
        if (!line.startsWith("data:") || line.slice(5).trim() === "[DONE]") continue;
        try {
            const obj = JSON.parse(line.slice(5).trim()) as { choices?: Array<{ delta?: { content?: string } }> };
            out += obj.choices?.[0]?.delta?.content ?? "";
        } catch {}
    }
    return out;
}

test("#460: non-injected anthropic SSE — echoed render tags stripped, prose intact", async () => {
    const h = await startHarness({ injectTool: false, injectNudge: false }, [tagEchoAnthropicScript()], false);
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "noinject-anth" },
            body: JSON.stringify({ model: "claude-test", max_tokens: 1024, stream: true, system: "You are a test assistant.", messages: [{ role: "user", content: "hello" }] }),
        });
        assert.equal(resp.status, 200);
        let raw = "";
        for await (const chunk of resp.body!) raw += Buffer.from(chunk).toString("utf8");
        const clientText = hostVisible(cleanAnthropicText(raw));
        assert.equal(clientText.includes(OPEN_MARK), false, "client stream leaked a render open tag");
        assert.equal(clientText.includes(CLOSE_MARK), false, "client stream leaked a render close tag");
        assert.ok(clientText.endsWith("好的，总结如下 另外 5 « 6 成立完毕"), `unexpected client text: ${JSON.stringify(clientText)}`);
        assert.ok(raw.includes("message_stop"), "terminal event missing");
    } finally {
        await h.close();
    }
});

test("#460: non-injected anthropic SSE without tags — content preserved through the egress plane (stamps stripped at render)", async () => {
    const script = [
        anthropicSse("message_start", { type: "message_start", message: { id: "msg_ninj_2", role: "assistant", usage: { input_tokens: 20 } } }),
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "plain " } }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "prose" } }),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }),
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ];
    const h = await startHarness({ injectTool: false, injectNudge: false }, [script], false);
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "noinject-anth-clean" },
            body: JSON.stringify({ model: "claude-test", max_tokens: 1024, stream: true, system: "s", messages: [{ role: "user", content: "hello" }] }),
        });
        assert.equal(resp.status, 200);
        let raw = "";
        for await (const chunk of resp.body!) raw += Buffer.from(chunk).toString("utf8");
        // #9558: byte-identity is no longer the contract — the egress plane stamps
        // every booked reply (citation #8920 + anchor #9036/#9470), and the host
        // strips both at render. What this test guards is that the tag-echo pipe
        // does NOT corrupt a tag-free stream, so assert the client-visible content
        // survives intact after the host strip.
        assert.equal(hostVisible(cleanAnthropicText(raw)), "plain prose", "tag-free content must survive the egress plane unmodified");
        assert.ok(raw.includes("message_stop"), "terminal event missing");
    } finally {
        await h.close();
    }
});

test("#460: openai title-gen (max_tokens<=200) SSE — echoed render tags stripped, [DONE] intact", async () => {
    const h = await startHarness({ injectTool: true, injectNudge: true }, [tagEchoOpenAiScript()], false);
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "noinject-openai-title" },
            body: JSON.stringify({ model: "gpt-test", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hello" }] }),
        });
        assert.equal(resp.status, 200);
        let raw = "";
        for await (const chunk of resp.body!) raw += Buffer.from(chunk).toString("utf8");
        assert.equal(raw.includes(OPEN_MARK), false, "client stream leaked a render open tag");
        assert.equal(raw.includes(CLOSE_MARK), false, "client stream leaked a render close tag");
        assert.equal(cleanOpenAiContent(raw), "title: summary ok", `unexpected content: ${JSON.stringify(cleanOpenAiContent(raw))}`);
        assert.ok(raw.includes("[DONE]"), "[DONE] missing");
        assert.ok(raw.includes('"finish_reason":"stop"'), "finish_reason chunk missing");
    } finally {
        await h.close();
    }
});

function responsesSse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function chunkText(text: string, step: number): string[] {
    const out: string[] = [];
    for (let i = 0; i < text.length; i += step) out.push(text.slice(i, i + step));
    return out;
}

function cleanResponsesDeltaText(raw: string): string {
    let out = "";
    for (const line of raw.split("\n")) {
        if (!line.startsWith("data:")) continue;
        try {
            const obj = JSON.parse(line.slice(5).trim()) as { type?: string; delta?: string };
            out += obj?.type === "response.output_text.delta" ? obj.delta ?? "" : "";
        } catch {}
    }
    return out;
}

function tagEchoResponsesScript(): string[] {
    const full = `压缩前 ${TAG("m00155")}${TAG("m00156", 33)}后 5 « 6 成立`;
    const chunk = chunkText(full, 7);
    let item = "item_ninj_r1";
    return [
        responsesSse("response.created", { type: "response.created", response: { id: "resp_ninj_r1", status: "in_progress", output: [] } }),
        responsesSse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant", content: [] } }),
        responsesSse("response.content_part.added", { type: "response.content_part.added", item_id: item, output_index: 0, part: { type: "output_text", text: "" } }),
        ...chunk.map((p) => responsesSse("response.output_text.delta", { type: "response.output_text.delta", item_id: item, output_index: 0, delta: p })),
        responsesSse("response.output_text.done", { type: "response.output_text.done", item_id: item, output_index: 0, text: full }),
        responsesSse("response.content_part.done", { type: "response.content_part.done", item_id: item, output_index: 0, part: { type: "output_text", text: full } }),
        responsesSse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: full }] } }),
        responsesSse("response.completed", { type: "response.completed", response: { id: "resp_ninj_r1", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: full }] }], usage: { input_tokens: 30, output_tokens: 9, total_tokens: 39 } } }),
    ];
}

function cleanResponsesScript(): string[] {
    const text = "plain prose 5 < 6 holds";
    return [
        responsesSse("response.created", { type: "response.created", response: { id: "resp_ninj_r2", status: "in_progress", output: [] } }),
        responsesSse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant", content: [] } }),
        responsesSse("response.output_text.delta", { type: "response.output_text.delta", item_id: "item_ninj_r2", output_index: 0, delta: "plain " }),
        responsesSse("response.output_text.delta", { type: "response.output_text.delta", item_id: "item_ninj_r2", output_index: 0, delta: "prose 5 < 6 holds" }),
        responsesSse("response.output_text.done", { type: "response.output_text.done", item_id: "item_ninj_r2", output_index: 0, text }),
        responsesSse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } }),
        responsesSse("response.completed", { type: "response.completed", response: { id: "resp_ninj_r2", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }], usage: { input_tokens: 28, output_tokens: 5, total_tokens: 33 } } }),
    ];
}

test("#460 residual: native Responses compaction (resetAfterSuccess) SSE — echoed render tags stripped, response.completed intact", async () => {
    const h = await startHarness({ injectTool: true, injectNudge: true }, [tagEchoResponsesScript()], false);
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/responses`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "noinject-resp-compact" },
            body: JSON.stringify({ model: "gpt-test", stream: true, session_id: "noinject-resp-compact", instructions: "You are a test agent.", input: [{ type: "message", role: "user", content: "hello" }, { type: "compaction_trigger" }] }),
        });
        assert.equal(resp.status, 200, "native compact request must still forward to upstream");
        let raw = "";
        for await (const chunk of resp.body!) raw += Buffer.from(chunk).toString("utf8");
        const clientText = hostVisible(cleanResponsesDeltaText(raw));
        assert.equal(clientText.includes(OPEN_MARK), false, "client stream leaked a render open tag");
        assert.equal(clientText.includes(CLOSE_MARK), false, "client stream leaked a render close tag");
        assert.equal(clientText, "压缩前 后 5 « 6 成立", `unexpected client text: ${JSON.stringify(clientText)}`);
        assert.ok(raw.includes("response.completed"), "terminal event missing");
    } finally {
        await h.close();
    }
});

test("#460 residual: tag-free Responses compaction SSE — content preserved through the egress plane (stamps stripped at render)", async () => {
    const h = await startHarness({ injectTool: true, injectNudge: true }, [cleanResponsesScript()], false);
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/responses`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "noinject-resp-clean" },
            body: JSON.stringify({ model: "gpt-test", stream: true, session_id: "noinject-resp-clean", instructions: "s", input: [{ type: "message", role: "user", content: "hello" }, { type: "compaction_trigger" }] }),
        });
        assert.equal(resp.status, 200);
        let raw = "";
        for await (const chunk of resp.body!) raw += Buffer.from(chunk).toString("utf8");
        // #9558: byte-identity is no longer the contract — the egress plane stamps
        // every booked reply; the host strips the stamps at render. Assert the
        // client-visible content survives the tag-echo pipe intact.
        assert.equal(hostVisible(cleanResponsesDeltaText(raw)), "plain prose 5 < 6 holds", "tag-free compact content must survive the egress plane unmodified");
        assert.ok(raw.includes("response.completed"), "terminal event missing");
    } finally {
        await h.close();
    }
});

test("#460 residual: non-injected NON-STREAMING openai JSON — echoed render tags stripped, body stays valid JSON", async () => {
    const full = `title: ${TAG("m00009", 12)}summary ok`;
    const completion = { id: "chatcmpl_ninj_json", object: "chat.completion", created: 1, model: "gpt-test", choices: [{ index: 0, message: { role: "assistant", content: full }, finish_reason: "stop" }] };
    const h = await startHarness({ injectTool: true, injectNudge: true }, [[JSON.stringify(completion)]], true);
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "noinject-openai-json" },
            body: JSON.stringify({ model: "gpt-test", max_tokens: 100, stream: false, messages: [{ role: "user", content: "hello" }] }),
        });
        assert.equal(resp.status, 200);
        let bodyText = "";
        for await (const chunk of resp.body!) bodyText += Buffer.from(chunk).toString("utf8");
        try {
            const parsed = JSON.parse(bodyText) as { choices?: Array<{ message?: { content?: string } }> };
            assert.equal(parsed.choices?.[0]?.message?.content, "title: summary ok", `unexpected content: ${JSON.stringify(bodyText)}`);
        } catch {
            assert.ok(false, "client body is not valid JSON");
        }
        assert.equal(bodyText.includes(OPEN_MARK), false, "client body leaked a render open tag");
        assert.equal(bodyText.includes(CLOSE_MARK), false, "client body leaked a render close tag");
    } finally {
        await h.close();
    }
});

test("#460 residual: non-injected NON-STREAMING responses JSON — echoed render tags stripped from output items", async () => {
    const full = `title: ${TAG("m00009", 12)}summary ok`;
    const response = { id: "resp_ninj_json", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: full }] }] };
    const h = await startHarness({ injectTool: true, injectNudge: true }, [[JSON.stringify(response)]], true);
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/responses`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "noinject-resp-json" },
            body: JSON.stringify({ model: "gpt-test", stream: false, session_id: "noinject-resp-json", input: [{ type: "message", role: "user", content: "hello" }] }),
        });
        assert.equal(resp.status, 200);
        let bodyText = "";
        for await (const chunk of resp.body!) bodyText += Buffer.from(chunk).toString("utf8");
        let text: string | undefined;
        try {
            const parsed = JSON.parse(bodyText) as { output?: Array<{ content?: Array<{ text: string }> }> };
            text = parsed.output?.[0]?.content?.[0]?.text;
        } catch {}
        const clientText = hostVisible(text ?? "");
        assert.equal(clientText.includes(OPEN_MARK), false, "client body leaked a render open tag");
        assert.equal(clientText, "title: summary ok", `unexpected body: ${JSON.stringify(bodyText)}`);
    } finally {
        await h.close();
    }
});

test("#460 residual: tag-free NON-STREAMING JSON — byte-identical passthrough", async () => {
    const completion = { id: "chatcmpl_ninj_clean", object: "chat.completion", created: 1, model: "gpt-test", choices: [{ index: 0, message: { role: "assistant", content: "plain 5 < 6 summary" }, finish_reason: "stop" }] };
    const h = await startHarness({ injectTool: true, injectNudge: true }, [[JSON.stringify(completion)]], true);
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "noinject-openai-clean" },
            body: JSON.stringify({ model: "gpt-test", max_tokens: 100, stream: false, messages: [{ role: "user", content: "hello" }] }),
        });
        assert.equal(resp.status, 200);
        let bodyText = "";
        for await (const chunk of resp.body!) bodyText += Buffer.from(chunk).toString("utf8");
        assert.equal(bodyText, JSON.stringify(completion), "tag-free JSON body must pass through byte-identical");
    } finally {
        await h.close();
    }
});

function tagEchoOpenAiSplitScript(): string[] {
    const full = `title: ${TAG("m00009", 12)}summary ok`;
    const chunk = chunkText(full, 5);
    const base = { id: "chatcmpl_split", object: "chat.completion.chunk", created: 1, model: "gpt-test" };
    return [
        openaiChunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }),
        ...chunk.map((p) => openaiChunk({ ...base, choices: [{ index: 0, delta: { content: p } }] })),
        openaiChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
    ];
}

test("#468: openai SSE with the render OPEN tag split across chunks — stripped, not echoed", async () => {
    const h = await startHarness({ injectTool: false, injectNudge: false }, [tagEchoOpenAiSplitScript()], false);
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "noinject-openai-split" },
            body: JSON.stringify({ model: "gpt-test", max_tokens: 1024, stream: true, messages: [{ role: "user", content: "hello" }] }),
        });
        assert.equal(resp.status, 200);
        let raw = "";
        for await (const chunk of resp.body!) raw += Buffer.from(chunk).toString("utf8");
        const clientText = hostVisible(cleanOpenAiContent(raw));
        assert.equal(clientText.includes(OPEN_MARK), false, "client stream leaked a render open tag");
        assert.equal(clientText.includes(CLOSE_MARK), false, "client stream leaked a render close tag");
        assert.equal(clientText, "title: summary ok", `unexpected content: ${JSON.stringify(clientText)}`);
        assert.ok(raw.includes("[DONE]"), "[DONE] missing");
    } finally {
        await h.close();
    }
});

test("#475 G3: fake-completion buffering + streaming request answered with JSON — stripped body still delivered", async () => {
    // With BILI_FAKE_COMPLETION_RETRIES>0 and a streaming request, the #378
    // buffering block consumes upstream.body before the ladder; the G3 JSON
    // strip branch must read responseBody, not the drained upstream.body.
    process.env.BILI_FAKE_COMPLETION_RETRIES = "1";
    const full = `title: ${TAG("m00009", 12)}summary ok`;
    const completion = { id: "chatcmpl_fc_json", object: "chat.completion", created: 1, model: "gpt-test", choices: [{ index: 0, message: { role: "assistant", content: full }, finish_reason: "stop" }] };
    const h = await startHarness({ injectTool: false, injectNudge: false }, [[JSON.stringify(completion)]], true);
    try {
        // Not a side request (budget > 200) so the fake-completion buffering
        // block runs — this test guards against it draining upstream.body
        // before the G3 JSON strip branch reads responseBody.
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "noinject-fc-json" },
            body: JSON.stringify({ model: "gpt-test", max_tokens: 4096, stream: true, messages: [{ role: "user", content: "hello" }] }),
        });
        assert.equal(resp.status, 200);
        let bodyText = "";
        for await (const chunk of resp.body!) bodyText += Buffer.from(chunk).toString("utf8");
        const parsed = JSON.parse(bodyText) as { choices?: Array<{ message?: { content?: string } }> };
        const clientText = hostVisible(parsed.choices?.[0]?.message?.content ?? "");
        assert.equal(clientText, "title: summary ok", `unexpected body: ${JSON.stringify(bodyText)}`);
        assert.equal(clientText.includes(OPEN_MARK), false, "client body leaked a render open tag");
    } finally {
        delete process.env.BILI_FAKE_COMPLETION_RETRIES;
        await h.close();
    }
});
test("#4204 side-lane continuation 429 remains scoped to its request model", async () => {
    const previousThrottle = {
        BILI_THROTTLE_429: process.env.BILI_THROTTLE_429,
        BILI_THROTTLE_429_MAX_CONSECUTIVE: process.env.BILI_THROTTLE_429_MAX_CONSECUTIVE,
        BILI_THROTTLE_429_BASE_DELAY_MS: process.env.BILI_THROTTLE_429_BASE_DELAY_MS,
        BILI_THROTTLE_429_MAX_DELAY_MS: process.env.BILI_THROTTLE_429_MAX_DELAY_MS,
    };
    process.env.BILI_THROTTLE_429 = "1";
    process.env.BILI_THROTTLE_429_MAX_CONSECUTIVE = "5";
    process.env.BILI_THROTTLE_429_BASE_DELAY_MS = "1000";
    process.env.BILI_THROTTLE_429_MAX_DELAY_MS = "8000";
    _resetUpstreamThrottleForTest();

    const modelError = JSON.stringify({
        error: { code: "keyring_model_temporarily_unavailable", model: "model-a", message: "model unavailable" },
    });
    const modelATagOnlyTurn = [
        openaiChunk({ id: "chatcmpl_side_a", object: "chat.completion.chunk", model: "model-a", choices: [{ index: 0, delta: { role: "assistant" } }] }),
        openaiChunk({ id: "chatcmpl_side_a", object: "chat.completion.chunk", model: "model-a", choices: [{ index: 0, delta: { content: TAG("m00009") } }] }),
        openaiChunk({ id: "chatcmpl_side_a", object: "chat.completion.chunk", model: "model-a", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
    ];
    const healthyModelB = [
        openaiChunk({ id: "chatcmpl_ok", object: "chat.completion.chunk", model: "model-b", choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] }),
        openaiChunk({ id: "chatcmpl_ok", object: "chat.completion.chunk", model: "model-b", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
    ];
    const h = await startHarness(
        { injectTool: false, injectNudge: false },
        [modelATagOnlyTurn, [modelError], healthyModelB],
        false,
        [200, 429, 200],
    );
    try {
        const side = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "side-throttle-model", authorization: "Bearer same-key" },
            body: JSON.stringify({ model: "model-a", max_tokens: 100, stream: true, messages: [{ role: "user", content: "title?" }] }),
        });
        assert.equal(side.status, 200);
        await side.text();
        assert.equal(h.hits(), 2, "the empty side turn performs exactly one continuation refetch");
        assert.equal(activeThrottleHolds().length, 1);
        assert.equal(activeThrottleHolds()[0].model, "model-a", "the continuation's exact KeyRing marker scopes the hold");

        const otherModel = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "side-throttle-other", authorization: "Bearer same-key" },
            body: JSON.stringify({ model: "model-b", max_tokens: 1024, stream: true, messages: [{ role: "user", content: "answer?" }] }),
        });
        assert.equal(otherModel.status, 200, "the side retry must not widen its model-local hold to the shared credential");
        await otherModel.text();
        assert.equal(h.hits(), 3, "model B reaches the upstream instead of being locally blocked");
        assert.equal(activeThrottleHolds().length, 1);
        assert.equal(activeThrottleHolds()[0].model, "model-a", "model B success does not clear model A's hold");
    } finally {
        _resetUpstreamThrottleForTest();
        await h.close();
        for (const [key, value] of Object.entries(previousThrottle)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});

test("#4204 Google side-lane stream keeps its path model through continuation throttling", async () => {
    const previousThrottle = {
        BILI_THROTTLE_429: process.env.BILI_THROTTLE_429,
        BILI_THROTTLE_429_MAX_CONSECUTIVE: process.env.BILI_THROTTLE_429_MAX_CONSECUTIVE,
        BILI_THROTTLE_429_BASE_DELAY_MS: process.env.BILI_THROTTLE_429_BASE_DELAY_MS,
        BILI_THROTTLE_429_MAX_DELAY_MS: process.env.BILI_THROTTLE_429_MAX_DELAY_MS,
    };
    process.env.BILI_THROTTLE_429 = "1";
    process.env.BILI_THROTTLE_429_MAX_CONSECUTIVE = "5";
    process.env.BILI_THROTTLE_429_BASE_DELAY_MS = "1000";
    process.env.BILI_THROTTLE_429_MAX_DELAY_MS = "8000";
    _resetUpstreamThrottleForTest();
    const modelError = JSON.stringify({
        error: { code: "keyring_model_temporarily_unavailable", model: "path-side-a", message: "model unavailable" },
    });
    const googleTagOnlyTurn = [
        `data: ${JSON.stringify({
            modelVersion: "path-side-a",
            candidates: [{ index: 0, content: { role: "model", parts: [{ text: TAG("m00009") }] }, finishReason: "STOP" }],
        })}\n\n`,
    ];
    const googleHealthyTurn = [
        `data: ${JSON.stringify({
            modelVersion: "path-side-b",
            candidates: [{ index: 0, content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        })}\n\n`,
    ];
    const h = await startHarness(
        { injectTool: false, injectNudge: false },
        [googleTagOnlyTurn, [modelError], googleHealthyTurn],
        false,
        [200, 429, 200],
    );
    try {
        const first = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1beta/models/path-side-a:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "google-side-a", authorization: "Bearer google-side-key" },
            body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "title?" }] }], generationConfig: { maxOutputTokens: 64 } }),
        });
        assert.equal(first.status, 200);
        const firstText = await first.text();
        assert.equal(firstText.includes(OPEN_MARK), false, "path-streamed side response still takes the render-tag strip pipe");
        assert.equal(h.hits(), 2, "the tag-only side stream issues one continuation refetch");
        assert.equal(activeThrottleHolds().length, 1);
        assert.equal(activeThrottleHolds()[0].model, "path-side-a", "the continuation 429 uses the Gemini URL model");

        const second = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1beta/models/path-side-b:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "google-side-b", authorization: "Bearer google-side-key" },
            body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "answer?" }] }], generationConfig: { maxOutputTokens: 64 } }),
        });
        assert.equal(second.status, 200, "the model-A continuation hold does not block another model on the same credential");
        await second.text();
        assert.equal(h.hits(), 3);
        assert.equal(activeThrottleHolds().length, 1);
        assert.equal(activeThrottleHolds()[0].model, "path-side-a");
    } finally {
        _resetUpstreamThrottleForTest();
        await h.close();
        for (const [key, value] of Object.entries(previousThrottle)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});
