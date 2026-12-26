import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";
// Legacy prefix-affinity lane (the egress-plane-ON refusal surface is pinned
// elsewhere); this suite exercises identity promotion on the anonymous lane.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";

function anthropicStream(): string {
    const ev = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    return (
        ev("message_start", { type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: 42 } } }) +
        ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
        ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }) +
        ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
        ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) +
        ev("message_stop", { type: "message_stop" })
    );
}

async function startRig(): Promise<{ messagesUrl: () => string; proxyUrl: (p: string) => string; closeAll: () => Promise<void> }> {
    const upstream = http.createServer((req, res) => {
        req.on("data", () => {});
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(anthropicStream());
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetPluginStateForTest();

    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "claude-test": { context: 100_000 } } } },
        modelContextLimit: 100_000, kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true }, promptCache: { routing: "auto" },
        log: false, sessionHeader: "x-acp-session", debug: false, passthrough: false, autoUpdate: false,
        mitm: { enabled: false, domains: [] }, compat: { roles: {} }, streamErrorShape: "protocol",
        passthroughSource: null, autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const closeOne = (s: http.Server): Promise<void> => new Promise((resolve, reject) => s.close((e) => (e ? reject(e) : resolve())));
    return {
        messagesUrl: () => `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/messages`,
        proxyUrl: (p) => `http://127.0.0.1:${proxyPort}${p}`,
        closeAll: async () => { await closeOne(proxy); await closeOne(upstream); },
    };
}

interface Rig { messagesUrl: () => string; proxyUrl: (p: string) => string; closeAll: () => Promise<void>; }

async function post(rig: Rig, headers: Record<string, string>, userId: string): Promise<void> {
    const res = await fetch(rig.messagesUrl(), {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "test", ...headers },
        body: JSON.stringify({ model: "claude-test", max_tokens: 1024, messages: [{ role: "user", content: "hello" }], metadata: { user_id: userId } }),
    });
    assert.equal(res.status, 200, "request accepted");
    await res.text();
}

async function found(rig: Rig, conversationId: string): Promise<boolean> {
    const res = await fetch(rig.proxyUrl(`/__bili/plugin/status?conversationId=${encodeURIComponent(conversationId)}`));
    const s = (await res.json()) as { ok: boolean };
    return s.ok === true;
}

const kimiMain = { "x-msh-client-metadata": JSON.stringify({ agent_role: "main" }) };
const kimiSub = { "x-msh-client-metadata": JSON.stringify({ agent_role: "subagent" }) };

test("kimi main: session is keyed by metadata.user_id (promoted)", async () => {
    const rig = await startRig();
    try {
        await post(rig, kimiMain, "kimi-sess-main");
        assert.equal(await found(rig, "kimi-sess-main"), true, "kimi main session found by metadata.user_id");
    } finally { await rig.closeAll(); }
});

test("kimi subagent: session is NOT keyed by metadata.user_id (stays fingerprint, no main merge)", async () => {
    const rig = await startRig();
    try {
        await post(rig, kimiSub, "kimi-sess-sub");
        assert.equal(await found(rig, "kimi-sess-sub"), false, "kimi subagent must not key the session by the shared metadata.user_id");
    } finally { await rig.closeAll(); }
});

test("non-kimi anthropic (no X-Msh-Client-Metadata): metadata.user_id is NOT promoted", async () => {
    const rig = await startRig();
    try {
        await post(rig, {}, "kimi-sess-nonkimi");
        assert.equal(await found(rig, "kimi-sess-nonkimi"), false, "without the kimi header, metadata.user_id must be ignored (zero impact on other clients)");
    } finally { await rig.closeAll(); }
});
