import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import biliOpencodePlugin from "../src/agent/opencode.ts";
import { ACP_TOOLS_OPENAI, ABSORB_TOOL_OPENAI } from "../src/compress-tool.ts";
import { fetchManifest, fitNoticeDescription } from "../src/agent/shared.ts";

const EXPECTED_TOOLS = [...ACP_TOOLS_OPENAI.map((t) => t.function.name), ABSORB_TOOL_OPENAI.function.name];

const LONG_PANEL = Array.from({ length: 400 }, (_, i) => `panel line ${String(i + 1).padStart(2, "0")}: ${"x".repeat(38)}`).join("\n");
// ~1.6 KB: above the pre-#8171 cap (1024), below the current one (16384) — must render verbatim.
const MID_PANEL = Array.from({ length: 30 }, (_, i) => `panel line ${String(i + 1).padStart(2, "0")}: ${"x".repeat(38)}`).join("\n");
const LONG_REPORT = Array.from({ length: 200 }, (_, i) => `report line ${String(i + 1).padStart(3, "0")}: ${"y".repeat(38)}`).join("\n");

function startFakeProxyV2(manifestOpenaiTools?: Array<{ name?: string; description?: string; parameters?: unknown; type?: string; function?: { name?: string; description?: string; parameters?: unknown } }>, manifestHeaders?: Record<string, unknown>): Promise<{ origin: string; toolCalls: Array<{ conversationId?: string; tool?: string; args?: unknown; toolCallId?: string; nativeCaller?: boolean }>; compacts: string[]; manifestFetches: number; close: () => Promise<void> }> {
    const toolCalls: Array<{ conversationId?: string; tool?: string; args?: unknown; toolCallId?: string; nativeCaller?: boolean }> = [];
    const compacts: string[] = [];
    let manifestFetches = 0;
    const server = http.createServer((req, res) => {
        const url = req.url ?? "";
        if (url === "/__bili/plugin/tool" && req.method === "POST") {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                const data = JSON.parse(body) as { conversationId?: string; tool?: string; args?: unknown; toolCallId?: string };
                toolCalls.push(data);
                res.writeHead(200, { "content-type": "application/json" });
                if (data.tool === "acp_status") {
                    res.end(JSON.stringify({ ok: true, result: "STATUS-RESULT" }));
                } else if (data.tool === "acp_cache") {
                    const body = data.conversationId === "ses_cache_long" ? LONG_REPORT : "CACHE-REPORT-OK";
                    res.end(JSON.stringify({ ok: true, result: `Web UI: http://127.0.0.1:9/__bili/#/session/${data.conversationId}\n\n${body}` }));
                } else {
                    res.end(JSON.stringify({ ok: false, error: `boom-${data.tool}` }));
                }
            });
            return;
        }
        if (url === "/__bili/plugin/compact" && req.method === "POST") {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                const data = JSON.parse(body) as { conversationId?: string };
                compacts.push(data.conversationId ?? "");
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true }));
            });
            return;
        }
        if ((req.url ?? "").startsWith("/__bili/plugin/status")) {
            if ((req.url ?? "").includes("ses_acp_idle")) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "unknown plugin conversation" }));
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            const sid = (req.url ?? "").match(/conversationId=([^&]+)/)?.[1] ?? "";
            // ses_acp_noweb simulates an older proxy (no webUrl field) for the fallback path.
            const webUrl = sid && sid !== "ses_acp_noweb" ? `http://127.0.0.1:9/__bili/#/session/${sid}` : null;
            const panel = sid === "ses_acp_long" || sid === "ses_acp_noweb"
                ? (webUrl !== null ? `${LONG_PANEL}\nWeb UI: ${webUrl}` : LONG_PANEL)
                : sid === "ses_acp_mid"
                    ? (webUrl !== null ? `${MID_PANEL}\nWeb UI: ${webUrl}` : MID_PANEL)
                    : "ACP-PANEL-OK";
            res.end(JSON.stringify({ ok: true, panel, webUrl }));
            return;
        }
        if ((req.url ?? "") === "/__bili/plugin/manifest") {
            res.writeHead(200, { "content-type": "application/json" });
            manifestFetches += 1;
            const manifest: Record<string, unknown> = { version: "9.9.9-test" };
            if (manifestHeaders !== undefined) manifest.headers = manifestHeaders;
            if (manifestOpenaiTools && manifestOpenaiTools.length > 0) manifest.tools = { openai: manifestOpenaiTools };
            res.end(JSON.stringify(manifest));
            return;
        }
        res.writeHead(404);
        res.end("{}");
    });
    server.listen(0, "127.0.0.1");
    return once(server, "listening").then(() => ({
        origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        toolCalls,
        compacts,
        get manifestFetches() { return manifestFetches; },
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    }));
}

// #7582: the built-in claude-agent provider stores the session under the Claude Code
// subprocess UUID, not the OpenCode ses_… id. This fake proxy models the two lookups:
// `unknownId` (the ses_… id) 404s, `panelId` (the UUID) serves a panel — or, when
// `redirectPanelId` is set, 302s to /redirect-target so a redirect:"manual" read can be
// proven NOT to follow it.
interface ClaudeAgentFakeProxyOptions {
    unknownId?: string;
    panelId?: string;
    panel?: string;
    redirectPanelId?: boolean;
}

function startClaudeAgentFakeProxy(options: ClaudeAgentFakeProxyOptions): Promise<{ origin: string; statusQueries: string[]; toolCalls: Array<{ conversationId?: string; tool?: string }>; redirectTargetHits: number; close: () => Promise<void> }> {
    const statusQueries: string[] = [];
    const toolCalls: Array<{ conversationId?: string; tool?: string }> = [];
    let redirectTargetHits = 0;
    const server = http.createServer((req, res) => {
        const url = req.url ?? "";
        if (url === "/redirect-target") {
            redirectTargetHits++;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, panel: "REDIRECT-TARGET-PANEL" }));
            return;
        }
        if (url.startsWith("/__bili/plugin/status")) {
            const sid = decodeURIComponent(url.match(/conversationId=([^&]*)/)?.[1] ?? "");
            statusQueries.push(sid);
            if (options.redirectPanelId && sid === options.panelId) {
                res.writeHead(302, { location: "/redirect-target" });
                res.end();
                return;
            }
            if (sid === options.panelId) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true, panel: options.panel ?? "CLAUDE-PANEL-OK", webUrl: null }));
                return;
            }
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "unknown plugin conversation" }));
            return;
        }
        if (url === "/__bili/plugin/tool" && req.method === "POST") {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                const data = JSON.parse(body) as { conversationId?: string; tool?: string };
                toolCalls.push(data);
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true, result: "STATUS-RESULT" }));
            });
            return;
        }
        res.writeHead(404);
        res.end("{}");
    });
    server.listen(0, "127.0.0.1");
    return once(server, "listening").then(() => ({
        origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        statusQueries,
        toolCalls,
        get redirectTargetHits() { return redirectTargetHits; },
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    }));
}

