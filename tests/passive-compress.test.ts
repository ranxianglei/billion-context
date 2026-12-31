// Passive compression — the SYSTEM calls compress itself when
// compress.passiveCompress is on: a side-channel summary call to the session's
// own model, then applyCompression + commit. These tests pin runPassiveCompress's
// orchestration (summary -> applyCompression -> commit) and its failure paths,
// with a mock upstream standing in for the model and a fake core standing in for
// the kernel fold (the real fold is covered by the kernel test-suite).
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig, type CompressibleRange } from "acp-kernel";
import { runPassiveCompress } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import type { Session } from "../src/session.ts";

type PassiveArgs = Parameters<typeof runPassiveCompress>[0];

function mkRange(startRef: string, endRef: string): CompressibleRange {
    return { startRef, endRef, count: 1, tokens: 100, toolPct: 0, textPct: 100 };
}

const SUMMARY = "## Summary\nFolded the earlier work; key facts retained.";

// Force a direct (no-proxy) upstream so the summary call reaches our mock
// regardless of the host's proxy env.
function mkOpts(): ProxyOptions {
    return {
        port: 0, host: "127.0.0.1", upstream: "", routes: {},
        proxy: "", proxyFallback: { explicitDirect: true, defaultDirect: false },
    } as unknown as ProxyOptions;
}

function mkReq(upstream: string): http.IncomingMessage {
    // /bili/<absolute-url> is bili's zero-config routing form: resolveUpstream
    // strips the prefix and treats the rest as the upstream, so the summary
    // call lands on the mock server below.
    return { url: `/bili/${upstream}`, headers: {}, socket: { remoteAddress: "127.0.0.1" } } as unknown as http.IncomingMessage;
}

async function withUpstream(
    handler: (body: Record<string, unknown>) => { status: number; body: string },
    run: (upstream: string) => Promise<void>,
): Promise<void> {
    const bodies: Record<string, unknown>[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            let body: Record<string, unknown> = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { body = {}; }
            bodies.push(body);
            const out = handler(body);
            res.writeHead(out.status, { "content-type": "application/json" });
            res.end(out.body);
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const port = (upstream.address() as { port: number }).port;
    try { await run(`http://127.0.0.1:${port}`); }
    finally { upstream.close(); upstream.closeIdleConnections?.(); await once(upstream, "close"); }
}

test("passive compress: system calls compress itself — summary -> applyCompression -> commit", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    let captured: any;
    const newState = { nextBlockId: 1 };
    const core = {
        applyCompression: (input: unknown) => {
            captured = input;
            return { state: newState, result: { blocksCreated: 1, tokensCompressed: 500, errors: [], warnings: [] } };
        },
    } as unknown as PassiveArgs["core"];
    const session = { id: "pc1", metadata: {}, state: { nextBlockId: 0 } } as unknown as Session;
    await withUpstream(
        () => ({ status: 200, body: JSON.stringify({ content: [{ type: "text", text: SUMMARY }], stop_reason: "end_turn" }) }),
        async (upstream) => {
            const res = await runPassiveCompress({
                req: mkReq(upstream), opts: mkOpts(), protocol: "anthropic", session, log: () => {}, core,
                config: defaultConfig(200_000), messages: [],
                candidates: [mkRange("m00001", "m00010")],
                candidateProtectedRefs: new Set<string>(),
                topic: "demo",
                buildSideBody: (promptText, maxTokens) => ({ model: "m", max_tokens: maxTokens, messages: [{ role: "user", content: promptText }] }),
            });
            assert.equal(res.ok, true, JSON.stringify(res));
            // applyCompression got the model's summary on the requested span.
            assert.ok(captured, "applyCompression was called");
            assert.equal(captured.ranges.length, 1);
            assert.equal(captured.ranges[0].startRef, "m00001");
            assert.equal(captured.ranges[0].endRef, "m00010");
            assert.equal(captured.ranges[0].summary, SUMMARY);
            assert.equal(captured.ranges[0].topic, "demo");
            // applyCompression ran against the session's live state.
            assert.deepEqual(captured.state, { nextBlockId: 0 });
            // commit: non-egress session -> session.state becomes the folded state.
            assert.equal((session as unknown as { state: unknown }).state, newState, "session.state committed");
        },
    );
});

