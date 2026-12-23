// Owner ruling 2026-12-14: with the egress plane ON (the DEFAULT since the
// 2026-12-09 ruling), anonymous requests are refused (400) instead of being
// served on the #309 prefix-affinity lane. This suite exercises the legacy
// lane, so it pins the plane OFF (the plane-ON refusal surface is pinned by
// tests/egress-identity-required.test.ts).
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import type { GoogleContent, GooglePart } from "acp-kernel/wire";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { listSessions } from "../src/session.ts";
import { MAX_LOOP_ROUNDS } from "../src/loop/index.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

// Gemini native wire end-to-end: the client replays a growing `contents` array
// against `/v1beta/models/<model>:streamGenerateContent?alt=sse`, the mock
// upstream demands compression through a `functionCall` part, and the proxy must
// (a) recognize the wire, (b) inject the ACP tool declarations, (c) execute the
// compress call server-side, and (d) forward a FOLDED, bounded payload while the
// client history keeps growing.
const TURNS = 60;
const LIVE_BYTES_THRESHOLD = 24 * 1024;
const CHARS_PER_TOKEN = 4;
const MSG_TOKENS = 120;
const SUMMARY_TEXT = "summary of the compressed middle segment: the conversation grew turn by turn while the proxy folded the middle of the history into this block";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

function close(server: http.Server): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.close((error) => (error ? reject(error) : resolve()));
    return promise;
}

function userText(i: number): string {
    const filler = "the quick brown fox jumps over the lazy dog. ";
    return `user turn ${i}: ${filler.repeat((MSG_TOKENS * CHARS_PER_TOKEN) / 46 | 0)}`;
}

function assistantText(i: number): string {
    const filler = "lorem ipsum dolor sit amet consectetur adipiscing elit ";
    return `assistant reply ${i}: ${filler.repeat((MSG_TOKENS * CHARS_PER_TOKEN) / 50 | 0)}`;
}

function googleFrame(parts: GooglePart[], finishReason?: string, usage?: Record<string, number>): string {
    const candidate: Record<string, unknown> = { content: { role: "model", parts }, index: 0 };
    if (finishReason) candidate.finishReason = finishReason;
    const frame: Record<string, unknown> = { candidates: [candidate], modelVersion: "gemini-test" };
    if (usage) frame.usageMetadata = usage;
    return `data: ${JSON.stringify(frame)}\n\n`;
}

const USAGE = { promptTokenCount: 1000, cachedContentTokenCount: 0, candidatesTokenCount: 50, thoughtsTokenCount: 0, totalTokenCount: 1050 };

type RelayState = {
    upstreamReqs: { bytes: number; contents: number; body: string }[];
    compressCalls: number;
    failedCompressions: number;
    lastDemandBytes: number;
    sinceDemand: number;
    firstBodyBytes: number | null;
    toolsInjected: number;
    systemForwarded: number;
    foldedReqs: number;
    shapeViolations: string[];
};

/** Narrows parsed JSON to an object for checked member access. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Gemini's request contract, to the depth the wire can violate it. The real
 *  API answers a violation with a generic `400 INVALID_ARGUMENT`, so the mock
 *  has to be the strict one: a nameless or mismatched `functionResponse`, an
 *  empty `parts` array, a repeated role, or a signature on a user part all
 *  make the whole request unusable — exactly what a lenient mock hides. */
function geminiShapeViolations(body: string): string[] {
    const problems: string[] = [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return ["body is not JSON"];
    }
    const root = asRecord(parsed);
    const contents = root && Array.isArray(root.contents) ? root.contents : undefined;
    if (!contents) return ["contents is not an array"];
    const callNames = new Set<string>();
    let previousRole: string | undefined;
    contents.forEach((entry, i) => {
        const content = asRecord(entry);
        if (!content) {
            problems.push(`content[${i}] is not an object`);
            return;
        }
        const role = typeof content.role === "string" ? content.role : "";
        if (role !== "user" && role !== "model") problems.push(`content[${i}] role=${JSON.stringify(content.role)}`);
        if (role === previousRole) problems.push(`content[${i}] repeats role ${role} — Gemini needs alternating roles`);
        previousRole = role;
        const parts = Array.isArray(content.parts) ? content.parts : undefined;
        if (!parts) {
            problems.push(`content[${i}] has no parts array`);
            return;
        }
        if (parts.length === 0) problems.push(`content[${i}] has an empty parts array`);
        parts.forEach((entry2, j) => {
            const part = asRecord(entry2);
            if (!part) {
                problems.push(`content[${i}].parts[${j}] is not an object`);
                return;
            }
            const payloads = ["text", "inlineData", "fileData", "functionCall", "functionResponse"].filter((k) => k in part);
            if (payloads.length === 0) problems.push(`content[${i}].parts[${j}] carries no payload`);
            if (part.thoughtSignature !== undefined && role !== "model") problems.push(`content[${i}].parts[${j}] carries a thoughtSignature on a ${role} part`);
            const call = asRecord(part.functionCall);
            if (call) {
                if (typeof call.name !== "string" || call.name.length === 0) problems.push(`content[${i}].parts[${j}] functionCall without a name`);
                else callNames.add(call.name);
            }
            const response = asRecord(part.functionResponse);
            if (response) {
                if (typeof response.name !== "string" || response.name.length === 0) problems.push(`content[${i}].parts[${j}] functionResponse without a name`);
                else if (!callNames.has(response.name)) problems.push(`content[${i}].parts[${j}] functionResponse name=${response.name} answers no call (calls seen: ${[...callNames].join(",") || "none"})`);
                if (asRecord(response.response) === undefined) problems.push(`content[${i}].parts[${j}] functionResponse.response is not an object`);
            }
        });
    });
    return problems;
}

