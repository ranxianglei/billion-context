import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST = "0";

const realHome = process.env.HOME;
const realProxyEnv = process.env.BILLION_CONTEXT_PROXY;
const realConfigFileEnv = process.env.BILI_CONFIG_FILE;
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "bc-pi-parallel-guard-"));
delete process.env.BILLION_CONTEXT_PROXY;
process.env.BILI_CONFIG_FILE = path.join(process.env.HOME, "billion-context.json");
fs.writeFileSync(process.env.BILI_CONFIG_FILE, JSON.stringify({ pi: { commands: true } }));
process.on("exit", () => {
    try { fs.rmSync(process.env.HOME!, { recursive: true, force: true }); } catch { /* best effort */ }
    process.env.HOME = realHome;
    if (realProxyEnv !== undefined) process.env.BILLION_CONTEXT_PROXY = realProxyEnv;
    if (realConfigFileEnv !== undefined) process.env.BILI_CONFIG_FILE = realConfigFileEnv;
    else delete process.env.BILI_CONFIG_FILE;
});

import { defaultConfig } from "acp-kernel";
import { createBiliPlugin } from "../src/agent/pi.ts";
import { COMPRESS_SOLO_TURN_NOTE, SOLO_TURN_COMPRESS_PROMPT_NOTE, withSoloTurnCompressNote } from "../src/compress-tool.ts";
import { handlePluginManifest } from "../src/plugin.ts";
import type { ProxyOptions } from "../src/config.ts";
import { injectSystem, injectTool } from "../src/server/inject.ts";

type RegisteredTool = {
    name: string;
    description?: string;
    execute: (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: undefined, ctx: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean; details?: unknown }>;
};

async function startProxyStub(): Promise<{ origin: string; toolCalls: Array<{ tool: string; toolCallId?: string }>; close: () => Promise<void> }> {
    const toolCalls: Array<{ tool: string; toolCallId?: string }> = [];
    const server = http.createServer((req, res) => {
        const url = req.url ?? "";
        if (url === "/__bili/plugin/manifest") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                tools: {
                    anthropic: [
                        { name: "compress", description: "Compress context." + COMPRESS_SOLO_TURN_NOTE, input_schema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] } },
                        { name: "acp_status", description: "Status", input_schema: { type: "object", properties: {} } },
                    ],
                },
            }));
            return;
        }
        if (url === "/__bili/plugin/tool" && req.method === "POST") {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                const parsed = JSON.parse(body) as { tool: string; toolCallId?: string };
                toolCalls.push(parsed);
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true, result: "[Compressed m00001-m00004 -> b1]", outcome: "compressed", blocksCreated: 1 }));
            });
            return;
        }
        if (url === "/__bili/plugin/register" || url === "/__bili/plugin/runtime-info") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        res.writeHead(404);
        res.end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    return {
        origin: `http://127.0.0.1:${port}`,
        toolCalls,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

async function mountCompressTool(origin: string): Promise<RegisteredTool> {
    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    const tools: RegisteredTool[] = [];
    const plugin = createBiliPlugin();
    plugin({
        on: (event, handler) => {
            const list = handlers.get(event) ?? [];
            list.push(handler as (event: unknown, ctx: unknown) => unknown);
            handlers.set(event, list);
        },
        registerTool: (tool) => {
            tools.push(tool as unknown as RegisteredTool);
        },
        registerCommand: () => { /* noop */ },
    });
    const ctx = {
        sessionManager: { getSessionId: () => "sess-guard-1" },
        model: { contextWindow: 200_000, baseUrl: `${origin}/bili/https://api.example.com/v1` },
        cwd: "/tmp",
    };
    for (const h of handlers.get("session_start") ?? []) {
        await h({}, ctx);
    }
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
        const found = tools.find((t) => t.name === "compress");
        if (found) return found;
        await new Promise((r) => setTimeout(r, 25));
    }
    const compressTool = tools.find((t) => t.name === "compress");
    assert.ok(compressTool, "compress tool registered");
    return compressTool;
}

