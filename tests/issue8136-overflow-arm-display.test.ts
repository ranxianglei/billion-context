import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

process.env.NODE_ENV = "test";
// #8136 D: the round-trip half exercises the legacy restore whitelist directly.
process.env.BILI_STORAGE_UNIFIED = "legacy";

// #8136: the overflow arm (#1839) is a rescue-grade baseline — the upstream's
// declared/stated window (the #3738 judging limit), not a measurement. But the
// prepare stamp wrote it into stats.contextTokens with contextTokensSource =
// "usage" (effectiveTokenCount returned the arm under the usage label), so the
// web UI's displayContextBest presented the judging limit as a usage-grade
// reading (the 872,000-as-usage triage mislead), and the nudge denominator
// inflated the very request the arm exists to rescue. Pinned here:
//   U1. kernelTokenCountSource maps the arm back to "usage" for kernel call
//       sites (an "estimate" source would trip the kernel's estimate-hold
//       deferral and delay the very rescue the arm exists to trigger).
//   U2-3. effectiveTokenCount returns the arm with its own "overflow-arm"
//       provenance (real-usage control unchanged).
//   U4-6. displayContextBest never presents the arm as usage: it falls through
//       to estimate (while a usage anchor exists) or upper (real-usage control
//       still wins).
//   E1. e2e: after a numberless overflow 400 + arm + in-request refold, the
//       session stamp carries "overflow-arm" (not "usage"), the display falls
//       through, and the next turn's nudge still sizes on the armed value
//       (rescue chain intact).
//   D1-2. lastUsagePayloadUpper (the #4805 anchorImpossible guard's input)
//       survives a reload round-trip; corrupt values are rejected at restore.

import type { CoreMessage } from "acp-kernel";
import { createInitialState, defaultConfig } from "acp-kernel";
import { startServer, effectiveTokenCount, kernelTokenCountSource } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions, _resetSessionsForTest, displayContextBest, type Session } from "../src/session.ts";
import { setLogCapture } from "../src/logger.ts";
import { rmrf } from "./tmp-rm.ts";

function statsSession(over: Partial<Session["stats"]>): Session {
    return {
        id: "issue8136-test",
        meta: {},
        stats: {
            requests: 1, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0,
            cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0,
            retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0,
            storeBytesSaved: 0, rangeRestores: 0,
            ...over,
        } as Session["stats"],
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    } as Session;
}

const msgs: CoreMessage[] = [
    { id: "m1", role: "user", contentType: "text", text: "x".repeat(4096) },
    { id: "m2", role: "assistant", contentType: "text", text: "y".repeat(4096) },
];

test("#8136 U1: kernelTokenCountSource maps the arm back to usage-grade for the kernel", () => {
    assert.equal(kernelTokenCountSource("overflow-arm"), "usage");
    assert.equal(kernelTokenCountSource("usage"), "usage");
    assert.equal(kernelTokenCountSource("estimate"), "estimate");
});

test("#8136 U2: effectiveTokenCount reports the overflow arm with its own provenance", () => {
    const session = statsSession({
        lastInputTokens: 872_000,
        lastInputTokensSource: "overflow-arm",
    });
    assert.deepEqual(effectiveTokenCount(session, msgs), { tokens: 872_000, source: "overflow-arm" });
});

test("#8136 U3: effectiveTokenCount keeps 'usage' for a real usage baseline (control)", () => {
    const session = statsSession({ lastInputTokens: 5000, lastInputTokensSource: "usage" });
    assert.deepEqual(effectiveTokenCount(session, msgs), { tokens: 5000, source: "usage" });
});

test("#8136 U4: displayContextBest falls through the arm to the estimate branch while a usage anchor exists", () => {
    const s = statsSession({
        contextTokens: 872_000,
        contextTokensSource: "overflow-arm",
        lastUsageGradeTokens: 5000,
        lastInputTokensSource: "overflow-arm",
        contextEstimateTokens: 2_400_000,
    });
    assert.deepEqual(displayContextBest({ stats: s.stats }), { tokens: 2_400_000, kind: "estimate" });
});

test("#8136 U5: displayContextBest falls through the arm to the upper bound without a usage anchor", () => {
    const s = statsSession({
        contextTokens: 872_000,
        contextTokensSource: "overflow-arm",
        lastInputTokensSource: "overflow-arm",
    });
    assert.deepEqual(displayContextBest({ stats: s.stats }), { tokens: 872_000, kind: "upper" });
});

test("#8136 U6: displayContextBest still presents a real usage reading as usage (control)", () => {
    const s = statsSession({ contextTokens: 5000, contextTokensSource: "usage" });
    assert.deepEqual(displayContextBest({ stats: s.stats }), { tokens: 5000, kind: "usage" });
});

const WINDOW = 120_000;

