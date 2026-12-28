// #9676: fork receipt crash window — the child row is committed (ledger copy
// + birth ingest carrying the forkPending marker) but the process dies (or
// postClone throws) BEFORE the receipt is written through setSessionMetadata.
// Pre-#9676 that window was permanent: the row was durable without a receipt,
// recoverCompletedFork found nothing to recover, resolveForkConversation found
// no receipt, and every retry answered 409 CHILD_CONFLICT — the child id was
// poisoned and manual DB cleanup the only way out (#9658 introduced the
// commit-then-receipt order; the old flow wrote the receipt atomically with
// the birth ingest and had no window).
//
// The fix makes the state self-describing: the birth ingest carries a
// forkPending marker, and a retry re-drives the receipt from the state the
// child ACTUALLY serves (its cold ledger load), retires the marker, persists
// the receipt through the same sink, and lets the normal replay answer 200.
//
// These tests pin the window end to end (real server, real upstream stub,
// unified=full + egressPlane on): the crash is simulated by failing the
// adoption hook's main-load-path read EXACTLY ONCE after the row exists —
// the same shape as a process death between the row commit and the receipt
// write — and every scenario (fork-to-now, point-cut, point-cut straddle,
// payload mismatch, clean-path no-residue) is asserted.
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
const testRoot = mkdtempSync(join(tmpdir(), "bili-9676-fork-"));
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

/** Like turn(), but returns the response instead of asserting 200 — for
 *  asserting WHAT a (deliberately rejected) wire turn comes back as. */
async function rawTurn(base: string, convId: string, messages: Array<Record<string, unknown>>): Promise<{ status: number; body: unknown }> {
    const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": convId },
        body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: false, messages }),
    });
    const text = await res.text();
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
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

const BLOCK_SUMMARY = "issue9676 folded summary: the middle cells were compressed. " + "z".repeat(48);

type ChildMeta = { forkPending?: { requestHash?: unknown; forkOpSeq?: unknown; forkToNow?: unknown }; publicForkReceipt?: { requestHash?: unknown; response?: Record<string, unknown> } };

// #9676: simulate the crash window — the adoption hook's main-load-path read
// fails EXACTLY ONCE and only while the child row EXISTS. The replay-phase
// read happens before createForkAsync commits anything (row absent, null
// either way) and must not burn the fault; the adoption read after the row
// commit consumes it and fails like a process death between the commit and
// the receipt write.
function armCrashAtAdoption(store: SessionStore, childId: string): void {
    const origLoad = store.loadAsync.bind(store);
    let armed = true;
    store.loadAsync = async (id: string, meta?: { protocol?: string; upstreamOrigin?: string }) => {
        const v = await origLoad(id, meta);
        if (armed && id === childId && v !== null) { armed = false; return null; }
        return v;
    };
}

const readMeta = (s: { metadata: Record<string, unknown> } | null): ChildMeta => (s?.metadata ?? {}) as ChildMeta;

