import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { peekSession } from "../src/session.ts";
import type { ProxyOptions } from "../src/config.ts";

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-codex-compact-trigger-rebase-"));
process.env.XDG_CONFIG_HOME = testHome;
process.env.XDG_STATE_HOME = testHome;
process.env.XDG_DATA_HOME = testHome;
process.env.XDG_CACHE_HOME = testHome;

test("un-intercepted codex compaction_trigger passthrough schedules native compaction rebase on 2xx", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const prevCompact = process.env.BILI_CODEX_COMPACT;
    process.env.BILI_CODEX_COMPACT = "pass";

    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "resp_compact_ok",
                status: "completed",
                output: [{ type: "compaction", encrypted_content: "enc_native_compact_payload" }],
            }));
        });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upPort = (upstream.address() as { port: number }).port;

    const opts = {
        port: 0,
        host: "127.0.0.1",
        upstream: `http://127.0.0.1:${upPort}`,
        routes: {},
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions;
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const pPort = (proxy.address() as { port: number }).port;
    const sid = `codex-passthrough-rebase-${randomUUID()}`;

    try {
        const body = JSON.stringify({
            model: "gpt-5.2",
            stream: false,
            input: [
                { type: "message", role: "user", content: [{ type: "input_text", text: "first message" }] },
                { type: "compaction_trigger" },
            ],
        });
        const status = await new Promise<number>((resolve, reject) => {
            const req = http.request({
                hostname: "127.0.0.1",
                port: pPort,
                path: "/v1/responses",
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "content-length": String(Buffer.byteLength(body)),
                    "session-id": sid,
                    "user-agent": "codex_exec/0.147.0",
                },
            }, (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
            });
            req.on("error", reject);
            req.end(body);
        });
        assert.equal(status, 200);
        await new Promise((r) => setTimeout(r, 150));
        const session = peekSession(sid);
        assert.ok(session, "session should exist");
        const boundary = session.metadata.nativeCompactionBoundary as { pendingRebase?: boolean } | undefined;
        assert.equal(boundary?.pendingRebase, true, "un-intercepted compaction_trigger 2xx must arm nativeCompactionBoundary.pendingRebase");
    } finally {
        if (prevCompact === undefined) delete process.env.BILI_CODEX_COMPACT;
        else process.env.BILI_CODEX_COMPACT = prevCompact;
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
});
