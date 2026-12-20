/**
 * #8974: qoder side tasks and subagents reuse the parent x-session-id and are
 * tagged ONLY in the Responses body metadata (business_type / sub_task), with
 * each subagent execution stamping a fresh x-request-set-id header. The pure-
 * function tests (tests/qoder-side-task.test.ts) pin qoderSideTaskConversation's
 * keying logic; this file pins the WIRING — that the qoder subclause in
 * src/server/handle.ts (protocol === "responses", reads x-request-set-id + body
 * metadata via qoderSideTaskConversation) actually routes each request to its
 * own |sub: / |aux: lane through the RUNNING proxy, so a subagent or side task
 * never merges into the parent conversation.
 *
 * Mirrors tests/issue8974-zcode-aux-sidecar.test.ts (same startServer harness)
 * but on the responses wire (/v1/responses), since the qoder clause is
 * responses-only. The responses SSE shape mirrors
 * tests/responses-previous-response-id.test.ts.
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
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest, peekSession } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";

process.env.NODE_ENV = "test";
const testRoot = mkdtempSync(join(tmpdir(), "bili-qoder-e2e-"));
test.after(() => rmSync(testRoot, { recursive: true, force: true }));
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = testRoot;

// Responses-wire SSE response (mirrors tests/responses-previous-response-id.test.ts).
function sse(type: string, data: unknown): string {
    return `event: ${type}
data: ${JSON.stringify(data)}

`;
}
function textDone(): string {
    return [
        sse("response.output_item.added", { item: { type: "message", id: "msg_1", role: "assistant", content: [] }, output_index: 0 }),
        sse("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" }),
        sse("response.output_item.done", { item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "ok" }] }, output_index: 0 }),
        sse("response.completed", { response: { id: "resp_done", status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } } }),
    ].join("");
}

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
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                res.write(textDone());
                res.end();
            });
        });
        server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: async () => { server.close(); } }));
    });
    const proxy = await startServer({ port: 0, host: "127.0.0.1", upstream: upstream.url, routes: { [upstream.url]: { models: { "fake-a": { context: 400000 } } } }, modelContextLimit: 400000, kernelConfig: defaultConfig(400000), compress: { injectTool: true, injectNudge: true, preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100 }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } } as ProxyOptions);
    await once(proxy, "listening");
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    // qoder's real wire: identity rides x-session-id (roster position 12);
    // subagents and side tasks reuse the PARENT id and are tagged in the
    // Responses body metadata; each subagent execution stamps a fresh
    // x-request-set-id header (worker-runtime 1.1.112).
    const send = async (sessionId: string, body: Record<string, unknown>, extra: Record<string, string> = {}) => {
        const headers: Record<string, string> = { "content-type": "application/json", "x-session-id": sessionId, ...extra };
        const res = await fetch(`${origin}/bili/${upstream.url}/v1/responses`, { method: "POST", headers, body: JSON.stringify(body) });
        return { status: res.status, text: await res.text() };
    };
    const requests = (id: string) => peekSession(id)?.stats.requests ?? 0;
    return { forwarded, send, requests, origin, close: async () => { store.cancelAll(); proxy.close(); upstream.close(); await new Promise((r2) => setTimeout(r2, 50)); } };
}

test("qoder subagent: metadata.sub_task=agent_sub_* + x-request-set-id -> own |sub: lane, parent NOT polluted", async () => {
    const h = await harness();
    try {
        // The real wire shape: default main business_type PLUS the subagent
        // marker (worker-runtime 1.1.112); the lane comes from sub_task.
        const body = { model: "fake-a", stream: true, input: [{ type: "message", role: "user", content: "run the tests" }], metadata: { business_type: "agent", sub_task: "agent_sub_explore" } };
        const r = await h.send("qoder-parent", body, { "x-request-set-id": "rs-exec-1" });
        assert.equal(r.status, 200);
        // The subagent rides its OWN |sub: lane keyed by sub_task + request-set-id.
        assert.equal(h.requests("qoder-parent|sub:agent_sub_explore:rs-exec-1"), 1, "the subagent turn rides its own lane through the running proxy");
        // The whole #8974 point: the parent conversation must NOT absorb it.
        assert.equal(h.requests("qoder-parent"), 0, "the parent conversation must not absorb the subagent turn");
    } finally {
        await h.close();
    }
});

test("qoder side task: metadata.business_type -> own |aux: lane, parent NOT polluted", async () => {
    const h = await harness();
    try {
        const body = { model: "fake-a", stream: true, input: [{ type: "message", role: "user", content: "summarize the fetch" }], metadata: { business_type: "webfetch_summary", task_id: "t-1" } };
        const r = await h.send("qoder-side", body, { "x-request-set-id": "rs-side-1" });
        assert.equal(r.status, 200);
        assert.equal(h.requests("qoder-side|aux:qoder-webfetch_summary:t-1"), 1, "the side task rides its own |aux: lane");
        assert.equal(h.requests("qoder-side"), 0, "the parent must not absorb the side task");
    } finally {
        await h.close();
    }
});

test("qoder side task WITHOUT task_id falls back to the type-only |aux: lane", async () => {
    const h = await harness();
    try {
        const body = { model: "fake-a", stream: true, input: [{ type: "message", role: "user", content: "suggest a prompt" }], metadata: { business_type: "prompt_suggestion" } };
        const r = await h.send("qoder-side2", body);
        assert.equal(r.status, 200);
        assert.equal(h.requests("qoder-side2|aux:qoder-prompt_suggestion"), 1, "no task_id -> type-only lane");
        assert.equal(h.requests("qoder-side2"), 0);
    } finally {
        await h.close();
    }
});

test("qoder: two same-type subagents disambiguate by x-request-set-id (the F1 sub-vs-sub bug)", async () => {
    const h = await harness();
    try {
        const bodyA = { model: "fake-a", stream: true, input: [{ type: "message", role: "user", content: "task A" }], metadata: { sub_task: "agent_sub_explore" } };
        const bodyB = { model: "fake-a", stream: true, input: [{ type: "message", role: "user", content: "task B" }], metadata: { sub_task: "agent_sub_explore" } };
        const rA = await h.send("qoder-two", bodyA, { "x-request-set-id": "rs-a" });
        const rB = await h.send("qoder-two", bodyB, { "x-request-set-id": "rs-b" });
        assert.equal(rA.status, 200);
        assert.equal(rB.status, 200);
        // Two concurrent/sequential `explore` subagents under one parent are
        // DISTINCT logical conversations — a type-only key would merge them.
        assert.equal(h.requests("qoder-two|sub:agent_sub_explore:rs-a"), 1, "first explore execution on its own lane");
        assert.equal(h.requests("qoder-two|sub:agent_sub_explore:rs-b"), 1, "second explore execution on its OWN lane (not merged with the first)");
        assert.equal(h.requests("qoder-two"), 0, "the parent is not polluted by either");
    } finally {
        await h.close();
    }
});

test("qoder: without body metadata markers the request rides the parent (legacy path)", async () => {
    const h = await harness();
    try {
        const body = { model: "fake-a", stream: true, input: [{ type: "message", role: "user", content: "hello" }] };
        const r = await h.send("qoder-plain", body, { "x-request-set-id": "rs-x" });
        assert.equal(r.status, 200);
        // No business_type / sub_task -> no sidecar -> the parent lane (the
        // clause keys off the body markers, not merely the header presence).
        assert.equal(h.requests("qoder-plain"), 1, "no metadata markers -> legacy parent lane");
    } finally {
        await h.close();
    }
});
