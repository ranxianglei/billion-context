/**
 * #6884: pi's leg of the #6880 plugin purpose declaration (cross-agent
 * session-id audit, discussions/6884 — "dsh, pi — exactly the two where bili
 * has in-process plugins").
 *
 * pi has NO auxiliary LLM calls — no title-gen, no compaction summarizer,
 * no auto-review; subagents and forks mint FRESH session ids (their
 * parentSession file header points back at the parent), so every dispatch
 * through the pi plugin is the session's MAIN conversation turn. The plugin
 * therefore stamps the "conversation" sentinel (plugin.ts
 * PLUGIN_PURPOSE_CONVERSATION) on EVERY dispatch, and the server treats that
 * sentinel, from a PI-marked request, as a declared MAIN turn riding the
 * #1699 explicit-"main" intent rung: it outranks every body heuristic.
 *
 * The sentinel deliberately means something different per client:
 *  - pi: a FACT about the dispatch (pi cannot have an undeclared aux call —
 *    the concept does not exist) → suppresses the heuristics;
 *  - dsh: an INFERENCES ("dsh left GenerateOptions.purpose unset" —
 *    possibly a brand-new aux feature) → stays ≡ absent, the body
 *    heuristics classify, byte-for-byte as before this change (#6880 pin in
 *    tests/issue6880-purpose-declaration.test.ts stays green).
 *
 * The bug this defends: a pi main turn whose BODY happens to match a legacy
 * side shape — canonical case: a `pi -p` one-shot (or any toolless
 * configuration) with a small maxTokens — was demoted to the #388 side
 * passthrough by the max_tokens<=200 budget heuristic and never entered the
 * kernel pipeline: no compression state, no tools, silent substrate loss on
 * a real conversation turn.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest, resolveConversation } from "../src/plugin.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";
import { clientReplyFromProxy } from "./helpers/egress-echo.ts";

process.env.NODE_ENV = "test";
const testRoot = mkdtempSync(join(tmpdir(), "bili-issue6884-"));
test.after(() => rmSync(testRoot, { recursive: true, force: true }));
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = testRoot;

/** The #388 killer shape for a declared pi main turn: toolless body whose
 *  output budget is under the 200-token side-request heuristic. Pre-change
 *  this demoted a real main turn to the side passthrough. */
const SIDE_SHAPED_BODY = { model: "fake-a", max_completion_tokens: 64, stream: false, messages: [{ role: "user", content: "one-shot: what is the smallest prime greater than 50?" }] };