function parseRefIds(body: string): string[] {
    const ids: string[] = [];
    const re = /<(?:acp|dcp-message-id)[^>]*>\s*(m\d+)\s*<\/(?:acp|dcp-message-id)>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) ids.push(m[1]!);
    return ids;
}

/** Mock Gemini upstream: SSE frames in the real shape, demanding a `compress`
 *  function call whenever the replayed conversation has grown past the demand
 *  threshold. The demand is measured on `contents` alone and, when no explicit
 *  threshold is passed, calibrated against the session's OWN fixed overhead
 *  (first request body = system prompt + tools + client systemInstruction):
 *  trigger = max(4KB, 35% of that overhead). A fixed whole-body threshold made
 *  the demand point depend on the prompt's size — the when-not-to-compress gate
 *  (+~2KB per request) pushed the first demand so late that the pre-compress
 *  peak breached the "client history far exceeds upstream" bound. Sizing the
 *  trigger off the overhead keeps the conversation-growth trigger stable as the
 *  prompt text grows. */
function startMockGemini(state: RelayState, threshold: number | null = null): http.Server {
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            const bytes = Buffer.byteLength(body);
            let contents = 0;
            // The demand tracks the CONVERSATION's growth (contents), not the whole body:
            // the system prompt (philosophy + when-not-to-compress gate + how-to-compress
            // + acp tags) is fixed per-request overhead and must not pull the demand forward.
            let contentBytes = 0;
            try {
                const parsed = JSON.parse(body) as { contents?: unknown[] };
                contents = Array.isArray(parsed.contents) ? parsed.contents.length : 0;
                contentBytes = Buffer.byteLength(JSON.stringify(parsed.contents ?? []));
            } catch {
                contents = 0;
            }
            if (state.firstBodyBytes === null && contents > 0) state.firstBodyBytes = bytes;
            const trigger = threshold ?? (state.firstBodyBytes ? Math.max(4096, Math.round(state.firstBodyBytes * 0.35)) : LIVE_BYTES_THRESHOLD);
            for (const problem of geminiShapeViolations(body)) state.shapeViolations.push(`req ${state.upstreamReqs.length + 1}: ${problem}`);
            if (body.includes("Compression FAILED")) state.failedCompressions++;
            if (body.includes('"functionDeclarations"') && body.includes('"compress"')) state.toolsInjected++;
            if (body.includes("you are a test assistant")) state.systemForwarded++;
            if (body.includes(SUMMARY_TEXT)) state.foldedReqs++;
            state.upstreamReqs.push({ bytes, contents, body });
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            const refIds = parseRefIds(body);
            state.sinceDemand++;
            const noShrinkAfterDemand = state.sinceDemand <= 2 && contentBytes >= state.lastDemandBytes * 0.9;
            const shouldCompress = contentBytes > trigger && refIds.length >= 12 && !noShrinkAfterDemand;
            if (shouldCompress) {
                state.lastDemandBytes = contentBytes;
                state.sinceDemand = 0;
                state.compressCalls++;
                const callId = `fc_compress_${state.compressCalls}`;
                // Fold a PROPORTIONAL slice (first two thirds of the refs, keeping
                // a recent tail): a fixed [2 .. len-10] span is empty/too small
                // while the session is young, which the early (overhead-calibrated)
                // trigger hits first — the kernel then rejects "too small".
                const foldEnd = Math.max(4, Math.floor(refIds.length * 0.66));
                res.write(
                    googleFrame([
                        {
                            functionCall: {
                                id: callId,
                                name: "compress",
                                args: {
                                    content: [
                                        {
                                            startId: refIds[2]!,
                                            endId: refIds[foldEnd]!,
                                            topic: "google grow compress e2e",
                                            summary: `${SUMMARY_TEXT} — ${refIds[2]!}..${refIds[foldEnd]!}`,
                                        },
                                    ],
                                },
                            },
                        },
                    ]),
                );
                res.write(googleFrame([], "STOP", USAGE));
            } else {
                res.write(googleFrame([{ text: assistantText(state.upstreamReqs.length) }]));
                res.write(googleFrame([], "STOP", USAGE));
            }
            res.end();
        });
    });
    server.listen(0, "127.0.0.1");
    return server;
}

