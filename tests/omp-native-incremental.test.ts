// @ts-nocheck
// #9078(F2): omp incremental turns ride the SHARED envelope-attach SDK at the
// fetch layer — the same anchor+delta path opencode-native and dsh-native
// use — instead of the retired #3248 plugin-turn lane. omp never emits header
// events, so the conversation id is the body's prompt_cache_key (stamped by
// createBiliPlugin's stampPromptCacheKey); the fetch chokepoint calls
// ompIncrementalBeforeSend, which truncates [anchor+delta] via
// ompEnvelope.attach and surfaces faults through ompEnvelopeOnResponse.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    ompIncrementalBeforeSend,
    ompEnvelopeOnResponse,
    __resetOmpIncrementalForTests,
    _ompEnvelopeFaultForTests,
} from "../src/agent/omp-native.js";
import { __resetIncrementalClientForTests } from "../src/agent/incremental-client.js";

const MODEL_URL = "https://api.openai-anthropic.example/v1/messages";
const anchor = (rid: number) => `\x3cbili-anchor rid="${rid}"\x3e\x3c/bili-anchor\x3e`;

// ── hermetic egress-plane gate ──────────────────────────────────────────────
// egressPlaneGateOn() reads BILI_ROLLOUT_EGRESS_PLANE first; "1" arms it.
// node --test runs each file in its own process, so this cannot leak.
let stateDir: string;
const restoreEnv: Record<string, string | undefined> = {};
before(() => {
    stateDir = mkdtempSync(join(tmpdir(), "omp-envelope-"));
    for (const k of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) {
        restoreEnv[k] = process.env[k];
        process.env[k] = stateDir;
    }
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
});
after(() => {
    for (const k of Object.keys(restoreEnv)) {
        if (restoreEnv[k] === undefined) delete process.env[k];
        else process.env[k] = restoreEnv[k];
    }
    rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
    __resetIncrementalClientForTests();
    __resetOmpIncrementalForTests();
});

const wire = (role: string, text: string) => ({ role, content: text });

// A fully-formed anthropic turn: a stamped conversation id plus the leading
// exchange. With an anchor on the last assistant element the SDK cuts at the
// anchor and keeps only [anchor, delta]; without one (first turn) it ships the
// whole conversation (rule 0 — the client never guesses a cut).
function anthropicBody(messages: Array<Record<string, unknown>>, sid = "sess-omp"): Record<string, unknown> {
    return {
        model: "claude-test",
        max_tokens: 1024,
        prompt_cache_key: sid,
        messages,
    };
}

async function send(body: Record<string, unknown>): Promise<{ init: RequestInit; out: Record<string, unknown> | null }> {
    const init: RequestInit = { method: "POST", body: JSON.stringify(body) };
    await ompIncrementalBeforeSend(MODEL_URL, init);
    let out: Record<string, unknown> | null = null;
    if (typeof init.body === "string") {
        try { out = JSON.parse(init.body) as Record<string, unknown>; } catch { out = null; }
    }
    return { init, out };
}