interface FakeAddedTool {
    name: string;
    description?: string;
    input: unknown;
    options?: Record<string, unknown>;
    execute: (input: Record<string, unknown>, ctx: { sessionID: string; id?: string }) => Promise<{ content: string }>;
}

interface FakeAddedCommand {
    name: string;
    description?: string;
    execute: (input: Record<string, unknown>) => Promise<void>;
}

function makeFakeCtx(context?: unknown) {
    const eventQueue: Array<{ type?: unknown; data?: Record<string, unknown> }> = [];
    let wake: (() => void) | undefined;
    let closed = false;
    let signal: AbortSignal | undefined;
    const addedTools: FakeAddedTool[] = [];
    const addedCommands: FakeAddedCommand[] = [];
    const syntheticCalls: Array<{ id?: string; sessionID: string; text: string; description?: string; resume?: boolean }> = [];
    const contextHooks = new Map<string, (e: Record<string, unknown>) => void | Promise<void>>();
    let modelRequestCb: ((e: Record<string, unknown>) => void | Promise<void>) | undefined;
    let wsHandshakeCb: ((e: Record<string, unknown>) => void | Promise<void>) | undefined;
    const disposed: number[] = [];
    const contextCalls: Array<{ sessionID: string }> = [];
    const contextFn = context === undefined ? undefined
        : (typeof context === "function" ? (context as (input: { sessionID: string }) => Promise<unknown> | unknown)
            : ((_input: { sessionID: string }) => context));

    const ctx = {
        session: {
            hook: async (name: string, cb: (e: Record<string, unknown>) => void | Promise<void>) => {
                if (name === "http.request") modelRequestCb = cb;
                else if (name === "experimental.ws.handshake") wsHandshakeCb = cb;
                else if (["context", "compaction", "title", "generate"].includes(name)) contextHooks.set(name, cb);
                else assert.fail(`unexpected hook ${name}`);
                return { dispose: () => { disposed.push(1); } };
            },
            synthetic: async (input: { id?: string; sessionID: string; text: string; description?: string; resume?: boolean }) => {
                syntheticCalls.push(input);
                return {};
            },
            ...(contextFn ? {
                context: async (input: { sessionID: string }) => {
                    contextCalls.push(input);
                    return contextFn(input);
                },
            } : {}),
        },
        tool: {
            transform: async (cb: (editor: { add: (t: FakeAddedTool) => void }) => void) => {
                cb({ add: (t) => addedTools.push(t) });
                return { dispose: () => { disposed.push(2); } };
            },
        },
        command: {
            transform: async (cb: (editor: { add: (c: FakeAddedCommand) => void }) => void) => {
                cb({ add: (c) => addedCommands.push(c) });
                return { dispose: () => { disposed.push(3); } };
            },
        },
        event: {
            subscribe: (opts?: { signal?: AbortSignal }) => {
                signal = opts?.signal;
                signal?.addEventListener("abort", () => { closed = true; wake?.(); }, { once: true });
                return {
                    [Symbol.asyncIterator]: (): AsyncIterator<{ type?: unknown; data?: Record<string, unknown> }> => ({
                        next: async () => {
                            while (eventQueue.length === 0 && !closed && !signal?.aborted) {
                                await new Promise<void>((r) => (wake = r));
                            }
                            wake = undefined;
                            const v = eventQueue.shift();
                            return v === undefined ? { done: true as const, value: undefined } : { done: false as const, value: v };
                        },
                    }),
                };
            },
        },
        catalog: {
            model: {
                list: async () => ({ data: [{ providerID: "qwen", id: "m1", limit: { context: 262144 } }] }),
            },
        },
    };

    return {
        ctx,
        contextHooks,
        fireModelRequest: async (opts: { sessionID?: unknown; baseURL?: unknown; model?: unknown; headers?: Record<string, string> }) => {
            const store: Record<string, string> = {};
            await modelRequestCb!({
                sessionID: opts.sessionID,
                model: opts.model,
                request: {
                    url: opts.baseURL,
                    headers: { set: (k: string, v: string) => { store[k] = v; } },
                },
            });
            return { headers: store };
        },
        pushEvent: (evt: { type?: unknown; data?: Record<string, unknown> }) => { eventQueue.push(evt); wake?.(); },
        fireWsHandshake: async (event: Record<string, unknown>) => {
            await wsHandshakeCb!(event);
            return event;
        },
        get addedTools() { return addedTools; },
        get addedCommands() { return addedCommands; },
        get syntheticCalls() { return syntheticCalls; },
        get contextCalls() { return contextCalls; },
        get disposed() { return disposed; },
    };
}

async function until(cond: () => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
        if (Date.now() > deadline) throw new Error("condition not met in time");
        await new Promise((r) => setTimeout(r, 10));
    }
}

