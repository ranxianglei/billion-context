// Passive compression — the SYSTEM calls compress itself when
// compress.passiveCompress is on: a side-channel summary call to the session's
// own model, then the recommend→plan→execute fold + commit. These tests pin
// runPassiveCompress's orchestration (summary -> plan -> applyCompression -> gates
// -> commit), its failure paths, and the two wiring pins the PR review asked for:
//   N7a — the plan's #4348 output (aged compress refs stripped) reaches the executor
//         as protectedMessageIds (host wiring, not just the kernel in isolation);
//   N7b — an empty candidate set short-circuits to ok:false WITHOUT a summary call.
// A mock upstream stands in for the model and a fake core for the kernel fold (the
// real fold + gates are covered by the kernel test-suite and stream.ts's model path).
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { assignRefs, createInitialState, defaultConfig, type CompressibleRange, type CoreMessage } from "acp-kernel";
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
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            let body: Record<string, unknown> = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { body = {}; }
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

/** One compress exchange: assistant tool-call + tool result (receipt), same toolCallId.
 *  Mirrors the kernel's plan-strategy-4348 fixture. */
function compressExchange(n: number): CoreMessage[] {
    return [
        { id: `c${n}`, role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: `tc${n}`, text: `{"content":[{"startId":"m${n}","endId":"m${n}"}]}` },
        { id: `t${n}`, role: "tool", contentType: "tool-result", toolCallId: `tc${n}`, text: `fold ${n} receipt `.repeat(40) },
    ];
}

test("passive compress: system calls compress itself — summary -> applyCompression -> commit", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    let captured: any;
    const newState = { nextBlockId: 1, blocks: [] };
    const core = {
        applyCompression: (input: unknown) => {
            captured = input;
            return { state: newState, result: { blocksCreated: 1, tokensCompressed: 500, errors: [], warnings: [] } };
        },
    } as unknown as PassiveArgs["core"];
    const session = { id: "pc1", metadata: {}, state: { nextBlockId: 0, blocks: [] } } as unknown as Session;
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
            assert.deepEqual(captured.state, { nextBlockId: 0, blocks: [] });
            // commit: non-egress session -> session.state becomes the folded state.
            assert.equal((session as unknown as { state: unknown }).state, newState, "session.state committed");
        },
    );
});

test("passive compress: the side-call carries the [bili-compress-summary] prompt", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    let seenPrompt = "";
    const core = { applyCompression: () => ({ state: { nextBlockId: 1, blocks: [] }, result: { blocksCreated: 1, tokensCompressed: 1, errors: [], warnings: [] } }) } as unknown as PassiveArgs["core"];
    const session = { id: "pc2", metadata: {}, state: { nextBlockId: 0, blocks: [] } } as unknown as Session;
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
    const core = { applyCompression: () => { foldCalled = true; return { state: { nextBlockId: 1, blocks: [] }, result: { blocksCreated: 1, tokensCompressed: 0, errors: [], warnings: [] } }; } } as unknown as PassiveArgs["core"];
    const session = { id: "pc3", metadata: {}, state: { nextBlockId: 0, blocks: [] } } as unknown as Session;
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
            assert.deepEqual((session as unknown as { state: unknown }).state, { nextBlockId: 0, blocks: [] }, "session.state untouched");
        },
    );
});

