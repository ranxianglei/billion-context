import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rmrf } from "./tmp-rm.ts";

// Isolate from any ambient proxy env inherited by the parent shell before
// importing agent modules.
const savedAmbient = {
    BILLION_CONTEXT_PROXY: process.env.BILLION_CONTEXT_PROXY,
    BILLION_CONTEXT_ATTACH: process.env.BILLION_CONTEXT_ATTACH,
    BILI_PROVIDER_REWRITES: process.env.BILI_PROVIDER_REWRITES,
    BILLION_CONTEXT_PLUGIN: process.env.BILLION_CONTEXT_PLUGIN,
    CLOUD_CODE_URL: process.env.CLOUD_CODE_URL,
};
delete process.env.BILLION_CONTEXT_PROXY;
delete process.env.BILLION_CONTEXT_ATTACH;
delete process.env.BILI_PROVIDER_REWRITES;
delete process.env.BILLION_CONTEXT_PLUGIN;
delete process.env.CLOUD_CODE_URL;

process.on("exit", () => {
    for (const [k, v] of Object.entries(savedAmbient)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

import { createBiliPlugin, createOmpDirectSendGuard } from "../src/agent/pi.ts";
import {
    INCREMENTAL_TURN_ID_HEADER,
    originalBodyForTurn,
    parsedBodyForTurn,
    parsedRawBodyFor,
    rememberOriginalBody,
    rememberParsedRawBody,
} from "../src/agent/incremental-client.ts";
import { fastScanIncrementalEnvelope } from "../src/server/handle.ts";
import { prepareAnthropic } from "../src/server/prepare-anthropic.ts";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest, createSession, listSessions } from "../src/session.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { DEFAULT_ABSORB_CONFIG, defaultConfig, defaultPrompts, createCore, type PackSurface } from "acp-kernel";
import { closeServers } from "./server-close-guard.ts";
import {
    allowPrivateHttpProvidersLite,
    encodeApigCredentialLite,
    inboundSignedSchemeLite,
    resignEnabledLite,
} from "../src/agent/client-config-lite.ts";

const INTERCEPT_FLAG = Symbol.for("billion-context.native-fetch-intercept");

async function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
    const saved = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(vars)) {
        saved.set(k, process.env[k]);
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    try {
        await fn();
    } finally {
        for (const [k, v] of saved) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

function withIntercept<T>(installed: boolean, fn: () => T): T {
    const g = globalThis as Record<PropertyKey, unknown>;
    const prev = g[INTERCEPT_FLAG];
    if (installed) g[INTERCEPT_FLAG] = true;
    else delete g[INTERCEPT_FLAG];
    try {
        return fn();
    } finally {
        if (prev === undefined) delete g[INTERCEPT_FLAG];
        else g[INTERCEPT_FLAG] = prev;
    }
}

type MockPi = {
    api: Record<string, unknown>;
    tools: Array<{ name: string; loadMode?: string }>;
    registerCalls: number;
    setModelCalls: Array<unknown>;
    emit: (event: string, payload: unknown, ctx: unknown) => Promise<unknown>;
};

function createMockPi(): MockPi {
    const tools: Array<{ name: string; loadMode?: string }> = [];
    const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => unknown>>();
    const setModelCalls: Array<unknown> = [];
    const mock: MockPi = {
        tools,
        registerCalls: 0,
        setModelCalls,
        api: {
            on(event: string, handler: (ev: unknown, ctx: unknown) => unknown) {
                const list = handlers.get(event) ?? [];
                list.push(handler);
                handlers.set(event, list);
            },
            registerTool(def: { name: string; loadMode?: string }) {
                mock.registerCalls += 1;
                const idx = tools.findIndex((t) => t.name === def.name);
                if (idx >= 0) tools[idx] = def;
                else tools.push(def);
            },
            registerCommand() { /* unused */ },
            setModel(model: unknown) {
                setModelCalls.push(model);
            },
            sendMessage() { /* unused */ },
        },
        async emit(event: string, payload: unknown, ctx: unknown): Promise<unknown> {
            let last: unknown;
            for (const h of handlers.get(event) ?? []) {
                last = await h(payload, ctx);
            }
            return last;
        },
    };
    return mock;
}

test("M3 gated tool registration: known proxyBase registers 6 essential tools synchronously at load without post-boot storm", async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bili-m3-state-"));
    const registers: Array<{ conversationId: string; agent: string; parentConversationId?: string }> = [];
    let manifestHits = 0;
    const srv = http.createServer((req, res) => {
        if (req.url === "/__bili/plugin/manifest") {
            manifestHits += 1;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ tools: { anthropic: [
                { name: "compress", description: "c", input_schema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] } },
                { name: "decompress", description: "d", input_schema: { type: "object", properties: { blockId: { type: "string" } }, required: ["blockId"] } },
                { name: "search_context", description: "s", input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
                { name: "acp_status", description: "st", input_schema: { type: "object", properties: {} } },
                { name: "acp_cache", description: "ca", input_schema: { type: "object", properties: {} } },
                { name: "acp_read_original_image", description: "img", input_schema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] } },
            ] } }));
            return;
        }
        if (req.url === "/__bili/plugin/register" && req.method === "POST") {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                registers.push(JSON.parse(body));
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true }));
            });
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
        await withEnv({
            XDG_STATE_HOME: stateRoot,
            BILLION_CONTEXT_PROXY: origin,
            BILLION_CONTEXT_PLUGIN: undefined,
        }, async () => {
            // Prime manifest cache matching the server's 6 tools (same schema).
            const cacheDir = path.join(stateRoot, "billion-context");
            fs.mkdirSync(cacheDir, { recursive: true });
            fs.writeFileSync(path.join(cacheDir, "manifest-cache.json"), JSON.stringify({
                [origin]: [
                    { name: "compress", description: "c", inputSchema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] } },
                    { name: "decompress", description: "d", inputSchema: { type: "object", properties: { blockId: { type: "string" } }, required: ["blockId"] } },
                    { name: "search_context", description: "s", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
                    { name: "acp_status", description: "st", inputSchema: { type: "object", properties: {} } },
                    { name: "acp_cache", description: "ca", inputSchema: { type: "object", properties: {} } },
                    { name: "acp_read_original_image", description: "img", inputSchema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] } },
                ],
            }));

            const pi = createMockPi();
            createBiliPlugin("omp")(pi.api as never);

            // Synchronous load-time registration happened immediately, before any event!
            assert.equal(pi.registerCalls, 6);
            assert.equal(pi.tools.length, 6);
            assert.ok(pi.tools.every((t) => t.loadMode === "essential"));

            const ctx = {
                model: { baseUrl: "https://api.anthropic.com/v1", provider: "anthropic", api: "anthropic-messages" },
                sessionManager: {
                    getSessionId: () => "m3-sid-1",
                    getHeader: () => ({ parentSession: "parent-sid-1" }),
                    getBranch: () => [],
                },
            };

            await pi.emit("session_start", { type: "session_start" }, ctx);
            await pi.emit("before_agent_start", { type: "before_agent_start" }, ctx);
            await pi.emit("before_provider_request", { type: "before_provider_request", payload: { model: "claude", messages: [{ role: "user", content: "hi" }] } }, ctx);

            // Zero redundant post-boot registerTool calls when manifest schema matches cache!
            assert.equal(pi.registerCalls, 6);
            assert.ok(manifestHits >= 1);
            assert.equal(registers.length, 1);
            assert.equal(registers[0]!.conversationId, "m3-sid-1");
            assert.equal(registers[0]!.agent, "omp");
            assert.equal(registers[0]!.parentConversationId, "parent-sid-1");
        });
    } finally {
        srv.close();
        rmrf(stateRoot);
    }
});