function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
    const saved = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(vars)) {
        saved.set(k, process.env[k]);
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    return Promise.resolve(fn()).finally(() => {
        for (const [k, v] of saved) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
}

test("v2 reports: outgoing hooks exclude only generated report IDs, including after restart", async () => {
    const fake = makeFakeCtx();
    const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
    let report: (typeof fake.syntheticCalls)[number];
    try {
        await fake.addedCommands.find((c) => c.name === "acp")!.execute({ sessionID: "ses_report" });
        report = fake.syntheticCalls[0];
        assert.match(report.id!, /^msg_bili_report_[0-9a-f]{32}$/);
    } finally {
        cleanup();
    }
    const restarted = makeFakeCtx();
    const stop = await biliOpencodePlugin.setup(restarted.ctx as never);
    try {
        for (const name of ["context", "compaction", "title", "generate"]) {
            const retained = [
                { id: "msg_user", role: "user", content: [{ type: "text", text: report.text }] },
                { role: "user", content: [{ type: "text", text: report.text }] },
                { id: report.id, role: "assistant", content: [] },
                { id: "msg_bili_report_invalid", role: "user", content: [] },
            ];
            const history = [{ id: report.id, role: "user", content: [{ type: "text", text: report.text }] }, ...retained];
            const event = { sessionID: "ses_report", messages: [...history] };
            await restarted.contextHooks.get(name)!(event);
            assert.deepEqual(event.messages, retained, name);
            assert.equal(history.length, 5, "persisted history is unchanged");
        }
    } finally {
        stop();
    }
});

for (const name of ["context", "compaction", "title", "generate"]) {
    test(`v2 reports: ${name} filters long histories in place without an argument limit`, async () => {
        const fake = makeFakeCtx();
        const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
        try {
            const reportId = `msg_bili_report_${"a".repeat(32)}`;
            const kept = Array.from({ length: 250_000 }, (_, i) => ({
                id: `msg_${i}`, role: i % 2 === 0 ? "user" : "assistant", content: [],
            }));
            kept[1] = { id: reportId, role: "assistant", content: [] };
            const report = { id: reportId, role: "user", content: [] };
            const messages = [report, ...kept.slice(0, 125_000), report, ...kept.slice(125_000), report];
            const event = { sessionID: "ses_long_report", messages };
            await fake.contextHooks.get(name)!(event);
            assert.strictEqual(event.messages, messages);
            assert.deepStrictEqual(messages, kept);
            assert.strictEqual(messages[0], kept[0]);
            assert.strictEqual(messages.at(-1), kept.at(-1));
        } finally {
            cleanup();
        }
    });
}

test("v2 reports: unsupported context hooks retain the inert body", async () => {
    const fake = makeFakeCtx();
    const hook = fake.ctx.session.hook;
    fake.ctx.session.hook = async (name, cb) => {
        if (name === "context") throw new Error("unsupported hook");
        return hook(name, cb);
    };
    const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
    try {
        await fake.addedCommands.find((c) => c.name === "acp")!.execute({ sessionID: "ses_old" });
        assert.match(fake.syntheticCalls[0].text, /not an instruction/);
        assert.equal(fake.syntheticCalls[0].id, undefined);
    } finally {
        cleanup();
    }
});

test("object export: .id/.setup for V2 and .server for V1 >= 1.18.29", () => {
    assert.equal(typeof biliOpencodePlugin, "object");
    assert.ok(biliOpencodePlugin !== null);
    assert.equal(biliOpencodePlugin.id, "billion-context-opencode");
    assert.equal(typeof biliOpencodePlugin.setup, "function");
    assert.equal(typeof biliOpencodePlugin.server, "function");
});

test("v2 setup: registers the bundled bili tools synchronously with exact schema parity", async () => {
    const fake = makeFakeCtx();
    // #9882: knob OFF pins the legacy path (the channel default is exercised
    // by the dedicated #9882 tests below).
    await withEnv({ BILLION_CONTEXT_PROXY: undefined, BILLION_CONTEXT_PLUGIN: undefined, BILI_PLUGIN_COMPRESSION_PROXY: "0" }, async () => {
        const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
        try {
            assert.deepEqual(fake.addedTools.map((t) => t.name), EXPECTED_TOOLS);
            for (const t of fake.addedTools) {
                assert.equal(t.options?.codemode, false);
                assert.equal(t.options?.permission, "allow");
            }
            const compressSrc = [...ACP_TOOLS_OPENAI, ABSORB_TOOL_OPENAI].find((t) => t.function.name === "compress")!;
            assert.deepEqual(fake.addedTools.find((t) => t.name === "compress")!.input, compressSrc.function.parameters);
        } finally {
            cleanup();
        }
    });
});

test("v2 setup: inert without proxy detection (tools present but no headers, no forwarding)", async () => {
    const fake = makeFakeCtx();
    // #9882: knob OFF — the legacy inert behavior this test pins.
    await withEnv({ BILLION_CONTEXT_PROXY: undefined, BILLION_CONTEXT_PLUGIN: undefined, BILI_PLUGIN_COMPRESSION_PROXY: "0" }, async () => {
        const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
        try {
            const res = await fake.fireModelRequest({ sessionID: "s1", baseURL: "http://upstream.example/v1" });
            assert.deepEqual(res.headers, {});
            const out = await fake.addedTools[0].execute({}, { sessionID: "s1" });
            assert.match(out.content, /no proxy detected/);
        } finally {
            cleanup();
            assert.ok(fake.disposed.includes(1) && fake.disposed.includes(2));
        }
    });
});

test("v2 setup: inert-safe when the host exposes none of the V2 seams", async () => {
    const cleanup = await biliOpencodePlugin.setup({} as never);
    assert.equal(typeof cleanup, "function");
    cleanup();
});

test("v2 setup: kill switch stays inert even with /bili/ URL + proxy env", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: "0" }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const res = await fake.fireModelRequest({ sessionID: "s1", baseURL: `${proxy.origin}/bili/http://upstream.example/v1` });
                assert.deepEqual(res.headers, {});
                const out = await fake.addedTools.find((t) => t.name === "compress")!.execute({ content: [] }, { sessionID: "s1" });
                assert.match(out.content, /disabled \(BILLION_CONTEXT_PLUGIN=0\)/);
                assert.equal(proxy.toolCalls.length, 0);
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("#7478: v2 tool executor forwards the host's tool-call id (ctx.id) and omits it when the host passes none", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const compress = fake.addedTools.find((t) => t.name === "compress")!;
                // opencode 2.x hands execute `{ sessionID, agent, messageID, id, progress }`;
                // `id` is the model stream's tool-call id (what the host resends as tool_calls[].id).
                await compress.execute({ content: "m00001–m00002 topic\nsummary" }, { sessionID: "ses_v2_id", id: "call_v2_1" });
                await compress.execute({ content: "m00003–m00004 topic\nsummary" }, { sessionID: "ses_v2_id" });
                // direction 1: the host's id arrives on the wire
                assert.equal(proxy.toolCalls.at(-2)?.toolCallId, "call_v2_1");
                assert.equal(proxy.toolCalls.at(-2)?.conversationId, "ses_v2_id");
                assert.equal(proxy.toolCalls.at(-2)?.tool, "compress");
                assert.equal(proxy.toolCalls.at(-2)?.nativeCaller, true);
                // direction 2: no id in the ctx → no toolCallId key (no empty-string noise)
                assert.equal(proxy.toolCalls.at(-1)?.tool, "compress");
                assert.equal("toolCallId" in (proxy.toolCalls.at(-1) ?? {}), false);
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("v2 setup: activates from /bili/ baseURL on round 1, stamps headers, forwards tools", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: undefined, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const r1 = await fake.fireModelRequest({
                    sessionID: "ses_v2_1",
                    baseURL: `${proxy.origin}/bili/http://upstream.example/v1`,
                    model: { providerID: "qwen", id: "m1" },
                });
                assert.equal(r1.headers["x-bili-plugin"], "opencode");
                assert.equal(r1.headers["x-bili-plugin-conversation"], "ses_v2_1");
                // #9882: the delegation stamp rides every request (knob ON);
                // this fake proxy does NOT advertise the channel, so the
                // probe falls back to legacy registration below.
                assert.equal(r1.headers["x-bili-plugin-compression"], "proxy");
                // window header needs the async catalog fetch — lands from round 2
                const r2 = await fake.fireModelRequest({
                    sessionID: "ses_v2_1",
                    baseURL: `${proxy.origin}/bili/http://upstream.example/v1`,
                    model: { providerID: "qwen", id: "m1" },
                });
                await until(() => r2.headers["x-bili-plugin-context-window"] === "262144");
                // #9882: legacy verdict — the channel probe resolved on round 1
                // and registered the static toolset asynchronously.
                await until(() => fake.addedTools.length > 0);

                const out = await fake.addedTools.find((t) => t.name === "compress")!.execute({ content: [] }, { sessionID: "ses_v2_1" });
                assert.match(out.content, /boom-compress/);
                assert.equal(proxy.toolCalls.at(-1)?.conversationId, "ses_v2_1");
                assert.equal(proxy.toolCalls.at(-1)?.tool, "compress");

                // Panel-first: acp_status returns the status panel when the
                // proxy serves one for this conversation (ses_other gets the
                // generic "ACP-PANEL-OK"), and falls back to the forwarded
                // kernel tool when the status endpoint 404s (ses_acp_idle).
                const panelOut = await fake.addedTools.find((t) => t.name === "acp_status")!.execute({}, { sessionID: "ses_other" });
                assert.equal(panelOut.content, "ACP-PANEL-OK");
                const statusOut = await fake.addedTools.find((t) => t.name === "acp_status")!.execute({}, { sessionID: "ses_acp_idle" });
                assert.equal(statusOut.content, "STATUS-RESULT");
                assert.equal(proxy.toolCalls.at(-1)?.tool, "acp_status");
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("#9882: channel advertised (env base) — nothing registered locally, every request carries the delegation stamp", async () => {
    const proxy = await startFakeProxyV2(undefined, { compression: "x-bili-plugin-compression" });
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined, BILI_PLUGIN_COMPRESSION_PROXY: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                // The setup-time probe saw the advertisement: no local tool.
                assert.deepEqual(fake.addedTools, [], "channel verdict registers nothing locally");
                const res = await fake.fireModelRequest({ sessionID: "ses_ch_1", baseURL: "http://real-upstream.example/v1" });
                assert.equal(res.headers["x-bili-plugin"], "opencode");
                assert.equal(res.headers["x-bili-plugin-conversation"], "ses_ch_1");
                assert.equal(res.headers["x-bili-plugin-compression"], "proxy");
                // Second session: verdict is process-wide, still nothing local.
                const res2 = await fake.fireModelRequest({ sessionID: "ses_ch_2", baseURL: "http://real-upstream.example/v1" });
                assert.equal(res2.headers["x-bili-plugin-compression"], "proxy");
                assert.deepEqual(fake.addedTools, []);
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("#9882: channel resolved from /bili/ baseURL on round 1 — probe lands, nothing registered", async () => {
    const proxy = await startFakeProxyV2(undefined, { compression: "x-bili-plugin-compression" });
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: undefined, BILLION_CONTEXT_PLUGIN: undefined, BILI_PLUGIN_COMPRESSION_PROXY: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                // No base at setup → the probe runs on the first routed request.
                assert.deepEqual(fake.addedTools, []);
                const r1 = await fake.fireModelRequest({
                    sessionID: "ses_ch_url",
                    baseURL: `${proxy.origin}/bili/http://upstream.example/v1`,
                    model: { providerID: "qwen", id: "m1" },
                });
                assert.equal(r1.headers["x-bili-plugin-compression"], "proxy");
                await until(() => proxy.manifestFetches >= 1);
                // Let the probe's .then settle, then assert the channel verdict
                // left nothing behind (a legacy verdict would have registered).
                await new Promise((r) => setTimeout(r, 50));
                assert.deepEqual(fake.addedTools, []);
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("v2 setup: env-based activation without /bili/ URL", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const res = await fake.fireModelRequest({ sessionID: "s2", baseURL: "http://real-upstream.example/v1" });
                assert.equal(res.headers["x-bili-plugin"], "opencode");
                assert.equal(res.headers["x-bili-plugin-conversation"], "s2");
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("#7582: acp_status resolves the claude-agent subprocess UUID for the panel read", async () => {
    const proxy = await startClaudeAgentFakeProxy({ unknownId: "ses_claude", panelId: "claude-uuid-123" });
    const fake = makeFakeCtx([
        { id: "msg_1", type: "assistant", content: [
            { type: "text", text: "hello" },
            { type: "text", text: "world", native: { sessionID: "claude-uuid-123", messageID: "msg-uuid-1" } },
        ] },
    ]);
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const out = await fake.addedTools.find((t) => t.name === "acp_status")!.execute({}, { sessionID: "ses_claude" });
                assert.equal(out.content, "CLAUDE-PANEL-OK");
                // the ses_… lookup 404s first, then the UUID lookup serves the panel
                assert.deepEqual(proxy.statusQueries, ["ses_claude", "claude-uuid-123"]);
                // the panel succeeded — no forwardTool fallback
                assert.equal(proxy.toolCalls.length, 0);
                // the context API was consulted exactly once, for the OpenCode id
                assert.deepEqual(fake.contextCalls, [{ sessionID: "ses_claude" }]);
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("#7582: acp_status degrades to the forwardTool fallback when no part carries the UUID", async () => {
    const proxy = await startClaudeAgentFakeProxy({ unknownId: "ses_claude", panelId: "claude-uuid-123" });
    const fake = makeFakeCtx([
        { id: "msg_1", type: "assistant", content: [
            { type: "text", text: "hello" },
        ] },
    ]);
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const out = await fake.addedTools.find((t) => t.name === "acp_status")!.execute({}, { sessionID: "ses_claude" });
                // no UUID resolved → the forwardTool fallback runs (the fake proxy serves STATUS-RESULT)
                assert.equal(out.content, "STATUS-RESULT");
                // only the ses_… lookup happened — no UUID query
                assert.deepEqual(proxy.statusQueries, ["ses_claude"]);
                assert.equal(proxy.toolCalls.at(-1)?.conversationId, "ses_claude");
                assert.equal(proxy.toolCalls.at(-1)?.tool, "acp_status");
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("#7582: acp_status does not resolve the UUID against a non-loopback proxy", async () => {
    // .invalid is RFC 2606-reserved (never resolves) — the fetch fails fast; the point
    // is that the context API is never consulted when the proxy base is not loopback.
    const fake = makeFakeCtx([
        { id: "msg_1", type: "assistant", content: [
            { type: "text", text: "hello", native: { sessionID: "claude-uuid-123", messageID: "msg-uuid-1" } },
        ] },
    ]);
    await withEnv({ BILLION_CONTEXT_PROXY: "http://nonloopback.invalid:8787", BILLION_CONTEXT_PLUGIN: undefined }, async () => {
        const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
        try {
            await fake.addedTools.find((t) => t.name === "acp_status")!.execute({}, { sessionID: "ses_claude" });
        } finally {
            cleanup();
        }
    });
    assert.equal(fake.contextCalls.length, 0, "the UUID resolution is loopback-gated");
});

test("#7582: acp_status UUID lookup does not follow redirects (redirect: manual)", async () => {
    const proxy = await startClaudeAgentFakeProxy({ unknownId: "ses_claude", panelId: "claude-uuid-123", redirectPanelId: true });
    const fake = makeFakeCtx([
        { id: "msg_1", type: "assistant", content: [
            { type: "text", text: "hello", native: { sessionID: "claude-uuid-123", messageID: "msg-uuid-1" } },
        ] },
    ]);
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const out = await fake.addedTools.find((t) => t.name === "acp_status")!.execute({}, { sessionID: "ses_claude" });
                // the UUID lookup 302s; redirect:"manual" does not follow it, so the panel
                // read yields nothing and the fix falls through to the forwardTool fallback.
                assert.equal(out.content, "STATUS-RESULT");
                assert.equal(proxy.redirectTargetHits, 0, "the redirect target must never be hit");
                assert.deepEqual(proxy.statusQueries, ["ses_claude", "claude-uuid-123"]);
                assert.equal(proxy.toolCalls.at(-1)?.tool, "acp_status");
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("v2 setup: session.compaction.ended reports boundary to proxy archive", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                await fake.fireModelRequest({ sessionID: "s3", baseURL: "http://u.example/v1", headers: {} });
                fake.pushEvent({ type: "session.compaction.ended", data: { sessionID: "s3", reason: "manual" } });
                fake.pushEvent({ type: "session.created", data: { info: { id: "nope" } } });
                await until(() => proxy.compacts.includes("s3"));
                assert.deepEqual(proxy.compacts, ["s3"]);
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("v2 setup: cleanup aborts event subscription and disposes registrations", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            await fake.fireModelRequest({ sessionID: "s4", baseURL: "http://u.example/v1", headers: {} });
            cleanup();
            assert.ok(fake.disposed.includes(1), "model.request hook registration disposed");
            assert.ok(fake.disposed.includes(2), "tool transform registration disposed");
        });
    } finally {
        await proxy.close();
    }
});

test("v2 setup: /acp command registered and renders proxy status panel via synthetic", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const acp = fake.addedCommands.find((c) => c.name === "acp");
                assert.ok(acp, "/acp command registered");
                assert.equal(typeof acp!.execute, "function");
                await acp!.execute({ sessionID: "ses_acp_1" });
                await until(() => fake.syntheticCalls.length === 1);
                assert.equal(fake.syntheticCalls[0].sessionID, "ses_acp_1");
                assert.match(fake.syntheticCalls[0].description!, /ACP-PANEL-OK/);
                assert.equal(fake.syntheticCalls[0].text, "```text\nACP-PANEL-OK\n```");
                assert.match(fake.syntheticCalls[0].id!, /^msg_bili_report_[0-9a-f]{32}$/);
                assert.equal(fake.syntheticCalls[0].resume, false);
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("v2 setup: /acp reports no proxy detected via synthetic when no proxy", async () => {
    const fake = makeFakeCtx();
    await withEnv({ BILLION_CONTEXT_PROXY: undefined, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
        const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
        try {
            const acp = fake.addedCommands.find((c) => c.name === "acp")!;
            await acp.execute({ sessionID: "s_nopx" });
            await until(() => fake.syntheticCalls.length === 1);
            assert.match(fake.syntheticCalls[0].description!, /no proxy detected/);
            assert.match(fake.syntheticCalls[0].text, /no proxy detected/);
            assert.equal(fake.syntheticCalls[0].resume, false);
        } finally {
            cleanup();
        }
    });
});

test("v2 setup: first /acp before any model request shows the idle notice (proxy 404s the conversation)", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const acp = fake.addedCommands.find((c) => c.name === "acp")!;
                await acp.execute({ sessionID: "ses_acp_idle" });
                await until(() => fake.syntheticCalls.length === 1);
                assert.match(fake.syntheticCalls[0].description!, /billion-context@9\.9\.9-test \u2014 proxy connected via http:\/\/127\.0\.0\.1:\d+, no ACP session yet/);
                assert.match(fake.syntheticCalls[0].text, /no ACP session yet/);
                assert.equal(fake.syntheticCalls[0].resume, false);
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});


test("v2 setup: /acp long panels lead with the Web UI link and keep whole leading lines (#1602)", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const acp = fake.addedCommands.find((c) => c.name === "acp")!;
                await acp.execute({ sessionID: "ses_acp_long" });
                await until(() => fake.syntheticCalls.length === 1);
                const desc = fake.syntheticCalls[0].description ?? "";
                assert.ok(desc.length > 0 && desc.length <= 16384, `notice fits the 16 KiB visible cap (${desc.length})`);
                const webLine = "Web UI: http://127.0.0.1:9/__bili/#/session/ses_acp_long";
                assert.ok(desc.startsWith(`${webLine}\n`), "Web UI deep link is the first line");
                assert.equal(desc.match(/^Web UI: .+$/gm)!.length, 1, "link appears exactly once (deduped out of the panel body)");
                const markerIdx = desc.indexOf("\n\n[panel truncated] ");
                assert.ok(markerIdx > 0, "truncation marker present");
                const lines = LONG_PANEL.split("\n");
                const keptLines = desc.slice(0, markerIdx).split("\n");
                assert.ok(keptLines.length >= 2 && keptLines.length - 1 < lines.length, "keeps a proper subset of leading panel lines after the link");
                for (let i = 1; i < keptLines.length; i++) assert.equal(keptLines[i], lines[i - 1], `kept panel line ${i - 1} is verbatim`);
                const m = desc.match(/\[panel truncated\] (\d+) more lines?$/);
                assert.ok(m, "marker carries the dropped count");
                assert.equal(Number(m![1]), lines.length - (keptLines.length - 1), "dropped count is exact");
                assert.ok(fake.syntheticCalls[0].text.length > desc.length);
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("v2 setup: /acp short panels render verbatim (#1602)", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const acp = fake.addedCommands.find((c) => c.name === "acp")!;
                await acp.execute({ sessionID: "ses_acp_1" });
                await until(() => fake.syntheticCalls.length === 1);
                assert.equal(fake.syntheticCalls[0].description, "ACP-PANEL-OK");
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("v2 setup: /acp panels over the old 1 KB cap render verbatim on stable 2.4.x (#8171)", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const acp = fake.addedCommands.find((c) => c.name === "acp")!;
                await acp.execute({ sessionID: "ses_acp_mid" });
                await until(() => fake.syntheticCalls.length === 1);
                const desc = fake.syntheticCalls[0].description ?? "";
                assert.equal(desc, `${MID_PANEL}\nWeb UI: http://127.0.0.1:9/__bili/#/session/ses_acp_mid`, "1.6 KB panel is under the 16 KiB cap and renders verbatim");
                assert.ok(!desc.includes("[panel truncated]"), "no truncation marker under the cap");
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("v2 setup: /acp without a webUrl (older proxy) truncates plainly and still renders (#1602)", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const acp = fake.addedCommands.find((c) => c.name === "acp")!;
                await acp.execute({ sessionID: "ses_acp_noweb" });
                await until(() => fake.syntheticCalls.length === 1);
                const desc = fake.syntheticCalls[0].description ?? "";
                assert.ok(desc.length > 0 && desc.length <= 16384, `notice fits the 16 KiB visible cap (${desc.length})`);
                assert.ok(!/^Web UI: /m.test(desc), "no fabricated link when the proxy sent none");
                assert.match(desc, /\[panel truncated\] \d+ more lines$/);
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("v2 /acp: host omits sessionID → warn once, render nothing (never an empty-id synthetic)", async () => {
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg?: unknown) => { warns.push(String(msg)); };
    try {
        for (const plugin of ["0", undefined]) {
            const f = makeFakeCtx();
            await withEnv({ BILLION_CONTEXT_PROXY: undefined, BILLION_CONTEXT_PLUGIN: plugin }, async () => {
                const cleanup = await biliOpencodePlugin.setup(f.ctx as never);
                try {
                    const acp = f.addedCommands.find((c) => c.name === "acp")!;
                    await acp.execute({});
                    await new Promise((r) => setTimeout(r, 20));
                    assert.equal(f.syntheticCalls.length, 0, `no synthetic for missing sessionID (BILLION_CONTEXT_PLUGIN=${String(plugin)})`);
                } finally {
                    cleanup();
                }
            });
        }
        assert.equal(warns.filter((w) => w.includes("sessionID")).length, 2, "one warning per no-sessionID invocation");
    } finally {
        console.warn = origWarn;
    }
});

test("v2 /acp: disabled + valid session still renders the 'disabled' notice", async () => {
    const fake = makeFakeCtx();
    await withEnv({ BILLION_CONTEXT_PROXY: undefined, BILLION_CONTEXT_PLUGIN: "0" }, async () => {
        const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
        try {
            const acp = fake.addedCommands.find((c) => c.name === "acp")!;
            await acp.execute({ sessionID: "ses_dis" });
            await until(() => fake.syntheticCalls.length === 1);
            assert.match(fake.syntheticCalls[0].description!, /disabled/);
            assert.equal(fake.syntheticCalls[0].sessionID, "ses_dis");
        } finally {
            cleanup();
        }
    });
});

test("v2 setup: /acp-cache registered and renders the cache report via synthetic (#1146)", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const cache = fake.addedCommands.find((c) => c.name === "acp-cache");
                assert.ok(cache, "/acp-cache command registered");
                await cache!.execute({ sessionID: "ses_cache_1" });
                await until(() => fake.syntheticCalls.length === 1);
                assert.equal(fake.syntheticCalls[0].sessionID, "ses_cache_1");
                assert.match(fake.syntheticCalls[0].description!, /CACHE-REPORT-OK/);
                assert.match(fake.syntheticCalls[0].text, /CACHE-REPORT-OK/);
                assert.equal(fake.syntheticCalls[0].resume, false);
                // #2072: host-native callers stamp their machine-minted id — the wire body carries the flag.
                assert.deepEqual(proxy.toolCalls, [{ conversationId: "ses_cache_1", tool: "acp_cache", args: {}, nativeCaller: true }]);
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("v2 /acp-cache: full flag maps to detail=full; long reports keep the leading link + whole lines (#1146, #1602)", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const cache = fake.addedCommands.find((c) => c.name === "acp-cache")!;
                await cache.execute({ sessionID: "ses_cache_full", arguments: "full" });
                await until(() => fake.syntheticCalls.length === 1);
                assert.match(fake.syntheticCalls[0].description!, /CACHE-REPORT-OK/);
                assert.deepEqual(proxy.toolCalls.at(-1), { conversationId: "ses_cache_full", tool: "acp_cache", args: { detail: "full" }, nativeCaller: true });

                await cache.execute({ sessionID: "ses_cache_long" });
                await until(() => fake.syntheticCalls.length === 2);
                const desc = fake.syntheticCalls[1].description ?? "";
                assert.ok(desc.length > 0 && desc.length <= 8192, `report cap holds (${desc.length})`);
                const webLine = "Web UI: http://127.0.0.1:9/__bili/#/session/ses_cache_long";
                assert.ok(desc.startsWith(`${webLine}\n`), "the report's leading Web UI link survives truncation");
                const markerIdx = desc.indexOf("\n\n[report truncated] ");
                assert.ok(markerIdx > 0, "truncation marker present");
                const lines = `${webLine}\n\n${LONG_REPORT}`.split("\n");
                const keptLines = desc.slice(0, markerIdx).split("\n");
                assert.ok(keptLines.length >= 2 && keptLines.length < lines.length, "keeps a proper subset of leading lines");
                keptLines.forEach((l, i) => assert.equal(l, lines[i], `kept line ${i} is verbatim`));
                const m = desc.match(/\[report truncated\] (\d+) more lines?$/);
                assert.ok(m, "marker carries the dropped count");
                assert.equal(Number(m![1]), lines.length - keptLines.length, "dropped count is exact");
            } finally {
                cleanup();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("v2 /acp-cache: missing sessionID warns and renders nothing (#1146)", async () => {
    const proxy = await startFakeProxyV2();
    const fake = makeFakeCtx();
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg?: unknown) => { warns.push(String(msg)); };
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const cache = fake.addedCommands.find((c) => c.name === "acp-cache")!;
                await cache.execute({});
                await new Promise((r) => setTimeout(r, 20));
                assert.equal(fake.syntheticCalls.length, 0);
            } finally {
                cleanup();
            }
        });
        assert.ok(warns.some((w) => w.includes("/acp-cache") && w.includes("sessionID")));
    } finally {
        console.warn = origWarn;
        await proxy.close();
    }
});

test("v2 /acp-cache: disabled plugin and no-proxy diagnostics render via synthetic (#1146)", async () => {
    for (const env of [
        { BILLION_CONTEXT_PROXY: undefined, BILLION_CONTEXT_PLUGIN: "0" },
        { BILLION_CONTEXT_PROXY: undefined, BILLION_CONTEXT_PLUGIN: undefined },
    ] as Array<Record<string, string | undefined>>) {
        const fake = makeFakeCtx();
        await withEnv(env, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const cache = fake.addedCommands.find((c) => c.name === "acp-cache")!;
                await cache.execute({ sessionID: "s_diag" });
                await until(() => fake.syntheticCalls.length === 1);
                if (env.BILLION_CONTEXT_PLUGIN === "0") assert.match(fake.syntheticCalls[0].description!, /disabled/);
                else assert.match(fake.syntheticCalls[0].description!, /no proxy detected/);
            } finally {
                cleanup();
            }
        });
    }
});

test("v2 /acp: surfaces status.error when the proxy returns no panel", async () => {
    const server = http.createServer((req, res) => {
        if ((req.url ?? "").startsWith("/__bili/plugin/status")) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, error: "backend-busy" }));
            return;
        }
        res.writeHead(404);
        res.end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                const acp = fake.addedCommands.find((c) => c.name === "acp")!;
                await acp.execute({ sessionID: "ses_err" });
                await until(() => fake.syntheticCalls.length === 1);
                assert.match(fake.syntheticCalls[0].description!, /no status panel/);
                assert.match(fake.syntheticCalls[0].description!, /backend-busy/);
            } finally {
                cleanup();
            }
        });
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("v2 /acp: a throwing command editor degrades to no-/acp without killing setup", async () => {
    const fake = makeFakeCtx();
    const ctxObj = fake.ctx as unknown as { command?: unknown };
    ctxObj.command = {
        transform: async (cb: (editor: { add: (c: unknown) => void }) => void) => {
            cb({ add: () => { throw new Error("command editor has no add"); } });
            return { dispose: () => {} };
        },
    };
    // #2831: the registration-unavailable degradation moved from console.warn to bili.log.
    const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-oc-v2-acp-state-"));
    const termLines: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg?: unknown) => { termLines.push(String(msg)); };
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: undefined, BILLION_CONTEXT_PLUGIN: undefined, XDG_STATE_HOME: stateHome }, async () => {
            const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
            try {
                assert.ok(typeof cleanup === "function", "setup resolved despite the command editor throwing");
            } finally {
                cleanup();
            }
        });
        const logFile = path.join(stateHome, "billion-context", "bili.log");
        const mine = (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "")
            .split("\n")
            .filter((l) => l.length > 0 && l.includes("/acp command registration unavailable"));
        assert.ok(mine.length >= 1, `degradation logged in bili.log, got: ${JSON.stringify(mine)}`);
        assert.equal(termLines.filter((w) => w.includes("/acp")).length, 0, "#2831: must not reach the terminal surface");
    } finally {
        console.warn = origWarn;
        fs.rmSync(stateHome, { recursive: true, force: true });
    }
});

test("fetchManifest openai format parses nested (served) and flat entries", async () => {
    const NESTED_PARAMS = { type: "object", properties: { content: { type: "array" } }, required: ["content"] };
    const FLAT_PARAMS = { type: "object", properties: {} };
    // Production serves tools.openai NESTED ({type:"function", function:{…}}); a
    // flat entry must parse too so either manifest layout works (#2656).
    const MANIFEST_OPENAI = [
        { type: "function", function: { name: "compress", description: "Compress a range", parameters: NESTED_PARAMS } },
        { name: "acp_status", description: "Context status", parameters: FLAT_PARAMS },
    ];
    const server = http.createServer((req, res) => {
        if ((req.url ?? "") === "/__bili/plugin/manifest" && req.method === "GET") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, protocolVersion: 1, version: "99.0.0-test", tools: { openai: MANIFEST_OPENAI } }));
            return;
        }
        res.writeHead(404);
        res.end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
        const tools = await fetchManifest(origin, "openai");
        assert.deepEqual(tools.map((t) => t.name), ["compress", "acp_status"]);
        assert.deepEqual(tools[0].inputSchema, NESTED_PARAMS);
        assert.equal(tools[0].description, "Compress a range");
        assert.deepEqual(tools[1].inputSchema, FLAT_PARAMS);
        const anthropic = await fetchManifest(origin, "anthropic").catch((e) => e);
        assert.ok(anthropic instanceof Error, "fake serves no anthropic tools — format must not cross-contaminate");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});


import { createOpencodeV2Setup } from "../src/agent/opencode-v2.ts";

function startRegisterProxy(failFirst = 0): Promise<{ origin: string; registers: Array<{ conversationId?: string; agent?: string; identity?: boolean; parentConversationId?: string }>; close: () => Promise<void> }> {
    const registers: Array<{ conversationId?: string; agent?: string; identity?: boolean; parentConversationId?: string }> = [];
    let failuresLeft = failFirst;
    const server = http.createServer((req, res) => {
        if ((req.url ?? "") === "/__bili/plugin/register" && req.method === "POST") {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                registers.push(JSON.parse(body));
                if (failuresLeft > 0) {
                    failuresLeft--;
                    res.writeHead(500);
                    res.end("{}");
                } else {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ ok: true }));
                }
            });
            return;
        }
        res.writeHead(404);
        res.end("{}");
    });
    server.listen(0, "127.0.0.1");
    return new Promise((resolve) => {
        server.once("listening", () => {
            const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            resolve({ origin, registers, close: () => new Promise<void>((r) => server.close(() => r())) });
        });
    });
}