async function harness() {
    const dir = mkdtempSync(join(testRoot, "run-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    mkdirSync(join(dir, "billion-context", "sessions"), { recursive: true });
    mkdirSync(join(dir, "sessions"), { recursive: true });
    _resetSessionsForTest();
    _resetPluginStateForTest();
    resetToolRingForTest();
    const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 60000 });
    _setStoreForTest(store);
    _setForTest({});
    const forwarded: Record<string, unknown>[] = [];
    const upstream = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
                forwarded.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ id: "chat_test", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 10000, completion_tokens: 10, total_tokens: 10010 } }));
            });
        });
        server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: async () => { server.close(); } }));
    });
    const proxy = await startServer({ port: 0, host: "127.0.0.1", upstream: upstream.url, routes: { [upstream.url]: { models: { "fake-a": { context: 400000 } } } }, modelContextLimit: 400000, kernelConfig: defaultConfig(400000), compress: { injectTool: true, injectNudge: true, preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100 }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } } as ProxyOptions);
    await once(proxy, "listening");
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const send = async (conversationId: string, body: Record<string, unknown>, extra: Record<string, string> = {}) => {
        const headers: Record<string, string> = { "content-type": "application/json", "x-acp-session": conversationId, ...extra };
        return fetch(`${origin}/bili/${upstream.url}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify(body) });
    };
    // piSend: the post-#6884 pi plugin shape — marker + conversation id +
    // the "conversation" sentinel on every dispatch. `purpose: undefined`
    // simulates a pre-#6884 pi install (marker + conversation id, no
    // purpose header); `marker: false` a wire-mode (unannounced) client.
    const piSend = (conversationId: string, body: Record<string, unknown>, purpose?: string, marker = true) => {
        const extra: Record<string, string> = {};
        if (marker) {
            extra["x-bili-plugin"] = "pi";
            extra["x-bili-plugin-conversation"] = conversationId;
        }
        if (purpose !== undefined) extra["x-bili-plugin-purpose"] = purpose;
        return send(conversationId, body, extra).then(async (res) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> }));
    };
    const dshSend = (conversationId: string, body: Record<string, unknown>, purpose?: string) => {
        const extra: Record<string, string> = { "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conversationId };
        if (purpose !== undefined) extra["x-bili-plugin-purpose"] = purpose;
        return send(conversationId, body, extra).then(async (res) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> }));
    };
    const subSessions = async (prefix: string) => {
        const list = (await (await fetch(origin + "/__bili/sessions")).json()) as { sessions?: { id: string }[] };
        assert.ok(Array.isArray(list.sessions));
        return (list.sessions ?? []).map((s) => s.id).filter((id) => id.startsWith(prefix + "|sub:"));
    };
    return { forwarded, piSend, dshSend, send, subSessions, origin, close: async () => { store.cancelAll(); proxy.close(); upstream.close(); await new Promise((r2) => setTimeout(r2, 50)); } };
}

test("a DECLARED pi main turn with a side-shaped body rides the full pipeline", async () => {
    const h = await harness();
    try {
        // declared: the sentinel outranks the max_tokens<=200 budget
        // heuristic — the turn enters the kernel pipeline exactly once.
        const r = await h.piSend("pi1", SIDE_SHAPED_BODY, "conversation");
        assert.equal(r.status, 200);
        const session = resolveConversation("pi1").session!;
        assert.ok(session, "the raw conversation resolved to a session");
        assert.equal(session.stats.requests, 1, "declared main turn runs the full pipeline once (not the side passthrough)");
        assert.deepEqual(await h.subSessions("pi1"), [], "no persona fork off a declared pi main turn");
    } finally {
        await h.close();
    }
});

test("the IDENTICAL body WITHOUT the purpose header still rides the side passthrough (legacy path unchanged)", async () => {
    const h = await harness();
    try {
        // pre-#6884 pi install shape: marker + conversation id, no purpose —
        // the body heuristics classify as before, so the same shape IS a
        // side request. The declaration, not the bytes, is what changed the
        // lane decision.
        const r = await h.piSend("pi2", SIDE_SHAPED_BODY);
        assert.equal(r.status, 200);
        assert.equal(resolveConversation("pi2").session?.stats.requests ?? 0, 0, "undeclared side-shaped body keeps the legacy demotion");
        assert.equal(h.forwarded.length, 1, "it still reaches the upstream");
        assert.deepEqual(h.forwarded.at(-1), SIDE_SHAPED_BODY, "side passthrough forwards verbatim (nothing injected)");
    } finally {
        await h.close();
    }
});

test("the IDENTICAL body without the x-bili-plugin marker keeps the legacy demotion (unannounced clients unaffected)", async () => {
    const h = await harness();
    try {
        const r = await h.piSend("pi3", SIDE_SHAPED_BODY, undefined, false);
        assert.equal(r.status, 200);
        assert.equal(resolveConversation("pi3").session?.stats.requests ?? 0, 0, "wire-mode client: heuristics still classify");
    } finally {
        await h.close();
    }
});

test("the DSH sentinel stays ≡ absent: a dsh main turn with a side-shaped body is still heuristic-classified (per-client asymmetry pin)", async () => {
    const h = await harness();
    try {
        // The sentinel means different things per client (see file header):
        // from dsh it is "dsh left GenerateOptions.purpose unset" — possibly
        // an unrecognized new aux feature — so the heuristics keep
        // classifying it. This is the deliberate asymmetry vs pi, pinned so
        // a future "just normalize the sentinel" cleanup cannot silently
        // change dsh behavior (the #6880 byte-for-byte contract).
        const r = await h.dshSend("pi4", SIDE_SHAPED_BODY, "conversation");
        assert.equal(r.status, 200);
        assert.equal(resolveConversation("pi4").session?.stats.requests ?? 0, 0, "dsh sentinel + side-shaped body: legacy demotion holds");
    } finally {
        await h.close();
    }
});

test("a declared pi conversation keys the raw id across system drift (one session one key terminal state)", async () => {
    const h = await harness();
    try {
        const base = [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }];
        // turn 1: pre-#6884 install shape (undeclared).
        const t1 = await h.piSend("pi5", { model: "fake-a", max_completion_tokens: 8192, stream: false, messages: [{ role: "system", content: "MAIN OPERATING SYSTEM" }, ...base] });
        assert.equal(t1.status, 200);
        // #9732: the full-history path is retired — turn 2 keeps the proxy's
        // own turn-1 reply (stamps and all) as the fork point and appends the
        // delta after it. The drifted system text still rides the body ahead
        // of the fork, which is what the raw-key assertions below watch.
        const reply1 = clientReplyFromProxy("openai", JSON.stringify(t1.body), false);
        assert.ok(reply1 !== null, "turn-1 reply must carry a model message to fork on");
        // turn 2: upgraded plugin declares the sentinel, and its system text
        // drifted (pi version bump / AGENTS.md edit); the body carries turn-1's
        // stamped reply (reply1) ahead of the fresh user content. pi is not in
        // any persona-split registry, so the raw id IS
        // the identity: one session, no fork, blocks never orphan.
        const r = await h.piSend("pi5", { model: "fake-a", max_completion_tokens: 8192, stream: false, messages: [{ role: "system", content: "MAIN OPERATING SYSTEM (v2 instructions)" }, reply1, { role: "user", content: "completely different fresh context" }, { role: "user", content: "keep going" }] }, "conversation");
        assert.equal(r.status, 200);
        assert.equal(resolveConversation("pi5").session?.stats.requests ?? 0, 2, "both turns live on the raw session");
        assert.deepEqual(await h.subSessions("pi5"), [], "no |sub: lane off declared pi traffic");
    } finally {
        await h.close();
    }
});
