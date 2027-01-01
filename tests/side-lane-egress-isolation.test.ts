/**
 * #9006 deliverable 1 — the side lane never writes an egress ledger row,
 * end to end on the REAL pipeline (unified storage + plane ON + live store).
 *
 * The side lane returns BEFORE the prepare* calls (handle.ts), so
 * structurally it cannot reach the record leg — but "structurally cannot"
 * is exactly what #9006 asked to be pinned with tests, because the failure
 * mode it guards against is the "2x duplication" bug class: a side request
 * carries a FULL echo of the conversation (title-gen replays the whole
 * history), and if that echo were ever booked into the session's flow it
 * would be re-served as a fresh tail — the conversation doubling in the
 * ledger every time, and the next armed turn pairing against wrong bytes.
 *
 * Scenarios (one conversation, sequential):
 *   seed  main turn 1 — the armed record leg seeds the flow (proves the
 *         harness really has a live ledger; otherwise every "zero rows"
 *         assertion below would be vacuously true).
 *   (R)   declared title agent (SIDE_REQUEST_AGENTS) + full-history replay
 *         + the title instruction — passthrough, zero ledger rows.
 *   (S)   demotedSide (#1897): every tool a bili context-management tool,
 *         no agent header — passthrough with the tools array stripped,
 *         zero ledger rows.
 *   (T)   legacy bypass (x-bili-plugin-bypass: 1) — verbatim forward,
 *         no session bound, no ledger rows.
 *   (U)   the follow-up MAIN turn — the flow advances by exactly its own
 *         content: every marker booked exactly once (the duplication
 *         counter-test), and no side text exists in ANY session's ledger.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.NODE_ENV = "test";
// #9006: the isolation claims below are only meaningful with the egress
// plane ON and the unified store live — a store-less run would make every
// "zero ledger rows" assertion vacuously true (egressOpLogStore() === null
// and the record leg never runs at all).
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
import { startServer, BILI_TOOL_NAMES } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest, resolveConversation } from "../src/plugin.ts";
import { _resetSessionsForTest, listSessions, peekSession } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";
import { DSH_TITLE_SYSTEM_PREFIX } from "../src/server/side-request.ts";

const WINDOW = 400_000;
const mainMsg = (n: number) => ({ role: "user", content: `main turn ${n} `.repeat(120) });
// #9675/#9633: last server-stamped reply per conversation, used as the resend
// fork point (echo) so a resent main turn is an anchored incremental, not a
// re-bootstrap. Keyed per conversation id.
const stampedReply = new Map<string, { content: string; sentLen: number }>();

const testRoot = mkdtempSync(join(tmpdir(), "bili-side-iso-"));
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
                res.end(JSON.stringify({ id: "msg_test", role: "assistant", content: [{ type: "text", text: "answer" }], usage: { input_tokens: 10000, output_tokens: 10 } }));
            });
        });
        server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: async () => { server.close(); } }));
    });
    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: upstream.url,
        routes: { [upstream.url]: { models: { "claude-test": { context: WINDOW } } } },
        modelContextLimit: WINDOW, kernelConfig: defaultConfig(WINDOW),
        compress: { injectTool: false, injectNudge: false },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    // #9675/#9633: the full-history path is retired. A resent MAIN turn carries
    // the last server-STAMPED reply as the fork point (echo) so the gate treats it
    // as an anchored incremental instead of re-bootstrapping. Side/bypass traffic
    // is passthrough (never booked); the dir="res" guard means only genuinely
    // stamped replies seed the echo, so side requests cannot contaminate it.
    const dshSend = async (conversationId: string, msgs: unknown[], agent: string | undefined, system: string, maxTokens = 1024, tools?: unknown[], extraHeaders?: Record<string, string>) => {
        const echo = stampedReply.get(conversationId);
        const sendMsgs = echo && msgs.length >= echo.sentLen ? [{ role: "assistant", content: echo.content }, ...msgs.slice(echo.sentLen)] : msgs;
        const headers: Record<string, string> = { "content-type": "application/json", "x-acp-session": conversationId, "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conversationId };
        if (agent !== undefined) headers["x-bili-plugin-agent"] = agent;
        if (extraHeaders !== undefined) Object.assign(headers, extraHeaders);
        const body: Record<string, unknown> = { model: "claude-test", max_tokens: maxTokens, stream: false, system, messages: sendMsgs };
        if (tools !== undefined) body.tools = tools;
        const resp = await fetch(`${origin}/bili/${upstream.url}/v1/messages`, { method: "POST", headers, body: JSON.stringify(body) });
        try { const t = await resp.clone().text(); const j = JSON.parse(t) as { content?: { text?: string }[]; choices?: { message?: { content?: string } }[] }; const reply = j.content?.[0]?.text ?? j.choices?.[0]?.message?.content; if (typeof reply === "string" && reply.includes('dir="res"')) stampedReply.set(conversationId, { content: reply, sentLen: msgs.length }); } catch { /* best-effort capture */ }
        return resp;
    };
    const settle = async (conv: string): Promise<void> => {
        const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
        assert.equal(await race(store.afterNextFlush(conv), 20_000), true, "flush landed");
        assert.equal(await race(store.afterNextFlush(conv), 20_000), true, "second flush settled");
    };
    const live = (conv: string) => store.egressOpLogStore()?.egressStateView(conv) ?? [];
    const rowsWith = (conv: string, needle: string) => live(conv).filter((v) => (v.bytes ?? "").includes(needle)).length;
    // #9006: "no side text in ANY ledger" — the title/demoted payload must
    // not land in the main flow NOR in any |sub ghost lane's flow.
    const anyLedgerHas = (needle: string): boolean => listSessions().some((s) => live(s.id).some((v) => (v.bytes ?? "").includes(needle)));
    const anyCanaryFired = (): boolean => listSessions().some((s) => (s.metadata as Record<string, unknown> | undefined)?.sideEffectLeaks !== undefined);
    return { dshSend, forwardedRaw, settle, live, rowsWith, anyLedgerHas, anyCanaryFired, close: async () => { store.cancelAll(); proxy.close(); await upstream.close(); await new Promise((r2) => setTimeout(r2, 50)); } };
}

