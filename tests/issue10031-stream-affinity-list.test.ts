import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { acpTag, defaultConfig, indexToRef } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import {
    AffinityProductStream,
    SKETCH_MAX_DEPTH,
    computeAffinityProducts,
    prefixAffinity,
    type AffinityProducts,
} from "../src/prefix-affinity.ts";
import { streamReadBody, evaluateStreamCandidate } from "../src/server/body-stream.ts";
import { streamedAffinityProducts } from "../src/server/handle.ts";
import { NeutralTurnStream, neutralTurnCanonical, neutralTurns, type NeutralTurn } from "../src/affinity-neutral.ts";
import { setLogCapture } from "../src/logger.ts";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

/**
 * #10031: on an ARMED STREAMED body (egress plane ON, incremental probe hit)
 * the parsed body is a synth whose message array is null. The affinity
 * projection (chain tracking #1486 + resume detection) therefore must come
 * from the streaming read itself: `streamReadBody` feeds every closed
 * conversation element into an `AffinityProductStream` BEFORE the #8991
 * discard controller can slide the retained window past it, and handle.ts
 * consumes those bounded products (`streamed.affinity`) instead of
 * re-materializing the full body text.
 *
 * Evidence here is comparative, on the REAL HTTP call path:
 *  - streamed armed (egress ON, plain request → streamReadBody) vs
 *    non-streamed armed (egress ON, `x-bili-pf-count` header keeps
 *    evaluateStreamCandidate false while the egress incremental probe still
 *    arms → handle.ts bodyText path) must record IDENTICAL chain fingerprints
 *    (depth / tailHash / itemHashes) and identical resume inheritance;
 *  - the same holds for a discarded-prefix body (1MB padded anchored body,
 *    WindowedBodySource) and for a no-anchor body (bootstrap);
 *  - streamReadBody-level proof that the discard really happened
 *    (`body.discardedBody === true`) and that the tap products equal
 *    `computeAffinityProducts(fullBodyMessages)`.
 */

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

function close(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function sseLine(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

const FILLER = "the quick brown fox jumps over the lazy dog again and again. ";

function startMockUpstream(): http.Server {
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            // Deterministic reply so the two arms' echoed histories are byte-identical.
            const text = `reply ${FILLER.repeat(4)}`;
            res.write(sseLine({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text } }] }));
            res.write(sseLine({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 500, completion_tokens: 50 } }));
            res.write("data: [DONE]\n\n");
            res.end();
        });
    });
    server.listen(0, "127.0.0.1");
    return server;
}

type ChatMsg = { role: string; content: string };

async function chat(url: string, messages: ChatMsg[], sessionId: string, extraHeaders: Record<string, string> = {}): Promise<string> {
    const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": sessionId, ...extraHeaders },
        body: JSON.stringify({ model: "gpt-test", stream: true, messages }),
    });
    if (!res.ok) assert.fail(`HTTP ${res.status}: ${await res.text()}`);
    const raw = await res.text();
    let reply = "";
    for (const line of raw.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
            const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
            reply += parsed.choices?.[0]?.delta?.content ?? "";
        } catch {
            /* ignore keepalives */
        }
    }
    return reply;
}

function proxyOpts(upstreamUrl: string): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: upstreamUrl,
        routes: { [upstreamUrl]: { models: { "gpt-test": { context: 1_000_000 } } } } as unknown as ProxyOptions["routes"],
        modelContextLimit: 1_000_000,
        kernelConfig: defaultConfig(1_000_000, {
            preserveRecentMessages: 2,
            preserveRecentTokens: 400,
            compress: { minCompressRange: 200, minSummaryLength: 20, maxSummaryLength: 5000 },
        }),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: true,
        logFile: "off",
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
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions;
}

const PAD = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor. ".repeat(120);

type PostOpts = { chunked?: boolean; extraHeaders?: Record<string, string>; noSession?: boolean };

