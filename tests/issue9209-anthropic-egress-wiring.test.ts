// #9209 wiring pin: PR #9175 (three-layer decouple) moved the anthropic egress
// into the lane registry (src/server/lane-converters.ts) but dropped the three
// egress protections the pre-decouple prepare-anthropic.ts ran on the array it
// actually sent:
//   1. dedupeAdjacentOutputConfig (#5688) — adjacent per-turn effort
//      directives 400 on OpenRouter's anthropic surface;
//   2. healAnthropicSystemPositions (#4570) — the position backstop for
//      messages appended AFTER coreToAnthropic's internal heal;
//   3. warnAnthropicThinkingPairs (#2864) — the lost-signed-thinking diagnostic.
// The main lane (toWire) and the nudge-decide side body
// (buildDecideSideBody) both lost them; the side body additionally cast the
// CORE array straight onto the wire (core fields contentType/text instead of
// role/content blocks), which 400s the side call outright. This file pins all
// three seams: the side body shape+dedupe, the toWire dedupe/warn/heal call
// sites, and the end-to-end invariant that the array actually sent passes the
// WC-023 position validator whatever path built it.
import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { anthropicToCore, coreToAnthropic, googleToCore } from "acp-kernel/wire";
import { startServer } from "../src/server.ts";
import { _resetReasoningViolationReportsForTest } from "../src/server.ts";
import { CONVERTERS } from "../src/server/lane-converters.ts";
import type { ProxyOptions } from "../src/config.ts";
import type { Session } from "../src/session.ts";
import { VALIDATORS } from "./wire-contract-fakes.ts";

type WireMsg = { role: string; content?: unknown; output_config?: unknown };

const directive = (effort: string): WireMsg => ({ role: "system", content: [], output_config: { effort } });

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

function close(server: http.Server): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.close((error) => (error ? reject(error) : resolve()));
    return promise;
}

function fakeSession(id: string): Session {
    return { id, meta: {}, state: {}, stats: { requests: 0 }, metadata: {} } as unknown as Session;
}

function collector(): { lines: string[]; log: (level: string, msg: string) => void } {
    const lines: string[] = [];
    return { lines, log: (_level, msg) => lines.push(msg) };
}

// ---------------------------------------------------------------------------
// 1. side body: wire shape (not core shape) + #5688 dedupe + #4570 heal
// ---------------------------------------------------------------------------

test("#9209 side body: buildDecideSideBody renders WIRE shape, not the core cast, and dedupes adjacent directives", () => {
    _resetReasoningViolationReportsForTest();
    const body = {
        model: "m", max_tokens: 100,
        messages: [
            { role: "user", content: "q1" },
            { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "sig1" }, { type: "tool_use", id: "tu1", name: "f", input: {} }] },
            directive("max"),
            directive("low"),
            { role: "user", content: "q3" },
        ],
    };
    const core = anthropicToCore(body as never).msgs;
    const sideBody = CONVERTERS.anthropic.buildDecideSideBody!({
        parsed: body as Record<string, unknown>,
        core,
        tools: [],
        systemText: "sys",
        promptText: "decide?",
        maxTokens: 64,
        model: "claude-sonnet-4-5",
        strictEchoArmed: false,
        log: () => {},
        sessionId: "9209-anthropic",
    });
    const messages = sideBody["messages"] as Array<Record<string, unknown>>;

    // The cast bug put core fields on the wire: every message carried
    // contentType/text and NO content blocks. Pin the wire shape instead.
    for (const m of messages) {
        assert.equal(m["contentType"], undefined, "no core field (contentType) on the wire");
        assert.ok("content" in m, `wire message has content: ${JSON.stringify(m).slice(0, 120)}`);
    }
    // #5688: the two adjacent directives collapsed to the latter (keep-latter).
    const dirs = messages.filter((m) => m["role"] === "system" && m["output_config"] != null);
    assert.equal(dirs.length, 1, "exactly one directive survives the side-body dedupe");
    assert.deepEqual(dirs[0], directive("low"), "the LATTER effort wins");
    // The decision prompt rides as the final user message before the trailing
    // system run (#5432 insertion point).
    const prompt = messages[messages.length - 2] as { role: string; content: unknown };
    assert.equal(prompt["role"], "user");
    assert.equal(prompt["content"], "decide?", "the decision prompt is placed before the trailing system run");
    // #4570 + WC: the array actually sent passes the position validator.
    assert.deepEqual(VALIDATORS.anthropic(sideBody), [], "side body passes the wire-contract validator");
});

