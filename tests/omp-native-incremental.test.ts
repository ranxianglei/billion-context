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
import { hostProfileFor } from "../src/host-profiles.js";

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
        if (out === null) { assert.fail("the turn is shaped"); }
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
        if (out === null) { assert.fail("the turn is shaped"); }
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

    it("#9882: the delegation stamp rides the full-resend (non-envelope) path only when the knob is on", async () => {
        // The compression channel needs the stamp on EVERY request, not just
        // envelope turns. A full-resend turn (envelope off / bail) has no
        // envelope branch to write the stamp back, so the fetch chokepoint must
        // write it itself — otherwise the turn reaches the proxy anonymously and
        // pluginCompressionProxyHeader (which requires the x-bili-plugin marker)
        // drops the compression stamp. Knob OFF is the escape hatch: no stamp.
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
        const makeBody = () => anthropicBody([wire("user", "hello"), wire("assistant", "hi there")], "sess-stamp");
        try {
            // knob ON: the stamp rides the full resend (the non-envelope path).
            process.env.BILI_PLUGIN_COMPRESSION_PROXY = "1";
            let sent = await send(makeBody());
            assert.equal(sent.init.body, JSON.stringify(makeBody()), "envelope off ⇒ byte-identical full resend");
            let headers = new Headers(sent.init.headers);
            assert.equal(headers.get("x-bili-plugin"), "omp", "ownership marker rides the full resend");
            assert.equal(headers.get("x-bili-plugin-conversation"), "sess-stamp", "conversation id rides the full resend");
            assert.equal(headers.get("x-bili-plugin-compression"), "proxy", "the #9882 delegation stamp rides the full resend");
            // knob OFF: escape hatch — no stamp, legacy behavior.
            process.env.BILI_PLUGIN_COMPRESSION_PROXY = "0";
            sent = await send(makeBody());
            headers = new Headers(sent.init.headers);
            assert.equal(headers.get("x-bili-plugin-compression"), null, "knob off ⇒ no compression stamp");
            assert.equal(headers.get("x-bili-plugin"), null, "knob off ⇒ no ownership marker either");
        } finally {
            process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
            delete process.env.BILI_PLUGIN_COMPRESSION_PROXY;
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

    it("openai wire: the envelope cut is wire-agnostic — an anchored openai turn is truncated too (#9078)", async () => {
        // tool_calls ⇒ wireMessagesLookAnthropic is false, yet the SDK is idless
        // and cuts by the in-conversation wire anchor — so a non-anthropic body
        // carrying a conversation id is truncated the same way. The anthropicWire
        // gate shields ONLY the watermark channel (#5403/#5418), not the envelope.
        // (google `contents` / responses `input` never get a pck — a structural
        // limit shared with opencode-native.)
        const body = {
            model: "gpt-test",
            max_tokens: 256,
            messages: [
                { role: "user", content: "what time is it" },
                { role: "assistant", content: "let me check " + anchor(4), tool_calls: [{ id: "call_1", type: "function", function: { name: "clock", arguments: "{}" } }] },
                { role: "user", content: "and the date" },
            ],
            prompt_cache_key: "sess-oai-cut",
        };
        const { init, out } = await send(body);
        if (out === null) { assert.fail("the openai turn is shaped"); }
        const cut = out.messages as Array<Record<string, unknown>>;
        assert.equal(cut.length, 2, "prefix dropped ⇒ only the anchored element + the delta ride");
        assert.equal(cut[0].role, "assistant", "the cut keeps the anchor element");
        assert.match(String(cut[0].content), /bili-anchor rid="4"/, "the anchor rides first");
        assert.equal(out.prompt_cache_key, "sess-oai-cut", "pck survives");
        const headers = new Headers(init.headers);
        assert.equal(headers.get("x-bili-plugin-conversation"), "sess-oai-cut", "sid stamped for the response path");
        assert.ok(headers.has("x-bili-plugin-turn"), "marker stamped");
    });

    // #9078 (F2): the registry flag that routes omp's envelope cut to the fetch
    // layer. The plugin-layer gate (pi.ts before_provider_request) skips any
    // host with envelopeAtFetchLayer=true, so omp is truncated EXACTLY once —
    // here, at the fetch chokepoint — instead of double-cutting.
    it("registry: omp is the fetch-layer envelope host, every other host is not (#9078 F2)", () => {
        assert.equal(hostProfileFor("omp").envelopeAtFetchLayer, true, "omp truncates at the fetch layer");
        for (const host of ["dsh", "zcode", "pi", "opencode", "anonymous", ""]) {
            assert.equal(hostProfileFor(host).envelopeAtFetchLayer, false, `${host || "anonymous"} truncates at the plugin layer (or not at all)`);
        }
    });
});