test("#9676: fork-to-now crash in the commit/receipt window self-heals on retry (200 replayed, marker retired, receipt durable)", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await turn(h.base, "p1", HISTORY);
        await settle(h.store, "p1");
        const parent = peekSession("p1");
        assert(parent, "parent session resident");
        assert.equal(parent.metadata.egressAuthority, true, "egress plane armed after the bootstrap turn");

        // Fold the middle cells, then fork-to-now at the post-fold carrier rid.
        const snapPre = await snapshot(h.origin, "p1");
        assert.equal(snapPre.orderedMessages.length, HISTORY.length, `parent books the seeded history (got ${snapPre.orderedMessages.length})`);
        await compressTool(h.origin, "p1", snapPre.orderedMessages[1]!.ref!, snapPre.orderedMessages[3]!.ref!, BLOCK_SUMMARY, "call-p1-b1");
        await settle(h.store, "p1");
        const parentAfter = peekSession("p1")!;
        const parentBlockIds = parentAfter.state.blocks.filter((b) => b.active).map((b) => b.blockId);
        assert.ok(parentBlockIds.length >= 1, "the fold booked an active block");
        const snapPost = await snapshot(h.origin, "p1");
        const nowRid = Math.max(...snapPost.orderedRids);
        const forkBody = { parentConversationId: "p1", childConversationId: "c1", idempotencyKey: "fork:c1", forkPoint: { rid: nowRid } };

        // THE CRASH: the row commits (with the birth marker), the adoption
        // read fails once — the process dies in the commit/receipt window.
        armCrashAtAdoption(h.store, "c1");
        const crashed = await postFork(h.origin, forkBody);
        assert.equal(crashed.status, 503, JSON.stringify(crashed.body));
        assert.equal(crashed.body.code, "FORK_FAILED");

        // Durable child WITHOUT a receipt but carrying the birth marker.
        const row = await h.store.loadAsync("c1");
        assert(row, "the child row is durable after the crash");
        const crashedMeta = readMeta(row);
        assert(typeof crashedMeta.forkPending === "object" && crashedMeta.forkPending !== null, `row carries the forkPending marker (got ${JSON.stringify(crashedMeta.forkPending)})`);
        assert.equal(typeof crashedMeta.forkPending!.requestHash, "string");
        assert.equal(crashedMeta.forkPending!.forkToNow, true);
        assert.equal(typeof crashedMeta.forkPending!.forkOpSeq, "number");
        assert.equal(crashedMeta.publicForkReceipt, undefined, "no receipt survived the crash — this is the #9676 window");
        assert.equal(logs.some((l) => l.includes("re-drove a pending fork receipt")), false, "no re-drive before the retry");

        // THE RETRY: the replay re-drives the receipt from the cold ledger
        // state and answers 200 replayed instead of the permanent 409.
        const healed = await postFork(h.origin, forkBody);
        assert.equal(healed.status, 200, JSON.stringify(healed.body));
        assert.equal(healed.body.replayed, true);
        assert.equal(healed.body.ok, true);
        assert.equal(healed.body.status, "exact");
        assert.equal(healed.body.sessionId, "c1");
        assert.equal(healed.body.childConversationId, "c1");
        const inherited = (healed.body.inheritedBlocks as Array<{ id: string; active: boolean }>) ?? [];
        for (const id of parentBlockIds) {
            assert.ok(inherited.some((b) => b.id === id && b.active), `re-driven receipt must report the inherited active block ${id} (got ${JSON.stringify(inherited)})`);
        }
        assert.ok(logs.some((l) => l.includes("re-drove a pending fork receipt")), "the re-drive logged");

        // The receipt is durable and the marker retired — a restart reads the
        // healed row through the main load path.
        const reloaded = await h.store.loadAsync("c1");
        assert(reloaded, "child reloads after healing");
        const healedMeta = readMeta(reloaded);
        assert.equal(healedMeta.forkPending, undefined, "the marker is retired once the receipt lands");
        assert.equal(typeof healedMeta.publicForkReceipt?.requestHash, "string");
        assert.equal(healedMeta.publicForkReceipt?.response?.ok, true);
        assert.equal(healedMeta.publicForkReceipt?.response?.replayed, false);
        assert.equal(healedMeta.publicForkReceipt?.response?.sessionId, "c1");
        const reloadedActive = reloaded.state.blocks.filter((b) => b.active).map((b) => b.blockId);
        for (const id of parentBlockIds) {
            assert.ok(reloadedActive.includes(id), `reloaded child must still carry active block ${id} (got ${JSON.stringify(reloadedActive)})`);
        }
        // The healed child serves: the snapshot endpoint re-derives through
        // forkSnapshot on the resolved (cold) child.
        await snapshot(h.origin, "c1");
        // Routing equivalence (review A): the healed child resolves exactly
        // like a cleanly-forked one. Both meet the SAME #9633 wire-anchor
        // contract on a second turn — the stub client holds no think-channel
        // <bili-anchor>, so a full-history resend is a bootstrap hit against a
        // non-empty ledger. The assertion is the EQUIVALENCE: the request
        // reaches each child's egress ledger (resolution + routing survived
        // healing); the loud rejection is the egress plane's client protocol
        // (#9633/#9471), identical for clean and healed children.
        const clean = await postFork(h.origin, { parentConversationId: "p1", childConversationId: "c2", idempotencyKey: "fork:c2", forkPoint: { rid: nowRid } });
        assert.equal(clean.status, 201, JSON.stringify(clean.body));
        const healedTurn = await rawTurn(h.base, "c1", [...HISTORY, m("user", 6)]);
        const cleanTurn = await rawTurn(h.base, "c2", [...HISTORY, m("user", 6)]);
        assert.equal(healedTurn.status, cleanTurn.status, "healed and clean children route identically");
        assert.equal(healedTurn.status, 500);
        assert.equal((healedTurn.body as { error?: { type?: string } })?.error?.type, "egress_incremental_failed", "the request reached the child's egress ledger (#9633 contract, not a routing failure)");
        // And the parent is untouched by the whole episode.
        assert.deepEqual(peekSession("p1")!.state.blocks.map((b) => b.blockId), parentAfter.state.blocks.map((b) => b.blockId), "parent blocks untouched");
    } finally {
        await h.close(h.store);
    }
});

