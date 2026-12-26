import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import test, { after } from "node:test";

process.env.NODE_ENV = "test";

// Owner ruling 2026-12-14 (gate-local lane B fork-bug evidence): with the
// egress plane ON, a request that carries NO client-provided conversation
// identity is REFUSED (400) instead of being served on the anonymous #309
// prefix-affinity lane. A content-derived pfa-* id records no lineage and
// cannot survive a proxy restart — every restart silently re-registers the
// conversation as a NEW anonymous session. The refusals must be loud and
// must happen BEFORE any affinity work, so refused traffic never touches the
// affinity index and never reaches upstream.
//
// Pinned here:
//  1. eg ON + anonymous responses request with history → 400, message names
//     the egress plane + the identity requirement; upstream NEVER hit; no
//     session (pfa-*) registered;
//  2. eg ON + anonymous anthropic request → same refusal in the anthropic
//     error shape;
//  3. eg ON + prompt_cache_key (client-provided identity) → served 200 and
//     the session registers under the pck value VERBATIM — the gate does not
//     over-fire on requests that DO carry an identity;
//  4. eg OFF + anonymous request → the legacy #309 prefix-affinity lane is
//     untouched (pfa-* session, continuation sticks) — the refusal is an
//     egress-plane ruling, not a removal of the anonymous lane;
//  5. eg ON + count_tokens (zero-conversation-state utility, exempt like the
//     egress seam itself) → NOT refused by the identity gate;
//  6. eg ON + #6548 single-shot server-tool-only request (cannot carry an
//     identity at all) → forwarded verbatim, no session.

// Hermetic state dir per repo convention (91 sibling suites): without it this
// suite's writes land in the machine-global state tree and cross-contaminate
// other suites running in parallel.
const xdgRoot = mkdtempSync(path.join(tmpdir(), "bc-egress-identity-required-"));
process.env.XDG_STATE_HOME = path.join(xdgRoot, "state");
process.env.XDG_CACHE_HOME = path.join(xdgRoot, "cache");
process.env.XDG_DATA_HOME = path.join(xdgRoot, "data");
process.env.XDG_CONFIG_HOME = path.join(xdgRoot, "config");

const { defaultConfig } = await import("acp-kernel");
const { startServer } = await import("../src/server.ts");
type ProxyOptions = import("../src/config.ts").ProxyOptions;
const { SessionStore, _setStoreForTest } = await import("../src/persist.ts");
const { _setForTest: setRegistryForTest } = await import("../src/registry.ts");
const { _resetSessionsForTest } = await import("../src/session.ts");

after(() => {
    delete process.env.XDG_STATE_HOME;
    delete process.env.XDG_CACHE_HOME;
    delete process.env.XDG_DATA_HOME;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
});

function responsesSse(): string {
    const block = (type: string, data: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] };
    return (
        block("response.created", { response: { id: "resp_1", status: "in_progress" } }) +
        block("response.in_progress", { response: { id: "resp_1", status: "in_progress" } }) +
        block("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } }) +
        block("response.content_part.added", { item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }) +
        block("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" }) +
        block("response.output_text.done", { item_id: "msg_1", output_index: 0, text: "ok" }) +
        block("response.content_part.done", { item_id: "msg_1", output_index: 0, content_index: 0 }) +
        block("response.output_item.done", { output_index: 0, item }) +
        block("response.completed", { response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 3 } } })
    );
}

function anthropicSse(): string {
    const block = (event: string, data: Record<string, unknown>): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    return (
        block("message_start", { type: "message_start", message: { id: "msg_1", role: "assistant", usage: { input_tokens: 10 } } }) +
        block("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
        block("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }) +
        block("content_block_stop", { type: "content_block_stop", index: 0 }) +
        block("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } }) +
        block("message_stop", { type: "message_stop" })
    );
}

interface MockUpstream {
    server: http.Server;
    port: number;
    /** POST count — the refusal must happen BEFORE upstream, so it stays 0. */
    postCount: number;
    close(): Promise<void>;
}

async function startMockUpstream(): Promise<MockUpstream> {
    let postCount = 0;
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const url = req.url ?? "";
            if (req.method !== "POST") {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { message: "mock upstream: unsupported" } }));
                return;
            }
            postCount += 1;
            if (url.endsWith("/v1/messages/count_tokens")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ input_tokens: 42 }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (url.endsWith("/v1/messages")) res.end(anthropicSse());
            else res.end(responsesSse());
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    return {
        server,
        port,
        get postCount() { return postCount; },
        close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
    };
}

