import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";

process.env.NODE_ENV = "test";
// #9338 exercises the proxy-side preflight fold (the one-shot gate) and the
// in-request overflow refold. The egress plane skips preflight entirely by
// design (#9103) — pin the gate off so the gate/refold path is deterministic
// here (the same pin every legacy preflight suite uses).
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { createCore, defaultConfig, type CoreMessage } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { Prepared } from "../src/server.ts";
import { forward } from "../src/server/relay.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { getSession } from "../src/session.ts";

// #9338: Chat Completions HTTP 200 + SSE `context_length_exceeded` before any
// content (a backend error carried IN-BAND in an HTTP 200 event stream — the
// shape OpenAI-compatible gateways answer an over-window request with).
//
// The 400/413 branch in src/server/relay.ts never sees it: the client receives
// a fatal stream error, the #1195 refold never runs, and on a session whose
// one-shot preflight fold is already spent the identical oversized body is
// re-forwarded on every retry. The fix must:
//   1. detect an explicit overflow error in the SSE head BEFORE any text,
//      reasoning or tool output reached the client;
//   2. arm the shrink and run ONE bounded in-request refold (allowed despite
//      the spent one-shot gate, because the upstream just proved the wall);
//   3. re-send ONLY a body that actually shrank;
//   4. never replay after visible output;
//   5. answer with the upstream's own error (no unchanged resend) when there is
//      nothing foldable or the refold cannot converge;
//   6. leave non-overflow in-band errors on the existing path.

// Small conversation that fits a 10k window — used where the in-band shape is
// the only thing under test (no preflight fold may run first).
const SMALL_HISTORY = [
    { role: "user", content: "hello there" },
    { role: "assistant", content: "hi, how can I help?" },
    { role: "user", content: "what is the weather in Paris?" },
];

interface Call {
    stream: boolean;
    body: string;
}

/** ~25k estimated tokens against a 10k window: over-window, foldable. */
function bigHistory(tag: string): Array<{ role: string; content: string }> {
    return [
        { role: "user", content: `${tag}_0_ request start` },
        { role: "assistant", content: `${tag}_1_content_`.repeat(1_500) },
        { role: "user", content: `${tag}_2_content_`.repeat(1_500) },
        { role: "assistant", content: `${tag}_3_content_`.repeat(1_500) },
        { role: "user", content: `${tag}_4_content_`.repeat(1_500) },
        { role: "user", content: "keep this final request verbatim" },
    ];
}

function okChatSse(text: string, promptTokens = 1_000): string {
    return (
        `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: promptTokens, completion_tokens: 2, total_tokens: promptTokens + 2 } })}\n\n` +
        "data: [DONE]\n\n"
    );
}

function visibleThenOverflowSse(shape: "text" | "reasoning" | "tool_calls", overflow: string): string {
    if (shape === "text") {
        return (
            `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "partial answer" }, finish_reason: null }] })}\n\n` +
            overflow
        );
    }
    if (shape === "reasoning") {
        return (
            `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "thinking about the answer" }, finish_reason: null }] })}\n\n` +
            overflow
        );
    }
    const first = {
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":' } }] }, finish_reason: null }],
    };
    const second = {
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }, finish_reason: "tool_calls" }],
    };
    return `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(second)}\n\n${overflow}`;
}

/** #9338: the in-band overflow frame — HTTP 200, SSE, explicit verdict, no
 *  content. Mirrors the OpenAI-compatible gateway body carrying both the
 *  stated window and the rejected payload split. */
function inbandOverflowSse(window: number, requested: number): string {
    const completion = Math.max(1, Math.round(requested * 0.05));
    const messages = requested - completion;
    const message =
        `context_length_exceeded: This model's maximum context length is ${window} tokens. ` +
        `However, you requested ${requested} tokens (${messages} in the messages, ${completion} in the completion). ` +
        "Please reduce the length of the messages or completion.";
    return `data: ${JSON.stringify({ error: { message, type: "invalid_request_error", code: "context_length_exceeded" } })}\n\n` +
        "data: [DONE]\n\n";
}

function inbandNonOverflowErrorSse(): string {
    return `data: ${JSON.stringify({ error: { message: "rate limit exceeded for this deployment; try again later", type: "rate_limit_error" } })}\n\n` +
        "data: [DONE]\n\n";
}

