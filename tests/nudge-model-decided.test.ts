// #2228: model-decided nudge timing — end-to-end through the real pipeline
// (OpenAI wire). When compress.nudgeModelDecided is on, an armed tier-1 nudge
// first sends a short side call over the cached prefix asking the model whether
// compressing NOW helps; a strict-JSON yes injects a directive with a
// program-finalized span, anything else injects nothing this round. Observable
// here: the upstream receives one extra tiny-budget request carrying the
// decision question, and the main forwarded payload either gains a
// [bili-compress-directive] trailing developer message (yes) or stays bare (no /
// garbage / feature off keeps the legacy advisory byte-for-byte).
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig, defaultCountTokens } from "acp-kernel";
import { estimateWireOverhead, startServer } from "../src/server.ts";
import { DECIDE_FALLBACK_THRESHOLD } from "../src/nudge-decide.ts";
import { listSessions } from "../src/session.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

type Wire = "openai" | "responses";
type Msg = { role?: string; content?: unknown };
function textOf(m: Msg | undefined): string {
    if (typeof m?.content === "string") return m.content;
    if (Array.isArray(m?.content)) return m.content.map((p) => p.text ?? "").join("");
    return "";
}

function okJson(wire: Wire, text: string, promptTokens: number): string {
    if (wire === "responses") {
        return JSON.stringify({
            id: "resp-1", object: "response", status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
            usage: { input_tokens: promptTokens, output_tokens: 3, total_tokens: promptTokens + 3 },
        });
    }
    return JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 3, total_tokens: promptTokens + 3 },
    });
}

// Same 29-message history as plugin-nudge-injection.test.ts: 50k/64k = 78%
// arms the OVER-LIMIT tier-1 nudge deterministically (not EMERGENCY, so it
// routes through the model-decided path when enabled).
function turn2Messages(): Record<string, unknown>[] {
    const longText = "y".repeat(20_000);
    const filler: { role: "user" | "assistant"; content: string }[] = [];
    for (let i = 1; i <= 12; i++) {
        filler.push({ role: "user", content: `q${i} ` + "f".repeat(997) });
        filler.push({ role: "assistant", content: `a${i} ` + "e".repeat(997) });
    }
    return [
        { role: "user", content: "hello" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "continue" },
        { role: "assistant", content: longText },
        ...filler,
        { role: "user", content: "now summarize" },
    ];
}

interface ScenarioOptions {
    wire?: Wire;
    fallback?: boolean;
    decisionError?: "role" | "placement" | "other" | "otherAfterSystem";
    repeatDecision?: boolean;
    configuredSystem?: boolean;
}