test("#1362: V2 child session links its parent via session.created + first request", async () => {
    const reg = await startRegisterProxy();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: reg.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await createOpencodeV2Setup({})(fake.ctx as never);
            try {
                fake.pushEvent({ type: "session.created", data: { sessionID: "ses_c", parentID: "ses_p" } });
                await new Promise((r) => setTimeout(r, 20));
                const r1 = await fake.fireModelRequest({ sessionID: "ses_c", baseURL: "http://upstream.example/v1" });
                assert.equal(r1.headers["x-bili-plugin-conversation"], "ses_c");
                await until(() => reg.registers.length >= 1);
                assert.deepEqual(reg.registers[0], { conversationId: "ses_c", agent: "opencode", identity: true, parentConversationId: "ses_p" });
                await fake.fireModelRequest({ sessionID: "ses_c", baseURL: "http://upstream.example/v1" });
                await new Promise((r) => setTimeout(r, 50));
                assert.equal(reg.registers.length, 1, "derived sid registered exactly once");
            } finally {
                cleanup();
            }
        });
    } finally {
        await reg.close();
    }
});

test("#1362: V2 root sessions (no parentID) send no register", async () => {
    const reg = await startRegisterProxy();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: reg.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await createOpencodeV2Setup({})(fake.ctx as never);
            try {
                fake.pushEvent({ type: "session.created", data: { sessionID: "ses_root" } });
                await new Promise((r) => setTimeout(r, 20));
                await fake.fireModelRequest({ sessionID: "ses_root", baseURL: "http://upstream.example/v1" });
                await fake.fireModelRequest({ sessionID: "ses_root", baseURL: "http://upstream.example/v1" });
                await new Promise((r) => setTimeout(r, 80));
                assert.deepEqual(reg.registers, []);
            } finally {
                cleanup();
            }
        });
    } finally {
        await reg.close();
    }
});