function postRaw(port: number, body: string, sessionId: string, opts: PostOpts = {}): Promise<{ status: number; text: string }> {
    const payload = Buffer.from(body, "utf8");
    return new Promise((resolve, reject) => {
        const headers: Record<string, string | number> = {
            "content-type": "application/json",
            ...(opts.noSession ? {} : { "x-acp-session": sessionId }),
            ...(opts.extraHeaders ?? {}),
        };
        if (opts.chunked) headers["transfer-encoding"] = "chunked";
        else headers["content-length"] = payload.length;
        const req = http.request(
            { host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST", headers },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
            },
        );
        req.on("error", reject);
        if (opts.chunked) {
            void (async () => {
                for (let offset = 0; offset < payload.length; offset += 65536) {
                    req.write(payload.subarray(offset, Math.min(offset + 65536, payload.length)));
                    await new Promise((resolvePause) => setTimeout(resolvePause, 2));
                }
                req.end();
            })();
        } else {
            req.end(payload);
        }
    });
}

type BodySpec = { body: string; messages: unknown[] };

function streamedBody(padBytes: number, anchorBody: string): BodySpec {
    const NL = String.fromCharCode(10);
    const assistant = acpTag(indexToRef(2), 1, "assistant", undefined, "res") + NL + anchorBody + renderAnchorTag(2);
    const messages = [
        { role: "system", content: "SYS" },
        { role: "user", content: padBytes > 0 ? "x".repeat(padBytes) : "small pad" },
        { role: "assistant", content: assistant },
        { role: "user", content: "tail question" },
    ];
    return { body: JSON.stringify({ model: "gpt-test", stream: true, messages }), messages };
}

function bootstrapBody(): BodySpec {
    const messages = [
        { role: "system", content: "SYS" },
        { role: "user", content: `no anchor question ${PAD}` },
    ];
    return { body: JSON.stringify({ model: "gpt-test", stream: true, messages }), messages };
}

/** Transport of one arm on the real proxy:
 *  - "streamed": plain request, egress ON → evaluateStreamCandidate true →
 *    streamReadBody (the body-stream affinity tap);
 *  - "non-streamed-armed": egress ON + `x-bili-pf-count` header →
 *    evaluateStreamCandidate false (pf family never streams) while the
 *    incremental probe still arms (pfOwned is forced off under egress ON) →
 *    handle.ts bodyText path, the full-body reference;
 *  - "legacy": egress OFF → non-streamed legacy parse (parsed.messages array). */
type Arm = "streamed" | "non-streamed-armed" | "legacy";

const ARM_HEADERS: Record<Arm, Record<string, string>> = {
    streamed: {},
    "non-streamed-armed": { "x-bili-pf-count": "1" },
    legacy: {},
};

type ChainSnapshot = { depth: number; tailHash: string; itemHashes: string[] };

function snapshotChain(sessionId: string): ChainSnapshot {
    const entry = prefixAffinity.peekChain(sessionId);
    assert.ok(entry, `chain must be recorded for ${sessionId}`);
    return { depth: entry.depth, tailHash: entry.tailHash, itemHashes: [...entry.itemHashes] };
}

