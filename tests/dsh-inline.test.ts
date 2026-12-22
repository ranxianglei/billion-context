// dsh inline lane (#3278 parity with pi) — the in-process arm, its browser-
// facing origin publication, the fail-closed admin relay, and the fetch-chain
// composition that routes model + management traffic into the in-process
// engine without a spawned proxy. The last test boots the REAL engine.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";

process.env.NODE_TEST_CONTEXT = process.env.NODE_TEST_CONTEXT ?? "1";

// Hermetic storage BEFORE anything store-touching loads: the real engine boot
// writes sessions/logs/config here. All three XDG homes.
const STATE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-inline-state-"));
const DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-inline-data-"));
const CONFIG_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-inline-config-"));
const PREV_STATE = process.env.XDG_STATE_HOME;
const PREV_DATA = process.env.XDG_DATA_HOME;
const PREV_CONFIG = process.env.XDG_CONFIG_HOME;
process.env.XDG_STATE_HOME = STATE_ROOT;
process.env.XDG_DATA_HOME = DATA_ROOT;
process.env.XDG_CONFIG_HOME = CONFIG_ROOT;

const upstreamHits: string[] = [];
const upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
        upstreamHits.push(`${req.method} ${req.url}`);
        if (req.url === "/v1/messages") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "msg_dsh_inline",
                type: "message",
                role: "assistant",
                model: "test-model",
                content: [{ type: "text", text: "hello-dsh-inline" }],
                stop_reason: "end_turn",
                stop_sequence: null,
                usage: { input_tokens: 10, output_tokens: 5 },
            }));
        } else {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "not found" }));
        }
    });
});
await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