/** Client-side view of the Gemini SSE stream: text parts plus the terminal marker
 *  the omp client requires (it throws when a stream ends without a finishReason). */
function readGoogleStream(raw: string): { text: string; finishReasons: string[]; toolCalls: string[] } {
    let text = "";
    const finishReasons: string[] = [];
    const toolCalls: string[] = [];
    for (const block of raw.split("\n\n")) {
        const line = block.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        let ev: { candidates?: { content?: { parts?: GooglePart[] }; finishReason?: string }[] };
        try {
            ev = JSON.parse(line.slice(5).trim()) as typeof ev;
        } catch {
            continue;
        }
        for (const cand of ev.candidates ?? []) {
            for (const part of cand.content?.parts ?? []) {
                if (typeof part.text === "string" && part.thought !== true) text += part.text;
            }
            for (const part of cand.content?.parts ?? []) {
                if (part.functionCall?.name) toolCalls.push(part.functionCall.name);
            }
            if (typeof cand.finishReason === "string") finishReasons.push(cand.finishReason);
        }
    }
    return { text, finishReasons, toolCalls };
}

function proxyOptions(upstreamPort: number): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gemini-test": { context: 1_000_000 } } } } as ProxyOptions["routes"],
        modelContextLimit: 1_000_000,
        kernelConfig: defaultConfig(1_000_000, {
            preserveRecentMessages: 3,
            preserveRecentTokens: 800,
            compress: { minCompressRange: 1000, maxSummaryLength: 20000, minSummaryLength: 50 },
        }),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        updateTag: "latest",
mitm: { enabled: false, domains: [] },
    };
}

type TurnResult = { text: string; finishReasons: string[] };

/** Drives TURNS turns of a growing Gemini conversation against the proxy. */
async function runConversation(url: string, headers: Record<string, string>, state: RelayState): Promise<{ clientBytes: number; replies: TurnResult[] }> {
    const contents: { role: string; parts: GooglePart[] }[] = [];
    const replies: TurnResult[] = [];
    for (let i = 1; i <= TURNS; i++) {
        contents.push({ role: "user", parts: [{ text: userText(i) }] });
        const res = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify({ contents, systemInstruction: { parts: [{ text: "you are a test assistant" }] }, generationConfig: { maxOutputTokens: 4096 } }),
        });
        if (!res.ok) assert.fail(`turn ${i}: HTTP ${res.status}: ${await res.text()}`);
        let raw = "";
        for await (const chunk of res.body!) raw += Buffer.from(chunk).toString("utf8");
        const view = readGoogleStream(raw);
        replies.push({ text: view.text, finishReasons: view.finishReasons });
        contents.push({ role: "model", parts: [{ text: view.text }] });
    }
    return { clientBytes: Buffer.byteLength(JSON.stringify({ contents })), replies };
}

