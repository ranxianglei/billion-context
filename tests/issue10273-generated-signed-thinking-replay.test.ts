import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest } from "../src/session.ts";

const THINKING = "server-generated signed thought";
const SIG = "sig-issue10273-anthropic";
const ANSWER = "signed answer";
const GTHINKING = "server-generated signed gemini thought";
const GSIG = "sig-issue10273-google";
const GANSWER = "signed gemini answer";

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function signedAnthropicStream(signed: boolean, signatureChunks: string[] = signed ? [SIG] : [], pureSignature = false): string {
    return (
        anthropicSse("message_start", { type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: 42 } } }) +
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }) +
        (pureSignature ? "" : anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: THINKING } })) +
        signatureChunks.map((chunk) => anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: chunk } })).join("") +
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }) +
        anthropicSse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }) +
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: ANSWER } }) +
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 1 }) +
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }) +
        anthropicSse("message_stop", { type: "message_stop" })
    );
}

function googleFrame(payload: Record<string, unknown>): string {
    return `data: ${JSON.stringify(payload)}\n\n`;
}

function googleStream(signed: boolean): string {
    const thoughtPart: Record<string, unknown> = { text: GTHINKING, thought: true };
    if (signed) thoughtPart.thoughtSignature = GSIG;
    return (
        googleFrame({ candidates: [{ content: { role: "model", parts: [thoughtPart] }, index: 0 }], modelVersion: "gemini-test" }) +
        googleFrame({ candidates: [{ content: { role: "model", parts: [{ text: GANSWER }] }, index: 0, finishReason: "STOP" }], modelVersion: "gemini-test" })
    );
}

interface Rig {
    messagesUrl: () => string;
    googleUrl: () => string;
    upstreamBodies: string[];
    closeAll: () => Promise<void>;
}

interface RigOptions {
    plane: "on" | "off";
    protocol?: "anthropic" | "google";
    inject?: boolean;
    signed?: boolean;
    signatureChunks?: string[];
    pureSignature?: boolean;
}

async function startRig(options: RigOptions): Promise<Rig> {
    const protocol = options.protocol ?? "anthropic";
    const inject = options.inject ?? false;
    const signed = options.signed ?? true;
    const dir = mkdtempSync(join(tmpdir(), "issue10273-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_CONFIG_FILE = "/nonexistent/bili-no-config.json";
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = options.plane === "on" ? "1" : "0";

    const upstreamBodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            upstreamBodies.push(Buffer.concat(chunks).toString("utf8"));
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(protocol === "google" ? googleStream(signed) : signedAnthropicStream(signed, options.signatureChunks, options.pureSignature));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _resetSessionsForTest();
    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    setRegistryForTest({});

    const modelName = protocol === "google" ? "gemini-test" : "claude-test";
    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { [modelName]: { context: 100_000 } } } },
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: inject, injectNudge: inject },
        promptCache: { routing: "auto" },
        log: false,
        sessionHeader: "x-acp-session",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null, autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const closeOne = (s: http.Server): Promise<void> =>
        new Promise((resolve, reject) => s.close((e) => (e ? reject(e) : resolve())));
    return {
        messagesUrl: () => `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/messages`,
        googleUrl: () => `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1beta/models/gemini-test:streamGenerateContent?alt=sse`,
        upstreamBodies,
        closeAll: async () => {
            await closeOne(proxy);
            await closeOne(upstream);
            store.closeQuietly();
            rmSync(dir, { recursive: true, force: true });
        },
    };
}