test("#1362: V2 self-parent is filtered at ingest", async () => {
    const reg = await startRegisterProxy();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: reg.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await createOpencodeV2Setup({})(fake.ctx as never);
            try {
                fake.pushEvent({ type: "session.created", data: { sessionID: "ses_s", parentID: "ses_s" } });
                await new Promise((r) => setTimeout(r, 20));
                await fake.fireModelRequest({ sessionID: "ses_s", baseURL: "http://upstream.example/v1" });
                await fake.fireModelRequest({ sessionID: "ses_s", baseURL: "http://upstream.example/v1" });
                await new Promise((r) => setTimeout(r, 80));
                assert.deepEqual(reg.registers, []);
            } finally {
                cleanup();
            }
        });
    } finally {
        await reg.close();
    }
});

test("#1362: V2 parent announced after the child's first request links late", async () => {
    const reg = await startRegisterProxy();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: reg.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await createOpencodeV2Setup({})(fake.ctx as never);
            try {
                await fake.fireModelRequest({ sessionID: "ses_l", baseURL: "http://upstream.example/v1" });
                await new Promise((r) => setTimeout(r, 50));
                assert.deepEqual(reg.registers, [], "no parent known yet");
                fake.pushEvent({ type: "session.created", data: { sessionID: "ses_l", parentID: "ses_lp" } });
                await new Promise((r) => setTimeout(r, 20));
                await fake.fireModelRequest({ sessionID: "ses_l", baseURL: "http://upstream.example/v1" });
                await until(() => reg.registers.length >= 1);
                assert.deepEqual(reg.registers[0], { conversationId: "ses_l", agent: "opencode", identity: true, parentConversationId: "ses_lp" });
            } finally {
                cleanup();
            }
        });
    } finally {
        await reg.close();
    }
});