test("M3 gated tool registration: spawn mode (no load proxyBase) and PLUGIN=0 register 0 tools at load", async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bili-m3-spawn-"));
    try {
        await withEnv({
            XDG_STATE_HOME: stateRoot,
            BILLION_CONTEXT_PROXY: undefined,
            BILLION_CONTEXT_ATTACH: undefined,
            BILI_PROVIDER_REWRITES: undefined,
            BILLION_CONTEXT_PLUGIN: undefined,
        }, () => {
            const pi = createMockPi();
            createBiliPlugin("omp")(pi.api as never);
            assert.equal(pi.registerCalls, 0);
            assert.equal(pi.tools.length, 0);
        });

        await withEnv({
            XDG_STATE_HOME: stateRoot,
            BILLION_CONTEXT_PROXY: "http://127.0.0.1:18795",
            BILLION_CONTEXT_PLUGIN: "0",
        }, () => {
            const pi = createMockPi();
            createBiliPlugin("omp")(pi.api as never);
            assert.equal(pi.registerCalls, 0);
            assert.equal(pi.tools.length, 0);
        });
    } finally {
        rmrf(stateRoot);
    }
});

test("M3 repin skips redundant pi.setModel when native fetch intercept is active", async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bili-m3-repin-"));
    const rewrittenUrl = "http://127.0.0.1:19999/bili/custom/v1";
    try {
        await withEnv({
            XDG_STATE_HOME: stateRoot,
            BILLION_CONTEXT_PROXY: "http://127.0.0.1:19999",
            BILI_PROVIDER_REWRITES: JSON.stringify({ custom: rewrittenUrl }),
            BILLION_CONTEXT_PLUGIN: undefined,
        }, async () => {
            const pi = createMockPi();
            createBiliPlugin("omp")(pi.api as never);
            const ctx = {
                model: { baseUrl: "https://api.example.com/v1", provider: "custom", api: "openai-completions", id: "m3-model" },
                sessionManager: { getSessionId: () => "m3-repin-sid", getBranch: () => [] },
            };
            await withIntercept(true, async () => {
                await pi.emit("session_start", { type: "session_start" }, ctx);
            });
            assert.equal(pi.setModelCalls.length, 0, "native fetch intercept handles URL rewrite without pi.setModel");

            // Confirm repin IS wired when BILI_PROVIDER_REWRITES is set and intercept is inactive.
            await withIntercept(false, async () => {
                await pi.emit("session_start", { type: "session_start" }, ctx);
            });
            assert.equal(pi.setModelCalls.length, 1, "repin invokes pi.setModel when native fetch intercept is inactive");
            assert.equal((pi.setModelCalls[0] as { baseUrl?: string }).baseUrl, rewrittenUrl);
        });
    } finally {
        rmrf(stateRoot);
    }
});

