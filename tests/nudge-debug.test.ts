// Nudge debug surface: the prepare stage must mirror the EXACT nudge wire
// text it injects into the in-process bus (src/nudge-debug.ts); the pi lane
// shows it as a TRANSIENT terminal notification (debug switch on —
// ACP_DEBUG / config `debug`), once per user turn, never persisted. The nudge
// itself going to the model is the pre-existing mechanism's job; this module
// adds nothing to model context.
// Gold assertion: the bus event text is BYTE-IDENTICAL to the trailing user
// message content the proxy actually sent upstream — the human in pi sees
// exactly what the model read, and nothing more.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

// #9444: run the e2e in egress mode (the production default since 3da8707ea).
// #9434 (6dc2c3f6d) made an absent op-log store a loud 500, so the harness
// enables a real store (#9441 pattern): egress assigns refs, the kernel pass
// survives, the nudge is judged/injected. The emit regression (1578d3fa8
// dropping emitNudgeInjected call sites) is fixed separately in lane-run.ts.
// Do NOT pin the plane off — that masked this real requirement.
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { emitNudgeInjected, onNudgeInjected, _resetNudgeDebugForTest, nudgeDebugMeta, nudgeTurnKey, type NudgeDebugEvent } from "../src/nudge-debug.ts";
import { debugEnabled } from "../src/knobs.ts";
import { createBiliPlugin, nudgeNotifyText } from "../src/agent/pi.ts";
import { clientReplyFromProxy } from "./helpers/egress-echo.ts";

// ---------- bus unit ----------

test("nudge-debug bus: emit reaches subscribers; unsubscribe works; a throwing listener is isolated", () => {
    _resetNudgeDebugForTest();
    const seen: NudgeDebugEvent[] = [];
    const off = onNudgeInjected((e) => seen.push(e));
    let afterThrow = false;
    const bad = onNudgeInjected(() => {
        throw new Error("boom");
    });
    const later = onNudgeInjected(() => {
        afterThrow = true;
    });
    const ev: NudgeDebugEvent = { sessionId: "s1", protocol: "anthropic", kind: "advisory", tier: null, reason: "r", pct: 92, emergency: false, topRange: null, turnKey: "42:123456", text: "T", ts: 1 };
    emitNudgeInjected(ev);
    assert.deepEqual(seen, [ev]);
    assert.ok(afterThrow, "a throwing listener must not break later subscribers");
    off();
    emitNudgeInjected(ev);
    assert.equal(seen.length, 1, "unsubscribed listener must not fire");
    bad();
    later();
    _resetNudgeDebugForTest();
});

// ---------- knob (debugEnabled reuses the global debug switch) ----------

