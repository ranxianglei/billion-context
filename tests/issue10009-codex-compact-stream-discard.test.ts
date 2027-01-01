// #10009 EOF discard reachability.
//
// A REAL streaming request (chunked HTTP /v1/responses, egress ON) whose history
// carries a rendered <bili-anchor> on a server-reply element and whose tail is a
// codex compaction entry (trigger or prompt) must still be served normally.
//
// The streaming discard controller slides the prefix once the anchored
// server-reply element closes. At EOF the probe declines the codex entry shape
// (so the client entry sees the real input); the streaming arm then falls to the
// legacy full parse. When the prefix was discarded, materialize() throws
// DiscardedBodyError -> 400. The fix keeps codex responses bodies fully resident
// (still streamed off-heap) while every other request keeps #8991 sliding.

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { acpTag, defaultConfig, indexToRef } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { egressPlaneGateOn } from "../src/knobs.ts";
import { streamReadBody, scanStreamed, probeStreamedBody } from "../src/server/body-stream.ts";
import { DiscardedBodyError, type IncrGate } from "../src/server/egress-incremental.ts";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import { CODEX_COMPACT_PROMPT_ANCHOR } from "../src/codex-compact.ts";

const CODEX_UA = "codex_cli_rs/0.1.0 (linux x86_64)";
const resContent = (rid: number, text: string): string =>
    acpTag(indexToRef(rid), 1, "assistant", undefined, "res") + "\n" + text + renderAnchorTag(rid);

const PAD = "x".repeat(1048576);

const responsesBody = (tail: unknown[]): string => JSON.stringify({
    model: "gpt-resp",
    stream: true,
    session_id: "[REDACTED]",
    instructions: "You are the test coding agent.",
    input: [
        { type: "message", role: "user", content: PAD },
        { type: "message", role: "assistant", content: resContent(2, "world") },
        ...tail,
    ],
});

const baseGate = (): IncrGate => ({ protocol: "responses", pfOwned: false, responsesCompact: false });

type Harness = {
    port: number;
    upstreamPort: number;
    bodies: string[];
};

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
    const bodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            bodies.push(Buffer.concat(chunks).toString("utf8"));
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.end("event: response.completed\ndata: {\"response\":{\"id\":\"resp_done\",\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":10,\"output_tokens\":1,\"total_tokens\":11}}}\n\n");
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const prevMode = process.env.BILI_CODEX_COMPACT;
    process.env.BILI_CODEX_COMPACT = "pass";
    const storeDir = mkdtempSync(path.join(tmpdir(), "issue10009-stream-"));
    _setStoreForTest(new SessionStore({ enabled: true, dir: storeDir }));
    _resetSessionsForTest();
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: `http://127.0.0.1:${upstreamPort}`,
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-resp": { context: 15_000 } } } },
        modelContextLimit: 15_000,
        kernelConfig: defaultConfig(15_000),
        compress: { injectTool: true, injectNudge: true },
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
    await once(proxy, "listening");
    const port = (proxy.address() as { port: number }).port;
    try {
        await fn({ port, upstreamPort, bodies });
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
        if (prevMode === undefined) delete process.env.BILI_CODEX_COMPACT;
        else process.env.BILI_CODEX_COMPACT = prevMode;
        rmSync(storeDir, { recursive: true, force: true });
    }
}

// Send the body as CHUNKED HTTP in small delayed writes so the server's
// streaming read sees many chunks (a single chunk would retain the whole body
// and never discard).
function postChunked(h: Harness, body: string, userAgent = CODEX_UA): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: "127.0.0.1",
            port: h.port,
            method: "POST",
            path: "/v1/responses",
            headers: {
                "content-type": "application/json",
                "transfer-encoding": "chunked",
                "user-agent": userAgent,
            },
        }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        const buf = Buffer.from(body, "utf8");
        (async () => {
            for (let i = 0; i < buf.length; i += 32768) {
                const chunk = buf.subarray(i, Math.min(i + 32768, buf.length));
                if (!req.write(chunk)) await once(req, "drain");
                await new Promise((r) => setTimeout(r, 2));
            }
            req.end();
        })().catch(reject);
    });
}

const chunkedReq = (body: string, headers: Record<string, string>): any => {
    const buf = Buffer.from(body, "utf8");
    const chunks: Buffer[] = [];
    for (let i = 0; i < buf.length; i += 32768) chunks.push(buf.subarray(i, Math.min(i + 32768, buf.length)));
    const req = Readable.from(chunks) as any;
    req.headers = headers;
    req.method = "POST";
    req.url = "/v1/responses";
    return req;
};