test("M3 parsed-body cache avoids double parse/stringify across ompIncrementalBeforeSend and direct-send guard", async () => {
    const turnId = "m3-turn-parsed-1";
    const parsed = {
        model: "claude-sonnet-5-5",
        max_tokens: 1024,
        messages: [{ role: "user", content: "hello m3" }],
    };
    const raw = JSON.stringify(parsed);

    rememberParsedRawBody(raw, parsed);
    assert.equal(parsedRawBodyFor(raw), parsed);

    rememberOriginalBody(turnId, raw, parsed);
    assert.equal(parsedBodyForTurn(turnId), parsed);
    assert.equal(originalBodyForTurn(turnId), raw);

    const guard = createOmpDirectSendGuard();
    const envelope = JSON.stringify({ conversationId: "conv-m3", sinceSeq: 1, messages: [{ role: "user", content: "hello m3" }] });

    const restored = await guard(`https://api.anthropic.com/v1/messages`, `https://api.anthropic.com/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", [INCREMENTAL_TURN_ID_HEADER]: turnId },
        body: envelope,
    });
    assert.equal(restored.outcome, "restored");
    if (restored.outcome === "restored") {
        assert.equal(restored.body, raw, "restores exact stashed original body");
    }

    const missing = await guard(`https://api.anthropic.com/v1/messages`, `https://api.anthropic.com/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", [INCREMENTAL_TURN_ID_HEADER]: "nonexistent-turn-id" },
        body: envelope,
    });
    assert.equal(missing.outcome, "unrestorable", "#3304: missing original refuses incremental envelope");
});

test("M3 fastScanIncrementalEnvelope Buffer scanner matches incremental envelopes without JSON.parse", () => {
    const valid = Buffer.from(JSON.stringify({
        conversationId: "conv-123",
        sinceSeq: 4,
        messages: [{ role: "user", content: "hi" }],
        system: "sys",
    }), "utf8");
    assert.equal(fastScanIncrementalEnvelope(valid), "yes");

    const zeroSeq = Buffer.from('{"conversationId":"c1","sinceSeq":0,"messages":[]}', "utf8");
    assert.equal(fastScanIncrementalEnvelope(zeroSeq), "yes");

    const normalReq = Buffer.from(JSON.stringify({
        model: "claude-sonnet-5-5",
        conversationId: "conv-123",
        sinceSeq: 4,
        messages: [{ role: "user", content: "hi" }],
    }), "utf8");
    assert.equal(fastScanIncrementalEnvelope(normalReq), "no");

    const trailingGarbage = Buffer.from('{"conversationId":"c1","sinceSeq":0,"messages":[]} garbage', "utf8");
    assert.equal(fastScanIncrementalEnvelope(trailingGarbage), "no");

    const escapedConv = Buffer.from('{"conversationId":"c1\\\\x","sinceSeq":0,"messages":[]}', "utf8");
    assert.equal(fastScanIncrementalEnvelope(escapedConv), "ambiguous");

    const badSeq = Buffer.from('{"conversationId":"c1","sinceSeq":01,"messages":[]}', "utf8");
    assert.equal(fastScanIncrementalEnvelope(badSeq), "no");
});

