// #9355: precise fork-point positioning with a rid + timestamp anchor.
//
// The byte-identity fork path (legacy) compares the client's snapshotted
// orderedMessages against the FRESH parent snapshot byte-for-byte. A compaction
// fold between the client's snapshot and its fork POST changes that view, so the
// comparison fails (409 BRANCH_POINT_CONFLICT) or lands the cut in the wrong
// place. The anchor path fixes this: the client sends forkPoint {rid, timestamp}
// (the ledgerSeq + first-observed wall clock of the last prefix message), and
// the server resolves the rid against the fresh snapshot by IDENTITY, verifying
// the timestamp. The cut survives a fold that retagged or shifted positions,
// because it keys on a stable rid rather than a position or a byte run.
//
// forkPointPrevious is the message BEFORE the fork point — a second anchor used
// only when the primary rid was compacted out of the fresh view, so a single
// fold cannot strand the fork point (at most two anchors, per the issue).
//
// These tests drive the real server (egress plane on) end to end: anchor happy
// path, timestamp mismatch, stale anchor, previous-anchor fallback, and the
// legacy byte-identity regression.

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
import { forkOrderHashOf } from "../src/agent/fork-adopt.ts";

const MODEL = "claude-test";
const testRoot = mkdtempSync(join(tmpdir(), "bili-9355-fork-anchor-"));
function rmBestEffort(p: string): void {
    try {
        rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* leaked temp dir on a Windows runner is harmless */
    }
}
test.after(() => rmBestEffort(testRoot));
const SAVED_PLANE = process.env.BILI_ROLLOUT_EGRESS_PLANE;
process.env.NODE_ENV = "test";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

type Snap = { parentRevision: string; orderHash: string; orderedMessages: Array<{ rawId: string; ref: string | null; identityHash: string }> };
type FullSnap = Snap & {
    orderedRids?: number[];
    timestamps?: Record<string, number>;
    messages: Array<{ rawId: string; ref: string | null; role: string; text: string | null; toolName: string | null; toolCallId: string | null; contentType: string | null }>;
};