test("passive compress: the side-call carries the [bili-compress-summary] prompt", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    let seenPrompt = "";
    const core = { applyCompression: () => ({ state: { nextBlockId: 1 }, result: { blocksCreated: 1, tokensCompressed: 1, errors: [], warnings: [] } }) } as unknown as PassiveArgs["core"];
    const session = { id: "pc2", metadata: {}, state: { nextBlockId: 0 } } as unknown as Session;
    await withUpstream(
        (body) => {
            const msgs = body.messages as { content: string }[] | undefined;
            seenPrompt = Array.isArray(msgs) && msgs.length > 0 ? String(msgs[0].content) : "";
            return { status: 200, body: JSON.stringify({ content: [{ type: "text", text: SUMMARY }], stop_reason: "end_turn" }) };
        },
        async (upstream) => {
            await runPassiveCompress({
                req: mkReq(upstream), opts: mkOpts(), protocol: "anthropic", session, log: () => {}, core,
                config: defaultConfig(200_000), messages: [],
                candidates: [mkRange("m00003", "m00007")],
                candidateProtectedRefs: new Set<string>(),
                buildSideBody: (promptText) => ({ model: "m", messages: [{ role: "user", content: promptText }] }),
            });
            assert.ok(seenPrompt.includes("[bili-compress-summary]"), "side-call prompt is the summary directive, got: " + seenPrompt.slice(0, 80));
            assert.ok(seenPrompt.includes("m00003") && seenPrompt.includes("m00007"), "prompt names the span");
        },
    );
});

test("passive compress: summary call fails -> ok:false, no fold applied", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    let foldCalled = false;
    const core = { applyCompression: () => { foldCalled = true; return { state: {}, result: { blocksCreated: 1, tokensCompressed: 0, errors: [], warnings: [] } }; } } as unknown as PassiveArgs["core"];
    const session = { id: "pc3", metadata: {}, state: { nextBlockId: 0 } } as unknown as Session;
    await withUpstream(
        () => ({ status: 500, body: "boom" }),
        async (upstream) => {
            const res = await runPassiveCompress({
                req: mkReq(upstream), opts: mkOpts(), protocol: "anthropic", session, log: () => {}, core,
                config: defaultConfig(200_000), messages: [],
                candidates: [mkRange("a", "b")],
                candidateProtectedRefs: new Set<string>(),
                buildSideBody: () => ({ model: "m" }),
            });
            assert.equal(res.ok, false);
            assert.equal(foldCalled, false, "applyCompression not called when the summary is missing");
            assert.deepEqual((session as unknown as { state: unknown }).state, { nextBlockId: 0 }, "session.state untouched");
        },
    );
});

test("passive compress: fold produces 0 blocks -> ok:false", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const core = { applyCompression: () => ({ state: { nextBlockId: 0 }, result: { blocksCreated: 0, tokensCompressed: 0, errors: ["nothing left to fold"], warnings: [] } }) } as unknown as PassiveArgs["core"];
    const session = { id: "pc4", metadata: {}, state: { nextBlockId: 0 } } as unknown as Session;
    await withUpstream(
        () => ({ status: 200, body: JSON.stringify({ content: [{ type: "text", text: SUMMARY }], stop_reason: "end_turn" }) }),
        async (upstream) => {
            const res = await runPassiveCompress({
                req: mkReq(upstream), opts: mkOpts(), protocol: "anthropic", session, log: () => {}, core,
                config: defaultConfig(200_000), messages: [],
                candidates: [mkRange("a", "b")],
                candidateProtectedRefs: new Set<string>(),
                buildSideBody: () => ({ model: "m" }),
            });
            assert.equal(res.ok, false);
            assert.equal(res.detail, "no blocks created");
        },
    );
});