test("#9676: point-cut crash retry re-drives an exact receipt (no folded block inherited)", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await turn(h.base, "p2", HISTORY);
        await settle(h.store, "p2");
        const snapPre = await snapshot(h.origin, "p2");
        await compressTool(h.origin, "p2", snapPre.orderedMessages[1]!.ref!, snapPre.orderedMessages[3]!.ref!, BLOCK_SUMMARY, "call-p2-b1");
        await settle(h.store, "p2");
        const parentAfter = peekSession("p2")!;
        const foldedBlockIds = parentAfter.state.blocks.filter((b) => b.active).map((b) => b.blockId);
        assert.ok(foldedBlockIds.length >= 1, "the fold booked an active block");
        // Cut at the LAST post-fold wire message (r5): the fold carrier got a
        // newer rid, so this is a genuine point cut (forkOpSeq < flowMax) and
        // the fold postdates the cut — the child's world is the pre-fold prefix.
        const snapPost = await snapshot(h.origin, "p2");
        const cutAt = snapPost.orderedMessages.length;
        const forkBody = { parentConversationId: "p2", childConversationId: "c2", idempotencyKey: "fork:c2", forkPoint: forkPointFor(snapPost, cutAt) };

        armCrashAtAdoption(h.store, "c2");
        const crashed = await postFork(h.origin, forkBody);
        assert.equal(crashed.status, 503, JSON.stringify(crashed.body));
        const row = await h.store.loadAsync("c2");
        assert(row, "the child row is durable after the crash");
        const crashedMeta = readMeta(row);
        assert.equal(crashedMeta.forkPending?.forkToNow, false, "the marker records a point cut");
        assert.equal(crashedMeta.publicForkReceipt, undefined);

        const healed = await postFork(h.origin, forkBody);
        assert.equal(healed.status, 200, JSON.stringify(healed.body));
        assert.equal(healed.body.replayed, true);
        assert.equal(healed.body.ok, true);
        assert.equal(healed.body.status, "exact", "the fold postdates the cut: nothing crosses it");
        const inherited = (healed.body.inheritedBlocks as Array<{ id: string }>) ?? [];
        for (const id of foldedBlockIds) {
            assert.ok(!inherited.some((b) => b.id === id), `point-cut child must NOT inherit the post-cut block ${id} (got ${JSON.stringify(inherited)})`);
        }
        const reloaded = await h.store.loadAsync("c2");
        assert(reloaded, "child reloads after healing");
        const healedMeta = readMeta(reloaded);
        assert.equal(healedMeta.forkPending, undefined, "the marker is retired");
        assert.equal(healedMeta.publicForkReceipt?.response?.ok, true);
        assert.equal(reloaded.state.blocks.filter((b) => b.active).length, 0, "point-cut child carries no active folded block (the fold postdates the cut)");
    } finally {
        await h.close(h.store);
    }
});

