// #9355 review fix: error path coverage for the new fork protocol
// Tests FORK_UNSUPPORTED, CHILD_CONFLICT, PARENT_NOT_FOUND, INVALID_REQUEST,
// and idempotent replay — paths that were covered by the deleted
// plugin-fork.test.ts but lost in the #9355 rewrite.

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest, peekSession } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";
import { setLogCapture } from "../src/logger.ts";

const MODEL = "claude-test";
const testRoot = mkdtempSync(join(tmpdir(), "bili-fork-errors-"));
test.after(() => rmSync(testRoot, { recursive: true, force: true }));
process.env.NODE_ENV = "test";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

async function harness(logs: string[], egressPlane: "0" | "1" = "1") {
    const dir = mkdtempSync(join(testRoot, "run-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    _resetSessionsForTest();
    _resetPluginStateForTest();
    resetToolRingForTest();
    setLogCapture(logs.length === 0 ? (_lvl, m) => logs.push(m) : null);
    const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    _setForTest({});
    let replyN = 0;
    const upstream = http.createServer((req, res) => {
        req.on("data", () => {});
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "chat_test", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: `answer-${++replyN}` }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const addr = upstream.address();
    assert(addr && typeof addr === "object");
    const upstreamUrl = `http://127.0.0.1:${addr.port}`;
    // Set egress plane BEFORE starting the server
    if (egressPlane === "0") {
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    } else {
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    }
    const proxy = await startServer({ port: 0, host: "127.0.0.1", upstream: upstreamUrl, routes: { [upstreamUrl]: { models: { [MODEL]: { context: 400000 } } } }, modelContextLimit: 400000, kernelConfig: defaultConfig(400000), compress: { injectTool: false, injectNudge: false, preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100 }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } } as ProxyOptions);
    await once(proxy, "listening");
    const paddr = proxy.address();
    assert(paddr && typeof paddr === "object");
    return {
        dir,
        store,
        origin: `http://127.0.0.1:${paddr.port}`,
        base: `http://127.0.0.1:${paddr.port}/bili/${upstreamUrl}/v1/chat/completions`,
        close: async (storeToClose: SessionStore) => {
            storeToClose.cancelAll();
            proxy.close();
            proxy.closeIdleConnections?.();
            upstream.close();
            upstream.closeIdleConnections?.();
            await Promise.all([once(proxy, "close"), once(upstream, "close")]);
        },
    };
}

const m = (role: "user" | "assistant", i: number) => ({ role, content: `message-${i} ${"x".repeat(32)}-${i}` });
const HISTORY = [m("user", 1), m("assistant", 2), m("user", 3), m("assistant", 4), m("user", 5)];

async function settle(store: SessionStore, sid: string): Promise<void> {
    const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
    assert.equal(await race(store.afterNextFlush(sid), 10_000), true, "first debounced flush landed");
    assert.equal(await race(store.afterNextFlush(sid), 10_000), true, "second flush settled");
}

async function turn(base: string, convId: string, messages: Array<Record<string, unknown>>): Promise<void> {
    const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": convId },
        body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: false, messages }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `turn ${convId}: ${res.status} ${text.slice(0, 300)}`);
}

async function snapshot(origin: string, convId: string): Promise<{ orderedRids?: number[]; orderedMessages?: Array<{ rawId: string }> }> {
    const res = await fetch(`${origin}/__bili/plugin/snapshot?conversationId=${convId}`);
    assert.equal(res.status, 200, `snapshot ${convId}: ${res.status}`);
    return (await res.json()) as { orderedRids?: number[]; orderedMessages?: Array<{ rawId: string }> };
}