test("passive compress: fold produces 0 blocks -> ok:false", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const core = { applyCompression: () => ({ state: { nextBlockId: 0, blocks: [] }, result: { blocksCreated: 0, tokensCompressed: 0, errors: ["nothing left to fold"], warnings: [] } }) } as unknown as PassiveArgs["core"];
    const session = { id: "pc4", metadata: {}, state: { nextBlockId: 0, blocks: [] } } as unknown as Session;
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

test("passive compress: plan wiring — aged compress refs stripped from protectedMessageIds (#4348)", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const config = defaultConfig(200_000);
    // 5 compress exchanges; the newest COMPRESS_EXCHANGE_KEEP_RECENT (3) are working
    // memory, the 2 oldest are machine exhaust the plan strips (#4348).
    const messages: CoreMessage[] = [{ id: "u0", role: "user", contentType: "text", text: "start ".repeat(50) }];
    for (let n = 1; n <= 5; n++) messages.push(...compressExchange(n));
    const state = createInitialState();
    state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
    const byRaw = state.messageRefs.byRaw;
    // The recommender protects EVERY compress-exchange half (no aged exemption), so
    // the candidate set carries all 10 refs; the plan must strip the aged halves.
    const candidateProtectedRefs = new Set<string>();
    for (let n = 1; n <= 5; n++) { candidateProtectedRefs.add(byRaw[`c${n}`]!); candidateProtectedRefs.add(byRaw[`t${n}`]!); }
    let captured: any;
    const core = {
        applyCompression: (input: unknown) => {
            captured = input;
            return { state: { nextBlockId: 1, blocks: [] }, result: { blocksCreated: 1, tokensCompressed: 500, errors: [], warnings: [] } };
        },
    } as unknown as PassiveArgs["core"];
    const session = { id: "pc5", metadata: {}, state } as unknown as Session;
    await withUpstream(
        () => ({ status: 200, body: JSON.stringify({ content: [{ type: "text", text: SUMMARY }], stop_reason: "end_turn" }) }),
        async (upstream) => {
            const res = await runPassiveCompress({
                req: mkReq(upstream), opts: mkOpts(), protocol: "anthropic", session, log: () => {}, core,
                config, messages, candidates: [mkRange("m00001", "m00020")], candidateProtectedRefs,
                buildSideBody: (promptText, maxTokens) => ({ model: "m", max_tokens: maxTokens, messages: [{ role: "user", content: promptText }] }),
            });
            assert.equal(res.ok, true, JSON.stringify(res));
            // The plan's #4348 output reached the executor as protectedMessageIds:
            // both halves of each aged exchange stripped, both halves of each recent
            // exchange kept (newest 3). This is the host wiring the kernel tests alone
            // do not cover — plan.protectedRefs -> applyCompression.protectedMessageIds.
            for (const n of [1, 2]) {
                assert.equal(captured.protectedMessageIds.has(byRaw[`c${n}`]), false, `aged c${n} stripped`);
                assert.equal(captured.protectedMessageIds.has(byRaw[`t${n}`]), false, `aged t${n} stripped`);
            }
            for (const n of [3, 4, 5]) {
                assert.equal(captured.protectedMessageIds.has(byRaw[`c${n}`]), true, `recent c${n} kept`);
                assert.equal(captured.protectedMessageIds.has(byRaw[`t${n}`]), true, `recent t${n} kept`);
            }
            assert.equal(captured.protectedMessageIds.size, 6);
        },
    );
});

test("passive compress: empty candidates -> ok:false WITHOUT a summary call", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    let summaryCalled = false;
    let foldCalled = false;
    const core = { applyCompression: () => { foldCalled = true; return { state: { nextBlockId: 1, blocks: [] }, result: { blocksCreated: 1, tokensCompressed: 1, errors: [], warnings: [] } }; } } as unknown as PassiveArgs["core"];
    const session = { id: "pc6", metadata: {}, state: { nextBlockId: 0, blocks: [] } } as unknown as Session;
    await withUpstream(
        () => { summaryCalled = true; return { status: 200, body: JSON.stringify({ content: [{ type: "text", text: SUMMARY }], stop_reason: "end_turn" }) }; },
        async (upstream) => {
            const res = await runPassiveCompress({
                req: mkReq(upstream), opts: mkOpts(), protocol: "anthropic", session, log: () => {}, core,
                config: defaultConfig(200_000), messages: [],
                candidates: [], candidateProtectedRefs: new Set<string>(),
                buildSideBody: () => ({ model: "m" }),
            });
            assert.equal(res.ok, false);
            assert.equal(res.detail, "plan produced no ranges");
            assert.equal(summaryCalled, false, "no summary side-call for an empty plan");
            assert.equal(foldCalled, false, "no fold for an empty plan");
        },
    );
});
