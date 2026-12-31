/** #9770: pi CacheWarmer (cache_warm) replays the previous turn's exact wire
 *  snapshot after the assistant reply (and potentially completed toolResult
 *  entries from an in-flight tool batch) have landed on the session branch.
 *
 *  Guards:
 *    A. Pure walker opt-in (`allowTrailingBranch`) across anthropic, openai,
 *       and responses wires — default stays strict (#8098 leftover bail),
 *       opt-in accepts trailing branch entries ONLY when every wire element
 *       matches 1:1 (mid-history drift still bails).
 *    B. Full `pi` extension `before_provider_request` + envelope seam:
 *       - Anthropic idle `cache_warm` replay (both `max_tokens: 1` and
 *         extension-modified `max_tokens: 201`) emits zero `legacy id lane bail`,
 *         retains valid `pfCaptureIds`, and stamps `biliMsgIds`.
 *       - Repeated idle replays (#2, #3) continue to resolve cleanly.
 *       - Mid-tool-batch replay (merged `tool_result` wire + trailing `asst` +
 *         partial `toolResult` on branch) keeps core-aligned watermark ids and
 *         element-aligned envelope ids.
 *       - Forward turn after replay advances the snapshot; a genuinely drifted
 *         forward turn (leftover branch entry on a non-replay wire) STILL bails
 *         loudly (negative assertion, #3617 / #8098).
 *       - OpenAI Chat and OpenAI Responses replays resolve via
 *         `resolveEnvelopeIdsForFullResend` and still bail on drifted forward turns.
 *       - Lifecycle resets (`session_compact`, `session_tree`, `session_switch`)
 *         clear the remembered snapshot so stale wires do not falsely qualify. */
import assert from "node:assert/strict";
import test from "node:test";
import {
    laneMsgIdsForOpenAiWire,
    laneMsgIdsForResponsesWire,
    laneMsgIdsForWire,
} from "../src/agent/pi-msgids.ts";
import * as pfChannel from "../src/agent/pf-channel.ts";
import {
    _resolveEnvelopeIdsForFullResendForTest,
    _stampMsgIdEnvelopeForTest,
    createBiliPlugin,
} from "../src/agent/pi.ts";

// --- Branch entry helpers --------------------------------------------------

const txt = (text: string) => ({ type: "text", text });
const call = (id: string, name = "bash") => ({ type: "toolCall", id, name, arguments: {} });
const mUser = (id: string, text: string) => ({ type: "message", id, message: { role: "user", content: text } });
const mAsst = (id: string, content: unknown[]) => ({ type: "message", id, message: { role: "assistant", content } });
const mTool = (id: string, toolCallId: string) => ({
    type: "message",
    id,
    message: { role: "toolResult", toolCallId, content: [txt("ok")] },
});

interface FakePi {
    on: (event: string, fn: (...args: unknown[]) => unknown) => void;
    registerTool: (tool: unknown) => void;
    registerCommand: (name: string, cmd: unknown) => void;
    registerProvider: (name: string, cfg: unknown) => void;
    fireAsync: (event: string, ev: unknown, ctx: unknown) => Promise<unknown>;
}

function makeFakePi(): FakePi {
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    return {
        on(event, fn) {
            const list = handlers.get(event) ?? [];
            list.push(fn);
            handlers.set(event, list);
        },
        registerTool() {},
        registerCommand() {},
        registerProvider() {},
        async fireAsync(event, ev, ctx) {
            let result: unknown;
            for (const fn of handlers.get(event) ?? []) {
                const out = await fn(ev, ctx);
                if (out !== undefined) result = out;
            }
            return result;
        },
    };
}

/** Read the host msgids currently stored in pfChannel for `sid` by asking
 *  `pfRequestHeaders` with watermark `t = 1` (slice from index 0). */
function readCapturedPfIds(sid: string): string[] | undefined {
    pfChannel.pfLearnStamp(
        { "x-bili-plugin-conversation": sid },
        200,
        new Headers({ "x-bili-pf-seq": "1" }),
    );
    const hdrs = pfChannel.pfRequestHeaders({ "x-bili-plugin-conversation": sid });
    const raw = hdrs["x-bili-pf-tail-ids"];
    if (raw === undefined) return undefined;
    return raw.split(",").map(decodeURIComponent);
}

