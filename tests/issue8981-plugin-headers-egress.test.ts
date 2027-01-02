import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { startServer, buildForwardTarget, resolveUpstream } from "../src/server.ts";
import { finalizeResponsesWsUpstreamHeaders } from "../src/responses-ws.ts";
import { isBiliPluginProtocolHeader } from "../src/server/headers.ts";
import { defaultConfig } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import type { ProxyOptions } from "../src/config.ts";
import type { Server } from "node:http";

// Every x-bili-plugin* header bili consumes at ingress (src/plugin.ts), plus
// the incremental turn marker. A model endpoint reads none of them (#8981).
const PLUGIN_HEADERS = {
    "x-bili-plugin": "dsh",
    "x-bili-plugin-conversation": "dsh-sid-1",
    "x-bili-plugin-agent": "main",
    "x-bili-plugin-bypass": "1",
    "x-bili-plugin-context-window": "200000",
    "x-bili-plugin-max-output": "8192",
    "x-bili-plugin-model": "gpt-test",
    "x-bili-plugin-compression": "auto",
    "x-bili-plugin-instructions-mutable": "1",
    "x-bili-plugin-purpose": "session-title",
    "x-bili-plugin-turn": "3",
} as const;

// The headers a normal (non-side) dsh-style plugin turn carries.
const TURN_HEADERS = {
    "x-bili-plugin": "dsh",
    "x-bili-plugin-conversation": "dsh-sid-1",
    "x-bili-plugin-agent": "main",
    "x-bili-plugin-context-window": "200000",
    "x-bili-plugin-max-output": "8192",
    "x-bili-plugin-model": "gpt-test",
} as const;

test("#8981 unit: finalizeResponsesWsUpstreamHeaders drops every x-bili-plugin* header on a non-Azure host", () => {
    const out = finalizeResponsesWsUpstreamHeaders("https://api.openai.com/v1/responses", {
        ...PLUGIN_HEADERS,
        authorization: "Bearer test-only",
        "content-type": "application/json",
        "x-session-id": "dsh-sid-1",
        "x-stainless-runtime": "node",
    });
    for (const name of Object.keys(PLUGIN_HEADERS)) assert.ok(!(name in out), `WS egress leaked ${name}`);
    assert.equal(out.authorization, "Bearer test-only");
    assert.equal(out["x-session-id"], "dsh-sid-1");
    assert.equal(out["x-stainless-runtime"], "node");
    assert.equal(out["content-type"], "application/json");
});

test("#8981 unit: buildForwardTarget drops every x-bili-plugin* header for a non-loopback upstream", () => {
    const req = {
        url: "/bili/https://api.openai.com/v1/chat/completions",
        headers: {
            ...PLUGIN_HEADERS,
            "content-type": "application/json",
            authorization: "Bearer test-only",
            "user-agent": "test-agent",
        },
        socket: { remoteAddress: "127.0.0.1" },
    } as unknown as http.IncomingMessage;
    const opts = { upstream: "https://api.openai.com", routes: {}, proxy: undefined, proxyFallback: {} } as unknown as ProxyOptions;
    const route = resolveUpstream(opts, req.url ?? "");
    const target = buildForwardTarget(req, opts, route, "dsh-sid-1", "hop-1");
    assert.equal(target.upstreamUrl, "https://api.openai.com/v1/chat/completions");
    for (const name of Object.keys(PLUGIN_HEADERS)) assert.ok(!(name in target.headers), `forward target leaked ${name}`);
    assert.equal(target.headers.authorization, "Bearer test-only");
    assert.equal(target.headers["user-agent"], "test-agent");
    // #2218: the conversation identity still reaches relays as x-session-id.
    assert.equal(target.headers["x-session-id"], "dsh-sid-1");
    // #300: the chain marker is stamped after the copy/strip and survives.
    assert.equal(target.headers["x-bili-hop"], "hop-1");
});

function chatSse(): string {
    return (
        `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "gpt-test", choices: [{ index: 0, delta: { content: "pong" }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "gpt-test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
        "data: [DONE]\n\n"
    );
}

test("#8981 e2e: HTTP forward keeps x-bili-plugin* headers for a loopback upstream (#9273)", async () => {
    const captured: http.IncomingHttpHeaders[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            captured.push(req.headers);
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.end(chatSse());
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy: Server = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {},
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
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
    });
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        const r = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`, {
            method: "POST",
            headers: { ...TURN_HEADERS, "content-type": "application/json", authorization: "Bearer test-only", "user-agent": "test-agent" },
            body: JSON.stringify({ model: "gpt-test", stream: true, messages: [{ role: "user", content: "hello " + Math.random() }] }),
        });
        assert.equal(r.status, 200);
        await r.text();
        assert.equal(captured.length, 1);
        const got = captured[0];
        // #9273: loopback is the local trust domain — the stamps survive, so a
        // local relay / e2e mock can still group the conversation by them.
        for (const name of Object.keys(TURN_HEADERS)) assert.ok(name in got, `HTTP egress dropped ${name} for a loopback upstream`);
        assert.equal(got["x-bili-plugin"], "dsh");
        assert.equal(got["x-bili-plugin-conversation"], "dsh-sid-1");
        assert.equal(got.authorization, "Bearer test-only");
        assert.equal(got["user-agent"], "test-agent");
        // #2218: the plugin conversation identity is still relayed under its
        // third-party-readable name.
        assert.equal(got["x-session-id"], "dsh-sid-1");
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
});

test("#9273 unit: buildForwardTarget keeps x-bili-plugin* for a loopback upstream", () => {
    const req = {
        url: "/bili/http://127.0.0.1:8077/v1/chat/completions",
        headers: { ...PLUGIN_HEADERS, "content-type": "application/json", authorization: "Bearer test-only" },
        socket: { remoteAddress: "127.0.0.1" },
    } as unknown as http.IncomingMessage;
    const opts = { upstream: "http://127.0.0.1", routes: {}, proxy: undefined, proxyFallback: {} } as unknown as ProxyOptions;
    const route = resolveUpstream(opts, req.url ?? "");
    const target = buildForwardTarget(req, opts, route, "dsh-sid-1", "hop-1");
    for (const name of Object.keys(PLUGIN_HEADERS)) assert.ok(name in target.headers, `loopback forward target dropped ${name}`);
});

test("#9273 unit: finalizeResponsesWsUpstreamHeaders keeps x-bili-plugin* for a loopback upstream" , () => {
    const out = finalizeResponsesWsUpstreamHeaders("http://127.0.0.1:8077/v1/responses", { ...PLUGIN_HEADERS, authorization: "Bearer test-only" });
    for (const name of Object.keys(PLUGIN_HEADERS)) assert.ok(name in out, `loopback WS egress dropped ${name}`);
    assert.equal(out.authorization, "Bearer test-only");
});

test("#8981 unit: the plugin-protocol header predicate is exact and case-insensitive", () => {
    assert.equal(isBiliPluginProtocolHeader("x-bili-plugin"), true);
    assert.equal(isBiliPluginProtocolHeader("X-Bili-Plugin-Conversation"), true);
    assert.equal(isBiliPluginProtocolHeader("x-bili-pluginfoo"), false);
    assert.equal(isBiliPluginProtocolHeader("x-bili-pluginx"), false);
    assert.equal(isBiliPluginProtocolHeader("x-bili-hop"), false);
});
