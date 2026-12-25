/**
 * #4082: dsh llm/stream attribution — session identity rides the request
 * object, not the async chain.
 *
 * dsh's LlmRuntime stamps options.sessionId on every dispatch (main loop
 * buildRequest, compaction, session-title) and documents the llm/stream
 * waterfall as the interception point. The plugin wraps each stream's
 * iteration in an AsyncLocalStorage keyed by that sid, so adapter fetches
 * stay attributed through exactly the shapes the ambient initiator reading
 * loses: retry chains, agentless side-calls, disposed initiator scopes.
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

// Same hermetic posture as the sibling dsh tests: nothing in this file
// should depend on this machine's real proxy/env wiring.
delete process.env.BILI_PROVIDER_REWRITES;
delete process.env.BILI_NATIVE_DSH;
delete process.env.BILLION_CONTEXT_PLUGIN;

import {
    apply,
    forkChildVerdict,
    _resetRegisterForTest,
    _resetCompactionCoverageNoteForTest,
    _settleNativeForTest,
    _stateBeforeSendForTest,
    _nativeStateForTest,
    _resetRoutedForTest,
    _stateHeadersForTest,
    _stateTakeoverGateForTest,
    type PluginContext,
    type ForkChildVerdict,
} from "../src/agent/dsh-native.ts";
import { _resetSessionGateForTest, configureSessionGate, readSessionGateRemote } from "../src/agent/dsh-session-gate.ts";
import { installNativeFetchIntercept, _resetForTest as resetFetchIntercept } from "../src/agent/native-intercept.ts";
import { __resetConversationRecallForTests } from "../src/agent/conversation-recall.ts";
import { installNativeWebSocketIntercept, _resetForTest as resetWsIntercept } from "../src/agent/native-ws-intercept.ts";
import { apply as applyGate } from "../src/agent/dsh-compaction-gate.ts";
import { WebSocket, WebSocketServer } from "ws";

const MODEL_URL = "https://api.anthropic.com/v1/messages";

interface RegisteredToolLike {
    name: string;
}

interface CtxHandle {
    ctx: PluginContext;
    events: Map<string, Array<(payload: unknown, next: () => unknown) => unknown>>;
    setInitiator: (sid: string | undefined) => void;
    registered: RegisteredToolLike[];
}

function makeCtx(): CtxHandle {
    const events = new Map<string, Array<(payload: unknown, next: () => unknown) => unknown>>();
    const registered: RegisteredToolLike[] = [];
    let currentSid: string | undefined;
    const ctx = {
        inject: (deps: readonly string[], cb: (sub: unknown) => void) => {
            // Only the llm service matters here; other inject targets
            // (webServer, agentDefaultModel, …) stay cold like the sibling
            // test harness.
            if (deps.includes("llm")) cb({});
        },
        on: (name: string, listener: (payload: unknown, next: () => unknown) => unknown) => {
            const list = events.get(name) ?? [];
            list.push(listener);
            events.set(name, list);
        },
        emit: () => undefined,
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        tools: { register: (tool: RegisteredToolLike) => void registered.push(tool) },
        commands: { register: () => undefined },
        agents: {
            currentInitiator: () =>
                currentSid === undefined ? undefined : { session: { id: currentSid } },
        },
        setInitiator: (sid: string | undefined) => {
            currentSid = sid;
        },
    } as unknown as PluginContext & { setInitiator: (sid: string | undefined) => void };
    return { ctx, events, setInitiator: (sid) => ctx.setInitiator(sid), registered };
}

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

/**
 * Runs the registered llm/stream waterfall over a base adapter (the role
 * dsh's real LlmRuntime plays): composes the listeners like cordis does —
 * outermost first, each receives (options, next) — and returns the final
 * iterable so tests can advance it and assert scope retention across
 * yields (the shape of an adapter retry loop).
 */
function runWaterfall(
    events: Map<string, Array<(payload: unknown, next: () => unknown) => unknown>>,
    options: Record<string, unknown>,
    base: () => AsyncIterable<number>,
): AsyncIterable<number> {
    const listeners = events.get("llm/stream") ?? [];
    const composed = listeners.reduceRight<(payload: unknown, next: () => unknown) => unknown>(
        (acc, listener) => (payload, next) => listener(payload, () => acc(payload, next)),
        () => base(),
    );
    return composed(options, () => base()) as AsyncIterable<number>;
}