describe("omp fetch-layer envelope (#9078 F2)", () => {
    it("turn 1 (no anchor): ships the full conversation, still marks + stamps", async () => {
        const messages = [wire("user", "hello"), wire("assistant", "hi there")];
        const body = anthropicBody(messages);
        const { init, out } = await send(body);
        assert.notEqual(out, null, "the turn is shaped");
        assert.equal(JSON.stringify(out.messages), JSON.stringify(messages), "no anchor ⇒ the whole conversation rides (rule 0)");
        assert.equal(out.prompt_cache_key, "sess-omp", "the conversation id survives the idless cut");
        const headers = new Headers(init.headers);
        assert.equal(headers.get("x-bili-plugin"), "omp", "ownership marker");
        assert.equal(headers.get("x-bili-plugin-conversation"), "sess-omp", "conversation id header for the response path");
        assert.ok(headers.has("x-bili-plugin-turn"), "incremental turn marker");
        assert.ok((headers.get("x-bili-turn-id") ?? "").length > 0, "turn id for the direct-send guard");
    });

    it("turn 2 (anchored): cuts to [anchor+delta], keeps system + pck, drops the prefix", async () => {
        const messages = [
            wire("user", "hello"),
            { role: "assistant", content: [{ type: "text", text: "done " + anchor(2) }] },
            wire("user", "next"),
        ];
        const body = anthropicBody(messages, "sess-cut");
        const { init, out } = await send(body);
        assert.notEqual(out, null, "the turn is shaped");
        const cut = out.messages as Array<Record<string, unknown>>;
        assert.equal(cut.length, 2, "prefix dropped ⇒ only the anchored element + the delta ride");
        assert.equal(cut[0].role, "assistant", "the cut keeps the anchor element");
        const firstText = (cut[0].content as Array<Record<string, unknown>>)[0]?.text;
        assert.match(String(firstText), /bili-anchor rid="2"/, "the anchor element is the first thing sent");
        assert.equal(out.prompt_cache_key, "sess-cut", "pck survives");
        const headers = new Headers(init.headers);
        assert.equal(headers.get("x-bili-plugin-conversation"), "sess-cut", "sid stamped for the response path");
        assert.ok(headers.has("x-bili-plugin-turn"), "marker stamped");
    });

    it("no prompt_cache_key: the body is left untouched (no sid ⇒ no cut)", async () => {
        const body = { model: "claude-test", messages: [wire("user", "hi " + anchor(1))] };
        const before = JSON.stringify(body);
        const { init } = await send(body);
        assert.equal(init.body, before, "no conversation id ⇒ the fetch layer leaves the body alone");
    });

    it("egress plane off: no shaping, no marker (the gate is the only switch)", async () => {
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
        try {
            const messages = [wire("user", "hello"), { role: "assistant", content: [{ type: "text", text: "done " + anchor(2) }] }, wire("user", "next")];
            const body = anthropicBody(messages, "sess-off");
            const before = JSON.stringify(body);
            const { init } = await send(body);
            assert.equal(init.body, before, "gate off ⇒ byte-identical full resend");
            const headers = new Headers(init.headers);
            assert.equal(headers.has("x-bili-plugin-turn"), false, "no marker stamped");
        } finally {
            process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
        }
    });

    it("a rejected turn surfaces the fault; the next successful turn clears it", async () => {
        const messages = [wire("user", "hello"), { role: "assistant", content: [{ type: "text", text: "done " + anchor(3) }] }, wire("user", "next")];
        // Turn 1: shaped (markSent) then rejected — a 500 with no well-formed
        // x-bili-ack parks the fault on the envelope instead of triggering a
        // silent create-resend recovery (#8738/#9078).
        const first = await send(anthropicBody(messages, "sess-fault"));
        assert.notEqual(first.init.body, null, "the turn was shaped (markSent happened)");
        ompEnvelopeOnResponse(MODEL_URL, new Response(null, { status: 500 }), { "x-bili-plugin-conversation": "sess-fault" });
        assert.match(_ompEnvelopeFaultForTests(), /status=500/, "the fault is surfaced, not swallowed");
        // Turn 2 (the host retries): a fresh send re-marks the sid, and a
        // healthy 200 + well-formed ack clears the surfaced fault.
        await send(anthropicBody(messages, "sess-fault"));
        ompEnvelopeOnResponse(MODEL_URL, new Response(null, { status: 200, headers: { "x-bili-ack": "1" } }), { "x-bili-plugin-conversation": "sess-fault" });
        assert.equal(_ompEnvelopeFaultForTests(), "", "the next successful turn clears the fault");
    });

    it("non-anthropic (openai) wire: not captured at the fetch layer", async () => {
        // tool_calls / role:"tool" ⇒ wireMessagesLookAnthropic is false ⇒ the
        // fetch layer leaves the body to the shared before_provider_request
        // resolver (#2583); no envelope shaping, no marker.
        const body = {
            model: "gpt-test",
            messages: [
                { role: "user", content: "what time is it" },
                { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "clock", arguments: "{}" } }] },
            ],
            prompt_cache_key: "sess-oai",
        };
        const before = JSON.stringify(body);
        const { init } = await send(body);
        assert.equal(init.body, before, "openai shape is not converted at the fetch layer");
        const headers = new Headers(init.headers);
        assert.equal(headers.has("x-bili-plugin-turn"), false, "no marker for the openai shape");
    });
});
