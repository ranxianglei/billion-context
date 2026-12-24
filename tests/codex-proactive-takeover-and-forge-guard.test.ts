import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.js";
import type { ProxyOptions } from "../src/config.js";
import { CODEX_COMPACT_PROMPT_ANCHOR } from "../src/codex-compact.js";
import { SessionStore, _setStoreForTest } from "../src/persist.js";
import { _setForTest as setRegistryForTest } from "../src/registry.js";
import { _resetUpstreamThrottleForTest } from "../src/upstream-throttle.js";
import { getSessionAsync } from "../src/session.js";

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

describe("Codex proactive preflight takeover, /backend-api/codex SSE summary, and codexForge guard", () => {
    it("keeps preflight armed across multi-fold Codex sessions, uses stream:true without max_output_tokens on /backend-api/codex/, and forges 0-block takeover locally", async () => {
        _resetUpstreamThrottleForTest();
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-codex-takeover-"));
        _setStoreForTest(new SessionStore({ enabled: false }));
        setRegistryForTest({});

        let summaryCalls = 0;
        let sawNonStreamCodexBackendSummary = false;
        let sawMaxOutputTokensOnCodexBackend = false;
        let upstreamCompactionPromptHits = 0;

        const upstream = http.createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const c of req) chunks.push(c as Buffer);
            const raw = Buffer.concat(chunks).toString("utf8");
            const body = JSON.parse(raw) as Record<string, unknown>;

            if (raw.includes(CODEX_COMPACT_PROMPT_ANCHOR)) {
                upstreamCompactionPromptHits++;
            }

            const isSummary =
                !raw.includes(CODEX_COMPACT_PROMPT_ANCHOR) &&
                (!Array.isArray(body.tools) || body.tools.length === 0);

            if (isSummary) {
                summaryCalls++;
                if ((req.url ?? "").includes("/backend-api/codex/")) {
                    if (body.stream !== true) sawNonStreamCodexBackendSummary = true;
                    if (body.max_output_tokens !== undefined) sawMaxOutputTokensOnCodexBackend = true;
                }
                const id = `resp_sum_${summaryCalls}`;
                const text = `Summary of folded segment #${summaryCalls}: preserved architecture, state, and key decisions.`;
                if (body.stream === true) {
                    res.writeHead(200, { "content-type": "text/event-stream" });
                    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id, status: "in_progress", output: [] } })}\n\n`);
                    res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`);
                    res.write(`event: response.completed\ndata: ${JSON.stringify({
                        type: "response.completed",
                        response: {
                            id,
                            status: "completed",
                            output: [{ type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }],
                            usage: { input_tokens: 400, output_tokens: 30, total_tokens: 430 },
                        },
                    })}\n\n`);
                    res.end();
                    return;
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id,
                    status: "completed",
                    output: [{ type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }],
                    usage: { input_tokens: 400, output_tokens: 30, total_tokens: 430 },
                }));
                return;
            }

            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "resp_main_1",
                status: "completed",
                output: [{
                    type: "message",
                    id: "msg_main_1",
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text: "Completed with reversible blocks!" }],
                }],
                usage: { input_tokens: 4200, output_tokens: 20, total_tokens: 4220 },
            }));
        });

        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const upstreamPort = (upstream.address() as { port: number }).port;

        const upstreamBase = `http://127.0.0.1:${upstreamPort}/backend-api/codex`;
        const config = defaultConfig(16_000);
        config.preserveRecentTokens = 0;
        const opts: ProxyOptions = {
            host: "127.0.0.1",
            port: 0,
            upstream: upstreamBase,
            routes: { [upstreamBase]: { models: { "test-codex-16k": { context: 16_000 } } } },
            proxy: "",
            proxyMode: "direct",
            proxySource: "direct",
            proxyFallback: { explicitDirect: true, globalSource: "direct" },
            auxProxyFallback: { explicitDirect: true, globalSource: "direct" },
            modelContextLimit: 16_000,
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

        const prevCompactEnv = process.env.BILI_CODEX_COMPACT;
        try {
            // 1. Multi-fold Codex session: Turn 1 commits the first fold (`compressionCount >= 1`),
            //    and Turn 2 (growing past 90% of 16,000 again) STILL triggers proactive preflight
            //    folding instead of being blocked by the one-shot gate!
            const sid1 = `codex-proactive-${Date.now()}`;
            const turn1Items = buildResponsesTurns(14, 1500);
            const resp1a = await fetch(`http://127.0.0.1:${proxyPort}/responses`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer test-token",
                    "user-agent": "codex_cli_rs/0.120.0",
                    "session-id": sid1,
                },
                body: JSON.stringify({
                    model: "test-codex-16k",
                    stream: false,
                    input: turn1Items,
                }),
            });
            assert.equal(resp1a.status, 200);
            const summaryAfterTurn1 = summaryCalls;
            assert.ok(summaryAfterTurn1 >= 1, `expected Turn 1 preflight summary call, got ${summaryAfterTurn1}`);
            assert.equal(sawNonStreamCodexBackendSummary, false, "/backend-api/codex/ summary must use stream:true on Attempt 1");
            assert.equal(sawMaxOutputTokensOnCodexBackend, false, "/backend-api/codex/ summary must omit max_output_tokens on Attempt 1");

            // Turn 2 appends another large batch of turns pushing outbound back over 90% of 16K
            const turn2Items = [...turn1Items.slice(0, -1), ...buildResponsesTurns(14, 1500)];
            const resp1b = await fetch(`http://127.0.0.1:${proxyPort}/responses`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer test-token",
                    "user-agent": "codex_cli_rs/0.120.0",
                    "session-id": sid1,
                },
                body: JSON.stringify({
                    model: "test-codex-16k",
                    stream: false,
                    input: turn2Items,
                }),
            });
            assert.equal(resp1b.status, 200);
            assert.ok(summaryCalls > summaryAfterTurn1, `proactive Codex takeover must bypass one-shot gate on multi-fold sessions (${summaryAfterTurn1} -> ${summaryCalls})`);

            // 2. BILI_CODEX_COMPACT=takeover on a 0-block session intercepts prompt-form
            //    compaction, folds into reversible blocks first, and forges locally (0 upstream compact hits!)
            process.env.BILI_CODEX_COMPACT = "takeover";
            const sid2 = `codex-0block-takeover-${Date.now()}`;
            const turns = buildResponsesTurns(12, 900);
            turns.push({
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: `${CODEX_COMPACT_PROMPT_ANCHOR}\nSummarize the session.` }],
            });
            const resp2 = await fetch(`http://127.0.0.1:${proxyPort}/responses`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer test-token",
                    "user-agent": "codex_cli_rs/0.120.0",
                    "session-id": sid2,
                },
                body: JSON.stringify({
                    model: "test-codex-16k",
                    stream: false,
                    input: turns,
                }),
            });
            assert.equal(resp2.status, 200);
            const forgedJson = await resp2.json() as { output?: Array<{ content?: Array<{ text?: string }> }>; usage?: { input_tokens?: number } };
            assert.equal(upstreamCompactionPromptHits, 0, "takeover mode must NEVER leak native compaction prompt upstream");
            assert.ok((forgedJson.usage?.input_tokens ?? 0) <= 8_000, `forged usage must stay bounded <= 50% of 16K window, got ${forgedJson.usage?.input_tokens}`);
            const forgedText = forgedJson.output?.[0]?.content?.[0]?.text ?? "";
            assert.ok(forgedText.includes("Summary of folded segment"), `forged compaction reply must carry reversible block summary, got ${forgedText.slice(0, 120)}`);
        } finally {
            if (prevCompactEnv === undefined) delete process.env.BILI_CODEX_COMPACT;
            else process.env.BILI_CODEX_COMPACT = prevCompactEnv;
            await closeServer(proxy);
            await closeServer(upstream);
            try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
        }
    });
});