test("M3 client-config-lite helpers read private HTTP, resign config, and signed headers cleanly", async () => {
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-m3-cfg-"));
    const cfgPath = path.join(cfgDir, "billion-context.json");
    fs.writeFileSync(cfgPath, JSON.stringify({
        network: { allowPrivateHttpProviders: true },
        resign: { "sdk-hmac-sha256": { enabled: false } },
    }));
    try {
        await withEnv({ BILI_CONFIG_FILE: cfgPath, BILI_ALLOW_PRIVATE_HTTP_PROVIDERS: undefined, BILI_RESIGN: undefined }, () => {
            assert.equal(allowPrivateHttpProvidersLite(), true);
            assert.equal(resignEnabledLite(), false);
            assert.equal(inboundSignedSchemeLite({ authorization: "SDK-HMAC-SHA256 Access=ak1" }), "sdk-hmac-sha256");
            const encoded = encodeApigCredentialLite({ ak: "ak1", sk: "sk1" });
            assert.deepEqual(JSON.parse(Buffer.from(encoded, "base64").toString("utf8")), { ak: "ak1", sk: "sk1", token: "" });
        });
    } finally {
        rmrf(cfgDir);
    }
});

test("M3 prepareAnthropic persists dirty rows across post-flush mutations with unchanged revisionEpoch and skips pure no-ops", async () => {
    await withEnv({ BILI_STORAGE_UNIFIED: "full", BILI_ROLLOUT_EGRESS_PLANE: "0" }, async () => {
    _resetStoreForTest();
    _resetSessionsForTest();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-m3-prep-"));
    const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 60_000 });
    _setStoreForTest(store);
    await store.ready();

    let ingestCalls = 0;
    const origIngest = store.ingestRowsNow.bind(store);
    store.ingestRowsNow = ((sess) => {
        ingestCalls += 1;
        origIngest(sess);
    }) as typeof store.ingestRowsNow;

    const makeOpts = (modelContextLimit = 200_000): ProxyOptions => ({
        port: 0,
        host: "127.0.0.1",
        upstream: "https://api.anthropic.com",
        routes: {},
        modelContextLimit,
        kernelConfig: defaultConfig(modelContextLimit),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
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
    });

    try {
        const core = createCore();
        const prompts = defaultPrompts;
        const surface = {} as PackSurface;
        const noopLog = () => {};
        const req = { headers: {} } as unknown as http.IncomingMessage;
        const baseMsgs = [
            { role: "user", content: "Inspect the storage index layout carefully." },
        ];
        const session = createSession("m3-prep-dirty-1", { protocol: "anthropic", upstreamOrigin: "https://api.anthropic.com" });
        session.inFlight = 1;

        // Warm up Turn 1 so kernel state (refs/nudgeState) is initialized.
        const cfg1 = defaultConfig(200_000);
        await prepareAnthropic(
            { model: "claude-sonnet-4-5", max_tokens: 1024, system: "System A", messages: structuredClone(baseMsgs) } as never,
            req,
            makeOpts(),
            core,
            cfg1,
            prompts,
            surface,
            noopLog,
            session,
            false,
            "https://api.anthropic.com",
            undefined,
            false,
        );
        const viewWarm = store.loadSync(session.id, session.meta);
        assert.ok(viewWarm, "warm turn persisted SQLite view");
        assert.equal(viewWarm.meta.title, "Inspect the storage index layout carefully.");

        // Helper: run an otherwise unchanged turn with a specific post-flush mutation source.
        const runTurn = async (
            body: Record<string, unknown>,
            cfg: ReturnType<typeof defaultConfig> = defaultConfig(200_000),
            opts: ProxyOptions = makeOpts(),
            decide?: { maxTokens: number },
        ) => {
            const ingestBefore = ingestCalls;
            const epochBefore = session.revisionEpoch ?? 0;
            const res = await prepareAnthropic(
                structuredClone(body) as never,
                req,
                opts,
                core,
                cfg,
                prompts,
                surface,
                noopLog,
                session,
                false,
                "https://api.anthropic.com",
                undefined,
                false,
                undefined,
                decide,
            );
            return {
                res,
                ingested: ingestCalls - ingestBefore,
                epochDelta: (session.revisionEpoch ?? 0) - epochBefore,
                view: store.loadSync(session.id, session.meta),
            };
        };

        const steadyBody = { model: "claude-sonnet-4-5", max_tokens: 1024, system: "System A", messages: structuredClone(baseMsgs) };

        // Baseline repeat to settle any Turn 1->2 state before testing individual mutations.
        await runTurn(steadyBody);

        // Pure no-op turn: zero post-flush mutations -> must skip redundant ingestRowsNow & markDirty.
        const noop = await runTurn(steadyBody);
        assert.equal(noop.ingested, 0, "pure no-op turn skips redundant ingestRowsNow");
        assert.equal(noop.epochDelta, 0, "pure no-op turn skips redundant markDirty");

        // 1. meta.title mutation with unchanged revisionEpoch during processTurn.
        session.meta.title = "";
        const titleTurn = await runTurn(steadyBody);
        assert.equal(titleTurn.ingested, 1, "meta.title mutation triggers ingestRowsNow");
        assert.ok(titleTurn.epochDelta > 0, "meta.title mutation triggers markDirty");
        assert.equal(titleTurn.view?.meta.title, "Inspect the storage index layout carefully.");

        // 2. stats.* mutation (compressCreditTokens reset + localInputEstimate).
        session.stats.compressCreditTokens = 321;
        const statsTurn = await runTurn(steadyBody);
        assert.equal(statsTurn.ingested, 1, "stats mutation triggers ingestRowsNow");
        assert.ok(statsTurn.epochDelta > 0, "stats mutation triggers markDirty");
        assert.equal(statsTurn.view?.stats.compressCreditTokens, 0);

        // 3. storeEffectiveAbsorb / storeEffectiveBlockOps / storeEffectiveRules mutations.
        const cfgRules = defaultConfig(200_000);
        cfgRules.absorb = { ...(cfgRules.absorb ?? DEFAULT_ABSORB_CONFIG), minToolTokens: 777 };
        cfgRules.blockOps = { enabled: true };
        cfgRules.rules = { enabled: true };
        const effTurn = await runTurn(steadyBody, cfgRules);
        assert.equal(effTurn.ingested, 1, "storeEffective* mutation triggers ingestRowsNow");
        assert.ok(effTurn.epochDelta > 0, "storeEffective* mutation triggers markDirty");
        assert.deepEqual((effTurn.view?.metadata as Record<string, unknown>)?.effectiveBlockOps, { enabled: true });
        assert.deepEqual((effTurn.view?.metadata as Record<string, unknown>)?.effectiveRules, { enabled: true });

        // 4a. pinClientMessageMarks mutation (client-managed cache_control breakpoint).
        const clientMarkedBody = {
            model: "claude-sonnet-4-5",
            max_tokens: 1024,
            system: "System A",
            messages: [
                { role: "user", content: [{ type: "text", text: "Inspect the storage index layout carefully.", cache_control: { type: "ephemeral" } }] },
            ],
        };
        const pinTurn = await runTurn(clientMarkedBody, cfgRules);
        assert.equal(pinTurn.ingested, 1, "pinClientMessageMarks mutation triggers ingestRowsNow");
        assert.ok(pinTurn.epochDelta > 0, "pinClientMessageMarks mutation triggers markDirty");
        assert.ok(
            Array.isArray((pinTurn.view?.metadata as Record<string, unknown>)?.anthropicClientCacheMarks),
            "anthropicClientCacheMarks persisted to SQLite",
        );

        // 4b. computeAnthropicMessageMarks mutation when anthropicCacheMarkIds changes.
        (session.metadata as Record<string, unknown>).anthropicCacheMarkIds = ["stale-id"];
        const markTurn = await runTurn(steadyBody, cfgRules);
        assert.equal(markTurn.ingested, 1, "computeAnthropicMessageMarks mutation triggers ingestRowsNow");
        assert.ok(markTurn.epochDelta > 0, "computeAnthropicMessageMarks mutation triggers markDirty");
        assert.notDeepEqual(
            (markTurn.view?.metadata as Record<string, unknown>)?.anthropicCacheMarkIds,
            ["stale-id"],
        );

        // 4c. consumeFallback mutation when decide ladder is in fallback mode.
        const fbSession = createSession("m3-prep-fallback", { protocol: "anthropic", upstreamOrigin: "https://api.anthropic.com" });
        fbSession.inFlight = 1;
        const fbCfg = defaultConfig(64_000);
        await prepareAnthropic(
            { model: "claude-sonnet-4-5", max_tokens: 1024, system: "System A", messages: [{ role: "user", content: "hello" }] } as never,
            req,
            makeOpts(64_000),
            core,
            fbCfg,
            prompts,
            surface,
            noopLog,
            fbSession,
            false,
            "https://api.anthropic.com",
            undefined,
            false,
            undefined,
            { maxTokens: 200 },
        );
        const fbMsgs: Array<{ role: string; content: string }> = [
            { role: "user", content: "hello" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "continue" },
            { role: "assistant", content: "y".repeat(20_000) },
        ];
        for (let idx = 1; idx <= 12; idx++) {
            fbMsgs.push({ role: "user", content: `q${idx} ` + "f".repeat(997) });
            fbMsgs.push({ role: "assistant", content: `a${idx} ` + "e".repeat(997) });
        }
        fbMsgs.push({ role: "user", content: "now summarize" });
        fbSession.stats.lastInputTokens = 50_000;
        fbSession.stats.lastInputTokensSource = "usage";
        fbSession.stats.contextTokensSource = "usage";
        (fbSession.metadata as Record<string, unknown>).nudgeDecideFails = 3;
        const fbIngestBefore = ingestCalls;
        await prepareAnthropic(
            { model: "claude-sonnet-4-5", max_tokens: 1024, system: "System A", messages: fbMsgs } as never,
            req,
            makeOpts(64_000),
            core,
            fbCfg,
            prompts,
            surface,
            noopLog,
            fbSession,
            false,
            "https://api.anthropic.com",
            undefined,
            false,
            undefined,
            { maxTokens: 200 },
        );
        assert.ok(ingestCalls > fbIngestBefore, "consumeFallback turn triggers ingestRowsNow");
        assert.equal((store.loadSync(fbSession.id, fbSession.meta)?.metadata as Record<string, unknown>)?.nudgeDecideFails, 0);

        // 5. systemPromptTokens mutation when system prompt changes.
        const sysTurn = await runTurn({ ...steadyBody, system: "System B with much longer prompt instructions for token count change." }, cfgRules);
        assert.equal(sysTurn.ingested, 1, "systemPromptTokens mutation triggers ingestRowsNow");
        assert.ok(sysTurn.epochDelta > 0, "systemPromptTokens mutation triggers markDirty");
        assert.notEqual(
            (sysTurn.view?.metadata as Record<string, unknown>)?.systemPromptTokens,
            (markTurn.view?.metadata as Record<string, unknown>)?.systemPromptTokens,
        );
    } finally {
        _resetStoreForTest();
        _resetSessionsForTest();
        rmrf(dir);
    }
    });
});

