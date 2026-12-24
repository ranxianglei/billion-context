import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.js";
import type { ProxyOptions } from "../src/config.js";
import { BILI_INTERNAL_SIDE_CALL_HEADER } from "../src/fetch-util.js";
import { SessionStore, _setStoreForTest } from "../src/persist.js";
import { _setForTest as setRegistryForTest } from "../src/registry.js";
import { _resetUpstreamThrottleForTest } from "../src/upstream-throttle.js";

process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

function closeServer(server: http.Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
}

function buildResponsesTurns(turnCount: number, charsPerMsg = 1400): Array<Record<string, unknown>> {
    const items: Array<Record<string, unknown>> = [];
    for (let i = 0; i < turnCount; i++) {
        items.push({
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `User turn ${i}: ${"x".repeat(charsPerMsg)}` }],
        });
        items.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: `Assistant reply ${i}: ${"y".repeat(charsPerMsg)}` }],
        });
    }
    items.push({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Final user question: please continue." }],
    });
    return items;
}

describe("WebSocket context_length_exceeded -> #1195 refold bridge & one-shot gate bypass", () => {
    it("intercepts WS pre-output response.failed context_length_exceeded, routes preflight summary over HTTP, bypasses one-shot gate, and completes cleanly", async () => {
        _resetUpstreamThrottleForTest();
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-ws-overflow-"));
        _setStoreForTest(new SessionStore({ enabled: false }));
        setRegistryForTest({});

        let wsAttemptCount = 0;
        let httpSummaryCount = 0;
        let leakedInternalHeader = false;

        const upstreamHttp = http.createServer(async (req, res) => {
            if (req.headers[BILI_INTERNAL_SIDE_CALL_HEADER] !== undefined) {
                leakedInternalHeader = true;
            }
            const chunks: Buffer[] = [];
            for await (const c of req) chunks.push(c as Buffer);
            const raw = Buffer.concat(chunks).toString("utf8");
            const body = JSON.parse(raw) as Record<string, unknown>;
            httpSummaryCount++;
            if (body.stream === true) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                const respId = `resp_sum_${httpSummaryCount}`;
                res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: respId, status: "in_progress", output: [] } })}\n\n`);
                const text = "<summary>Compressed turns summary preserving key decisions.</summary>";
                res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`);
                res.write(`event: response.completed\ndata: ${JSON.stringify({
                    type: "response.completed",
                    response: {
                        id: respId,
                        status: "completed",
                        output: [{ type: "message", id: `msg_sum_${httpSummaryCount}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }],
                        usage: { input_tokens: 500, output_tokens: 40, total_tokens: 540 },
                    },
                })}\n\n`);
                res.end();
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: `resp_sum_${httpSummaryCount}`,
                status: "completed",
                output: [{
                    type: "message",
                    id: `msg_sum_${httpSummaryCount}`,
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text: "<summary>Compressed turns summary preserving key decisions.</summary>" }],
                }],
                usage: { input_tokens: 500, output_tokens: 40, total_tokens: 540 },
            }));
        });

        const wss = new WebSocketServer({ server: upstreamHttp });
        wss.on("connection", (ws) => {
            ws.on("message", (data) => {
                const frame = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
                if (frame.type !== "response.create") return;
                wsAttemptCount++;
                const inputLen = Array.isArray(frame.input) ? frame.input.length : 0;
                if (wsAttemptCount === 1 || inputLen > 20) {
                    ws.send(JSON.stringify({
                        type: "response.created",
                        response: { id: `resp_fail_${wsAttemptCount}`, status: "in_progress", output: [] },
                    }));
                    ws.send(JSON.stringify({
                        type: "response.failed",
                        response: {
                            id: `resp_fail_${wsAttemptCount}`,
                            status: "failed",
                            output: [],
                            error: {
                                code: "context_length_exceeded",
                                message: "Your input exceeds the context window of this model (maximum context length is 12000 tokens).",
                            },
                        },
                    }));
                    return;
                }
                const okId = `resp_ok_${wsAttemptCount}`;
                ws.send(JSON.stringify({
                    type: "response.created",
                    response: { id: okId, status: "in_progress", output: [] },
                }));
                ws.send(JSON.stringify({
                    type: "response.completed",
                    response: {
                        id: okId,
                        status: "completed",
                        output: [{
                            type: "message",
                            id: `msg_ok_${wsAttemptCount}`,
                            role: "assistant",
                            status: "completed",
                            content: [{ type: "output_text", text: "Rescued after WS overflow refold!" }],
                        }],
                        usage: { input_tokens: 3200, output_tokens: 20, total_tokens: 3220 },
                    },
                }));
            });
        });

        upstreamHttp.listen(0, "127.0.0.1");
        await once(upstreamHttp, "listening");
        const upstreamPort = (upstreamHttp.address() as { port: number }).port;

        const config = defaultConfig(200_000);
        config.preserveRecentTokens = 0;
        const opts: ProxyOptions = {
            host: "127.0.0.1",
            port: 0,
            upstream: `http://127.0.0.1:${upstreamPort}`,
            routes: {},
            proxy: "",
            proxyMode: "direct",
            proxySource: "direct",
            proxyFallback: { explicitDirect: true, globalSource: "direct" },
            auxProxyFallback: { explicitDirect: true, globalSource: "direct" },
            modelContextLimit: 200_000,
            kernelConfig: config,
            compress: { injectTool: true, injectNudge: false },
            promptCache: { routing: "auto" },
            sessionHeader: "x-acp-session",
            log: true,
            logFile: path.join(tmp, "bili.log"),
            debug: false,
            passthrough: false,
            autoUpdate: false,
            mitm: { enabled: false, domains: [] },
        };
        const proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        try {
            const clientWs = new WebSocket(`ws://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/responses`, {
                headers: {
                    authorization: "Bearer test-token",
                    "user-agent": "codex_cli_rs/0.120.0",
                    "session-id": `ws-overflow-bridge-${Date.now()}`,
                },
            });
            await once(clientWs, "open");

            const receivedFrames: Array<Record<string, unknown>> = [];
            const turnDone = new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error("WS turn timed out")), 15_000);
                clientWs.on("message", (raw) => {
                    const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
                    receivedFrames.push(parsed);
                    if (parsed.type === "response.completed" || parsed.type === "response.failed" || parsed.type === "error") {
                        clearTimeout(timer);
                        resolve();
                    }
                });
            });

            clientWs.send(JSON.stringify({
                type: "response.create",
                model: "gpt-5.4",
                stream: true,
                input: buildResponsesTurns(16, 1500),
            }));

            await turnDone;
            clientWs.close();

            assert.equal(leakedInternalHeader, false, "internal side-call marker header must never leak onto upstream HTTP wire");
            assert.ok(httpSummaryCount >= 1, `expected preflight summarization over HTTP during WS refold, got ${httpSummaryCount}`);
            assert.ok(wsAttemptCount >= 2, `expected WS retry after #1195 refold, got ${wsAttemptCount}`);
            const terminal = receivedFrames[receivedFrames.length - 1];
            assert.equal(terminal?.type, "response.completed", `expected rescued response.completed, got ${JSON.stringify(terminal)}`);
        } finally {
            for (const c of wss.clients) c.terminate();
            wss.close();
            await closeServer(proxy);
            await closeServer(upstreamHttp);
            try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
        }
    });
});