test("#1362: failed V2 derive register retries after the cooldown window", async () => {
    const reg = await startRegisterProxy(1);
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: reg.origin, BILLION_CONTEXT_PLUGIN: undefined }, async () => {
            const cleanup = await createOpencodeV2Setup({ derivedRetryMs: 60 })(fake.ctx as never);
            try {
                fake.pushEvent({ type: "session.created", data: { sessionID: "ses_f", parentID: "ses_fp" } });
                await new Promise((r) => setTimeout(r, 20));
                await fake.fireModelRequest({ sessionID: "ses_f", baseURL: "http://upstream.example/v1" });
                await until(() => reg.registers.length >= 1);
                await fake.fireModelRequest({ sessionID: "ses_f", baseURL: "http://upstream.example/v1" });
                assert.equal(reg.registers.length, 1, "throttled during cooldown");
                await new Promise((r) => setTimeout(r, 100));
                await fake.fireModelRequest({ sessionID: "ses_f", baseURL: "http://upstream.example/v1" });
                await until(() => reg.registers.length >= 2);
                assert.deepEqual(reg.registers[1], { conversationId: "ses_f", agent: "opencode", identity: true, parentConversationId: "ses_fp" });
            } finally {
                cleanup();
            }
        });
    } finally {
        await reg.close();
    }
});

