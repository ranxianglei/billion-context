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
import { isCodexClient, isCodexHost } from "../src/codex-compact.js";
import { isCodexAuxiliaryRequest } from "../src/server/side-request.js";
import { _setForTest as setRegistryForTest } from "../src/registry.js";
import { _resetUpstreamThrottleForTest } from "../src/upstream-throttle.js";
import { peekSession } from "../src/session.js";

function closeServer(server: http.Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
}

describe("codex app-server host recognition & unconditional review/classifier passthrough", () => {
    it("recognizes codex app-server hosts (orca_desktop / x-codex-* / originator) while rejecting non-Codex UAs (#1641/#1106) and honoring x-bili-plugin (#3686)", () => {
        const orcaHeaders = {
            "user-agent": "orca_desktop/0.179.0 (Windows 10.0.26300; x86_64) unknown (orca_desktop; 0.0.0)",
            "x-codex-turn-metadata": JSON.stringify({ turn_id: "t1", thread_source: "user" }),
            originator: "orca_desktop",
            "session-id": "01a29d6a-f675-73a0-b7a3-6bf72212948a",
        };
        assert.equal(isCodexClient(orcaHeaders), true);
        assert.equal(isCodexHost(orcaHeaders), true);

        // UA-only embedded codex app-server (4-part default_client.rs envelope)
        assert.equal(
            isCodexClient({ "user-agent": "cursor_app/1.2.3 (Mac OS 15.1.0; arm64) warp (cursor_app; 1.2.3)" }),
            true,
        );
        // Originator + session-id
        assert.equal(
            isCodexClient({ originator: "vscode_codex", "session-id": "sess-1" }),
            true,
        );
        // #3686: declared plugin host overrides wire identity
        assert.equal(
            isCodexHost({ ...orcaHeaders, "x-bili-plugin": "pi" }),
            false,
        );
        // #1641 / #1106 negative guards
        assert.equal(isCodexClient({ "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36" }), false);
        assert.equal(isCodexClient({ "user-agent": "my-ide/2.0 vendor/codex-wrapper/1.0" }), false);
        assert.equal(isCodexClient({ "user-agent": "CodeXchange/1.0" }), false);
        assert.equal(isCodexClient({ "user-agent": "openai-node/4.77.0" }), false);

        // Auxiliary classifier vs interactive user/subagent turns
        assert.equal(isCodexAuxiliaryRequest(orcaHeaders, { model: "gpt-5.4" }), false);
        assert.equal(isCodexAuxiliaryRequest(orcaHeaders, { model: "codex-auto-review" }), true);
        assert.equal(
            isCodexAuxiliaryRequest(
                { "x-codex-turn-metadata": JSON.stringify({ thread_source: "guardian_review" }) },
                { model: "gpt-5.4" },
            ),
            true,
        );
        assert.equal(
            isCodexAuxiliaryRequest(
                { "x-codex-turn-metadata": JSON.stringify({ thread_source: "subagent" }) },
                { model: "gpt-5.4" },
            ),
            false,
        );
    });

    it("passes codex-auto-review and BILI_AUTO_MODE_FORGE=0 safety classifiers through transparently above modelContextLimit without local 413 or kernel mutation", async () => {
        _resetUpstreamThrottleForTest();
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-review-pass-"));
        setRegistryForTest({});

        const receivedPaths: string[] = [];
        const upstream = http.createServer(async (req, res) => {
            for await (const _ of req) { /* drain */ }
            receivedPaths.push(req.url ?? "");
            if ((req.url ?? "").includes("/messages")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id: "msg_cls_1",
                    type: "message",
                    role: "assistant",
                    model: "claude-sonnet-4-6",
                    content: [{ type: "text", text: "<allow/>" }],
                    stop_reason: "end_turn",
                    usage: { input_tokens: 120_000, output_tokens: 5 },
                }));
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "resp_rev_1",
                status: "completed",
                output: [{
                    type: "message",
                    id: "msg_rev_1",
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text: JSON.stringify({ decision: "approve", risk: "low" }) }],
                }],
                usage: { input_tokens: 180_000, output_tokens: 20, total_tokens: 180_020 },
            }));
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const upstreamPort = (upstream.address() as { port: number }).port;

        const config = defaultConfig(50_000); // Tight 50K compression budget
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
            modelContextLimit: 50_000,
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

        const prevForgeEnv = process.env.BILI_AUTO_MODE_FORGE;
        process.env.BILI_AUTO_MODE_FORGE = "0";
        try {
            const reviewSid = `sess-codex-review-${Date.now()}`;
            // ~320KB CJK review transcript (~160K+ estimated tokens >> 50K modelContextLimit!)
            const hugeTranscript = "审查游戏主代理工具调用上下文。".repeat(20_000);
            const reviewResp = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer test-token",
                    "user-agent": "orca_desktop/0.179.0 (Windows 10.0.26300; x86_64) unknown (orca_desktop; 0.0.0)",
                    "session-id": reviewSid,
                    "x-codex-turn-metadata": JSON.stringify({ turn_id: "rev_1", thread_source: "guardian_review" }),
                },
                body: JSON.stringify({
                    model: "codex-auto-review",
                    stream: false,
                    text: { format: { type: "json_schema", name: "review_verdict", schema: { type: "object" } } },
                    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: hugeTranscript }] }],
                }),
            });
            assert.equal(reviewResp.status, 200, "codex-auto-review must pass through transparently with 200, never local 413");
            const reviewSession = peekSession(reviewSid);
            assert.equal(reviewSession?.stats.requests ?? 0, 0, "sidecar passthrough must leave session.stats.requests untouched at 0");

            // Claude Code Stage-2 auto-mode classifier (max_tokens > 200, no stop_sequences) with BILI_AUTO_MODE_FORGE=0
            const ccSid = `sess-cc-automode-${Date.now()}`;
            const ccResp = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-api-key": "test-key",
                    "anthropic-version": "2023-06-01",
                    "x-claude-code-session-id": ccSid,
                },
                body: JSON.stringify({
                    model: "claude-sonnet-4-6",
                    max_tokens: 4096,
                    stream: false,
                    system: "You are a security classifier. Err on the side of blocking. 50 is exactly the allow/block boundary.",
                    messages: [
                        {
                            role: "user",
                            content: `<transcript>${hugeTranscript}</transcript>\n<action>Run npm test</action>`,
                        },
                    ],
                }),
            });
            assert.equal(ccResp.status, 200, "Stage-2 auto-mode classifier with BILI_AUTO_MODE_FORGE=0 must pass through with 200, never 413");
            assert.equal(peekSession(ccSid)?.stats.requests ?? 0, 0, "Stage-2 auto-mode classifier must not touch main session kernel state");
            assert.equal(receivedPaths.length, 2);
        } finally {
            if (prevForgeEnv === undefined) delete process.env.BILI_AUTO_MODE_FORGE;
            else process.env.BILI_AUTO_MODE_FORGE = prevForgeEnv;
            await closeServer(proxy);
            await closeServer(upstream);
            try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
        }
    });
});