async function withSetup(fn: (handle: CtxHandle, proxy: MockProxy) => Promise<void>): Promise<void> {
    __resetConversationRecallForTests();
    const home = mkdtempSync(join(tmpdir(), "dsh-llm-stream-"));
    const saved: Record<string, string | undefined> = {};
    for (const key of ["BILLION_CONTEXT_PROXY", "DSH_HOME", "BILLION_CONTEXT_PLUGIN", "BILI_NATIVE_DSH", "BILI_PROVIDER_REWRITES"]) {
        saved[key] = process.env[key];
    }
    const proxy = await startMockProxy();
    process.env.BILLION_CONTEXT_PROXY = proxy.origin;
    process.env.DSH_HOME = home;
    _resetRegisterForTest(proxy.origin);
    const handle = makeCtx();
    try {
        await apply(handle.ctx);
        await waitFor(() => handle.registered.length === 1, "attach tool registration");
        await fn(handle, proxy);
    } finally {
        await _settleNativeForTest();
        proxy.server.close();
        proxy.server.closeIdleConnections?.();
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(home, { recursive: true, force: true });
    }
}

interface MockProxy {
    origin: string;
    server: import("node:http").Server;
}

async function startMockProxy(): Promise<MockProxy> {
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
        const url = req.url ?? "";
        if (url === "/__bili/plugin/manifest") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                version: "0.1.119",
                tools: { anthropic: [{ name: "compress", description: "Compress a range of messages", input_schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] } }] },
            }));
            return;
        }
        if (url === "/__bili/plugin/session-name") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({}));
            return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "object" && !("port" in address)) throw new Error("no port");
    const port = typeof address === "object" && "port" in address ? address.port : 0;
    return { origin: `http://127.0.0.1:${port}`, server };
}

test("DSH Codex WS receives scoped plugin identity and reuses the attributed socket", { timeout: 15_000 }, async () => {
    await withSetup(async (handle, proxy) => {
        const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
        const wss = new WebSocketServer({ noServer: true });
        const upgrades: import("node:http").IncomingMessage[] = [];
        const frames: string[] = [];
        proxy.server.on("upgrade", (req, socket, head) => {
            upgrades.push(req);
            wss.handleUpgrade(req, socket, head, peer => {
                peer.on("message", data => { frames.push(String(data)); peer.send("ack"); });
            });
        });
        let socket: WebSocket | undefined;
        try {
            Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: WebSocket });
            installNativeWebSocketIntercept(_nativeStateForTest());
            const Ctor = globalThis.WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
            handle.setInitiator(undefined);
            for (let turn = 0; turn < 2; turn++) {
                const iterator = runWaterfall(handle.events, { sessionId: "ws-scoped-session" }, async function* () {
                    if (socket === undefined) {
                        socket = new Ctor("wss://chatgpt.com/backend-api/codex/responses", { headers: { "session-id": "provider-session" } });
                        await new Promise<void>((resolve, reject) => {
                            socket!.addEventListener("open", () => resolve(), { once: true });
                            socket!.addEventListener("error", reject, { once: true });
                        });
                    }
                    const ack = new Promise<void>((resolve, reject) => {
                        socket!.addEventListener("message", () => resolve(), { once: true });
                        socket!.addEventListener("error", reject, { once: true });
                    });
                    socket.send(JSON.stringify({ type: "response.create", model: "test-model", input: [{ role: "user", content: `test turn ${turn}` }] }));
                    await ack;
                    yield turn;
                });
                for await (const value of iterator) assert.equal(value, turn);
            }
            assert.equal(upgrades.length, 1);
            assert.equal(upgrades[0].url, "/bili/https://chatgpt.com/backend-api/codex/responses");
            assert.equal(upgrades[0].headers["x-bili-plugin"], "dsh");
            assert.equal(upgrades[0].headers["x-bili-plugin-conversation"], "ws-scoped-session");
            assert.equal(upgrades[0].headers["session-id"], "provider-session");
            assert.equal(frames.length, 2);
        } finally {
            socket?.close();
            for (const peer of wss.clients) peer.terminate();
            await new Promise<void>(resolve => wss.close(() => resolve()));
            resetWsIntercept();
            _resetRoutedForTest();
            if (original !== undefined) Object.defineProperty(globalThis, "WebSocket", original);
            else Reflect.deleteProperty(globalThis, "WebSocket");
        }
    });
});