test("(R/S/T) side traffic writes NO egress ledger row; (U) the follow-up main turn stays single-booked (#9006)", async () => {
    const h = await harness();
    try {
        const conv = "side-iso";
        // ---- seed: the armed record leg books main turn 1.
        const r1 = await h.dshSend(conv, [mainMsg(0)], "main", "MAIN OPERATING SYSTEM", 1024);
        assert.equal(r1.status, 200, await r1.text());
        await h.settle(conv);
        const rows0 = h.live(conv).length;
        assert.ok(rows0 > 0, "the main turn seeds the session's egress flow (the harness really has a live ledger)");
        assert.equal(h.rowsWith(conv, "main turn 0"), 1, "the seed books main turn 0 exactly once");
        const requests0 = resolveConversation(conv).session!.stats.requests;

        // ---- (R) declared title agent: full-history replay + the title
        // instruction. The replayed echo must NOT be booked (it is the same
        // conversation content — booking it would double every message).
        const hitsR = h.forwardedRaw.length;
        const rR = await h.dshSend(conv, [mainMsg(0), { role: "user", content: "Generate a title." }], "title", DSH_TITLE_SYSTEM_PREFIX + " for this session.", 1024);
        assert.equal(rR.status, 200, await rR.text());
        assert.equal(h.forwardedRaw.length, hitsR + 1, "(R) the title request reaches the upstream (passthrough, never dropped)");
        await h.settle(conv);
        assert.equal(h.live(conv).length, rows0, "(R) the title side request writes NO egress ledger row");
        assert.equal(h.anyLedgerHas("Generate a title."), false, "(R) the title instruction lands in NO session's ledger");
        assert.equal(resolveConversation(conv).session!.stats.requests, requests0, "(R) kernel state untouched");

        // ---- (S) demotedSide (#1897): every tool a bili context-management
        // tool, no agent header — passthrough with the tools array stripped.
        const biliTools = ["compress", "decompress", "search_context", "acp_status"].map((name) => ({ name, description: name, input_schema: { type: "object", properties: {} } }));
        assert.ok(biliTools.every((t) => BILI_TOOL_NAMES.has(t.name)), "the fixture tools are all bili tools");
        const hitsS = h.forwardedRaw.length;
        const rS = await h.dshSend(conv, [mainMsg(0), { role: "user", content: "leak-probe S" }], undefined, "MAIN OPERATING SYSTEM", 1024, biliTools);
        assert.equal(rS.status, 200, await rS.text());
        assert.equal(h.forwardedRaw.length, hitsS + 1, "(S) the demoted request reaches the upstream");
        const lastS = JSON.parse(h.forwardedRaw[h.forwardedRaw.length - 1]) as Record<string, unknown>;
        assert.equal("tools" in lastS, false, "(S) the leaked bili tools array is stripped before forwarding (#1897)");
        await h.settle(conv);
        assert.equal(h.live(conv).length, rows0, "(S) demotedSide writes NO egress ledger row");
        assert.equal(h.anyLedgerHas("leak-probe S"), false, "(S) the demoted payload lands in NO session's ledger");
        assert.equal(resolveConversation(conv).session!.stats.requests, requests0, "(S) kernel state untouched");

        // ---- (T) legacy bypass: verbatim forward, zero session state.
        const hitsT = h.forwardedRaw.length;
        const rT = await h.dshSend("bypass-conv", [mainMsg(0)], "main", "MAIN OPERATING SYSTEM", 1024, undefined, { "x-bili-plugin-bypass": "1" });
        assert.equal(rT.status, 200, await rT.text());
        assert.equal(h.forwardedRaw.length, hitsT + 1, "(T) the bypassed request reaches the upstream");
        const lastT = JSON.parse(h.forwardedRaw[h.forwardedRaw.length - 1]) as { messages?: unknown[] };
        assert.ok(Array.isArray(lastT.messages) && lastT.messages.length === 1, "(T) the bypass body is forwarded verbatim");
        assert.equal(peekSession("bypass-conv"), undefined, "(T) the bypass binds NO session");
        assert.equal(h.live("bypass-conv").length, 0, "(T) the bypass writes NO ledger row");

        // ---- (U) the follow-up MAIN turn: the 2x-duplication counter-test.
        const rU = await h.dshSend(conv, [mainMsg(0), { role: "assistant", content: "a" }, mainMsg(1)], "main", "MAIN OPERATING SYSTEM", 1024);
        assert.equal(rU.status, 200, await rU.text());
        await h.settle(conv);
        assert.equal(h.rowsWith(conv, "main turn 0"), 1, "(U) the resent history is NOT re-booked (the 2x-duplication bug class)");
        assert.equal(h.rowsWith(conv, "main turn 1"), 1, "(U) the new tail is booked exactly once");
        assert.equal(h.anyLedgerHas("Generate a title."), false, "(U) no side text anywhere in any ledger");
        assert.equal(h.anyLedgerHas("leak-probe S"), false, "(U) no demoted payload anywhere in any ledger");
        assert.equal(h.anyCanaryFired(), false, "(U) the #2170 canary never fired");
    } finally {
        await h.close();
    }
});