test("pi plugin refuses compress when called in parallel with sibling tool calls", async () => {
    const proxy = await startProxyStub();
    try {
        const compressTool = await mountCompressTool(proxy.origin);
        const branch = [
            { type: "message", message: { role: "user", content: [{ type: "text", text: "check server" }] } },
            {
                type: "message",
                message: {
                    role: "assistant",
                    content: [
                        { type: "toolCall", id: "call_ssh_1", name: "ssh_remote_exec", arguments: { command: "ls" } },
                        { type: "toolCall", id: "call_cmp_1", name: "compress", arguments: { content: "m00001-m00004\nsummary" } },
                    ],
                },
            },
        ];
        const ctx = {
            sessionManager: { getSessionId: () => "sess-guard-1", getBranch: () => branch },
            model: { contextWindow: 200_000, baseUrl: `${proxy.origin}/bili/https://api.example.com/v1` },
        };
        const res = await compressTool.execute("call_cmp_1", { content: "m00001-m00004\nsummary" }, undefined, undefined, ctx);
        assert.equal(res.isError, true);
        assert.deepEqual(res.details, { outcome: "refused" });
        assert.match(res.content[0]?.text ?? "", /^\[Compression refused:/);
        assert.ok((res.content[0]?.text ?? "").includes("ssh_remote_exec"));
        assert.equal(proxy.toolCalls.length, 0, "parallel compress must not reach /__bili/plugin/tool");
    } finally {
        await proxy.close();
    }
});

test("pi plugin allows compress when invoked alone in its own assistant turn", async () => {
    const proxy = await startProxyStub();
    try {
        const compressTool = await mountCompressTool(proxy.origin);
        const branch = [
            {
                type: "message",
                message: {
                    role: "assistant",
                    content: [
                        { type: "toolCall", id: "call_cmp_solo", name: "compress", arguments: { content: "m00001-m00004\nsummary" } },
                    ],
                },
            },
        ];
        const ctx = {
            sessionManager: { getSessionId: () => "sess-guard-1", getBranch: () => branch },
            model: { contextWindow: 200_000, baseUrl: `${proxy.origin}/bili/https://api.example.com/v1` },
        };
        const res = await compressTool.execute("call_cmp_solo", { content: "m00001-m00004\nsummary" }, undefined, undefined, ctx);
        assert.equal(res.isError, undefined);
        assert.deepEqual(res.details, { blocksCreated: 1 });
        assert.equal(proxy.toolCalls.length, 1);
        assert.equal(proxy.toolCalls[0]?.toolCallId, "call_cmp_solo");
    } finally {
        await proxy.close();
    }
});

test("pi plugin degrades to no refusal when getBranch throws (fail toward capability)", async () => {
    const proxy = await startProxyStub();
    try {
        const compressTool = await mountCompressTool(proxy.origin);
        const ctx = {
            sessionManager: { getSessionId: () => "sess-guard-1", getBranch: () => { throw new Error("host exploded"); } },
            model: { contextWindow: 200_000, baseUrl: `${proxy.origin}/bili/https://api.example.com/v1` },
        };
        const res = await compressTool.execute("call_cmp_throw", { content: "m00001-m00004\nsummary" }, undefined, undefined, ctx);
        assert.equal(res.isError, undefined, "a throwing getBranch must not refuse compress");
        assert.deepEqual(res.details, { blocksCreated: 1 });
        assert.equal(proxy.toolCalls.length, 1, "degraded compress must still reach /__bili/plugin/tool");
    } finally {
        await proxy.close();
    }
});

test("compress schema and standing prompt advertise the solo-turn rule", () => {
    const injected = injectTool([]) as Array<{ name?: string; description?: string }>;
    const compressInjected = injected.find((t) => t.name === "compress");
    assert.ok((compressInjected?.description ?? "").includes(COMPRESS_SOLO_TURN_NOTE));

    let body = "";
    const res = { writeHead: () => {}, end: (b: string) => { body = b; } } as unknown as Parameters<typeof handlePluginManifest>[0];
    handlePluginManifest(res, defaultConfig(200_000));
    const manifestRes = JSON.parse(body) as { tools: { anthropic: Array<{ name: string; description: string }> } };
    const manifestCompress = manifestRes.tools.anthropic.find((t) => t.name === "compress");
    assert.ok((manifestCompress?.description ?? "").includes(COMPRESS_SOLO_TURN_NOTE));

    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {},
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    };
    const sys = injectSystem({ system: "host", messages: [] }, opts, undefined, defaultConfig(200_000)) as string;
    assert.ok(sys.includes(SOLO_TURN_COMPRESS_PROMPT_NOTE.trim()));
    assert.equal(withSoloTurnCompressNote("X"), "X" + SOLO_TURN_COMPRESS_PROMPT_NOTE);
});
