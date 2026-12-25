// #9210 repro: global-scope system passthrough lost after #9175 three-layer decouple.
// A real Claude Code threads main-loop turn (max_tokens > 200, so NOT a side
// request) carrying a cache_control.scope:"global" system block must NOT gain
// bili's narrow-scope injected tools/compress prompt — those render ahead of the
// global block and the upstream 400s ("scope:global found after content with a
// narrower cache scope").
import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
function textScript(): string[] {
    return [
        anthropicSse("message_start", { type: "message_start", message: { id: "msg_1", role: "assistant", usage: { input_tokens: 37 } } }),
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } }),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }),
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ];
}

interface Harness {
    proxyPort: number;
    upstreamPort: number;
    captured: { body: string }[];
    close(): Promise<void>;
}

async function startHarness(): Promise<Harness> {
    const captured: { body: string }[] = [];
    let call = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            captured.push({ body: Buffer.concat(chunks).toString() });
            res.writeHead(200, { "content-type": "text/event-stream" });
            const script = textScript();
            call += 1;
            for (const line of script) res.write(line);
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "claude-test": { context: 400_000 } } } },
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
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
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    return {
        proxyPort,
        upstreamPort,
        captured,
        close: async () => {
            proxy.close();
            proxy.closeIdleConnections?.();
            await once(proxy, "close");
            upstream.close();
            upstream.closeIdleConnections?.();
            await once(upstream, "close");
        },
    };
}

const GLOBAL_SYSTEM = [
    { type: "text", text: "A user kicked off a Claude Code agent to do a coding task and walked away.", cache_control: { type: "ephemeral", scope: "global" } },
];

test("#9210 repro A: global-scope system + no tools + max_tokens>200 (main turn) must not gain injected tools", async () => {
    const h = await startHarness();
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "repro-9210-a" },
            body: JSON.stringify({
                model: "claude-test",
                max_tokens: 4096,
                stream: true,
                system: GLOBAL_SYSTEM,
                messages: [{ role: "user", content: "Should we push a mobile notification?" }],
            }),
        });
        assert.equal(resp.status, 200);
        await resp.text();
        const upstreamReq = JSON.parse(h.captured[0]!.body) as { tools?: Array<{ name: string }>; system?: Array<{ type?: string; text?: string; cache_control?: { type?: string; scope?: string } }> };
        const toolNames = (upstreamReq.tools ?? []).map((t) => t.name);
        for (const banned of ["compress", "decompress", "search_context", "acp_status"]) {
            assert.ok(!toolNames.includes(banned), `main turn with global-scope system must not carry the ${banned} tool: ${JSON.stringify(toolNames)}`);
        }
        // The client's global-scope system block must survive byte-for-byte (verbatim passthrough).
        assert.ok(Array.isArray(upstreamReq.system), "system must remain an array");
        assert.equal(upstreamReq.system![0]!.cache_control?.scope, "global", "global-scope cache_control must be preserved");
        assert.match(upstreamReq.system![0]!.text ?? "", /Claude Code agent/, "client system text must be preserved");
        // No bili compress prompt may be appended.
        assert.ok(!JSON.stringify(upstreamReq.system).includes("Compression Philosophy"), "no bili compress prompt may be injected");
    } finally {
        await h.close();
    }
});

test("#9210 repro C (negative control): a normal main turn WITHOUT global-scope system still gets bili tool injection", async () => {
    const h = await startHarness();
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "repro-9210-c" },
            body: JSON.stringify({
                model: "claude-test",
                max_tokens: 4096,
                stream: true,
                system: [{ type: "text", text: "You are a helpful coding assistant.", cache_control: { type: "ephemeral" } }],
                messages: [{ role: "user", content: "Should we push a mobile notification?" }],
            }),
        });
        assert.equal(resp.status, 200);
        await resp.text();
        const upstreamReq = JSON.parse(h.captured[0]!.body) as { tools?: Array<{ name: string }> };
        const toolNames = (upstreamReq.tools ?? []).map((t) => t.name);
        assert.ok(toolNames.includes("compress"), `normal main turn must still receive bili tool injection (got ${JSON.stringify(toolNames)}); the #9210 stand-down must be narrow to global-scope system only`);
    } finally {
        await h.close();
    }
});

test("#9210 repro B: global-scope system + client tools + max_tokens>200 must not gain bili tools", async () => {
    const h = await startHarness();
    try {
        const clientTools = [{ name: "bash", description: "run a shell command", input_schema: { type: "object", properties: {} } }];
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "repro-9210-b" },
            body: JSON.stringify({
                model: "claude-test",
                max_tokens: 4096,
                stream: true,
                system: GLOBAL_SYSTEM,
                tools: clientTools,
                messages: [{ role: "user", content: "Should we push a mobile notification?" }],
            }),
        });
        assert.equal(resp.status, 200);
        await resp.text();
        const upstreamReq = JSON.parse(h.captured[0]!.body) as { tools?: Array<{ name: string }> };
        const toolNames = (upstreamReq.tools ?? []).map((t) => t.name);
        console.log("REPRO-B tools:", JSON.stringify(toolNames));
        for (const banned of ["compress", "decompress", "search_context", "acp_status"]) {
            assert.ok(!toolNames.includes(banned), `main turn with global-scope system must not carry the ${banned} tool: ${JSON.stringify(toolNames)}`);
        }
    } finally {
        await h.close();
    }
});