test("#9676: point-cut straddle crash retry re-drives an expanded receipt (crossing block reported)", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await turn(h.base, "p3", HISTORY);
        await settle(h.store, "p3");
        const snapPre = await snapshot(h.origin, "p3");
        // Fold r2-r4 — the block STRADDLES a cut at r3: r2,r3 land inside the
        // child's future world, r4 outside (the #9526 construction).
        await compressTool(h.origin, "p3", snapPre.orderedMessages[1]!.ref!, snapPre.orderedMessages[3]!.ref!, BLOCK_SUMMARY, "call-p3-b1");
        await settle(h.store, "p3");
        const parentAfter = peekSession("p3")!;
        const foldedBlockIds = parentAfter.state.blocks.filter((b) => b.active).map((b) => b.blockId);
        assert.ok(foldedBlockIds.length >= 1, "the fold booked an active block");
        // Point cut at r3 using the PRE-fold snapshot (the rid survives the
        // fold as a ledger op — the cut resolves against the op log).
        const forkBody = { parentConversationId: "p3", childConversationId: "c3", idempotencyKey: "fork:c3", forkPoint: forkPointFor(snapPre, 3) };

        armCrashAtAdoption(h.store, "c3");
        const crashed = await postFork(h.origin, forkBody);
        assert.equal(crashed.status, 503, JSON.stringify(crashed.body));
        const row = await h.store.loadAsync("c3");
        assert(row, "the child row is durable after the crash");
        assert.equal(readMeta(row).forkPending?.forkToNow, false, "the marker records a point cut");

        const healed = await postFork(h.origin, forkBody);
        assert.equal(healed.status, 200, JSON.stringify(healed.body));
        assert.equal(healed.body.replayed, true);
        assert.equal(healed.body.ok, true);
        assert.equal(healed.body.status, "expanded", `a block straddling the cut must mark the re-driven fork expanded (got ${String(healed.body.status)})`);
        const expanded = (healed.body.expandedBlocks as string[]) ?? [];
        for (const id of foldedBlockIds) {
            assert.ok(expanded.includes(id), `the straddling block ${id} must be reported as expanded (got ${JSON.stringify(expanded)})`);
        }
        const inherited = (healed.body.inheritedBlocks as Array<{ id: string }>) ?? [];
        assert.equal(inherited.length, 0, `no block may be inherited when its coverage crosses the cut (got ${JSON.stringify(inherited)})`);
        const reloaded = await h.store.loadAsync("c3");
        assert(reloaded, "child reloads after healing");
        const healedMeta = readMeta(reloaded);
        assert.equal(healedMeta.forkPending, undefined, "the marker is retired");
        assert.equal(healedMeta.publicForkReceipt?.response?.ok, true);
        assert.equal(reloaded.state.blocks.filter((b) => b.active).length, 0, "the straddling block does not ride the child");
    } finally {
        await h.close(h.store);
    }
});

test("#9676: a payload-mismatched retry is NOT re-driven (409 stands), the original payload still heals", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await turn(h.base, "p4", HISTORY);
        await settle(h.store, "p4");
        const snap = await snapshot(h.origin, "p4");
        const nowRid = Math.max(...snap.orderedRids);
        const forkBody = { parentConversationId: "p4", childConversationId: "c4", idempotencyKey: "fork:c4", forkPoint: { rid: nowRid } };

        armCrashAtAdoption(h.store, "c4");
        const crashed = await postFork(h.origin, forkBody);
        assert.equal(crashed.status, 503, JSON.stringify(crashed.body));

        // A DIFFERENT payload for the same child id: the marker carries the
        // original requestHash, so the re-drive must refuse — the documented
        // 409 CHILD_CONFLICT contract stands.
        const mismatched = await postFork(h.origin, { ...forkBody, forkPoint: { rid: snap.orderedRids[1]! } });
        assert.equal(mismatched.status, 409, JSON.stringify(mismatched.body));
        assert.equal(mismatched.body.code, "CHILD_CONFLICT");
        const row = await h.store.loadAsync("c4");
        assert(row);
        assert(typeof readMeta(row).forkPending === "object", "the mismatched retry leaves the marker in place for the original payload");
        assert.equal(readMeta(row).publicForkReceipt, undefined);

        // The ORIGINAL payload still heals — the mismatch did not burn anything.
        const healed = await postFork(h.origin, forkBody);
        assert.equal(healed.status, 200, JSON.stringify(healed.body));
        assert.equal(healed.body.replayed, true);
        const reloaded = await h.store.loadAsync("c4");
        assert(reloaded);
        assert.equal(readMeta(reloaded).forkPending, undefined);
        assert.equal(readMeta(reloaded).publicForkReceipt?.response?.ok, true);
    } finally {
        await h.close(h.store);
    }
});

test("#9676: the clean fork path leaves no marker residue (receipt without pending)", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await turn(h.base, "p5", HISTORY);
        await settle(h.store, "p5");
        const snap = await snapshot(h.origin, "p5");
        const nowRid = Math.max(...snap.orderedRids);
        const { status, body } = await postFork(h.origin, { parentConversationId: "p5", childConversationId: "c5", idempotencyKey: "fork:c5", forkPoint: { rid: nowRid } });
        assert.equal(status, 201, JSON.stringify(body));
        assert.equal(body.status, "exact");
        // The resident child and the durable row both carry the receipt and
        // NO marker — the marker is retired the moment the receipt lands.
        const resident = peekSession("c5");
        assert(resident, "child resident");
        assert.equal(readMeta(resident).forkPending, undefined, "resident child carries no marker residue");
        assert.equal(typeof readMeta(resident).publicForkReceipt?.requestHash, "string");
        const reloaded = await h.store.loadAsync("c5");
        assert(reloaded, "child reloads");
        assert.equal(readMeta(reloaded).forkPending, undefined, "durable row carries no marker residue");
        assert.equal(typeof readMeta(reloaded).publicForkReceipt?.requestHash, "string");
        assert.equal(readMeta(reloaded).publicForkReceipt?.response?.ok, true);
        assert.equal(logs.some((l) => l.includes("re-drove a pending fork receipt")), false, "a clean fork never re-drives");
    } finally {
        await h.close(h.store);
    }
});