async function harness(logs: string[]) {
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

const bareText = (t: string | null): string => (t ?? "").replace(/^<acp[^>]*>m\d+<\/acp>\n?/, "");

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

async function snapshotFull(origin: string, convId: string): Promise<FullSnap> {
    const res = await fetch(`${origin}/__bili/plugin/snapshot?conversationId=${convId}`);
    assert.equal(res.status, 200, `snapshot ${convId}: ${res.status}`);
    const snap = (await res.json()) as FullSnap;
    assert(Array.isArray(snap.messages) && snap.messages.length === snap.orderedMessages.length, "per-message rows present");
    return snap;
}

async function postFork(origin: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${origin}/__bili/plugin/fork`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

async function seedParent(base: string, convId: string): Promise<void> {
    await turn(base, convId, HISTORY.slice(0, 3));
    await turn(base, convId, HISTORY.slice(0, 5));
}

// The anchor for the message at index `idx` of the snapshot: its ledgerSeq
// (orderedRids[idx]) and its first-observed wall clock (timestamps[rawId]).
function anchorAt(snap: FullSnap, idx: number): { rid: number; timestamp: number } {
    assert(Array.isArray(snap.orderedRids), "egress snapshot carries orderedRids");
    assert(snap.timestamps !== undefined, "egress snapshot carries timestamps");
    const rid = snap.orderedRids![idx]!;
    const rawId = snap.orderedMessages[idx]!.rawId;
    const timestamp = snap.timestamps![rawId];
    assert.equal(typeof rid, "number", `orderedRids[${idx}] is a number`);
    assert.equal(typeof timestamp, "number", `timestamps[${rawId}] is a number`);
    return { rid, timestamp };
}

test("#9355-T1: anchor mid-history fork — child inherits the fork-point prefix, anchor path resolves by rid", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await seedParent(h.base, "p1");
        await settle(h.store, "p1");
        const snap = await snapshotFull(h.origin, "p1");
        assert.equal(snap.orderedMessages.length, 5, "five-message parent");
        assert.equal(snap.orderedRids!.length, 5, "orderedRids is parallel to orderedMessages");
        const prefix = snap.orderedMessages.slice(0, 3);
        const anchor = anchorAt(snap, 2);
        const { status, body } = await postFork(h.origin, {
            protocolVersion: 2, parentConversationId: "p1", childConversationId: "c1", parentRevision: snap.parentRevision,
            branchPoint: { messageCount: 3, orderHash: forkOrderHashOf(prefix) }, orderedMessages: prefix, idempotencyKey: "fork:c1",
            forkPoint: anchor,
        });
        assert.equal(status, 201, JSON.stringify(body));
        assert.equal((body.branchPoint as { messageCount: number }).messageCount, 3, "anchor cut at the rid's position");
        assert.equal(peekSession("c1")!.metadata.egressAuthority, true, "child inherits the egressAuthority latch");

        // The child is served from its own cut ledger: prefix + its new message.
        const childMsgs = [...HISTORY.slice(0, 3), m("user", 6)];
        await turn(h.base, "c1", childMsgs);
        await settle(h.store, "c1");
        const childTexts = (await snapshotFull(h.origin, "c1")).messages.map((msg) => bareText(msg.text));
        assert.deepEqual(childTexts, [...HISTORY.slice(0, 3).map((msg) => msg.content), m("user", 6).content], "the child serves the fork-point prefix plus its new message");

        // Parent isolation.
        const parentTexts = (await snapshotFull(h.origin, "p1")).messages.map((msg) => bareText(msg.text));
        assert.deepEqual(parentTexts, HISTORY.map((msg) => msg.content), "the parent's conversation is untouched by the child's turns");
    } finally {
        await h.close(h.store);
        if (SAVED_PLANE === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = SAVED_PLANE;
    }
});

test("#9355-T2: anchor timestamp mismatch — the rid resolves but the wall clock does not match → 409", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await seedParent(h.base, "p2");
        await settle(h.store, "p2");
        const snap = await snapshotFull(h.origin, "p2");
        const prefix = snap.orderedMessages.slice(0, 3);
        const anchor = anchorAt(snap, 2);
        const { status, body } = await postFork(h.origin, {
            protocolVersion: 2, parentConversationId: "p2", childConversationId: "c2", parentRevision: snap.parentRevision,
            branchPoint: { messageCount: 3, orderHash: forkOrderHashOf(prefix) }, orderedMessages: prefix, idempotencyKey: "fork:c2",
            forkPoint: { rid: anchor.rid, timestamp: anchor.timestamp + 1 },
        });
        assert.equal(status, 409, JSON.stringify(body));
        assert.equal(body.code, "FORK_POINT_TIMESTAMP_MISMATCH", "a stale wall clock is refused, not guessed");
    } finally {
        await h.close(h.store);
        if (SAVED_PLANE === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = SAVED_PLANE;
    }
});

test("#9355-T3: stale anchor — the rid is not in the parent's current view → 409 FORK_POINT_STALE", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await seedParent(h.base, "p3");
        await settle(h.store, "p3");
        const snap = await snapshotFull(h.origin, "p3");
        const prefix = snap.orderedMessages.slice(0, 3);
        const { status, body } = await postFork(h.origin, {
            protocolVersion: 2, parentConversationId: "p3", childConversationId: "c3", parentRevision: snap.parentRevision,
            branchPoint: { messageCount: 3, orderHash: forkOrderHashOf(prefix) }, orderedMessages: prefix, idempotencyKey: "fork:c3",
            forkPoint: { rid: 987654, timestamp: 1 },
        });
        assert.equal(status, 409, JSON.stringify(body));
        assert.equal(body.code, "FORK_POINT_STALE", "an unknown rid is refused — the client must re-snapshot");
    } finally {
        await h.close(h.store);
        if (SAVED_PLANE === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = SAVED_PLANE;
    }
});

test("#9355-T4: previous-anchor fallback — primary rid compacted away, forkPointPrevious resolves the cut", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await seedParent(h.base, "p4");
        await settle(h.store, "p4");
        const snap = await snapshotFull(h.origin, "p4");
        assert.equal(snap.orderedMessages.length, 5);
        // The client's primary anchor (index 2) is fabricated as compacted-away;
        // the fallback anchor is the message BEFORE it (index 1), which is still
        // live. The server must cut at the fallback's position (2 messages).
        const prefix = snap.orderedMessages.slice(0, 3);
        const fallback = anchorAt(snap, 1);
        const { status, body } = await postFork(h.origin, {
            protocolVersion: 2, parentConversationId: "p4", childConversationId: "c4", parentRevision: snap.parentRevision,
            branchPoint: { messageCount: 3, orderHash: forkOrderHashOf(prefix) }, orderedMessages: prefix, idempotencyKey: "fork:c4",
            forkPoint: { rid: 987654, timestamp: 1 },
            forkPointPrevious: fallback,
        });
        assert.equal(status, 201, JSON.stringify(body));
        assert.equal((body.branchPoint as { messageCount: number }).messageCount, 2, "the cut lands at the fallback anchor's position");

        const childMsgs = [...HISTORY.slice(0, 2), m("user", 6)];
        await turn(h.base, "c4", childMsgs);
        await settle(h.store, "c4");
        const childTexts = (await snapshotFull(h.origin, "c4")).messages.map((msg) => bareText(msg.text));
        assert.deepEqual(childTexts, [...HISTORY.slice(0, 2).map((msg) => msg.content), m("user", 6).content], "the child serves the fallback-anchor prefix plus its new message");
    } finally {
        await h.close(h.store);
        if (SAVED_PLANE === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = SAVED_PLANE;
    }
});

test("#9355-T5: legacy regression — no anchor, the byte-identity path still forks unchanged", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await seedParent(h.base, "p5");
        await settle(h.store, "p5");
        const snap = await snapshotFull(h.origin, "p5");
        const prefix = snap.orderedMessages.slice(0, 3);
        const { status, body } = await postFork(h.origin, {
            protocolVersion: 2, parentConversationId: "p5", childConversationId: "c5", parentRevision: snap.parentRevision,
            branchPoint: { messageCount: 3, orderHash: forkOrderHashOf(prefix) }, orderedMessages: prefix, idempotencyKey: "fork:c5",
        });
        assert.equal(status, 201, JSON.stringify(body));
        assert.equal((body.branchPoint as { messageCount: number }).messageCount, 3, "byte-identity cut at the claimed prefix");
        const childMsgs = [...HISTORY.slice(0, 3), m("user", 6)];
        await turn(h.base, "c5", childMsgs);
        await settle(h.store, "c5");
        const childTexts = (await snapshotFull(h.origin, "c5")).messages.map((msg) => bareText(msg.text));
        assert.deepEqual(childTexts, [...HISTORY.slice(0, 3).map((msg) => msg.content), m("user", 6).content], "the legacy child serves the prefix plus its new message");
    } finally {
        await h.close(h.store);
        if (SAVED_PLANE === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = SAVED_PLANE;
    }
});
