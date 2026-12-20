import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

// #8966 direction 3: with the egress plane ON (eg mode, the default since the
// 2026-12-09 owner ruling), bili is STRICT about a body it cannot decode — a 400,
// never the #619 verbatim relay. The 1 MiB streaming floor must not decide this:
// a corrupt body is rejected at any size in eg mode, because the upstream could
// not attribute relayed bytes to any rid anyway. (The lenient #619 relay survives
// for the egress-plane-OFF lane; see tests/decode-fail-passthrough.test.ts.)
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_RECEIVE_BODY_BYTES = "104857600";
process.env.BILI_DECODED_BODY_BYTES = "209715200";
process.env.BILI_OUTBOUND_BODY_BYTES = "104857600";

type Captured = { url: string; headers: http.IncomingHttpHeaders; body: Buffer };

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

function close(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("eg mode (egress plane ON): undecodable content-encoding body is a strict 400, never relayed verbatim", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const captured: Captured[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            captured.push({ url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await listen(upstream);
    const upstreamPort = (upstream.address() as { port: number }).port;
    const opts: ProxyOptions = {
        port: 0,
        proxy: "",
        proxyFallback: { explicitDirect: true, globalSource: "direct" },
        auxProxyFallback: { explicitDirect: true, globalSource: "direct" },
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {
            [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-5": { context: 400_000 } } },
        },
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: true },
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    await listen(proxy);
    const proxyPort = (proxy.address() as { port: number }).port;
    const base = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}`;
    const badBody = Buffer.from("definitely-not-a-gzip-stream", "utf8");
    try {
        const res = await fetch(`${base}/v1/messages`, {
            method: "POST",
            headers: {
                "content-encoding": "gzip",
                "content-type": "application/json",
            },
            body: badBody,
        });
        // eg mode: a decode failure is a strict 400 — the body is NEVER relayed.
        assert.equal(res.status, 400);
        await res.arrayBuffer();
        assert.equal(captured.length, 0, "eg mode must not relay an undecodable body upstream");
    } finally {
        await close(proxy);
        await close(upstream);
    }
});