test("e2e google: session-identified Gemini stream compresses and keeps the upstream payload bounded", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const state: RelayState = { upstreamReqs: [], compressCalls: 0, failedCompressions: 0, lastDemandBytes: Infinity, sinceDemand: 99, firstBodyBytes: null, toolsInjected: 0, systemForwarded: 0, foldedReqs: 0, shapeViolations: [] };
    const upstream = startMockGemini(state);
    await listen(upstream);
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startServer(proxyOptions(upstreamPort));
    await listen(proxy);
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1beta/models/gemini-test:streamGenerateContent?alt=sse`;

    try {
        const { clientBytes, replies } = await runConversation(url, { "x-acp-session": "google-grow-1" }, state);
        const maxUpstreamBytes = Math.max(...state.upstreamReqs.map((r) => r.bytes));
        const maxContents = Math.max(...state.upstreamReqs.map((r) => r.contents));

        // A compress cycle costs an extra upstream round-trip (the model answers
        // the compress call, the proxy re-requests), so the count sits above TURNS.
        assert.ok(state.upstreamReqs.length >= TURNS, `expected at least one upstream request per turn, got ${state.upstreamReqs.length}`);
        assert.ok(state.upstreamReqs.length < TURNS * 2, `compress rounds must not spiral (${state.upstreamReqs.length} requests for ${TURNS} turns)`);
        assert.equal(state.failedCompressions, 0, "compress tool calls must not fail");
        assert.equal(state.shapeViolations.length, 0, `every rebuilt Gemini request must satisfy the API contract: ${state.shapeViolations.slice(0, 4).join(" | ")}`);
        assert.equal(state.toolsInjected, state.upstreamReqs.length, "the ACP tool declarations must be injected on every request");
        assert.equal(state.systemForwarded, state.upstreamReqs.length, "the client's systemInstruction must survive every rebuild");
        assert.ok(state.compressCalls >= 2, `expected >= 2 compress cycles, got ${state.compressCalls}`);
        assert.ok(state.foldedReqs >= 1, "the folded summary must reach the upstream on a later turn");
        for (const [i, reply] of replies.entries()) {
            assert.ok(reply.text.length > 0, `turn ${i + 1}: the model reply must not be empty`);
            assert.ok(reply.finishReasons.includes("STOP"), `turn ${i + 1}: the client must see a finishReason (omp throws without one)`);
        }
        assert.ok(maxUpstreamBytes < LIVE_BYTES_THRESHOLD * 2, `upstream body must stay bounded (max ${maxUpstreamBytes}B vs threshold ${LIVE_BYTES_THRESHOLD}B)`);
        assert.ok(maxContents < TURNS, `upstream contents must stay below the client history (max ${maxContents} vs ${TURNS} turns)`);
        assert.ok(clientBytes > maxUpstreamBytes * 2, `client history (${clientBytes}B) should far exceed the max upstream body (${maxUpstreamBytes}B)`);
    } finally {
        await close(proxy);
        await close(upstream);
    }
});

test("e2e google: an anonymous Gemini client (no headers, omp's shape) attaches by prefix affinity and still compresses", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const state: RelayState = { upstreamReqs: [], compressCalls: 0, failedCompressions: 0, lastDemandBytes: Infinity, sinceDemand: 99, firstBodyBytes: null, toolsInjected: 0, systemForwarded: 0, foldedReqs: 0, shapeViolations: [] };
    const upstream = startMockGemini(state);
    await listen(upstream);
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startServer(proxyOptions(upstreamPort));
    await listen(proxy);
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1beta/models/gemini-test:streamGenerateContent?alt=sse`;

    try {
        const { replies } = await runConversation(url, {}, state);
        assert.ok(state.upstreamReqs.length >= TURNS && state.upstreamReqs.length < TURNS * 2, `request count must reflect the compress rounds (${state.upstreamReqs.length} for ${TURNS} turns)`);
        assert.equal(state.failedCompressions, 0, "compress tool calls must not fail");
        assert.equal(state.shapeViolations.length, 0, `every rebuilt Gemini request must satisfy the API contract: ${state.shapeViolations.slice(0, 4).join(" | ")}`);
        assert.ok(state.compressCalls >= 2, `expected >= 2 compress cycles without any client identity signal, got ${state.compressCalls}`);
        for (const [i, reply] of replies.entries()) {
            assert.ok(reply.text.length > 0, `turn ${i + 1}: the model reply must not be empty`);
            assert.ok(reply.finishReasons.includes("STOP"), `turn ${i + 1}: the client must see a finishReason`);
        }
    } finally {
        await close(proxy);
        await close(upstream);
    }
});

const PLUGIN_TURNS = 8;