test("M3 preBufferedRequests preserves bodyText for image indexing and OpenAI watermark fastpath", async () => {
    _resetStoreForTest();
    _resetPluginStateForTest();
    _resetSessionsForTest();
    setRegistryForTest({});

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-m3-prebuf-"));
    const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: false });
    _setStoreForTest(store);

    const upstream = http.createServer((req, res) => {
        req.on("data", () => undefined);
        req.on("end", () => {
            if (req.url?.includes("/v1/messages")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id: "msg_prebuf",
                    type: "message",
                    role: "assistant",
                    content: [{ type: "text", text: "ok" }],
                    usage: { input_tokens: 50, output_tokens: 5 },
                }));
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl_prebuf",
                object: "chat.completion",
                model: "gpt-test",
                choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    let proxy: http.Server | undefined;
    try {
        await withEnv({
            BILI_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK: "1",
        }, async () => {
            const opts: ProxyOptions = {
                port: 0,
                host: "127.0.0.1",
                upstream: upstreamUrl,
                routes: { [upstreamUrl]: { models: { "claude-test": { context: 200_000 }, "gpt-test": { context: 200_000 } } } },
                modelContextLimit: 200_000,
                kernelConfig: defaultConfig(200_000),
                compress: { injectTool: false, injectNudge: false },
                promptCache: { routing: "auto" },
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
            };
            proxy = await startServer(opts);
            await once(proxy, "listening");
            const origin = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

            // 1. Anthropic image request diverted through fastScanIncrementalEnvelope ("ambiguous" due to \u006dodel)
            // -> replayed via preBufferedRequests with preBuf.parsed!
            // Turn 1 assigns ref m00001 to the image-bearing user message; Turn 2 replays with the same message so
            // buildIncomingImageIndex indexes it by ref (only known-ref messages are indexed).
            const imgSid = "m3-prebuf-img-sid";
            const imgMsg1 = {
                role: "user",
                content: [
                    { type: "text", text: "see image" },
                    {
                        type: "image",
                        source: {
                            type: "base64",
                            media_type: "image/png",
                            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                        },
                    },
                ],
            };
            const imgBody1 = '{"\\u006dodel":"claude-test","max_tokens":64000,"stream":false,"messages":' + JSON.stringify([imgMsg1]) + "}";
            const rImg1 = await fetch(`${origin}/v1/messages`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-acp-session": imgSid,
                    "x-bili-plugin": "omp",
                    "x-bili-plugin-turn": "1",
                },
                body: imgBody1,
            });
            assert.equal(rImg1.status, 200);
            const imgBody2 = '{"\\u006dodel":"claude-test","max_tokens":64000,"stream":false,"messages":'
                + JSON.stringify([imgMsg1, { role: "assistant", content: "ok" }, { role: "user", content: "follow up" }])
                + "}";
            const rImg2 = await fetch(`${origin}/v1/messages`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-acp-session": imgSid,
                    "x-bili-plugin": "omp",
                    "x-bili-plugin-turn": "1",
                },
                body: imgBody2,
            });
            assert.equal(rImg2.status, 200);
            const imgSess = listSessions().find((s) => s.meta.label === imgSid);
            assert.ok(imgSess?.incomingImageIndex && imgSess.incomingImageIndex.size > 0, "preBuf.parsed replay preserves bodyText for bodyMayCarryImages + image indexing");

            // 2. OpenAI watermark fastpath request diverted via preBufferedRequests ("ambiguous" due to \u006dodel)
            // -> bodyText must remain defined so prepareOpenai emits x-bili-pf-seq on Turn 1 and hits on Turn 2.
            const wmSid = "m3-prebuf-wm-sid";
            const wmTurn1 = '{"\\u006dodel":"gpt-test","max_tokens":64000,"stream":false,"messages":'
                + JSON.stringify([{ role: "system", content: "sys" }, { role: "user", content: "turn one" }])
                + "}";
            const rWm1 = await fetch(`${origin}/v1/chat/completions`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-acp-session": wmSid,
                    "x-bili-plugin": "dsh",
                    "x-bili-plugin-turn": "1",
                },
                body: wmTurn1,
            });
            assert.equal(rWm1.status, 200);
            const seq1 = rWm1.headers.get("x-bili-pf-seq");
            assert.equal(seq1, "2", "OpenAI watermark fastpath Turn 1 seeded with preBuf bodyText and emitted x-bili-pf-seq");

            const wmTurn2 = '{"\\u006dodel":"gpt-test","max_tokens":64000,"stream":false,"messages":'
                + JSON.stringify([
                    { role: "system", content: "sys" },
                    { role: "user", content: "turn one" },
                    { role: "assistant", content: "ok" },
                    { role: "user", content: "turn two" },
                ])
                + "}";
            const rWm2 = await fetch(`${origin}/v1/chat/completions`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-acp-session": wmSid,
                    "x-bili-plugin": "dsh",
                    "x-bili-plugin-turn": "1",
                    "x-bili-pf-count": seq1!,
                },
                body: wmTurn2,
            });
            assert.equal(rWm2.status, 200);
            const seq2 = rWm2.headers.get("x-bili-pf-seq");
            assert.equal(seq2, "4", "OpenAI watermark fastpath Turn 2 hit with preBuf bodyText and advanced x-bili-pf-seq");
        });
    } finally {
        await closeServers([...(proxy?.listening ? [proxy] : []), ...(upstream.listening ? [upstream] : [])], "m3-prebuf");
        _resetStoreForTest();
        _resetPluginStateForTest();
        _resetSessionsForTest();
        rmrf(dir);
    }
});
