// #9658: eg-mode fork = copy the oplog + load through the MAIN session load
// path. The retired fork route hand-built the child's block/refs/latch state
// from a rawIds match against the parent's in-memory view; a block whose
// covering range had been FOLDED (its rows physically retired from the wire
// view by a compress) no longer matched rawIds, so the whole block was judged
// "not part of the parent" and dropped — the child inherited no compression
// state (#629/#2620 "fork inherits the compressed state" broken; scenario B
// "child must inherit active block b1 (got [])").
//
// This suite pins the fix end to end (real server, real upstream stub,
// unified=full + egressPlane on): a forked child inherits the parent's
// FOLDED (active) compression block verbatim from the copied op-log ledger,
// its state comes from the same load path a restarted main session uses
// (loadAsync -> viewFor -> egress overlay + session_ext constants), and a
// fresh DB load of the child reproduces the resident child's state exactly.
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
const testRoot = mkdtempSync(join(tmpdir(), "bili-9658-fork-"));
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

async function compressTool(origin: string, convId: string, startRef: string, endRef: string, summary: string, callId?: string): Promise<string> {
    const res = await fetch(`${origin}/__bili/plugin/tool`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: convId, tool: "compress", args: { content: [{ startId: startRef, endId: endRef, summary }] }, ...(callId !== undefined ? { toolCallId: callId } : {}) }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `compress ${convId}: ${res.status} ${text.slice(0, 200)}`);
    const body = JSON.parse(text) as { result?: string; code?: string };
    assert(typeof body.result === "string" && body.result.startsWith("[Compressed "), `compress receipt shape (${JSON.stringify(body).slice(0, 200)})`);
    return body.result;
}

const BLOCK_SUMMARY = "issue9658 folded summary: the middle cells were compressed. " + "z".repeat(48);

