import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { rmrf } from "./tmp-rm.ts";

/** #9180 review blocker: the session-gate route is reached over real HTTP by
 *  the plugin (GET always carries ?sessionId=...). A bare `req.url === path`
 *  guard 404'd every read, so a persisted opt-out could never be learned back
 *  and the UI switch read as permanently off. These tests drive the ACTUAL
 *  admin route (startServer + a real SessionStore) — the seam every other
 *  gate test stubs — so this class of bug cannot hide behind stubs again. */

function close(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function gateRequest(
    port: number,
    method: string,
    urlPath: string,
    body?: string,
): Promise<{ status: number; body: string }> {
    const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: string }>();
    const headers: Record<string, string> = { host: `127.0.0.1:${port}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const req = http.request(
        { host: "127.0.0.1", port, method, path: urlPath, headers },
        (res) => {
            let acc = "";
            res.on("data", (c: Buffer) => { acc += c.toString("utf8"); });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: acc }));
        },
    );
    req.once("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
    return promise;
}

test("session-gate HTTP route: GET matches with a query, POST persists, read-back works", async () => {
    const root = path.join(tmpdir(), `bili-gate-route-${process.pid}-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    const biliConfig = path.join(root, "billion-context.json");
    writeFileSync(biliConfig, '{"providers":{}}\n', "utf8");
    const prevConfig = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = biliConfig;
    _setStoreForTest(new SessionStore({ dir: root, enabled: true }));
    setRegistryForTest({});

    const port = 8317 + (process.pid % 500);
    const opts: ProxyOptions = {
        port,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1:1",
        routes: {},
        proxy: "",
        proxyMode: "direct",
        proxySource: "direct",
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
    };
    const proxy = await startServer(opts);
    if (!proxy.listening) await once(proxy, "listening");
    const actualPort = (proxy.address() as { port: number }).port;
    try {
        // 1. GET with a query string matches the route (the blocker: a bare ===
        //    guard 404'd this, sending every real read to the isAdminPath fallthrough).
        const get1 = await gateRequest(actualPort, "GET", "/__bili/plugin/session-gate?sessionId=s1");
        assert.equal(get1.status, 200, "GET with ?sessionId= must match the route, not 404");
        assert.deepEqual(JSON.parse(get1.body), { ok: true, sessionId: "s1", enabled: true }, "absent row reads open");

        // 2. POST an opt-out.
        const post = await gateRequest(actualPort, "POST", "/__bili/plugin/session-gate", JSON.stringify({ sessionId: "s1", enabled: false }));
        assert.equal(post.status, 200);
        assert.deepEqual(JSON.parse(post.body), { ok: true, sessionId: "s1", enabled: false });

        // 3. GET reads the persisted opt-out back — the core promise of the
        //    SQLite migration: write → read works across the HTTP seam.
        const get2 = await gateRequest(actualPort, "GET", "/__bili/plugin/session-gate?sessionId=s1");
        assert.equal(get2.status, 200);
        assert.deepEqual(JSON.parse(get2.body), { ok: true, sessionId: "s1", enabled: false }, "persisted opt-out must read back");

        // 4. A different session is unaffected (still open by default).
        const get3 = await gateRequest(actualPort, "GET", "/__bili/plugin/session-gate?sessionId=s2");
        assert.equal(get3.status, 200);
        assert.deepEqual(JSON.parse(get3.body), { ok: true, sessionId: "s2", enabled: true });

        // 5. Blank sessionId → 400 (validation still live on the matched route).
        const bad = await gateRequest(actualPort, "GET", "/__bili/plugin/session-gate?sessionId=");
        assert.equal(bad.status, 400);
    } finally {
        process.env.BILI_CONFIG_FILE = prevConfig;
        _resetStoreForTest();
        proxy.closeAllConnections?.();
        await close(proxy);
        try { rmrf(root); } catch { /* best-effort */ }
    }
});