test("e2e google: plugin mode (omp) keeps the agent's tool call, credits usage and ends the stream cleanly", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const state: RelayState = { upstreamReqs: [], compressCalls: 0, failedCompressions: 0, lastDemandBytes: Infinity, sinceDemand: 99, firstBodyBytes: null, toolsInjected: 0, systemForwarded: 0, foldedReqs: 0, shapeViolations: [] };
    const upstream = startMockGemini(state, 2 * 1024);
    await listen(upstream);
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startServer(proxyOptions(upstreamPort));
    await listen(proxy);
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1beta/models/gemini-test:streamGenerateContent?alt=sse`;

    const headers = { "x-bili-plugin": "omp", "x-bili-plugin-conversation": "omp-gemini-1" };
    const contents: { role: string; parts: GooglePart[] }[] = [];
    try {
        for (let i = 1; i <= PLUGIN_TURNS; i++) {
            contents.push({ role: "user", parts: [{ text: userText(i) }] });
            const res = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json", ...headers },
                body: JSON.stringify({ contents, generationConfig: { maxOutputTokens: 4096 } }),
            });
            if (!res.ok) assert.fail(`turn ${i}: HTTP ${res.status}: ${await res.text()}`);
            let raw = "";
            for await (const chunk of res.body!) raw += Buffer.from(chunk).toString("utf8");
            const view = readGoogleStream(raw);
            // #721 contract on the Gemini wire: a stream that delivered its
            // finishReason must NOT be reported to the agent as truncated.
            assert.ok(!raw.includes("upstream stream truncated"), `turn ${i}: no spurious truncation signal`);
            assert.ok(!/"error"\s*:/.test(raw), `turn ${i}: no in-band error frame`);
            assert.ok(view.finishReasons.includes("STOP"), `turn ${i}: terminal finishReason must reach the agent`);
            if (view.toolCalls.includes("compress")) {
                // plugin mode: the agent owns compression, so the proxy must hand
                // the call through instead of executing it.
                state.compressCalls++;
                assert.ok(!state.upstreamReqs.some((r) => r.body.includes(SUMMARY_TEXT)), "the proxy must not fold a plugin-owned tool call");
            }
            contents.push({ role: "model", parts: [{ text: view.text }] });
        }

        assert.ok(state.compressCalls >= 1, "the agent's compress call must reach the client");
        // Plugin mode suppresses wire tool injection: the agent registered the
        // ACP tools host-side, so the upstream never sees them.
        assert.equal(state.toolsInjected, 0, "plugin mode must not inject ACP tools into the wire body");
        assert.equal(state.failedCompressions, 0, "no compress failure marker");
        assert.equal(state.shapeViolations.length, 0, `plugin-mode bodies must satisfy the API contract too: ${state.shapeViolations.slice(0, 4).join(" | ")}`);
        // Usage sniffing is what keeps lastInputTokens (and therefore the nudge)
        // alive on this wire: the mock always reports promptTokenCount=1000.
        const googleSession = listSessions().find((s) => s.meta.protocol === "google");
        assert.ok(googleSession, "a google session must exist");
        assert.equal(googleSession.stats.lastInputTokens, 1000, "usageMetadata must be credited to the session");
    } finally {
        await close(proxy);
        await close(upstream);
    }
});


test("e2e google: a non-streaming generateContent turn stays JSON, passes the reply through and rebuilds the request", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const calls: { body: string }[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            calls.push({ body: Buffer.concat(chunks).toString("utf8") });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                candidates: [{ content: { role: "model", parts: [{ text: "non-streaming reply" }] }, finishReason: "STOP", index: 0 }],
                usageMetadata: USAGE,
                modelVersion: "gemini-test",
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await listen(upstream);
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startServer(proxyOptions(upstreamPort));
    await listen(proxy);
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1beta/models/gemini-test:generateContent`;

    try {
        const res = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "google-nonstream-1" },
            body: JSON.stringify({
                contents: [{ role: "user", parts: [{ text: userText(1) }] }],
                systemInstruction: { parts: [{ text: "you are a test assistant" }] },
                generationConfig: { maxOutputTokens: 4096 },
            }),
        });
        assert.ok(res.headers.get("content-type")?.includes("application/json"), "a non-streaming Gemini turn must stay JSON");
        const body = (await res.json()) as { candidates?: { content?: { parts?: GooglePart[] }; finishReason?: string }[] };
        assert.equal(body.candidates?.[0]?.content?.parts?.[0]?.text, "non-streaming reply", "the reply must pass through unchanged");
        assert.equal(body.candidates?.[0]?.finishReason, "STOP", "the finishReason must survive the rewrite");
        assert.equal(calls.length, 1, "exactly one upstream request");
        assert.ok(calls[0]!.body.includes("you are a test assistant"), "the client systemInstruction must survive the rebuild");
        assert.ok(calls[0]!.body.includes('"functionDeclarations"') && calls[0]!.body.includes('"compress"'), "the ACP tools must be injected on the non-streaming path");
        const session = listSessions().find((s) => s.meta.protocol === "google");
        assert.ok(session, "a google session must exist");
        assert.equal(session.stats.lastInputTokens, 1000, "usageMetadata must be credited on the non-streaming path");
    } finally {
        await close(proxy);
        await close(upstream);
    }
});

function jsonCandidate(parts: GooglePart[], promptTokens = 100) {
    return {
        candidates: [{ index: 0, content: { role: "model", parts }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: promptTokens, candidatesTokenCount: 7, thoughtsTokenCount: 2 },
    };
}

const statusCall = { functionCall: { name: "acp_status", id: "status-id", args: {} }, thoughtSignature: "opaque-signature==" };
type JsonRequest = { contents: GoogleContent[]; tools?: unknown[]; generationConfig?: unknown };
type JsonCandidate = ReturnType<typeof jsonCandidate>;
type GoogleError = { error: { code: number; status: string; message: string }; candidates?: unknown };

async function googleJsonHarness(t: import("node:test").TestContext,
    respond: (body: JsonRequest, round: number, res: http.ServerResponse) => unknown,
    { cloud = false, ccr = false } = {}) {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const requests: JsonRequest[] = [];
    const envelopes: Record<string, unknown>[] = [];
    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const wire = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
        if (cloud) envelopes.push(wire);
        const body = (cloud ? wire.request : wire) as JsonRequest;
        requests.push(body);
        const payload = await respond(body, requests.length, res);
        if (res.destroyed) return;
        if (payload instanceof Error) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: payload.message } }));
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(cloud ? { response: payload, traceId: "trace", metadata: {} } : payload));
    });
    upstream.listen(0, "127.0.0.1");
    await listen(upstream);
    const upstreamPort = (upstream.address() as import("node:net").AddressInfo).port;
    const options = proxyOptions(upstreamPort);
    if (ccr) options.compress.ccr = { enabled: true, minToolTokens: 50 };
    const proxy = await startServer(options);
    await listen(proxy);
    t.after(async () => {
        const closed = Promise.all([close(proxy), close(upstream)]);
        proxy.closeAllConnections();
        upstream.closeAllConnections();
        await closed;
    });
    const path = cloud ? "/v1internal:generateContent" : "/v1beta/models/gemini-test:generateContent";
    const url = `http://127.0.0.1:${(proxy.address() as import("node:net").AddressInfo).port}/bili/http://127.0.0.1:${upstreamPort}${path}`;
    const envelope = { project: "test-project", model: "gemini-test", requestType: "agent", requestId: "agent/4019" };
    const post = (contents: GoogleContent[], headers?: Record<string, string>, signal?: AbortSignal) => {
        const inner = { contents, tools: [{ functionDeclarations: [{ name: "client_lookup", parameters: { type: "OBJECT" } }] }], generationConfig: { maxOutputTokens: 4096 } };
        return fetch(url, { method: "POST", signal, headers: { "content-type": "application/json", "x-acp-session": t.name, ...headers },
            body: JSON.stringify(cloud ? { ...envelope, request: inner } : inner) });
    };
    return { requests, envelopes, post };
}