function okSse(reportUsage: boolean): string {
    const message: Record<string, unknown> = { id: "m1", role: "assistant" };
    if (reportUsage) message.usage = { input_tokens: 5000 };
    const start: Record<string, unknown> = { type: "message_start", message };
    const delta: Record<string, unknown> = { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null } };
    if (reportUsage) delta.usage = { output_tokens: 3 };
    return (
        `event: message_start\ndata: ${JSON.stringify(start)}\n\n` +
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n` +
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
        `event: message_delta\ndata: ${JSON.stringify(delta)}\n\n` +
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
    );
}

// Dense ASCII code fixture (same shape as the #1839/#1569/#1492 suites): the
// calibrated estimate of this view lands far below both the char-count upper
// bound and the 120k window, so no normally-sized turn may trigger preflight.
const LINE = (i: number) =>
    `const handler_${i} = (req: Request, res: Response) => { res.status(200).json({ status: "ok", id: ${i}, ts: Date.now() }); };`;
const HEAVY = (i: number) => `CODE_${i}_` + LINE(i).repeat(62);

type Msg = { role: string; content: unknown };

function baseConversation(): Msg[] {
    const msgs: Msg[] = [];
    for (let i = 0; i < 12; i++) {
        msgs.push({ role: i % 2 === 0 ? "user" : "assistant", content: i < 6 ? HEAVY(i) : `note_${i}_short tail ${i}` });
    }
    return msgs;
}

type VerdictRule = { when?: string; status?: number; body?: string };

/** Content-routed relay (copied from the #1839 suite): a streaming main request
 *  gets the verdict of the FIRST rule whose `when` substring appears in its
 *  LAST message's content, else 200 SSE with usage. A same-turn rescue resend
 *  (#3787) carries the injected compress-instruction tail — tests add an
 *  explicit rule for that shape. Kernel summary calls (non-stream) always get
 *  a summary. */
function makeRelay(rules: VerdictRule[] = []) {
    const received: Buffer[] = [];
    let nonStream = 0;
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks);
            received.push(raw);
            let parsed: Record<string, unknown> = {};
            try {
                parsed = JSON.parse(raw.toString("utf8"));
            } catch {
                /* non-JSON — treat as streaming forward */
            }
            if (parsed.stream !== true) {
                nonStream += 1;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id: "msg_summary",
                    type: "message",
                    role: "assistant",
                    model: "claude-relay",
                    content: [{ type: "text", text: "SUMMARY: ok." }],
                    stop_reason: "end_turn",
                    usage: { input_tokens: 500, output_tokens: 50 },
                }));
                return;
            }
            const msgsArr = Array.isArray(parsed.messages) ? (parsed.messages as Array<Record<string, unknown>>) : [];
            const lastMsg = msgsArr[msgsArr.length - 1];
            const tail = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");
            const rule = rules.find((r) => r.when !== undefined && tail.includes(r.when));
            if (!rule) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(okSse(true));
                return;
            }
            res.writeHead(rule.status ?? 500, { "content-type": "application/json" });
            res.end(rule.body ?? "");
        });
    });
    return { server, received, nonStreamCalls: () => nonStream };
}

function lastNudgeSized(logs: string[], sessionId: string): number {
    const re = new RegExp(`\\[${sessionId}\\] nudge .*?usage=\\d+% \\((\\d+)/`, "g");
    let m: RegExpExecArray | null;
    let last = -1;
    while ((m = re.exec(logs.join("\n"))) !== null) last = Number(m[1]);
    return last;
}

async function startHarness(sessionId: string, script: VerdictRule[]) {
    const logs: string[] = [];
    setLogCapture((level, msg) => { logs.push(`${level} ${msg}`); });
    _resetSessionsForTest();
    const relay = makeRelay(script);
    relay.server.listen(0, "127.0.0.1");
    await once(relay.server, "listening");
    const upstreamPort = (relay.server.address() as { port: number }).port;
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "claude-relay": { context: WINDOW } } } },
        modelContextLimit: WINDOW,
        kernelConfig: defaultConfig(WINDOW),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: true,
        debug: false,
        passthrough: false,
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null, autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}/bili/http://127.0.0.1:${upstreamPort}/v1/messages`;
    const headers = { "content-type": "application/json", "x-acp-session": sessionId };
    const post = (messages: Msg[]) => fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "claude-relay", max_tokens: 1024, stream: true, system: "You are a helpful assistant.", messages }),
    });
    const session = (): Session => {
        const s = listSessions().find((x) => x.id === sessionId);
        assert.ok(s, "session exists");
        return s!;
    };
    const close = async () => {
        await new Promise<void>((r) => proxy.close(() => r()));
        await new Promise<void>((r) => relay.server.close(() => r()));
    };
    return { logs, relay, post, session, close };
}

