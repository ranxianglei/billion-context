// #8791 regression: the dsh web GUI host page probes the bili admin endpoints
// CROSS-PORT but SAME-SITE (page http://127.0.0.1:3080 → proxy
// http://127.0.0.1:18787), and Chromium-family browsers omit the Origin
// header on same-site cross-port fetches — the request arrives
// indistinguishable from a curl probe. The ACAO echo-only handlers attached
// nothing without an Origin, so the browser rejected the response of an
// ADMITTED 200 request ("Failed to fetch" in the Context tab panel, which
// then misreported "not bound to a bili proxy" while model traffic
// compressed fine).
//
// Contract pinned here (both directions, gate discipline #3617):
//   1. An Origin-carrying request keeps the exact echo (#3862/#5146/#3100).
//   2. An Origin-less request gets `Access-Control-Allow-Origin: *` — the
//      loopback + Host + anti-tunnel gate upstream already admitted the
//      caller, a non-browser client ignores the header, and the bodies and
//      status codes stay byte-identical.
//   3. The gate is untouched: a non-loopback peer is still 403'd before any
//      handler runs, so `*` never rides a response to an untrusted caller.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import { createCore, defaultConfig } from "acp-kernel";
import { handlePluginStatus, recordPluginRuntimeInfo, _resetPluginStateForTest, _resetChainVerdictsForTest } from "../src/plugin.ts";
import { handleAdminRoute } from "../src/server/admin.ts";
import { _resetUpstreamAlertsForTest, _resetUpstreamCircuitsForTest } from "../src/upstream-alerts.js";

const ORIGIN = "http://127.0.0.1:3080";

function mockRes(): { res: http.ServerResponse; status: number; headers: Record<string, string>; body: string } {
    const out = { res: undefined as unknown as http.ServerResponse, status: 0, headers: {} as Record<string, string>, body: "" };
    const res = {
        writeHead(code: number, headers?: Record<string, string>) {
            out.status = code;
            if (headers) out.headers = headers;
            return res;
        },
        end(chunk?: unknown) {
            if (typeof chunk === "string") out.body = chunk;
            return res;
        },
    } as unknown as http.ServerResponse;
    out.res = res;
    return out;
}

const deps = { core: createCore(), config: defaultConfig(200000), log: (_l: string, _m: string) => {} };

function seedRuntime(): void {
    _resetPluginStateForTest();
    _resetChainVerdictsForTest();
    recordPluginRuntimeInfo({ agent: "dsh", model: "deepseek-v4.1", contextWindow: 400_000, source: "test", ts: Date.now() });
}

test("#8791: plugin-status 2xx (pre-first-request) without an Origin carries the ACAO * fallback", async () => {
    seedRuntime();
    const r = mockRes();
    await handlePluginStatus("dsh", r.res, deps);
    assert.equal(r.status, 200);
    assert.ok(r.body.includes("pre-first-request"), "the 2xx branch answers from the runtime table");
    assert.equal(r.headers["access-control-allow-origin"], "*", "no Origin → ACAO * fallback: the same-site cross-port browser probe can finally read the 200");
    assert.equal(r.headers["content-type"], "application/json");
});

test("#8791: plugin-status 2xx with an Origin keeps the exact echo (no wildcard downgrades)", async () => {
    seedRuntime();
    const r = mockRes();
    await handlePluginStatus("dsh", r.res, deps, false, ORIGIN);
    assert.equal(r.status, 200);
    assert.equal(r.headers["access-control-allow-origin"], ORIGIN, "an admitted Origin is still echoed exactly");
});

// ── gate invariants: the fallback never rides a refused request ──────────────

type AdminCtxForTest = Parameters<typeof handleAdminRoute>[2];

function makeCtx(): AdminCtxForTest {
    return {
        opts: { host: "127.0.0.1" },
        core: {},
        config: {},
        log: (): void => {},
        instanceId: "test-instance",
        instanceStartedAt: Date.now(),
        proxyWatchers: new Set<number>(),
        initialWatcherPid: null,
        bootReady: (): boolean => true,
        requestShutdown: (): void => {},
    } as unknown as AdminCtxForTest;
}

function mkReq(remoteAddress: string, extraHeaders: Record<string, string> = {}): http.IncomingMessage {
    return Object.assign(new Readable({ read(): void {} }), {
        method: "GET",
        url: "/__bili/upstreams",
        headers: { host: "127.0.0.1", ...extraHeaders },
        socket: { remoteAddress },
    }) as unknown as http.IncomingMessage;
}

function mkRes(): { res: http.ServerResponse; out: { code?: number; headers?: Record<string, string>; body?: string } } {
    const out: { code?: number; headers?: Record<string, string>; body?: string } = {};
    const res = {
        writeHead(code: number, headers?: Record<string, string>): void { out.code = code; out.headers = headers ?? {}; },
        end(body?: string): void { out.body = body ?? ""; },
    };
    return { res: res as unknown as http.ServerResponse, out };
}

test("#8791: upstreams without an Origin → 200 + ACAO * (the field case: same-site cross-port probe)", async () => {
    _resetUpstreamAlertsForTest();
    _resetUpstreamCircuitsForTest();
    const { res, out } = mkRes();
    await handleAdminRoute(mkReq("127.0.0.1"), res, makeCtx());
    assert.equal(out.code, 200);
    assert.equal(out.headers?.["access-control-allow-origin"], "*");
    assert.deepEqual(JSON.parse(out.body ?? ""), { upstreams: [] });
});

test("#8791: a non-loopback peer without an Origin is still 403'd before any ACAO is attached", async () => {
    _resetUpstreamAlertsForTest();
    _resetUpstreamCircuitsForTest();
    const { res, out } = mkRes();
    await handleAdminRoute(mkReq("10.0.0.5"), res, makeCtx());
    assert.equal(out.code, 403);
    assert.equal(out.headers?.["access-control-allow-origin"], undefined, "the gate refuses before the handler; no ACAO rides a denied response");
});