test("debugEnabled: ACP_DEBUG env wins; file `debug` tier; default off; only the literal 1 enables", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bili-nudge-debug-cfg-"));
    const cfg = path.join(root, "config.jsonc");
    const savedEnv = process.env.ACP_DEBUG;
    const savedCfg = process.env.BILI_CONFIG_FILE;
    try {
        process.env.BILI_CONFIG_FILE = cfg;
        fs.writeFileSync(cfg, "{}");
        if (savedEnv !== undefined) process.env.ACP_DEBUG = savedEnv;
        else delete process.env.ACP_DEBUG;
        assert.equal(debugEnabled(), false, "default off");
        fs.writeFileSync(cfg, '{ "debug": true }');
        assert.equal(debugEnabled(), true, "file tier");
        process.env.ACP_DEBUG = "0";
        assert.equal(debugEnabled(), false, "env '0' beats file true");
        process.env.ACP_DEBUG = "true";
        assert.equal(debugEnabled(), false, "only literal '1' enables (matches Options.debug)");
        fs.writeFileSync(cfg, "{}");
        process.env.ACP_DEBUG = "1";
        assert.equal(debugEnabled(), true, "env '1' wins over file false");
    } finally {
        if (savedEnv === undefined) delete process.env.ACP_DEBUG;
        else process.env.ACP_DEBUG = savedEnv;
        if (savedCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = savedCfg;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

// ---------- turn key (per-turn dedup for the terminal notify) ----------

test("nudgeTurnKey: identity of the last TEXT user message; tool-only tails do not move it", () => {
    const u = { role: "user", content: "please fix the ledger bug" };
    const a = { role: "assistant", content: "on it" };
    const t1 = nudgeTurnKey([u, a]);
    // anthropic wire: tool results come back as role:"user" with tool_result
    // blocks (no text) — they must NOT change the key, or the per-turn record
    // dedup could not collapse a turn's re-injections.
    const toolResult = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] };
    assert.equal(nudgeTurnKey([u, a, toolResult]), t1, "tool_result tail keeps the key");
    assert.notEqual(nudgeTurnKey([{ role: "user", content: "a different ask" }]), t1, "different user message → different key");
    assert.equal(nudgeTurnKey([a]), "0:0", "no user message at all");
});

test("nudgeDebugMeta: pct rounds, emergency flags, top range by tokens", () => {
    const meta = nudgeDebugMeta(
        { tier: 2, reason: "over-limit", contextUsage: 0.924, breakdown: { emergencyOverride: 0 }, compressibleRanges: [{ startRef: "m1", endRef: "m2", tokens: 400 }, { startRef: "m3", endRef: "m4", tokens: 900 }] },
        [{ role: "user", content: "go" }],
    );
    assert.equal(meta.pct, 92);
    assert.equal(meta.emergency, false);
    assert.deepEqual(meta.topRange, { startRef: "m3", endRef: "m4" }, "largest range by tokens");
    assert.equal(typeof meta.turnKey, "string");
    const emergency = nudgeDebugMeta({ tier: 1, reason: "x", contextUsage: 0.98, breakdown: { emergencyOverride: 1 }, compressibleRanges: [] }, [{ role: "user", content: "go" }]);
    assert.equal(emergency.emergency, true);
    assert.equal(emergency.topRange, null, "no ranges → null");
});

// ---------- pi wiring (both directions, #3617 discipline) ----------

test("pi wiring: the nudge terminal-notify hook subscribes on the pi host only", () => {
    const savedEnv = process.env.ACP_DEBUG;
    try {
        if (savedEnv !== undefined) process.env.ACP_DEBUG = savedEnv;
        else delete process.env.ACP_DEBUG;
        const makeStub = () => {
            const events: string[] = [];
            return {
                events,
                on: (name: string) => { events.push(name); },
                fire: () => undefined,
                fireAsync: async () => undefined,
                registerTool: () => {},
                registerCommand: () => {},
                registerProvider: () => {},
                registerMessageRenderer: () => {},
                getSessionName: () => "test",
            };
        };
        const on = makeStub();
        createBiliPlugin("pi")(on as never);
        const other = makeStub();
        createBiliPlugin("omp")(other as never);
        // The #3248 incremental-ack channel subscribes after_provider_response
        // for BOTH lanes unconditionally, so assert the DIFFERENCE: the pi
        // host carries exactly one extra subscription — the nudge notify hook
        // (the debug switch gates the display, not the wiring).
        const count = (s: { events: string[] }) => s.events.filter((e) => e === "after_provider_response").length;
        assert.ok(count(on) >= 1, "pi host has the after_provider_response hook");
        assert.equal(count(on), count(other) + 1, "pi lane only: exactly one extra after_provider_response subscription vs omp");
    } finally {
        if (savedEnv === undefined) delete process.env.ACP_DEBUG;
        else process.env.ACP_DEBUG = savedEnv;
    }
});

test("nudge notification is strict-fidelity: label prefix + verbatim text, nothing appended", () => {
    // The whole point of the 2026-11-17 change: the human in pi sees exactly
    // the wire text the model read — no display-only "suggested call" tacked
    // on (it read as part of the injection and advertised the non-canonical
    // {startId,endId} array shape). Pin the exact string so a re-added
    // example line fails here.
    const text = "Compressible ranges (1, oldest first):\n  m00150–m00220  5 msgs  12.3K [tool 80% | text 20%]";
    assert.equal(
        nudgeNotifyText({ emergency: false, text }),
        `[ACP nudge → context]\n${text}`,
        "non-emergency: prefix + verbatim text, no appended example",
    );
    assert.equal(
        nudgeNotifyText({ emergency: true, text }),
        `[ACP nudge → context] [EMERGENCY]\n${text}`,
        "emergency: EMERGENCY marker between prefix and text",
    );
    const out = nudgeNotifyText({ emergency: false, text });
    assert.ok(!out.includes("Example:"), "no display-only example line");
    assert.ok(!out.includes("startId"), "no object-array salvage shape advertised");
    assert.ok(out.endsWith(text), "verbatim text is the final thing shown");
});

// ---------- e2e: emitted text === the wire text actually sent upstream ----------

const WINDOW = 15_000;
const MODEL = "claude-test";
const SYSTEM = "You are a coding agent.";
const ARMED_INPUT_TOKENS = 13_500;

// 7 messages × ~4400 distinct chars → local estimate ≈51% of WINDOW (below the
// band) so turn 1 stays clean; the upstream-reported usage crosses the
// over-limit band (90%) so turn 2 injects the nudge.
function filler(seed: number, targetChars: number): string {
    const para = `Paragraph ${seed}: the ledger module under review passed its integration suite across all four regions without any reported regressions. `;
    const unit = Math.max(1, Math.ceil(targetChars / para.length));
    return Array.from({ length: unit }, (_, i) => para.replace(String(seed), `${seed}-${i}`)).join("");
}

const ANTHROPIC_MESSAGES = (): Array<{ role: string; content: Array<{ type: string; text: string }> }> => {
    const out: Array<{ role: string; content: Array<{ type: string; text: string }> }> = [];
    for (let i = 1; i <= 7; i++) {
        out.push({ role: i % 2 === 1 ? "user" : "assistant", content: [{ type: "text", text: `Turn ${i}: working session entry. ` + filler(i, 4400) }] });
    }
    return out;
};

const OPENAI_MESSAGES = (): Array<{ role: string; content: string }> =>
    ANTHROPIC_MESSAGES().map((m) => ({ role: m.role, content: m.content.map((b) => b.text).join("") }));

const anthropicSse = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const anthropicReply = (): string =>
    [
        anthropicSse("message_start", { type: "message_start", message: { id: "msg_r", role: "assistant", usage: { input_tokens: ARMED_INPUT_TOKENS } } }),
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ack" } }),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }),
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ].join("");

interface Harness {
    origin: string;
    upstreamUrl: string;
    captured: string[];
    close(): Promise<void>;
}

async function startHarness(wire: "anthropic" | "openai"): Promise<Harness> {
    const captured: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            captured.push(Buffer.concat(chunks).toString("utf8"));
            if (wire === "anthropic") {
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                res.end(anthropicReply());
            } else {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ id: "chat_r", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ack" }, finish_reason: "stop" }], usage: { prompt_tokens: ARMED_INPUT_TOKENS, completion_tokens: 3, total_tokens: ARMED_INPUT_TOKENS + 3 } }));
            }
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-nudge-debug-store-"));
    _setStoreForTest(new SessionStore({ dir: path.join(storeDir, "sessions"), enabled: true, debounceMs: 0 }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: upstreamUrl,
        routes: { [upstreamUrl]: { models: { [MODEL]: { context: WINDOW } } } },
        modelContextLimit: WINDOW,
        kernelConfig: { ...defaultConfig(WINDOW), nudge: { ...defaultConfig(WINDOW).nudge, minPressureBenefitTokens: 0 } },
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;

    return {
        origin,
        upstreamUrl,
        captured,
        close: async () => {
            proxy.close();
            proxy.closeIdleConnections?.();
            await once(proxy, "close");
            upstream.close();
            upstream.closeIdleConnections?.();
            await once(upstream, "close");
            _resetStoreForTest();
            fs.rmSync(storeDir, { recursive: true, force: true });
        },
    };
}

function textOf(content: string | Array<{ type?: string; text?: string }>): string {
    return typeof content === "string" ? content : content.map((b) => b.text ?? "").join("");
}

test("nudge-debug e2e (anthropic wire): bus event text is byte-identical to the injected trailing user message", async () => {
    const h = await startHarness("anthropic");
    const events: NudgeDebugEvent[] = [];
    const off = onNudgeInjected((e) => events.push(e));
    try {
        const url = `${h.origin}/bili/${h.upstreamUrl}/v1/messages`;
        const post = (session: string, messages: unknown[]) => fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": session },
            body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: true, system: SYSTEM, messages }),
        });

        const r1 = await post("nudgedbg-anth-a", ANTHROPIC_MESSAGES());
        assert.equal(r1.status, 200);
        const r1Text = await r1.text();
        assert.equal(events.length, 0, "turn 1 (under the band) injects no nudge");

        // #9675/#9732: the full-history path is retired. Turn 2 keeps the proxy's turn-1 reply
        // (stamps and all) in the conversation and appends the new user turn, as a real host does;
        // re-posting the same static history is a bootstrap against a non-empty ledger (500).
        const echo = clientReplyFromProxy("anthropic", r1Text, true);
        assert.ok(echo, "turn 1 returns a model reply the host can keep");
        const turn2 = [...ANTHROPIC_MESSAGES(), echo, { role: "user", content: [{ type: "text", text: "Turn 8: continue the working session." }] }];
        const r2 = await post("nudgedbg-anth-a", turn2);
        assert.equal(r2.status, 200);
        await r2.text();

        assert.equal(events.length, 1, "turn 2 (over limit) fires exactly one nudge event");
        const ev = events[0]!;
        assert.equal(ev.protocol, "anthropic");
        assert.equal(ev.kind, "advisory", "no decide config in this harness → legacy advisory arm");
        assert.equal(ev.text.length > 0, true, "event carries the verbatim wire text");
        assert.ok(ev.pct >= 0 && ev.pct <= 100, "record metadata: usage percent");
        assert.equal(ev.emergency, false, "the over-limit band here is not the emergency arm");
        assert.ok(typeof ev.turnKey === "string" && ev.turnKey.length > 0, "record metadata: turn key");

        const body = JSON.parse(h.captured[1]!) as { messages: Array<{ role: string; content: string | Array<{ type?: string; text?: string }> }> };
        const sent = turn2.length;
        assert.equal(body.messages.length, sent + 1, "exactly one nudge message appended");
        const last = body.messages[body.messages.length - 1]!;
        assert.equal(last.role, "user");
        assert.equal(ev.text, textOf(last.content), "bus event text === the exact bytes sent upstream");
    } finally {
        off();
        await h.close();
    }
});