/** #9338 review F7: an explicit overflow verdict with NO window/count numbers
 *  (the DeepSeek/Magpie-style "context_length_exceeded: Your input exceeds the
 *  context window of this model"). The arm then derives its ceiling from the
 *  local estimate and the declared window. */
function windowlessOverflowSse(): string {
    return `data: ${JSON.stringify({ error: { message: "context_length_exceeded: Your input exceeds the context window of this model.", type: "invalid_request_error", code: "context_length_exceeded" } })}\n\n` +
        "data: [DONE]\n\n";
}

/** #9338 review F6: the retry's own rejection (a distinct 4xx body). */
function retryRejectionJson(): string {
    return JSON.stringify({ error: { type: "invalid_request_error", message: "refold retry rejected: 9300 tokens > 9000 maximum (retry-after-refold)" } });
}

function anthropicToolUseThenOverflowSse(window: number, requested: number): string {
    return (
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", role: "assistant", usage: { input_tokens: 100 } } })}\n\n` +
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} } })}\n\n` +
        inbandOverflowSse(window, requested)
    );
}

function summaryJson(text: string): string {
    return JSON.stringify({
        id: "chatcmpl-summary",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 500, completion_tokens: 50, total_tokens: 550 },
    });
}

interface Gateway {
    server: http.Server;
    port: number;
    calls: Call[];
    streaming: () => Call[];
    summaries: () => Call[];
}

async function startGateway(
    onStream: (callIndex: number, res: http.ServerResponse, raw: string) => void,
    summarize: () => string,
): Promise<Gateway> {
    const calls: Call[] = [];
    let streamIndex = 0;
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed: { stream?: boolean } = {};
            try { parsed = JSON.parse(raw) as { stream?: boolean }; } catch { /* keep {} */ }
            calls.push({ stream: parsed.stream === true, body: raw });
            if (parsed.stream !== true) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(summarize());
                return;
            }
            const index = streamIndex;
            streamIndex += 1;
            onStream(index, res, raw);
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
        server,
        port: (server.address() as { port: number }).port,
        calls,
        streaming: () => calls.filter((c) => c.stream),
        summaries: () => calls.filter((c) => !c.stream),
    };
}

function proxyOptions(upstreamPort: number, window: number): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "claude-test": { context: window } } } },
        modelContextLimit: window,
        kernelConfig: defaultConfig(window),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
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

interface Harness {
    proxy: http.Server;
    proxyPort: number;
    close: () => Promise<void>;
}

async function startProxy(opts: ProxyOptions): Promise<Harness> {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    return {
        proxy,
        proxyPort: (proxy.address() as { port: number }).port,
        close: async () => {
            proxy.close();
            proxy.closeIdleConnections?.();
            await once(proxy, "close");
        },
    };
}

async function postChat(
    proxyPort: number,
    upstreamPort: number,
    sessionId: string,
    messages: Array<{ role: string; content: string }>,
    maxTokens = 1_024,
): Promise<{ status: number; text: string }> {
    const r = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": sessionId },
        body: JSON.stringify({ model: "claude-test", max_tokens: maxTokens, stream: true, messages }),
    });
    const text = await r.text();
    return { status: r.status, text };
}

async function closeAll(gateway: Gateway, harness: Harness): Promise<void> {
    await harness.close();
    gateway.server.close();
    gateway.server.closeIdleConnections?.();
    await once(gateway.server, "close");
}

// A (POSITIVE — the reported loop): a compression-managed session (committed
// fold, one-shot preflight shot spent) replays an over-window payload; the
// gateway answers HTTP 200 + an in-band context_length_exceeded frame before
// any content. bili must arm the shrink, fold ONCE more despite the spent
// one-shot gate, and re-send the shrunken body inside the same request — the
// client sees the retry's stream and never the error frame.
test("#9338 A: 200-SSE in-band overflow before any content → one bounded refold + resend on a compression-managed session", async (t) => {
    const WINDOW = 10_000;
    let summarySeq = 0;
    const gateway = await startGateway(
        (index, res) => {
            if (index === 1) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(inbandOverflowSse(WINDOW, 14_000));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(okChatSse("recovered", 800));
        },
        () => {
            summarySeq += 1;
            return summaryJson(`SUMMARY#${summarySeq}: folded older turns. Their original messages stay retrievable by block id (search_context / decompress) and the recent tail rides verbatim.`);
        },
    );
    const harness = await startProxy(proxyOptions(gateway.port, WINDOW));
    t.after(async () => { await closeAll(gateway, harness); });

    // Shot one: the fresh session's over-window payload folds via preflight
    // (the one-shot shot is now SPENT — compression managed).
    const r1 = await postChat(harness.proxyPort, gateway.port, "inband-a", bigHistory("H1"));
    assert.equal(r1.status, 200, r1.text.slice(0, 300));
    assert.ok(r1.text.includes("recovered"), "shot one streams the gateway's answer");
    const s = getSession("inband-a");
    assert.ok((s.state.stats?.compressionCount ?? 0) > 0, "precondition: the session is compression-managed");
    const firstBlocks = s.state.blocks.filter((b) => b.active);
    assert.ok(firstBlocks.length >= 1, "precondition: a first fold committed");
    const firstBlockIds = firstBlocks.map((b) => b.blockId);
    const summariesAfterShot1 = summarySeq;
    const forwardsAfterShot1 = gateway.streaming().length;
    const blocksAfterShot1 = s.state.blocks.length;
    assert.ok(summariesAfterShot1 >= 1, "shot one spent the preflight summarization");

    // Shot two: the SAME conversation plus regrown middle turns — the replay is
    // over-window again and the one-shot gate is spent. The gateway answers
    // HTTP 200 with the in-band overflow frame first.
    const regrown = [
        ...bigHistory("H1"),
        { role: "assistant", content: "R2_1_content_".repeat(1_500) },
        { role: "user", content: "R2_2_content_".repeat(1_500) },
    ];
    const r2 = await postChat(harness.proxyPort, gateway.port, "inband-a", regrown);
    assert.equal(r2.status, 200, "the turn is rescued in-request — the client keeps HTTP 200");
    assert.ok(r2.text.includes("recovered"), `the retry's stream reaches the client: ${r2.text.slice(0, 300)}`);
    assert.ok(!r2.text.includes("context_length_exceeded"), "the in-band overflow frame never reaches the client");

    const forwards = gateway.streaming().slice(forwardsAfterShot1);
    assert.equal(forwards.length, 2, `exactly the rejected forward + the folded retry (got ${forwards.length})`);
    assert.ok(forwards[0].body.includes("R2_2_content_"), "the rejected forward carried the regrown payload");
    const retrySummaryNumbers = [...forwards[1].body.matchAll(/SUMMARY#(\d+)/g)].map((m) => Number(m[1]));
    assert.ok(retrySummaryNumbers.some((n) => n > summariesAfterShot1), "the retry carries a FRESH fold summary produced by the recovery refold");
    assert.ok(retrySummaryNumbers.some((n) => n <= summariesAfterShot1), "the previous fold's summary still rides the rebuilt history — nothing was reset or dropped");
    assert.ok(forwards[1].body.length < forwards[0].body.length, "only a SHRUNKEN body was re-sent");
    assert.ok(summarySeq > summariesAfterShot1, "the refold ran preflight summarization despite the spent one-shot gate");

    // Prior fold + the recent tail survive; the original folded text stays
    // retrievable through the block ledger (nothing deleted or reset).
    const after = getSession("inband-a");
    const activeAfter = after.state.blocks.filter((b) => b.active);
    for (const id of firstBlockIds) {
        const block = activeAfter.find((b) => b.blockId === id);
        assert.ok(block, `the original fold block ${id} is still active`);
        assert.ok(typeof block.summary === "string" && block.summary.length > 0, "the original fold summary is intact and retrievable");
        const content = after.blockContents.get(id);
        assert.ok(content === undefined || content.full.text.length > 0, "the folded original content stays retrievable");
    }
    const freshBlock = after.state.blocks.some((b) => b.active && /SUMMARY#(?:[0-9]+)/.test(b.summary) && Number(/SUMMARY#([0-9]+)/.exec(b.summary)?.[1] ?? 0) > summariesAfterShot1);
    assert.ok(freshBlock, "the recovery committed a fold block holding the fresh summary");
    assert.ok(after.state.blocks.length >= blocksAfterShot1, "no fold block was removed by the recovery");
    const retryParsed = JSON.parse(forwards[1].body) as { messages?: Array<{ role?: string; content?: unknown }> };
    assert.ok((retryParsed.messages ?? []).length > 0, "the rebuilt retry body still carries the conversation");
});

// B (NEGATIVE — never replay after visible output): once any text, reasoning
// or tool output reached the client, the in-band overflow is NOT a zero-output
// shape — bili must not fold-and-resend and must not swap the stream. The
// overflow recovery leaves the existing truncation path alone.
for (const shape of ["text", "reasoning", "tool_calls"] as const) {
    test(`#9338 B (${shape}): an in-band overflow AFTER visible output is never replayed`, async (t) => {
        const WINDOW = 10_000;
        const gateway = await startGateway(
            (_index, res) => {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(visibleThenOverflowSse(shape, inbandOverflowSse(WINDOW, 14_000)));
            },
            () => summaryJson("SUMMARY: should never be produced"),
        );
        const harness = await startProxy(proxyOptions(gateway.port, WINDOW));
        t.after(async () => { await closeAll(gateway, harness); });

        const r = await postChat(harness.proxyPort, gateway.port, `inband-b-${shape}`, SMALL_HISTORY);
        assert.equal(r.status, 200);
        if (shape === "text") assert.ok(r.text.includes("partial answer"), "the visible text reached the client before the error");
        if (shape === "reasoning") assert.ok(r.text.includes("thinking about the answer"), "the reasoning output reached the client before the error");
        if (shape === "tool_calls") assert.ok(r.text.includes("get_weather"), "the tool call output reached the client before the error");

        assert.equal(gateway.summaries().length, 0, "no overflow refold was attempted after visible output");
        for (const call of gateway.calls) {
            assert.ok(!call.body.includes("SUMMARY"), "no refolded body was produced or re-sent");
        }
    });
}

// C (NEGATIVE — nothing foldable): a single enormous message has no foldable
// range. The upstream's own in-band error is what the client gets; bili must
// NOT re-send the unchanged oversized body (the blind re-send the reported
// loop is made of).
test("#9338 C: nothing foldable → the upstream's in-band error passes through, the body is not re-sent", async (t) => {
    // The declared window is wide (the payload fits it locally, so no preflight
    // runs up front); the UPSTREAM's real wall is much smaller.
    const DECLARED = 400_000;
    const STATED = 10_000;
    const gateway = await startGateway(
        (_index, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(inbandOverflowSse(STATED, 14_000));
        },
        () => summaryJson("SUMMARY: should never be produced"),
    );
    const harness = await startProxy(proxyOptions(gateway.port, DECLARED));
    t.after(async () => { await closeAll(gateway, harness); });

    // The over-window mass sits in the SYSTEM message: hard-protected, so there
    // is genuinely no foldable range even through the #330 relax path.
    const r = await postChat(harness.proxyPort, gateway.port, "inband-c", [
        { role: "system", content: `MEGA_SYS_${"payload ".repeat(60_000)}` },
        { role: "user", content: "hi" },
    ]);
    assert.equal(gateway.streaming().length, 1, "the oversized body is forwarded ONCE — no unchanged re-send");
    assert.equal(gateway.summaries().length, 0, "no summarization was spent on an unfoldable payload");
    assert.equal(r.status, 200, "the gateway's own 200 SSE shape is preserved");
    assert.ok(r.text.includes("context_length_exceeded"), "the upstream's actionable error reaches the client");
});

// D (NEGATIVE — cannot converge): the refolded retry is rejected with the same
// in-band overflow again. The recovery is bounded: exactly ONE refold, no loop,
// and the client receives the upstream's error instead of another resend.
test("#9338 D: a refold that still overflows in-band is bounded — one refold, no loop", async (t) => {
    const WINDOW = 10_000;
    const gateway = await startGateway(
        (index, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(index === 0 ? okChatSse("recovered", 800) : inbandOverflowSse(WINDOW, 14_000));
        },
        () => summaryJson("SUMMARY: folded older turns so the retry is smaller."),
    );
    const harness = await startProxy(proxyOptions(gateway.port, WINDOW));
    t.after(async () => { await closeAll(gateway, harness); });

    // Shot one commits the first folds (the session becomes compression
    // managed) — its stream is answered before the overflow shape starts.
    const r1 = await postChat(harness.proxyPort, gateway.port, "inband-d", bigHistory("D1"));
    assert.equal(r1.status, 200, r1.text.slice(0, 300));
    assert.ok((getSession("inband-d").state.stats?.compressionCount ?? 0) > 0, "precondition: the session is compression-managed");

    const forwardsBefore = gateway.streaming().length;
    const regrown = [
        ...bigHistory("D1"),
        { role: "assistant", content: "R2_1_content_".repeat(1_500) },
        { role: "user", content: "R2_2_content_".repeat(1_500) },
    ];
    const r2 = await postChat(harness.proxyPort, gateway.port, "inband-d", regrown);
    const forwards = gateway.streaming().slice(forwardsBefore);
    assert.equal(forwards.length, 2, `at most the rejected forward + ONE refolded retry (got ${forwards.length})`);
    assert.ok(forwards[1].body.length < forwards[0].body.length, "the retry was a shrunken body (the fold really committed)");
    assert.equal(r2.status, 200);
    assert.ok(r2.text.includes("context_length_exceeded"), "the client receives the upstream's explicit error after the bounded attempt");
});

// F (POSITIVE — the issue's "lower the configured window after the first
// fold" replay): the operator shrinks the per-model window after the session
// already committed folds. The saved-prefix replay is now over the (smaller)
// window, the one-shot shot is spent, and the gateway answers the replay with
// the in-band overflow — the recovery must fold the remainder and deliver the
// answer instead of leaving the session stuck on unchanged retries.
test("#9338 F: lowering the per-model window after the first fold still recovers an in-band overflow", async (t) => {
    const WINDOW = 10_000;
    const LOWERED = 8_000;
    let summarySeq = 0;
    const gateway = await startGateway(
        (index, res) => {
            if (index === 1) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(inbandOverflowSse(LOWERED, 9_000));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(okChatSse("recovered", 800));
        },
        () => {
            summarySeq += 1;
            return summaryJson(`SUMMARY#${summarySeq}: folded turns stay retrievable by block id.`);
        },
    );
    const opts = proxyOptions(gateway.port, WINDOW);
    const harness = await startProxy(opts);
    t.after(async () => { await closeAll(gateway, harness); });

    const r1 = await postChat(harness.proxyPort, gateway.port, "inband-f", bigHistory("F1"));
    assert.equal(r1.status, 200, r1.text.slice(0, 300));
    const s = getSession("inband-f");
    assert.ok((s.state.stats?.compressionCount ?? 0) > 0, "precondition: the first fold committed under the wider window");

    // Operator hot-reload: the per-model window (and the fallback limit) drop.
    opts.routes[`http://127.0.0.1:${gateway.port}`]!.models!["claude-test"]!.context = LOWERED;
    opts.modelContextLimit = LOWERED;

    const summariesAfterShot1 = summarySeq;
    const forwardsBefore = gateway.streaming().length;
    const regrown = [
        ...bigHistory("F1"),
        { role: "assistant", content: "R2_1_content_".repeat(1_500) },
        { role: "user", content: "R2_2_content_".repeat(1_500) },
    ];
    const r2 = await postChat(harness.proxyPort, gateway.port, "inband-f", regrown);
    assert.equal(r2.status, 200, r2.text.slice(0, 300));
    assert.ok(r2.text.includes("recovered"), `the replay is rescued in-request: ${r2.text.slice(0, 300)}`);
    const forwards = gateway.streaming().slice(forwardsBefore);
    assert.equal(forwards.length, 2, `rejected forward + folded retry (got ${forwards.length})`);
    assert.ok(forwards[1].body.length < forwards[0].body.length, "the retry was a shrunken body");
    assert.ok(summarySeq > summariesAfterShot1, "the refold folded under the LOWERED window");
});

// E (NEGATIVE — non-overflow): an in-band error that is NOT a context overflow
// keeps the existing path: no shrink armed, no refold, no fold committed.
test("#9338 E: a non-overflow in-band error does not take the overflow recovery path", async (t) => {
    const WINDOW = 10_000;
    const gateway = await startGateway(
        (index, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(index === 0 ? inbandNonOverflowErrorSse() : okChatSse("recovered", 300));
        },
        () => summaryJson("SUMMARY: should never be produced"),
    );
    const harness = await startProxy(proxyOptions(gateway.port, WINDOW));
    t.after(async () => { await closeAll(gateway, harness); });

    const r = await postChat(harness.proxyPort, gateway.port, "inband-e", SMALL_HISTORY);
    assert.equal(r.status, 200);
    assert.equal(gateway.summaries().length, 0, "no overflow refold ran for a non-overflow error");
    const s = getSession("inband-e");
    assert.equal(s.stats.lastInputTokensSource === "overflow-arm", false, "no overflow shrink was armed");
    for (const call of gateway.calls) {
        assert.ok(!call.body.includes("SUMMARY"), "no folded body was built");
    }
});

// G (review F6): the refolded retry is rejected with a non-2xx verdict of its
// own. The client must receive the RETRY's status + body (not the stale
// in-band frame), and the recovery must not refold a second time.
test("#9338 G: a non-2xx retry verdict reaches the client with no second refold", async (t) => {
    const WINDOW = 10_000;
    let summarySeq = 0;
    const gateway = await startGateway(
        (index, res) => {
            if (index === 1) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(inbandOverflowSse(WINDOW, 14_000));
                return;
            }
            if (index === 2) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(retryRejectionJson());
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(okChatSse("shot-one", 800));
        },
        () => {
            summarySeq += 1;
            return summaryJson(`SUMMARY#${summarySeq}: folded older turns stay retrievable by block id (search_context / decompress) and the recent tail rides verbatim.`);
        },
    );
    const harness = await startProxy(proxyOptions(gateway.port, WINDOW));
    t.after(async () => { await closeAll(gateway, harness); });

    const r1 = await postChat(harness.proxyPort, gateway.port, "inband-g", bigHistory("G1"));
    assert.equal(r1.status, 200, r1.text.slice(0, 200));
    assert.ok((getSession("inband-g").state.stats?.compressionCount ?? 0) > 0, "precondition: compression-managed");

    const forwardsBefore = gateway.streaming().length;
    const summariesBefore = summarySeq;
    const regrown = [
        ...bigHistory("G1"),
        { role: "assistant", content: "R2_1_content_".repeat(1_500) },
        { role: "user", content: "R2_2_content_".repeat(1_500) },
    ];
    const r2 = await postChat(harness.proxyPort, gateway.port, "inband-g", regrown);
    const forwards = gateway.streaming().slice(forwardsBefore);
    assert.equal(r2.status, 400, "the retry's own verdict status reaches the client");
    assert.ok(r2.text.includes("retry-after-refold"), `the retry's body is what the client sees: ${r2.text.slice(0, 200)}`);
    assert.ok(!r2.text.includes("context_length_exceeded"), "the stale in-band frame is not re-served");
    assert.equal(forwards.length, 2, `rejected forward + ONE refolded retry, no third forward (got ${forwards.length})`);
    assert.ok(summarySeq > summariesBefore, "the refold ran");
});

