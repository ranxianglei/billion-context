// #8146 — [OpenCode host] repeated external-summary cancellations and tool
// timeouts leave outgoing requests above the advertised budget.
//
// Synthetic, small-budget reproduction of the reported shape:
//   - a same-session history that crosses a small advertised window;
//   - a DELAYED local summary provider (it never answers);
//   - a compress tool call the caller gives up on (the host-tool-timeout
//     analogue), followed by a same-session continuation.
//
// Nothing here touches a real provider, a real session or a production port.

import { strict as assert } from "node:assert";
import test, { afterEach, beforeEach } from "node:test";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

import { startServer, type ProxyOptions } from "../src/server.ts";
import { defaultConfig } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

/** Main upstream: records request bodies, answers SSE ok. */
function startMainUpstream(): Promise<{ server: http.Server; url: string; bodies: unknown[] }> {
    return new Promise((resolve) => {
        const bodies: unknown[] = [];
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                try { bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* ignore */ }
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":1000}}}\n\n`);
                res.write(`event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n`);
                res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
                res.end();
            });
        });
        server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies }));
    });
}

/** The DELAYED local summary provider: it accepts the call and never
 * answers — the controlled stand-in for a summary service that is too slow
 * for the host's own tool budget. `closed` counts the calls the proxy gave
 * up on (the request was torn down instead of hanging forever). */
function startHangingSummaryUpstream(): Promise<{ server: http.Server; url: string; calls: () => number; closed: () => number; open: () => number }> {
    return new Promise((resolve) => {
        let calls = 0;
        let closed = 0;
        const open = new Set<http.ServerResponse>();
        const server = http.createServer((req, res) => {
            calls++;
            req.on("data", () => { /* drain */ });
            req.on("end", () => {
                open.add(res);
                res.on("close", () => {
                    open.delete(res);
                    closed++;
                });
                // never answer
            });
        });
        server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls: () => calls, closed: () => closed, open: () => open.size }));
    });
}

function conversation(pairs = 14): unknown[] {
    const filler = "0123456789abcdef".repeat(280);
    const messages: unknown[] = [];
    for (let i = 0; i < pairs; i++) {
        messages.push({ role: "user", content: [{ type: "text", text: `chunk ${i}: ${filler}` }] });
        messages.push({ role: "assistant", content: [{ type: "text", text: `ack ${i}` }] });
    }
    messages.push({ role: "user", content: [{ type: "text", text: "final question" }] });
    return messages;
}

async function postTurn(port: number, upstreamUrl: string, session: string, pairs = 14): Promise<number> {
    const res = await fetch(`http://127.0.0.1:${port}/bili/${upstreamUrl}/v1/messages`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-api-key": "k",
            "anthropic-version": "2023-06-01",
            "x-acp-session": session,
        },
        body: JSON.stringify({ model: "test-model", max_tokens: 1024, stream: true, messages: conversation(pairs) }),
    });
    await res.text();
    return res.status;
}

/** A compress tool call the caller gives up on (the host-tool-timeout
 * analogue): the request is aborted while the external summary is still in
 * flight, so the caller never sees a receipt. */
async function compressCallAndGiveUp(port: number, conversationId: string, afterMs: number): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), afterMs);
    try {
        await fetch(`http://127.0.0.1:${port}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({
                conversationId,
                tool: "compress",
                args: { content: [{ startId: "m00001", endId: "m00010", topic: "synthetic-head", summary: "synthetic hint for the first ten messages of the synthetic history" }] },
            }),
        });
    } catch {
        // the caller gave up — expected
    } finally {
        clearTimeout(timer);
    }
}

async function compressCall(port: number, conversationId: string): Promise<{ status: number; text: string }> {
    const res = await fetch(`http://127.0.0.1:${port}/__bili/plugin/tool`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            conversationId,
            tool: "compress",
            args: { content: [{ startId: "m00001", endId: "m00010", topic: "synthetic-head", summary: "synthetic hint for the first ten messages of the synthetic history" }] },
        }),
    });
    const text = await res.text();
    return { status: res.status, text };
}

const servers: { close: () => Promise<void> }[] = [];
function trackClose(server: http.Server): void {
    servers.push({ close: () => new Promise<void>((resolve) => server.close(() => resolve(undefined))) });
}

beforeEach(() => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
});
afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
});

test("#8146: a caller that gives up stops the summary work and counts as a compress failure", async () => {
    const main = await startMainUpstream(); trackClose(main.server);
    const sum = await startHangingSummaryUpstream(); trackClose(sum.server);
    const server = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: main.url,
        routes: { [main.url]: { models: { "test-model": { context: 50_000 } } } },
        modelContextLimit: 50_000,
        kernelConfig: defaultConfig(50_000, { preserveRecentMessages: 0, preserveRecentTokens: 0, compress: { minCompressRange: 100, maxSummaryLength: 20000, minSummaryLength: 50 } }),
        compress: {
            injectTool: true,
            injectNudge: true,
            externalSummary: { enabled: true, targets: ["sum/sm"] },
        },
        namedProviders: { sum: { baseUrl: sum.url, api: "openai", apiKeyEnv: "E2E_SUM_KEY", models: { sm: {} } } },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    trackClose(server);
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    process.env.E2E_SUM_KEY = "k";

    const session = "issue8146-1";
    assert.equal(await postTurn(port, main.url, session), 200, "the first turn lands");

    // The caller gives up on three compress calls while the delayed summary
    // provider is still working (the host-tool-timeout shape). Each give-up
    // must TEAR DOWN the summary request it left in flight — the caller is
    // gone, so the proxy must not keep summarizing for it.
    for (let i = 0; i < 3; i++) await compressCallAndGiveUp(port, session, 200);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(sum.calls(), 3, "each give-up dispatched exactly one summary request");
    assert.equal(sum.closed(), 3, "the proxy tore down every summary request the caller abandoned");
    assert.equal(sum.open(), 0, "no summary request is left running after the callers gave up");

    // The next same-session compress call: it must stop with a bounded,
    // actionable refusal instead of dispatching a FOURTH summary request.
    const after = await compressCall(port, session);
    assert.equal(after.status, 200, "the refused compress call still answers the caller");
    assert.match(after.text, /COMPRESS CIRCUIT BREAKER/i, `expected the bounded stop, got:\n${after.text}`);
    assert.match(after.text, /Nothing compressed/i, "the refusal says nothing was compressed");
    assert.equal(sum.calls(), 3, "the bounded stop refuses BEFORE another dispatch");

    // Nothing was folded: the raw history is retained and the session is
    // unchanged (a cancelled summary is never applied).
    const status = await fetch(`http://127.0.0.1:${port}/__bili/plugin/status?conversationId=${session}`);
    const payload = (await status.json()) as { blocks?: unknown[]; contextTokens?: number | null; contextLimit?: number | null };
    assert.deepEqual(payload.blocks, [], "no fold landed — the cancelled summary was not applied");
    const forwarded = main.bodies.at(-1) as { messages?: unknown[] } | undefined;
    assert.equal(forwarded?.messages?.length, 29, "the raw history is retained end to end");
});

