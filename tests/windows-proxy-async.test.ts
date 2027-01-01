import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { IncomingMessage, ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createCore, defaultConfig } from "acp-kernel";
import { runNudgeDecision, type ProxyOptions } from "../src/server.ts";
import { handleAdminRoute } from "../src/server/admin.ts";
import { handle } from "../src/server/handle.ts";
import { forward } from "../src/server/relay.ts";
import { _resetUpstreamProxyForTest, getUpstreamConnectionStatus, httpProxyDecision, resetProxyCache, resolveProxyDecision } from "../src/upstream-proxy.ts";

const upstream = "https://model.invalid";
const enabled = [
    "ProxyEnable REG_DWORD 0x1",
    "ProxyServer REG_SZ http=127.0.0.1:4101;https=127.0.0.1:4102",
    "ProxyOverride REG_SZ *.local.invalid",
    "AutoConfigURL REG_SZ http://127.0.0.1:4103/local.pac",
].join("\n");

function fixture(t: TestContext) {
    _resetUpstreamProxyForTest();
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const pending: ((err: Error | null, output: string) => void)[] = [];
    const sync = t.mock.method(childProcess, "execFileSync", () => "ProxyEnable REG_DWORD 0x0");
    const query = t.mock.method(childProcess, "execFile", (file: string, args: string[], options: object, cb: typeof pending[number]) => {
        assert.equal(file, "reg");
        assert.deepEqual(args, ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"]);
        assert.deepEqual(options, { encoding: "utf8", windowsHide: true, timeout: 3000 });
        pending.push(cb);
    });
    syncBuiltinESMExports();
    t.after(() => {
        sync.mock.restore();
        query.mock.restore();
        syncBuiltinESMExports();
        Object.defineProperty(process, "platform", platform);
        _resetUpstreamProxyForTest();
    });
    const opts = { host: "127.0.0.1", upstream, routes: {}, proxyMode: "auto", proxyFallback: {} } as ProxyOptions;
    const ctx: Parameters<typeof handleAdminRoute>[2] = {
        opts, core: createCore(), config: defaultConfig(400_000), log: () => {},
        instanceId: "fixture", instanceStartedAt: Date.now(), bootReady: () => true,
        proxyWatchers: new Set(), initialWatcherPid: null,
    };
    const mockFetch: typeof globalThis.fetch = async () => new Response(null, { status: 204 });
    const fetch = t.mock.method(globalThis, "fetch", mockFetch);
    function complete(value: string | Error = enabled) {
        const cb = pending.shift();
        assert.ok(cb, "expected asynchronous reg query");
        if (value instanceof Error) cb(value, "");
        else cb(null, value);
    }
    return { opts, ctx, query, sync, complete, fetch };
}

function request(url: string, method = "GET") {
    const socket = new Socket();
    Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
    const req = new IncomingMessage(socket);
    req.headers.host = "127.0.0.1";
    req.url = url;
    req.method = method;
    const res = new ServerResponse(req);
    return { req, res };
}

test("explicit, environment, bypass and injected settings all avoid OS queries", async t => {
    const f = fixture(t);
    const proxy = "http://127.0.0.1:4100/";
    const samples: Parameters<typeof httpProxyDecision>[0][] = [
        { routes: { [upstream]: { proxy: "" } }, proxy },
        { routes: { [upstream]: { proxy } } },
        { routes: {}, proxy },
        { routes: {}, proxy: "", proxyFallback: { explicitDirect: true } },
        { routes: {}, proxyFallback: { noProxy: "model.invalid" } },
        { routes: {}, proxyFallback: { httpsProxy: proxy } },
        { routes: {}, proxyFallback: { httpProxy: proxy } },
        { routes: {}, proxyFallback: { allProxy: proxy } },
        { routes: {}, proxyFallback: { systemProxy: { enabled: true, https: proxy } } },
    ];
    for (const opts of samples) {
        assert.deepEqual(await httpProxyDecision(opts, upstream), resolveProxyDecision(opts.routes, opts.proxy, upstream, opts.proxyFallback));
    }
    f.opts.auxProxyFallback = { httpsProxy: proxy };
    assert.deepEqual(await httpProxyDecision(f.opts, undefined, true), { source: "HTTPS_PROXY", proxy });
    assert.equal(f.sync.mock.callCount() + f.query.mock.callCount(), 0);
});

test("Windows HTTP lookup yields to the event loop and coalesces simultaneous requests", async t => {
    const f = fixture(t);
    const requests = Array.from({ length: 24 }, () => request("/__bili/upstream"));
    const waiting = requests.map(({ req, res }) => handleAdminRoute(req, res, f.ctx));
    await tick();
    assert.equal(f.sync.mock.callCount(), 0);
    assert.equal(f.query.mock.callCount(), 1);
    assert.ok(requests.every(({ res }) => !res.headersSent));
    f.complete();
    await Promise.all(waiting);
    assert.ok(requests.every(({ res }) => res.writableEnded && res.statusCode === 200));
    assert.equal(resolveProxyDecision({}, undefined, upstream).proxy, "http://127.0.0.1:4102/");
    assert.equal(f.sync.mock.callCount(), 0);
});

test("sharing a Windows read preserves per-request schemes, self-port, bypass, PAC and default-direct diagnostics", async t => {
    const f = fixture(t);
    const calls = [
        httpProxyDecision(f.opts, upstream),
        httpProxyDecision(f.opts, "http://model.invalid"),
        httpProxyDecision(f.opts, "https://api.local.invalid"),
        httpProxyDecision({ routes: {}, proxyFallback: { biliPort: 4102 } }, upstream),
        httpProxyDecision({ routes: {}, proxy: "", proxyFallback: { explicitDirect: true, defaultDirect: true } }, upstream),
    ];
    f.complete();
    const autoConfigUrl = "http://127.0.0.1:4103/local.pac";
    const https = { source: "windows-system", proxy: "http://127.0.0.1:4102/" };
    assert.deepEqual(await Promise.all(calls), [
        { ...https, autoConfigUrl },
        { source: "windows-system", proxy: "http://127.0.0.1:4101/", autoConfigUrl },
        { source: "windows-bypass", autoConfigUrl },
        { source: "direct", autoConfigUrl },
        { source: "direct", skippedProxy: https },
    ]);
    assert.equal(f.query.mock.callCount(), 1);
    assert.equal(f.sync.mock.callCount(), 0);
});

test("refresh caches registry failure for five seconds, recovers and respects a newer synchronous snapshot", async t => {
    const f = fixture(t);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const failed = httpProxyDecision(f.opts, upstream);
    f.complete(new Error("simulated registry timeout"));
    assert.equal((await failed).source, "direct");
    now += 4999;
    assert.equal((await httpProxyDecision(f.opts, upstream)).source, "direct");
    now += 1;
    const recovered = httpProxyDecision(f.opts, upstream);
    f.complete();
    assert.equal((await recovered).source, "windows-system");
    now += 5000;
    const stale = httpProxyDecision(f.opts, upstream);
    const fresh = resolveProxyDecision({}, undefined, upstream);
    assert.equal(fresh.source, "direct");
    f.complete();
    assert.deepEqual(await stale, fresh);
    assert.deepEqual(await httpProxyDecision(f.opts, upstream), fresh);
    assert.equal(f.sync.mock.callCount(), 1);
    assert.equal(f.query.mock.callCount(), 3);
});

test("proxy lookup honors in-place route reload before reporting the current decision", async t => {
    const f = fixture(t);
    const { req, res } = request("/__bili/upstream");
    const end = t.mock.method(res, "end");
    const waiting = handleAdminRoute(req, res, f.ctx);
    f.opts.routes[upstream] = { proxy: "" };
    resetProxyCache();
    f.complete();
    await waiting;
    const body = JSON.parse(String(end.mock.calls[0].arguments[0]));
    assert.equal(body.source, "provider-direct");
    assert.equal(body.proxy, null);
});

test("admin status does not mix a new direct setting with an old system-proxy selection", async t => {
    const f = fixture(t);
    const { req, res } = request("/__bili/upstream");
    const end = t.mock.method(res, "end");
    const waiting = handleAdminRoute(req, res, f.ctx);
    f.opts.proxyMode = "direct";
    f.opts.proxy = "";
    f.opts.proxyFallback = { explicitDirect: true };
    resetProxyCache();
    f.complete();
    await waiting;
    const body = JSON.parse(String(end.mock.calls[0].arguments[0]));
    assert.deepEqual([body.mode, body.source, body.proxy], ["direct", "direct", null]);
});

test("an ended admin response and disconnected relay and nudge clients cannot issue late HEAD or POST requests", async t => {
    const f = fixture(t);
    const probe = request("/__bili/upstream/test", "POST");
    const client = request("/v1/responses", "POST");
    const end = t.mock.method(probe.res, "end");
    const admin = handleAdminRoute(probe.req, probe.res, f.ctx);
    const relay = forward(client.req, client.res, f.opts, "{}", null, f.ctx.core, f.ctx.config, f.ctx.log, undefined, "test");
    const decision = runNudgeDecision({
        req: client.req, opts: f.opts, protocol: "responses", sideBody: {}, log: f.ctx.log,
        session: { id: "test", metadata: {} } as Parameters<typeof runNudgeDecision>[0]["session"],
    });
    probe.res.writeHead(504).end();
    client.req.socket.destroy();
    f.complete();
    await Promise.all([admin, relay, decision]);
    assert.equal(f.fetch.mock.callCount(), 0);
    assert.equal(f.sync.mock.callCount(), 0);
    assert.equal(end.mock.callCount(), 1);
    assert.equal(probe.res.statusCode, 504);
    assert.deepEqual(getUpstreamConnectionStatus(), {});
});

test("cancelling a model decision aborts its POST without charging a provider failure", async t => {
    const f = fixture(t);
    const { req, res } = request("/v1/responses", "POST");
    const controller = new AbortController();
    const session = { id: "test", metadata: {} } as Parameters<typeof runNudgeDecision>[0]["session"];
    f.fetch.mock.mockImplementation((_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    }));
    const decision = runNudgeDecision({
        req, res, signal: controller.signal, session, opts: f.opts, protocol: "responses", sideBody: {}, log: f.ctx.log,
    });
    f.complete("ProxyEnable REG_DWORD 0x0");
    await tick();
    const init = f.fetch.mock.calls[0].arguments[1];
    assert.equal(init?.method, "POST");
    controller.abort();
    assert.equal(init?.signal?.aborted, true);
    assert.equal((await decision).kind, "failed");
    assert.deepEqual(session.metadata, {});
});