// H (review F7): windowless in-band context_length_exceeded — no window number,
// no token counts. The arm derives its ceiling locally (overflow-arm) and the
// gate-spent session still recovers.
test("#9338 H: windowless in-band context_length_exceeded still refolds on a gate-spent session", async (t) => {
    const WINDOW = 10_000;
    let summarySeq = 0;
    const gateway = await startGateway(
        (index, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (index === 1) {
                res.end(windowlessOverflowSse());
                return;
            }
            res.end(okChatSse(index === 0 ? "shot-one" : "recovered2", 800));
        },
        () => {
            summarySeq += 1;
            return summaryJson(`SUMMARY#${summarySeq}: folded older turns stay retrievable by block id.`);
        },
    );
    const harness = await startProxy(proxyOptions(gateway.port, WINDOW));
    t.after(async () => { await closeAll(gateway, harness); });

    const r1 = await postChat(harness.proxyPort, gateway.port, "inband-h", bigHistory("W1"));
    assert.equal(r1.status, 200, r1.text.slice(0, 200));
    assert.ok(r1.text.includes("shot-one"));
    assert.ok((getSession("inband-h").state.stats?.compressionCount ?? 0) > 0, "precondition: compression-managed (gate spent)");
    const summaryAfterShot1 = summarySeq;

    const forwardsBefore = gateway.streaming().length;
    const regrown = [
        ...bigHistory("W1"),
        { role: "assistant", content: "R2_1_content_".repeat(1_500) },
        { role: "user", content: "R2_2_content_".repeat(1_500) },
    ];
    const r2 = await postChat(harness.proxyPort, gateway.port, "inband-h", regrown);
    assert.equal(r2.status, 200, r2.text.slice(0, 300));
    assert.ok(r2.text.includes("recovered2"), `windowless overflow still recovered: ${r2.text.slice(0, 300)}`);
    assert.ok(!r2.text.includes("context_length_exceeded"), "the overflow frame never reaches the client");
    const forwards = gateway.streaming().slice(forwardsBefore);
    assert.equal(forwards.length, 2, `rejected forward + refolded retry (got ${forwards.length})`);
    assert.ok(forwards[1].body.length < forwards[0].body.length, "the retry body shrank");
    assert.ok(summarySeq > summaryAfterShot1, "the refold summarized despite the spent gate (windowless arm worked)");
});

