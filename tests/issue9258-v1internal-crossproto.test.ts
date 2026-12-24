import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";
// Same lane pin as tests/issue3129-v1internal.test.ts: with the egress plane ON
// (the default) anonymous requests are refused, so this suite exercises the
// cross-protocol arm over the legacy lane.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { resolveV1EgressDialect } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { rewriteV1InternalPathToGoogle } from "../src/v1internal.ts";

const CONV_ID = "9a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const MODEL = "gemini-4-argon-high";

type Call = { path: string; raw: string };

function sse(data: unknown): string {
    return `data: ${JSON.stringify(data)}\n\n`;
}

function gcr(text: string): Record<string, unknown> {
    return {
        candidates: [{ index: 0, content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 },
    };
}

function longContents(): { role: string; parts: { text: string }[] }[] {
    const out: { role: string; parts: { text: string }[] }[] = [];
    for (let i = 0; i < 4; i++) {
        out.push({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `Turn ${i}: ` + "marker".repeat(20) }] });
    }
    return out;
}

function systemInstruction(convId: string): Record<string, unknown> {
    const head = "<user_information>\nCurrent Date: 2026-12-24\nOperating System: Windows 11\n";
    const tail = `\nConversation ID: ${convId}\n</user_information>`;
    return { parts: [{ text: head + tail }] };
}

function v1Request(opts: { convId: string; tools?: boolean; model?: string }): Record<string, unknown> {
    const inner: Record<string, unknown> = {
        contents: longContents(),
        systemInstruction: systemInstruction(opts.convId),
        generationConfig: { maxOutputTokens: 4096 },
        sessionId: -3750763034362895579,
    };
    if (opts.tools) inner.tools = [];
    return {
        project: "aicode-consumers",
        requestId: `agent/${opts.convId}`,
        model: opts.model ?? MODEL,
        userAgent: "antigravity",
        requestType: "agent",
        request: inner,
    };
}

// A standard Google Generative Language upstream: accepts a standard
// GenerateContentRequest and replies with an UNENVELOPED GenerateContentResponse
// — the shape api.modelgo.ai / generativelanguage.googleapis.com actually serve
// (contrast tests/issue3129's upstream, which speaks the CloudCode dialect).
function makeStandardUpstream(calls: Call[], replyText = "hello from standard google"): http.Server {
    return http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const path = req.url ?? "";
            calls.push({ path, raw });
            if (path.includes(":streamGenerateContent") || path.includes(":generateContent")) {
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                res.write(sse(gcr(replyText)));
                res.end();
            } else if (path.includes(":countTokens")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ totalTokens: 42 }));
            } else {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true }));
            }
        });
    });
}

function startProxyWith(upstreamPort: number, v1internalEgress?: "cloudcode" | "standard"): Promise<http.Server> {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const route: { models: Record<string, { context: number }>; v1internalEgress?: "cloudcode" | "standard" } = { models: { [MODEL]: { context: 10_000 } } };
    if (v1internalEgress !== undefined) route.v1internalEgress = v1internalEgress;
    return startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: route },
        modelContextLimit: 10_000,
        kernelConfig: defaultConfig(10_000),
        compress: { injectTool: true, injectNudge: true },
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
    } as unknown as ProxyOptions);
}

async function drive(proxyPort: number, upstreamPort: number, path: string, body: unknown): Promise<{ status: number; text: string }> {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
    return { status: resp.status, text: await resp.text() };
}

function ssePayloads(text: string): unknown[] {
    const out: unknown[] = [];
    for (const chunk of text.split("\n\n")) {
        const line = chunk.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        const payload = line.slice(5).trim();
        if (payload === "" || payload === "[DONE]") continue;
        try { out.push(JSON.parse(payload)); } catch { /* non-JSON keepalive */ }
    }
    return out;
}

type V1Part = { text?: string };
type V1Content = { parts?: V1Part[] };
type V1Candidate = { content?: V1Content };
type V1Response = { candidates?: V1Candidate[] };
type V1Frame = { response?: V1Response };

function envelopedFrameTexts(frames: unknown[]): string {
    return frames
        .flatMap((f) => (f as V1Frame).response?.candidates ?? [])
        .flatMap((c) => c.content?.parts ?? [])
        .map((p) => p.text ?? "")
        .join("");
}

// ---- unit: the path rewrite ----

test("#9258 unit: rewriteV1InternalPathToGoogle rewrites the method path and preserves the query", () => {
    assert.equal(
        rewriteV1InternalPathToGoogle("https://api.modelgo.ai/v1internal:generateContent", "gemini-3.5-flash-lite"),
        "https://api.modelgo.ai/v1beta/models/gemini-3.5-flash-lite:generateContent",
    );
    assert.equal(
        rewriteV1InternalPathToGoogle("https://x.test/v1internal:streamGenerateContent?alt=sse", "gemini-4-argon-high"),
        "https://x.test/v1beta/models/gemini-4-argon-high:streamGenerateContent?alt=sse",
        "the ?alt=sse query must survive the rewrite",
    );
    assert.equal(
        rewriteV1InternalPathToGoogle("https://x.test/v1internal:countTokens", "models/gemini-3.5-flash-lite"),
        "https://x.test/v1beta/models/gemini-3.5-flash-lite:countTokens",
        "a leading models/ prefix on the envelope model must not double up",
    );
});

