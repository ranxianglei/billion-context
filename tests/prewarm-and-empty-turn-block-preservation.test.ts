import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { defaultConfig } from "acp-kernel";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { getSession, peekSession, shouldPreserveStateOnEmptyTurn } from "../src/session.ts";

type Item = Record<string, unknown>;

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-prewarm-subsec-home-"));
process.env.XDG_STATE_HOME = testHome;
process.env.XDG_DATA_HOME = testHome;
process.env.XDG_CACHE_HOME = testHome;
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

// Valid 1x1 transparent PNG base64 prefix + deterministic padding.
const PNG_1X1_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const user = (text: string): Item => ({
    type: "message",
    role: "user",
    content: [{ type: "input_text", text }],
});

const developer = (text: string): Item => ({
    type: "message",
    role: "developer",
    content: [{ type: "input_text", text }],
});

async function createCodexWsFixture() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-prewarm-subsec-"));
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});

    const wsUpstreamRows: Array<{ request: Item; headers: http.IncomingHttpHeaders }> = [];
    const httpUpstreamRows: Array<{ url: string; request: Item; headers: http.IncomingHttpHeaders }> = [];
    let serial = 0;

    const upstream = http.createServer((req, res) => {
        if (req.method !== "POST") {
            res.writeHead(404).end();
            return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const parsed = (raw ? JSON.parse(raw) : {}) as Item;
            httpUpstreamRows.push({ url: req.url ?? "", request: parsed, headers: req.headers });
            const url = req.url ?? "";
            res.setHeader("connection", "close");

            if (url.includes("/v1/responses")) {
                const id = `resp_http_${++serial}`;
                if (parsed.stream === true) {
                    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                    res.write(
                        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id, status: "in_progress", output: [] } })}\n\n`,
                    );
                    res.write(
                        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id, object: "response", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } })}\n\n`,
                    );
                    res.end();
                } else {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(
                        JSON.stringify({
                            id,
                            object: "response",
                            status: "completed",
                            output:
                                parsed.generate === false
                                    ? []
                                    : [
                                          {
                                              type: "message",
                                              id: `msg_${id}`,
                                              role: "assistant",
                                              status: "completed",
                                              content: [{ type: "output_text", text: `http-ok-${serial}` }],
                                          },
                                      ],
                            usage: { input_tokens: 120, output_tokens: 5, total_tokens: 125 },
                        }),
                    );
                }
                return;
            }

            if (url.includes("/v1/chat/completions")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                    JSON.stringify({
                        id: `chatcmpl_${++serial}`,
                        object: "chat.completion",
                        choices: [{ index: 0, message: { role: "assistant", content: "openai-ok" }, finish_reason: "stop" }],
                        usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
                    }),
                );
                return;
            }

            if (url.includes("/v1/messages")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                    JSON.stringify({
                        id: `msg_${++serial}`,
                        type: "message",
                        role: "assistant",
                        content: [{ type: "text", text: "anthropic-ok" }],
                        stop_reason: "end_turn",
                        usage: { input_tokens: 50, output_tokens: 5 },
                    }),
                );
                return;
            }

            if (url.includes(":generateContent")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                    JSON.stringify({
                        candidates: [{ content: { role: "model", parts: [{ text: "google-ok" }] }, finishReason: "STOP" }],
                        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 5, totalTokenCount: 55 },
                    }),
                );
                return;
            }

            res.writeHead(404).end();
        });
    });

    const wss = new WebSocketServer({ server: upstream });
    wss.on("connection", (peer, req) => {
        peer.on("message", (raw) => {
            const request = JSON.parse(raw.toString()) as Item;
            wsUpstreamRows.push({ request, headers: req.headers });
            const id = `resp_ws_${++serial}`;
            const send = (type: string, fields: Item): void => peer.send(JSON.stringify({ type, ...fields }));
            if (request.generate === false || (Array.isArray(request.input) && request.input.length === 0)) {
                send("response.created", { response: { id, status: "in_progress", output: [] } });
                send("response.completed", {
                    response: { id, status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } },
                });
                return;
            }
            const item: Item = {
                type: "message",
                id: `msg_${id}`,
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: `ws-ok-${serial}` }],
            };
            send("response.created", { response: { id, status: "in_progress", output: [] } });
            send("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } });
            send("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: `ws-ok-${serial}` });
            send("response.output_text.done", { item_id: item.id, output_index: 0, content_index: 0, text: `ws-ok-${serial}` });
            send("response.output_item.done", { output_index: 0, item });
            send("response.completed", {
                response: { id, object: "response", status: "completed", output: [item], usage: { input_tokens: 500, output_tokens: 10, total_tokens: 510 } },
            });
        });
    });

    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");

    const config = defaultConfig(200_000);
    config.preserveRecentTokens = 0;
    const opts: ProxyOptions = {
        host: "127.0.0.1",
        port: 0,
        upstream: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
        routes: {},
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
    await once(proxy, "listening");
    const proxyOrigin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const upstreamOrigin = opts.upstream;
    const sid = `codex-thread-${randomUUID()}`;

    const openPeer = async (): Promise<WebSocket> => {
        const client = new WebSocket(`${proxyOrigin.replace(/^http/, "ws")}/bili/${upstreamOrigin}/v1/responses`, {
            headers: {
                authorization: "Bearer fake-credential",
                "session-id": sid,
                "thread-id": sid,
                "openai-beta": "responses_websockets=2026-02-06",
                "user-agent": "codex_exec/0.162.1 (Windows 10.0.26300; x86_64) windows-terminal (codex_exec; 0.162.1)",
                originator: "codex_exec",
            },
        });
        await once(client, "open");
        return client;
    };

    const makeFrame = (input: Item[], extra: Item = {}): string =>
        JSON.stringify({
            type: "response.create",
            model: "gpt-5.2",
            instructions: "You are Codex",
            store: false,
            stream: true,
            prompt_cache_key: sid,
            tools: [],
            input,
            client_metadata: { session_id: sid, thread_id: sid },
            ...extra,
        });

    const exchange = (payload: string, client: WebSocket): Promise<Item[]> => {
        client.send(payload);
        return new Promise((resolve, reject) => {
            const events: Item[] = [];
            const cleanup = (): void => {
                clearTimeout(timer);
                client.off("message", onMessage);
                client.off("close", onClose);
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error("WS turn timed out"));
            }, 15_000);
            const onClose = (): void => {
                cleanup();
                reject(new Error("WS client closed"));
            };
            const onMessage = (raw: WebSocket.RawData): void => {
                const event = JSON.parse(raw.toString()) as Item;
                events.push(event);
                if (["response.completed", "response.failed", "response.incomplete", "error"].includes(String(event.type))) {
                    cleanup();
                    resolve(events);
                }
            };
            client.on("message", onMessage);
            client.once("close", onClose);
        });
    };

    const peer = await openPeer();
    return {
        sid,
        proxyOrigin,
        upstreamOrigin,
        wsUpstreamRows,
        httpUpstreamRows,
        peer,
        openPeer,
        makeFrame,
        exchange,
        close: async () => {
            peer.terminate();
            for (const c of wss.clients) c.terminate();
            proxy.closeAllConnections?.();
            upstream.closeAllConnections?.();
            await Promise.all([
                new Promise<void>((r) => proxy.close(() => r())),
                new Promise<void>((r) => upstream.close(() => r())),
            ]);
            wss.close();
        },
    };
}