for (const restore of ["block", "range"]) {
    test(`#4019 generateContent finds a folded block, reads the original (${restore}), then answers`, async (t) => {
        const original = "Drawer label VIOLET-37: return the blue notebook.";
        const summary = "The early cedarquartz inventory notes have been catalogued.";
        const keyword = "cedarquartz";
        const signed = { thought: true, text: "find the record", thoughtSignature: "unaltered-thought==" };
        let stage: "warmup" | "fold" | "lookup" | "mixed" = "warmup";
        const lookup: JsonRequest[] = [];
        const h = await googleJsonHarness(t, (body) => {
            const last = body.contents.at(-1)!.parts;
            const response = last.find(p => p.functionResponse)?.functionResponse;
            if (stage === "warmup") return jsonCandidate([{ text: "Ready." }]);
            if (stage === "mixed") return jsonCandidate([
                { functionCall: { name: "decompress", args: { blockId: "b1", startId: "m00003", endId: "m00003" } } },
                { functionCall: { name: "client_lookup", args: {}, id: "local" } },
            ]);
            if (stage === "fold") return jsonCandidate(response
                ? [{ text: "Filed." }]
                : [{ functionCall: { name: "compress", args: { content: `m00002–m00006 cedarquartz inventory\n${summary}` } } }]);
            lookup.push(body);
            if (!response) return jsonCandidate([signed, { functionCall: { name: "search_context", args: { query: keyword }, id: "q" }, thoughtSignature: "search-signature==" }], 101);
            const receipt = String(asRecord(response.response)?.output);
            if (response.name === "search_context") {
                const blockId = /\bb\d+\b/.exec(receipt)?.[0];
                const args = restore === "block" ? { blockId, full: true } : { blockId, startId: "m00003", endId: "m00003" };
                return jsonCandidate(blockId ? [{ functionCall: { name: "decompress", args, id: "d" } }] : [{ text: "No block." }], 202);
            }
            const source = restore === "block" ? receipt : last[0]?.text;
            return jsonCandidate([{ text: source?.includes(original) ? original : "Missing original." }], 303);
        }, { ccr: restore === "range" });
        const contents: GoogleContent[] = [];
        for (let i = 1; i <= 11; i++) {
            const fill = Array.from({ length: i <= 3 ? 45 : 96 }, (_, j) => ` Inventory row ${i}/${j} count ${(i + j) % 91}.`).join("");
            contents.push({ role: "user", parts: [{ text: (i === 2 ? original : `Inventory ${i}.`) + fill }] },
                { role: "model", parts: [{ text: `Acknowledged entry ${i}.` + fill }] });
        }
        contents.push({ role: "user", parts: [{ text: "Prepare the inventory." }] });
        const warm = await (await h.post(contents)).json() as JsonCandidate;
        contents.push(warm.candidates[0]!.content, { role: "user", parts: [{ text: "Fold the early entries." }] });
        stage = "fold";
        const folded = await (await h.post(contents)).json() as JsonCandidate;
        contents.push(folded.candidates[0]!.content, { role: "user", parts: [{ text: "Find the cedarquartz inventory and quote its original drawer label." }] });
        stage = "lookup";
        const reply = await h.post(contents);
        const answer = await reply.json();
        assert.match(JSON.stringify(lookup[0]!.contents), /The early cedarquartz inventory/);
        assert.ok(!JSON.stringify(lookup[0]!.contents).includes(original), "the model must restore the hidden source to answer");
        assert.equal(lookup.length, 3, "search → decompress → model answer");
        assert.deepEqual(lookup[1]!.contents.at(-2)!.parts, [signed, { functionCall: { name: "search_context", args: { query: keyword }, id: "q" }, thoughtSignature: "search-signature==" }]);
        const search = lookup[1]!.contents.at(-1)!;
        assert.equal(search.role, "user");
        assert.equal(search.parts[0]!.functionResponse?.id, "q");
        assert.match(String(asRecord(search.parts[0]!.functionResponse?.response)?.output), /\bb1\b/);
        const restored = lookup[2]!.contents.at(-1)!.parts;
        assert.equal(restored.at(-1)?.functionResponse?.id, "d");
        if (restore === "range") {
            assert.ok(restored[0]!.text?.includes(original));
            const ack = String(asRecord(restored.at(-1)!.functionResponse?.response)?.output);
            assert.match(ack, /full content follows/);
            assert.ok(!ack.includes(original), "the #1097 original travels separately from the range ack");
        }
        assert.deepEqual(answer, jsonCandidate([{ text: original }], 303));
        const session = listSessions().find(s => s.id === reply.headers.get("x-bili-session"))!;
        const handoff = session.metadata.handoffResponse as { messages: { text?: string }[] };
        assert.deepEqual(handoff.messages.map(m => m.text), [original], "only the final model answer enters assistant history");
        assert.equal(session.stats.inputTokens, 100 * 3 + 101 + 202 + 303);
        assert.equal(session.stats.outputTokens, 9 * 6, "bill each upstream response once, including thoughts");
        if (restore === "range") {
            stage = "mixed";
            const before = h.requests.length;
            const mixed = await (await h.post(contents)).json() as JsonCandidate;
            const parts = mixed.candidates[0]!.content.parts;
            assert.equal(h.requests.length, before + 1);
            assert.equal(parts[0]?.functionCall?.id, "local");
            assert.ok(parts[1]?.text?.includes(original), "without a replay, #1097 delivers the queued original inline to the client");
        }
    });
}

