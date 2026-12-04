import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions } from "../src/session.ts";

// gate S4 finding (gate-reports/findings/2026-12-02-pi-s4-window-priority.md):
// the window priority chain put the plugin/host-declared window ABOVE the
// operator's per-model declaration, so a cooperating host that declares the
// model's true (large) window outranked an operator shrink — the gate's S4
// shrink (pi declares contextWindow=262144, operator sets context=16384)
// never fired folds. Fix: when BOTH the plugin declaration and the operator
// declaration are present, take min — the operator can shrink below the host
// claim, the host claim still floors an operator over-claim, and either one
// alone resolves exactly as before.

const MODEL = "probe-model-262k"; // no table/registry match — declarations only
const OPERATOR_SMALL = 16_384;
const HOST_BIG = 262_144;

function okSse(inputTokens: number): string {
    return (
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: inputTokens } } })}\n\n` +
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n` +
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } })}\n\n` +
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
    );
}

interface Rig {
    proxyPort: number;
    upstreamPort: number;
    proxy: http.Server;
    upstream: http.Server;
}

async function startRig(models?: Record<string, { context?: number }>): Promise<Rig> {
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(okSse(500));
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
        routes: { [`http://127.0.0.1:${upstreamPort}`]: models ? { models } : {} },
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
        passthroughSource: null,
        updateTag: "latest",
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    return { proxyPort, upstreamPort, proxy, upstream };
}

function url(rig: Rig): string {
    return `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/messages`;
}

async function post(rig: Rig, sessionId: string, pluginWindow?: number): Promise<void> {
    const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-acp-session": sessionId,
        "x-bili-plugin": "gate-host",
    };
    if (pluginWindow !== undefined) headers["x-bili-plugin-context-window"] = String(pluginWindow);
    const r = await fetch(url(rig), { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: true, messages: [{ role: "user", content: "hi" }] }) });
    assert.equal(r.status, 200);
    await r.text();
}

async function closeRig(rig: Rig): Promise<void> {
    rig.proxy.close();
    rig.proxy.closeIdleConnections?.();
    await once(rig.proxy, "close");
    rig.upstream.close();
    rig.upstream.closeIdleConnections?.();
    await once(rig.upstream, "close");
}

test("operator declaration caps a bigger host declaration (gate S4 shrink)", async () => {
    const rig = await startRig({ [MODEL]: { context: OPERATOR_SMALL } });
    try {
        await post(rig, "cap-sess", HOST_BIG);
        assert.equal(listSessions()[0]?.metadata.effectiveContextLimit, OPERATOR_SMALL, "min(operator 16384, host 262144) — the operator shrink wins");
    } finally {
        await closeRig(rig);
    }
});

test("host declaration floors a bigger operator claim (min both ways)", async () => {
    const rig = await startRig({ [MODEL]: { context: HOST_BIG } });
    try {
        await post(rig, "floor-sess", OPERATOR_SMALL);
        assert.equal(listSessions()[0]?.metadata.effectiveContextLimit, OPERATOR_SMALL, "min(operator 262144, host 16384) — the host claim still bounds the window");
    } finally {
        await closeRig(rig);
    }
});

test("host declaration alone still wins (unchanged pre-fix behavior)", async () => {
    const rig = await startRig();
    try {
        await post(rig, "host-only-sess", HOST_BIG);
        assert.equal(listSessions()[0]?.metadata.effectiveContextLimit, HOST_BIG, "no operator declaration — the plugin declaration resolves as before");
    } finally {
        await closeRig(rig);
    }
});

test("operator declaration alone still wins (unchanged pre-fix behavior)", async () => {
    const rig = await startRig({ [MODEL]: { context: OPERATOR_SMALL } });
    try {
        await post(rig, "op-only-sess");
        assert.equal(listSessions()[0]?.metadata.effectiveContextLimit, OPERATOR_SMALL, "no plugin declaration — the operator declaration resolves as before");
    } finally {
        await closeRig(rig);
    }
});