test("#9258 unit: rewriteV1InternalPathToGoogle fails loud without a model or on a non-v1internal path", () => {
    assert.throws(() => rewriteV1InternalPathToGoogle("https://x.test/v1internal:generateContent", undefined), /requires the request envelope to carry a model/);
    assert.throws(() => rewriteV1InternalPathToGoogle("https://x.test/v1internal:generateContent", ""), /requires the request envelope to carry a model/);
    assert.throws(() => rewriteV1InternalPathToGoogle("https://x.test/v1beta/models/m:generateContent", "m"), /expected a \/v1internal:\{method\} path/);
    assert.throws(() => rewriteV1InternalPathToGoogle("not a url", "m"), /could not parse the upstream URL/);
});

// ---- unit: the dialect resolver ----

test("#9258 unit: resolveV1EgressDialect defaults to cloudcode and honours the deepest declared route", () => {
    assert.equal(resolveV1EgressDialect({}, "https://x.test/v1internal:generateContent"), "cloudcode", "no routes → cloudcode");
    assert.equal(resolveV1EgressDialect({ "https://x.test": { models: {} } }, "https://x.test/v1internal:generateContent"), "cloudcode", "undeclared route → cloudcode");
    assert.equal(resolveV1EgressDialect({ "https://x.test": { models: {}, v1internalEgress: "standard" } }, "https://x.test/v1internal:generateContent"), "standard");
    assert.equal(
        resolveV1EgressDialect(
            { "https://x.test": { models: {}, v1internalEgress: "standard" }, "https://x.test/sub": { models: {}, v1internalEgress: "cloudcode" } },
            "https://x.test/sub/v1internal:generateContent",
        ),
        "cloudcode",
        "deepest prefix wins",
    );
    assert.equal(resolveV1EgressDialect({ "https://x.test": { models: {}, v1internalEgress: "standard" } }, undefined), "cloudcode", "no url → cloudcode");
});

// ---- e2e: the cross-protocol arm through the real proxy ----

test("#9258 A: v1internal client + standard Google upstream egresses standard and re-envelopes the reply", async () => {
    const calls: Call[] = [];
    const upstream = makeStandardUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxyWith(upstreamPort, "standard");
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        const { status, text } = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request({ convId: CONV_ID, tools: true }));
        assert.equal(status, 200, `cross-protocol turn must succeed, got HTTP ${status}: ${text.slice(0, 300)}`);
        // 1. The upstream is addressed as a standard Google model endpoint, not /v1internal:.
        assert.match(calls[0].path, /\/v1beta\/models\/gemini-4-argon-high:streamGenerateContent/, `egress path must be the standard model endpoint, got ${calls[0].path}`);
        assert.doesNotMatch(calls[0].path, /\/v1internal:/, "egress path must not stay /v1internal:");
        // 2. The egress body is a standard GenerateContentRequest — no CloudCode envelope.
        const seen = JSON.parse(calls[0].raw) as Record<string, unknown>;
        assert.equal(seen.project, undefined, "egress body must not carry the CloudCode project envelope");
        assert.equal(seen.request, undefined, "egress body must not wrap the inner request");
        assert.ok(seen.contents !== undefined, "egress body must carry the standard contents field");
        // 3. agy still receives a CloudCode-enveloped reply.
        const frames = ssePayloads(text);
        assert.ok(frames.length >= 1, "client must receive an SSE reply");
        assert.equal(envelopedFrameTexts(frames), "hello from standard google", "the model text must reach agy through the re-enveloped frame");
    } finally {
        proxy.close();
        upstream.close();
    }
});

test("#9258 B: without the route opt-in the same turn still egresses as cloudcode (default unchanged)", async () => {
    const calls: Call[] = [];
    const upstream = makeStandardUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxyWith(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        const { status, text } = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request({ convId: CONV_ID, tools: true }));
        assert.equal(status, 200, `got HTTP ${status}: ${text.slice(0, 300)}`);
        // Default path: /v1internal: preserved, body re-wrapped into the envelope.
        assert.match(calls[0].path, /\/v1internal:streamGenerateContent/, `default egress must stay /v1internal:, got ${calls[0].path}`);
        const seen = JSON.parse(calls[0].raw) as Record<string, unknown>;
        assert.equal(seen.project, "aicode-consumers", "default egress must re-wrap into the CloudCode envelope");
        assert.ok((seen.request as Record<string, unknown>).contents !== undefined, "the inner request must live under .request");
        assert.equal(envelopedFrameTexts(ssePayloads(text)), "hello from standard google", "the reply is still enveloped for agy");
    } finally {
        proxy.close();
        upstream.close();
    }
});

test("#9258 C: non-streaming countTokens egresses standard and re-envelopes the JSON reply", async () => {
    const calls: Call[] = [];
    const upstream = makeStandardUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxyWith(upstreamPort, "standard");
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        const { status, text } = await drive(proxyPort, upstreamPort, "/v1internal:countTokens", v1Request({ convId: CONV_ID, tools: true }));
        assert.equal(status, 200, `got HTTP ${status}: ${text.slice(0, 300)}`);
        assert.match(calls[0].path, /\/v1beta\/models\/gemini-4-argon-high:countTokens/, `egress path must be the standard countTokens endpoint, got ${calls[0].path}`);
        const seen = JSON.parse(calls[0].raw) as Record<string, unknown>;
        assert.equal(seen.project, undefined, "egress body must not be enveloped");
        const parsed = JSON.parse(text) as Record<string, unknown>;
        assert.ok(parsed.response !== undefined, `client JSON must be enveloped, got: ${text.slice(0, 200)}`);
        assert.deepEqual((parsed.response as Record<string, unknown>).totalTokens, 42);
    } finally {
        proxy.close();
        upstream.close();
    }
});