async function runScenario(sessionId: string, modelDecided: boolean, verdict: string | null, options: ScenarioOptions = {}) {
    const { wire = "openai", fallback, decisionError, configuredSystem, repeatDecision } = options;
    const mains: Msg[][] = [];
    const sides: { maxTokens: number; messages: Msg[] }[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            const messages = (wire === "openai" ? body.messages : body.input) as Msg[];
            const maxTokens = wire === "openai" ? body.max_tokens : body.max_output_tokens;
            // Only the separate decision request has the tiny output budget.
            if (typeof maxTokens === "number" && maxTokens <= 200) {
                sides.push({ maxTokens, messages });
                const hasDeveloper = messages.some((m) => m.role === "developer");
                const misplaced = messages.some((m, i) => i > 0 && m.role === "system");
                let error: string | undefined;
                if (decisionError === "other" || (decisionError === "otherAfterSystem" && !hasDeveloper)) {
                    error = "temperature is not one of [0, 1]";
                } else if (decisionError && hasDeveloper) {
                    error = "developer is not one of ['system', 'assistant', 'user', 'tool', 'function']";
                } else if (decisionError === "placement" && misplaced) {
                    error = "Only one system message is allowed, and it must be at the beginning.";
                }
                if (error) {
                    res.writeHead(400, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: { message: error } }));
                    return;
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(okJson(wire, verdict ?? "Let me think about whether we should compress...", 50_000));
                return;
            }
            mains.push(messages);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(okJson(wire, "ok", 50_000));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "deepseek-v4-flash": { context: 64_000 } } } },
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: {
            injectTool: true,
            injectNudge: true,
            ...(modelDecided ? { nudgeModelDecided: true } : {}),
        },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        chainContentDetection: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
        compat: { roles: configuredSystem ? { developer: "system" } : {} }, streamErrorShape: "protocol", passthroughSource: null, autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const path = wire === "openai" ? "chat/completions" : "responses";
        const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/${path}`;
        const post = (history: Msg[]) => {
            const messages = decisionError === "placement" ? [{ role: "system", content: "You are a local catalogue assistant." }, ...history] : history;
            return fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": sessionId },
                body: JSON.stringify({ model: "deepseek-v4-flash", ...(wire === "openai"
                    ? { max_tokens: 64_000, messages }
                    : { max_output_tokens: 64_000, input: messages }) }),
            });
        };
        const r1 = await post([{ role: "user", content: "hello" }]);
        assert.equal(r1.status, 200);
        await r1.text();
        if (fallback) {
            const session = listSessions().find((s) => s.id === sessionId);
            assert.ok(session);
            session.metadata.nudgeDecideFails = DECIDE_FALLBACK_THRESHOLD;
        }
        const r2 = await post(turn2Messages());
        assert.equal(r2.status, 200);
        await r2.text();

        if (repeatDecision) {
            const r3 = await post([...turn2Messages(), { role: "assistant", content: "ok" }, { role: "user", content: "now summarize again" }]);
            assert.equal(r3.status, 200);
            await r3.text();
        }
        assert.equal(mains.length, repeatDecision ? 3 : 2, "each business turn reached the upstream once");
        return { main: mains[1]!, mains, sides };
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
}

function assertInstructionTail(messages: Msg[], role: "developer" | "system" = "developer"): void {
    assert.equal(messages.at(-1)?.role, role, "the proxy owns the trailing instruction");
    const lastUser = messages.filter((m) => m.role === "user").at(-1);
    assert.equal(textOf(lastUser).split("\n").at(-1), "now summarize", "the latest user message preserves the client's question verbatim");
}

for (const wire of ["openai", "responses"] as const) {
    test(`#7011 ${wire}: decision question and accepted directive follow the genuine user turn`, async () => {
        const out = await runScenario(`decide-yes-${wire}`, true, '{"compress":true}', { wire });
        assert.equal(out.sides.length, 1);
        assert.equal(out.sides[0]!.maxTokens, 200);
        assert.match(textOf(out.sides[0]!.messages.at(-1)), /\[bili-compress-decision\]/);
        assertInstructionTail(out.sides[0]!.messages);
        assertInstructionTail(out.main);
        if (wire === "openai") assert.equal(out.main.length, 31, "29 client messages + system + directive");
        assert.ok(textOf(out.main.at(-1)).includes("[bili-compress-directive]"));
        assert.ok(textOf(out.main.at(-1)).includes("Compress NOW"));
        assert.match(textOf(out.main.at(-1)), /Target span: m\d{4,}\u2013m\d{4,}/);
    });

    test(`#7011 ${wire}: a decision gateway rejecting developer still delivers the model's directive`, async () => {
        const out = await runScenario(`enum-${wire}`, true, '{"compress":true}', { wire, decisionError: "role", repeatDecision: true });
        assert.deepEqual(out.sides.map((s) => s.messages.at(-1)?.role), ["developer", "system", "system"]);
        assertInstructionTail(out.sides[1]!.messages, "system");
        assertInstructionTail(out.main, "system");
        assert.equal(out.mains[2]!.at(-1)?.role, "system");
        assert.match(textOf(out.mains[2]!.at(-1)), /\[bili-compress-directive\]/);
        assert.match(textOf(out.main.at(-1)), /\[bili-compress-directive\]/);
    });

    test(`#7011 ${wire}: a head-only system gateway keeps the directive and reuses its accepted role next turn`, async () => {
        const out = await runScenario(`placement-${wire}`, true, '{"compress":true}', { wire, decisionError: "placement", repeatDecision: true });
        assert.deepEqual(out.sides.map((s) => s.messages.at(-1)?.role), ["developer", "system", "user", "user"]);
        for (const [i, question] of ["now summarize", "now summarize again"].entries()) {
            const side = out.sides[2 + i]!.messages;
            const main = out.mains[1 + i]!;
            for (const messages of [side, main]) {
                assert.equal(messages[0]?.role, "system", "the client's leading system keeps its role");
                assert.match(textOf(messages[0]), /local catalogue assistant/);
                assert.equal(messages.at(-2)?.role, "user");
                assert.equal(textOf(messages.at(-2)).split("\n").at(-1), question);
                assert.equal(messages.at(-1)?.role, "user", "this gateway accepts neither instruction role at the tail");
            }
            assert.match(textOf(side.at(-1)), /\[bili-compress-decision\]/);
            assert.match(textOf(main.at(-1)), /\[bili-compress-directive\]/);
        }
    });

    test(`#7011 ${wire}: an unrelated failure on the system retry never falls through to user`, async () => {
        const out = await runScenario(`second-400-${wire}`, true, '{"compress":true}', { wire, decisionError: "otherAfterSystem" });
        assert.deepEqual(out.sides.map((s) => s.messages.at(-1)?.role), ["developer", "system"]);
        assert.equal(textOf(out.main.at(-1)).split("\n").at(-1), "now summarize");
    });

    test(`#7011 ${wire}: the decision honors configured roles on the first attempt`, async () => {
        const out = await runScenario(`configured-${wire}`, true, '{"compress":true}', { wire, decisionError: "role", configuredSystem: true });
        assert.equal(out.sides.length, 1);
        assertInstructionTail(out.sides[0]!.messages, "system");
        assertInstructionTail(out.main, "system");
        assert.match(textOf(out.main.at(-1)), /\[bili-compress-directive\]/);
    });

    test(`#7011 ${wire}: an unrelated HTTP rejection still vetoes this round`, async () => {
        const out = await runScenario(`other-400-${wire}`, true, '{"compress":true}', { wire, decisionError: "other" });
        assert.equal(out.sides.length, 1);
        assert.equal(out.main.at(-1)?.role, "user");
        assert.match(textOf(out.main.at(-1)), /now summarize/);
    });

    for (const fallback of [false, true]) {
        const kind = fallback ? "ladder fallback" : "ordinary advisory";
        test(`#7011 ${wire}: ${kind} follows the genuine user turn`, async () => {
            const out = await runScenario(`decide-${wire}-${fallback}`, fallback, null, { wire, fallback });
            assert.equal(out.sides.length, 0);
            assertInstructionTail(out.main);
            if (wire === "openai") assert.equal(out.main.length, 31);
            const nudge = textOf(out.main.at(-1));
            assert.match(nudge, /compress/i);
            // The nudge is appended after core projection. Its entire wire-only
            // contribution must still be counted, including on the Responses wire.
            const key = wire === "openai" ? "messages" : "input";
            const extra = estimateWireOverhead(wire, { [key]: out.main })
                - estimateWireOverhead(wire, { [key]: out.main.slice(0, -1) });
            assert.ok(Math.abs(extra - defaultCountTokens(nudge)) <= 1, `nudge added ${extra} tokens to wire overhead`);
            assert.doesNotMatch(nudge, /\[bili-compress-(?:directive|decision)\]/);
        });
    }
}

test("#2228: model says no → nothing injected this round", async () => {
    const out = await runScenario("decide-no", true, '{"compress": false}');
    assert.equal(out.sides.length, 1);
    assert.equal(out.main.length, 30, "no directive, no legacy advisory — the veto stands");
    assert.ok(!textOf(out.main.at(-1)).includes("[bili-compress-directive]"));
});

test("#2228: unparseable answer → treated as failure, nothing injected", async () => {
    const out = await runScenario("decide-garbage", true, null);
    assert.equal(out.sides.length, 1);
    assert.equal(out.main.length, 30, "never force-compress on garbage data");
});
