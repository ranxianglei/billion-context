/**
 * #9006 deliverable 2 — the pi-subagent fallback channel (#2268) is ARMED
 * on the egress flow (moved out of internalFallback), end to end on the
 * real pipeline. The evidence that the child earns the incremental arm:
 * it has its OWN conversation key, its OWN persisted session and its OWN
 * ledger, and its payload is the child session's echoed conversation
 * (e2e-native-pi fork test: the child session carries its own fold). The
 * #8854 pairing premise ("payload is not the session's echoed
 * conversation") does not hold for the child's own log.
 *
 * Observable differences pinned here (all absent before #9006):
 *   - the turn acks its record (x-bili-ack): the ack gate is
 *     `egressArmed && egressRecordOk`, and internal fallback lanes are
 *     unarmed by construction;
 *   - the session carries the egressAuthority latch (armed turns latch it
 *     in resolveEgressAuthority before the identity upsert);
 *   - the ledger is the content authority: a DRIFTED replay of a booked
 *     message is NOT served — the paired slot goes out with the ledger's
 *     bytes (swap evidence; an unarmed lane would forward the client's
 *     drifted bytes verbatim);
 *   - each child message is booked exactly once (the 2x-duplication
 *     counter-test);
 *   - the proxy-style compression channel still lives: the ACP tools are
 *     injected onto the child's wire (pluginMode stays false for the lane —
 *     only internalFallback lost the subagentFallback.present conjunct).
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.NODE_ENV = "test";
// Same env pins as the isolation suite: plane ON + unified store, or the
// arming claims below are vacuous (no ledger, no ack, no latch).
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest, peekSession } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";

const MODEL = "child-model";
const CONV = "pi-child-conv";
const WINDOW = 100_000;
// The pi-subagents child marker: `<active_agent name="..."/>` in a SYSTEM
// carrier + a tools array without any bili-injectable ACP tool name is the
// proxy-style compression channel (#2268) — piSubagentChannelFallback fires.
const CHILD_SYSTEM = '<active_agent name="delegate"/>\nYou are a delegated coding agent.';
const READ_TOOL = { type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } } };

const testRoot = mkdtempSync(join(tmpdir(), "bili-pi-child-arm-"));
test.after(() => { _resetStoreForTest(); rmSync(testRoot, { recursive: true, force: true }); });

async function harness() {
    const dir = mkdtempSync(join(testRoot, "run-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_CONFIG_FILE = join(dir, "no-config.json");
    _resetSessionsForTest();
    _resetPluginStateForTest();
    resetToolRingForTest();
    const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    _setForTest({});
    const forwardedRaw: string[] = [];
    const upstream = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
                forwardedRaw.push(Buffer.concat(chunks).toString("utf8"));
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ id: "chatcmpl-child", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
            });
        });
        server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: async () => { server.close(); } }));
    });
    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: upstream.url,
        routes: { [upstream.url]: { models: { [MODEL]: { context: WINDOW } } } },
        modelContextLimit: WINDOW, kernelConfig: defaultConfig(WINDOW, { preserveRecentMessages: 5, preserveRecentTokens: 0 }),
        // injectTool ON: the child lane is NOT pluginMode, so the ACP tools
        // ride the wire — the proxy-style compression channel's lifeline.
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const base = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const post = async (body: Record<string, unknown>): Promise<{ status: number; header: (n: string) => string | null; body: string }> => {
        const resp = await fetch(`${base}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-bili-plugin-conversation": CONV, "x-acp-session": CONV },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
        });
        const text = await resp.text();
        const h = new Map([...resp.headers].map(([k, v]) => [k.toLowerCase(), v]));
        return { status: resp.status, header: (n) => h.get(n) ?? null, body: text };
    };
    const settle = async (): Promise<void> => {
        const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
        assert.equal(await race(store.afterNextFlush(CONV), 20_000), true, "flush landed");
        assert.equal(await race(store.afterNextFlush(CONV), 20_000), true, "second flush settled");
    };
    const live = () => store.egressOpLogStore()?.egressStateView(CONV) ?? [];
    const rowsWith = (needle: string) => live().filter((v) => (v.bytes ?? "").includes(needle)).length;
    return { post, forwardedRaw, settle, live, rowsWith, close: async () => { store.cancelAll(); proxy.close(); await upstream.close(); await new Promise((r2) => setTimeout(r2, 50)); } };
}

test("the pi-subagent fallback channel is armed: ack + latch + ledger-authority + injection alive (#9006)", async () => {
    const h = await harness();
    try {
        // ---- turn 1: the child's first request — its own conversation.
        const r1 = await h.post({ model: MODEL, stream: false, max_tokens: 1024, messages: [{ role: "system", content: CHILD_SYSTEM }, { role: "user", content: "CHILD-U0" }], tools: [READ_TOOL] });
        assert.equal(r1.status, 200, `turn 1 -> ${r1.status}: ${r1.body.slice(0, 300)}`);
        // ARMED evidence 1: the ack gate is `egressArmed && egressRecordOk` —
        // an unarmed internal lane never acks.
        assert.match(r1.header("x-bili-ack") ?? "", /^\d+$/, "the child turn acks its record (armed; an unarmed internal lane never acks)");
        // The proxy-style compression channel still lives: the ACP tools are
        // injected onto the child's wire (pluginMode stays false — only
        // internalFallback lost the conjunct).
        const up1 = JSON.parse(h.forwardedRaw[h.forwardedRaw.length - 1]) as { tools?: Array<{ name?: string; function?: { name?: string } }> };
        const wireNames = (up1.tools ?? []).map((t) => t.function?.name ?? t.name ?? "");
        assert.ok(wireNames.includes("compress"), `the compression channel injects the ACP tools (wire tools: ${wireNames.join(",")})`);
        assert.ok(wireNames.includes("read"), "the child's own tools survive the injection");
        // ARMED evidence 2: the latch.
        assert.equal(peekSession(CONV)?.metadata?.egressAuthority, true, "the armed turn latches egressAuthority on the child's session");
        await h.settle();
        assert.ok(h.live().some((v) => v.msgid === "egress-system" && v.rid === 0), "the system sentinel row (rid 0)");
        assert.equal(h.rowsWith("CHILD-U0"), 1, "turn 1 books CHILD-U0 exactly once");
        assert.equal(peekSession(CONV)?.metadata?.pluginAgent, "pi", "the child session is a pi plugin session");
        // Direct pin of the flag the arming change keys off: the session is
        // detected as a pi-subagent fallback channel (not inferred via the
        // injection chain).
        assert.equal(peekSession(CONV)?.metadata?.subagentFallbackNotified, true, "the child session is detected as a pi-subagent fallback channel (subagentFallbackNotified)");

        // ---- turn 2: the child replays its history — with DRIFTED bytes on
        // the booked message. The ledger is the single content authority:
        // the paired slot must go out with the LEDGER's bytes, not the
        // client's drifted replay. The assistant turn echoes the turn-1
        // response content verbatim (the #8920 res citation tag rides in it —
        // the genuine-reply fork point the probe scans for).
        const assistant1 = (JSON.parse(r1.body) as { choices: Array<{ message: { content: string } }> }).choices[0].message.content;
        assert.match(assistant1, /<acp dir="res"[^>]*>m\d+<\/acp>/, "turn 1's response carries the res citation tag the child echoes");
        const r2 = await h.post({ model: MODEL, stream: false, max_tokens: 1024, messages: [{ role: "system", content: CHILD_SYSTEM }, { role: "user", content: "CHILD-U0-DRIFT" }, { role: "assistant", content: assistant1 }, { role: "user", content: "CHILD-U1" }], tools: [READ_TOOL] });
        assert.equal(r2.status, 200, `turn 2 -> ${r2.status}: ${r2.body.slice(0, 300)}`);
        assert.match(r2.header("x-bili-ack") ?? "", /^\d+$/, "the booked turn acks again");
        await h.settle();
        // ARMED evidence 3: the swap — the drifted replay is NOT served.
        const up2raw = h.forwardedRaw[h.forwardedRaw.length - 1];
        assert.equal(up2raw.includes("CHILD-U0-DRIFT"), false, "the drifted replay is NOT served — the ledger bytes win the paired slot (swap evidence; an unarmed lane would forward the client bytes)");
        assert.ok(up2raw.includes("CHILD-U0"), "the ledger's original bytes are served for the paired slot");
        // The 2x-duplication counter-test.
        assert.equal(h.rowsWith("CHILD-U0"), 1, "the resent history is NOT re-booked");
        assert.equal(h.rowsWith("CHILD-U1"), 1, "the new tail is booked exactly once");
    } finally {
        await h.close();
    }
});