function headersOf(init: { headers?: unknown }): Record<string, string> {
    const raw = init.headers;
    if (raw instanceof Headers) {
        const out: Record<string, string> = {};
        for (const [k, v] of raw.entries()) out[k] = v;
        return out;
    }
    if (Array.isArray(raw)) return Object.fromEntries(raw as [string, string][]);
    if (raw && typeof raw === "object") return { ...(raw as Record<string, string>) };
    return {};
}

test("llm/stream sid survives a lost ambient initiator (retry shape)", async (t) => {
    await withSetup(async (handle) => {
        const gate = _stateTakeoverGateForTest();
        const beforeSend = _stateBeforeSendForTest();
        const headersFor = _stateHeadersForTest();
        assert.ok(gate, "takeover gate is installed after apply()");
        assert.ok(beforeSend, "beforeSend hook is installed after apply()");
        assert.ok(headersFor, "headersFor stamp is installed after apply()");
        const verdicts: Array<boolean | string | { action: string } | undefined> = [];
        const stamps: Array<Record<string, string>> = [];
        // The "adapter": performs its work (fetch-shaped gate+beforeSend
        // calls) before the first yield AND after resuming from it — the
        // shape of an adapter-internal retry loop.
        const base = async function* (): AsyncIterable<number> {
            const init: { headers?: Record<string, string> } = {
                headers: { "content-type": "application/json" },
            };
            verdicts.push(await gate(MODEL_URL, { bytes: 120 }, init));
            await beforeSend(MODEL_URL, init);
            stamps.push({ ...(headersFor?.(MODEL_URL) ?? {}), ...headersOf(init) });
            yield 1;
            // Post-yield resumption: the scope must re-enter on advance.
            const init2: { headers?: Record<string, string> } = {
                headers: { "content-type": "application/json" },
            };
            verdicts.push(await gate(MODEL_URL, { bytes: 120 }, init2));
            await beforeSend(MODEL_URL, init2);
            stamps.push({ ...(headersFor?.(MODEL_URL) ?? {}), ...headersOf(init2) });
            return;
        };
        // No ambient initiator — the exact retry shape where the ambient
        // reading lost attribution (#4082/#3918).
        handle.setInitiator(undefined);
        const stream = runWaterfall(handle.events, { sessionId: "sess-gamma", model: "deepseek-chat" }, base);
        const it = stream[Symbol.asyncIterator]();
        const first = await it.next();
        assert.deepEqual(first, { done: false, value: 1 });
        const second = await it.next();
        assert.ok(second.done, "generator completes");
        assert.equal(verdicts.length, 2);
        assert.ok(verdicts[0] !== false && verdicts[0] !== undefined, "pre-yield gate accepts the scoped dispatch");
        assert.ok(verdicts[1] !== false && verdicts[1] !== undefined, "post-yield advance stays in scope");
        assert.equal(stamps[0]["x-bili-plugin-conversation"], "sess-gamma");
        assert.equal(stamps[1]["x-bili-plugin-conversation"], "sess-gamma");
    });
});

test("agentless dispatch without sessionId passes through unattributed", async (t) => {
    await withSetup(async (handle) => {
        const gate = _stateTakeoverGateForTest();
        assert.ok(gate);
        let gateCalls = 0;
        const base = async function* (): AsyncIterable<number> {
            gateCalls++;
            yield 7;
        };
        handle.setInitiator(undefined);
        const stream = runWaterfall(handle.events, { model: "deepseek-chat" }, base);
        const results: number[] = [];
        for await (const chunk of stream) results.push(chunk);
        assert.deepEqual(results, [7], "values pass through untouched");
        // The generator never called the gate; nothing is stamped.
        assert.equal(gateCalls, 1);
    });
});

test("request-object sid outranks the ambient initiator", async (t) => {
    await withSetup(async (handle) => {
        const gate = _stateTakeoverGateForTest();
        const beforeSend = _stateBeforeSendForTest();
        const headersFor = _stateHeadersForTest();
        assert.ok(gate);
        assert.ok(beforeSend);
        assert.ok(headersFor);
        let stamped: Record<string, string> = {};
        const base = async function* (): AsyncIterable<number> {
            const init: { headers?: Record<string, string> } = { headers: {} };
            await gate(MODEL_URL, { bytes: 80 }, init);
            await beforeSend(MODEL_URL, init);
            stamped = { ...(headersFor?.(MODEL_URL) ?? {}), ...headersOf(init) };
            yield 1;
        };
        handle.setInitiator("sess-ambient");
        const stream = runWaterfall(handle.events, { sessionId: "sess-dispatch" }, base);
        const it = stream[Symbol.asyncIterator]();
        await it.next();
        // The dispatch's own sessionId is the truth (the loop stamped the
        // session it is driving); the ambient initiator is the fallback.
        assert.equal(stamped["x-bili-plugin-conversation"], "sess-dispatch");
    });
});