async function withProxy<T>(
    egressOn: boolean,
    fn: (ctx: { port: number; url: string; logs: string[] }) => Promise<T>,
): Promise<T> {
    const prevPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const prevState = process.env.XDG_STATE_HOME;
    const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "issue10031-"));
    process.env.BILI_ROLLOUT_EGRESS_PLANE = egressOn ? "1" : "0";
    process.env.XDG_STATE_HOME = stateHome;
    const logs: string[] = [];
    setLogCapture((level, msg) => {
        logs.push(`${level} ${msg}`);
    });
    _setStoreForTest(new SessionStore({ enabled: true }));
    setRegistryForTest({});
    const up = startMockUpstream();
    await listen(up);
    const upstreamUrl = `http://127.0.0.1:${(up.address() as { port: number }).port}`;
    const proxy = await startServer(proxyOpts(upstreamUrl));
    await listen(proxy);
    const port = (proxy.address() as { port: number }).port;
    try {
        return await fn({ port, url: `http://127.0.0.1:${port}/v1/chat/completions`, logs });
    } finally {
        setLogCapture(null);
        await close(proxy);
        await close(up);
        _resetStoreForTest();
        fs.rmSync(stateHome, { recursive: true, force: true });
        if (prevPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevPlane;
        if (prevState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevState;
    }
}

function runId(tag: string): string {
    return `${tag}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

type TurnArmResult = { parent: ChainSnapshot; child: ChainSnapshot; resumeInherited: boolean };

async function runTurnArm(arm: Arm, egressOn: boolean): Promise<TurnArmResult> {
    return withProxy(egressOn, async ({ url, logs }) => {
        const run = runId(arm.replace(/-/g, ""));
        const parentId = `${run}-parent`;
        const childId = `${run}-child`;
        const headers = ARM_HEADERS[arm];
        const history: ChatMsg[] = [];
        for (let i = 1; i <= 7; i++) {
            history.push({ role: "user", content: `turn ${i} ${PAD}` });
            const reply = await chat(url, history, parentId, headers);
            assert.ok(reply.length > 0, `parent turn ${i} must produce a reply (${arm})`);
            history.push({ role: "assistant", content: reply });
        }
        const parent = snapshotChain(parentId);
        assert.ok(parent.depth >= 1, `parent chain fingerprint must be non-null (${arm})`);

        const forked: ChatMsg[] = [...history, { role: "user", content: `fork child question ${PAD}` }];
        const childReply = await chat(url, forked, childId, headers);
        assert.ok(childReply.length > 0, `fork child turn must produce a reply (${arm})`);
        const child = snapshotChain(childId);
        assert.ok(child.depth > parent.depth, `child chain extends the inherited prefix (${arm})`);
        const resumeInherited = logs.some((line) => /\[resume-inheritance\].*inheriting refs\/blocks\/lineage/.test(line));
        assert.ok(resumeInherited, `child must hit findResumeParent (${arm})`);
        return { parent, child, resumeInherited };
    });
}

type SingleArmResult = { chain: ChainSnapshot; expected: ChainSnapshot; status: number };

async function runSingleArm(arm: Arm, spec: BodySpec, chunked: boolean, seed = false): Promise<SingleArmResult> {
    return withProxy(true, async ({ port }) => {
        const sessionId = runId(`${arm.replace(/-/g, "")}single`);
        if (seed) {
            const seeded = await postRaw(
                port,
                JSON.stringify({ model: "gpt-test", stream: true, messages: [{ role: "user", content: `seed ${PAD}` }] }),
                sessionId,
                { extraHeaders: ARM_HEADERS[arm] },
            );
            assert.equal(seeded.status, 200, `${arm} seed request must be served: ${seeded.text.slice(0, 300)}`);
        }
        const res = await postRaw(port, spec.body, sessionId, { chunked, extraHeaders: ARM_HEADERS[arm] });
        assert.equal(res.status, 200, `${arm} request must be served: ${res.text.slice(0, 300)}`);
        const fp = prefixAffinity.chainFingerprint(spec.messages);
        assert.ok(fp, "the body's full-body fingerprint must be non-null");
        const expected: ChainSnapshot = { depth: fp.depth, tailHash: fp.tailHash, itemHashes: fp.itemHashes.slice(-16) };
        return { chain: snapshotChain(sessionId), expected, status: res.status };
    });
}

test("#10031 streaming premise: the streamed arm streams and the pf-header control does not", () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const base = {
        method: "POST",
        urlPath: "/v1/chat/completions",
        rewrittenUrl: undefined,
        responsesCompact: false,
        passthroughMark: false,
        declaredWire: undefined,
        contentLength: 1024,
        tunnel: false,
    };
    const plain = { ...base, req: { headers: {} } as unknown as http.IncomingMessage };
    const pf = { ...base, req: { headers: { "x-bili-pf-count": "1" } } as unknown as http.IncomingMessage };
    assert.equal(evaluateStreamCandidate(plain), true, "streamed arm must take the streaming pipeline");
    assert.equal(evaluateStreamCandidate(pf), false, "non-streamed-armed control must bypass streaming (pf header family)");
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    assert.equal(evaluateStreamCandidate(plain), false, "egress plane OFF is the legacy non-streamed arm");
    delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
});

test("#10031 streamed armed vs non-streamed armed: identical chain fingerprint + fork resume inheritance", async () => {
    const streamed = await runTurnArm("streamed", true);
    const armedControl = await runTurnArm("non-streamed-armed", true);
    assert.deepEqual(streamed.parent, armedControl.parent, "parent chain fingerprint (depth/tailHash/itemHashes) must match the non-streamed armed path");
    assert.deepEqual(streamed.child, armedControl.child, "fork child chain fingerprint must match the non-streamed armed path");
    assert.equal(streamed.resumeInherited, true);
    assert.equal(armedControl.resumeInherited, true);

    const legacy = await runTurnArm("legacy", false);
    assert.ok(legacy.parent.depth >= 1);
    assert.ok(legacy.child.depth > legacy.parent.depth);
    assert.equal(legacy.resumeInherited, true);
});

test("#10031 discarded-prefix streamed body yields the same chain as the full-body non-streamed path", async () => {
    // Both arms seed one turn first: a 1MB body whose prefix the streaming read
    // discards cannot bootstrap against an EMPTY ledger — #9633 refuses that
    // combination (loud 400) for every arm, independently of this fix. The
    // assertion below is the strong one: the resulting chain equals the body's
    // OWN full-body chainFingerprint, i.e. the discarded prefix contributed.
    const spec = streamedBody(1048576, "world");
    const streamed = await runSingleArm("streamed", spec, true, true);
    const armedControl = await runSingleArm("non-streamed-armed", spec, false, true);
    assert.deepEqual(streamed.chain, streamed.expected, "discarded-prefix streamed chain must equal the full-body chainFingerprint");
    assert.deepEqual(armedControl.chain, armedControl.expected, "non-streamed armed chain must equal the full-body chainFingerprint");
    assert.deepEqual(streamed.chain, armedControl.chain, "discarded streamed chain must equal the non-streamed armed chain");
});

test("#10031 no-anchor streamed body (bootstrap) yields the same chain as the full-body non-streamed path", async () => {
    const spec = bootstrapBody();
    const streamed = await runSingleArm("streamed", spec, false);
    const armedControl = await runSingleArm("non-streamed-armed", spec, false);
    assert.deepEqual(streamed.chain, streamed.expected, "no-anchor streamed chain must equal the full-body chainFingerprint");
    assert.deepEqual(armedControl.chain, armedControl.expected, "no-anchor non-streamed armed chain must equal the full-body chainFingerprint");
    assert.deepEqual(streamed.chain, armedControl.chain, "no-anchor streamed chain must equal the non-streamed armed chain");
});

test("#10031 streamed body: discarded prefix keeps full-body affinity products; retained body does too", async () => {
    const discardedSpec = streamedBody(1048576, "world");
    const retainedSpec = streamedBody(0, "world");

    const streamOnce = async (body: string): Promise<Awaited<ReturnType<typeof streamReadBody>>> => {
        const buf = Buffer.from(body, "utf8");
        const mid = Math.floor(buf.length / 3);
        const req = Readable.from([buf.subarray(0, mid), buf.subarray(mid, 2 * mid), buf.subarray(2 * mid)]) as unknown as http.IncomingMessage;
        (req as unknown as { headers: Record<string, string> }).headers = {
            "content-type": "application/json",
            "x-acp-session": "stream-affinity-unit",
        };
        const ac = new AbortController();
        return streamReadBody("openai", req, { decodingSignal: ac.signal, admission: { observe: () => {} } });
    };

    const discarded = await streamOnce(discardedSpec.body);
    try {
        assert.equal(discarded.body.discardedBody, true, "1MB padded anchored body must take the #8991 discard path");
        const expected = computeAffinityProducts(discardedSpec.messages, { sketchCap: SKETCH_MAX_DEPTH });
        assert.deepEqual(discarded.affinity, expected, "pre-discard tap products must equal the full-body products");
    } finally {
        discarded.dispose();
    }

    const retained = await streamOnce(retainedSpec.body);
    try {
        assert.notEqual(retained.body.discardedBody, true, "small anchored body must stay fully retained");
        const expected = computeAffinityProducts(retainedSpec.messages, { sketchCap: SKETCH_MAX_DEPTH });
        assert.deepEqual(retained.affinity, expected, "retained streamed body products must equal the full-body products");
    } finally {
        retained.dispose();
    }
});

const PARITY_SHAPES: Array<{ name: string; messages: unknown[] }> = [
    {
        name: "openai (leading system run + tool calls + tool result)",
        messages: [
            { role: "system", content: "SYS" },
            { role: "developer", content: "DEV" },
            { role: "user", content: "first question " + PAD },
            {
                role: "assistant",
                content: "calling tools",
                tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
            },
            // consecutive assistant elements: the neutral-turn projection merges
            // them into ONE pending run — a per-element flush would split it.
            { role: "assistant", content: "part two of the same reply" },
            { role: "tool", tool_call_id: "call_1", content: "file body" },
            { role: "assistant", content: "final answer" },
            { role: "assistant", content: "and a trailing assistant note" },
            { role: "user", content: "follow up" },
        ],
    },
    {
        name: "anthropic (block content + thinking + tool_use/tool_result + image placeholder)",
        messages: [
            { role: "system", content: "SYS" },
            {
                role: "user",
                content: [
                    { type: "text", text: "look at this " + PAD },
                    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
                ],
            },
            {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "internal reasoning" },
                    { type: "text", text: "let me check" },
                    { type: "tool_use", id: "tu_1", name: "grep", input: { pattern: "x" } },
                ],
            },
            { role: "assistant", content: [{ type: "text", text: "continuation of the same assistant run" }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "match" }] },
            { role: "assistant", content: [{ type: "text", text: "done" }] },
            { role: "user", content: [{ type: "text", text: "[model changed: a -> b]" }] },
        ],
    },
    {
        name: "google (contents parts)",
        messages: [
            { role: "system", content: "SYS" },
            { role: "user", parts: [{ text: "google question " + PAD }] },
            { role: "model", parts: [{ text: "google answer" }] },
            { role: "model", parts: [{ functionCall: { name: "lookup", args: { q: "y" } } }] },
            { role: "user", parts: [{ text: "google follow up" }] },
        ],
    },
    {
        name: "responses (function_call / function_call_output items)",
        messages: [
            { role: "system", content: "SYS" },
            { role: "user", content: "responses question " + PAD },
            { type: "function_call", call_id: "fc_1", name: "shell", arguments: '{"cmd":"ls"}' },
            { type: "function_call", call_id: "fc_2", name: "shell", arguments: '{"cmd":"pwd"}' },
            { type: "function_call_output", call_id: "fc_1", output: "out" },
            { role: "assistant", content: "responses answer" },
            { role: "user", content: "responses follow up" },
        ],
    },
];

function nestContainers(depth: number): unknown {
    let value: unknown = "leaf";
    for (let i = 0; i < depth; i++) value = [value];
    return value;
}

async function streamBodyOnce(body: string): Promise<Awaited<ReturnType<typeof streamReadBody>>> {
    const buf = Buffer.from(body, "utf8");
    const req = Readable.from([buf]) as unknown as http.IncomingMessage;
    (req as unknown as { headers: Record<string, string> }).headers = {
        "content-type": "application/json",
        "x-acp-session": "stream-affinity-guard",
    };
    const ac = new AbortController();
    return streamReadBody("openai", req, { decodingSignal: ac.signal, admission: { observe: () => {} } });
}

test("#10031 nested > DEPTH_CAP fail-closed: guard rejects truncated streamed affinity, full parsed matches baseline", async () => {
    const deepFirst = [{ role: "user", content: [{ type: "tool_use", input: nestContainers(1025) }] }];
    const deepLast = [
        { role: "user", content: "first question " + PAD },
        { role: "assistant", content: "assistant answer " + PAD },
        { role: "user", content: [{ type: "tool_use", input: nestContainers(1025) }] },
    ];

    // ① scan not fail-closed (view present): the guard keeps streamed.affinity.
    const normalMessages = [
        { role: "user", content: "first question " + PAD },
        { role: "assistant", content: "assistant answer " + PAD },
    ];
    const normalStreamed = await streamBodyOnce(JSON.stringify({ model: "gpt-test", stream: true, messages: normalMessages }));
    try {
        assert.notEqual(normalStreamed.scan.view, null, "normal body must produce a probe view");
        assert.deepEqual(streamedAffinityProducts(normalStreamed), normalStreamed.affinity, "view valid → streamed.affinity is consumed");
        assert.deepEqual(normalStreamed.affinity, computeAffinityProducts(normalMessages, { sketchCap: SKETCH_MAX_DEPTH }));
    } finally {
        normalStreamed.dispose();
    }

    // ② nested > DEPTH_CAP fails closed (view null): the guard returns null so
    // handle.ts falls back to the full parsed projection (the baseline).
    for (const [name, messages] of [["deep-first", deepFirst], ["deep-last", deepLast]] as const) {
        const body = JSON.stringify({ model: "gpt-test", stream: true, messages });
        const streamed = await streamBodyOnce(body);
        try {
            assert.equal(streamed.scan.view, null, `${name}: nested > DEPTH_CAP must fail closed (view null)`);
            assert.equal(streamedAffinityProducts(streamed), null, `${name}: guard must reject the truncated streamed projection`);
            const baseline = computeAffinityProducts(messages, { sketchCap: SKETCH_MAX_DEPTH });
            assert.notDeepEqual(streamed.affinity, baseline, `${name}: truncated streamed products diverge from the baseline`);
            const parsed = JSON.parse(body) as { messages: unknown[] };
            const fallback = computeAffinityProducts(parsed.messages, { sketchCap: SKETCH_MAX_DEPTH });
            assert.deepEqual(fallback, baseline, `${name}: full parsed projection equals the baseline (hasUser/msgs/turns/hashes/tailTurn)`);
        } finally {
            streamed.dispose();
        }
    }
});

test("#10031 nested > DEPTH_CAP anonymous request (egress OFF) is served, not refused as NO_IDENTITY_MESSAGE", async () => {
    const messages = [{ role: "user", content: [{ type: "tool_use", input: nestContainers(1025) }] }];
    const body = JSON.stringify({ model: "gpt-test", stream: true, messages });
    const baseline = computeAffinityProducts(messages, { sketchCap: SKETCH_MAX_DEPTH });
    assert.equal(baseline.hasUser, true, "baseline products must carry a user message");

    await withProxy(false, async ({ port, logs }) => {
        const res = await postRaw(port, body, "", { noSession: true });
        assert.equal(res.status, 200, `nested anonymous request must be served: ${res.text.slice(0, 300)}`);
        assert.ok(
            !logs.some((line) => line.includes("no stable conversation identity")),
            "nested anonymous request must not hit the #286 NO_IDENTITY_MESSAGE refusal",
        );
        assert.ok(
            logs.some((line) => /\[prefix-affinity\] new anonymous session pfa-/.test(line)),
            "nested anonymous request must resolve a baseline anonymous session",
        );
    });
});

test("#10031 AffinityProductStream parity: element-by-element push === the neutralTurns projection on all wire shapes", () => {
    const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
    for (const shape of PARITY_SHAPES) {
        const turns = neutralTurns(shape.messages);

        // 1. the streamed neutral-turn projection equals the list projection
        //    (consecutive assistant-side elements must merge across pushes).
        const turnStream = new NeutralTurnStream();
        const streamedTurns: NeutralTurn[] = [];
        for (const message of shape.messages) streamedTurns.push(...turnStream.push(message));
        streamedTurns.push(...turnStream.finish());
        assert.deepEqual(streamedTurns, turns, `${shape.name}: streamed neutral turns must equal neutralTurns(messages)`);

        // 2. the v2 progressive chain over the reference turns, computed here
        //    from the list projection (independent of the product stream).
        let prev = "v2";
        let totalBytes = 0;
        const expectedHashes: string[] = [];
        for (const turn of turns) {
            const canonical = neutralTurnCanonical(turn);
            totalBytes += canonical.length;
            prev = sha(`${prev}\u0000${canonical}`);
            expectedHashes.push(prev);
        }
        if (totalBytes < 24) expectedHashes.length = 0;

        // 3. products built element-by-element equal the full-list products
        //    AND the reference chain computed from neutralTurns(messages).
        const stream = new AffinityProductStream({ sketchCap: SKETCH_MAX_DEPTH });
        for (const message of shape.messages) stream.push(message);
        const streamed = stream.finish();
        const expected: AffinityProducts = computeAffinityProducts(shape.messages, { sketchCap: SKETCH_MAX_DEPTH });
        assert.deepEqual(streamed, expected, `${shape.name}: streamed products must equal full-list products`);
        assert.deepEqual(streamed.hashes, expectedHashes, `${shape.name}: v2 chain must equal the neutralTurns(messages) chain`);
        assert.equal(streamed.turns, turns.length, `${shape.name}: v2 depth must equal the turn count`);
        assert.equal(streamed.hasUser, true, `${shape.name}: user message present`);
    }
});