test("#8136 E1: the post-400 stamp keeps the arm's provenance; display falls through; rescue chain intact (e2e)", async () => {
    const id = "sess-8136-e1";
    const h = await startHarness(id, [
        { when: "step two?", status: 400, body: '{"error":{"message":"prompt is too long"}}' }, // turn 2: overflow, no window number
        // #3787: the numberless-overflow rescue re-sends with the injected
        // compress-instruction tail as its last message — same verdict, so the
        // rejection passes through and the stamp keeps the arm's provenance.
        { when: "when the tool returns, continue the task directly", status: 400, body: '{"error":{"message":"prompt is too long"}}' },
    ]);
    try {
        const base = baseConversation();
        const r1 = await h.post(base);
        assert.equal(r1.status, 200, "turn 1 succeeds");
        await r1.text();

        const msgs2: Msg[] = [...base, { role: "assistant", content: "ok, done." }, { role: "user", content: "step two?" }];
        const r2 = await h.post(msgs2);
        assert.equal(r2.status, 400, "overflow rejection passes through");
        await r2.text();
        const s = h.session();
        assert.equal(s.stats.lastInputTokensSource, "overflow-arm", "the arm keeps its own provenance");
        const armVal = s.stats.lastInputTokens;
        assert.ok(armVal > 0 && armVal <= WINDOW, "arm bounded by the declared window");
        // #8136: the prepare stamp must carry the arm's provenance, not
        // "usage" (pre-fix this was "usage" — the UI presented the judging
        // limit as a measured input).
        assert.equal(s.stats.contextTokens, armVal, "the stamp carries the arm baseline");
        assert.equal(s.stats.contextTokensSource, "overflow-arm", "the stamp keeps the arm's provenance");
        const best = displayContextBest({ stats: s.stats });
        assert.ok(best, "a display reading exists");
        assert.notEqual(best!.kind, "usage", "the arm is never presented as a usage reading");
        assert.equal(best!.kind, "estimate", "falls through to the outbound estimate while the turn-1 usage anchor exists");
        assert.equal(best!.tokens, s.stats.contextEstimateTokens);

        const msgs3: Msg[] = [...msgs2, { role: "assistant", content: "working." }, { role: "user", content: "step three?" }];
        const r3 = await h.post(msgs3);
        assert.equal(r3.status, 200, "turn 3 succeeds");
        await r3.text();
        const sized = lastNudgeSized(h.logs, id);
        assert.equal(sized, armVal, "the kernel still sizes on the armed value — rescue chain intact after the mapping");
    } finally {
        await h.close();
    }
});

function makeSession(id: string): Session {
    return {
        id,
        meta: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
}

type StatsBlob = Record<string, unknown>;

function findRecordFile(dir: string): string {
    const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1, `expected exactly one session record, found ${files.length}`);
    return join(dir, files[0] as string);
}

test("#8136 D1: lastUsagePayloadUpper survives a reload round-trip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8136-rt-"));
    try {
        const store = new SessionStore({ dir, debounceMs: 5, enabled: true });
        const s = makeSession("i8136-rt");
        s.stats.lastUsagePayloadUpper = 123_456;
        s.stats.lastInputTokens = 15_000;
        s.stats.lastUsageGradeTokens = 15_000;
        await store.writeNow(s);
        await store.flushAll([]);

        const back = new SessionStore({ dir, debounceMs: 5, enabled: true }).loadSync("i8136-rt");
        assert.ok(back, "session reloaded");
        assert.equal(back.stats.lastUsagePayloadUpper, 123_456, "lastUsagePayloadUpper round-trips");
        assert.equal(back.stats.lastInputTokens, 15_000, "control counter still round-trips");
        assert.equal(back.stats.lastUsageGradeTokens, 15_000, "control counter still round-trips");
    } finally {
        rmrf(dir);
    }
});

test("#8136 D2: corrupt lastUsagePayloadUpper is rejected at restore", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8136-rt-"));
    try {
        const store = new SessionStore({ dir, debounceMs: 5, enabled: true });
        const s = makeSession("i8136-rt2");
        s.stats.lastUsagePayloadUpper = 123_456;
        await store.writeNow(s);
        await store.flushAll([]);

        const file = findRecordFile(dir);
        const goodEnv = JSON.parse(readFileSync(file, "utf8")) as { payload: { stats: StatsBlob } };
        const loadMutated = (mutate: (stats: StatsBlob) => void): Session => {
            const env = structuredClone(goodEnv);
            mutate(env.payload.stats);
            writeFileSync(file, JSON.stringify(env));
            const back = new SessionStore({ dir, debounceMs: 5, enabled: true }).loadSync("i8136-rt2");
            assert.ok(back, "session reloaded");
            return back;
        };

        const bad = loadMutated((st) => { st.lastUsagePayloadUpper = -1; });
        assert.equal(bad.stats.lastUsagePayloadUpper, undefined, "negative value rejected");

        const badStr = loadMutated((st) => { st.lastUsagePayloadUpper = "123456"; });
        assert.equal(badStr.stats.lastUsagePayloadUpper, undefined, "non-number value rejected");
    } finally {
        rmrf(dir);
    }
});