/** Capture `console.error` calls during `fn` without leaking to stderr. */
async function captureConsoleError<T>(fn: () => Promise<T>): Promise<{ value: T; errors: string[] }> {
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => {
        errors.push(args.map((a) => String(a)).join(" "));
    };
    try {
        const value = await fn();
        return { value, errors };
    } finally {
        console.error = orig;
    }
}

// ---------------------------------------------------------------------------
// A. Pure walker contract (`allowTrailingBranch`)
// ---------------------------------------------------------------------------

test("#9770 laneMsgIdsForWire: default bails on leftover trailing assistant; allowTrailingBranch stamps prefix", () => {
    const branch = [mUser("u1", "hi"), mAsst("a1", [txt("hello")])];
    const wire = [{ role: "user", content: "hi" }];

    // Strict default (#8098 negative assertion) must still bail.
    assert.equal(laneMsgIdsForWire(wire, branch), undefined);
    // Explicit opt-in for verified replays stamps the matched prefix.
    assert.deepEqual(laneMsgIdsForWire(wire, branch, { allowTrailingBranch: true }), ["u1"]);
    assert.deepEqual(
        laneMsgIdsForWire(wire, branch, { elementAligned: true, allowTrailingBranch: true }),
        ["u1"],
    );
});

test("#9770 laneMsgIdsForWire: allowTrailingBranch still bails on mid-history role drift", () => {
    const branch = [mUser("u1", "hi"), mUser("u2", "follow-up"), mAsst("a1", [txt("reply")])];
    // Wire expects [user, assistant] — slot 1 mismatches candidate u2 (user).
    const wire = [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "text", text: "reply" }] },
    ];
    assert.equal(laneMsgIdsForWire(wire, branch, { allowTrailingBranch: true }), undefined);
});

test("#9770 laneMsgIdsForOpenAiWire: default bails on leftover; allowTrailingBranch stamps prefix", () => {
    const branch = [mUser("u1", "hi"), mAsst("a1", [txt("hello")]), mTool("t1", "c1")];
    const wire = [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
    ];
    assert.equal(laneMsgIdsForOpenAiWire(wire, branch), undefined);
    assert.deepEqual(
        laneMsgIdsForOpenAiWire(wire, branch, { allowTrailingBranch: true }),
        ["bili-ps-0", "u1"],
    );
});

test("#9770 laneMsgIdsForResponsesWire: default bails on leftover; allowTrailingBranch stamps prefix", () => {
    const branch = [mUser("u1", "hi"), mAsst("a1", [txt("hello")])];
    const input = [{ type: "message", role: "user", content: "hi" }];
    assert.equal(laneMsgIdsForResponsesWire(input, branch), undefined);
    assert.deepEqual(
        laneMsgIdsForResponsesWire(input, branch, { allowTrailingBranch: true }),
        ["u1"],
    );
});

// ---------------------------------------------------------------------------
// B. `pi` extension seam: CacheWarmer replays vs forward-turn drift
// ---------------------------------------------------------------------------

