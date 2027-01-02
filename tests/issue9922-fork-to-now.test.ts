// #9922: after #9740 the plugin-channel fold books no summary carrier row.
// A point fork anchored on the last pre-fold wire message therefore saw
// lastConvRid collapse onto the anchor itself and was misjudged fork-to-now,
// inheriting the post-cut folded block. This suite pins both directions:
//   - a time-stamped historical anchor after a fold is a point cut (pre-fold
//     prefix, no folded block inherited);
//   - a bare-rid live anchor after the same fold is fork-to-now (whole ledger
//     copied verbatim, active folded block inherited).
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
const testRoot = mkdtempSync(join(tmpdir(), "bili-9922-fork-"));
function rmBestEffort(p: string): void {
    try { rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows runner leak is harmless */ }
}
test.after(() => rmBestEffort(testRoot));
process.env.NODE_ENV = "test";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

type Snap = { parentRevision: string; orderHash: string; orderedMessages: Array<{ rawId: string; ref: string | null; identityHash: string }>; orderedRids: number[]; timestamps: Record<string, number> };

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

async function snapshot(origin: string, convId: string): Promise<Snap> {
    const res = await fetch(`${origin}/__bili/plugin/snapshot?conversationId=${convId}`);
    assert.equal(res.status, 200, `snapshot ${convId}: ${res.status}`);
    return (await res.json()) as Snap;
}

async function postFork(origin: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${origin}/__bili/plugin/fork`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

const forkPointFor = (snap: Snap, count: number): { rid: number; time?: number } => {
    const rid = snap.orderedRids[count - 1]!;
    const rawId = snap.orderedMessages[count - 1]?.rawId;
    const time = rawId === undefined ? undefined : snap.timestamps[rawId];
    return time === undefined ? { rid } : { rid, time };
};

async function compressTool(origin: string, convId: string, startRef: string, endRef: string, summary: string, callId: string): Promise<void> {
    const res = await fetch(`${origin}/__bili/plugin/tool`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: convId, tool: "compress", args: { content: [{ startId: startRef, endId: endRef, summary }] }, toolCallId: callId }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `compress ${convId}: ${res.status} ${text.slice(0, 200)}`);
    const body = JSON.parse(text) as { result?: string };
    assert(typeof body.result === "string" && body.result.startsWith("[Compressed "), `compress receipt shape (${JSON.stringify(body).slice(0, 200)})`);
}

const BLOCK_SUMMARY = "issue9922 folded summary: the middle cells were compressed. " + "z".repeat(48);

async function foldParent(h: Awaited<ReturnType<typeof harness>>, convId: string) {
    await turn(h.base, convId, HISTORY);
    await settle(h.store, convId);
    const snapPre = await snapshot(h.origin, convId);
    assert.equal(snapPre.orderedMessages.length, HISTORY.length, "parent books the seeded history");
    await compressTool(h.origin, convId, snapPre.orderedMessages[1]!.ref!, snapPre.orderedMessages[3]!.ref!, BLOCK_SUMMARY, `call-${convId}-b1`);
    await settle(h.store, convId);
    const parentAfter = peekSession(convId)!;
    const foldedBlockIds = parentAfter.state.blocks.filter((b) => b.active).map((b) => b.blockId);
    assert.ok(foldedBlockIds.length >= 1, "the fold booked an active block");
    const snapPost = await snapshot(h.origin, convId);
    assert.ok(snapPost.orderedMessages.length < snapPre.orderedMessages.length, "the fold shrank the wire view");
    return { parentAfter, foldedBlockIds, snapPost };
}

test("#9922: a time-stamped point fork after a fold does NOT inherit the post-cut folded block", async () => {
    const h = await harness([]);
    try {
        const ustore = h.store.egressOpLogStore()!;
        const { foldedBlockIds, snapPost } = await foldParent(h, "p-point");
        const cutAt = snapPost.orderedMessages.length;
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "p-point", childConversationId: "c-point", idempotencyKey: "fork:c-point",
            forkPoint: forkPointFor(snapPost, cutAt),
        });
        assert.equal(status, 201, JSON.stringify(body));
        const inherited = (body.inheritedBlocks as Array<{ id: string; active: boolean }>) ?? [];
        for (const id of foldedBlockIds) {
            assert.ok(!inherited.some((b) => b.id === id), `point-cut child must NOT inherit the post-cut block ${id} (got ${JSON.stringify(inherited)})`);
        }
        const child = peekSession("c-point");
        assert(child, "point-cut child resident");
        assert.equal(child.state.blocks.filter((b) => b.active).length, 0, "point-cut child carries no active folded block");
        const childView = ustore.egressStateView("c-point");
        const parentView = ustore.egressStateView("p-point");
        assert.ok(childView.length > parentView.length, `point-cut child keeps the pre-fold middle cells live (child ${childView.length} > folded parent ${parentView.length})`);
        const childSnap = await snapshot(h.origin, "c-point");
        assert.ok(childSnap.orderedMessages.length > snapPost.orderedMessages.length, `point-cut child serves the pre-fold prefix (child ${childSnap.orderedMessages.length} > parent ${snapPost.orderedMessages.length})`);
    } finally {
        await h.close(h.store);
    }
});

test("#9922: a time-stamped tail fork on an unfolded parent is still fork-to-now (real-client shape)", async () => {
    const h = await harness([]);
    try {
        const ustore = h.store.egressOpLogStore()!;
        await turn(h.base, "p-live", HISTORY);
        await settle(h.store, "p-live");
        const snap = await snapshot(h.origin, "p-live");
        const forkPoint = forkPointFor(snap, snap.orderedMessages.length);
        assert.notEqual(forkPoint.time, undefined, "precondition: the real-client anchor carries a timestamp");
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "p-live", childConversationId: "c-live", idempotencyKey: "fork:c-live",
            forkPoint,
        });
        assert.equal(status, 201, JSON.stringify(body));
        const child = peekSession("c-live");
        assert(child, "fork-to-now child resident");
        assert.deepEqual(ustore.egressStateView("c-live"), ustore.egressStateView("p-live"), "unfolded timestamped tail fork copies the parent flow verbatim");
    } finally {
        await h.close(h.store);
    }
});

test("#9922: a bare-rid live fork after a fold is still fork-to-now (inherits the folded block and whole flow)", async () => {
    const h = await harness([]);
    try {
        const ustore = h.store.egressOpLogStore()!;
        const { foldedBlockIds, snapPost } = await foldParent(h, "p-now");
        const nowRid = Math.max(...snapPost.orderedRids);
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "p-now", childConversationId: "c-now", idempotencyKey: "fork:c-now",
            forkPoint: { rid: nowRid },
        });
        assert.equal(status, 201, JSON.stringify(body));
        const inherited = (body.inheritedBlocks as Array<{ id: string; active: boolean }>) ?? [];
        for (const id of foldedBlockIds) {
            assert.ok(inherited.some((b) => b.id === id && b.active), `fork-to-now child must inherit active block ${id} (got ${JSON.stringify(inherited)})`);
        }
        const child = peekSession("c-now");
        assert(child, "fork-to-now child resident");
        assert.ok(child.state.blocks.filter((b) => b.active).length >= 1, "fork-to-now child carries the active folded block");
        assert.deepEqual(ustore.egressStateView("c-now"), ustore.egressStateView("p-now"), "fork-to-now child flow equals the parent flow verbatim");
    } finally {
        await h.close(h.store);
    }
});