function collectAnthropicTextDeltas(sse: string): string {
    return [...sse.matchAll(/"type":"text_delta","text":("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1]!) as string).join("");
}

async function runAnthropicEgressOn(rig: Rig, sid: string, expectedSig = SIG, expectedChunks: string[] = [SIG], expectedThinking = THINKING): Promise<void> {
    const headers = { "content-type": "application/json", "x-acp-session": sid };
    const r1 = await fetch(rig.messagesUrl(), {
        method: "POST",
        headers,
        body: JSON.stringify({
            model: "claude-test",
            max_tokens: 1024,
            stream: true,
            prompt_cache_key: sid,
            messages: [{ role: "user", content: "seed" }],
        }),
    });
    assert.equal(r1.status, 200, `turn1 failed: ${await r1.clone().text()}`);
    const sse1 = await r1.text();
    if (expectedThinking.length > 0) assert.ok(sse1.includes(THINKING), "turn1 wire should carry thinking");
    const textDeltas = collectAnthropicTextDeltas(sse1);
    assert.ok(textDeltas.endsWith(ANSWER), "turn1 text delta carries the answer");
    for (const chunk of expectedChunks) assert.ok(sse1.includes(chunk), "turn1 wire should carry signature chunk");

    const r2 = await fetch(rig.messagesUrl(), {
        method: "POST",
        headers,
        body: JSON.stringify({
            model: "claude-test",
            max_tokens: 1024,
            stream: true,
            prompt_cache_key: sid,
            messages: [
                { role: "user", content: "seed" },
                { role: "assistant", content: [
                    { type: "thinking", thinking: expectedThinking, signature: expectedSig },
                    { type: "text", text: textDeltas },
                ] },
                { role: "user", content: "continue" },
            ],
        }),
    });
    assert.equal(r2.status, 200, `turn2 failed: ${await r2.clone().text()}`);
    await r2.text();

    assert.equal(rig.upstreamBodies.length, 2, "two turns hit upstream");
    const second = JSON.parse(rig.upstreamBodies[1]!) as { messages: Array<{ role: string; content: unknown }> };
    const assistant = second.messages.find((m) => m.role === "assistant");
    assert.ok(assistant, "assistant message present upstream");
    assert.ok(Array.isArray(assistant!.content), "assistant content is block array");
    const blocks = assistant!.content as Array<Record<string, unknown>>;
    const thinking = blocks.find((b) => b.type === "thinking");
    assert.ok(thinking, `signed thinking block missing upstream: ${JSON.stringify(blocks)}`);
    if (expectedThinking.length > 0) assert.ok(String(thinking!.thinking).endsWith(expectedThinking), `thinking text preserved: ${JSON.stringify(thinking!.thinking)}`);
    else assert.equal(String(thinking!.thinking).includes(ANSWER), false, "pure-signature thinking block must not absorb answer text");
    assert.equal(thinking!.signature, expectedSig);
    if (expectedThinking.length > 0) assert.equal(blocks.some((b) => b.type === "text" && String(b.text).includes(THINKING)), false, "thinking must not degrade to tagged text");
    else assert.equal(blocks.some((b) => b.type === "text" && String(b.text).includes("type=\"reasoning\"")), false, "pure-signature thinking must not degrade to a tagged text block");
}

test("#10273 egress-on: server-generated signed thinking keeps signature on client echo replay", async () => {
    const rig = await startRig({ plane: "on" });
    try {
        await runAnthropicEgressOn(rig, "issue10273-anthropic");
    } finally {
        await rig.closeAll();
    }
});

test("#10273 egress-on compress loop: server-generated signed thinking keeps signature on replay", async () => {
    const rig = await startRig({ plane: "on", inject: true });
    try {
        await runAnthropicEgressOn(rig, "issue10273-anthropic-loop");
    } finally {
        await rig.closeAll();
    }
});

test("#10273 egress-on: fragmented signature_delta chunks concatenate on replay", async () => {
    const sigA = "sig-issue10273-part-a";
    const sigB = "-part-b";
    const rig = await startRig({ plane: "on", signatureChunks: [sigA, sigB] });
    try {
        await runAnthropicEgressOn(rig, "issue10273-anthropic-chunked", sigA + sigB, [sigA, sigB]);
    } finally {
        await rig.closeAll();
    }
});

test("#10273 egress-on: pure-signature no-text thinking block is recorded and replayed", async () => {
    const rig = await startRig({ plane: "on", pureSignature: true });
    try {
        await runAnthropicEgressOn(rig, "issue10273-anthropic-pure-signature", SIG, [SIG], "");
    } finally {
        await rig.closeAll();
    }
});

test("#10273 egress-on google: signed thought keeps thoughtSignature on replay", async () => {
    const rig = await startRig({ plane: "on", protocol: "google" });
    try {
        const sid = "issue10273-google";
        const headers = { "content-type": "application/json", "x-acp-session": sid };
        const r1 = await fetch(rig.googleUrl(), {
            method: "POST",
            headers,
            body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "seed" }] }], generationConfig: { maxOutputTokens: 1024 } }),
        });
        assert.equal(r1.status, 200, `turn1 failed: ${await r1.clone().text()}`);
        const sse1 = await r1.text();
        assert.ok(sse1.includes(GTHINKING), "turn1 wire should carry signed thought");
        assert.ok(sse1.includes(GSIG), "turn1 wire should carry google signature");

        const modelParts: Array<Record<string, unknown>> = [];
        for (const line of sse1.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const payload = JSON.parse(line.slice(6)) as { candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }> };
            for (const cand of payload.candidates ?? []) {
                for (const part of cand.content?.parts ?? []) modelParts.push(part);
            }
        }
        assert.ok(modelParts.some((p) => p.thoughtSignature === GSIG), "google client echo carries signature");

        const r2 = await fetch(rig.googleUrl(), {
            method: "POST",
            headers,
            body: JSON.stringify({
                contents: [
                    { role: "user", parts: [{ text: "seed" }] },
                    { role: "model", parts: modelParts },
                    { role: "user", parts: [{ text: "continue" }] },
                ],
                generationConfig: { maxOutputTokens: 1024 },
            }),
        });
        assert.equal(r2.status, 200, `turn2 failed: ${await r2.clone().text()}`);
        await r2.text();

        assert.equal(rig.upstreamBodies.length, 2, "two turns hit upstream");
        const second = JSON.parse(rig.upstreamBodies[1]!) as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
        const model = second.contents.find((c) => c.role === "model");
        assert.ok(model, "model contents present upstream");
        const thought = model!.parts.find((p) => p.thought === true);
        assert.ok(thought, `signed google thought part missing upstream: ${JSON.stringify(model!.parts)}`);
        assert.ok(String(thought!.text).endsWith(GTHINKING), `google thought text preserved: ${JSON.stringify(thought!.text)}`);
        assert.equal(thought!.thoughtSignature, GSIG);
        assert.equal(model!.parts.some((p) => p.thought !== true && String(p.text ?? "").includes(GTHINKING)), false, "google thought must not degrade to plain text");
    } finally {
        await rig.closeAll();
    }
});