// ---------------------------------------------------------------------------
// 2. toWire seam: #5688 dedupe + #2864 warn + #4570 heal at the call site
// ---------------------------------------------------------------------------

test("#9209 toWire: adjacent directives are collapsed at the seam and the collapse is logged", () => {
    _resetReasoningViolationReportsForTest();
    const body = {
        model: "m", max_tokens: 100,
        messages: [
            { role: "user", content: "q1" },
            directive("max"),
            directive("low"),
            { role: "user", content: "q3" },
        ],
    };
    const core = anthropicToCore(body as never).msgs;
    const cap = collector();
    const outBody = CONVERTERS.anthropic.toWire({
        core,
        nudgeText: undefined,
        model: undefined,
        flowSystem: "",
        tools: [],
        parsed: body as Record<string, unknown>,
        session: fakeSession("9209-seam-a"),
        stream: false,
        opts: {} as ProxyOptions,
        config: defaultConfig(100_000),
        upstreamOrigin: "http://127.0.0.1",
        strictEchoArmed: false,
        log: cap.log,
    });
    const messages = outBody["messages"] as WireMsg[];
    const dirs = messages.filter((m) => m.output_config != null);
    assert.equal(dirs.length, 1, "the seam collapses adjacent directives");
    assert.deepEqual(dirs[0], directive("low"), "keep-latter semantics at the seam");
    assert.ok(
        cap.lines.some((l) => l.includes("adjacent-output-config")),
        `the collapse is logged: ${JSON.stringify(cap.lines)}`,
    );
    assert.deepEqual(VALIDATORS.anthropic(outBody), [], "seam output passes the wire-contract validator");
});

test("#9209 toWire: a signed thinking pair lost between inbound and outbound is warned (#2864)", () => {
    _resetReasoningViolationReportsForTest();
    const inbound: WireMsg[] = [
        { role: "user", content: "q1" },
        { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "sig1" }, { type: "tool_use", id: "tu1", name: "f", input: {} }] },
        { role: "user", content: "q3" },
    ];
    // Core whose reasoning companion lost its signature AND its text: the
    // re-render drops the thinking block, the tool_use survives — exactly the
    // "fold pruned the block while preserving the tool_use" shape #2864 names.
    const core = anthropicToCore({ model: "m", max_tokens: 100, messages: inbound } as never).msgs.map((m) =>
        m.contentType === "reasoning" ? { ...m, thinkingSignature: undefined, anthropicThinking: undefined, text: "" } : m,
    );
    const cap = collector();
    CONVERTERS.anthropic.toWire({
        core,
        nudgeText: undefined,
        model: undefined,
        flowSystem: "",
        tools: [],
        parsed: { model: "m", max_tokens: 100, messages: inbound } as Record<string, unknown>,
        session: fakeSession("9209-seam-b"),
        stream: false,
        opts: {} as ProxyOptions,
        config: defaultConfig(100_000),
        upstreamOrigin: "http://127.0.0.1",
        strictEchoArmed: false,
        log: cap.log,
    });
    assert.ok(
        cap.lines.some((l) => l.includes("thinking-pair-violated")),
        `the lost signed pair is warned: ${JSON.stringify(cap.lines)}`,
    );
});

// ---------------------------------------------------------------------------
// 3. end-to-end invariant: the array actually sent passes WC-023
// ---------------------------------------------------------------------------

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}
data: ${JSON.stringify(data)}