test("entry #10009 stream: compaction_trigger tail with anchored history is served (no DiscardedBodyError 400)", async () => {
    assert.ok(egressPlaneGateOn(), "test requires the egress plane ON");
    await withHarness(async (h) => {
        const rawBody = responsesBody([
            { type: "message", role: "user", content: "compact now" },
            { type: "compaction_trigger" },
        ]);
        const r = await postChunked(h, rawBody);
        assert.equal(r.status, 200, r.body);
        assert.equal(h.bodies.length, 1, "compact request forwarded to upstream once");
        assert.equal(h.bodies[0], rawBody, "upstream receives the EXACT trigger body (no synth drop, no rebuild)");
    });
});

test("entry #10009 stream: compact prompt tail with anchored history is served (no DiscardedBodyError 400)", async () => {
    assert.ok(egressPlaneGateOn(), "test requires the egress plane ON");
    await withHarness(async (h) => {
        const rawBody = responsesBody([
            { type: "message", role: "user", content: CODEX_COMPACT_PROMPT_ANCHOR + "\n\nsummarize" },
        ]);
        const r = await postChunked(h, rawBody);
        assert.equal(r.status, 200, r.body);
        assert.equal(h.bodies.length, 1, "prompt-form compact turn served");
        const sent = JSON.parse(h.bodies[0]!) as { input: Array<{ role?: string; content?: unknown }> };
        const last = sent.input[sent.input.length - 1];
        assert.equal(last?.role, "user", "prompt tail preserved as the last input item");
        assert.ok(JSON.stringify(last?.content).includes(CODEX_COMPACT_PROMPT_ANCHOR), "compact prompt text reaches upstream");
    });
});

test("entry #10009 stream: ordinary codex anchored responses tail is served (incremental arm, no 400)", async () => {
    assert.ok(egressPlaneGateOn(), "test requires the egress plane ON");
    await withHarness(async (h) => {
        const rawBody = responsesBody([
            { type: "message", role: "user", content: "third" },
        ]);
        const r = await postChunked(h, rawBody);
        assert.equal(r.status, 200, r.body);
        assert.equal(h.bodies.length, 1, "ordinary turn served");
    });
});

test("discard control: a non-codex responses body still discards (sliding not disabled for responses)", async () => {
    const bodyStr = responsesBody([
        { type: "message", role: "user", content: "third" },
    ]);
    const ac = new AbortController();
    const streamed = await streamReadBody("responses", chunkedReq(bodyStr, { "x-acp-session": "plain-responses-client" }), {
        decodingSignal: ac.signal,
        admission: { observe: () => { /* noop */ } },
    });
    assert.equal(streamed.body.discardedBody, true, "default responses streaming still discards the anchored prefix");
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2,
        "resident " + streamed.residentBytes + " < half of " + streamed.decompressedBytes);
    const scan = scanStreamed(streamed);
    const hit = probeStreamedBody(scan, streamed, "responses", baseGate());
    assert.ok(hit !== null, "non-entry responses tail still arms the incremental probe");
    streamed.dispose();
});

test("discard control: discard:false keeps the body fully retained and materializable (streaming still engaged)", async () => {
    const bodyStr = responsesBody([
        { type: "message", role: "user", content: "compact now" },
        { type: "compaction_trigger" },
    ]);
    const ac = new AbortController();
    const streamed = await streamReadBody("responses", chunkedReq(bodyStr, { "user-agent": CODEX_UA }), {
        decodingSignal: ac.signal,
        admission: { observe: () => { /* noop */ } },
        discard: false,
    });
    assert.equal(streamed.decompressedBytes, Buffer.byteLength(bodyStr), "streaming scan still ran");
    assert.equal(streamed.body.discardedBody, undefined, "no prefix discarded");
    assert.equal(streamed.residentBytes, streamed.decompressedBytes, "full retention");
    const scan = scanStreamed(streamed);
    assert.equal(probeStreamedBody(scan, streamed, "responses", baseGate()), null,
        "codex entry tail declines the probe so the legacy full parse reaches the client entry");
    const materialized = await streamed.body.materialize();
    assert.equal(materialized.toString("utf8"), bodyStr, "materialize returns the full body bytes");
    // With discard enabled the same body would have failed closed on materialize.
    await assert.rejects(
        (async () => {
            const ac2 = new AbortController();
            const d = await streamReadBody("responses", chunkedReq(bodyStr, { "user-agent": CODEX_UA }), {
                decodingSignal: ac2.signal,
                admission: { observe: () => { /* noop */ } },
            });
            try { await d.body.materialize(); } finally { d.dispose(); }
        })(),
        DiscardedBodyError,
        "sanity: the same codex entry body with discard enabled fails closed (the 400 this fix prevents)",
    );
    streamed.dispose();
});