test("fork discovery resolves only the exact request-scoped seeded child", async () => {
    await withSetup(async (handle) => {
        const lookups: string[] = [];
        const child = { session: { id: "child", header: { isSeeded: true, parentSession: "parent" } } };
        const agents = new Map<string, typeof child>([["child", child]]);
        handle.ctx.agents.get = (sid) => { lookups.push(sid); return agents.get(sid); };
        async function discover(sid?: string): Promise<ForkChildVerdict | undefined> {
            let result: ForkChildVerdict | undefined;
            const base = async function* (): AsyncIterable<number> {
                result = forkChildVerdict(handle.ctx);
                yield 1;
                await Promise.resolve();
                assert.deepEqual(forkChildVerdict(handle.ctx), result, "lookup survives stream continuation");
            };
            for await (const _ of runWaterfall(handle.events, { sessionId: sid }, base)) { /* drain */ }
            return result;
        }
        assert.deepEqual(await discover("child"), { ok: true, sid: "child", parent: "parent" });
        assert.deepEqual(lookups, ["child", "child"]);
        assert.equal((await discover("unknown"))?.ok, false);
        const beforeUnscoped = lookups.length;
        assert.equal((await discover())?.ok, false);
        assert.equal(lookups.length, beforeUnscoped, "no guessing a recently active child");
        agents.set("child", { session: { id: "different", header: child.session.header } });
        assert.equal((await discover("child"))?.ok, false, "lookup must return the requested session");
        for (const header of [
            { isSeeded: false, parentSession: "parent" },
            { isSeeded: true, parentSession: "" },
            { isSeeded: true, parentSession: "child" },
        ]) {
            agents.set("child", { session: { id: "child", header } });
            assert.equal((await discover("child"))?.ok, false);
        }
        agents.set("child", child);
        handle.ctx.agents.currentInitiator = () => child;
        handle.ctx.agents.get = () => { throw new Error("ambient path must not look up"); };
        assert.deepEqual(await discover(), { ok: true, sid: "child", parent: "parent" });
        handle.ctx.agents.currentInitiator = () => undefined;
        assert.equal((await discover("child"))?.ok, false, "lookup errors fail closed");
        handle.ctx.agents.get = undefined;
        assert.equal((await discover("child"))?.ok, false, "older hosts remain supported");
        handle.ctx.agents.currentInitiator = () => { throw new Error("disposed scope"); };
        assert.equal((await discover("child"))?.ok, false);
    });
});

test("agentless compaction dispatch (sessionId, no initiator) is attributed", async (t) => {
    await withSetup(async (handle) => {
        const gate = _stateTakeoverGateForTest();
        const beforeSend = _stateBeforeSendForTest();
        const headersFor = _stateHeadersForTest();
        assert.ok(gate);
        assert.ok(beforeSend);
        assert.ok(headersFor);
        let verdict: boolean | string | { action: string } | undefined;
        let stamped: Record<string, string> = {};
        const base = async function* (): AsyncIterable<number> {
            const init: { headers?: Record<string, string> } = { headers: {} };
            verdict = await gate(MODEL_URL, { bytes: 200 }, init);
            await beforeSend(MODEL_URL, init);
            stamped = { ...(headersFor?.(MODEL_URL) ?? {}), ...headersOf(init) };
            yield 1;
        };
        // dsh-compaction-basic runMaintenance: no initiator, sessionId +
        // purpose stamped on the dispatch.
        handle.setInitiator(undefined);
        const stream = runWaterfall(handle.events, { sessionId: "sess-compaction", purpose: "compaction" }, base);
        const it = stream[Symbol.asyncIterator]();
        await it.next();
        assert.ok(verdict !== false && verdict !== undefined, "compaction lane is attributed via the request sid");
        assert.equal(stamped["x-bili-plugin-conversation"], "sess-compaction");
        // #6880: the declared purpose rides its own header on the same dispatch.
        assert.equal(stamped["x-bili-plugin-purpose"], "compaction");
    });
});