const question = [{ role: "user", parts: [{ text: "Report the current status." }] }];

test("#4019 Cloud Code rewraps each generateContent turn and preserves parallel call ids", async (t) => {
    const calls = [statusCall, { functionCall: { name: "acp_status", args: {} } }];
    const h = await googleJsonHarness(t, (_body, round) => jsonCandidate(round === 1 ? calls : [{ text: "Final." }]), { cloud: true });
    const response = await (await h.post(question)).json() as { response: JsonCandidate };
    assert.equal(h.requests.length, 2);
    assert.deepEqual(h.envelopes.map(({ request: _, ...meta }) => meta), Array(2).fill({ project: "test-project", model: "gemini-test", requestType: "agent", requestId: "agent/4019" }));
    const second = h.requests[1]!;
    assert.deepEqual(second.contents.slice(0, -2), h.requests[0]!.contents);
    assert.deepEqual(second.contents.at(-2), { role: "model", parts: calls });
    const results = second.contents.at(-1)!.parts.map(p => p.functionResponse!);
    assert.deepEqual(results.map(p => p.name), ["acp_status", "acp_status"]);
    assert.equal(results[0]!.id, "status-id");
    assert.ok(!Object.hasOwn(results[1]!, "id"));
    assert.deepEqual(second.generationConfig, h.requests[0]!.generationConfig);
    assert.deepEqual(second.tools, h.requests[0]!.tools);
    assert.deepEqual(response.response, jsonCandidate([{ text: "Final." }]));
});

test("#4019 mixed Google calls retain the real tool and promote its signature without re-requesting", async (t) => {
    const real = { functionCall: { name: "client_lookup", args: { item: "x" }, id: "client-id" } };
    const h = await googleJsonHarness(t, () => jsonCandidate([statusCall, real]));
    const body = await (await h.post(question)).json() as JsonCandidate;
    assert.equal(h.requests.length, 1);
    assert.deepEqual(body.candidates[0]!.content.parts[0], { ...real, thoughtSignature: statusCall.thoughtSignature });
    assert.ok(body.candidates[0]!.content.parts[1]?.text);
});

for (const cloud of [false, true]) {
    test(`#4019 ${cloud ? "Cloud Code" : "generateContent"} propagates a rejected continuation without leaking the first tool call`, async (t) => {
        const h = await googleJsonHarness(t, (_body, round) => round === 1 ? jsonCandidate([statusCall]) : new Error("replay rejected"), { cloud });
        const reply = await h.post(question);
        const body = await reply.json();
        assert.equal(reply.status, 400);
        assert.deepEqual(body, { error: { code: 400, status: "INVALID_ARGUMENT", message: "replay rejected" } });
        assert.equal(h.requests.length, 2);
    });
}

test("#4019 Google prompt safety feedback on a replay is a native terminal response", async (t) => {
    const blocked = { promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 60 } };
    const h = await googleJsonHarness(t, (_body, round) => round === 1 ? jsonCandidate([statusCall]) : blocked);
    const reply = await h.post(question);
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), blocked);
    assert.equal(h.requests.length, 2);
});

