import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { defaultConfig } from "acp-kernel";
import { startServer, _resetChainWarningsForTest } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

// #8523 (review M3): the anthropic lane now renders with the
// text-plus-tool-result strategy (prepare-anthropic.ts), so a PLAIN-TEXT
// tool result carries an <acp> ref on the wire. The counterpart guarantee —
// the one the responses lane pins at responses-tool-images.test.ts:345 — is
// that a STRUCTURED (image / non-text) tool result reaches the upstream
// BYTE-IDENTICAL: kernel/src/wire/anthropic.ts parses it into a
// rawAnthropicBlock sidecar (#366) and coreToAnthropic re-emits that block
// verbatim (:672-674), never the tagged text. This test pins both halves so
// the strategy cannot silently start tagging structured results, nor silently
// stop tagging plain ones.

const OK_RESPONSE = JSON.stringify({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-test",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
});

type Captured = { url: string; body: string };

function makeUpstream(captured: Captured[]): http.Server {
    return http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            captured.push({ url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(OK_RESPONSE);
        });
    });
}

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

function close(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function makeOpts(upstream: string): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream,
        routes: {},
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
    };
}

async function post(port: number, targetPath: string, bodyStr: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
    return await new Promise((resolve, reject) => {
        const req = http.request(
            {
                host: "127.0.0.1",
                port,
                method: "POST",
                path: targetPath,
                headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(bodyStr)), ...headers },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
            },
        );
        req.on("error", reject);
        req.write(bodyStr);
        req.end();
    });
}

async function withProxy(upstream: http.Server, opts: ProxyOptions, fn: (proxyPort: number, upstreamPort: number) => Promise<void>): Promise<void> {
    const proxy = await startServer(opts);
    await listen(proxy);
    try {
        await fn((proxy.address() as { port: number }).port, (upstream.address() as { port: number }).port);
    } finally {
        proxy.closeAllConnections?.();
        await close(proxy);
    }
}

function freshState(): void {
    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetSessionsForTest();
    _resetChainWarningsForTest();
    setRegistryForTest({});
}

// 1x1 transparent PNG — the smallest valid base64 image source.
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+A8AAQUBAScY42UAAAAASUVORK5CYII=";

function conversationWith(toolResultContent: unknown): string {
    return JSON.stringify({
        model: "claude-test",
        max_tokens: 1024,
        messages: [
            { role: "user", content: [{ type: "text", text: "Capture the screen and report." }] },
            { role: "assistant", content: [{ type: "tool_use", id: "toolu_shot1", name: "screenshot", input: {} }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_shot1", content: toolResultContent }] },
        ],
    });
}

function lastToolResult(body: string): Record<string, unknown> {
    const sent = JSON.parse(body) as { messages: Array<{ content?: unknown }> };
    for (const m of [...sent.messages].reverse()) {
        if (!Array.isArray(m.content)) continue;
        const tr = (m.content as Array<Record<string, unknown>>).find((b) => b.type === "tool_result");
        if (tr) return tr;
    }
    throw new Error("no tool_result in forwarded body");
}

test("#8523 anthropic structured (image+text) tool_result forwards byte-identical, untagged", async () => {
    freshState();
    const captured: Captured[] = [];
    const upstream = makeUpstream(captured);
    upstream.listen(0, "127.0.0.1");
    await listen(upstream);
    try {
        await withProxy(upstream, makeOpts(`http://127.0.0.1:${(upstream.address() as { port: number }).port}`), async (pport, uport) => {
            const sid = randomUUID();
            const structured = [
                { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } },
                { type: "text", text: "Here is the screenshot." },
            ];
            const out = await post(pport, `/bili/http://127.0.0.1:${uport}/v1/messages`, conversationWith(structured), { "x-acp-session": sid });
            assert.equal(out.status, 200, `structured forward must succeed; got ${out.status}: ${out.body.slice(0, 200)}`);
            assert.equal(captured.length, 1);
            const tr = lastToolResult(captured[0]!.body);
            assert.deepEqual(
                tr.content,
                structured,
                "structured image+text tool_result must reach the upstream byte-identical (rawAnthropicBlock sidecar), never the tagged text",
            );
            assert.ok(!JSON.stringify(tr.content).includes("<acp"), "no acp tag may leak into a structured tool result");
        });
    } finally {
        upstream.closeAllConnections?.();
        await close(upstream);
    }
});

test("#8523 anthropic plain-text tool_result IS tagged (strategy active on this lane)", async () => {
    freshState();
    const captured: Captured[] = [];
    const upstream = makeUpstream(captured);
    upstream.listen(0, "127.0.0.1");
    await listen(upstream);
    try {
        await withProxy(upstream, makeOpts(`http://127.0.0.1:${(upstream.address() as { port: number }).port}`), async (pport, uport) => {
            const sid = randomUUID();
            const out = await post(pport, `/bili/http://127.0.0.1:${uport}/v1/messages`, conversationWith("probe M512 OK"), { "x-acp-session": sid });
            assert.equal(out.status, 200, `plain forward must succeed; got ${out.status}: ${out.body.slice(0, 200)}`);
            assert.equal(captured.length, 1);
            const tr = lastToolResult(captured[0]!.body);
            assert.equal(typeof tr.content, "string", "plain-text tool result stays a string on the wire");
            const content = tr.content as string;
            assert.ok(content.startsWith("<acp"), `plain-text tool result must carry the ref tag (text-plus-tool-result), got: ${content.slice(0, 80)}`);
            assert.ok(content.includes(">m000") && content.endsWith("probe M512 OK"), "tag carries the ref and keeps the original content after it");
        });
    } finally {
        upstream.closeAllConnections?.();
        await close(upstream);
    }
});