test("DSH manual compact reaches the provider once, isolated from ACP sessions", async () => {
    const anchor = globalThis.fetch;
    const savedNative = process.env.BILI_DSH_NATIVE_COMPACTION;
    // The native /compact bypass is owner-gated (BILI_DSH_NATIVE_COMPACTION);
    // this test exercises the ON path, so it must turn the switch on.
    process.env.BILI_DSH_NATIVE_COMPACTION = "1";
    _resetSessionGateForTest();
    try {
        await withSetup(async (handle, proxy) => {
            installNativeFetchIntercept(_nativeStateForTest());
            // The gate is server-backed (SQLite via the admin route). Stub the
            // backend so the test controls per-session opt-out without a real
            // store, then pre-warm the cache to remove first-sight fail-open.
            // Open-default contract: a session rides the compressed lane unless
            // it is explicitly excluded — only "opted-out" says so.
            configureSessionGate({
                getBase: () => proxy.origin,
                fetchImpl: async (input) => {
                    const sid = new URL(String(input)).searchParams.get("sessionId") ?? "";
                    const enabled = sid !== "opted-out";
                    return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: sid, enabled }) } as unknown as Response;
                },
            });
            await readSessionGateRemote("enabled");
            await readSessionGateRemote("other-enabled");
            await readSessionGateRemote("opted-out");
            const { createServer } = await import("node:http");
            const sent: Array<{ body: string; privateHeader: string | undefined }> = [];
            const provider = createServer(async (req, res) => {
                const chunks = [];
                for await (const chunk of req) chunks.push(Buffer.from(chunk));
                sent.push({ body: Buffer.concat(chunks).toString(), privateHeader: req.headers["x-bili-private"] as string | undefined });
                res.writeHead(sent.length === 2 ? 503 : 200);
                res.end("provider reply");
            });
            await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
            try {
                const address = provider.address();
                assert.ok(address && typeof address !== "string");
                const url = "http://127.0.0.1:" + address.port + "/v1/messages";
                const body = JSON.stringify({ messages: [{ role: "user", content: "Summarize this native conversation" }] });
                const lifecycle = handle.events.get("session/event")?.[0] as unknown as
                    (session: { id: string }, event: unknown) => void;
                assert.ok(lifecycle);
                const native = _nativeStateForTest().isNativeDshCompaction;
                const check = async (sid: string, purpose?: string) => {
                    let active = false;
                    const stream = runWaterfall(handle.events, { sessionId: sid, purpose }, async function* () {
                        active = native?.() === true;
                        yield 0;
                    });
                    await stream[Symbol.asyncIterator]().next();
                    return active;
                };
                assert.equal(await check("enabled", "compaction"), false, "automatic compaction remains guarded for ACP");
                lifecycle({ id: "enabled" }, { type: "compaction/start", data: { compactionId: "compact-1", sourceCommandId: "command-1", turn: null } });
                assert.equal(await check("other-enabled", "compaction"), false, "manual event is scoped to its own session");
                assert.equal(await check("enabled", "title"), false, "a different side request keeps its route");
                const send = async (sid: string, target: string) => {
                    let response: Response | undefined;
                    const stream = runWaterfall(handle.events, { sessionId: sid, purpose: "compaction" }, async function* () {
                        response = await fetch(target, { method: "POST", body, headers: { "x-bili-private": "private" } });
                        yield 0;
                    });
                    await stream[Symbol.asyncIterator]().next();
                    return response;
                };
                const manual = await send("enabled", url);
                assert.equal(manual?.status, 200);
                assert.equal(await manual?.text(), "provider reply");
                lifecycle({ id: "enabled" }, { type: "compaction/end", data: { compactionId: "compact-1", turn: null } });
                assert.equal(await check("enabled", "compaction"), false, "completed command cannot authorize another request");
                const optedOut = await send("opted-out", proxy.origin + "/bili/" + url);
                assert.equal(optedOut?.status, 503, "the provider's failure reaches DSH");
                assert.deepEqual(sent, [{ body, privateHeader: undefined }, { body, privateHeader: undefined }]);
            } finally {
                provider.close();
            }
        });
    } finally {
        resetFetchIntercept({ anchor });
        if (savedNative === undefined) delete process.env.BILI_DSH_NATIVE_COMPACTION;
        else process.env.BILI_DSH_NATIVE_COMPACTION = savedNative;
        _resetSessionGateForTest();
    }
});