// --- direct-relay cases (review F2 / F5): they need fetch-level control over
// the upstream Response objects (cancel observation, Anthropic start frames).

interface DirectReply {
    response: () => Response;
}

async function runDirectForward(
    t: TestContext,
    spec: {
        protocol: "openai" | "anthropic";
        requestBody: string;
        replies: DirectReply[];
        /** Returns the refolded body, or null for "unchanged / nothing foldable". */
        refold: (prepared: Prepared) => Promise<string | null>;
    },
): Promise<{ status: number; text: string; fetchCount: number; clientUrl: string }> {
    const url = `http://t5-9338.test/${spec.protocol === "openai" ? "v1/chat/completions" : "v1/messages"}`;
    const session = getSession(`t5-9338-${randomUUID()}`);
    const core = createCore();
    const config = defaultConfig(200_000);
    const messages: CoreMessage[] = [{ id: "m1", role: "user", contentType: "text", text: "Continue." }];
    const prepared: Prepared = {
        body: spec.requestBody,
        session,
        processedMessages: messages,
        originalMessages: messages,
        protocol: spec.protocol,
        stream: true,
        compressInjected: false,
        flowSystem: "",
    };
    const po: ProxyOptions = {
        host: "127.0.0.1", port: 0, upstream: url, routes: {},
        proxy: "", proxyMode: "direct", proxySource: "direct",
        modelContextLimit: 200_000, kernelConfig: config,
        compress: { injectTool: false, injectNudge: false },
        promptCache: { routing: "auto" }, compat: { roles: {} },
        streamErrorShape: "protocol", sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, passthroughSource: null,
        autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest",
        advisoryCheck: false, releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
    };
    const nativeFetch = globalThis.fetch;
    let fetchCount = 0;
    t.mock.method(globalThis, "fetch", async (_input: unknown, _init?: RequestInit) => {
        fetchCount += 1;
        const reply = spec.replies[Math.min(fetchCount - 1, spec.replies.length - 1)]!;
        return reply.response();
    });
    const server = http.createServer((req, res) => {
        req.resume();
        req.url = url;
        void forward(req, res, po, spec.requestBody, prepared, core, config, () => {}, undefined, "t5-9338",
            undefined,
            async () => {
                const nextBody = await spec.refold(prepared);
                if (nextBody === null) return null;
                return { body: nextBody, prepared: { ...prepared, body: nextBody } };
            },
            undefined, undefined, undefined,
            () => { /* release boundary */ },
        ).catch(() => { /* surfaced to the client */ });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const clientUrl = `http://127.0.0.1:${address.port}`;
    t.after(async () => {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections?.();
        await closed;
        globalThis.fetch = nativeFetch;
    });
    const r = await nativeFetch(clientUrl, { method: "POST", body: spec.requestBody });
    const text = await r.text();
    return { status: r.status, text, fetchCount, clientUrl };
}

const enc5 = new TextEncoder();

// F2 (review): the rejected upstream stream must be cancelled/released when the
// refold retry replaces it — dropping the Response would leave the reader
// locked until GC/abort (one leaked connection per recovery).
test("#9338 I (F2): the rejected in-band-overflow stream is cancelled when the retry replaces it", async (t) => {
    let cancelledOverflow = false;
    let cancelledRetry = false;
    const overflowFrame = inbandOverflowSse(10_000, 14_000);
    const body = JSON.stringify({ model: "test-model", stream: true, messages: [{ role: "user", content: "Continue." }] });
    const res = await runDirectForward(t, {
        protocol: "openai",
        requestBody: body,
        replies: [
            {
                response: () => new Response(new ReadableStream<Uint8Array>({
                    start(controller) { controller.enqueue(enc5.encode(overflowFrame)); /* stays open: a lingering rejected stream */ },
                    cancel() { cancelledOverflow = true; },
                }), { status: 200, headers: { "content-type": "text/event-stream" } }),
            },
            {
                response: () => new Response(new ReadableStream<Uint8Array>({
                    start(controller) { controller.enqueue(enc5.encode(okChatSse("recovered"))); controller.close(); },
                    cancel() { cancelledRetry = true; },
                }), { status: 200, headers: { "content-type": "text/event-stream" } }),
            },
        ],
        refold: async () => `${body} `,
    });
    assert.equal(res.status, 200);
    assert.ok(res.text.includes("recovered"), "the retry's stream reaches the client");
    assert.equal(res.fetchCount, 2, "rejected forward + one refold retry");
    assert.equal(cancelledOverflow, true, "the rejected stream was cancelled/released");
    assert.equal(cancelledRetry, false, "the accepted retry stream is consumed, not cancelled");
});

// F2 (review, second shape): a non-convergent recovery (the refolded retry is
// rejected with in-band overflow too) still cancels the FIRST rejected stream
// and forwards the SECOND one's error frames verbatim.
test("#9338 J (F2): a non-convergent recovery cancels the first rejected stream and forwards the second", async (t) => {
    let cancelledFirst = false;
    let cancelledSecond = false;
    const overflowFrame = inbandOverflowSse(10_000, 14_000);
    const body = JSON.stringify({ model: "test-model", stream: true, messages: [{ role: "user", content: "Continue." }] });
    const streamOf = (onCancel: () => void, closeAfterFrame: boolean): Response => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(enc5.encode(overflowFrame));
            // The FIRST rejected stream stays open (the shape a real gateway
            // leaves behind); the SECOND is the one the client ends up reading.
            if (closeAfterFrame) controller.close();
        },
        cancel() { onCancel(); },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
    const res = await runDirectForward(t, {
        protocol: "openai",
        requestBody: body,
        replies: [
            { response: () => streamOf(() => { cancelledFirst = true; }, false) },
            { response: () => streamOf(() => { cancelledSecond = true; }, true) },
        ],
        refold: async () => `${body} `,
    });
    assert.equal(res.fetchCount, 2, "one rejected forward + one refolded retry, no loop");
    assert.equal(cancelledFirst, true, "the first rejected stream was cancelled");
    assert.equal(cancelledSecond, false, "the second stream is forwarded to the client, not cancelled");
    assert.equal(res.status, 200);
    assert.ok(res.text.includes("context_length_exceeded"), "the upstream's own error frames reach the client");
});

// F5 (review): an Anthropic `content_block_start` that already carries tool
// identity (tool_use id + name) is real output — an in-band overflow after it
// must NOT be replayed.
test("#9338 K (F5): an Anthropic content_block_start with tool_use counts as output (no replay)", async (t) => {
    let refoldCalls = 0;
    const body = JSON.stringify({ model: "claude-test", max_tokens: 1024, stream: true, messages: [{ role: "user", content: "Continue." }] });
    const res = await runDirectForward(t, {
        protocol: "anthropic",
        requestBody: body,
        replies: [
            {
                response: () => new Response(new ReadableStream<Uint8Array>({
                    start(controller) { controller.enqueue(enc5.encode(anthropicToolUseThenOverflowSse(10_000, 14_000))); controller.close(); },
                }), { status: 200, headers: { "content-type": "text/event-stream" } }),
            },
        ],
        refold: async () => { refoldCalls += 1; return `${body} `; },
    });
    assert.equal(refoldCalls, 0, "no overflow refold after the tool_use start reached the client");
    assert.ok(res.text.includes("get_weather"), "the tool_use block start reached the client");
});