test("#9770 cache_warm_replay: anthropic idle and repeated replays emit no bail and preserve host msgids", async () => {
    const pi = makeFakePi();
    createBiliPlugin("pi")(pi as never);

    const sid = "sid-9770-anthro-idle";
    const branch: unknown[] = [mUser("u1", "inspect bug")];
    const ctx = {
        sessionManager: { getSessionId: () => sid, getBranch: () => branch.slice() },
        model: { id: "claude-opus-5-6", api: "anthropic-messages", baseUrl: "http://127.0.0.1:9999/bili/https://upstream.example/v1" },
    };

    const turn1Messages = [{ role: "user", content: "inspect bug" }];

    // Turn 1 (normal request): resolves strictly and records wire snapshot.
    const t1 = await captureConsoleError(() =>
        pi.fireAsync("before_provider_request", {
            payload: { model: "claude-opus-5-6", max_tokens: 8192, messages: turn1Messages },
        }, ctx),
    );
    assert.deepEqual(t1.errors, []);
    assert.deepEqual(readCapturedPfIds(sid), ["u1"]);
    assert.deepEqual(
        _resolveEnvelopeIdsForFullResendForTest({ model: "claude-opus-5-6", messages: turn1Messages }, ctx),
        ["u1"],
    );

    // Assistant reply lands on branch; pi CacheWarmer replays Turn 1 after 4m30s.
    branch.push(mAsst("a1", [txt("found it")]));

    // Replay #1: pi's stock `max_tokens: 1`.
    const warm1Payload = { model: "claude-opus-5-6", max_tokens: 1, messages: [{ role: "user", content: "inspect bug" }] };
    const w1 = await captureConsoleError(() =>
        pi.fireAsync("before_provider_request", { payload: warm1Payload }, ctx),
    );
    assert.deepEqual(w1.errors, []);
    assert.deepEqual(readCapturedPfIds(sid), ["u1"]);
    assert.deepEqual(
        _stampMsgIdEnvelopeForTest({ payload: warm1Payload }, ctx, "pi", undefined),
        { ...warm1Payload, biliMsgIds: ["u1"] },
    );

    // Replay #2: another extension (e.g. pi-sticky-session) raised `max_tokens` to 201.
    const warm2Payload = { model: "claude-opus-5-6", max_tokens: 201, messages: [{ role: "user", content: "inspect bug" }] };
    const w2 = await captureConsoleError(() =>
        pi.fireAsync("before_provider_request", { payload: warm2Payload }, ctx),
    );
    assert.deepEqual(w2.errors, []);
    assert.deepEqual(readCapturedPfIds(sid), ["u1"]);

    await pi.fireAsync("session_shutdown", {}, ctx);
});

test("#9770 cache_warm_replay: mid-tool-batch replay preserves merged tool_result ids; later forward drift still bails", async () => {
    const pi = makeFakePi();
    createBiliPlugin("pi")(pi as never);

    const sid = "sid-9770-anthro-toolbatch";
    const branch: unknown[] = [
        mUser("u1", "run checks"),
        mAsst("a1", [call("c1"), call("c2")]),
        mTool("t1", "c1"),
        mTool("t2", "c2"),
    ];
    const ctx = {
        sessionManager: { getSessionId: () => sid, getBranch: () => branch.slice() },
        model: { id: "claude-opus-5-6", api: "anthropic-messages", baseUrl: "http://127.0.0.1:9999/bili/https://upstream.example/v1" },
    };

    const turn2Messages = [
        { role: "user", content: "run checks" },
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "bash", input: {} }, { type: "tool_use", id: "c2", name: "bash", input: {} }] },
        {
            role: "user",
            content: [
                { type: "tool_result", tool_use_id: "c1", content: "ok" },
                { type: "tool_result", tool_use_id: "c2", content: "ok" },
            ],
        },
    ];

    // Turn 2 strict walk succeeds: 4 core ids in pfChannel, 3 element-aligned ids in envelope.
    const t2 = await captureConsoleError(() =>
        pi.fireAsync("before_provider_request", {
            payload: { model: "claude-opus-5-6", max_tokens: 8192, messages: turn2Messages },
        }, ctx),
    );
    assert.deepEqual(t2.errors, []);
    assert.deepEqual(readCapturedPfIds(sid), ["u1", "a1", "t1", "t2"]);

    // Assistant emits two more tool calls; tool c3 completes while c4 runs >4m30s.
    branch.push(mAsst("a2", [call("c3"), call("c4")]), mTool("t3", "c3"));

    // CacheWarmer fires mid-tool-batch with Turn 2's exact messages.
    const warmPayload = { model: "claude-opus-5-6", max_tokens: 1, messages: structuredClone(turn2Messages) };
    const w = await captureConsoleError(() =>
        pi.fireAsync("before_provider_request", { payload: warmPayload }, ctx),
    );
    assert.deepEqual(w.errors, []);
    assert.deepEqual(readCapturedPfIds(sid), ["u1", "a1", "t1", "t2"]);
    assert.deepEqual(
        _resolveEnvelopeIdsForFullResendForTest(warmPayload, ctx),
        ["u1", "a1", "t1"],
    );

    // Negative assertion (#8098): a NEW forward wire that does NOT cover the
    // trailing branch entry (e.g. drops t3) MUST still bail loudly.
    const driftedForwardMessages = [
        ...turn2Messages,
        { role: "assistant", content: [{ type: "tool_use", id: "c3", name: "bash", input: {} }, { type: "tool_use", id: "c4", name: "bash", input: {} }] },
    ];
    const drift = await captureConsoleError(() =>
        pi.fireAsync("before_provider_request", {
            payload: { model: "claude-opus-5-6", max_tokens: 8192, messages: driftedForwardMessages },
        }, ctx),
    );
    assert.equal(drift.errors.length, 1);
    assert.match(drift.errors[0]!, /legacy id lane bail/);
    assert.equal(readCapturedPfIds(sid), undefined);

    await pi.fireAsync("session_shutdown", {}, ctx);
});