test("#6880: the dispatch purpose is captured into the scope and stamped per fetch", async (t) => {
    await withSetup(async (handle) => {
        const gate = _stateTakeoverGateForTest();
        const beforeSend = _stateBeforeSendForTest();
        const headersFor = _stateHeadersForTest();
        assert.ok(gate);
        assert.ok(beforeSend);
        assert.ok(headersFor);
        const stamps: Record<string, string>[] = [];
        const base = async function* (): AsyncIterable<number> {
            const init: { headers?: Record<string, string> } = { headers: {} };
            await gate(MODEL_URL, { bytes: 200 }, init);
            await beforeSend(MODEL_URL, init);
            stamps.push({ ...(headersFor?.(MODEL_URL) ?? {}), ...headersOf(init) });
            yield 1;
        };
        handle.setInitiator(undefined);

        // 1. declared purpose: stamped verbatim next to the conversation header.
        {
            const it = runWaterfall(handle.events, { sessionId: "sess-review", purpose: "auto-review" }, base)[Symbol.asyncIterator]();
            await it.next();
            assert.equal(stamps.at(-1)?.["x-bili-plugin-conversation"], "sess-review");
            assert.equal(stamps.at(-1)?.["x-bili-plugin-purpose"], "auto-review");
        }
        // 2. ordinary conversation leaves purpose unset → the "conversation"
        //    sentinel is stamped (presence is the v2 declaration; the server
        //    normalizes the sentinel back to "no declared purpose", so it is
        //    never a side request).
        {
            const it = runWaterfall(handle.events, { sessionId: "sess-main" }, base)[Symbol.asyncIterator]();
            await it.next();
            assert.equal(stamps.at(-1)?.["x-bili-plugin-conversation"], "sess-main");
            assert.equal(stamps.at(-1)?.["x-bili-plugin-purpose"], "conversation");
        }
        // 3. hostile/odd values degrade to the main-turn sentinel — never a
        //    bad header, never a declared aux purpose.
        for (const junk of ["", 42, { a: 1 }, "bad\x00control", "a".repeat(65), "has space", "non-ascii-\u00e9"] as unknown[]) {
            stamps.length = 0;
            const it = runWaterfall(handle.events, { sessionId: "sess-junk", purpose: junk }, base)[Symbol.asyncIterator]();
            await it.next();
            assert.equal(stamps.at(-1)?.["x-bili-plugin-purpose"], "conversation", `junk purpose ${JSON.stringify(String(junk).slice(0, 20))} degrades to the sentinel, never the raw value`);
            assert.equal(stamps.at(-1)?.["x-bili-plugin-conversation"], "sess-junk");
        }
    });
});

// #6770: the durable profile note that used to carry the coverage reading stays
// silent wherever profileContext.startedBundles cannot be read (the observed
// state on every host we checked), so the reading rides the first routed
// request instead. This pins the wiring itself — that it fires, and that it
// fires exactly once per process.
test("#6770: compaction overlay coverage is logged once on the first routed request", { timeout: 15_000 }, async () => {
    await withSetup(async (handle) => {
        const previousState = process.env.XDG_STATE_HOME;
        const state = mkdtempSync(join(tmpdir(), "dsh-coverage-note-"));
        process.env.XDG_STATE_HOME = state;
        const logFile = join(state, "billion-context", "bili.log");
        const coverageLines = (): number =>
            existsSync(logFile) ? readFileSync(logFile, "utf8").split("compaction overlay coverage").length - 1 : 0;
        const gate = _stateTakeoverGateForTest();
        assert.ok(gate, "takeover gate is installed after apply()");
        const base = async function* (): AsyncIterable<number> {
            await gate(MODEL_URL, { bytes: 200 }, { headers: {} });
            yield 1;
        };
        try {
            _resetCompactionCoverageNoteForTest();
            handle.setInitiator("sess-coverage");
            for await (const _chunk of runWaterfall(handle.events, { sessionId: "sess-coverage" }, base)) {
                /* drain */
            }
            assert.equal(coverageLines(), 1, "the first routed request carries the coverage readout");
            assert.match(
                readFileSync(logFile, "utf8"),
                /no preset entry rewritten in this process/,
                "an untouched overlay reports the lazy-resolution frame, not a bare zero",
            );
            for await (const _chunk of runWaterfall(handle.events, { sessionId: "sess-coverage" }, base)) {
                /* drain */
            }
            assert.equal(coverageLines(), 1, "a second routed request must not repeat the reading (once per process)");
        } finally {
            if (previousState === undefined) delete process.env.XDG_STATE_HOME;
            else process.env.XDG_STATE_HOME = previousState;
            rmSync(state, { recursive: true, force: true });
        }
    });
});