test("#9658: a forked child inherits the parent's FOLDED (active) compression block from the copied op-log", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        // ONE turn books the whole history via bootstrap; the plane arms the
        // session (egressAuthority latches) and the flow holds the I rows.
        await turn(h.base, "p1", HISTORY);
        await settle(h.store, "p1");
        const parent = peekSession("p1");
        assert(parent, "parent session resident");
        assert.equal(parent.metadata.egressAuthority, true, "egress plane armed after the bootstrap turn");
        const ustore = h.store.egressOpLogStore();
        assert(ustore, "unified egress op-log store present");

        // Fold the middle cells through the real tool channel — the fold books
        // the summary carrier I + the covered cells' D-run into the parent flow
        // AND the eg block ledger, atomically.
        const snapPre = await snapshot(h.origin, "p1");
        assert.equal(snapPre.orderedMessages.length, HISTORY.length, `parent books the seeded history (got ${snapPre.orderedMessages.length})`);
        const startRef = snapPre.orderedMessages[1]!.ref!;
        const endRef = snapPre.orderedMessages[3]!.ref!;
        await compressTool(h.origin, "p1", startRef, endRef, BLOCK_SUMMARY, "call-p1-b1");
        await settle(h.store, "p1");

        const parentAfter = peekSession("p1")!;
        const parentBlocks = parentAfter.state.blocks;
        assert.ok(parentBlocks.length >= 1, `parent has a folded block after compress (got ${parentBlocks.length})`);
        const parentActive = parentBlocks.filter((b) => b.active);
        assert.ok(parentActive.length >= 1, "the folded block is active");
        const parentBlockIds = parentActive.map((b) => b.blockId);

        // The fold retired the covered cells from the wire view — the exact
        // condition the retired rawIds match choked on.
        const snapPost = await snapshot(h.origin, "p1");
        assert.ok(snapPost.orderedMessages.length < snapPre.orderedMessages.length, `the fold shrank the wire view (${snapPre.orderedMessages.length} -> ${snapPost.orderedMessages.length})`);

        // Fork-to-now: the child copies the parent's whole op-log and loads
        // through the main session load path. Fork at the HIGHEST rid in the
        // post-fold ledger (the fold carrier) — that resolves to op_seq >= flowMax,
        // so the route treats it as fork-to-now and copies the WHOLE ledger. Forking
        // at the last wire-order rid would resolve to a PRE-fold op_seq (historical
        // point cut) and correctly NOT inherit the block.
        const nowRid = Math.max(...snapPost.orderedRids);
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "p1", childConversationId: "c1", idempotencyKey: "fork:c1",
            forkPoint: { rid: nowRid },
        });
        assert.equal(status, 201, JSON.stringify(body));
        assert.equal(body.status, "exact", "ledger fork reports exact (no crossing concept)");

        // THE issue assertion: the child inherits the parent's ACTIVE folded
        // block (the retired rawIds match dropped it because the covering rows
        // were no longer in the wire view).
        const inherited = (body.inheritedBlocks as Array<{ id: string; active: boolean }>) ?? [];
        for (const id of parentBlockIds) {
            assert.ok(inherited.some((b) => b.id === id && b.active), `child must inherit active block ${id} (got ${JSON.stringify(inherited)})`);
        }

        // The resident child carries the inherited block + its contents.
        const child = peekSession("c1");
        assert(child, "child session resident after fork");
        const childBlocks = child.state.blocks.filter((b) => b.active).map((b) => b.blockId);
        for (const id of parentBlockIds) {
            assert.ok(childBlocks.includes(id), `resident child state has active block ${id} (got ${JSON.stringify(childBlocks)})`);
        }
        // blockContents[blockId].full carries the ORIGINAL covered content
        // (retained for decompress, #395) — NOT the summary. The fold summary
        // lives on the block object (state.blocks[].summary) and in the ledger
        // snapshot's summaryText. Assert both the decompress capability
        // (blockContents present) and summary fidelity (copy-on-fork).
        assert.ok(child.blockContents.size >= 1, `child blockContents populated (got ${child.blockContents.size})`);
        for (const id of parentBlockIds) {
            assert.ok(child.blockContents.has(id), `child carries blockContents for ${id} (decompress capability, #395)`);
            const childBlk: (typeof parentBlocks)[number] | undefined = child.state.blocks.find((b) => b.blockId === id);
            const parentBlk: (typeof parentBlocks)[number] | undefined = parentBlocks.find((b) => b.blockId === id);
            assert.ok(childBlk && parentBlk, `both parent and child have block ${id}`);
            assert.equal(parentBlk!.summary, BLOCK_SUMMARY, `parent block ${id} carries the fold summary (sanity)`);
            assert.equal(childBlk!.summary, BLOCK_SUMMARY, `child block ${id} carries the fold summary (copy-on-fork fidelity)`);
        }

        // RESTART EQUIVALENCE: a fresh DB load of the child (the main load
        // path, bypassing the resident map) reproduces the inherited block —
        // fork state is durable and derived from the same ledger a restarted
        // main session reads, not from a hand-built in-memory object.
        const reloaded = await h.store.loadAsync("c1");
        assert(reloaded, "child reloads from the store (main load path)");
        const reloadedActive = reloaded.state.blocks.filter((b) => b.active).map((b) => b.blockId);
        for (const id of parentBlockIds) {
            assert.ok(reloadedActive.includes(id), `reloaded child must still carry active block ${id} (got ${JSON.stringify(reloadedActive)})`);
        }

        // #9438/#9658: the bounded session constants (compression stats /
        // terminalStreak) ride the birth ingest's session_ext row
        // (serializeKstateConstants -> applyKstateConstants), so a COLD-LOADED
        // child restores the parent's compression bookkeeping verbatim instead
        // of resetting it — fork fully equals the parent. refLedgerAligned
        // rides the same row via the guarded seed above; in this scenario the
        // parent has not yet tripped the restamp latch, so stats/terminalStreak
        // are the observable carriers of the mechanism.
        assert.deepEqual(
            reloaded.state.stats,
            parentAfter.state.stats,
            `cold-loaded child must inherit the parent's compression stats (got ${JSON.stringify(reloaded.state.stats)} want ${JSON.stringify(parentAfter.state.stats)})`,
        );
        assert.equal(
            reloaded.state.terminalStreak,
            parentAfter.state.terminalStreak,
            `cold-loaded child must inherit the parent's terminalStreak (got ${reloaded.state.terminalStreak} want ${parentAfter.state.terminalStreak})`,
        );

        // The child's flow IS the parent's flow verbatim (whole-table copy).
        assert.deepEqual(ustore.egressStateView("c1"), ustore.egressStateView("p1"), "child flow equals the parent flow verbatim");

        // Parent isolation: the parent's fold is untouched by the fork.
        const parentStill = peekSession("p1")!;
        assert.deepEqual(parentStill.state.blocks.map((b) => b.blockId), parentBlocks.map((b) => b.blockId), "parent blocks untouched by the fork");
    } finally {
        await h.close(h.store);
    }
});

