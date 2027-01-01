import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createCore } from "acp-kernel";
import { loadOptions } from "../src/config.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { handleAdminRoute } from "../src/server/admin.ts";

const host = "127.0.0.1";
const health = "/__bili/health";
const liveness = { "x-bili-health-probe": "liveness" };

async function admin(t: TestContext) {
    const opts = loadOptions({ BILI_UPSTREAM_PROXY_MODE: "direct" });
    let lookups = 0;
    opts.auxProxyFallback = {
        get httpsProxy() {
            lookups++;
            return "http://aux.invalid:3128";
        },
    };
    const ctx: Parameters<typeof handleAdminRoute>[2] = {
        opts, core: createCore(), config: opts.kernelConfig, log: () => {},
        instanceId: "fixture", instanceStartedAt: Date.now(), initialWatcherPid: 42, proxyWatchers: new Set([42]),
        bootReady: () => true,
        requestShutdown: () => server.close(),
        isShuttingDown: () => !server.listening,
    };
    let handled: Promise<void>;
    const server = http.createServer((req, res) => {
        handled = handleAdminRoute(req, res, ctx);
        handled.catch(() => res.destroy());
    });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    t.after(() => {
        agent.destroy();
        server.closeAllConnections();
        if (server.listening) server.close();
    });
    server.listen(0, host);
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const { port } = address;
    async function request(headers: Record<string, string> = {}, path = health, method = "GET") {
        const req = http.request({ host, port, path, method, headers, agent, signal: AbortSignal.timeout(5_000) });
        const response = once(req, "response");
        req.end();
        const [res] = await response as [http.IncomingMessage];
        let data = "";
        for await (const chunk of res) data += chunk;
        await handled;
        return { status: res.statusCode, headers: res.headers, body: JSON.parse(data), reused: req.reusedSocket };
    }
    return { ctx, server, request, lookups: () => lookups };
}

test("only explicit liveness skips auxiliary proxy discovery, after management and boot gates", async (t) => {
    const { ctx, request, lookups } = await admin(t);
    assert.equal((await request({ ...liveness, origin: "https://foreign.invalid" })).status, 403);
    assert.equal((await request({ ...liveness, "x-bili-tunnel": "1" })).status, 403);
    ctx.bootReady = () => false;
    const boot = await request(liveness);
    assert.equal(boot.status, 503);
    assert.deepEqual(boot.body, { ok: false, reason: "starting" });
    ctx.bootReady = () => true;
    const live = await request(liveness);
    assert.equal(live.status, 200);
    assert.equal(lookups(), 0);
    const { auxProxy, auxProxySource, ...identity } = (await request()).body;
    assert.equal(auxProxy, "http://aux.invalid:3128/");
    assert.equal(auxProxySource, "HTTPS_PROXY");
    assert.equal(identity.pid, process.pid);
    assert.deepEqual(identity.watchdog, { armed: true, parentPid: 42, watchers: [42] });
    assert.deepEqual(live.body, identity);
    assert.equal(live.headers.connection, "keep-alive");
    assert.equal((await request({ "x-bili-health-probe": "other" })).body.auxProxy, auxProxy);
});

for (const probe of ["ordinary", "liveness"]) {
    test(probe + " health closes a reused socket after shutdown releases the listener", async (t) => {
        const { server, request, lookups } = await admin(t);
        assert.equal((await request(liveness)).status, 200);
        const before = lookups();
        const closed = once(server, "close", { signal: AbortSignal.timeout(5_000) });
        const shutdown = await request({}, "/__bili/shutdown", "POST");
        assert.equal(shutdown.status, 202);
        assert.equal(shutdown.reused, true);
        assert.equal(server.listening, false);
        const reply = await request(probe === "liveness" ? liveness : {});
        assert.equal(reply.reused, true);
        assert.equal(reply.status, 503);
        assert.deepEqual(reply.body, { ok: false, reason: "draining" });
        assert.equal(reply.headers.connection, "close");
        assert.equal(lookups(), before);
        await closed;
    });
}

test("ordinary health rechecks shutdown after proxy discovery", async (t) => {
    const { server, request } = await admin(t);
    server.once("request", () => server.close());
    const reply = await request();
    assert.equal(reply.status, 503);
    assert.deepEqual(reply.body, { ok: false, reason: "draining" });
    assert.equal(reply.headers.connection, "close");
});

test("status still returns session diagnostics when its reads complete normally", async (t) => {
    const { request } = await admin(t);
    const reply = await request({}, "/__bili/status");
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body.splitSessions, []);
    assert.equal(reply.body.conflicts.sessions, 0);
});

for (const path of [health, "/__bili/status"]) {
    test(path + " respects a watchdog response that wins during an async read", async (t) => {
        const { server, request } = await admin(t);
        server.once("request", (_req, res) => {
            if (!res.headersSent) res.writeHead(504).end("{}");
        });
        assert.equal((await request({}, path)).status, 504);
    });
}

test("only Windows loopback at the five-second keep-alive budget extends the internal buffer", async () => {
    setRegistryForTest({});
    const previous = process.env.BILI_KEEP_ALIVE_TIMEOUT_MS;
    const native = http.createServer().keepAliveTimeoutBuffer;
    try {
        for (const ms of [5_000, 300]) {
            process.env.BILI_KEEP_ALIVE_TIMEOUT_MS = String(ms);
            const server = await startServer({
                ...loadOptions({ BILI_UPSTREAM_PROXY_MODE: "direct" }), host, port: 0, logFile: "off", log: false,
                autoUpdate: false, advisoryCheck: false, releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
            });
            try {
                if (!server.listening) await once(server, "listening");
                const extended = process.platform === "win32" && ms === 5_000 && typeof native === "number";
                assert.equal(server.keepAliveTimeout, ms);
                assert.equal(server.keepAliveTimeoutBuffer, extended ? Math.max(native, 5_000) : native);
            } finally {
                await new Promise<void>((resolve) => server.close(() => resolve()));
            }
        }
    } finally {
        if (previous === undefined) delete process.env.BILI_KEEP_ALIVE_TIMEOUT_MS;
        else process.env.BILI_KEEP_ALIVE_TIMEOUT_MS = previous;
    }
});
