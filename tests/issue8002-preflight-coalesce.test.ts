import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { getSession } from "../src/session.ts";
import { normalizeUpstreamOrigin } from "../src/util.ts";

// #8002: on a history of many SHORT messages the preflight walk used to spend
// one summarization call per 2-3K nomination and reclaim a small fraction of the
// deficit (measured on a real 3 MB / 1600-message payload against a 384K window:
// 32 calls, 81.8K of a 394K deficit, then "payload still over window" with the
// session's one-shot fold spent). The walk now coalesces consecutive
// nominations into one call, so:
//   A. one summary request covers SEVERAL consecutive turns, not one per turn;
//   B. a many-small-messages payload closes its deficit within the call budget
//      instead of burning the whole budget on 2-3K ranges.
// The fixture keeps every message small on purpose — that is the shape whose
// per-call reclaim used to fall below the budget's window/16 assumption.

const WINDOW = 30_000;
const TURN_CHARS = 800;
const TURNS = 100;
const SUMMARY_TEXT =
    "PREFLIGHT SUMMARY: the fixture turns are interchangeable load; the objective and every acceptance criterion are derivable from the turn index.";

type Call = { summary: boolean; raw: string };
let CALLS: Call[] = [];

function chatSse(text: string, finishReason: string): string {
    const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
        `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "gpt-test", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    return chunk({ role: "assistant" }, null) + chunk({ content: text }, null) + chunk({}, finishReason) + "data: [DONE]\n\n";
}

function mockUpstream(): http.Server {
    return http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const isSummary = /TASK: The conversation segment below/.test(raw);
            CALLS.push({ summary: isSummary, raw });
            if (!isSummary) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ id: "chatcmpl-fwd", object: "chat.completion", model: "gpt-test", choices: [{ index: 0, message: { role: "assistant", content: "forwarded answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 5, total_tokens: 1005 } }));
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "chatcmpl-sum", object: "chat.completion", model: "gpt-test", choices: [{ index: 0, message: { role: "assistant", content: SUMMARY_TEXT }, finish_reason: "stop" }] }));
        });
    });
}

function proxyOptions(upstreamPort: number): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-test": { context: WINDOW } } } } as ProxyOptions["routes"],
        modelContextLimit: WINDOW,
        kernelConfig: defaultConfig(WINDOW, {
            preserveRecentMessages: 2,
            preserveRecentTokens: 2000,
            protectedTools: [],
            compress: { minCompressRange: 500, maxSummaryLength: 20000, minSummaryLength: 50 },
        }),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions;
}

function pair(i: number): Record<string, unknown>[] {
    const user = `TURN_${i}_USER ` + "u".repeat(TURN_CHARS);
    const asst = `TURN_${i}_ASST ` + "a".repeat(TURN_CHARS);
    return [
        { role: "user", content: user },
        { role: "assistant", content: asst },
    ];
}

async function boot(): Promise<{ proxyPort: number; upstreamPort: number; cleanup: () => Promise<void> }> {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const upstream = mockUpstream();
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startServer(proxyOptions(upstreamPort));
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    return {
        proxyPort,
        upstreamPort,
        cleanup: async () => {
            proxy.close();
            proxy.closeIdleConnections?.();
            await once(proxy, "close");
            upstream.close();
            upstream.closeIdleConnections?.();
            await once(upstream, "close");
        },
    };
}

function post(p: { proxyPort: number; upstreamPort: number }, session: string, messages: Record<string, unknown>[]): Promise<Response> {
    return fetch(`http://127.0.0.1:${p.proxyPort}/bili/http://127.0.0.1:${p.upstreamPort}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": session },
        body: JSON.stringify({ model: "gpt-test", stream: false, messages }),
    });
}

// A settled usage baseline puts the walk (not the fresh-session parallel lane)
// on the path; the stated wall keeps the identity fast path from forwarding
// instead of folding.
function seedEvidence(upstreamPort: number, sessionId: string): void {
    const s = getSession(sessionId);
    s.stats.lastInputTokens = WINDOW;
    s.stats.lastInputTokensSource = "usage";
    s.stats.lastInputTokensOrigin = normalizeUpstreamOrigin(`http://127.0.0.1:${upstreamPort}`);
    s.stats.overflowArmTokens = WINDOW;
}

function fixture(): Record<string, unknown>[] {
    const messages: Record<string, unknown>[] = [];
    for (let i = 0; i < TURNS; i++) messages.push(...pair(i));
    messages.push({ role: "user", content: "FINAL_QUESTION" }, { role: "assistant", content: "FINAL_ANSWER" });
    return messages;
}

const turnMarkersIn = (raw: string): number[] =>
    [...new Set([...raw.matchAll(/TURN_(\d+)_(?:USER|ASST)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);

test("#8002 A: one summary call covers SEVERAL consecutive nominations", async () => {
    CALLS = [];
    const p = await boot();
    try {
        seedEvidence(p.upstreamPort, "coalesce-span");
        const resp = await post(p, "coalesce-span", fixture());
        await resp.text();
        const summaries = CALLS.filter((c) => c.summary);
        assert.ok(summaries.length > 0, "the over-window payload must fold something");
        const widest = Math.max(...summaries.map((c) => turnMarkersIn(c.raw).length));
        assert.ok(widest >= 4, `a summary request must carry several consecutive turns, widest carried ${widest}`);
        const turns = turnMarkersIn(summaries[0]!.raw);
        assert.ok(turns.length >= 2, `first call carried ${turns.length} turn(s)`);
        for (let i = 1; i < turns.length; i++) {
            assert.equal(turns[i], turns[i - 1]! + 1, `a merged span must be CONSECUTIVE turns (got ${turns.join(",")})`);
        }
    } finally {
        await p.cleanup();
    }
});

test("#8002 B: a many-small-messages payload closes its deficit within the call budget", async () => {
    CALLS = [];
    const p = await boot();
    try {
        seedEvidence(p.upstreamPort, "coalesce-budget");
        const messages = fixture();
        const resp = await post(p, "coalesce-budget", messages);
        await resp.text();
        const summaries = CALLS.filter((c) => c.summary).length;
        // payload ≈ 100 pairs × 1600 chars / 4 ≈ 41K tok, deficit ≈ 11K. The
        // budget's own assumption is window/16 ≈ 1875 tok per call, so closing
        // the deficit needs ≈ 7 calls; leave headroom for the recent-zone tail
        // and the halving retries, but stay far below one call per turn.
        assert.ok(summaries > 0, "the payload must fold");
        assert.ok(summaries <= 14, `a converging pass must not need more calls than the budget assumes (got ${summaries})`);
        assert.ok(summaries < TURNS / 2, `one call per turn is the shape this pin forbids (got ${summaries} calls for ${TURNS} turns)`);
    } finally {
        await p.cleanup();
    }
});
