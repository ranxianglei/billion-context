/**
 * #8982: CodeBuddy's auxiliary purposes (title, summary, side_question,
 * view_image, memory_*, the classifier/reviewer calls, the non-compaction
 * context-summary purposes) reuse the MAIN conversation's X-Conversation-ID
 * (session.id, dist enum W) — the same header bili keys its session by
 * (identity-codebuddy.ts / the conversation roster, src/session-id.ts:116).
 * The compaction request was already caught via x-compaction
 * (codebuddyCompactionSidecar); the OTHER auxiliary purposes were not, so
 * they landed on the main session and overwrote its usage/model/snapshot.
 *
 * CodeBuddy labels EVERY model call with its purpose (x-agent-purpose,
 * resolveAgentPurposeHeader); the allowlisted auxiliary/compaction values
 * route to the #388 verbatim side lane (isCodebuddyAuxPurpose in
 * src/server/side-request.ts, wired into sideRequestLike/sideIntent in
 * src/server/handle.ts). Main-conversation purposes (conversation /
 * conversation:compact / automation) and the custom_agent:/mod: prefixes are
 * deliberately NOT listed — they stay on the main lane.
 *
 * Pins (gate test discipline — both directions):
 *  - conversation_topic (title): shared x-conversation-id, host-sized budget
 *    -> side; the #8982 pollution scenario end to end.
 *  - handoff_summary / context_compact: other aux purposes -> side.
 *  - conversation / conversation:compact: main purposes -> main pipeline.
 *  - no x-agent-purpose at all -> legacy classification (the clause is gated
 *    on the client's own wire signal, not the body shape).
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
import { isCodebuddyAuxPurpose } from "../src/server/side-request.ts";

process.env.NODE_ENV = "test";
const testRoot = mkdtempSync(join(tmpdir(), "bili-issue8982cb-"));
test.after(() => rmSync(testRoot, { recursive: true, force: true }));
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = testRoot;

// The CodeBuddy title sidecar's wire shape: shares the MAIN conversation's
// X-Conversation-ID, a host-sized budget (far above the <=200 side heuristic),
// and no tools — so every body heuristic misses it and pre-change it entered
// the main kernel pipeline.
const TITLE_BODY = {
    model: "fake-a", max_tokens: 4096, stream: false, tools: [],
    messages: [
        { role: "system", content: "Generate a short title for this session." },
        { role: "user", content: "the user asked about the flaky parser test" },
    ],
};

async function harness() {
    const dir = mkdtempSync(join(testRoot, "run-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    mkdirSync(join(dir, "billion-context", "sessions"), { recursive: true });
    mkdirSync(join(dir, "sessions"), { recursive: true });
    _resetSessionsForTest();
    _resetPluginStateForTest();
    resetToolRingForTest();
    const store = new SessionStore({ dir: dir + "/sessions", enabled: false, debounceMs: 60000 });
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
    const proxy = await startServer({ port: 0, host: "127.0.0.1", upstream: upstream.url, routes: { [upstream.url]: { models: { "fake-a": { context: 400000 } } } }, modelContextLimit: 400000, kernelConfig: defaultConfig(400000), compress: { injectTool: true, injectNudge: true, preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100 }, promptCache: { routing: "auto" }, sessionHeader: "x-conversation-id", log: false, debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } } as ProxyOptions);
    await once(proxy, "listening");
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    // CodeBuddy's real wire: identity rides x-conversation-id (the roster,
    // src/session-id.ts:116); the purpose rides x-agent-purpose.
    const send = async (conversationId: string, body: Record<string, unknown>, extra: Record<string, string> = {}) => {
        const headers: Record<string, string> = { "content-type": "application/json", "x-conversation-id": conversationId, ...extra };
        return fetch(`${origin}/bili/${upstream.url}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify(body) }).then(async (res) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> }));
    };
    const requests = (id: string) => resolveConversation(id).session?.stats.requests ?? 0;
    return { forwarded, send, requests, origin, close: async () => { store.cancelAll(); proxy.close(); upstream.close(); await new Promise((r2) => setTimeout(r2, 50)); } };
}

test("isCodebuddyAuxPurpose: the allowlisted auxiliary/compaction values are side (evidence #8982)", () => {
    for (const value of ["summary", "handoff_summary", "webfetch", "conversation_topic",
        "memory_selection", "insights", "prompt_hook", "agent_instructions",
        "prompt_suggestion", "memory_extraction", "auto_mode_classifier",
        "security_reviewer", "content_security_reviewer", "context_summary_pre_message",
        "side_question", "view_image", "context_compact", "context_summary_max_token"]) {
        assert.equal(isCodebuddyAuxPurpose({ "x-agent-purpose": value }), true, value);
    }
});

test("isCodebuddyAuxPurpose: main / sub-agent / unknown values are NOT side (allowlist, not blocklist)", () => {
    for (const value of ["conversation", "conversation:compact", "automation",
        "custom_agent:explorer", "mod:some_module", "", "nonsense", "CONVERSATION_TOPIC",
        " conversation_topic ", "web_search", "title"]) {
        assert.equal(isCodebuddyAuxPurpose({ "x-agent-purpose": value }), false, JSON.stringify(value));
    }
    assert.equal(isCodebuddyAuxPurpose({}), false, "header absent");
    assert.equal(isCodebuddyAuxPurpose({ "x-agent-purpose": ["conversation_topic", "conversation_topic"] }), false, "duplicate header (array) is never a side signal");
});

test("CodeBuddy title sidecar: shared conversation id + host-sized budget -> verbatim side lane (the #8982 pollution scenario)", async () => {
    const h = await harness();
    try {
        const r = await h.send("cb-title", TITLE_BODY, { "x-agent-purpose": "conversation_topic" });
        assert.equal(r.status, 200);
        assert.equal(h.requests("cb-title"), 0, "the title call must not run the full pipeline");
        assert.equal(h.forwarded.length, 1);
        assert.deepEqual(h.forwarded.at(-1), TITLE_BODY, "side passthrough forwards verbatim");
    } finally {
        await h.close();
    }
});

test("CodeBuddy summary / context_compact: other aux purposes are side too", async () => {
    const h = await harness();
    try {
        const body = { model: "fake-a", max_tokens: 8192, stream: false, messages: [{ role: "user", content: "summarize this" }] };
        const r1 = await h.send("cb-summary", body, { "x-agent-purpose": "handoff_summary" });
        assert.equal(r1.status, 200);
        assert.equal(h.requests("cb-summary"), 0, "handoff_summary is side");
        const r2 = await h.send("cb-compact", body, { "x-agent-purpose": "context_compact" });
        assert.equal(r2.status, 200);
        assert.equal(h.requests("cb-compact"), 0, "context_compact is side (even without x-compaction)");
    } finally {
        await h.close();
    }
});

test("CodeBuddy main purposes: conversation / conversation:compact are NOT side (the foreground contract)", async () => {
    const h = await harness();
    try {
        const body = { model: "fake-a", max_tokens: 8192, stream: false, messages: [{ role: "system", content: "You are a coding agent." }, { role: "user", content: "run the tests" }] };
        const r1 = await h.send("cb-main", body, { "x-agent-purpose": "conversation" });
        assert.equal(r1.status, 200);
        assert.equal(h.requests("cb-main"), 1, "a declared main turn rides the full pipeline — the header value drives the lane");
        const r2 = await h.send("cb-compact-main", body, { "x-agent-purpose": "conversation:compact" });
        assert.equal(r2.status, 200);
        assert.equal(h.requests("cb-compact-main"), 1, "conversation:compact is a main purpose (user-initiated), not side");
    } finally {
        await h.close();
    }
});

test("CodeBuddy: without x-agent-purpose the same bodies keep the legacy classification (the clause is the header, not the shape)", async () => {
    const h = await harness();
    try {
        const r = await h.send("cb-plain", TITLE_BODY);
        assert.equal(r.status, 200);
        assert.equal(h.requests("cb-plain"), 1, "no x-agent-purpose -> no clause -> legacy main-lane classification");
    } finally {
        await h.close();
    }
});