`;
}

function textScript(): string {
    return anthropicSse("message_start", { type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: 42 } } }) +
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }) +
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }) +
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) +
        anthropicSse("message_stop", { type: "message_stop" });
}

// #5688: two ADJACENT directive-only systems ({role:"system", content:[],
// output_config}) hard-400 on OpenRouter's anthropic surface. The wire-contract
// ledger (WC-023) does not carry this rule, so the e2e test pins it locally on
// the array the upstream actually receives — without it this test would pass on
// master (the adjacent pair rides through un-deduped and WC-023 stays green).
function hasAdjacentOutputConfigDirective(parsed: unknown): boolean {
    const messages = (parsed as { messages?: unknown[] }).messages;
    if (!Array.isArray(messages)) return false;
    let prevDirective = false;
    for (const m of messages) {
        const msg = m as { role?: string; output_config?: unknown };
        const isDirective = msg.role === "system" && msg.output_config != null;
        if (isDirective && prevDirective) return true;
        prevDirective = isDirective;
    }
    return false;
}

test("#9209 egress invariant: adversarial system positions never reach the upstream as WC-023 violations", async () => {
    const violations: string[][] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
            const errs = VALIDATORS.anthropic(parsed);
            if (hasAdjacentOutputConfigDirective(parsed)) {
                errs.push("adjacent output_config directives reached the upstream (#5688)");
            }
            violations.push(errs);
            if (errs.length > 0) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: errs.join("; ") } }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(textScript());
        });
    });
    upstream.listen(0, "127.0.0.1");
    await listen(upstream);
    const upstreamPort = (upstream.address() as { port: number }).port;

    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "l9209-model": { context: 100_000 } } } },
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        log: false,
        sessionHeader: "x-acp-session",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    };
    const server = await startServer(opts);
    await listen(server);
    const proxyPort = (server.address() as { port: number }).port;

    try {
        // Shapes that would 400 if any path let an illegal system position
        // through: system after a plain assistant (mid-conversation), a
        // trailing system after an assistant, and the #5688 adjacent pair.
        const history: WireMsg[] = [
            { role: "user", content: "q1" },
            { role: "assistant", content: [{ type: "text", text: "a1" }] },
            { role: "system", content: "mid-conversation note" },
            { role: "user", content: "q2" },
            directive("max"),
            directive("low"),
            { role: "assistant", content: [{ type: "text", text: "a2" }] },
            { role: "system", content: "trailing note" },
        ];
        const res = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-session-affinity": `9209-inv-${randomUUID()}` },
            body: JSON.stringify({ model: "l9209-model", max_tokens: 8192, stream: true, messages: history }),
        });
        for (let i = 0; i < 200 && violations.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
        assert.equal(res.status, 200, `client saw ${res.status} — the upstream validator rejected the forwarded shape`);
        assert.ok(violations.length > 0, "the upstream saw the request");
        for (const errs of violations) assert.deepEqual(errs, [], "no WC violation on the array actually sent");
    } finally {
        await close(server);
        await close(upstream);
    }
});

// ---------------------------------------------------------------------------
// 4. google lane: the SAME core-cast bug class as anthropic (#9209), fixed in
//    the same PR at the user's request. buildDecideSideBody must render the
//    core via coreToGoogle (wire shape: role/parts), not cast the core array
//    (contentType/text fields) straight onto the wire.
// ---------------------------------------------------------------------------

test("#9209 google side body: buildDecideSideBody renders WIRE shape, not the core cast", () => {
    const body = {
        model: "gemini-3-pro-preview",
        contents: [
            { role: "user", parts: [{ text: "q1" }] },
            { role: "model", parts: [{ text: "a1" }] },
            { role: "user", parts: [{ text: "q2" }] },
        ],
        systemInstruction: { parts: [{ text: "client system" }] },
    };
    const { msgs: core } = googleToCore(body as never);
    const sideBody = CONVERTERS.google.buildDecideSideBody!({
        parsed: body as Record<string, unknown>,
        core,
        tools: [],
        systemText: "sys",
        promptText: "decide?",
        maxTokens: 64,
        model: "gemini-3-pro-preview",
        strictEchoArmed: false,
        log: () => {},
        sessionId: "9209-google",
    });
    const contents = sideBody["contents"] as Array<Record<string, unknown>>;

    // The cast bug put core fields on the wire: every content carried
    // contentType/text and NO parts array. Pin the wire shape instead.
    for (const c of contents) {
        assert.equal(c["contentType"], undefined, "no core field (contentType) on the wire");
        assert.ok(Array.isArray(c["parts"]), `wire content has parts: ${JSON.stringify(c).slice(0, 120)}`);
    }
    // The decision prompt rides as the trailing user turn (matching the
    // openai/responses lanes and the pre-#9175 prepare-google side body).
    const last = contents[contents.length - 1] as { role: string; parts: unknown };
    assert.equal(last["role"], "user");
    assert.deepEqual(last["parts"], [{ text: "decide?" }], "the decision prompt is the trailing user turn");
    assert.deepEqual(VALIDATORS.google(sideBody), [], "side body passes the google wire-contract validator");
});

// ---------------------------------------------------------------------------
// 5. google lane: the side-body render must thread the target model so a
//    Claude-family target stays responses-first (#5390). Without the model,
//    normalizeGoogleUserPartOrder applies the #3159 text-first partition, which
//    400s an Anthropic-behind-Google backend ("Each 'tool_use' block must have a
//    corresponding 'tool_result' block in the next message"). The pre-#9175 side
//    body rendered via coreToGoogle(egressMessages, { model }) — the model was
//    threaded; the first cut of this fix dropped it.
// ---------------------------------------------------------------------------

test("#9209 google side body: a Claude-family target keeps the tool-result-first part order (#5390)", () => {
    const body = {
        model: "gemini-3-pro-preview",
        contents: [
            { role: "user", parts: [{ text: "q1" }] },
            { role: "model", parts: [{ functionCall: { name: "t", args: {} }, id: "call1" }] },
            { role: "user", parts: [
                { functionResponse: { name: "t", response: { result: "ok" } }, id: "call1" },
                { text: "thanks" },
            ] },
        ],
    };
    const { msgs: core } = googleToCore(body as never);
    const partKind = (p: Record<string, unknown>) => (p["functionResponse"] !== undefined ? "functionResponse" : "text");
    // coreToGoogle emits [user, model, user(tool-result+text)]; the decision prompt
    // is appended as a trailing user turn, so the tool-result+text turn sits at
    // contents[length-2].
    const toolResultTurnKinds = (sideBody: Record<string, unknown>) => {
        const contents = sideBody["contents"] as Array<Record<string, unknown>>;
        return (contents[contents.length - 2]["parts"] as Array<Record<string, unknown>>).map(partKind);
    };

    const claude = CONVERTERS.google.buildDecideSideBody!({
        parsed: body as Record<string, unknown>, core, tools: [], systemText: "sys",
        promptText: "decide?", maxTokens: 64, model: "claude-sonnet-4-5",
        strictEchoArmed: false, log: () => {}, sessionId: "9209-google-claude",
    });
    assert.deepEqual(
        toolResultTurnKinds(claude),
        ["functionResponse", "text"],
        "a Claude-family target keeps the responses-first order the Anthropic-behind-Google wire requires",
    );

    const noModel = CONVERTERS.google.buildDecideSideBody!({
        parsed: body as Record<string, unknown>, core, tools: [], systemText: "sys",
        promptText: "decide?", maxTokens: 64, model: undefined,
        strictEchoArmed: false, log: () => {}, sessionId: "9209-google-nomodel",
    });
    assert.deepEqual(
        toolResultTurnKinds(noModel),
        ["text", "functionResponse"],
        "without a model the #3159 text-first partition applies (the reorder this fix prevents)",
    );
});
