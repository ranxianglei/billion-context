/**
 * #8974: zcode's title/compact/web-search sidecars stamp the MAIN session's
 * x-session-id with a host-sized budget (title: min(5000, model max);
 * compact: window-proportional), so every body heuristic misses them and
 * they pollute the main session's history/usage. zcode labels EVERY model
 * request with its own purpose (x-zcode-query-source, built in
 * adapters/src/model/runner-attribution.ts); the allowlisted side values
 * route to the #388 verbatim side lane (isZcodeAuxRequest in
 * src/server/side-request.ts, wired into sideRequestLike/sideIntent in
 * src/server/handle.ts).
 *
 * Pins (gate test discipline — both directions):
 *  - session_title (shared session id, high budget, no tools) -> side;
 *    the #8974 pollution scenario end to end.
 *  - compact with the main loop's tool catalog -> STILL side (the recognizer
 *    deliberately carries no #546 tools veto: compact resends tools by
 *    design for prefix-cache alignment, compact-active.ts:286-289+:422).
 *  - main_turn / subagent / workflow_child -> main pipeline (the header
 *    value drives the lane, not the body shape).
 *  - no header at all -> legacy classification (the clause is gated on the
 *    zcode wire signal, not the body).
 *  - project_memory_extract keeps its |aux:zcode-memory: lane
 *    (zcodeMemoryConversation, src/session-id.ts:126) — complementary and
 *    untouched by the side clause.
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
import { _resetSessionsForTest, peekSession } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";
import { isZcodeAuxRequest } from "../src/server/side-request.ts";
import { zcodeMemoryConversation } from "../src/session-id.ts";

process.env.NODE_ENV = "test";
const testRoot = mkdtempSync(join(tmpdir(), "bili-issue8974z-"));
test.after(() => rmSync(testRoot, { recursive: true, force: true }));
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = testRoot;

// The zcode title sidecar's wire shape: shares the MAIN session's
// x-session-id (title-generation-sidecar.ts:130-137 inherits the session's
// statusContext), tools: [] (:192), and a budget of min(5000, model max)
// (auxiliary-model-options.ts) — far above the <=200 side heuristic, so
// pre-change this entered the main kernel pipeline.
const TITLE_BODY = {
    model: "fake-a", max_tokens: 5000, stream: false, tools: [],
    messages: [
        { role: "system", content: "You generate short session titles." },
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
    const proxy = await startServer({ port: 0, host: "127.0.0.1", upstream: upstream.url, routes: { [upstream.url]: { models: { "fake-a": { context: 400000 } } } }, modelContextLimit: 400000, kernelConfig: defaultConfig(400000), compress: { injectTool: true, injectNudge: true, preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100 }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } } as ProxyOptions);
    await once(proxy, "listening");
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    // zcode's real wire: identity rides x-session-id (roster position 12);
    // no x-acp-session fallback — every test sends the client's own header.
    const send = async (sessionId: string, body: Record<string, unknown>, extra: Record<string, string> = {}) => {
        const headers: Record<string, string> = { "content-type": "application/json", "x-session-id": sessionId, ...extra };
        return fetch(`${origin}/bili/${upstream.url}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify(body) }).then(async (res) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> }));
    };
    const requests = (id: string) => resolveConversation(id).session?.stats.requests ?? 0;
    return { forwarded, send, requests, origin, close: async () => { store.cancelAll(); proxy.close(); upstream.close(); await new Promise((r2) => setTimeout(r2, 50)); } };
}

test("isZcodeAuxRequest: the allowlisted side values are side (evidence #8974)", () => {
    for (const value of ["session_title", "compact", "web_search_tool"]) {
        assert.equal(isZcodeAuxRequest({ "x-zcode-query-source": value }), true, value);
    }
});

test("isZcodeAuxRequest: main/aux-owned/unknown values are NOT side (allowlist, not blocklist)", () => {
    for (const value of ["main_turn", "subagent", "workflow_child", "project_memory_extract",
        "goal_summary_title", "web_fetch_processing", "project_memory_recall", "input_prediction",
        "git_commit_message", "workspace_generate_text", "provider_settings_connectivity",
        "websearch", "", "nonsense", "SESSION_TITLE", " session_title "]) {
        assert.equal(isZcodeAuxRequest({ "x-zcode-query-source": value }), false, JSON.stringify(value));
    }
    assert.equal(isZcodeAuxRequest({}), false, "header absent");
    assert.equal(isZcodeAuxRequest({ "x-zcode-query-source": ["compact", "compact"] }), false, "duplicate header (array) is never a side signal");
});

test("zcode title sidecar: shared session id + host-sized budget -> verbatim side lane (the #8974 pollution scenario)", async () => {
    const h = await harness();
    try {
        const r = await h.send("zcode-title", TITLE_BODY, { "x-zcode-query-source": "session_title", "x-zcode-session-type": "main" });
        assert.equal(r.status, 200);
        assert.equal(h.requests("zcode-title"), 0, "the title call must not run the full pipeline");
        assert.equal(h.forwarded.length, 1);
        assert.deepEqual(h.forwarded.at(-1), TITLE_BODY, "side passthrough forwards verbatim");
    } finally {
        await h.close();
    }
});

test("zcode compact: carries the main loop's tool catalog (prefix-cache alignment) and is STILL side", async () => {
    const h = await harness();
    try {
        // compact-active.ts:286-289: the summary request resends the main
        // loop's tool catalog on purpose (prefix-cache alignment), so the
        // recognizer must NOT carry the #546 no-tools veto.
        const body = {
            model: "fake-a", max_tokens: 8192, stream: false,
            tools: [{ type: "function", function: { name: "my_custom_tool", description: "a client tool", parameters: { type: "object", properties: {} } } }],
            messages: [
                { role: "system", content: "You are a compact summarizer." },
                { role: "user", content: "summarize the conversation so far into bullets" },
            ],
        };
        const r = await h.send("zcode-compact", body, { "x-zcode-query-source": "compact" });
        assert.equal(r.status, 200);
        assert.equal(h.requests("zcode-compact"), 0, "the compaction summary must not enter the main pipeline");
        assert.deepEqual(h.forwarded.at(-1), body, "verbatim — the tool catalog rides through untouched");
    } finally {
        await h.close();
    }
});

test("zcode main_turn: NOT side even in an aux-ish shape (the foreground contract)", async () => {
    const h = await harness();
    try {
        const r = await h.send("zcode-main", TITLE_BODY, { "x-zcode-query-source": "main_turn", "x-zcode-session-type": "main" });
        assert.equal(r.status, 200);
        assert.equal(h.requests("zcode-main"), 1, "a declared main turn rides the full pipeline — the header value drives the lane, not the body");
    } finally {
        await h.close();
    }
});

test("zcode subagent/workflow_child: real agent turns are NOT side (they mint fresh sessions and ride their own pipelines)", async () => {
    const h = await harness();
    try {
        const body = {
            model: "fake-a", max_tokens: 8192, stream: false,
            tools: [{ type: "function", function: { name: "my_custom_tool", description: "a client tool", parameters: { type: "object", properties: {} } } }],
            messages: [{ role: "system", content: "You are a coding agent." }, { role: "user", content: "run the tests" }],
        };
        const r1 = await h.send("zcode-sub", body, { "x-zcode-query-source": "subagent" });
        assert.equal(r1.status, 200);
        assert.equal(h.requests("zcode-sub"), 1, "subagent is a real agent turn (querySourceForTask mints it; fresh x-session-id on the wire)");
        const r2 = await h.send("zcode-wf", body, { "x-zcode-query-source": "workflow_child" });
        assert.equal(r2.status, 200);
        assert.equal(h.requests("zcode-wf"), 1, "workflow_child is a real agent turn too");
    } finally {
        await h.close();
    }
});

test("zcode: without the query-source header the same bodies keep the legacy classification (the clause is the header, not the shape)", async () => {
    const h = await harness();
    try {
        const r = await h.send("zcode-plain", TITLE_BODY);
        assert.equal(r.status, 200);
        assert.equal(h.requests("zcode-plain"), 1, "no x-zcode-query-source -> no clause -> legacy main-lane classification");
    } finally {
        await h.close();
    }
});

test("zcode project_memory_extract: keeps its |aux:zcode-memory: lane, NOT the side lane (complementary)", async () => {
    const h = await harness();
    try {
        // The parent turn establishes the session (real flow: the memory
        // worker reads the parent's history).
        const main = await h.send("zcode-mem", { model: "fake-a", max_tokens: 8192, stream: false, messages: [{ role: "user", content: "remember that the deploy key rotates monthly" }] }, { "x-zcode-query-source": "main_turn", "x-zcode-session-type": "main" });
        assert.equal(main.status, 200);
        const parent = peekSession("zcode-mem");
        assert.ok(parent, "the main turn must establish the parent session");
        const before = structuredClone({ state: parent.state, stats: parent.stats });
        const requestsBefore = h.requests("zcode-mem");
        // The memory worker: the exact attribution shape zcodeMemoryConversation
        // pins (src/session-id.ts:126). The side clause must NOT claim it.
        const memoryHeaders = { "x-session-id": "zcode-mem", "x-zcode-session-type": "other", "x-zcode-query-source": "project_memory_extract", "x-query-id": "q1" };
        assert.equal(isZcodeAuxRequest(memoryHeaders), false, "project_memory_extract is NOT a side value");
        const childId = zcodeMemoryConversation("zcode-mem", memoryHeaders)!;
        assert.equal(childId, "zcode-mem|aux:zcode-memory:q1");
        const worker = await h.send("zcode-mem", { model: "fake-a", max_tokens: 8192, stream: false, messages: [{ role: "user", content: "remember that the deploy key rotates monthly" }, { role: "user", content: "Extract project memory from the preceding conversation." }] }, { "x-zcode-session-type": "other", "x-zcode-query-source": "project_memory_extract", "x-query-id": "q1" });
        assert.equal(worker.status, 200);
        const child = peekSession(childId);
        assert.ok(child, "the memory worker keys onto its own |aux:zcode-memory: session");
        assert.equal(child.metadata.derivedFromSessionId, "zcode-mem");
        assert.equal(h.requests("zcode-mem"), requestsBefore, "the memory worker must not touch the parent's pipeline counter");
        assert.deepEqual({ state: parent.state, stats: parent.stats }, before, "the parent session must not absorb the worker turn");
    } finally {
        await h.close();
    }
});
