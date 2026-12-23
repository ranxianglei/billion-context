import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.js";
import type { ProxyOptions } from "../src/config.js";
import { SessionStore, _resetStoreForTest, _setStoreForTest, getStore } from "../src/persist.js";
import { _resetSessionsForTest } from "../src/session.js";
import { _setForTest as setRegistryForTest } from "../src/registry.js";
import type { PluginMessage } from "../src/server/prepare-core.js";
import type { PluginPrepareResponse, PluginUsageResponse } from "../src/plugin-prepare.js";
import {
    applyPrepareResultToOpencodeContext,
    extractOpencodeSystemText,
    opencodeMessagesToPluginMessages,
    shouldUseDirectPrepare,
    type OpencodeContextEvent,
} from "../src/agent/opencode-direct.js";
import { createOpencodeV2Setup } from "../src/agent/opencode-v2.js";

function closeServer(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function freePort(): Promise<number> {
    const s = http.createServer();
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
    const port = (s.address() as { port: number }).port;
    await closeServer(s);
    return port;
}

function makeTestOptions(port: number, upstream: string, extra: Partial<ProxyOptions> = {}): ProxyOptions {
    return {
        port,
        host: "127.0.0.1",
        upstream,
        modelContextLimit: 100000,
        kernelConfig: defaultConfig(100000),
        sessionHeader: "x-session-id",
        log: false,
        debug: false,
        passthrough: false,
        chainContentDetection: false,
        passthroughSource: null,
        streamErrorShape: "protocol",
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
        promptCache: { routing: "disabled" },
        stableSystemAnchor: true,
        compress: {
            injectTool: true,
            injectNudge: true,
            nudgeGrowthTokens: 50000,
            minCompressRangeChars: 500,
            preserveRecentMessages: 2,
            preserveRecentTokens: 100,
        },
        routes: {},
        ...extra,
    };
}

function makeConversation(prefix: string, pairs: number): PluginMessage[] {
    const out: PluginMessage[] = [];
    for (let i = 0; i < pairs; i++) {
        out.push({
            id: `msg_${prefix}u${i}`,
            role: "user",
            contentType: "text",
            text: `User turn ${i}: ${"detailed context payload ".repeat(25)}`,
            wireIndex: i * 2,
        });
        out.push({
            id: `msg_${prefix}a${i}`,
            role: "assistant",
            contentType: "text",
            text: `Assistant turn ${i}: ${"detailed analysis response ".repeat(25)}`,
            wireIndex: i * 2 + 1,
        });
    }
    return out;
}

test("opencode-direct: projection and lossless wireIndex splice preserve native signatures and tools", () => {
    assert.equal(shouldUseDirectPrepare("google-ai-plan"), true);
    assert.equal(shouldUseDirectPrepare("opencode-go"), false);
    assert.equal(shouldUseDirectPrepare("anthropic"), false);
    assert.equal(shouldUseDirectPrepare(undefined), false);

    const reasoningPart = {
        type: "reasoning",
        text: "thinking summary",
        native: { "google-ai-plan": { interactionSignature: "sig_thought_exact_bytes_123" } },
    };
    const toolCallPart = {
        type: "tool-call",
        id: "call_1",
        name: "read",
        input: { path: "src/index.ts" },
        native: { "google-ai-plan": { interactionSignature: "sig_call_exact_bytes_456" } },
    };
    const midSystemMsg = {
        id: "msg_sys1",
        role: "system",
        content: [{ type: "text", text: "Dynamic tool update" }],
        tools: { add: [{ name: "extra_tool" }], remove: [] },
    };
    const imgPart = {
        type: "media",
        media: { kind: "image", mediaType: "image/png", source: { type: "base64", data: "iVBORw0KGgo=" } },
    };

    const event: OpencodeContextEvent = {
        sessionID: "ses_unit_1",
        model: { providerID: "google-ai-plan", id: "gemini-4-hydrogen" },
        system: [{ type: "text", text: "Base system prompt" }],
        messages: [
            { id: "msg_001", role: "user", content: [{ type: "text", text: "Hello" }, imgPart] },
            { id: "msg_002", role: "assistant", content: [reasoningPart, toolCallPart, { type: "text", text: "Reading file" }] },
            { id: "msg_003", role: "tool", content: [{ type: "tool-result", id: "call_1", name: "read", result: { type: "error", value: "ENOENT" } }] },
            midSystemMsg,
            { id: "msg_005", role: "user", content: [{ type: "text", text: "Try again" }] },
        ],
    };

    assert.equal(extractOpencodeSystemText(event.system), "Base system prompt");

    const projected = opencodeMessagesToPluginMessages(event.messages!);
    assert.equal(projected.length, 8);
    assert.equal(projected[0]!.id, "msg_001");
    assert.equal(projected[0]!.wireIndex, 0);
    assert.equal(projected[1]!.id, "msg_001#p1");
    assert.equal(projected[1]!.imagePart, true);
    assert.equal(projected[1]!.imageMediaType, "image/png");
    assert.equal(projected[1]!.imageBase64, "iVBORw0KGgo=");
    assert.equal(projected[2]!.contentType, "reasoning");
    assert.equal(projected[3]!.contentType, "tool-call");
    assert.equal(projected[3]!.toolName, "read");
    assert.equal(projected[5]!.contentType, "tool-result");
    assert.equal(projected[5]!.toolIsError, true);
    assert.equal(projected[6]!.role, "system");
    assert.equal(projected[6]!.wireIndex, 3);

    const fakePrepareResp: PluginPrepareResponse = {
        ok: true,
        passthrough: false,
        sessionId: "ses_unit_1",
        messages: [
            { id: "acp_summary_b1", role: "system", contentType: "text", text: "Folded summary of msg_001", summaryOfBlockId: "b1" },
            { id: "msg_002", role: "assistant", contentType: "reasoning", text: "thinking summary", wireIndex: 1 },
            { id: "msg_002#p1", role: "assistant", contentType: "tool-call", toolCallId: "call_1", toolName: "read", text: "{\"path\":\"src/index.ts\"}", wireIndex: 1 },
            { id: "msg_002#p2", role: "assistant", contentType: "text", text: "\x3cacp tokens=\"2\" type=\"text\"\x3em00004\x3c/acp\x3e\nReading file", wireIndex: 1 },
            { id: "msg_003", role: "tool", contentType: "tool-result", toolCallId: "call_1", toolName: "read", text: "ENOENT", toolIsError: true, wireIndex: 2 },
            { id: "msg_sys1", role: "system", contentType: "text", text: "Dynamic tool update", wireIndex: 3 },
            { id: "msg_005", role: "user", contentType: "text", text: "Try again", wireIndex: 4 },
        ],
        systemAppend: "ACP standing instructions",
        nudge: { text: "Consider compressing m00001-m00003", severity: "soft" },
        meta: {
            inputCount: 8,
            outputCount: 7,
            foldedCount: 2,
            activeBlocks: 1,
            estimatedTokens: 200,
            contextLimit: 100000,
            turnSeq: 2,
        },
    };

    applyPrepareResultToOpencodeContext(event, fakePrepareResp);

    assert.equal(event.system!.length, 2);
    assert.equal(event.system![1]!.text, "ACP standing instructions");

    // summary + kept(1,2,3,4) + nudge = 6 messages
    assert.equal(event.messages!.length, 6);
    assert.equal(event.messages![0]!.role, "user");
    assert.deepEqual(event.messages![0]!.content, [{ type: "text", text: "Folded summary of msg_001" }]);

    // Assistant message preserved exact reasoningPart + toolCallPart object identities (signatures intact)
    const assistantContent = event.messages![1]!.content as unknown[];
    assert.strictEqual(assistantContent[0], reasoningPart);
    assert.strictEqual(assistantContent[1], toolCallPart);
    assert.equal((assistantContent[2] as { text: string }).text, "\x3cacp tokens=\"2\" type=\"text\"\x3em00004\x3c/acp\x3e\nReading file");

    // Mid-conversation system message preserved its `tools` verbatim
    assert.strictEqual(event.messages![3], midSystemMsg);
    assert.deepEqual(event.messages![3]!.tools, { add: [{ name: "extra_tool" }], remove: [] });

    // Trailing nudge user message appended
    assert.equal(event.messages![5]!.role, "user");
    assert.deepEqual(event.messages![5]!.content, [{ type: "text", text: "Consider compressing m00001-m00003" }]);
});

test("opencode-direct: part-level pruning drops hidden tool-calls, orphaned reasoning shells, and updates tool-result text cleanly", () => {
    const keepReasoning = {
        type: "reasoning",
        text: "thinking before partial hide",
        native: { "google-ai-plan": { interactionSignature: "sig_keep_r" } },
    };
    const hiddenCompressCall = {
        type: "tool-call",
        id: "call_comp_hidden",
        name: "compress",
        input: { content: "m00001-m00005 old summary" },
        native: { "google-ai-plan": { interactionSignature: "sig_hidden_c" } },
    };
    const orphanReasoning = {
        type: "reasoning",
        text: "thought only accompanying a hidden compress call",
        native: { "google-ai-plan": { interactionSignature: "sig_orphan_r" } },
    };
    const orphanCompressCall = {
        type: "tool-call",
        id: "call_comp_orphan",
        name: "compress",
        input: { content: "m00006-m00010 old summary" },
    };
    const untouchedToolResult = {
        type: "tool-result",
        id: "call_keep",
        name: "read",
        result: { type: "text", value: "small file" },
    };
    const absorbPromptedToolResult = {
        type: "tool-result",
        id: "call_big",
        name: "read",
        result: { type: "text", value: "huge file body" },
    };

    const event: OpencodeContextEvent = {
        sessionID: "ses_part_splice",
        model: { providerID: "google-ai-plan", id: "gemini-4-hydrogen" },
        system: [{ type: "text", text: "Base system" }],
        messages: [
            // wi=0: multi-part assistant where tool-call is hidden by kernel, reasoning+text survive
            { id: "msg_a0", role: "assistant", content: [keepReasoning, { type: "text", text: "Done checking." }, hiddenCompressCall] },
            // wi=1: hidden tool-result paired with call_comp_hidden
            { id: "msg_t0", role: "tool", content: [{ type: "tool-result", id: "call_comp_hidden", name: "compress", result: { type: "text", value: "[Compressed]" } }] },
            // wi=2: assistant with ONLY [reasoning, tool-call(compress)] where tool-call is hidden -> orphan reasoning shell dropped
            { id: "msg_a1", role: "assistant", content: [orphanReasoning, orphanCompressCall] },
            // wi=3: hidden tool-result paired with call_comp_orphan
            { id: "msg_t1", role: "tool", content: [{ type: "tool-result", id: "call_comp_orphan", name: "compress", result: { type: "text", value: "[Compressed]" } }] },
            // wi=4: untouched tool-result keeps exact object identity
            { id: "msg_t2", role: "tool", content: [untouchedToolResult] },
            // wi=5: tool-result updated with [ACP absorb] instruction preserves result.type and id
            { id: "msg_t3", role: "tool", content: [absorbPromptedToolResult] },
        ],
    };

    const projected = opencodeMessagesToPluginMessages(event.messages!);
    assert.equal(projected.length, 9);

    const fakeResp: PluginPrepareResponse = {
        ok: true,
        passthrough: false,
        sessionId: "ses_part_splice",
        messages: [
            // wi=0 keeps msg_a0 (reasoning) and msg_a0#p1 (text), DROPS msg_a0#p2 (hiddenCompressCall)
            { id: "msg_a0", role: "assistant", contentType: "reasoning", text: "thinking before partial hide", wireIndex: 0 },
            { id: "msg_a0#p1", role: "assistant", contentType: "text", text: "\x3cacp tokens=\"3\" type=\"text\"\x3em00002\x3c/acp\x3e\nDone checking.", wireIndex: 0 },
            // wi=1 dropped completely
            // wi=2 keeps ONLY msg_a1 (reasoning), DROPS msg_a1#p1 (orphanCompressCall)
            { id: "msg_a1", role: "assistant", contentType: "reasoning", text: "thought only accompanying a hidden compress call", wireIndex: 2 },
            // wi=3 dropped completely
            // wi=4 untouched
            { id: "msg_t2", role: "tool", contentType: "tool-result", toolCallId: "call_keep", toolName: "read", text: "small file", wireIndex: 4 },
            // wi=5 updated with absorb prompt
            { id: "msg_t3", role: "tool", contentType: "tool-result", toolCallId: "call_big", toolName: "read", text: "huge file body\n\n[ACP absorb] Call absorb(m00009).", wireIndex: 5 },
        ],
        meta: { inputCount: 9, outputCount: 5, foldedCount: 4, activeBlocks: 1, estimatedTokens: 100, contextLimit: 100000, turnSeq: 2 },
    };

    applyPrepareResultToOpencodeContext(event, fakeResp);

    // wi=0 survives (without hiddenCompressCall), wi=2 dropped (orphan reasoning shell), wi=4 & wi=5 survive -> 3 messages
    assert.equal(event.messages!.length, 3);
    const a0Parts = event.messages![0]!.content as Array<{ type: string; text?: string }>;
    assert.equal(a0Parts.length, 2, "hidden tool-call must be pruned so no dangling tool-call reaches Google");
    assert.strictEqual(a0Parts[0], keepReasoning, "surviving reasoning part keeps exact signature object identity");
    assert.equal(a0Parts[1]!.text, "\x3cacp tokens=\"3\" type=\"text\"\x3em00002\x3c/acp\x3e\nDone checking.");

    const t2Parts = event.messages![1]!.content as unknown[];
    assert.strictEqual(t2Parts[0], untouchedToolResult, "untouched tool-result keeps exact object reference");

    const t3Parts = event.messages![2]!.content as Array<{ id: string; name: string; result: { type: string; value: string } }>;
    assert.equal(t3Parts[0]!.id, "call_big");
    assert.equal(t3Parts[0]!.name, "read");
    assert.equal(t3Parts[0]!.result.type, "text");
    assert.equal(t3Parts[0]!.result.value, "huge file body\n\n[ACP absorb] Call absorb(m00009).");
});

test("HTTP /__bili/plugin/prepare + /__bili/plugin/usage: end-to-end fold, cross-model reuse, idempotency, and gates", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bili-plugin-prepare-"));
    const prevHome = process.env.XDG_DATA_HOME;
    const prevState = process.env.XDG_STATE_HOME;
    const prevProxyEnv = process.env.BILLION_CONTEXT_PROXY;
    const prevEgressEnv = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    // Explicit off-plane (egressPlane=0) E2E coverage (including h_ content-hash
    // idless derivation and off-plane cross-model reuse). Egress-ON paths are
    // covered by the dedicated egress-plane suites below.
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    delete process.env.BILLION_CONTEXT_PROXY;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.XDG_STATE_HOME = tmpDir;
    setRegistryForTest({ models: {} });
    _setStoreForTest(new SessionStore({ dir: path.join(tmpDir, "sessions"), enabled: true }));

    const upstreamPort = await freePort();
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-test",
                object: "chat.completion",
                model: "deepseek-v4.1-flash",
                choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 12000, completion_tokens: 20, total_tokens: 12020, prompt_tokens_details: { cached_tokens: 10000 } },
            }));
        });
    });
    upstream.listen(upstreamPort, "127.0.0.1");
    await once(upstream, "listening");

    const proxyPort = await freePort();
    const opts = makeTestOptions(proxyPort, `http://127.0.0.1:${upstreamPort}`);
    let proxy: http.Server | undefined;
    const base = `http://127.0.0.1:${proxyPort}`;

    try {
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        // 1. Negative validation gates
        const noHeader = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: "ses_neg", model: "gemini-4-hydrogen", messages: [] }),
        });
        assert.equal(noHeader.status, 400);

        const reservedPrefix = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: "ses_neg",
                model: "gemini-4-hydrogen",
                messages: [{ id: "acp_summary_b1", role: "user", contentType: "text", text: "spoof" }],
            }),
        });
        assert.equal(reservedPrefix.status, 400);

        const unknownUsage = await fetch(`${base}/__bili/plugin/usage`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: "ses_never_seen",
                model: "gemini-4-hydrogen",
                usage: { inputTokens: 1000, outputTokens: 50 },
            }),
        });
        assert.equal(unknownUsage.status, 404);

        // 2. Direct prepare + compress tool + second prepare verifies fold + wireIndex preservation
        const sid = "ses_direct_e2e";
        const msgs = makeConversation("d1", 6);
        const r1 = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: sid,
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                contextWindow: 1000000,
                systemText: "You are a helpful coding agent.",
                messages: msgs,
            }),
        });
        const r1Text = await r1.text();
        assert.equal(r1.status, 200, r1Text);
        const body1 = JSON.parse(r1Text) as PluginPrepareResponse;
        assert.equal(body1.ok, true);
        assert.equal(body1.passthrough, false);
        assert.equal(body1.sessionId, sid);
        assert.equal(body1.messages.length, msgs.length);
        assert.equal(body1.messages[0]!.wireIndex, 0);
        assert.ok(typeof body1.systemAppend === "string" && body1.systemAppend.length > 0);
        assert.equal(body1.meta.turnSeq, 1);

        // Extract assigned mNNNNN refs from prepared text
        const refMatch0 = /\x3cacp [^\x3e]*\x3e(m\d+)\x3c\/acp\x3e/.exec(body1.messages[0]!.text ?? "");
        const refMatch7 = /\x3cacp [^\x3e]*\x3e(m\d+)\x3c\/acp\x3e/.exec(body1.messages[7]!.text ?? "");
        assert.ok(refMatch0 && refMatch7, "expected ref tags on messages");

        // Trigger compress via existing /__bili/plugin/tool endpoint
        const compRes = await fetch(`${base}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                conversationId: sid,
                tool: "compress",
                nativeCaller: true,
                args: {
                    content: `${refMatch0![1]}-${refMatch7![1]} Early discussion\nSummary of turns 0-3 with detailed decisions and paths.`,
                },
            }),
        });
        assert.equal(compRes.status, 200);
        const compJson = (await compRes.json()) as { ok: boolean; result?: string };
        assert.equal(compJson.ok, true);
        assert.match(compJson.result ?? "", /Compressed|block/i);

        // Next prepare turn must fold the covered 8 messages and keep wireIndex on remaining ones
        const nextMsgs: PluginMessage[] = [
            ...msgs,
            { id: "msg_d1u6", role: "user", contentType: "text", text: "Continue after compression", wireIndex: 12 },
        ];
        const r2 = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: sid,
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                contextWindow: 1000000,
                systemText: "You are a helpful coding agent.",
                messages: nextMsgs,
            }),
        });
        assert.equal(r2.status, 200);
        const body2 = (await r2.json()) as PluginPrepareResponse;
        assert.equal(body2.meta.activeBlocks, 1);
        assert.ok(body2.meta.foldedCount >= 7, `expected >=7 folded (m00001 protected), got ${body2.meta.foldedCount}`);
        const summaryMsg = body2.messages.find((m) => m.id.startsWith("acp_summary_"));
        assert.ok(summaryMsg, "expected summary carrier when compress tool pair is not echoed");
        assert.equal(summaryMsg!.wireIndex, undefined);
        const keptLast = body2.messages[body2.messages.length - 1]!;
        assert.equal(keptLast.wireIndex, 12);

        // 3. Report usage via /__bili/plugin/usage + idempotency + /__bili/plugin/status visibility
        const u1 = await fetch(`${base}/__bili/plugin/usage`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: sid,
                turnSeq: body2.meta.turnSeq,
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                usage: { inputTokens: 350000, cachedTokens: 340000, outputTokens: 400, reasoningTokens: 150 },
            }),
        });
        assert.equal(u1.status, 200);
        const u1Json = (await u1.json()) as PluginUsageResponse;
        assert.equal(u1Json.ok, true);
        assert.equal(u1Json.contextTokens, 350000);
        assert.equal(u1Json.hitPct, 97);

        // Duplicate turnSeq is idempotent
        const u1Dup = await fetch(`${base}/__bili/plugin/usage`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: sid,
                turnSeq: body2.meta.turnSeq,
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                usage: { inputTokens: 350000, cachedTokens: 340000, outputTokens: 400, reasoningTokens: 150 },
            }),
        });
        assert.equal(u1Dup.status, 200);

        // Late out-of-order report with an older turnSeq (< watermark) is ignored without overwriting contextTokens
        const uStale = await fetch(`${base}/__bili/plugin/usage`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: sid,
                turnSeq: body2.meta.turnSeq - 1,
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                usage: { inputTokens: 999999, cachedTokens: 0, outputTokens: 10 },
            }),
        });
        assert.equal(uStale.status, 200);
        const uStaleJson = (await uStale.json()) as PluginUsageResponse;
        assert.equal(uStaleJson.contextTokens, 350000, "older out-of-order turnSeq must not overwrite settled contextTokens");

        const stRes = await fetch(`${base}/__bili/plugin/status?conversationId=${encodeURIComponent(sid)}`);
        assert.equal(stRes.status, 200);
        const stJson = (await stRes.json()) as { panel?: string };
        assert.ok(typeof stJson.panel === "string" && stJson.panel.includes("350"), "status panel should reflect reported usage");

        // 4. Idless messages (id === "") work cleanly
        const idlessRes = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: "ses_idless_1",
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                messages: [
                    { id: "", role: "user", contentType: "text", text: "No host id user message", wireIndex: 0 },
                    { id: "", role: "assistant", contentType: "text", text: "No host id assistant reply", wireIndex: 1 },
                ],
            }),
        });
        assert.equal(idlessRes.status, 200);
        const idlessJson = (await idlessRes.json()) as PluginPrepareResponse;
        assert.equal(idlessJson.ok, true);
        assert.equal(idlessJson.messages.length, 2);
        assert.ok(idlessJson.messages[0]!.id.startsWith("h_"));

        // 5. Cross-model reuse: proxy lane (/v1/chat/completions) creates b1 -> direct prepare reuses b1
        const crossSid = "ses_cross_model_reuse";
        const crossOpenAiMsgs = [
            { role: "system", content: "Cross model system" },
            ...Array.from({ length: 6 }, (_, i) => ([
                { role: "user", content: `Cross user ${i}: ${"shared history text ".repeat(25)}` },
                { role: "assistant", content: `Cross assistant ${i}: ${"shared reply text ".repeat(25)}` },
            ])).flat(),
        ];
        const proxyTurn = await fetch(`${base}/v1/chat/completions`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-bili-plugin": "opencode",
                "x-bili-plugin-conversation": crossSid,
            },
            body: JSON.stringify({
                model: "deepseek-v4.1-flash",
                messages: crossOpenAiMsgs,
                stream: false,
            }),
        });
        assert.equal(proxyTurn.status, 200);

        const crossComp = await fetch(`${base}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                conversationId: crossSid,
                tool: "compress",
                nativeCaller: true,
                args: {
                    content: "m00001-m00008 DeepSeek phase summary\nKey decisions from deepseek-v4.1-flash before switching to Gemini.",
                },
            }),
        });
        assert.equal(crossComp.status, 200);
        assert.equal(((await crossComp.json()) as { ok: boolean }).ok, true);

        // Now switch to google-ai-plan/gemini-4-hydrogen via direct prepare (using id:"" so content hashes match!)
        const crossPluginMsgs: PluginMessage[] = crossOpenAiMsgs.slice(1).map((m, idx) => ({
            id: "",
            role: m.role as "user" | "assistant",
            contentType: "text",
            text: m.content,
            wireIndex: idx,
        }));
        const crossDirect = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: crossSid,
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                contextWindow: 1000000,
                systemText: "Cross model system",
                messages: crossPluginMsgs,
            }),
        });
        assert.equal(crossDirect.status, 200);
        const crossJson = (await crossDirect.json()) as PluginPrepareResponse;
        assert.equal(crossJson.meta.activeBlocks, 1);
        assert.ok(crossJson.meta.foldedCount >= 7, `expected cross-model fold >=7 (m00001 protected), got ${crossJson.meta.foldedCount}`);
        assert.ok(crossJson.messages.some((m) => m.id.startsWith("acp_summary_")), "expected reused summary block");

        // 6. Passthrough mode returns messages untouched
        opts.passthrough = true;
        const ptRes = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: sid,
                model: "gemini-4-hydrogen",
                messages: [{ id: "msg_pt1", role: "user", contentType: "text", text: "raw", wireIndex: 0 }],
            }),
        });
        assert.equal(ptRes.status, 200);
        const ptJson = (await ptRes.json()) as PluginPrepareResponse;
        assert.equal(ptJson.passthrough, true);
        assert.equal(ptJson.systemAppend, undefined);
        assert.equal(ptJson.messages[0]!.text, "raw");
        opts.passthrough = false;
    } finally {
        if (proxy) await closeServer(proxy);
        await closeServer(upstream);
        _resetStoreForTest();
        if (prevHome === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevHome;
        if (prevState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevState;
        if (prevProxyEnv === undefined) delete process.env.BILLION_CONTEXT_PROXY;
        else process.env.BILLION_CONTEXT_PROXY = prevProxyEnv;
        if (prevEgressEnv === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEgressEnv;
        await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("HTTP /__bili/plugin/prepare: cross-ID-scheme (h_ legacy blocks -> msg_ direct), compress dedup, headroom math, and cold-restart persistence", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bili-crossid-restart-"));
    const prevHome = process.env.XDG_DATA_HOME;
    const prevState = process.env.XDG_STATE_HOME;
    const prevProxyEnv = process.env.BILLION_CONTEXT_PROXY;
    const prevEgressEnv = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const prevStorageUnified = process.env.BILI_STORAGE_UNIFIED;
    delete process.env.BILLION_CONTEXT_PROXY;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    setRegistryForTest({ models: {} });
    _resetSessionsForTest();
    _resetStoreForTest();
    _setStoreForTest(new SessionStore({ dir: path.join(tmpDir, "sessions"), enabled: true }));

    const upstreamPort = await freePort();
    const upstream = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-legacy",
                object: "chat.completion",
                model: "deepseek-v4.1-flash",
                choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 15000, completion_tokens: 20, total_tokens: 15020 },
            }));
        });
    });
    upstream.listen(upstreamPort, "127.0.0.1");
    await once(upstream, "listening");

    let proxyPort = await freePort();
    let proxy: http.Server | undefined;
    let base = `http://127.0.0.1:${proxyPort}`;

    try {
        proxy = await startServer(makeTestOptions(proxyPort, `http://127.0.0.1:${upstreamPort}`));
        if (!proxy.listening) await once(proxy, "listening");

        const sid = "ses_legacy_h_to_msg_cold";
        const openAiMsgs = [
            { role: "system", content: "You are OpenCode." },
            ...Array.from({ length: 8 }, (_, i) => ([
                { role: "user", content: `User msg ${i}: ${"detailed technical discussion ".repeat(20)}` },
                { role: "assistant", content: `Assistant msg ${i}: ${"detailed code analysis ".repeat(20)}` },
            ])).flat(),
        ];

        // Turn 1: legacy proxy lane without host msgIds (creates h_ content-hash identities)
        const r1 = await fetch(`${base}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode", "x-bili-plugin-conversation": sid },
            body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: openAiMsgs, stream: false }),
        });
        assert.equal(r1.status, 200);

        const summaryBody = "m00001-m00010 DeepSeek early phase\nFull summary of turns 0-4 from deepseek phase including architecture decisions, file paths, and verified constraints.";
        const compRes = await fetch(`${base}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                conversationId: sid,
                tool: "compress",
                nativeCaller: true,
                toolCallId: "call_comp_legacy_1",
                args: { content: summaryBody },
            }),
        });
        assert.equal(compRes.status, 200);
        const compJson = (await compRes.json()) as { ok: boolean; outcome?: string; result?: string };
        assert.equal(compJson.ok, true);
        assert.equal(compJson.outcome, "applied");

        // Turn 2: legacy proxy lane populates foldAnchors & foldPositions under h_ ids
        const openAiMsgs2 = [
            ...openAiMsgs,
            { role: "assistant", content: null, tool_calls: [{ id: "call_comp_legacy_1", type: "function", function: { name: "compress", arguments: JSON.stringify({ content: summaryBody }) } }] },
            { role: "tool", tool_call_id: "call_comp_legacy_1", name: "compress", content: compJson.result ?? "[Compressed]" },
            { role: "user", content: "Continue on deepseek" },
        ];
        const r2 = await fetch(`${base}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode", "x-bili-plugin-conversation": sid },
            body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: openAiMsgs2, stream: false }),
        });
        assert.equal(r2.status, 200);

        // Switch to default egressPlane=ON + direct prepare WITH OpenCode V2 native msg_ IDs
        delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        const pluginMsgs3: PluginMessage[] = [
            ...openAiMsgs.slice(1).map((m, idx) => ({
                id: `msg_ocv2_${String(idx).padStart(4, "0")}`,
                role: m.role as "user" | "assistant",
                contentType: "text" as const,
                text: m.content,
                wireIndex: idx,
            })),
            {
                id: "msg_ocv2_comp_call",
                role: "assistant",
                contentType: "tool-call",
                toolCallId: "call_comp_legacy_1",
                toolName: "compress",
                text: JSON.stringify({ content: summaryBody }),
                wireIndex: 16,
            },
            {
                id: "msg_ocv2_comp_res",
                role: "tool",
                contentType: "tool-result",
                toolCallId: "call_comp_legacy_1",
                toolName: "compress",
                text: compJson.result ?? "[Compressed]",
                wireIndex: 17,
            },
            { id: "msg_ocv2_0018", role: "user", contentType: "text", text: "Continue on deepseek", wireIndex: 18 },
            { id: "msg_ocv2_0019", role: "user", contentType: "text", text: "Switched to google-ai-plan!", wireIndex: 19 },
        ];

        const r3 = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: sid,
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                contextWindow: 1000000,
                maxOutputTokens: 65536,
                systemText: "You are OpenCode.",
                messages: pluginMsgs3,
            }),
        });
        assert.equal(r3.status, 200);
        const body3 = (await r3.json()) as PluginPrepareResponse;
        assert.equal(body3.meta.activeBlocks, 1, "legacy h_ block b1 must re-anchor onto msg_ ids");
        assert.equal(body3.meta.foldedCount, 9, "9 covered messages folded (m00001 protected)");
        assert.equal(body3.meta.contextLimit, 1000000 - 65536, "output headroom must reserve exact integer maxOutputTokens");
        assert.equal(
            body3.messages.some((m) => m.id.startsWith("acp_summary_")),
            false,
            "stripKernelSummaries must suppress duplicate acp_summary_b1 while compress tool-call carrier rides history",
        );
        assert.equal(body3.messages.some((m) => m.id === "msg_ocv2_comp_call"), true);

        const st = getStore().egressOpLogStore();
        assert.ok(st && st.egressStateView(sid).length > 0, "egress bootstrap turn must persist egress_state rows");
        assert.equal(st?.egressBlockView?.(sid)?.size, 1, "egress bootstrap turn must persist b1 in egress_block_state");
        const viewAfterT3 = st!.egressStateView(sid);
        const nonSysAfterT3 = viewAfterT3.filter((r) => r.type !== "system");
        assert.ok(nonSysAfterT3.every((r) => r.msgid === ""), "egress-on rows follow #8804/#9013 rid-only identity (msgid empty, bytes.id = r<rid>)");
        assert.equal(nonSysAfterT3.length, 11, "11 surviving rows recorded on bootstrap turn");

        // Turn 4: steady-state append after egress bootstrap (verifies wireIndex & host id preservation and zero duplicates)
        const pluginMsgs4: PluginMessage[] = [
            ...pluginMsgs3,
            { id: "msg_ocv2_0020", role: "assistant", contentType: "text", text: "Gemini reply 1", wireIndex: 20 },
            { id: "msg_ocv2_0021", role: "user", contentType: "text", text: "Follow up on Gemini", wireIndex: 21 },
        ];
        const r4 = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: sid,
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                contextWindow: 1000000,
                maxOutputTokens: 65536,
                systemText: "You are OpenCode.",
                messages: pluginMsgs4,
            }),
        });
        assert.equal(r4.status, 200);
        const body4 = (await r4.json()) as PluginPrepareResponse;
        assert.equal(body4.meta.activeBlocks, 1);
        assert.equal(body4.meta.foldedCount, 9);
        assert.equal(body4.messages[body4.messages.length - 1]!.wireIndex, 21);
        assert.equal(body4.messages[body4.messages.length - 1]!.id, "msg_ocv2_0021");
        assert.equal(st!.egressStateView(sid).filter((r) => r.type !== "system").length, 13, "only the 2 new rows added (0 duplicates)");

        // Simulate full cold restart: stop server, wipe in-memory sessions, close & reopen SQLite store on same dir
        await closeServer(proxy);
        proxy = undefined;
        _resetSessionsForTest();
        _resetStoreForTest();
        _setStoreForTest(new SessionStore({ dir: path.join(tmpDir, "sessions"), enabled: true }));
        proxyPort = await freePort();
        base = `http://127.0.0.1:${proxyPort}`;
        proxy = await startServer(makeTestOptions(proxyPort, `http://127.0.0.1:${upstreamPort}`));
        if (!proxy.listening) await once(proxy, "listening");

        const pluginMsgs5: PluginMessage[] = [
            ...pluginMsgs4,
            { id: "msg_ocv2_0022", role: "assistant", contentType: "text", text: "Gemini reply 2", wireIndex: 22 },
            { id: "msg_ocv2_0023", role: "user", contentType: "text", text: "After cold restart!", wireIndex: 23 },
        ];
        const r5 = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: sid,
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                contextWindow: 1000000,
                maxOutputTokens: 65536,
                systemText: "You are OpenCode.",
                messages: pluginMsgs5,
            }),
        });
        assert.equal(r5.status, 200);
        const body5 = (await r5.json()) as PluginPrepareResponse;
        assert.equal(body5.meta.activeBlocks, 1, "b1 must reload from egress_block_state after cold restart");
        assert.equal(body5.meta.foldedCount, 9, "folded coverage must survive cold restart cleanly");
        assert.equal(body5.messages.some((m) => m.id.startsWith("acp_summary_")), false);
        assert.equal(body5.messages[body5.messages.length - 1]!.wireIndex, 23);
        assert.equal(body5.messages[body5.messages.length - 1]!.id, "msg_ocv2_0023");

        // Degraded idless resend (id: ""): content-signature alignment re-binds every existing
        // row cleanly with HTTP 200 and adds ZERO duplicate rows to egress_state.
        const stBeforeFault = getStore().egressOpLogStore()!;
        const snapshotBeforeFault = stBeforeFault.egressStateView(sid).map((r) => ({ rid: r.rid, msgid: r.msgid, bytes: r.bytes }));
        assert.equal(snapshotBeforeFault.filter((r) => r.rid !== 0).length, 15, "only the 2 post-restart rows added (0 duplicates)");
        const rIdless = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: sid,
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                contextWindow: 1000000,
                maxOutputTokens: 65536,
                systemText: "You are OpenCode.",
                messages: pluginMsgs5.map((m) => ({ ...m, id: "" })),
            }),
        });
        assert.equal(rIdless.status, 200, "idless resend on an egress-on session must succeed");
        const idlessJson = (await rIdless.json()) as PluginPrepareResponse;
        assert.equal(idlessJson.ok, true);
        assert.equal(idlessJson.meta.foldedCount, 9);
        assert.deepEqual(
            stBeforeFault.egressStateView(sid).map((r) => ({ rid: r.rid, msgid: r.msgid, bytes: r.bytes })),
            snapshotBeforeFault,
            "idless resend must not duplicate any egress_state row",
        );

        // Fault-injection: mutating an already-recorded frozen message triggers
        // EgressInvariantFaultError inside recordEgressTurn (armed U-gate) — direct lane
        // MUST fail open (HTTP 200 so the host turn is never aborted) while leaving the
        // recorded egress_state rows completely untouched.
        const mutatedMsgs = pluginMsgs5.map((m) =>
            m.id === "msg_ocv2_0018" ? { ...m, text: "TAMPERED FROZEN MESSAGE" } : m,
        );
        const rFault = await fetch(`${base}/__bili/plugin/prepare`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
            body: JSON.stringify({
                conversationId: sid,
                model: "gemini-4-hydrogen",
                provider: "google-ai-plan",
                contextWindow: 1000000,
                maxOutputTokens: 65536,
                systemText: "You are OpenCode.",
                messages: mutatedMsgs,
            }),
        });
        assert.equal(rFault.status, 200, "direct prepare must fail open on EgressInvariantFaultError instead of 500");
        const faultJson = (await rFault.json()) as PluginPrepareResponse;
        assert.equal(faultJson.ok, true);
        assert.ok(faultJson.messages.length > 0);
        assert.deepEqual(
            stBeforeFault.egressStateView(sid).map((r) => ({ rid: r.rid, msgid: r.msgid, bytes: r.bytes })),
            snapshotBeforeFault,
            "faulted armed-U turn must not overwrite or corrupt recorded egress_state rows",
        );
    } finally {
        if (proxy) await closeServer(proxy);
        await closeServer(upstream);
        _resetStoreForTest();
        if (prevHome === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevHome;
        if (prevState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevState;
        if (prevProxyEnv === undefined) delete process.env.BILLION_CONTEXT_PROXY;
        else process.env.BILLION_CONTEXT_PROXY = prevProxyEnv;
        if (prevEgressEnv === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEgressEnv;
        if (prevStorageUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevStorageUnified;
        await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("opencode-v2 setup: google-ai-plan uses direct prepare + leaves URL unproxied + reports usage, while opencode-go still proxies", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bili-ocv2-direct-"));
    const prevHome = process.env.XDG_DATA_HOME;
    const prevState = process.env.XDG_STATE_HOME;
    const prevProxyEnv = process.env.BILLION_CONTEXT_PROXY;
    delete process.env.BILLION_CONTEXT_PROXY;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.XDG_STATE_HOME = tmpDir;
    setRegistryForTest({ models: {} });
    _setStoreForTest(new SessionStore({ dir: path.join(tmpDir, "sessions"), enabled: true }));

    const proxyPort = await freePort();
    const opts = makeTestOptions(proxyPort, "http://127.0.0.1:1");
    let proxy: http.Server | undefined;
    const base = `http://127.0.0.1:${proxyPort}`;

    type HookCb = (e: Record<string, unknown>) => unknown;
    let contextCb: HookCb | undefined;
    let requestCb: HookCb | undefined;
    const eventQueue: Array<{ type: string; data: Record<string, unknown> }> = [];
    let notifyEvent: (() => void) | undefined;
    let done = false;

    const pushEvent = (evt: { type: string; data: Record<string, unknown> }) => {
        eventQueue.push(evt);
        notifyEvent?.();
        notifyEvent = undefined;
    };

    const routedUrls: string[] = [];
    const setup = createOpencodeV2Setup({
        resolveProxyBase: async () => base,
        route: async (e, s) => {
            s.proxyBase = base;
            const url = String(e.request?.url ?? "");
            routedUrls.push(url);
            e.request = new Request(`${base}/bili/${url}`);
        },
    });

    let cleanup: (() => void) | undefined;
    try {
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        cleanup = await setup({
            session: {
                hook: async (name: string, cb: HookCb) => {
                    if (name === "context") contextCb = cb;
                    else if (name === "http.request") requestCb = cb;
                    return { dispose: () => {} };
                },
            },
            model: {
                list: async () => ({
                    data: [
                        { providerID: "google-ai-plan", id: "gemini-4-hydrogen", limit: { context: 1000000, output: 65536 } },
                        { providerID: "opencode-go", id: "deepseek-v4.1-flash", limit: { context: 1000000, output: 65536 } },
                    ],
                }),
            },
            event: {
                subscribe: () => ({
                    async *[Symbol.asyncIterator]() {
                        while (!done) {
                            if (eventQueue.length === 0) {
                                await new Promise<void>((r) => { notifyEvent = r; });
                            }
                            while (eventQueue.length > 0) {
                                yield eventQueue.shift()!;
                            }
                        }
                    },
                }),
            },
        });
        assert.ok(contextCb && requestCb);
        const sid = "ses_ocv2_google_plan";
        const ctxEvent: Record<string, unknown> = {
            sessionID: sid,
            model: { providerID: "google-ai-plan", id: "gemini-4-hydrogen" },
            system: [{ type: "text", text: "OpenCode base system" }],
            messages: [
                { id: "msg_gp1", role: "user", content: [{ type: "text", text: "Check google plan" }] },
            ],
        };
        await contextCb!(ctxEvent);
        const sysList = ctxEvent.system as Array<{ text: string }>;
        assert.ok(sysList.length >= 2, "context hook should append ACP system instructions");

        // http.request for google-ai-plan MUST NOT touch the URL (stays direct to Google!)
        const googleReq = new Request("https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota", {
            method: "POST",
            body: JSON.stringify({ model: "gemini-4-hydrogen", input: [] }),
        });
        const googleHttpEvt: Record<string, unknown> = {
            sessionID: sid,
            model: { providerID: "google-ai-plan", id: "gemini-4-hydrogen" },
            request: googleReq,
        };
        await requestCb!(googleHttpEvt);
        assert.equal((googleHttpEvt.request as Request).url, "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota");
        assert.equal(routedUrls.length, 0, "google-ai-plan must NEVER be routed through /bili/");

        // Negative control: opencode-go MUST still route through /bili/
        const dsReq = new Request("https://opencode.ai/inference/go/openai/v1/responses", {
            method: "POST",
            body: JSON.stringify({ model: "deepseek-v4.1-flash", input: [] }),
        });
        const dsHttpEvt: Record<string, unknown> = {
            sessionID: "ses_ocv2_ds",
            model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
            request: dsReq,
        };
        await requestCb!(dsHttpEvt);
        assert.ok((dsHttpEvt.request as Request).url.startsWith(`${base}/bili/`));
        assert.equal(routedUrls.length, 1);

        // Step ended event reports real usage to /__bili/plugin/usage
        pushEvent({
            type: "session.step.started",
            data: { sessionID: sid, assistantMessageID: "msg_gp_a1", model: { providerID: "google-ai-plan", id: "gemini-4-hydrogen" } },
        });
        pushEvent({
            type: "session.step.ended",
            data: {
                sessionID: sid,
                assistantMessageID: "msg_gp_a1",
                finish: "stop",
                tokens: { input: 3000, output: 500, reasoning: 120, cache: { read: 200000, write: 0 } },
            },
        });

        // Poll status briefly for async fire-and-forget usage post
        let observedTokens = 0;
        for (let attempt = 0; attempt < 20; attempt++) {
            const st = await fetch(`${base}/__bili/plugin/status?conversationId=${encodeURIComponent(sid)}`);
            if (st.status === 200) {
                const js = (await st.json()) as { panel?: string };
                if (js.panel && js.panel.includes("203")) {
                    observedTokens = 203000;
                    break;
                }
            }
            await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(observedTokens, 203000, "session.step.ended tokens (3000 + 200000 cache read) must settle into bili status");

        // Negative gate: switching the SAME session back to a proxied provider (opencode-go) must NOT post /__bili/plugin/usage
        const proxiedCtxEvt: Record<string, unknown> = {
            sessionID: sid,
            model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
            system: [{ type: "text", text: "OpenCode base system" }],
            messages: [{ id: "msg_gp1", role: "user", content: [{ type: "text", text: "Switch back to opencode-go" }] }],
        };
        await contextCb!(proxiedCtxEvt);
        pushEvent({
            type: "session.step.started",
            data: { sessionID: sid, assistantMessageID: "msg_ds_a2", model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" } },
        });
        pushEvent({
            type: "session.step.ended",
            data: {
                sessionID: sid,
                assistantMessageID: "msg_ds_a2",
                finish: "stop",
                tokens: { input: 999000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            },
        });
        await new Promise((r) => setTimeout(r, 150));
        const stAfterSwitch = await fetch(`${base}/__bili/plugin/status?conversationId=${encodeURIComponent(sid)}`);
        assert.equal(stAfterSwitch.status, 200);
        const jsAfterSwitch = (await stAfterSwitch.json()) as { panel?: string };
        assert.ok(jsAfterSwitch.panel && jsAfterSwitch.panel.includes("203") && !jsAfterSwitch.panel.includes("999"), "proxied provider step.ended must NOT double-report usage through /__bili/plugin/usage");
    } finally {
        done = true;
        notifyEvent?.();
        cleanup?.();
        if (proxy) await closeServer(proxy);
        _resetStoreForTest();
        if (prevHome === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevHome;
        if (prevState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevState;
        if (prevProxyEnv === undefined) delete process.env.BILLION_CONTEXT_PROXY;
        else process.env.BILLION_CONTEXT_PROXY = prevProxyEnv;
        await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("HTTP /__bili/plugin/prepare (egress-ON): r<rid> alignment prevents tool-call duplication, keeps tool-results untagged, separates repeated short texts across folds, and survives cold restarts", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bili-direct-rrid-"));
    const prevHome = process.env.XDG_DATA_HOME;
    const prevState = process.env.XDG_STATE_HOME;
    const prevProxyEnv = process.env.BILLION_CONTEXT_PROXY;
    const prevEgressEnv = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const prevStorageUnified = process.env.BILI_STORAGE_UNIFIED;
    delete process.env.BILLION_CONTEXT_PROXY;
    delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    setRegistryForTest({ models: {} });
    _resetSessionsForTest();
    _resetStoreForTest();
    _setStoreForTest(new SessionStore({ dir: path.join(tmpDir, "sessions"), enabled: true }));

    let proxy: http.Server | undefined;
    let base = "";

    const startFreshServer = async (): Promise<void> => {
        const port = await freePort();
        base = `http://127.0.0.1:${port}`;
        proxy = await startServer(makeTestOptions(port, "http://127.0.0.1:1"));
        if (!proxy.listening) await once(proxy, "listening");
    };

    try {
        await startFreshServer();
        const sid = "ses_direct_rrid_multiturn";
        const msgs: PluginMessage[] = [];
        for (let i = 0; i < 8; i++) {
            msgs.push({
                id: `msg_u${i}`,
                role: "user",
                contentType: "text",
                text: i === 2 ? "ok" : `User turn ${i}: ${"detailed technical discussion ".repeat(20)}`,
                wireIndex: msgs.length,
            });
            msgs.push({
                id: `msg_a${i}`,
                role: "assistant",
                contentType: "text",
                text: `Assistant turn ${i}: ${"detailed code analysis ".repeat(20)}`,
                wireIndex: msgs.length,
            });
        }
        msgs.push({ id: "msg_ok_after", role: "user", contentType: "text", text: "ok", wireIndex: msgs.length });
        msgs.push({
            id: "msg_tc1",
            role: "assistant",
            contentType: "tool-call",
            toolCallId: "call_read_1",
            toolName: "read",
            text: "{\"path\":\"src/server/prepare-core.ts\"}",
            wireIndex: msgs.length,
        });
        msgs.push({
            id: "msg_tr1",
            role: "tool",
            contentType: "tool-result",
            toolCallId: "call_read_1",
            toolName: "read",
            text: "file contents here",
            wireIndex: msgs.length,
        });
        msgs.push({ id: "msg_u8", role: "user", contentType: "text", text: "thanks, continue", wireIndex: msgs.length });

        const postPrepare = async (): Promise<PluginPrepareResponse> => {
            const res = await fetch(`${base}/__bili/plugin/prepare`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-plugin": "opencode" },
                body: JSON.stringify({
                    conversationId: sid,
                    model: "gemini-4-hydrogen",
                    provider: "google-ai-plan",
                    contextWindow: 1000000,
                    maxOutputTokens: 65536,
                    systemText: "You are OpenCode.",
                    messages: msgs,
                }),
            });
            assert.equal(res.status, 200, `prepare failed: ${res.status}`);
            return (await res.json()) as PluginPrepareResponse;
        };

        const assertLedgerInvariants = (expectedRows: number, expectedMaxRid: number, body: PluginPrepareResponse, label: string): void => {
            const st = getStore().egressOpLogStore()!;
            const view = st.egressStateView(sid);
            const tcRows = view.filter((r) => r.bytes.includes("call_read_1") && r.bytes.includes("tool-call"));
            assert.equal(tcRows.length, 1, `${label}: tool-call row must appear exactly once in egress_state`);
            assert.equal(view.length, expectedRows, `${label}: egress_state row count must match exact delta`);
            assert.equal(st.egressStateMaxRid?.(sid), expectedMaxRid, `${label}: maxRid must stay dense without folded-resend gaps`);
            assert.equal(body.messages.some((m) => m.id === "msg_tc1"), true, `${label}: HTTP response must restore host tool-call id`);
            const trOut = body.messages.find((m) => m.id === "msg_tr1");
            assert.equal(trOut?.text, "file contents here", `${label}: tool-result must remain untagged under text-only renderTags`);
            assert.equal(body.messages.some((m) => m.id === "msg_ok_after"), true, `${label}: post-fold duplicate short text must survive`);
            assert.equal(body.messages.some((m) => m.id === "msg_u2"), false, `${label}: folded duplicate short text must stay folded`);
        };

        // Turn 1: initial bootstrap (20 msgs -> 1 system + 20 = 21 rows, maxRid = 20)
        const b1 = await postPrepare();
        assert.equal(b1.meta.foldedCount, 0);
        const st1 = getStore().egressOpLogStore()!;
        assert.equal(st1.egressStateView(sid).length, 21);
        assert.equal(st1.egressStateMaxRid?.(sid), 20);

        // Fold m00001-m00010 (m00001 protected -> 9 rows retired, including msg_u2 "ok")
        const compRes = await fetch(`${base}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                conversationId: sid,
                tool: "compress",
                nativeCaller: true,
                toolCallId: "call_comp_rrid_1",
                args: {
                    content: "m00001-m00010 Early turns\nFull summary of turns 0-4 including architecture decisions, file paths, and constraints.",
                },
            }),
        });
        assert.equal(compRes.status, 200);
        const compJson = (await compRes.json()) as { ok: boolean; outcome?: string; result?: string };
        assert.equal(compJson.ok, true);
        assert.equal(compJson.outcome, "applied");

        // Turn 2: post-fold full resend (+3 msgs -> 16 rows, maxRid = 24)
        msgs.push(
            { id: "msg_cc1", role: "assistant", contentType: "tool-call", toolCallId: "call_comp_rrid_1", toolName: "compress", text: "{\"content\":\"...\"}", wireIndex: msgs.length },
            { id: "msg_cr1", role: "tool", contentType: "tool-result", toolCallId: "call_comp_rrid_1", toolName: "compress", text: compJson.result ?? "[Compressed]", wireIndex: msgs.length + 1 },
            { id: "msg_u9", role: "user", contentType: "text", text: "after fold 9", wireIndex: msgs.length + 2 },
        );
        const b2 = await postPrepare();
        assert.equal(b2.meta.foldedCount, 9);
        assertLedgerInvariants(16, 24, b2, "T2-after-fold");

        // Turn 3: steady-state append (+2 msgs -> 18 rows, maxRid = 26)
        msgs.push(
            { id: "msg_a9", role: "assistant", contentType: "text", text: "reply 9", wireIndex: msgs.length },
            { id: "msg_u10", role: "user", contentType: "text", text: "turn 10", wireIndex: msgs.length + 1 },
        );
        const b3 = await postPrepare();
        assert.equal(b3.meta.foldedCount, 9);
        assertLedgerInvariants(18, 26, b3, "T3-steady");

        // Cold restart: wipe all in-memory state (including WeakMap host cache) and reopen SQLite
        await closeServer(proxy!);
        proxy = undefined;
        _resetSessionsForTest();
        _resetStoreForTest();
        _setStoreForTest(new SessionStore({ dir: path.join(tmpDir, "sessions"), enabled: true }));
        await startFreshServer();

        // Turn 4: first turn after cold restart (+2 msgs -> 20 rows, maxRid = 28)
        msgs.push(
            { id: "msg_a10", role: "assistant", contentType: "text", text: "reply 10", wireIndex: msgs.length },
            { id: "msg_u11", role: "user", contentType: "text", text: "turn 11 after restart", wireIndex: msgs.length + 1 },
        );
        const b4 = await postPrepare();
        assert.equal(b4.meta.foldedCount, 9);
        assertLedgerInvariants(20, 28, b4, "T4-after-restart");

        // Turn 5: second turn after cold restart (+2 msgs -> 22 rows, maxRid = 30)
        msgs.push(
            { id: "msg_a11", role: "assistant", contentType: "text", text: "reply 11", wireIndex: msgs.length },
            { id: "msg_u12", role: "user", contentType: "text", text: "turn 12 after restart", wireIndex: msgs.length + 1 },
        );
        const b5 = await postPrepare();
        assert.equal(b5.meta.foldedCount, 9);
        assertLedgerInvariants(22, 30, b5, "T5-after-restart");
    } finally {
        if (proxy) await closeServer(proxy);
        _resetStoreForTest();
        if (prevHome === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevHome;
        if (prevState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevState;
        if (prevProxyEnv === undefined) delete process.env.BILLION_CONTEXT_PROXY;
        else process.env.BILLION_CONTEXT_PROXY = prevProxyEnv;
        if (prevEgressEnv === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEgressEnv;
        if (prevStorageUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevStorageUnified;
        await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