test("#10273 egress-off control: signed thinking replay is unchanged", async () => {
    const rig = await startRig({ plane: "off" });
    try {
        await runAnthropicEgressOn(rig, "issue10273-anthropic-off");
    } finally {
        await rig.closeAll();
    }
});

test("#10273 egress-on non-signed regression: unsigned thinking replay gains no signature", async () => {
    const rig = await startRig({ plane: "on", signed: false });
    try {
        const sid = "issue10273-anthropic-unsigned";
        const headers = { "content-type": "application/json", "x-acp-session": sid };
        const r1 = await fetch(rig.messagesUrl(), {
            method: "POST",
            headers,
            body: JSON.stringify({
                model: "claude-test",
                max_tokens: 1024,
                stream: true,
                prompt_cache_key: sid,
                messages: [{ role: "user", content: "seed" }],
            }),
        });
        assert.equal(r1.status, 200, `turn1 failed: ${await r1.clone().text()}`);
        const sse1 = await r1.text();
        const textDeltas = collectAnthropicTextDeltas(sse1);
        assert.ok(textDeltas.endsWith(ANSWER), "turn1 text delta carries the answer");
        assert.equal(sse1.includes(SIG), false, "unsigned upstream has no signature");

        const r2 = await fetch(rig.messagesUrl(), {
            method: "POST",
            headers,
            body: JSON.stringify({
                model: "claude-test",
                max_tokens: 1024,
                stream: true,
                prompt_cache_key: sid,
                messages: [
                    { role: "user", content: "seed" },
                    { role: "assistant", content: [
                        { type: "thinking", thinking: THINKING },
                        { type: "text", text: textDeltas },
                    ] },
                    { role: "user", content: "continue" },
                ],
            }),
        });
        assert.equal(r2.status, 200, `turn2 failed: ${await r2.clone().text()}`);
        await r2.text();

        const second = JSON.parse(rig.upstreamBodies[1]!) as { messages: Array<{ role: string; content: unknown }> };
        const assistant = second.messages.find((m) => m.role === "assistant");
        assert.ok(assistant && Array.isArray(assistant.content), "assistant message present upstream");
        const blocks = assistant!.content as Array<Record<string, unknown>>;
        assert.equal(blocks.some((b) => b.type === "thinking" && typeof b.signature === "string"), false, "no signature synthesized");
        assert.ok(blocks.some((b) => String(b.text ?? "").includes(THINKING)), `unsigned thinking text preserved per existing lane: ${JSON.stringify(blocks)}`);
    } finally {
        await rig.closeAll();
    }
});