test("disconnect during an in-flight HEAD aborts fetch without publishing a stale result", async t => {
    const f = fixture(t);
    f.opts.proxyFallback = { systemProxy: { enabled: false } };
    const { req, res } = request("/__bili/upstream/test", "POST");
    let signal: AbortSignal | null | undefined;
    let finish!: () => void;
    f.fetch.mock.mockImplementation((_url: unknown, init?: RequestInit) => {
        signal = init?.signal;
        return new Promise<Response>(resolve => { finish = () => resolve(new Response(null, { status: 204 })); });
    });
    const ctx = f.ctx;
    const waiting = handle(req, res, f.opts, ctx.core, ctx.config, ctx.log, "test", Date.now(), ctx.proxyWatchers, null, ctx);
    await tick();
    res.destroy();
    res.emit("close");
    finish();
    await waiting;
    assert.equal(signal?.aborted, true);
    assert.equal(res.headersSent, false);
    assert.deepEqual(getUpstreamConnectionStatus(), {});
});

test("a live probe sends one HEAD and records the result", async t => {
    const f = fixture(t);
    const { req, res } = request("/__bili/upstream/test", "POST");
    const waiting = handleAdminRoute(req, res, f.ctx);
    f.complete("ProxyEnable REG_DWORD 0x0");
    await waiting;
    assert.equal(f.fetch.mock.callCount(), 1);
    assert.equal(f.fetch.mock.calls[0].arguments[1]?.method, "HEAD");
    assert.equal(getUpstreamConnectionStatus().connected, true);
    assert.equal(res.statusCode, 200);
    assert.ok(res.writableEnded);
});
