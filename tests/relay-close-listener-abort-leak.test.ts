import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { ResponsesWsResponse } from "../src/responses-ws.ts";
import type { ProxyOptions } from "../src/config.ts";

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-relay-listener-leak-"));
process.env.XDG_CONFIG_HOME = testHome;
process.env.XDG_STATE_HOME = testHome;
process.env.XDG_DATA_HOME = testHome;
process.env.XDG_CACHE_HOME = testHome;

test("ResponsesWsResponse.end() drops all event listeners and clears retained buffer", () => {
    const sent: string[] = [];
    const fakePeer = {
        readyState: 1, // WebSocket.OPEN
        send: (data: string) => sent.push(data),
    };
    const fakeReq = { socket: null } as unknown as http.IncomingMessage;
    const res = new ResponsesWsResponse(fakeReq, fakePeer as never);
    let closeCalls = 0;
    let finishCalls = 0;
    res.on("close", () => { closeCalls++; });
    res.on("finish", () => { finishCalls++; });
    assert.equal(res.listenerCount("close"), 1);
    assert.equal(res.listenerCount("finish"), 1);

    res.end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n');

    assert.equal(finishCalls, 1);
    assert.equal(closeCalls, 1);
    assert.equal(res.listenerCount("close"), 0, "close listeners must be released after end()");
    assert.equal(res.listenerCount("finish"), 0, "finish listeners must be released after end()");
    assert.equal(sent.length, 1);
});

test("forward() detaches its close listener in finally so response objects do not retain relay closures", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});

    const upstream = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "resp_ok", status: "completed", output: [] }));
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

    const observedResponses: http.ServerResponse[] = [];
    proxy.on("request", (req, res) => {
        if (req.url === "/v1/responses") observedResponses.push(res);
    });

    try {
        const body = JSON.stringify({
            model: "gpt-5.2",
            stream: false,
            input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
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
                    "session-id": "listener-leak-check",
                },
            }, (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
            });
            req.on("error", reject);
            req.end(body);
        });
        assert.equal(status, 200);
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(observedResponses.length, 1);
        const closeListeners = observedResponses[0].listeners("close");
        const leakedRelayListener = closeListeners.some((fn) => fn.name === "onClientClose" || fn.name === "onPreflightClose");
        assert.equal(leakedRelayListener, false, "forward/preflight close listeners must be removed after request finishes");
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
});