test("#9770 cache_warm_replay: openai and responses replays resolve via resolveEnvelopeIdsForFullResend", () => {
    // OpenAI Chat
    const oaiSid = "sid-9770-oai";
    const oaiBranch: unknown[] = [mUser("u1", "hello")];
    const oaiCtx = {
        sessionManager: { getSessionId: () => oaiSid, getBranch: () => oaiBranch.slice() },
        model: { id: "gpt-test", baseUrl: "http://127.0.0.1:9999/bili/https://upstream.example/v1" },
    };
    const oaiPayload = {
        model: "gpt-test",
        messages: [
            { role: "system", content: "sys" },
            { role: "user", content: "hello" },
        ],
    };
    assert.deepEqual(_resolveEnvelopeIdsForFullResendForTest(oaiPayload, oaiCtx), ["u1"]);
    oaiBranch.push(mAsst("a1", [txt("world")]));
    assert.deepEqual(
        _resolveEnvelopeIdsForFullResendForTest({ ...oaiPayload, max_completion_tokens: 1 }, oaiCtx),
        ["u1"],
    );
    // Drifted non-replay payload still bails.
    assert.equal(
        _resolveEnvelopeIdsForFullResendForTest(
            { model: "gpt-test", messages: [{ role: "system", content: "sys" }, { role: "user", content: "different" }] },
            oaiCtx,
        ),
        undefined,
    );

    // OpenAI Responses
    const respSid = "sid-9770-responses";
    const respBranch: unknown[] = [mUser("u1", "hello")];
    const respCtx = {
        sessionManager: { getSessionId: () => respSid, getBranch: () => respBranch.slice() },
        model: { id: "gpt-5", baseUrl: "http://127.0.0.1:9999/bili/https://upstream.example/v1" },
    };
    const respPayload = {
        model: "gpt-5",
        input: [{ type: "message", role: "user", content: "hello" }],
    };
    assert.deepEqual(_resolveEnvelopeIdsForFullResendForTest(respPayload, respCtx), ["u1"]);
    respBranch.push(mAsst("a1", [txt("world")]));
    assert.deepEqual(
        _resolveEnvelopeIdsForFullResendForTest({ ...respPayload, max_output_tokens: 16 }, respCtx),
        ["u1"],
    );
});

test("#9770 lifecycle: session_compact, session_tree, and session_switch clear remembered wire snapshot", async () => {
    for (const lifecycleEvent of ["session_compact", "session_tree", "session_switch"] as const) {
        const pi = makeFakePi();
        createBiliPlugin("pi")(pi as never);

        const sid = `sid-9770-reset-${lifecycleEvent}`;
        const branch: unknown[] = [mUser("u1", "start")];
        const ctx = {
            sessionManager: { getSessionId: () => sid, getBranch: () => branch.slice() },
            model: { id: "claude-opus-5-6", api: "anthropic-messages", baseUrl: "http://127.0.0.1:9999/bili/https://upstream.example/v1" },
        };
        const wire = [{ role: "user", content: "start" }];

        // Turn 1 resolves strictly and records wire snapshot.
        assert.deepEqual(_resolveEnvelopeIdsForFullResendForTest({ model: "claude-opus-5-6", messages: wire }, ctx), ["u1"]);

        // Lifecycle reset clears remembered snapshot; leftover branch must bail again.
        branch.push(mAsst("a1", [txt("reply")]));
        await pi.fireAsync(lifecycleEvent, {}, ctx);
        assert.equal(_resolveEnvelopeIdsForFullResendForTest({ model: "claude-opus-5-6", messages: wire }, ctx), undefined);

        await pi.fireAsync("session_shutdown", {}, ctx);
    }
});