test("nudge-debug e2e (openai wire): bus event text is byte-identical to the injected trailing user message", async () => {
    const h = await startHarness("openai");
    const events: NudgeDebugEvent[] = [];
    const off = onNudgeInjected((e) => events.push(e));
    try {
        const url = `${h.origin}/bili/${h.upstreamUrl}/v1/chat/completions`;
        const post = (session: string, messages: unknown[]) => fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": session },
            body: JSON.stringify({ model: MODEL, max_tokens: 1024, messages }),
        });

        const r1 = await post("nudgedbg-openai-a", OPENAI_MESSAGES());
        assert.equal(r1.status, 200);
        const r1Text = await r1.text();
        // #9675/#9732: turn 2 keeps the proxy's turn-1 reply (stamps and all) and appends the new
        // user turn — see the anthropic case above.
        const echo = clientReplyFromProxy("openai", r1Text, false);
        assert.ok(echo, "turn 1 returns a model reply the host can keep");
        const turn2 = [...OPENAI_MESSAGES(), echo, { role: "user", content: "Turn 8: continue the working session." }];
        const r2 = await post("nudgedbg-openai-a", turn2);
        assert.equal(r2.status, 200);
        await r2.text();

        assert.equal(events.length, 1, "turn 2 fires exactly one nudge event");
        const ev = events[0]!;
        assert.equal(ev.protocol, "openai");
        assert.equal(ev.kind, "advisory");

        type OMsg = { role: string; content: string | Array<{ type?: string; text?: string }> };
        const t1 = JSON.parse(h.captured[0]!) as { messages: OMsg[] };
        const t2 = JSON.parse(h.captured[1]!) as { messages: OMsg[] };
        // The openai lane injects its own lane message into `messages` on the
        // armed turn (see issue3910's non-vacuity guard), so compare against
        // the turn-1 count instead of an absolute +1.
        // The conversation grew by the kept reply and the new user turn, so compare the
        // non-conversation overhead (the system message the openai lane adds) with turn 1: the
        // same overhead plus exactly one nudge.
        const overhead1 = t1.messages.length - OPENAI_MESSAGES().length;
        assert.equal(t2.messages.length, turn2.length + overhead1 + 1, "exactly one nudge message appended vs turn 1");
        const last = t2.messages[t2.messages.length - 1]!;
        assert.equal(last.role, "user");
        assert.equal(ev.text, textOf(last.content), "bus event text === the exact bytes sent upstream");
    } finally {
        off();
        await h.close();
    }
});