test("#9676: a re-drive whose writes land nowhere keeps the 409 — no in-memory receipt leak", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await turn(h.base, "p6", HISTORY);
        await settle(h.store, "p6");
        const snap = await snapshot(h.origin, "p6");
        const nowRid = Math.max(...snap.orderedRids);
        const forkBody = { parentConversationId: "p6", childConversationId: "c6", idempotencyKey: "fork:c6", forkPoint: { rid: nowRid } };

        armCrashAtAdoption(h.store, "c6");
        const crashed = await postFork(h.origin, forkBody);
        assert.equal(crashed.status, 503, JSON.stringify(crashed.body));

        // BOTH persistence sinks fail for the child: the re-drive must not
        // answer 200 from an in-memory receipt it could not persist
        // ("200 ⇒ persisted"), and the marker must survive for the next try.
        // Two failure shapes: the sinks THROW (corrupt-DB shape — the inner
        // catch restores memory and the outer catch keeps the 409) and the
        // sinks return false (write-rejected shape).
        const storeAny = h.store as unknown as {
            writeSessionMetadata: (id: string, metadata: Record<string, unknown>) => boolean;
            flushSync: (session: { id: string }) => boolean;
        };
        const origWSM = storeAny.writeSessionMetadata;
        const origFlush = storeAny.flushSync;
        let mode: "throw" | "false" | "off" = "throw";
        storeAny.writeSessionMetadata = (id, metadata) => {
            if (mode === "off" || id !== "c6") return origWSM.call(h.store, id, metadata);
            if (mode === "throw") throw new Error("injected sink failure");
            return false;
        };
        storeAny.flushSync = (session) => {
            if (mode === "off" || session?.id !== "c6") return origFlush.call(h.store, session);
            if (mode === "throw") throw new Error("injected sink failure");
            return false;
        };
        try {
            // Phase 1 — throwing sinks: memory is restored, the 409 stands,
            // and no in-memory receipt leaks into a later answer.
            const thrown = await postFork(h.origin, forkBody);
            assert.equal(thrown.status, 409, JSON.stringify(thrown.body));
            assert.equal(thrown.body.code, "CHILD_CONFLICT");
            const rowAfterThrow = await h.store.loadAsync("c6");
            assert(rowAfterThrow, "the child row is still durable");
            assert(typeof readMeta(rowAfterThrow).forkPending === "object", "the marker survives a throwing sink");
            assert.equal(readMeta(rowAfterThrow).publicForkReceipt, undefined, "nothing persisted, nothing answered");

            // Phase 2 — sinks returning false: same contract, and a failed
            // re-drive must not log success.
            mode = "false";
            const blocked = await postFork(h.origin, forkBody);
            assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
            assert.equal(blocked.body.code, "CHILD_CONFLICT");
            const row = await h.store.loadAsync("c6");
            assert(row, "the child row is still durable");
            assert(typeof readMeta(row).forkPending === "object", "the marker survives the failed re-drive");
            assert.equal(readMeta(row).publicForkReceipt, undefined, "nothing persisted, nothing answered");
            assert.equal(logs.some((l) => l.includes("re-drove a pending fork receipt")), false, "a failed re-drive logs no success");
        } finally {
            mode = "off";
            // Remove the injections entirely (they shadowed the prototype
            // methods) rather than re-assigning bound copies over them.
            delete (storeAny as unknown as Record<string, unknown>).writeSessionMetadata;
            delete (storeAny as unknown as Record<string, unknown>).flushSync;
        }

        // With the sinks back, the very same retry heals.
        const healed = await postFork(h.origin, forkBody);
        assert.equal(healed.status, 200, JSON.stringify(healed.body));
        assert.equal(healed.body.replayed, true);
        const reloaded = await h.store.loadAsync("c6");
        assert(reloaded);
        assert.equal(readMeta(reloaded).forkPending, undefined);
        assert.equal(typeof readMeta(reloaded).publicForkReceipt?.requestHash, "string");
    } finally {
        await h.close(h.store);
    }
});