// =====================================================================
// #6880 × envelope (egressplane gate finding 2026-12-05): declared-purpose
// (auxiliary) dispatches ride the server's SIDE LANE — passthrough + tag
// strip only, no envelope splice. The client must not attach the envelope
// there: the minimal body carries no vendor conversation, so the side
// relay would leak the bili-only fields upstream and 400 the call. Positive
// and negative in one file: the main turn attaches, the side turn does not.
// =====================================================================
function withEnvelopeGates(fn: () => Promise<void>): Promise<void> {
    const xdgKeys = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"] as const;
    const saved: Record<string, string | undefined> = {};
    for (const k of xdgKeys) saved[k] = process.env[k];
    const tmp = mkdtempSync(join(tmpdir(), "dsh-env-gates-"));
    for (const k of xdgKeys) process.env[k] = join(tmp, k);
    const savedGates: Record<string, string | undefined> = {
        BILI_ROLLOUT_EGRESS_PLANE: process.env.BILI_ROLLOUT_EGRESS_PLANE,
        BILI_ROLLOUT_PLUGIN_ENVELOPE: process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE,
    };
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
    return fn().finally(() => {
        for (const k of xdgKeys) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        for (const [k, v] of Object.entries(savedGates)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        rmSync(tmp, { recursive: true, force: true });
    });
}

test("side dispatches (declared purpose) ride verbatim; the main turn rides the incremental lane (#6880 × #8994)", async () => {
    await withSetup(async (handle, proxy) => {
        await withEnvelopeGates(async () => {
            const beforeSend = _stateBeforeSendForTest();
            assert.ok(beforeSend, "beforeSend hook is installed after apply()");
            // #8994 retired the x_bili_env envelope: the main turn now rides
            // the incremental lane — an ORDINARY body whose conversation is cut
            // to [anchor + delta] (anchor = the last dir="res" element, re-derived
            // from the conversation). The conversation below carries a res-tagged
            // anchor mid-branch so the cut is observable (pre-anchor prefix drops).
            const resTagged = { role: "assistant", content: `\x3cacp dir="res" tokens="2" type="text"\x3em00002\x3c/acp\x3eold answer` };
            const hostMsgs = [
                { id: "u1", role: "user", content: "old question", timestamp: 1 },
                { id: "a1", role: "assistant", content: "old answer", timestamp: 2 },
                { id: "u2", role: "user", content: "new question", timestamp: 3 },
            ];
            const wire = { model: "deepseek-chat", messages: [
                { role: "user", content: "old question" },
                resTagged,
                { role: "user", content: "new question" },
            ] };

            // 1. MAIN turn (no declared purpose) → rides the incremental lane:
            //    the conversation is cut to [anchor + delta] — the res-tagged
            //    element and everything after it; the pre-anchor prefix stays in
            //    the server ledger. No x_bili_env (envelope retired), no
            //    minimal-body swap — an ordinary vendor body.
            let init: { headers?: Record<string, string>; body?: string } = {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(wire),
            };
            for await (const _chunk of runWaterfall(handle.events, { sessionId: "env-main-1", messages: hostMsgs }, async function* () {
                await beforeSend(`${proxy.origin}/v1/chat/completions`, init);
                yield 1;
            })) { /* drain */ }
            const mainBody = JSON.parse(init.body as string) as Record<string, unknown>;
            assert.equal(mainBody["x_bili_env"], undefined, "main turn: envelope retired (#8994) — ordinary body");
            assert.deepEqual(mainBody["messages"], [resTagged, { role: "user", content: "new question" }],
                `main turn: conversation cut to [anchor + delta] — got ${JSON.stringify(mainBody["messages"])}`);

            // 2. SIDE turn (declared purpose) → the fix: no envelope, no
            //    legacy id stamp — the full vendor body rides the side lane
            //    verbatim (byte-identical to a passthrough request).
            const sideOriginal = JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "title me" }] });
            init = { headers: { "content-type": "application/json" }, body: sideOriginal };
            for await (const _chunk of runWaterfall(handle.events, { sessionId: "env-side-1", messages: hostMsgs, purpose: "session-title" }, async function* () {
                await beforeSend(`${proxy.origin}/v1/chat/completions`, init);
                yield 1;
            })) { /* drain */ }
            const sideBody = JSON.parse(init.body as string) as Record<string, unknown>;
            assert.equal(sideBody["x_bili_env"], undefined, "side turn: envelope NOT attached (the side lane would 400 it)");
            assert.equal(sideBody["biliMsgIds"], undefined, "side turn: no legacy id stamp either (nothing on that lane reads it)");
            assert.deepEqual(sideBody["messages"], [{ role: "user", content: "title me" }], "side turn: full vendor body rides verbatim");
        });
    });
});