test("#4019 generateContent stops at the cap without returning thoughts or an ACP receipt as an answer", async (t) => {
    const h = await googleJsonHarness(t, () => jsonCandidate([{ thought: true, text: "checking" }, statusCall]));
    const reply = await h.post(question);
    const body = await reply.json() as GoogleError;
    assert.equal(h.requests.length, MAX_LOOP_ROUNDS);
    assert.ok(reply.status >= 400);
    assert.match(body.error.message, /round limit/i);
    assert.equal(body.candidates, undefined);
    const session = listSessions().find(s => s.id === reply.headers.get("x-bili-session"))!;
    assert.equal(session.metadata.handoffResponse, undefined, "no tool-only failure is recorded as an assistant answer");
});

test("#4019 final-round model text and client tools still reach the caller", async (t) => {
    const client = { functionCall: { name: "client_lookup", args: {}, id: "client" } };
    let finalParts: GooglePart[] = [];
    const h = await googleJsonHarness(t, (_body, round) => jsonCandidate(round % MAX_LOOP_ROUNDS ? [statusCall] : finalParts));
    for (const final of [[{ text: "Model answer." }, statusCall], [client]]) {
        finalParts = final;
        const reply = await h.post(question);
        assert.equal(reply.status, 200);
        const body = await reply.json() as JsonCandidate;
        assert.deepEqual(body.candidates[0]!.content.parts, [final[0]]);
    }
    assert.equal(h.requests.length, MAX_LOOP_ROUNDS * 2);
});

test("#4019 native Google plugin owns its tool even in generateContent", async (t) => {
    const h = await googleJsonHarness(t, () => jsonCandidate([statusCall]));
    const reply = await h.post(question, { "x-bili-plugin": "omp", "x-bili-plugin-conversation": "4019-gemini-plugin" });
    assert.deepEqual(await reply.json(), jsonCandidate([statusCall]));
    assert.equal(h.requests.length, 1);
});

test("#4019 cancelling a pending Google replay closes upstream and leaves the session usable", { timeout: 12000 }, async (t) => {
    const waiting = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const h = await googleJsonHarness(t, async (_body, round, res) => {
        if (round === 1) return jsonCandidate([statusCall]);
        if (round === 2) {
            waiting.resolve();
            await once(res, "close");
            disconnected.resolve();
        }
        return jsonCandidate([{ text: "Available." }]);
    });
    const ac = new AbortController();
    t.after(() => ac.abort());
    const first = h.post(question, {}, ac.signal);
    await Promise.race([waiting.promise, first.then(() => { throw new Error("first request ended before its replay"); })]);
    // The network wait must release the tool execution lock for the same session.
    const concurrent = await h.post(question, {}, AbortSignal.timeout(5000));
    assert.deepEqual(await concurrent.json(), jsonCandidate([{ text: "Available." }]));
    ac.abort();
    await assert.rejects(first, { name: "AbortError" });
    await disconnected.promise;
    assert.equal(h.requests.length, 3);
});

test("#4019 a CCR retrieve delivers the stored original to the model inside its functionResponse", async (t) => {
    const needle = "The last inventory serial is ZF-814.";
    const stored = "Inventory row with a recorded serial. ".repeat(65) + needle;
    let ref: string | undefined;
    const h = await googleJsonHarness(t, (body, round) => {
        if (round === 1) return jsonCandidate([{ text: "Recorded." }]);
        if (round === 2) return jsonCandidate([{ functionCall: { name: "acp_retrieve", args: { ref }, id: "retrieve" } }]);
        const result = body.contents.at(-1)!.parts[0]?.functionResponse;
        const output = String(asRecord(result?.response)?.output);
        return jsonCandidate([{ text: result?.id === "retrieve" && output.includes(needle) ? needle : "Missing original." }]);
    }, { ccr: true });
    const seed = await h.post([
        ...question,
        { role: "model", parts: [{ functionCall: { name: "client_lookup", args: {}, id: "from-client" } }] },
        { role: "user", parts: [{ functionResponse: { name: "client_lookup", id: "from-client", response: { output: stored } } }] },
    ]);
    await seed.json();
    const session = listSessions().find(s => s.id === seed.headers.get("x-bili-session"))!;
    const store = session.contentStore!;
    ref = Object.keys(store.byRef).find(id => store.byHash[store.byRef[id]!.hash] === stored);
    assert.ok(ref, "use the actual ref assigned to this stored tool result");
    const resp = await h.post(question);
    assert.ok(!JSON.stringify(h.requests[1]!.contents).includes(needle), "the lookup does not resend the old tool output");
    assert.deepEqual(await resp.json(), jsonCandidate([{ text: needle }]));
    assert.equal(h.requests.length, 3);
});