test("#9658: a mid-history (point-cut) fork cut BEFORE the fold gets the pre-fold prefix and does NOT inherit the folded block", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await turn(h.base, "p2", HISTORY);
        await settle(h.store, "p2");
        const ustore = h.store.egressOpLogStore()!;

        // Fold the middle cells (r2-r4 -> b1). The fold books the summary carrier
        // I + the covered cells' D-run into the parent flow AND the eg block
        // ledger, atomically.
        const snapPre = await snapshot(h.origin, "p2");
        await compressTool(h.origin, "p2", snapPre.orderedMessages[1]!.ref!, snapPre.orderedMessages[3]!.ref!, BLOCK_SUMMARY, "call-p2-b1");
        await settle(h.store, "p2");
        const parentAfter = peekSession("p2")!;
        const foldedBlockIds = parentAfter.state.blocks.filter((b) => b.active).map((b) => b.blockId);
        assert.ok(foldedBlockIds.length >= 1, "the fold booked an active block");

        const parentSnapPost = await snapshot(h.origin, "p2");
        // Cut at the LAST wire message (r5). The fold carrier got a NEWER rid than
        // the last wire message, so lastConvRid (the carrier rid) > r5's rid — this
        // is a GENUINE point cut (forkOpSeq < flowMax AND rid < lastConvRid), NOT
        // fork-to-now. The fold was booked AFTER r5, so it is OUTSIDE the cut
        // prefix: the child must inherit the pre-fold prefix (middle cells LIVE) and
        // must NOT inherit the folded block. (This is the path the old hand-built
        // seed got wrong — it fabricated the post-cut block into the child.)
        const cutAt = parentSnapPost.orderedMessages.length;
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "p2", childConversationId: "c2", idempotencyKey: "fork:c2",
            forkPoint: forkPointFor(parentSnapPost, cutAt),
        });
        assert.equal(status, 201, JSON.stringify(body));

        // The child must NOT inherit the post-cut folded block (the ledger prefix
        // predates the fold; adoption is the sole state source, no hand-built seed).
        const inherited = (body.inheritedBlocks as Array<{ id: string; active: boolean }>) ?? [];
        for (const id of foldedBlockIds) {
            assert.ok(!inherited.some((b) => b.id === id), `point-cut child must NOT inherit the post-cut block ${id} (got ${JSON.stringify(inherited)})`);
        }
        const child = peekSession("c2");
        assert(child, "point-cut child resident");
        assert.equal(child.metadata.egressAuthority, true, "point-cut child inherits the egressAuthority latch");
        assert.equal(child.state.blocks.filter((b) => b.active).length, 0, "point-cut child carries no active folded block (the fold postdates the cut)");

        // The child's flow is the PREFIX: the middle cells stay LIVE (unfolded), so
        // the child holds MORE conversation rows than the folded parent.
        const childView = ustore.egressStateView("c2");
        const parentView = ustore.egressStateView("p2");
        assert.ok(childView.length > parentView.length, `point-cut child keeps the pre-fold middle cells live (child ${childView.length} > folded parent ${parentView.length})`);
        const childSnap = await snapshot(h.origin, "c2");
        assert.ok(childSnap.orderedMessages.length > parentSnapPost.orderedMessages.length, `point-cut child serves the pre-fold prefix (child ${childSnap.orderedMessages.length} > parent ${parentSnapPost.orderedMessages.length})`);
    } finally {
        await h.close(h.store);
    }
});
