import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import WebSocket from "ws";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    DecodedRequestAdmission,
    DecodedRequestBusyError,
    LARGE_DECODED_ADMISSION_BYTES,
} from "../src/request-body-budget.ts";

process.env.NODE_ENV = "test";

function proxyOptions(routes: Record<string, object>, window = 400_000): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: routes as ProxyOptions["routes"],
        modelContextLimit: window,
        kernelConfig: defaultConfig(window, {
            preserveRecentMessages: 2,
            preserveRecentTokens: 2000,
            compress: { minCompressRange: 1000, maxSummaryLength: 20000, minSummaryLength: 50 },
        }),
        compress: { injectTool: true, injectNudge: true },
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
        promptCache: { routing: "auto" },
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions;
}

test("DecodedRequestAdmission.waitAndObserve queues behind active slots in FIFO order, honors AbortSignal, and bounds timeout", async () => {
    const a = new DecodedRequestAdmission();
    const b = new DecodedRequestAdmission();
    const c = new DecodedRequestAdmission();
    const d = new DecodedRequestAdmission();
    const overBand = LARGE_DECODED_ADMISSION_BYTES + 1024;
    try {
        a.observe(overBand);
        b.observe(overBand);
        // Synchronous observe still throws DecodedRequestBusyError immediately when 2 slots are held.
        assert.throws(() => c.observe(overBand), DecodedRequestBusyError);

        const waitAndObserve = (c as unknown as {
            waitAndObserve?: (bytes: number, opts?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<void>;
        }).waitAndObserve;
        assert.equal(typeof waitAndObserve, "function", "DecodedRequestAdmission must expose waitAndObserve");

        // Aborted waiter rejects without leaking or stealing a slot.
        const ac = new AbortController();
        const abortedPromise = waitAndObserve!.call(d, overBand, { signal: ac.signal, timeoutMs: 5000 });
        ac.abort();
        await assert.rejects(abortedPromise, (err: unknown) => err instanceof Error && err.name === "AbortError");

        // Timed-out waiter throws DecodedRequestBusyError when slots stay pinned past timeoutMs.
        const e = new DecodedRequestAdmission();
        await assert.rejects(
            (e as unknown as { waitAndObserve: typeof waitAndObserve }).waitAndObserve!(overBand, { timeoutMs: 40 }),
            DecodedRequestBusyError,
        );

        // Releasing slot `a` wakes queued waiter `c` cleanly.
        let cAdmitted = false;
        const cWait = waitAndObserve!.call(c, overBand, { timeoutMs: 5000 }).then(() => {
            cAdmitted = true;
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(cAdmitted, false, "waiter stays queued while 2 slots remain held");
        a.release();
        await cWait;
        assert.equal(cAdmitted, true, "waiter acquires slot as soon as active decode/prepare releases");
    } finally {
        a.release();
        b.release();
        c.release();
        d.release();
    }
});

test("e2e >32MiB multi-agent concurrency: upstream SSE streaming does not hold decode slots or 503 concurrent HTTP / WebSocket turns", { timeout: 30_000 }, async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});

    // Upstream holds each SSE response open for 700ms after receiving the request body,
    // simulating model reasoning / streaming latency (`stream silent 15000ms`).
    let activeStreams = 0;
    let peakConcurrentStreams = 0;
    const upstream = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            activeStreams++;
            if (activeStreams > peakConcurrentStreams) peakConcurrentStreams = activeStreams;
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(": keep-alive\n\n");
            setTimeout(() => {
                activeStreams--;
                res.end(
                    `event: response.completed\ndata: ${JSON.stringify({
                        type: "response.completed",
                        response: {
                            id: `resp_${Math.random().toString(36).slice(2, 10)}`,
                            status: "completed",
                            output: [
                                {
                                    type: "message",
                                    role: "assistant",
                                    content: [{ type: "output_text", text: "ok" }],
                                },
                            ],
                            usage: { input_tokens: 120, output_tokens: 4, total_tokens: 124 },
                        },
                    })}\n\n`,
                );
            }, 700);
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const proxy = await startServer(
        proxyOptions({ [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-6.3-astra": { context: 400_000 } } } }, 400_000),
    );
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        // Build a >32 MiB image-bearing Responses body (~33.5 MiB) matching real Codex screenshot replays.
        const fakePngB64 = "A".repeat(33 * 1024 * 1024);
        const makeBody = (sid: string) =>
            JSON.stringify({
                model: "gpt-6.3-astra",
                stream: true,
                input: [
                    {
                        type: "message",
                        role: "user",
                        content: [
                            { type: "input_text", text: `turn for ${sid}` },
                            { type: "input_image", image_url: `data:image/png;base64,${fakePngB64}` },
                        ],
                    },
                ],
            });

        const httpUrl = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/responses`;
        const bodyA = makeBody("sess-a");
        const bodyB = makeBody("sess-b");
        const bodyC = makeBody("sess-c");
        assert.ok(Buffer.byteLength(bodyA) > LARGE_DECODED_ADMISSION_BYTES, "fixture must exceed 32 MiB band");

        // Fire 3 >32 MiB HTTP turns concurrently PLUS 1 >32 MiB WebSocket response.create turn!
        const postTurn = async (sid: string, body: string) => {
            const r = await fetch(httpUrl, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "user-agent": "codex_cli_rs/0.118.0",
                    session_id: sid,
                },
                body,
            });
            const text = await r.text();
            return { status: r.status, text };
        };

        const wsTurn = () =>
            new Promise<{ ok: boolean; frames: string[] }>((resolve, reject) => {
                const wsUrl = `ws://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/responses`;
                const ws = new WebSocket(wsUrl, {
                    headers: { "user-agent": "codex_cli_rs/0.118.0", "session-id": "sess-ws" },
                    maxPayload: 128 * 1024 * 1024,
                });
                const frames: string[] = [];
                ws.on("open", () => {
                    ws.send(
                        JSON.stringify({
                            type: "response.create",
                            model: "gpt-6.3-astra",
                            input: [
                                {
                                    type: "message",
                                    role: "user",
                                    content: [
                                        { type: "input_text", text: "ws turn" },
                                        { type: "input_image", image_url: `data:image/png;base64,${fakePngB64}` },
                                    ],
                                },
                            ],
                        }),
                    );
                });
                ws.on("message", (data) => {
                    const str = data.toString();
                    frames.push(str);
                    if (str.includes('"response.completed"')) {
                        ws.close();
                        resolve({ ok: true, frames });
                    } else if (str.includes('"type":"error"')) {
                        ws.close();
                        resolve({ ok: false, frames });
                    }
                });
                ws.on("error", reject);
            });

        const [resA, resB, resC, resWs] = await Promise.all([
            postTurn("sess-a", bodyA),
            postTurn("sess-b", bodyB),
            postTurn("sess-c", bodyC),
            wsTurn(),
        ]);

        assert.equal(resA.status, 200, `sess-a expected 200, got ${resA.status}: ${resA.text.slice(0, 200)}`);
        assert.equal(resB.status, 200, `sess-b expected 200, got ${resB.status}: ${resB.text.slice(0, 200)}`);
        assert.equal(resC.status, 200, `sess-c must NOT 503 with large decoded request budget is busy, got ${resC.status}: ${resC.text.slice(0, 200)}`);
        assert.equal(resWs.ok, true, `ws turn must NOT receive 503 error frame: ${resWs.frames.join(" | ").slice(0, 300)}`);
        assert.ok(peakConcurrentStreams >= 3, `upstream should serve >=3 concurrent streams simultaneously after local prepare releases slots (peak=${peakConcurrentStreams})`);
    } finally {
        proxy.close();
        proxy.closeAllConnections?.();
        upstream.close();
        upstream.closeAllConnections?.();
    }
});