interface Harness {
    proxyPort: number;
    upstreams: MockUpstream[];
    close(): Promise<void>;
}

async function startHarness(): Promise<Harness> {
    const upstreams: MockUpstream[] = [await startMockUpstream()];
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const routes: ProxyOptions["routes"] = {};
    for (const u of upstreams) {
        routes[`http://127.0.0.1:${u.port}`] = { models: { "gpt-test": { context: 100_000 }, "claude-test": { context: 100_000 } } };
    }
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes,
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        log: false,
        sessionHeader: "x-acp-session",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null, autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
    });
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    return {
        proxyPort,
        upstreams,
        close: async () => {
            proxy.close();
            proxy.closeIdleConnections?.();
            await once(proxy, "close");
            await Promise.all(upstreams.map((u) => u.close()));
        },
    };
}

interface StatsSession {
    id: string;
    protocol: string;
    upstream: string;
    requests: number;
}

async function getSessions(h: Harness): Promise<StatsSession[]> {
    const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/stats`);
    assert.equal(resp.status, 200);
    const json = (await resp.json()) as { sessions: StatsSession[] };
    return json.sessions;
}

function postRaw(h: Harness, path: string, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> {
    const up = h.upstreams[0]!;
    return fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${up.port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
    });
}

function responsesBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        model: "gpt-test",
        stream: true,
        instructions: "You are a test assistant.",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
        ...extra,
    };
}

function anthropicBody(): Record<string, unknown> {
    return { model: "claude-test", max_tokens: 1024, stream: true, system: "You are a test assistant.", messages: [{ role: "user", content: "hello" }] };
}

function withEgressPlane(on: boolean): void {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = on ? "1" : "0";
}

test("egress identity gate: eg ON + anonymous responses request with history → 400 refusal, upstream never hit, no pfa session", async () => {
    withEgressPlane(true);
    const h = await startHarness();
    try {
        const body = responsesBody();
        // A real conversation with history signal — exactly the shape the
        // #309 anonymous lane used to serve under a content-derived pfa-*.
        (body.input as unknown[]).push({ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] });
        (body.input as unknown[]).push({ type: "message", role: "user", content: [{ type: "input_text", text: "next turn" }] });
        const resp = await postRaw(h, "/v1/responses", body, { authorization: "Bearer anon-key" });
        const text = await resp.text();
        assert.equal(resp.status, 400, `expected refusal, got ${resp.status}: ${text}`);
        const json = JSON.parse(text) as { error?: { message?: string } };
        const message = json.error?.message ?? "";
        assert.match(message, /Missing stable conversation identity/);
        assert.match(message, /egress plane/i, "refusal must name the egress-plane ruling");
        assert.equal(h.upstreams[0]!.postCount, 0, "refused traffic must never reach upstream");
        const sessions = await getSessions(h);
        assert.equal(sessions.length, 0, `refused traffic must not register any session, got ${JSON.stringify(sessions)}`);
    } finally {
        await h.close();
    }
});

test("egress identity gate: eg ON + anonymous anthropic request → same refusal in the anthropic error shape", async () => {
    withEgressPlane(true);
    const h = await startHarness();
    try {
        const resp = await postRaw(h, "/v1/messages", anthropicBody(), { "x-api-key": "sk-ant" });
        const text = await resp.text();
        assert.equal(resp.status, 400, `expected refusal, got ${resp.status}: ${text}`);
        const json = JSON.parse(text) as { type?: string; error?: { type?: string; message?: string } };
        assert.equal(json.type, "error");
        assert.equal(json.error?.type, "invalid_request_error");
        assert.match(json.error?.message ?? "", /Missing stable conversation identity/);
        assert.match(json.error?.message ?? "", /egress plane/i);
        assert.equal(h.upstreams[0]!.postCount, 0);
        assert.equal((await getSessions(h)).length, 0);
    } finally {
        await h.close();
    }
});

test("egress identity gate: eg ON + prompt_cache_key identity → served, session registers verbatim (no over-fire)", async () => {
    withEgressPlane(true);
    const h = await startHarness();
    try {
        const body = responsesBody({ prompt_cache_key: "pck-e2e-owner-1" });
        const resp = await postRaw(h, "/v1/responses", body, { authorization: "Bearer anon-key" });
        assert.equal(resp.status, 200, `proxy returned ${resp.status}: ${await resp.text()}`);
        assert.equal(h.upstreams[0]!.postCount, 1);
        const sessions = await getSessions(h);
        assert.equal(sessions.length, 1, `expected 1 session, got ${JSON.stringify(sessions)}`);
        assert.equal(sessions[0]!.id, "pck-e2e-owner-1", "client-provided identity must register VERBATIM");
        assert.equal(sessions[0]!.requests, 1);
    } finally {
        await h.close();
    }
});

test("egress identity gate: eg OFF + anonymous request → legacy #309 prefix-affinity lane untouched", async () => {
    withEgressPlane(false);
    const h = await startHarness();
    try {
        const resp = await postRaw(h, "/v1/responses", responsesBody(), { authorization: "Bearer anon-key" });
        assert.equal(resp.status, 200, `proxy returned ${resp.status}: ${await resp.text()}`);
        const sessions1 = await getSessions(h);
        assert.equal(sessions1.length, 1);
        assert.match(sessions1[0]!.id, /^pfa-[0-9a-f]{16}$/);
        // Continuation sticks: same history + one appended turn → same session.
        const extended = responsesBody();
        (extended.input as unknown[]).push({ type: "message", role: "user", content: [{ type: "input_text", text: "next turn" }] });
        const resp2 = await postRaw(h, "/v1/responses", extended, { authorization: "Bearer anon-key" });
        assert.equal(resp2.status, 200);
        const sessions2 = await getSessions(h);
        assert.equal(sessions2.length, 1, `expected 1 session, got ${JSON.stringify(sessions2)}`);
        assert.equal(sessions2[0]!.id, sessions1[0]!.id);
        assert.equal(sessions2[0]!.requests, 2);
    } finally {
        await h.close();
    }
});

test("egress identity gate: eg ON + count_tokens utility is exempt — not refused by the identity gate", async () => {
    withEgressPlane(true);
    const h = await startHarness();
    try {
        // Zero-conversation-state utility (the egress seam skips it too):
        // the identity gate must not fire, whatever the identity situation.
        const resp = await postRaw(h, "/v1/messages/count_tokens", anthropicBody(), { "x-api-key": "sk-ant" });
        const text = await resp.text();
        assert.notEqual(resp.status, 400, `count_tokens must not be refused by the identity gate, got ${resp.status}: ${text}`);
        assert.equal(resp.status, 200, `proxy returned ${resp.status}: ${text}`);
        const json = JSON.parse(text) as { input_tokens?: number };
        assert.equal(json.input_tokens, 42, "count_tokens must be relayed to upstream");
    } finally {
        await h.close();
    }
});

test("egress identity gate: eg ON + #6548 single-shot server-tool-only request forwards verbatim, no session", async () => {
    withEgressPlane(true);
    const h = await startHarness();
    try {
        // Same shape as the #6548 pin in e2e-session-identity: string input,
        // server tools only, no identity channel — cannot carry an identity
        // at all, so it rides the verbatim forward even with the plane ON.
        const body = { model: "gpt-test", stream: true, input: "latest news on context compression", tools: [{ type: "web_search" }, { type: "x_search" }] };
        const resp = await postRaw(h, "/v1/responses", body, { authorization: "Bearer <redacted>" });
        assert.equal(resp.status, 200, `proxy returned ${resp.status}: ${await resp.text()}`);
        assert.equal(h.upstreams[0]!.postCount, 1);
        assert.equal((await getSessions(h)).length, 0, "verbatim forward must not create a session");
    } finally {
        await h.close();
    }
});