after(async () => {
    try {
        const { flushConversations } = await import("../src/plugin.ts");
        const { flushAllSessions } = await import("../src/session.ts");
        flushConversations();
        await flushAllSessions();
    } catch { /* engine never booted in this run */ }
    upstream.closeAllConnections();
    upstream.close();
    if (PREV_STATE === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = PREV_STATE;
    if (PREV_DATA === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = PREV_DATA;
    if (PREV_CONFIG === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = PREV_CONFIG;
    fs.rmSync(STATE_ROOT, { recursive: true, force: true });
    fs.rmSync(DATA_ROOT, { recursive: true, force: true });
    fs.rmSync(CONFIG_ROOT, { recursive: true, force: true });
});

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
    const prev: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(env)) {
        prev[key] = process.env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        return await fn();
    } finally {
        for (const [key, value] of Object.entries(prev)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    return Promise.race([
        p,
        new Promise<never>((_, rej) => {
            const t = setTimeout(() => rej(new Error(`timeout: ${label}`)), ms);
            t.unref?.();
        }),
    ]);
}

type RouteRow = { kind: string; path: string; handler: (req: unknown, res: FakeRes) => void | Promise<void> };
type InjectRow = { kind: string; name?: string; value?: unknown };

class FakeRes {
    status?: number;
    headers?: Record<string, string>;
    chunks: string[] = [];
    writeHead(status: number, headers?: Record<string, string>): void {
        this.status = status;
        this.headers = headers;
    }
    write(chunk: string | Uint8Array): boolean {
        this.chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
    }
    end(body?: string | Uint8Array): void {
        if (body !== undefined) this.chunks.push(typeof body === "string" ? body : Buffer.from(body).toString("utf8"));
    }
    get body(): string {
        return this.chunks.join("");
    }
}

function fakeReq(method: string, url: string, headers: Record<string, string>, bodyChunks: string[] = []): unknown {
    return {
        method,
        url,
        headers,
        async *[Symbol.asyncIterator]() {
            for (const chunk of bodyChunks) yield chunk;
        },
    };
}

function mockCtx(routes: RouteRow[], listeners: Array<(table: InjectRow[]) => void>, tools: Array<{ name: string }>) {
    return {
        tools: { register: (t: { name: string }) => tools.push(t) },
        commands: { register: (_c: unknown) => {} },
        agents: { currentInitiator: () => ({ session: { id: "session-dsh-inline" } }) },
        inject: (_deps: readonly string[], cb: (sub: unknown) => void) => {
            cb({ webServer: { register: (r: RouteRow) => { routes.push(r); return () => {}; } } });
        },
        on: (event: string, listener: (table: InjectRow[]) => void) => {
            if (event === "webserver/index-inject") listeners.push(listener);
        },
    };
}

type FakeEngineCalls = { dispatch: string[] };

async function freshInlineWorld() {
    const ie = await import("../src/inline-engine.ts");
    const ni = await import("../src/agent/native-intercept.ts");
    const fc = await import("../src/agent/fetch-chain/index.ts");
    const piInline = await import("../src/agent/pi-inline.ts");
    const dsh = await import("../src/agent/dsh-native.ts");
    ni._resetForTest();
    fc.resetFetchChainForTest();
    piInline._resetInlineTransportForTest();
    ie._resetInlineEngineForTest();
    return { ie, ni, fc, piInline, dsh };
}

const INLINE_ENV = {
    BILI_DSH_INLINE: "1",
    BILLION_CONTEXT_PROXY: undefined,
    BILLION_CONTEXT_ATTACH: undefined,
    BILLION_CONTEXT_PLUGIN: undefined,
    BILI_NATIVE_DSH: undefined,
    BILI_PROVIDER_REWRITES: undefined,
} as const;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const FAKE_WEB_ORIGIN = "http://127.0.0.1:43210";

function installFakeEngine(ie: typeof import("../src/inline-engine.ts"), calls: FakeEngineCalls, options: { webOrigin?: string | undefined; manifest?: boolean } = {}) {
    ie._setEngineFactoryForTest(async () => ({
        origin: ie.INLINE_ORIGIN,
        dispatch: async (input: string | URL | Request): Promise<Response> => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            calls.dispatch.push(url);
            if (url.endsWith("/__bili/plugin/manifest") && options.manifest !== false) {
                return new Response(JSON.stringify({ version: "0.1.219", tools: { anthropic: [{ name: "compress", description: "compress", input_schema: { type: "object", properties: {} } }] } }), { status: 200, headers: { "content-type": "application/json" } });
            }
            if (url.endsWith("/__bili/config")) {
                return new Response(JSON.stringify({ ok: true, via: "inline-engine" }), { status: 200, headers: { "content-type": "application/json" } });
            }
            return new Response("inline-ok", { status: 200 });
        },
        dispatchHttp: async () => {},
        wsOrigin: Promise.resolve(undefined),
        webOrigin: Promise.resolve(options.webOrigin === undefined ? undefined : options.webOrigin),
    }));
}

test("inline arm: apply() freezes the pseudo-origin in-process, installs the transport, and never spawns a proxy", async () => {
    const world = await freshInlineWorld();
    const { ie, piInline, dsh } = world;
    const calls: FakeEngineCalls = { dispatch: [] };
    installFakeEngine(ie, calls, { webOrigin: FAKE_WEB_ORIGIN });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-inline-home-"));
    try {
        await withEnv({ ...INLINE_ENV, DSH_HOME: home, BILI_CONFIG_FILE: path.join(home, "cfg.json") }, async () => {
            fs.writeFileSync(path.join(home, "cfg.json"), "{}");
            dsh._resetRegisterForTest(undefined);
            let spawnCalls = 0;
            dsh._setSpawnForTest(async () => { spawnCalls += 1; return "http://127.0.0.1:1"; });
            const routes: RouteRow[] = [];
            const listeners: Array<(table: InjectRow[]) => void> = [];
            const tools: Array<{ name: string }> = [];
            dsh.apply(mockCtx(routes, listeners, tools) as Parameters<typeof dsh.apply>[0]);
            // Synchronous freeze: state.origin is the pseudo-origin immediately.
            assert.equal(dsh._nativeStateForTest().origin, ie.INLINE_ORIGIN);
            assert.equal(dsh._nativeStateForTest().attach, false);
            assert.equal(dsh._registerStateForTest().base, ie.INLINE_ORIGIN);
            // The manifest fetch goes through the in-process engine — tools land.
            await withTimeout(dsh._stateToolsReadyForTest() ?? Promise.resolve(), 5000, "tools ready");
            assert.equal(tools.length, 1);
            assert.equal(tools[0].name, "compress");
            assert.equal(spawnCalls, 0, "inline mode must never spawn a proxy");
            // The respawn seam is the engine pseudo-origin, not a proxy process.
            assert.equal(await dsh._stateRespawnForTest()!(), ie.INLINE_ORIGIN);
            assert.equal(spawnCalls, 0);
            // The engine dispatch saw the management manifest request on the pseudo-origin.
            assert.ok(calls.dispatch.includes(`${ie.INLINE_ORIGIN}/__bili/plugin/manifest`), `manifest dispatch missing: ${JSON.stringify(calls.dispatch)}`);
            // Web listener origin is published to the client once booted (poll briefly — promise settles async).
            const deadline = Date.now() + 5000;
            let published: { origin?: unknown; relay?: unknown } | undefined;
            while (Date.now() < deadline) {
                const table: InjectRow[] = [];
                listeners[0]?.(table);
                const row = table.find((r) => r.name === "__BILI__");
                published = row?.value as { origin?: unknown; relay?: unknown } | undefined;
                if (published?.origin === FAKE_WEB_ORIGIN) break;
                await sleep(10);
            }
            assert.equal(published?.origin, FAKE_WEB_ORIGIN, "snapshot publishes the loopback web listener, not the pseudo-origin");
            assert.equal(published?.relay, undefined, "relay stays opt-in (security.adminRelay off)");
            // The live route agrees with the snapshot (snapshot ≡ route).
            const originRoute = routes.find((r) => r.path === "/bili/origin")!;
            const res = new FakeRes();
            await originRoute.handler({}, res);
            assert.deepEqual(JSON.parse(res.body), { origin: FAKE_WEB_ORIGIN, contextTab: true });
            // Inline transport is installed and serves pseudo-origin traffic.
            assert.equal(typeof (piInline as unknown as Record<string, unknown>).serveInlineOrigin, "function");
        });
    } finally {
        dsh._resetRegisterForTest(undefined);
        dsh._setSpawnForTest(undefined);
        piInline._resetInlineTransportForTest();
        world.fc.resetFetchChainForTest();
        ie._setEngineFactoryForTest(undefined);
        ie._resetInlineEngineForTest();
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("inline arm keeps the admin relay fail-closed: security.adminRelay off ⇒ 404 even with a live engine", async () => {
    const world = await freshInlineWorld();
    const { ie, dsh, piInline } = world;
    const calls: FakeEngineCalls = { dispatch: [] };
    installFakeEngine(ie, calls, { webOrigin: FAKE_WEB_ORIGIN });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-inline-relay-"));
    try {
        const cfg = path.join(home, "cfg.json");
        fs.writeFileSync(cfg, "{}");
        await withEnv({ ...INLINE_ENV, DSH_HOME: home, BILI_CONFIG_FILE: cfg }, async () => {
            dsh._resetRegisterForTest(undefined);
            const routes: RouteRow[] = [];
            const listeners: Array<(table: InjectRow[]) => void> = [];
            dsh.apply(mockCtx(routes, listeners, []) as Parameters<typeof dsh.apply>[0]);
            await sleep(20);
            const relay = routes.find((r) => r.path === "/__bili")!;
            const res = new FakeRes();
            await relay.handler(fakeReq("GET", "/__bili/config", { host: "dsh.example", origin: "https://dsh.example" }), res);
            assert.equal(res.status, 404, "inline mode must not open the admin relay on its own");
            assert.deepEqual(JSON.parse(res.body), { error: "admin relay disabled" });
            assert.equal(calls.dispatch.filter((u) => u.includes("/__bili/config")).length, 0, "no admin call reached the engine");
        });
    } finally {
        dsh._resetRegisterForTest(undefined);
        piInline._resetInlineTransportForTest();
        world.fc.resetFetchChainForTest();
        ie._setEngineFactoryForTest(undefined);
        ie._resetInlineEngineForTest();
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("inline arm with security.adminRelay on: relay shape is published and admin calls ride the in-process engine", async () => {
    const world = await freshInlineWorld();
    const { ie, dsh, piInline } = world;
    const calls: FakeEngineCalls = { dispatch: [] };
    installFakeEngine(ie, calls, { webOrigin: FAKE_WEB_ORIGIN });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-inline-relay-on-"));
    try {
        const cfg = path.join(home, "cfg.json");
        fs.writeFileSync(cfg, JSON.stringify({ security: { adminRelay: true } }));
        await withEnv({ ...INLINE_ENV, DSH_HOME: home, BILI_CONFIG_FILE: cfg }, async () => {
            dsh._resetRegisterForTest(undefined);
            const routes: RouteRow[] = [];
            const listeners: Array<(table: InjectRow[]) => void> = [];
            dsh.apply(mockCtx(routes, listeners, []) as Parameters<typeof dsh.apply>[0]);
            await sleep(20);
            const table: InjectRow[] = [];
            listeners[0]?.(table);
            const row = table.find((r) => r.name === "__BILI__");
            assert.deepEqual((row?.value as Record<string, unknown>).relay, true, "operator-opted relay still published");
            assert.equal((row?.value as Record<string, unknown>).origin, null);
            const relay = routes.find((r) => r.path === "/__bili")!;
            const res = new FakeRes();
            await relay.handler(fakeReq("GET", "/__bili/config", { host: "dsh.example", origin: "https://dsh.example" }), res);
            assert.equal(res.status, 200);
            assert.equal(JSON.parse(res.body).via, "inline-engine");
            assert.ok(calls.dispatch.some((u) => u === `${ie.INLINE_ORIGIN}/__bili/config`), `relayed admin call should land on the in-process engine: ${JSON.stringify(calls.dispatch)}`);
        });
    } finally {
        dsh._resetRegisterForTest(undefined);
        piInline._resetInlineTransportForTest();
        world.fc.resetFetchChainForTest();
        ie._setEngineFactoryForTest(undefined);
        ie._resetInlineEngineForTest();
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("inline composition: dsh fetch intercept rewrites a raw model URL and the inline transport serves it in-process (never real DNS, never a socket)", async () => {
    const world = await freshInlineWorld();
    const { ie, dsh, piInline, fc, ni } = world;
    const calls: FakeEngineCalls = { dispatch: [] };
    installFakeEngine(ie, calls, { webOrigin: FAKE_WEB_ORIGIN });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-inline-chain-"));
    const g = globalThis as Record<PropertyKey, unknown>;
    const savedFetch = g.fetch;
    const savedWsDesc = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
    const FakeWs = class {};
    try {
        const cfg = path.join(home, "cfg.json");
        fs.writeFileSync(cfg, "{}");
        await withEnv({ ...INLINE_ENV, DSH_HOME: home, BILI_CONFIG_FILE: cfg }, async () => {
            ni._resetForTest();
            fc.resetFetchChainForTest();
            piInline._resetInlineTransportForTest();
            g.WebSocket = FakeWs;
            dsh._resetRegisterForTest(undefined);
            const routes: RouteRow[] = [];
            const listeners: Array<(table: InjectRow[]) => void> = [];
            const tools: Array<{ name: string }> = [];
            const ctx = mockCtx(routes, listeners, tools);
            dsh.apply(ctx as Parameters<typeof dsh.apply>[0]);
            // Mirror production: apply() installs the inline transport during its inline arm;
            // the intercept rides on top (skipped under NODE_TEST_CONTEXT inside apply).
            dsh.installDshIntercepts(dsh._nativeStateForTest());
            await withTimeout(dsh._stateToolsReadyForTest() ?? Promise.resolve(), 5000, "tools ready");
            const before = upstreamHits.length;
            // A PLAIN upstream model URL — what the host SDK calls. The intercept rewrites it
            // to the pseudo-origin and hands it down; the inline link must serve it in-process.
            const r = await withTimeout(fetch(`${upstreamOrigin}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "test-model", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }) }), 10_000, "model via inline chain");
            assert.equal(r.status, 200);
            assert.equal(await r.text(), "inline-ok");
            assert.ok(calls.dispatch.some((u) => u === `${ie.INLINE_ORIGIN}/bili/${upstreamOrigin}/v1/messages`), `model call must reach the in-process engine: ${JSON.stringify(calls.dispatch)}`);
            assert.equal(upstreamHits.length, before, "the real upstream must stay untouched — inline traffic is served by the engine");
            // Management URLs (the manifest fetch) also land on the in-process engine.
            assert.ok(calls.dispatch.includes(`${ie.INLINE_ORIGIN}/__bili/plugin/manifest`));
        });
    } finally {
        ni._resetForTest();
        world.fc.resetFetchChainForTest();
        piInline._resetInlineTransportForTest();
        dsh._resetRegisterForTest(undefined);
        ie._setEngineFactoryForTest(undefined);
        ie._resetInlineEngineForTest();
        if (savedWsDesc !== undefined) Object.defineProperty(globalThis, "WebSocket", savedWsDesc);
        else delete g.WebSocket;
        g.fetch = savedFetch;
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("inline engine (real boot): a dsh-lane model request rides the real in-process pipeline end-to-end", { timeout: 90_000 }, async () => {
    const world = await freshInlineWorld();
    const { ie, dsh, piInline, fc, ni } = world;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-inline-real-"));
    const { isLoopbackUpstreamUrl } = await import("../src/util.ts");
    const g = globalThis as Record<PropertyKey, unknown>;
    const savedFetch = g.fetch;
    const savedWsDesc = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
    const FakeWs = class {};
    try {
        const cfg = path.join(home, "cfg.json");
        fs.writeFileSync(cfg, JSON.stringify({}));
        await withEnv({ ...INLINE_ENV, DSH_HOME: home, BILI_CONFIG_FILE: cfg }, async () => {
            ie._setEngineFactoryForTest(undefined);
            ni._resetForTest();
            fc.resetFetchChainForTest();
            piInline._resetInlineTransportForTest();
            ie._resetInlineEngineForTest();
            g.WebSocket = FakeWs;
            dsh._resetRegisterForTest(undefined);
            const routes: RouteRow[] = [];
            const listeners: Array<(table: InjectRow[]) => void> = [];
            const tools: Array<{ name: string }> = [];
            const ctx = mockCtx(routes, listeners, tools);
            dsh.apply(ctx as Parameters<typeof dsh.apply>[0]);
            dsh.installDshIntercepts(dsh._nativeStateForTest());
            await withTimeout(dsh._stateToolsReadyForTest() ?? Promise.resolve(), 60_000, "real engine manifest/tools");
            assert.ok(tools.some((t) => t.name === "compress"), "the real engine manifest registered the ACP tools");
            const before = upstreamHits.length;
            const body = JSON.stringify({ model: "test-model", max_tokens: 1024, messages: [{ role: "user", content: "hi" }] });
            const r = await withTimeout(fetch(`${upstreamOrigin}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body }), 30_000, "real inline model round trip");
            assert.equal(r.status, 200);
            const j = (await r.json()) as { content: Array<{ text?: string }> };
            // The real pipeline tags the assistant text with its ACP ref marker.
            assert.ok((j.content[0]?.text ?? "").includes("hello-dsh-inline"), `unexpected reply text: ${JSON.stringify(j.content)}`);
            assert.deepEqual(upstreamHits.slice(before), ["POST /v1/messages"], "exactly ONE upstream round trip through the real engine (no loop)");
            // The browser-facing origin is the real loopback web listener, not the pseudo-origin.
            const deadline = Date.now() + 15_000;
            let published: { origin?: unknown } | undefined;
            while (Date.now() < deadline) {
                const table: InjectRow[] = [];
                listeners[0]?.(table);
                published = table.find((r) => r.name === "__BILI__")?.value as { origin?: unknown } | undefined;
                if (typeof published?.origin === "string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(published.origin)) break;
                await sleep(25);
            }
            assert.match(String(published?.origin), /^http:\/\/127\.0\.0\.1:\d+$/, "inline arm publishes the engine loopback web listener");
            assert.notEqual(published?.origin, ie.INLINE_ORIGIN, "never publish the non-dialable pseudo-origin to a browser");

            // Marvis 4100404 regression: run the SAME in-process pipeline, but
            // capture its final egress instead of contacting the real channel.
            let marvisEgress: Record<string, string> = {};
            const marvisRawFetch: typeof fetch = async (_input, init) => {
                marvisEgress = Object.fromEntries(new Headers(init?.headers).entries());
                return new Response(JSON.stringify({
                    id: "chatcmpl-marvis-inline",
                    object: "chat.completion",
                    created: 0,
                    model: "main-auto",
                    choices: [{ index: 0, message: { role: "assistant", content: "marvis-inline-ok" }, finish_reason: "stop" }],
                    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
                }), { status: 200, headers: { "content-type": "application/json" } });
            };
            const engine = await ie.getInlineEngine();
            const marvisResponse = await withEnv({ BILI_ROLLOUT_EGRESS_PLANE: "0" }, () => engine.dispatch(`${ie.INLINE_ORIGIN}/bili/https://yybadaccess.3g.qq.com/v1/chat/completions`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer marvis-credential",
                    "marvis-protocol-version": "1000",
                    "marvis-conversation-id": "conv_original",
                    "ual-access-access-token": "ual-token",
                    "ual-access-requestid": "resp_original",
                    "x-bili-plugin": "dsh",
                    "x-bili-plugin-conversation": "session-marvis-inline",
                    "x-bili-plugin-model": "main-auto",
                },
                body: JSON.stringify({ model: "main-auto", messages: [{ role: "user", content: "hi" }] }),
            }, marvisRawFetch));
            const marvisResponseBody = await marvisResponse.text();
            assert.equal(marvisResponse.status, 200, marvisResponseBody);
            assert.equal(marvisEgress.authorization, "Bearer marvis-credential");
            assert.equal(marvisEgress["marvis-protocol-version"], "1000");
            assert.equal(marvisEgress["ual-access-access-token"], "ual-token");
            for (const key of Object.keys(marvisEgress)) assert.equal(key.startsWith("x-bili-"), false, `${key} leaked through inline egress`);
            assert.equal(marvisEgress["x-session-id"], undefined);
            assert.equal(upstreamHits.length, before + 1, "the synthetic Marvis egress must not contact the local upstream");

            // The cleanup is the inline transport boundary, not a Marvis-only
            // rule. A host-owned x-session-id is original data and survives.
            let ordinaryEgress: Record<string, string> = {};
            const ordinaryResponse = await withEnv({ BILI_ROLLOUT_EGRESS_PLANE: "0" }, () => engine.dispatch(`${ie.INLINE_ORIGIN}/bili/https://xiaohuanxiong.com/api/web/llm/v2/chat/completions`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer ordinary-credential",
                    "x-session-id": "host-owned-session",
                    "x-bili-plugin": "dsh",
                    "x-bili-plugin-conversation": "session-inline-ordinary",
                    "x-bili-plugin-purpose": "conversation",
                },
                body: JSON.stringify({ model: "main-auto", messages: [{ role: "user", content: "hi" }] }),
            }, async (_input, init) => {
                ordinaryEgress = Object.fromEntries(new Headers(init?.headers).entries());
                return marvisRawFetch(_input, init);
            }));
            assert.equal(ordinaryResponse.status, 200, await ordinaryResponse.text());
            assert.equal(ordinaryEgress.authorization, "Bearer ordinary-credential");
            assert.equal(ordinaryEgress["x-session-id"], "host-owned-session");
            for (const key of Object.keys(ordinaryEgress)) assert.equal(key.startsWith("x-bili-"), false, `${key} leaked through ordinary inline egress`);

            // #9273: a LOOPBACK upstream is a local trust domain — the inline
            // transport must FORWARD the plugin-lane stamps (x-bili-plugin,
            // x-bili-plugin-conversation) and a host x-session-id, not strip them.
            // This pins the pi-codex-ws lanes whose conversation grouping died
            // when e865be9ab stripped x-bili-* toward every upstream.
            let loopbackEgress: Record<string, string> = {};
            const loopbackResponse = await withEnv({ BILI_ROLLOUT_EGRESS_PLANE: "0" }, () => engine.dispatch(`${ie.INLINE_ORIGIN}/bili/http://127.0.0.1:1/v1/chat/completions`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer loopback-credential",
                    "x-bili-plugin": "pi",
                    "x-bili-plugin-conversation": "conv-loopback-inline",
                },
                body: JSON.stringify({ model: "main-auto", messages: [{ role: "user", content: "hi" }] }),
            }, async (_input, init) => {
                loopbackEgress = Object.fromEntries(new Headers(init?.headers).entries());
                return marvisRawFetch(_input, init);
            }));
            assert.equal(loopbackResponse.status, 200, await loopbackResponse.text());
            assert.equal(loopbackEgress["x-bili-plugin"], "pi", "loopback upstream must keep the plugin stamp");
            assert.equal(loopbackEgress["x-bili-plugin-conversation"], "conv-loopback-inline", "loopback upstream must keep the conversation grouping key");
            // The pipeline derives x-session-id from the plugin conversation header
            // (sticky routing), so loopback egress carries it rather than a
            // request-supplied value; the point is that nothing is STRIPPED here.
            assert.equal(loopbackEgress["x-session-id"], "conv-loopback-inline", "loopback egress keeps the conversation-derived session id");

            // #9273 review F1 negative pin: a hostname that merely STARTS with
            // "127." (127.0.0.1.evil.com) is EXTERNAL, not loopback. The strip
            // must still apply — a raw startsWith("127.") predicate (util.ts
            // isLoopbackAddress) would misclassify it and leak the stamps outward
            // (the #544 class). Asserted directly against the predicate because
            // dispatching to an unresolvable 127.* hostname trips the pipeline's
            // tunnel-destination DNS lookup (502 tunnel_destination_denied) before
            // the egress transport runs, so a dispatch-level pin cannot observe the
            // strip; the predicate IS the classification that decides it.
        assert.equal(isLoopbackUpstreamUrl("http://127.0.0.1.evil.com"), false, "127.* hostname is EXTERNAL — must not classify as loopback");
        assert.equal(isLoopbackUpstreamUrl("http://127.evil.com"), false, "127.evil.com is EXTERNAL");
        // loopback forms the predicate must still accept (the #9273 fix)
        assert.equal(isLoopbackUpstreamUrl("http://127.0.0.1:8077"), true);
        assert.equal(isLoopbackUpstreamUrl("http://localhost"), true);
        assert.equal(isLoopbackUpstreamUrl("http://[::1]:8077"), true);
        assert.equal(isLoopbackUpstreamUrl("http://[::ffff:7f00:1]"), true, "dual-stack IPv4-mapped loopback (WHATWG hex form)");
        assert.equal(isLoopbackUpstreamUrl("http://[::ffff:127.0.0.1]"), true, "IPv4-mapped loopback, dotted form");
        // ordinary external hosts stay external (Marvis / xiaohuanxiong pins)
        assert.equal(isLoopbackUpstreamUrl("https://yybadaccess.3g.qq.com"), false);
        assert.equal(isLoopbackUpstreamUrl("https://evil.com"), false);
        // unparseable input is external (fail toward stripping)
        assert.equal(isLoopbackUpstreamUrl("not a url"), false);
        });
    } finally {
        ni._resetForTest();
        fc.resetFetchChainForTest();
        piInline._resetInlineTransportForTest();
        dsh._resetRegisterForTest(undefined);
        ie._setEngineFactoryForTest(undefined);
        ie._resetInlineEngineForTest();
        if (savedWsDesc !== undefined) Object.defineProperty(globalThis, "WebSocket", savedWsDesc);
        else delete g.WebSocket;
        g.fetch = savedFetch;
        fs.rmSync(home, { recursive: true, force: true });
    }
});