// Mirror the DSH loop's start → iterate → append → end ordering. The ACP
// bridge schedules its measurement on outputTail *before* end is published.
test("ACP uses only the matching folded response, even with delayed delivery", async () => {
    await withSetup(async ({ ctx, events }) => {
        type Session = { id: string };
        const sessions = new Map<string, Session>();
        const services = new Map<string, unknown>();
        const raw = 310_007;
        const stock = { measure: () => ({ totalTokens: raw }) };
        const hooks = new Map<string, (...args: any[]) => unknown>();
        const on = (key: string, fn: (...args: any[]) => unknown) => { hooks.set(key, fn); };
        applyGate({ on, get: () => stock });
        ctx.get = key => services.get(key);
        const host = {
            fiber: { entry: { options: { name: "@deepseek-ai/dsh-acp", isolate: { tokenMeter: true } } } },
            on, sessions, provide: (key: string, value: unknown) => services.set(key, value),
        };
        const meter = () => services.get("tokenMeter") as { measure(session: Session): { totalTokens: number } };
        const listen = hooks.get("internal/listener")!;
        listen.call({ ...host, fiber: {} }, "session/event", () => {}, {});
        assert.equal(services.size, 0, "unrelated listeners never install the ACP meter");
        listen.call(host, "session/event", async (session: Session, event: { data: { usage?: unknown } }) => {
            await Promise.resolve();
            assert.equal(stock.measure().totalTokens, raw);
            return event.data.usage ? meter().measure(session).totalTokens : undefined;
        }, {});
        const frame = (session: Session, data: object) => hooks.get("agent/assistant-stream")!({ agent: { session }, frame: data });
        let serial = 0;
        function start(session: Session, folded: boolean, status = 200, purpose?: string) {
            sessions.set(session.id, session);
            const attemptId = String(++serial);
            const stream = runWaterfall(events, { sessionId: session.id, purpose }, async function* () {
                _nativeStateForTest().onResponse!(MODEL_URL, new Response(null, {
                    status, headers: folded ? { "x-bili-folded": "1" } : {},
                }), { "x-bili-plugin-conversation": session.id });
                yield 1;
            });
            frame(session, { type: "start", attemptId });
            const it = stream[Symbol.asyncIterator]();
            return async (usage?: object, outcome = "assistant/message", interrupted = false) => {
                await it.next();
                await it.next();
                const seq = ++serial;
                const result = outcome === "assistant/message" ? hooks.get("session/event")!(session, {
                    seq, type: outcome, data: { usage, interrupted },
                }) : undefined;
                frame(session, { type: "end", attemptId, outcome: { kind: "committed", eventType: outcome, seq } });
                return result;
            };
        }
        const a = { id: "A" }, b = { id: "B" };
        const usage = { inputTokens: 11, cacheReadTokens: 90_000, cacheWriteTokens: 83, outputTokens: 6, reasoningTokens: 4, totalTokens: 90_100 };
        assert.equal(await start(a, false)(usage), raw);
        assert.equal(await start(a, true)(usage), 90_100);
        const old = start(a, true), other = start(b, false), recent = start(a, true);
        assert.deepEqual(await Promise.all([recent({ inputTokens: 300, outputTokens: 7 }), other(usage), old(usage)]), [307, raw, 90_100]);
        assert.equal(await start(a, true)(), undefined);
        assert.equal(await start(a, true)(usage, "assistant/attempt"), undefined);
        assert.equal(await start(a, true)(usage, "assistant/message", true), raw);
        assert.equal(await start(a, true, 503)(usage), raw);
        assert.equal(await start(a, false)(usage), raw);
        assert.equal(await start(a, true, 200, "session-title")(usage), raw);
        for (const bad of [{ ...usage, totalTokens: 3 }, { inputTokens: 0, outputTokens: 2 }, { ...usage, cacheWriteTokens: -1 }]) {
            assert.equal(await start(a, true)(bad), raw);
        }
        const bridge = services.get("biliAcpUsage");
        services.delete("biliAcpUsage");
        assert.equal(await start(a, true)(usage), raw, "a missing bridge keeps the stock reading");
        services.set("biliAcpUsage", bridge);
        const restored = { id: a.id };
        assert.equal(await start(restored, false)(usage), raw);
        assert.equal(await start(restored, true)(usage), 90_100);
        assert.equal(meter().measure(a).totalTokens, raw);
    });
});