test("#1362: V2 kill switch suppresses derivation reporting too", async () => {
    const reg = await startRegisterProxy();
    const fake = makeFakeCtx();
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: reg.origin, BILLION_CONTEXT_PLUGIN: "0" }, async () => {
            const cleanup = await createOpencodeV2Setup({})(fake.ctx as never);
            try {
                fake.pushEvent({ type: "session.created", data: { sessionID: "ses_k", parentID: "ses_kp" } });
                await new Promise((r) => setTimeout(r, 20));
                const r1 = await fake.fireModelRequest({ sessionID: "ses_k", baseURL: "http://upstream.example/v1" });
                assert.equal(r1.headers["x-bili-plugin-conversation"], undefined, "no stamping under kill switch");
                await new Promise((r) => setTimeout(r, 80));
                assert.deepEqual(reg.registers, []);
            } finally {
                cleanup();
            }
        });
    } finally {
        await reg.close();
    }
});

test("fitNoticeDescription: under-cap verbatim; overflow keeps whole lines, hoists the Web UI link, never exceeds max (#1602)", () => {
    assert.equal(fitNoticeDescription("short panel", 1024, "panel"), "short panel");
    assert.equal(fitNoticeDescription("short panel", 1024, "panel", "http://x"), "short panel", "under-cap text is untouched even with a webUrl");

    const single = "z".repeat(3000);
    const outSingle = fitNoticeDescription(single, 1024, "panel");
    assert.ok(outSingle.length <= 1024, `single-line result fits (${outSingle.length})`);
    assert.ok(outSingle.startsWith("zzzz"), "single-line overflow keeps a leading character slice");
    assert.match(outSingle, /\n\n\[panel truncated\]$/);

    const multi = Array.from({ length: 50 }, (_, i) => `line-${i}-${"q".repeat(20)}`).join("\n");
    for (const max of [500, 1024, 8192]) {
        const out = fitNoticeDescription(multi, max, "report");
        assert.ok(out.length <= max, `multi-line result fits max=${max} (${out.length})`);
        if (out.length === multi.length) continue;
        const idx = out.indexOf("\n\n[report truncated] ");
        assert.ok(idx > 0, `truncation marker present (max=${max})`);
        out.slice(0, idx).split("\n").forEach((l, i) => assert.equal(l, multi.split("\n")[i], `kept line ${i} verbatim (max=${max})`));
        const m = out.match(/\[report truncated\] (\d+) more lines?$/)!;
        assert.equal(Number(m[1]), 50 - out.slice(0, idx).split("\n").length, `dropped count exact (max=${max})`);
    }

    // Hoist + dedup: a panel that already embeds a `Web UI:` line gets exactly one link, on line one.
    const embedded = `${multi}\nWeb UI: http://old.example/#/session/s1`;
    const hoisted = fitNoticeDescription(embedded, 500, "panel", "http://new.example/#/session/s1");
    assert.ok(hoisted.startsWith("Web UI: http://new.example/#/session/s1\n"), "the provided webUrl leads the description");
    assert.equal(hoisted.match(/^Web UI: .+$/gm)!.length, 1, "embedded link deduped, single occurrence");
    assert.ok(!hoisted.includes("http://old.example"), "stale embedded link removed");
    assert.ok(hoisted.length <= 500, `hoisted result fits (${hoisted.length})`);
});