async function postFork(origin: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${origin}/__bili/plugin/fork`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

// FORK_UNSUPPORTED: non-egress parent (egressStateMaxSeq === 0)
test("FORK_UNSUPPORTED: non-egress parent returns 409 FORK_UNSUPPORTED", { timeout: 60_000 }, async () => {
    const logs: string[] = [];
    const h = await harness(logs, "0");  // egress plane OFF
    try {
        await turn(h.base, "parent", HISTORY.slice(0, 3));
        await settle(h.store, "parent");
        const parent = peekSession("parent");
        assert(parent, "parent session resident");
        assert.equal(parent.metadata.egressAuthority, undefined, "egress plane must be OFF");

        const { status, body } = await postFork(h.origin, {
            parentConversationId: "parent",
            childConversationId: "child",
            childModel: MODEL,
            forkPoint: { rid: 1 },
            idempotencyKey: "fork-unsupported-test",
        });
        assert.equal(status, 409, JSON.stringify(body));
        assert.equal(body.code, "FORK_UNSUPPORTED");
        assert.match(body.error as string, /no egress ledger/i);
    } finally {
        delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        await h.close(h.store);
    }
});

// PARENT_NOT_FOUND: fork from a conversation that doesn't exist
test("PARENT_NOT_FOUND: fork from unknown parent returns 404", { timeout: 60_000 }, async () => {
    const logs: string[] = [];
    const h = await harness(logs, "1");  // egress plane ON
    try {
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "nonexistent",
            childConversationId: "child",
            childModel: MODEL,
            forkPoint: { rid: 1 },
            idempotencyKey: "fork-parent-not-found",
        });
        assert.equal(status, 404, JSON.stringify(body));
        assert.equal(body.code, "PARENT_NOT_FOUND");
    } finally {
        await h.close(h.store);
    }
});

// INVALID_REQUEST: malformed forkPoint (missing both rid and time)
test("INVALID_REQUEST: forkPoint missing both rid and time returns 400", { timeout: 60_000 }, async () => {
    const logs: string[] = [];
    const h = await harness(logs, "1");
    try {
        await turn(h.base, "parent", HISTORY.slice(0, 3));
        await settle(h.store, "parent");

        const { status, body } = await postFork(h.origin, {
            parentConversationId: "parent",
            childConversationId: "child",
            childModel: MODEL,
            forkPoint: {},  // empty — no rid, no time
            idempotencyKey: "fork-invalid-request",
        });
        assert.equal(status, 400, JSON.stringify(body));
        assert.equal(body.code, "INVALID_REQUEST");
        assert.match(body.error as string, /forkPoint/i);
    } finally {
        await h.close(h.store);
    }
});

// Idempotent replay: same idempotencyKey returns the original result
test("idempotent replay: same idempotencyKey returns 200 with replayed flag", { timeout: 60_000 }, async () => {
    const logs: string[] = [];
    const h = await harness(logs, "1");
    try {
        await turn(h.base, "parent", HISTORY.slice(0, 3));
        await settle(h.store, "parent");
        const snap = await snapshot(h.origin, "parent");
        const rid = snap.orderedRids![snap.orderedRids!.length - 1]!;

        const first = await postFork(h.origin, {
            parentConversationId: "parent",
            childConversationId: "child-replay",
            childModel: MODEL,
            forkPoint: { rid },
            idempotencyKey: "fork-idempotent-test",
        });
        assert.equal(first.status, 201, JSON.stringify(first.body));

        const second = await postFork(h.origin, {
            parentConversationId: "parent",
            childConversationId: "child-replay",
            childModel: MODEL,
            forkPoint: { rid },
            idempotencyKey: "fork-idempotent-test",  // same key
        });
        assert.equal(second.status, 200, JSON.stringify(second.body));
        assert.equal(second.body.replayed, true, "replay must be flagged");
    } finally {
        await h.close(h.store);
    }
});

// CHILD_CONFLICT: child already exists with different parent
test("CHILD_CONFLICT: child exists with different lineage returns 409", { timeout: 60_000 }, async () => {
    const logs: string[] = [];
    const h = await harness(logs, "1");
    try {
        await turn(h.base, "parent1", HISTORY.slice(0, 3));
        await settle(h.store, "parent1");
        await turn(h.base, "parent2", HISTORY.slice(0, 3));
        await settle(h.store, "parent2");

        const snap1 = await snapshot(h.origin, "parent1");
        const rid1 = snap1.orderedRids![snap1.orderedRids!.length - 1]!;

        // First fork: parent1 → child
        const first = await postFork(h.origin, {
            parentConversationId: "parent1",
            childConversationId: "child-conflict",
            childModel: MODEL,
            forkPoint: { rid: rid1 },
            idempotencyKey: "fork-conflict-1",
        });
        assert.equal(first.status, 201, JSON.stringify(first.body));

        // Second fork: parent2 → same child (different parent, same child id)
        const snap2 = await snapshot(h.origin, "parent2");
        const rid2 = snap2.orderedRids![snap2.orderedRids!.length - 1]!;
        const second = await postFork(h.origin, {
            parentConversationId: "parent2",
            childConversationId: "child-conflict",
            childModel: MODEL,
            forkPoint: { rid: rid2 },
            idempotencyKey: "fork-conflict-2",  // different key
        });
        assert.equal(second.status, 409, JSON.stringify(second.body));
        assert.equal(second.body.code, "CHILD_CONFLICT");
    } finally {
        await h.close(h.store);
    }
});

// Replay conflict: same idempotencyKey + same child id but a DIFFERENT payload
// → the stored receipt's requestHash differs → 409 CHILD_CONFLICT (the else
// branch of replay() in handlePluginFork — the sibling of the 200-replay test).
test("CHILD_CONFLICT: same idempotencyKey with different payload returns 409", { timeout: 60_000 }, async () => {
    const logs: string[] = [];
    const h = await harness(logs, "1");
    try {
        await turn(h.base, "parent", HISTORY.slice(0, 3));
        await settle(h.store, "parent");
        const snap = await snapshot(h.origin, "parent");
        const rid = snap.orderedRids![snap.orderedRids!.length - 1]!;

        const first = await postFork(h.origin, {
            parentConversationId: "parent",
            childConversationId: "child-replay-conflict",
            childModel: MODEL,
            forkPoint: { rid },
            idempotencyKey: "fork-replay-conflict",
        });
        assert.equal(first.status, 201, JSON.stringify(first.body));

        // Same key + same child id, but a different forkPoint → requestHash differs
        const second = await postFork(h.origin, {
            parentConversationId: "parent",
            childConversationId: "child-replay-conflict",
            childModel: MODEL,
            forkPoint: { rid: 1 },
            idempotencyKey: "fork-replay-conflict",
        });
        assert.equal(second.status, 409, JSON.stringify(second.body));
        assert.equal(second.body.code, "CHILD_CONFLICT");
    } finally {
        await h.close(h.store);
    }
});