const completedResponse = (events: Item[]): Item => {
    const ev = events.find((e) => e.type === "response.completed");
    assert.ok(ev, `expected response.completed, got ${JSON.stringify(events)}`);
    return ev.response as Item;
};

test("non-empty generate:false WS & HTTP prewarms AND 4-protocol zero-message probes preserve active blocks", { timeout: 30_000 }, async () => {
    const fx = await createCodexWsFixture();
    try {
        // 1. Build a real folded Codex WS session with 1 active compression block.
        const replay: Item[] = [];
        const play = async (text: string): Promise<void> => {
            const reply = completedResponse(await fx.exchange(fx.makeFrame([...replay, user(text)]), fx.peer));
            replay.push(user(text));
            const assistantMsg = Array.isArray(reply.output)
                ? (reply.output.find((it) => it && typeof it === "object" && (it as Item).type === "message") as Item | undefined)
                : undefined;
            if (assistantMsg) replay.push(assistantMsg);
        };

        await play("project goal: keep active fold blocks across codex-rs prewarm probes");
        await play("BULKY-RAW-PAYLOAD " + "compressible-token-filler ".repeat(1200));
        const sentInput = fx.wsUpstreamRows.at(-1)!.request.input as Item[];
        const tagged = JSON.stringify(sentInput.find((it) => JSON.stringify(it).includes("BULKY-RAW-PAYLOAD")));
        const ref = tagged.match(/<acp[^>]*>(m\d+)<\/acp>/)?.[1];
        assert.ok(ref, `expected acp ref tag in ${tagged.slice(-240)}`);
        for (let i = 0; i < 4; i++) await play(`follow-up turn ${i}`);

        const compressArgs = {
            content: [
                {
                    startId: ref,
                    endId: ref,
                    summary: "PRESERVED-FOLD-SUMMARY: bulky raw payload compressed cleanly and must survive prewarm probes.",
                },
            ],
        };
        const toolRes = await fetch(`${fx.proxyOrigin}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: fx.sid, tool: "compress", args: compressArgs }),
        });
        const toolJson = (await toolRes.json()) as { ok: boolean; result: string };
        assert.equal(toolJson.ok, true);

        replay.push(
            { type: "function_call", id: "fc_cmp", call_id: "call_cmp", name: "compress", arguments: JSON.stringify(compressArgs) },
            { type: "function_call_output", call_id: "call_cmp", output: toolJson.result },
        );
        await play("verify fold is active");

        const sessionBefore = peekSession(fx.sid);
        assert.ok(sessionBefore);
        assert.equal(sessionBefore.state.blocks.filter((b) => b.active).length, 1);
        const tailLenBefore = sessionBefore.lastMessages?.length ?? 0;
        assert.ok(tailLenBefore >= 8);
        const requestsBefore = sessionBefore.stats.requests;

        // 2. Simulate codex-rs reconnect sending a NON-EMPTY `generate: false` prewarm
        // carrying `[developer, additional_tools]` (the exact 09:47:17.365 conn=23 shape!).
        const peer2 = await fx.openPeer();
        try {
            const prewarmInput: Item[] = [
                developer("Standing Codex harness developer instructions"),
                {
                    type: "additional_tools",
                    tools: [{ type: "function", name: "mcp__magpie__search", description: "extra tool", parameters: { type: "object" } }],
                },
            ];
            const warmResp = completedResponse(await fx.exchange(fx.makeFrame(prewarmInput, { generate: false }), peer2));
            assert.equal(warmResp.status, "completed");

            assert.equal(
                sessionBefore.state.blocks.filter((b) => b.active).length,
                1,
                "WS non-empty generate:false prewarm MUST NOT deactivate active blocks",
            );
            assert.equal(
                sessionBefore.lastMessages?.length,
                tailLenBefore,
                "WS non-empty generate:false prewarm MUST NOT wipe session.lastMessages to []",
            );
            assert.equal(sessionBefore.stats.requests, requestsBefore, "prewarm bypasses conversational turn accounting");

            // 3. HTTP /v1/responses generate:false prewarm also relays verbatim without wiping blocks.
            const httpWarm = await fetch(`${fx.proxyOrigin}/v1/responses`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "session-id": fx.sid,
                    "user-agent": "codex_cli_rs/0.162.1",
                },
                body: JSON.stringify({
                    model: "gpt-5.2",
                    generate: false,
                    stream: false,
                    input: prewarmInput,
                }),
            });
            assert.equal(httpWarm.status, 200);
            assert.equal(sessionBefore.state.blocks.filter((b) => b.active).length, 1);
            assert.equal(sessionBefore.lastMessages?.length, tailLenBefore);

            // 4. Even a normal `generate: true` zero-CoreMessage request (only developer/system items,
            // 0 conversational user/assistant messages) across all 4 protocol endpoints preserves
            // active blocks and `session.lastMessages` via `shouldPreserveStateOnEmptyTurn`.
            assert.equal(shouldPreserveStateOnEmptyTurn([], [], sessionBefore, false), true);
            assert.equal(shouldPreserveStateOnEmptyTurn([], [], sessionBefore, true), false);

            const commonHeaders = {
                "content-type": "application/json",
                "x-acp-session": fx.sid,
            };
            const respZero = await fetch(`${fx.proxyOrigin}/v1/responses`, {
                method: "POST",
                headers: commonHeaders,
                body: JSON.stringify({ model: "gpt-5.2", stream: false, input: [developer("system-only probe")] }),
            });
            assert.equal(respZero.status, 200);
            assert.equal(sessionBefore.state.blocks.filter((b) => b.active).length, 1);
            assert.equal(sessionBefore.lastMessages?.length, tailLenBefore);

            // Seed a cross-protocol active-block session and send zero-message requests to OpenAI, Anthropic, and Google lanes.
            for (const proto of ["openai", "anthropic", "google"] as const) {
                const protoSid = `zero-msg-${proto}-${randomUUID()}`;
                const s = getSession(protoSid);
                s.state.blocks = structuredClone(sessionBefore.state.blocks);
                s.lastMessages = structuredClone(sessionBefore.lastMessages);

                if (proto === "openai") {
                    const r = await fetch(`${fx.proxyOrigin}/v1/chat/completions`, {
                        method: "POST",
                        headers: { "content-type": "application/json", "x-acp-session": protoSid },
                        body: JSON.stringify({ model: "gpt-4.1", stream: false, messages: [{ role: "system", content: "sys only" }] }),
                    });
                    assert.equal(r.status, 200);
                } else if (proto === "anthropic") {
                    const r = await fetch(`${fx.proxyOrigin}/v1/messages`, {
                        method: "POST",
                        headers: { "content-type": "application/json", "x-acp-session": protoSid },
                        body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 32, system: "sys only", messages: [] }),
                    });
                    assert.equal(r.status, 200);
                } else {
                    const r = await fetch(`${fx.proxyOrigin}/v1beta/models/gemini-2.5-pro:generateContent`, {
                        method: "POST",
                        headers: { "content-type": "application/json", "x-acp-session": protoSid },
                        body: JSON.stringify({ systemInstruction: { parts: [{ text: "sys only" }] }, contents: [] }),
                    });
                    assert.equal(r.status, 200);
                }
                assert.equal(s.state.blocks.filter((b) => b.active).length, 1, `${proto} zero-message request wiped active blocks`);
                assert.equal(s.lastMessages?.length, tailLenBefore, `${proto} zero-message request wiped lastMessages`);
            }

            // 5. Real continuation turn on peer2 still renders the folded summary and hides BULKY-RAW-PAYLOAD!
            completedResponse(await fx.exchange(fx.makeFrame([...replay, user("turn after prewarm")]), peer2));
            const outboundAfterPrewarm = JSON.stringify(fx.wsUpstreamRows.at(-1)!.request.input);
            assert.ok(outboundAfterPrewarm.includes("PRESERVED-FOLD-SUMMARY"));
            assert.ok(!outboundAfterPrewarm.includes("BULKY-RAW-PAYLOAD"));
        } finally {
            peer2.terminate();
        }
    } finally {
        await fx.close();
    }
});

