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
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { rmrf } from "./tmp-rm.ts";

function close(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function post(port: number, reqPath: string, body?: string): Promise<{ status: number; body: string }> {
    const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: string }>();
    const req = http.request(
        {
            host: "127.0.0.1",
            port,
            path: reqPath,
            method: "POST",
            headers: { host: `127.0.0.1:${port}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        },
        (res) => {
            let text = "";
            res.on("data", (c: Buffer) => { text += c.toString("utf8"); });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        },
    );
    req.once("error", reject);
    req.end(body);
    return promise;
}

test("#10020: storage gc/backup accept an omitted body and reject malformed JSON cleanly", async () => {
    const root = path.join(tmpdir(), `bili-issue10020-${process.pid}-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    const biliConfig = path.join(root, "billion-context.json");
    writeFileSync(biliConfig, '{"providers":{}}\n', "utf8");
    const prevConfig = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = biliConfig;
    setRegistryForTest({});
    const store = new SessionStore({ enabled: true, dir: path.join(root, "sessions") });
    _setStoreForTest(store);

    const opts: ProxyOptions = {
        port: 0,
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
    const port = (proxy.address() as { port: number }).port;
    try {
        const gcEmpty = await post(port, "/__bili/storage/gc?vacuum=full");
        assert.equal(gcEmpty.status, 200, `empty-body gc?vacuum=full must succeed: ${gcEmpty.body}`);
        assert.equal((JSON.parse(gcEmpty.body) as { ok?: unknown }).ok, true);

        const backupEmpty = await post(port, "/__bili/storage/backup");
        assert.equal(backupEmpty.status, 200, `empty-body backup must succeed: ${backupEmpty.body}`);
        assert.equal((JSON.parse(backupEmpty.body) as { ok?: unknown }).ok, true);

        const gcBody = await post(port, "/__bili/storage/gc?vacuum=full", "{}");
        assert.equal(gcBody.status, 200, `{} gc body must succeed: ${gcBody.body}`);
        assert.equal((JSON.parse(gcBody.body) as { ok?: unknown }).ok, true);

        const backupBody = await post(port, "/__bili/storage/backup", "{}");
        assert.equal(backupBody.status, 200, `{} backup body must succeed: ${backupBody.body}`);
        assert.equal((JSON.parse(backupBody.body) as { ok?: unknown }).ok, true);

        const gcNormal = await post(port, "/__bili/storage/gc", '{"archiveAfterDays":0}');
        assert.equal(gcNormal.status, 200, `normal gc body must succeed: ${gcNormal.body}`);
        assert.equal((JSON.parse(gcNormal.body) as { ok?: unknown }).ok, true);

        const customDst = path.join(root, "custom-backup.db");
        const backupNormal = await post(port, "/__bili/storage/backup", JSON.stringify({ dst: customDst }));
        assert.equal(backupNormal.status, 200, `normal backup body must succeed: ${backupNormal.body}`);
        const backupNormalJson = JSON.parse(backupNormal.body) as { ok?: unknown; path?: unknown };
        assert.equal(backupNormalJson.ok, true);
        assert.equal(backupNormalJson.path, customDst, "non-empty backup body dst must still be honored");

        const gcInvalid = await post(port, "/__bili/storage/gc", "{not-json");
        assert.equal(gcInvalid.status, 400);
        const gcInvalidJson = JSON.parse(gcInvalid.body) as { ok?: unknown; error?: unknown };
        assert.equal(gcInvalidJson.ok, false);
        assert.equal(gcInvalidJson.error, "invalid JSON body");
        assert.doesNotMatch(gcInvalid.body, /SyntaxError|Unexpected|at JSON\.parse/);

        const backupInvalid = await post(port, "/__bili/storage/backup", "{not-json");
        assert.equal(backupInvalid.status, 400);
        const backupInvalidJson = JSON.parse(backupInvalid.body) as { ok?: unknown; error?: unknown };
        assert.equal(backupInvalidJson.ok, false);
        assert.equal(backupInvalidJson.error, "invalid JSON body");
        assert.doesNotMatch(backupInvalid.body, /SyntaxError|Unexpected|at JSON\.parse/);
    } finally {
        process.env.BILI_CONFIG_FILE = prevConfig;
        proxy.closeAllConnections?.();
        await close(proxy);
        _resetStoreForTest();
        try { rmrf(root); } catch { /* best-effort */ }
    }
});
