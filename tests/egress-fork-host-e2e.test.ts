// #7658 (proposal discussion): egress-on parent × POST /__bili/plugin/fork full
// chain. The #7439 R-B ruling (fork = whole-table copy of the egress flow) is
// implemented in cloneSessionRows → egressPointForkSession, but the host-side
// chain had ZERO tests covering an egress-armed parent: plugin-fork tests never
// arm egress, egress tests never fork. This file pins the current behavior end
// to end (real server, real upstream stub, unified=full + egressPlane on) and
// gates the follow-up wirings:
//   T4 is the red pin — a capped (snapshot-dropped) egress-on parent returns
//   409 SNAPSHOT_UNAVAILABLE even though the op-log holds the full bytes; it
//   flips to 201 when the forkSnapshot egress-on source lands.
//
// Invariants pinned here (#9302 fork standardization, superseding the #7439
// whole-table-copy ruling for mid-history forks):
//   - a fork-to-now child inherits the parent's flow VERBATIM (numbers,
//     retired marks, op order) in the same transaction as the session clone;
//   - a mid-history fork CUTS the egress ledger at the fork point's message
//     number (rid): the child inherits only the prefix (egress_state
//     rid <= forkRid, the egress_flow prefix, blocks up to the prefix's flow
//     completion) and its first turn appends after the cut — no D-run, no
//     re-anchor, no parent tail; the child's rid continues from its own
//     frontier (forkRid + 1), never the parent's high water;
//   - an unattributable mid-history egress fork (host-pinned id or position-0)
//     is refused 409 FORK_POINT_UNATTRIBUTABLE instead of copying the tail;
//   - the child is served from its own cut egress ledger (prefix + new turns);
//     the unified leg is a full inert copy (the egress ledger is the authority).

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
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest, peekSession } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";
import { setLogCapture } from "../src/logger.ts";
import { tryForkAdoption } from "../src/agent/fork-adopt.ts";

const MODEL = "claude-test";
const testRoot = mkdtempSync(join(tmpdir(), "bili-7658-fork-"));
// Windows runner: a still-released-by-Defender/GC SQLite handle on this tree
// makes a plain rmSync throw EPERM (observed CI flake, hookFailed). Bounded
// retries, swallowed on persistent refusal — same pattern as issue3397.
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
// KDD #25: the fork flows read the legacy view getters (viewFor) — these
// suites simulate a pre-gate DB (full table set) while egressPlane=1;
// the 7-table invariant lives in tests/eg-sweep-egress-identity.test.ts.
// #9011: the x_bili_env envelope is retired (the server rejects it with 400).
// The fork e2e ships the raw wire-native body — the host's whole branch as
// `messages` — and the server-side egress plane records it into the flow /
// block ledger; the [anchor+delta] incremental lane is pinned by the #8994
// snapshot/fork turns below.
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

type Snap = { parentRevision: string; orderHash: string; orderedMessages: Array<{ rawId: string; ref: string | null; identityHash: string }>; orderedRids: number[]; timestamps: Record<string, number> };

async function harness(logs: string[]) {
    const dir = mkdtempSync(join(testRoot, "run-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    _resetSessionsForTest();
    _resetPluginStateForTest();
    resetToolRingForTest();
    // #9675: turn()'s stamped-reply echo cache is module-level and keyed by
    // conversation id; several tests reuse "pb1"/"cb1". Without this, a prior
    // test's tracked reply leaks into the next test's seedParent turn 1 (it
    // would send the stale echo instead of the bootstrap head).
    stampedReply.clear();
    setLogCapture(logs.length === 0 ? (_lvl, m) => logs.push(m) : null);
    const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    _setForTest({});
    // Unique reply per call: a real model never emits byte-identical replies,
    // and identical replies would make every capture row collide on the
    // content hash (dedup skips the rest) — the echoed reply then reconciles a
    // DIFFERENT capture than the one this turn produced.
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

/** #8841: the snapshot route renders each message with its kernel citation tag
 *  (`<acp …>mNNNNN</acp>` prefix). A behaviour assertion compares what the host
 *  observes — the message CONTENT — so strip the tag before comparing. */
const bareText = (t: string | null): string => (t ?? "").replace(/^<acp[^>]*>m\d+<\/acp>\n?/, "");

/** The egress record lands at the debounced SAVE, after the HTTP 200 —
 *  wait for two quiet flushes before asserting on the flow (same settle
 *  discipline as egress-authority-pinned.test.ts). */
async function settle(store: SessionStore, sid: string): Promise<void> {
    const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
    assert.equal(await race(store.afterNextFlush(sid), 10_000), true, "first debounced flush landed");
    assert.equal(await race(store.afterNextFlush(sid), 10_000), true, "second flush settled");
}

/** One conversation turn over the wire. `messages` is the WHOLE branch the host
 *  currently holds; the server-side egress plane records it (the retired
 *  x_bili_env envelope's base/append handshake is gone — #9011). `ids` is
 *  accepted for call-site compatibility but is not shipped on the wire.
 *  #9675: the full-history path is retired (#9633) — a resend against a
 *  non-empty ledger must carry a fork point. The production shape the #8994
 *  test pins: the client re-sends the conversation starting at the server's
 *  last STAMPED reply (its content carries the record-time res tag), so the
 *  probe forks on that genuine reply and books only the delta tail. turn()
 *  tracks that stamped reply per conversation and prepends it automatically;
 *  `messages` stays the whole branch the host holds, and everything past the
 *  previously-sent prefix is the delta. */
const stampedReply = new Map<string, { content: string; sentLen: number }>();

async function turn(base: string, convId: string, messages: Array<Record<string, unknown>>, _ids?: string[]): Promise<string> {
    const echo = stampedReply.get(convId);
    // #9675: turn()'s echo contract assumes an APPEND-ONLY branch — the caller's
    // `messages` must extend the prefix the tracked reply was booked against, so
    // `slice(sentLen)` yields the new tail. A compress fold that REWRITES the view
    // (cells replaced by a summary) breaks that: slice() would silently drop the
    // whole tail and send an echo-only body. Fail loud here instead; after a fold,
    // post the production [anchor+delta] shape directly (see the #8994 test).
    assert.ok(!echo || messages.length >= echo.sentLen,
        `turn(${convId}): the branch shrank to ${messages.length} messages but the tracked reply was booked at ${echo?.sentLen} — post the [anchor+delta] shape directly after a fold (#8994), do not rewrite the branch through turn()`);
    const sendMessages = echo
        ? [{ role: "assistant", content: echo.content }, ...messages.slice(echo.sentLen)]
        : messages;
    const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": convId },
        body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: false, messages: sendMessages }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `turn ${convId}: ${res.status} ${text.slice(0, 300)}`);
    const reply = (JSON.parse(text) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content;
    if (typeof reply === "string" && reply.includes('dir="res"')) stampedReply.set(convId, { content: reply, sentLen: messages.length });
    return typeof reply === "string" ? reply : "";
}

/** #9675: the stamped reply a conversation last saw — for the forked-child
 *  and post-fold turns that must seed their FIRST request with an echo (the
 *  child inherits the parent's stamped reply like a real host does). */
function stampedReplyOf(convId: string): string {
    const echo = stampedReply.get(convId);
    assert.ok(echo !== undefined, `no stamped reply tracked for ${convId}`);
    return echo!.content;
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

async function seedParent(base: string, convId: string): Promise<{ reply1: string; reply2: string }> {
    // Two sequential turns. By the end of turn 1 the plane has armed the
    // session (egressAuthority latched) and the flow holds the bootstrap I
    // rows; turn 2 echoes turn 1's stamped reply (the fork point, #8994) and
    // appends the next I batch. #9675: the echoed reply is a canonical cell
    // (#8841 — the kernel knows its r<rid>), so the seeded parent holds SIX
    // cells [u1,a2,u3,reply1,a4,u5], not the five HISTORY messages.
    const reply1 = await turn(base, convId, HISTORY.slice(0, 3));
    const reply2 = await turn(base, convId, HISTORY.slice(0, 5));
    return { reply1, reply2 };
}

type FullSnap = Snap & { messages: Array<{ rawId: string; ref: string | null; role: string; text: string | null; toolName: string | null; toolCallId: string | null; contentType: string | null }> };

/** Snapshot with the per-message rows — the CANONICAL bytes a pinned host
 *  actually holds (that is what its next request re-sends). */
async function snapshotFull(origin: string, convId: string): Promise<FullSnap> {
    const res = await fetch(`${origin}/__bili/plugin/snapshot?conversationId=${convId}`);
    assert.equal(res.status, 200, `snapshot ${convId}: ${res.status}`);
    const snap = (await res.json()) as FullSnap;
    assert(Array.isArray(snap.messages) && snap.messages.length === snap.orderedMessages.length, "per-message rows present");
    return snap;
}

/** #9355 op_seq fork: build the forkPoint anchor (rid + optional first-observed
 *  time) for the prefix ending at message `count`. The snapshot's orderedRids
 *  and timestamps carry the egress ledger's per-message rid + wall clock; the
 *  server resolves rid to its birth op_seq (egressResolveForkOpSeq). */
const forkPointFor = (snap: { orderedRids?: number[]; orderedMessages?: Array<{ rawId: string }>; timestamps?: Record<string, number> }, count: number): { rid: number; time?: number } => {
    const rid = snap.orderedRids![count - 1]!;
    const rawId = snap.orderedMessages![count - 1]?.rawId;
    const time = rawId === undefined ? undefined : snap.timestamps?.[rawId];
    return time === undefined ? { rid } : { rid, time };
};

/** Read the raw egress tables straight off the index (same seam as T1). */
async function rawBlockRows(dir: string, convId: string, table: "egress_block_state" | "egress_block_flow"): Promise<unknown[]> {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(`${dir}/sessions/index.db`, { readOnly: true });
    const rows = db.prepare(`SELECT * FROM ${table} WHERE session_id = ? ORDER BY ${table === "egress_block_state" ? "op_seq" : "op_seq"}`).all(convId);
    db.close();
    return rows as unknown[];
}

/** Real client tool channel (POST /__bili/plugin/tool — what pi/ekko do):
 *  fold the parent's own cells. Returns the server receipt (the exact text
 *  the client later re-sends as the tool result). */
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

test("#7658 T1: fork-to-now — egress-on parent, child flow is the verbatim whole-table copy", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await seedParent(h.base, "p1");
        await settle(h.store, "p1");
        const parent = peekSession("p1");
        assert(parent, "parent session resident");
        assert.equal(parent.metadata.egressAuthority, true, "the plane must be armed (precondition of every assertion below)");
        const ustore = h.store.egressOpLogStore();
        assert(ustore, "unified egress op-log store present");
        const parentView = ustore.egressStateView("p1");
        assert.ok(parentView.length >= 5, `parent flow must hold the seeded cells (got ${parentView.length})`);

        const snap = await snapshot(h.origin, "p1");
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "p1", childConversationId: "c1", idempotencyKey: "fork:c1",
            forkPoint: forkPointFor(snap, snap.orderedMessages.length),
        });
        assert.equal(status, 201, JSON.stringify(body));
        assert.equal(body.status, "exact");

        // The child flow IS the parent flow, byte for byte (R-B ruling: whole-
        // table copy in the clone transaction — nothing re-issued, nothing
        // re-played).
        assert.deepEqual(ustore.egressStateView("c1"), parentView, "child flow must equal the parent flow verbatim");
        assert.equal(ustore.egressStateMaxSeq("c1"), ustore.egressStateMaxSeq("p1"));
        // #7658 wiring 3: the egress fork point rides its own column — the
        // unified fork_point_seq is NULL for an egress-on parent whose
        // unified leg is frozen (no sessions row before the skeleton fix),
        // so the FLOW watermark the four tables were copied at needs a
        // carrier of its own, next to the lineage pair.
        {
            const { DatabaseSync } = await import("node:sqlite");
            const raw = new DatabaseSync(`${h.dir}/sessions/index.db`, { readOnly: true });
            const childRow = raw.prepare("SELECT parent_session_id, fork_point_seq, fork_egress_watermark FROM sessions WHERE session_id = 'c1'").get() as { parent_session_id: string | null; fork_point_seq: number | null; fork_egress_watermark: number | null };
            raw.close();
            assert.equal(childRow.parent_session_id, "p1", "lineage pair written on the child row");
            assert.equal(childRow.fork_egress_watermark, ustore.egressStateMaxSeq("p1"), "fork_egress_watermark = the FLOW watermark the tables were copied at");
        }

        // The child's unified projection is exactly the branch-point prefix
        // (no tail rows survive: parent egress-on sessions never ingest beyond
        // the arm point, and any cloned stray is retired by the child's
        // completeLog historian sweep).
        const childRows = h.store.unifiedMessageIdRows("c1");
        assert(childRows !== null, "child unified rows readable in full mode");
        assert.equal(childRows.length, snap.orderedMessages.length, `child projection = the ${snap.orderedMessages.length}-cell prefix (got ${childRows.length})`);
    } finally {
        await h.close(h.store);
    }
});

test("#7658 T2: mid-history fork — child inherits the fork-point prefix, serves prefix+new with no parent tail (#9302)", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        const seed = await seedParent(h.base, "p2");
        await settle(h.store, "p2");
        const snap = await snapshot(h.origin, "p2");
        assert.equal(snap.orderedMessages.length, 6);
        // #9675: the fork point must be a REPLY boundary. Under the anchored
        // incremental protocol (#9633) a child's first request has to be anchorable
        // (anchors ride on server-reply elements) or carry a genuine-reply element
        // to fork on — a fork point on a user row (rid 3 = u3) leaves the inherited
        // prefix with neither, and the probe refuses it (bootstrap vs non-empty).
        // reply1 (rid 4) is the last reply boundary before the branch; the parent's
        // post-reply tail (a4, u5, reply2) is still cut and never enters the child.
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "p2", childConversationId: "c2", idempotencyKey: "fork:c2",
            forkPoint: forkPointFor(snap, 4),
        });
        assert.equal(status, 201, JSON.stringify(body));
        // #7658 wiring 1: the egressAuthority latch rides the fork
        // whitelist — without it the child re-boots from client bytes on
        // its first turn instead of being served from its own copied flow.
        assert.equal(peekSession("c2")!.metadata.egressAuthority, true, "child inherits the egressAuthority latch");

        // #9302 fork standardization (cut at the fork point): a fork copies the
        // parent's ledger up to the fork point — the child inherits the PREFIX
        // (the first messageCount messages), NOT the parent's post-branch tail.
        // The child is served from its own copied ledger through the ordinary
        // load path. So the host's conversation after the fork is the prefix
        // plus its new message, and the served view is exactly that: the parent
        // tail never enters the child, so it can never mis-pair with the child's
        // divergent first turn (the data-loss shape a whole-table copy caused).
        // #9675: the host's child conversation = the inherited prefix cells
        // (u1, a2, u3, reply1) plus the new message. The stamped reply cell is a
        // genuine-reply element, so the probe's anchor-lost path forks on it and
        // serves the tail (the F3 fallback cuts at the reply's own stamp when the
        // fresh child has no issued anchor yet).
        const childMsgs = [...HISTORY.slice(0, 3), { role: "assistant", content: seed.reply1 }, m("user", 6)];
        const childReply1 = await turn(h.base, "c2", childMsgs);
        await settle(h.store, "c2");
        const childTexts = (await snapshotFull(h.origin, "c2")).messages.map((msg) => bareText(msg.text));
        assert.deepEqual(childTexts, [
            ...HISTORY.slice(0, 3).map((msg) => msg.content), bareText(seed.reply1), m("user", 6).content,
        ], "the child serves the fork-point prefix (through reply1) plus its new message (the turn-1 reply is a cell only once echoed, #8841)");

        // Parent isolation: the child's turns must not touch the parent.
        const parentTexts = (await snapshotFull(h.origin, "p2")).messages.map((msg) => bareText(msg.text));
        assert.deepEqual(parentTexts, [
            ...HISTORY.slice(0, 3).map((msg) => msg.content), bareText(seed.reply1), ...HISTORY.slice(3).map((msg) => msg.content),
        ], "the parent's conversation is untouched by the child's turns");

        // Second turn: the child is served from its own flow and grows by one cell.
        await turn(h.base, "c2", [...childMsgs, m("assistant", 7)]);
        const childTexts2 = (await snapshotFull(h.origin, "c2")).messages.map((msg) => bareText(msg.text));
        assert.deepEqual(childTexts2, [
            ...HISTORY.slice(0, 3).map((msg) => msg.content), bareText(seed.reply1), m("user", 6).content, bareText(childReply1), m("assistant", 7).content,
        ], "the child's second turn adds one cell (the echoed turn-1 reply is a cell, #8841)");
    } finally {
        await h.close(h.store);
    }
});

test("#7658 T3: cold parent — restart, snapshot via reconstruction, fork still 201", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await seedParent(h.base, "p3");
        await settle(h.store, "p3");
        const parentView = h.store.egressOpLogStore()!.egressStateView("p3");
        h.store.cancelAll();

        // Fresh store on the same dir = cold process.
        const store2 = new SessionStore({ dir: h.dir + "/sessions", enabled: true, debounceMs: 15 });
        _setStoreForTest(store2);
        const snap = await snapshot(h.origin, "p3");
        assert.equal(snap.orderedMessages.length, 6, "cold parent snapshot serves the full 6-cell history (envelope/raw-tail reconstruction)");
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "p3", childConversationId: "c3", idempotencyKey: "fork:c3",
            forkPoint: forkPointFor(snap, 6),
        });
        assert.equal(status, 201, JSON.stringify(body));
        assert.deepEqual(store2.egressOpLogStore()!.egressStateView("c3"), parentView, "cold fork still copies the flow verbatim");
        store2.cancelAll();
    } finally {
        await h.close(h.store);
    }
});

test("#7658 T4: capped egress-on parent — snapshot and fork serve from the op log", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await seedParent(h.base, "p4");
        await settle(h.store, "p4");
        assert.equal(peekSession("p4")!.metadata.egressAuthority, true, "armed precondition");
        const ustore = h.store.egressOpLogStore()!;
        assert.ok(ustore.egressStateView("p4").length >= 5, "the op-log holds the full history — the fork should be able to read it");

        // The client snapshotted BEFORE the cap hit — that is the only
        // snapshot it can hold, and it is well-formed.
        const snap = await snapshot(h.origin, "p4");
        assert.equal(snap.orderedMessages.length, 6);

        // Simulate the cap: raw history over BILI_PUBLIC_SNAPSHOT_CAP_BYTES →
        // dropOverCap clears pluginSnapshot and latches publicSnapshotCapped.
        const parent = peekSession("p4")!;
        parent.pluginSnapshot = undefined;
        parent.metadata.publicSnapshotCapped = true;
        await h.store.flushSessionNow(parent);

        const snapAfter = await fetch(`${h.origin}/__bili/plugin/snapshot?conversationId=p4`);
        // #7658 wiring 2: the raw snapshot is gone, but the egress op log
        // still holds the full canonical history — the snapshot route falls
        // back to it (forkSnapshot's egressOpLogSource) instead of 409ing.
        assert.equal(snapAfter.status, 200, `capped egress-on parent snapshot must serve from the op log (got ${snapAfter.status})`);
        const snapAfterBody = (await snapAfter.json()) as { ok?: boolean; parentRevision?: string; orderHash?: string; orderedMessages?: { rawId: string; ref: number | null; identityHash: string }[]; orderedRids?: number[]; timestamps?: Record<string, number> };
        assert.equal(snapAfterBody.orderedMessages?.length, 6);

        // #8841 behaviour: the egress op log is the single canonical fork
        // source for an egress-on session, so capping the in-memory
        // pluginSnapshot changes nothing a host observes. A client still
        // holding its PRE-cap snapshot forks cleanly — the op-log cells are
        // the same canonical bytes the pre-cap snapshot was built from, so
        // there is no identity drift to conflict on. (The old BRANCH_POINT_
        // CONFLICT-409 asserted the pre-#8832 world where the fork source was
        // the capped pluginSnapshot itself.)
        const staleFork = await postFork(h.origin, {
            parentConversationId: "p4", childConversationId: "c4-stale", idempotencyKey: "fork:c4-stale",
            forkPoint: forkPointFor(snap, snap.orderedMessages.length),
        });
        assert.equal(staleFork.status, 201, JSON.stringify(staleFork.body));

        // The real host flow: re-snapshot, then fork with the fresh cells.
        const fork = await postFork(h.origin, {
            parentConversationId: "p4", childConversationId: "c4", idempotencyKey: "fork:c4",
            forkPoint: forkPointFor(snapAfterBody, snapAfterBody.orderedMessages!.length),
        });
        assert.equal(fork.status, 201, JSON.stringify(fork.body));
        // The child got the verbatim whole-table copy — number space intact.
        assert.deepEqual(h.store.egressOpLogStore()!.egressStateView("c4"), h.store.egressOpLogStore()!.egressStateView("p4"));
    } finally {
        await h.close(h.store);
    }
});

test("#7658 T5: fork-then-compress — the child's fold books correctly in its own flow", async () => {
    // #8887/#8908: the fold books AT COMPRESS TIME through the real client tool
    // channel (compress writes the covered cells' D-run into the conversation's
    // egress flow, atomically with the eg block ledger); the record/turn path
    // no longer emits D, and an envelope client never re-sends a hand-folded
    // branch. #9740: the plugin channel books NO summary carrier row — the
    // compress pair carries the summary (in a real session the call row is the
    // egress capture of the model's tool_call; the block ledger retains the
    // summary text for decompress). So "fork 后能压缩吗" is exercised by
    // calling the compress tool on the FORKED CHILD and asserting the booking
    // landed in the child's own flow (D-run + block ledger, no carrier row),
    // with the parent left untouched.
    const logs: string[] = [];
    const T5_SUMMARY = "T5 folded summary: the child compressed its inherited prefix. " + "y".repeat(64);
    const h = await harness(logs);
    try {
        const { reply1: p5reply1 } = await seedParent(h.base, "p5");
        await settle(h.store, "p5");
        const ustore = h.store.egressOpLogStore()!;
        const parentView = ustore.egressStateView("p5");

        const snap = await snapshot(h.origin, "p5");
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "p5", childConversationId: "c5", idempotencyKey: "fork:c5",
            forkPoint: forkPointFor(snap, snap.orderedMessages.length),
        });
        assert.equal(status, 201, JSON.stringify(body));

        // #9675: capture the child's PRE-fold ledger and derive reply1's bare text
        // (the row bytes are a JSON envelope with the acp stamp escaped inside, so
        // match the bare text — the #8994 precedent's "answer-2" check). The
        // precondition below makes the post-fold retirement check a real retirement,
        // not a representation-mismatch false negative.
        const p5ReplyText = p5reply1.slice(p5reply1.indexOf("</acp>") + "</acp>".length);
        const childPreFold = ustore.egressStateView("c5");

        // The child compresses its OWN inherited middle cells (a2/u3/reply1/a4 —
        // cells 2..5; the echoed reply is a cell, #8841) through the real tool
        // channel — the fold books at compress time.
        const snapC5 = await snapshotFull(h.origin, "c5");
        const startRef = snapC5.orderedMessages[1]!.ref!;
        const endRef = snapC5.orderedMessages[4]!.ref!;
        await compressTool(h.origin, "c5", startRef, endRef, T5_SUMMARY, "call-c5-b1");
        await settle(h.store, "c5");

        // The booking is already in the CHILD's flow — no model turn ran.
        const childView = ustore.egressStateView("c5");
        const liveBytes = childView.map((r) => r.bytes ?? "");
        // #9740: the plugin channel books no carrier row — the summary rides
        // the compress pair (in a real session the call row is the egress
        // capture of the model's tool_call); the block ledger is the flow's
        // retention point, asserted below.
        assert(!childView.some((r) => r.type === "acp_summary"), "the plugin-channel fold books no carrier row (#9740)");
        assert(!childView.some((r) => (r.bytes ?? "").includes(T5_SUMMARY)), "no flow row carries the summary text (#9740)");
        // The uncovered head/tail cells survive; the covered middle is retired.
        assert(liveBytes.some((b) => b.includes(HISTORY[0]!.content)), "the head cell survives the fold");
        assert(liveBytes.some((b) => b.includes(HISTORY[4]!.content)), "the tail cell survives the fold");
        for (const gone of [HISTORY[1]!, HISTORY[2]!, HISTORY[3]!]) {
            assert(!liveBytes.some((b) => b.includes(gone.content)), `covered cell must be retired from the child flow: ${gone.content.slice(0, 24)}`);
        }

        // #9675: reply1 (the echoed reply cell, #8841) is retired by the child's
        // compress-time fold too — assert it, with the pre-fold precondition so the
        // check is a real retirement, not a representation-mismatch false negative.
        assert(childPreFold.some((r) => (r.bytes ?? "").includes(p5ReplyText)), "precondition: reply1 is a live booked cell in the child PRE-fold");
        assert(!liveBytes.some((b) => b.includes(p5ReplyText)), "the echoed reply cell (reply1) is retired by the child's compress-time fold too (#8841)");

        // 7773/#8887: the flow is a raw append-only dump — the fold's D ops are
        // in it, and the eg block ledger booked the fold at the same time.
        const { DatabaseSync } = await import("node:sqlite");
        const raw = new DatabaseSync(`${h.dir}/sessions/index.db`, { readOnly: true });
        const dCount = (raw.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = 'c5' AND row_type = 'D'").get() as { n: number }).n;
        assert.ok(dCount >= 1, `the fold's D ops are in the append-only flow (D rows: ${dCount})`);
        raw.close();
        const ledger = (await rawBlockRows(h.dir, "c5", "egress_block_flow")) as Array<{ row_type: string; payload?: string }>;
        assert.ok(ledger.some((r) => r.row_type === "I"), "the eg block ledger booked the fold at compress time");
        assert.ok(ledger.some((r) => r.row_type === "I" && (r.payload ?? "").includes(T5_SUMMARY)), "the block ledger retains the summary text (#9740: the decompress source, replacing the dropped carrier row)");

        // The host-observed child snapshot now shows the folded conversation.
        // #9740: the snapshot mirrors the flow view, and the plugin channel's
        // flow holds no summary row — the covered cells are retired from it and
        // the head/tail survive (the summary itself lives in the block ledger,
        // asserted above; in a real session the compress call row carries it).
        const snapC5After = await snapshotFull(h.origin, "c5");
        assert.ok(snapC5After.orderedMessages.length < snapC5.orderedMessages.length, `the child snapshot shrank after the fold (${snapC5.orderedMessages.length} -> ${snapC5After.orderedMessages.length})`);
        const snapTexts = snapC5After.messages.map((mm) => mm.text ?? "");
        for (const gone of [HISTORY[1]!, HISTORY[2]!, HISTORY[3]!]) {
            assert(!snapTexts.some((t) => t.includes(gone.content)), `the snapshot shows the covered cell retired: ${gone.content.slice(0, 24)}`);
        }
        assert(snapTexts.some((t) => t.includes(HISTORY[0]!.content)) && snapTexts.some((t) => t.includes(HISTORY[4]!.content)), "the snapshot shows head/tail live");

        // Parent isolation holds through the child's fold.
        assert.deepEqual(ustore.egressStateView("p5"), parentView, "parent flow untouched by the child fold");
    } finally {
        await h.close(h.store);
    }
});

test("#9514 under #9740 + #9922: plugin-channel fold books no carrier — unfolded tail fork stays fork-to-now, folded tail point fork cuts pre-fold", async () => {
    // #9514 (pre-#9740): the summary carrier was a first-class member of the
    // reference space — the fold booked its flow row at compress time, the
    // record-time issuance bound byRaw[handle] = m<rid>, and a fork inherited
    // the carrier with the SAME ref. The record-time carrier issuance itself
    // stays unit-pinned by issue9514-carrier-ref.test.ts (the proxy channel,
    // where the carrier is still booked).
    //
    // #9740 (owner ruling 2026-12-30): the plugin channel books NO carrier row
    // — the compress pair carries the summary (in a real session the call row
    // is the egress capture of the model's tool_call; the block ledger retains
    // the summary text). With the carrier gone, the post-fold tail anchor is
    // the same wire message as a pre-fold point anchor; #9922 settles that
    // shape as a point cut (pre-fold prefix, no folded block inherited). The
    // unfolded tail fork below remains the explicit fork-to-now positive case.
    // Both directions are asserted; no carrier row appears anywhere.
    const logs: string[] = [];
    const SUM = "9514 folded summary: the child compressed its inherited prefix. " + "y".repeat(64);
    const h = await harness(logs);
    try {
        await seedParent(h.base, "p9514");
        await settle(h.store, "p9514");
        const ustore = h.store.egressOpLogStore()!;
        const parentView = ustore.egressStateView("p9514");

        const snap = await snapshot(h.origin, "p9514");
        const { status: forkStatus } = await postFork(h.origin, {
            parentConversationId: "p9514", childConversationId: "c9514", idempotencyKey: "fork:c9514",
            forkPoint: forkPointFor(snap, snap.orderedMessages.length),
        });
        assert.equal(forkStatus, 201);
        // #9922 positive direction: an unfolded parent tail anchor is
        // fork-to-now, so the child copies the whole parent flow verbatim.
        assert.deepEqual(ustore.egressStateView("c9514"), parentView, "unfolded tail fork is fork-to-now: child flow equals parent flow verbatim");

        // The child compresses its OWN inherited middle cells through the real
        // tool channel — the fold books at compress time (D-run + block ledger).
        const snapC5 = await snapshotFull(h.origin, "c9514");
        const startRef = snapC5.orderedMessages[1]!.ref!;
        const endRef = snapC5.orderedMessages[3]!.ref!;
        await compressTool(h.origin, "c9514", startRef, endRef, SUM, "call-c9514-b1");
        await settle(h.store, "c9514");

        // #9740: no carrier row and no flow row carries the summary; the block
        // ledger retains the summary text (the decompress source).
        const childView = ustore.egressStateView("c9514");
        assert(!childView.some((r) => r.type === "acp_summary"), "the plugin-channel fold books no carrier row (#9740)");
        assert(!childView.some((r) => (r.bytes ?? "").includes(SUM)), "no flow row carries the summary text (#9740)");
        const childLedger = (await rawBlockRows(h.dir, "c9514", "egress_block_flow")) as Array<{ row_type: string; payload?: string }>;
        assert.ok(childLedger.some((r) => r.row_type === "I" && (r.payload ?? "").includes(SUM)), "the block ledger retains the summary text (#9740: the decompress source)");

        // The snapshot mirrors the flow view: no acp_summary in the citation
        // space, no summary text in the messages.
        const snapAfter = await snapshotFull(h.origin, "c9514");
        assert(!snapAfter.orderedMessages.some((om) => om.rawId.startsWith("acp_summary_")), "no carrier rides the ordered citation space (#9740)");
        assert(!snapAfter.messages.some((mm) => (mm.text ?? "").includes(SUM)), "the child snapshot carries no summary row (#9740)");

        // #9922 negative direction: with #9740's carrier gone, a timestamped
        // tail anchor on the folded child resolves to the anchor's birth op_seq
        // (before the fold D-run) and is a point cut — not fork-to-now. The
        // pre-#9740 expectation (verbatim copy of the folded child flow) flipped
        // because the carrier row used to supply a fresher rid above the tail.
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "c9514", childConversationId: "g9514", idempotencyKey: "fork:g9514",
            forkPoint: forkPointFor(snapAfter, snapAfter.orderedMessages.length),
        });
        assert.equal(status, 201, JSON.stringify(body));
        const snapGrand = await snapshotFull(h.origin, "g9514");
        assert(!snapGrand.orderedMessages.some((om) => om.rawId.startsWith("acp_summary_")), "the grandchild has no carrier row (#9740)");
        assert(!snapGrand.messages.some((mm) => (mm.text ?? "").includes(SUM)), "the grandchild snapshot carries no summary row (#9740)");
        const grandInherited = (body.inheritedBlocks as Array<{ id: string; active: boolean }>) ?? [];
        assert.equal(grandInherited.length, 0, `point-cut grandchild inherits no folded block (got ${JSON.stringify(grandInherited)})`);
        const grand = peekSession("g9514");
        assert(grand, "grandchild resident after point-cut fork");
        assert.equal(grand.state.blocks.filter((b) => b.active).length, 0, "point-cut grandchild carries no active folded block");
        const grandView = ustore.egressStateView("g9514");
        assert.notDeepEqual(grandView, childView, "point-cut grandchild does not copy the folded child flow verbatim");
        assert.ok(grandView.length > childView.length, `point-cut grandchild keeps the pre-fold cells live (grandchild ${grandView.length} > folded child ${childView.length})`);
        const snapGrandTexts = snapGrand.messages.map((mm) => mm.text ?? "");
        for (const back of [HISTORY[1]!, HISTORY[2]!]) {
            assert(snapGrandTexts.some((t) => t.includes(back.content)), `point-cut grandchild resurrects pre-fold cell: ${back.content.slice(0, 24)}`);
        }

        // Parent isolation holds through both forks.
        assert.deepEqual(ustore.egressStateView("p9514"), parentView, "parent flow untouched by the forks");
    } finally {
        await h.close(h.store);
    }
});

test("#7658 T6: real client adoption — tryForkAdoption (the #2399 client half) end to end", async () => {
    // T1-T5 drove the fork endpoint with hand-built receipts; a real host
    // (pi /fork → dsh resume-replay) never does — it runs tryForkAdoption:
    // snapshot → longest (role,text) prefix against the rows it holds →
    // msgid id-track → fork POST. This drives THAT code path against an
    // egress-on parent, then proves the child's first model call serves from
    // its own copied flow.
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        await seedParent(h.base, "p6");
        await settle(h.store, "p6");
        const ustore = h.store.egressOpLogStore()!;
        const parentView = ustore.egressStateView("p6");

        const snap = await snapshotFull(h.origin, "p6");
        // The host's outgoing body, rebuilt from the canonical cells it holds.
        const hostBody = { model: MODEL, messages: snap.messages.map((row) => ({ role: row.role, content: row.text ?? "" })) };
        const result = await tryForkAdoption({
            base: h.origin,
            parentConversationId: "p6",
            childConversationId: "c6",
            body: hostBody,
            msgIds: snap.orderedMessages.map((o) => o.rawId),
        });
        assert.equal(result.outcome, "adopted", `adoption must not degrade`);
        assert.equal(result.branchPoint, snap.orderedMessages.length, "full-prefix adoption");

        // The full-chain effects equal a raw POST fork: verbatim whole-table
        // copy, latch inheritance, lineage pair + egress watermark.
        assert.deepEqual(ustore.egressStateView("c6"), parentView, "client-adopted child flow is the verbatim copy");
        assert.equal(peekSession("c6")!.metadata.egressAuthority, true, "child inherits the egressAuthority latch");
        {
            const { DatabaseSync } = await import("node:sqlite");
            const raw = new DatabaseSync(`${h.dir}/sessions/index.db`, { readOnly: true });
            const row = raw.prepare("SELECT parent_session_id, fork_egress_watermark FROM sessions WHERE session_id = 'c6'").get() as { parent_session_id: string | null; fork_egress_watermark: number | null };
            raw.close();
            assert.equal(row.parent_session_id, "p6");
            assert.equal(row.fork_egress_watermark, ustore.egressStateMaxSeq("p6"));
        }

        // The child's first model call: the prefix cells are the CANONICAL
        // (stamped) bytes — flow is the content authority, so that is exactly
        // what the host holds after an adopted fork — plus the parent's last
        // STAMPED reply (the model output the host received but never echoed;
        // #9675: it is the fork point the child's first request rides) and the
        // fresh tail.
        const before = ustore.egressStateMaxSeq("c6");
        const inheritedMax = Math.max(...ustore.egressStateView("c6").map((r) => r.rid ?? 0));
        const childMsgs = [...snap.messages.map((row) => ({ role: row.role, content: row.text ?? "" })), { role: "assistant", content: stampedReplyOf("p6") }, m("user", 6)];
        await turn(h.base, "c6", childMsgs, [...snap.orderedMessages.map((o) => o.rawId), "c6-new-0"]);
        await settle(h.store, "c6");
        const v2 = ustore.egressStateView("c6");
        // Renumber (2026-11-25): the new cell's number is one above the
        // HIGHEST inherited canonical number — the kernel ledger and the
        // egress numbers are the same space now, so the kernel mints
        // highWater+1 (or the dense fallback does). The op_seq count
        // (before) is a different sequence and no longer predicts it.
        // #8841 behaviour assertion (was: `v2.find(r => r.msgid === "c6-new-0")?.rid === inheritedMax + 1`).
        // Since #8804 client rows carry msgid="" (the host id is never pinned), so a
        // msgid lookup is meaningless. The behaviour the test is really about: the
        // adopted child is served from ITS OWN flow — the fresh tail lands one number
        // above the inherited high water, never a downgrade. Identify that fresh cell
        // by its number + direction, not by a host msgid string.
        assert(v2.some((r) => r.rid === inheritedMax + 1 && r.direction === "req"), `served from its own flow: one new number above the inherited high water ${inheritedMax}, no downgrade (op_seq at fork was ${before})`);
    } finally {
        await h.close(h.store);
    }
});

test("#7658 T7: fork then compress — the child's fold stays independent of the parent", async () => {
  const h = await harness([]);
  const ustore = h.store.egressOpLogStore()!;
  const C7_SUMMARY = "T7 child folded its inherited range. " + "c".repeat(64);
  try {
    await seedParent(h.base, "p7");
    await settle(h.store, "p7");

    const p7FlowBefore = ustore.egressStateView("p7");

    // Fork the unfolded parent, then the child folds its OWN inherited range.
    const snap = await snapshot(h.origin, "p7");
    const body = await postFork(h.origin, {
      parentConversationId: "p7", childConversationId: "c7", idempotencyKey: "fork:c7",
      forkPoint: forkPointFor(snap, snap.orderedMessages.length),
    });
    assert.equal(body.status, 201, JSON.stringify(body.body));

    const c7Snap = await snapshotFull(h.origin, "c7");
    const c7Receipt = await compressTool(h.origin, "c7", c7Snap.orderedMessages[1]!.ref!, c7Snap.orderedMessages[3]!.ref!, C7_SUMMARY, "call-c7-b2");
    assert.ok(c7Receipt.startsWith("[Compressed "), `child receipt: ${c7Receipt}`);
    await settle(h.store, "c7");

    // The child's fold booked in the CHILD's flow (D-run) and ledger only.
    // #9740: the plugin channel books no carrier row — the block ledger is the
    // retention point (the decompress source).
    const c7Flow = ustore.egressStateView("c7");
    assert.ok(!c7Flow.some((r) => r.type === "acp_summary" || (r.bytes ?? "").includes(C7_SUMMARY)), "the plugin-channel fold books no carrier row (#9740)");
    const c7Ledger = await rawBlockRows(h.dir, "c7", "egress_block_flow");
    assert.ok(c7Ledger.some((r) => (r as { row_type?: string }).row_type === "I" && ((r as { payload?: string }).payload ?? "").includes(C7_SUMMARY)), "the child booked the fold in its own ledger, retaining the summary text (#9740)");

    // The parent is completely untouched by the child's fold.
    assert.ok(!ustore.egressStateView("p7").some((r) => r.bytes && r.bytes.includes(C7_SUMMARY)), "the child's fold never touched the parent's flow");
    assert.ok(!(await rawBlockRows(h.dir, "p7", "egress_block_flow")).some((r) => (r as { row_type?: string }).row_type === "I"), "the child's fold never touched the parent's ledger");
    assert.deepEqual(ustore.egressStateView("p7"), p7FlowBefore, "the parent's flow is unchanged");
  } finally {
    await h.close(h.store);
  }
});

test("#7658 T9: the egress BLOCK LEDGER is written on the egress record path (the #7577 second leg)", async () => {
    // #7577 promised the block ledger (egress_block_state / egress_block_flow)
    // rebuilds the block set from the op log alone — but its only writer sat
    // in the unified ingestSession (src/storage/store.ts, gated on the
    // save-envelope metadata.egressAuthority), and a fully armed egress-on
    // session skips the unified record entirely (egressProjectionFrozen,
    // src/persist.ts) — so the ledger tables stayed EMPTY (T9 used to pin
    // that red). Fix (this PR): the egress record path carries the in-memory
    // block set (egressBlockLedgerFor) and diffBlockSet lands it in the
    // dual-clock tables with the kstate residual sidecar — the second leg of
    // the kstate retirement (block flow → blocks; the message flow already
    // covered messageRefs/tokenSnapshot/tsStamps).
    const logs: string[] = [];
    const T9_SUMMARY = "T9 pin: a fully armed egress-on fold. " + "q".repeat(64);
    const h = await harness(logs);
    try {
        await seedParent(h.base, "p9");
        await settle(h.store, "p9");
        assert.equal(peekSession("p9")!.metadata.egressAuthority, true, "armed precondition");
        const snap0 = await snapshotFull(h.origin, "p9");
        const r2 = snap0.orderedMessages[1]!.ref!;
        const r4 = snap0.orderedMessages[3]!.ref!;
        await compressTool(h.origin, "p9", r2, r4, T9_SUMMARY);
        await settle(h.store, "p9");
        // The KERNEL block landed (the /tool channel works)...
        const blocksAtFold = peekSession("p9")!.state.blocks;
        assert.equal(blocksAtFold.filter((b) => b.active).length, 1, "the fold created exactly one active kernel block");
        // ...and the fold turn records it in the ledger on the egress record
        // path (the kernel deactivates b1 afterwards — its covered cells left
        // the host history without a live carrier; kernel consumer logic,
        // unrelated to egress; the block row stays in state.blocks).
        // The fold REWROTE the view (the covered cells left the host history
        // behind a summary block), so turn()'s append-only echo contract does not
        // apply here. Post the production [anchor+delta] shape directly — the
        // exact pin the #8994 test holds: echo the conversation's last stamped
        // reply, send the new tail. The probe forks on that genuine reply and
        // rebuilds the folded seed from the live ledger; the booked request is
        // what carries the in-memory block set through the egress record path and
        // lands b1 in the dual-clock tables below.
        const postFoldRes = await fetch(h.base, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "p9" },
            body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: false, messages: [{ role: "assistant", content: stampedReplyOf("p9") }, m("user", 6)] }),
        });
        const postFoldText = await postFoldRes.text();
        assert.equal(postFoldRes.status, 200, `T9 post-fold turn: ${postFoldRes.status} ${postFoldText.slice(0, 300)}`);
        await settle(h.store, "p9");
        assert.equal(peekSession("p9")!.state.blocks.length, blocksAtFold.length, "the kernel block row survives its deactivation");
        // THE LEDGER IS WRITTEN: one I row in the flow, one state replica.
        const stateRows = (await rawBlockRows(h.dir, "p9", "egress_block_state")) as Array<Record<string, unknown>>;
        const flowRows = (await rawBlockRows(h.dir, "p9", "egress_block_flow")) as Array<Record<string, unknown>>;
        assert.equal(stateRows.length, 1, "one state-replica row (b1)");
        assert.equal(stateRows[0]?.["block_id"], "b1");
        const iRow = flowRows.find((r) => r["row_type"] === "I" && r["block_id"] === "b1");
        assert(iRow !== undefined, "the I row for b1 in the block flow");
        // Self-contained (ruling 7439-2): the I row carries the block's FULL
        // bytes (the original covered messages, not the summary); coverage is
        // the kernel's multi-interval proof (coveredRanges) recorded at fold
        // time — b1's covered cells D-retire in THIS turn, but the proof does
        // not depend on the view (#9120).
        const payload = JSON.parse(String(iRow!["payload"])) as Record<string, unknown>;
        assert(payload["full"] === undefined || String(payload["full"]).includes(String(HISTORY[1]!.content)), "the I row's full bytes carry the original covered messages");
        // #8841 behaviour assertion (was: `startMsgid === "p9-id-1"` /
        // `endMsgid === "p9-id-3"`); #9120 retires the msgid span entirely.
        // The behaviour: the ledger I row records the kernel's multi-interval
        // coverage PROOF (coveredRanges, rid clock) so replay/reconstruction
        // knows exactly what the block covers — a hole stays a hole, never a
        // min/max span. The covered CONTENT is asserted above via the row's
        // `full` bytes.
        const cov = payload["coveredRanges"];
        assert(Array.isArray(cov) && cov.length > 0, "coverage ranges recorded (the kernel proof rides the I row)");
        for (const r of cov as Array<{ start: unknown; end: unknown }>) {
            assert(typeof r.start === "number" && typeof r.end === "number" && r.start >= 1 && r.end >= r.start, `every covered range is a sane rid interval: ${JSON.stringify(r)}`);
        }
        // #9151: the load source — materialized blocks (the sidecar column
        // is GONE; the bounded constants ride session_ext, not this row).
        const blocks = h.store.egressOpLogStore()!.egressBlockView("p9");
        assert(blocks.has("b1"), "the materialized view returns b1");
    } finally {
        await h.close(h.store);
    }
});

test("#7658 T11: the fork route must not leak a raw corruption error as FORK_FAILED (review fix)", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    let wdb: ReturnType<typeof openSqliteDatabase> | null = null;
    try {
        await seedParent(h.base, "p11");
        await settle(h.store, "p11");
        assert.equal(peekSession("p11")!.metadata.egressAuthority, true, "armed precondition");

        // Capped: the client-side raw snapshot is gone (same simulation as
        // T4) — the op log is the only remaining source for both routes.
        const parent = peekSession("p11")!;
        parent.pluginSnapshot = undefined;
        parent.metadata.publicSnapshotCapped = true;
        await h.store.flushSessionNow(parent);
        await settle(h.store, "p11");

        // A healthy op log still serves the snapshot (T4's wiring).
        const snap = await snapshot(h.origin, "p11");

        // DAMAGE the flow: a second reader removes the last-but-one row — the
        // replay density check then throws EgressStateCorruptError on every
        // egressStateView. The damage lands AFTER the last flush, so no
        // debounced save can repair it.
        wdb = openSqliteDatabase(join(h.dir, "sessions", "index.db"));
        const rows = wdb.db.prepare("SELECT op_seq FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all("p11") as { op_seq: number }[];
        assert.ok(rows.length >= 5, `flow holds the history (${rows.length} rows)`);
        wdb.db.prepare("DELETE FROM egress_flow WHERE session_id = ? AND op_seq = ?").run("p11", rows[rows.length - 1].op_seq - 1);

        // The fork route computes its source link OUTSIDE the structured
        // 409 try: pre-fix the view's throw escaped the lock scope and
        // surfaced as a 503 FORK_FAILED whose body carries the raw
        // EgressStateCorruptError text (client-visible DB internals).
        // Post-fix egressOpLogSource degrades to "no source" and the route's
        // own try produces the diagnosable 409 SNAPSHOT_UNAVAILABLE.
        const fork = await postFork(h.origin, {
            parentConversationId: "p11", childConversationId: "c11", idempotencyKey: "fork:c11",
            forkPoint: forkPointFor(snap, snap.orderedMessages.length),
        });
        assert.equal(fork.status, 409, JSON.stringify(fork.body));
        assert.equal(fork.body.code, "SNAPSHOT_UNAVAILABLE", `a damaged op log degrades to the structured 409, not an unhandled 500 (${JSON.stringify(fork.body).slice(0, 200)})`);
        assert.match(logs.join("\n"), /egress op-log fork source unreadable/, "the degradation is logged (a damaged log is a support incident)");
    } finally {
        if (wdb) try { wdb.db.close(); } catch { /* best-effort */ }
        await h.close(h.store);
    }
});

test("#8887 T12: compress books the fold into the flow and block ledger AT COMPRESS TIME — no model turn required", async () => {
    // The #8887 regression. On the plugin lane a compress executes host-side.
    // Before the fix the fold only reached the kernel block ledger and its
    // flow booking was deferred to the session's NEXT egress turn
    // (recordEgressTurn runs there) — but an envelope client never re-sends
    // the folded branch, so the booking never landed. The fix books the fold
    // (retired cells D-run + eg block ledger) into the conversation's storage
    // at compress time. #9740: the plugin channel books no summary carrier row
    // — the compress pair carries the summary. This asserts the booking is
    // already present with NO model turn after the compress.
    const logs: string[] = [];
    const SUMMARY = "T12 summary: folded the middle cells at compress time. " + "y".repeat(64);
    const h = await harness(logs);
    try {
        const { reply1: p12reply1 } = await seedParent(h.base, "p12");
        await settle(h.store, "p12");
        const ustore = h.store.egressOpLogStore()!;
        assert.equal(peekSession("p12")!.metadata.egressAuthority, true, "egress plane armed (precondition)");
        const flowBefore = ustore.egressStateView("p12");
        assert.ok(flowBefore.length >= 5, `seeded flow holds the cells (got ${flowBefore.length})`);
        // The ledger row's bytes are a JSON envelope with the acp stamp escaped
        // inside, so the reply is matched by its bare text (the same way the #8994
        // test below checks "answer-2"), not the full stamped wire string.
        const p12ReplyText = p12reply1.slice(p12reply1.indexOf("</acp>") + "</acp>".length);
        // Precondition: reply1's text is a live booked cell PRE-fold, so the
        // post-fold retirement check below is a real retirement — not a
        // representation-mismatch false negative.
        assert(flowBefore.some((r) => (r.bytes ?? "").includes(p12ReplyText)), "precondition: reply1 is a live booked cell before the fold");

        // Fold cells 2..5 (a2/u3/reply1/a4 — the echoed reply is a cell,
        // #8841) through the REAL client tool channel.
        const snap0 = await snapshotFull(h.origin, "p12");
        const r2 = snap0.orderedMessages[1]!.ref!;
        const r4 = snap0.orderedMessages[4]!.ref!;
        await compressTool(h.origin, "p12", r2, r4, SUMMARY, "call-p12-b1");
        await settle(h.store, "p12");

        // #8887: NO model turn has run since the compress — the booking must
        // already be in the flow + block ledger.
        const flowAfter = ustore.egressStateView("p12");
        // #9740 (owner ruling 2026-12-30, supersedes the #9556 booking rule):
        // the plugin channel books NO `acp_summary` carrier row. In a real
        // plugin session the compress pair itself carries the summary — the
        // model's tool_call is captured into the flow with its full summary
        // arguments, and the client's re-sent pair keeps it visible on the
        // wire — so a carrier row was a SECOND record of the same summary in
        // the flow (the observed double-record: `79 | I | 77 | acp_summary_b1`
        // beside the call row). This harness drives compress through the real
        // client tool channel WITHOUT a model turn, so it pins the booking
        // rule itself, not the capture mechanics (those are pinned by
        // issue7478's opencode lane). The #8887 invariant — the fold is
        // booked AT COMPRESS TIME, not deferred to a later turn — is carried
        // by the covered-cell D-run and the eg block ledger below. Accepted
        // trade-off: when a pruned plugin client echoes nothing, the summary
        // rides the wire only while the proxy's captured compress call is
        // still in the flow (issue7478's negative lane); the block ledger
        // always retains it.
        assert(!flowAfter.some((r) => r.type === "acp_summary" || r.msgid.startsWith("acp_summary_")), "the plugin-mode fold books no carrier row (#9740: the compress pair carries the summary)");

        // The covered cells (message-2/3/4) are retired; head/tail survive.
        const liveBytes = flowAfter.map((r) => r.bytes ?? "");
        for (const gone of [HISTORY[1]!, HISTORY[2]!, HISTORY[3]!]) {
            assert(!liveBytes.some((b) => b.includes(gone.content)), `covered cell retired by the compress-time fold: ${gone.content.slice(0, 24)}`);
        }
        // #9675: the fold range (cells 2..5) includes the echoed reply cell
        // (reply1, #8841) — assert it retired too, not just the HISTORY fillers.
        assert(!liveBytes.some((b) => b.includes(p12ReplyText)), "the folded reply cell (reply1) is retired by the compress-time fold too (#8841)");
        assert(liveBytes.some((b) => b.includes(HISTORY[0]!.content)), "head cell survives the fold");
        assert(liveBytes.some((b) => b.includes(HISTORY[4]!.content)), "tail cell survives the fold");

        // The eg block ledger booked the block at the SAME time (atomic with the flow).
        const ledger = (await rawBlockRows(h.dir, "p12", "egress_block_flow")) as Array<{ row_type: string; block_id: string; payload?: string }>;
        const b1 = ledger.find((r) => r.row_type === "I" && r.block_id === "b1");
        assert(b1, "the eg block ledger booked b1 at compress time (not deferred to a later turn)");
        // #9740 dropped the redundant acp_summary carrier on the plugin channel,
        // so the summary must still be RETAINED by the block ledger itself (the
        // decompress source). Pin the CONTENT, not just the block id: a retention
        // regression that lost the summary text would otherwise stay green.
        assert.ok(b1.payload && b1.payload.includes(SUMMARY), `the block ledger payload retains the summary content (decompress source), not just the block id — payload: ${(b1.payload ?? "").slice(0, 300)}`);

        // The host-observed snapshot now shows the folded conversation.
        const snapAfter = await snapshotFull(h.origin, "p12");
        assert.ok(snapAfter.orderedMessages.length < snap0.orderedMessages.length, `the snapshot shrank after the compress-time fold (${snap0.orderedMessages.length} -> ${snapAfter.orderedMessages.length})`);
        // #9740: the fold is visible and booked at compress time without a
        // carrier row — the covered cells are retired from the flow and the
        // head/tail survive (asserted below), and the eg block ledger holds the
        // summary for decompress (asserted above).
        const snapTexts = snapAfter.messages.map((mm) => bareText(mm.text ?? ""));
        assert(!snapTexts.includes(HISTORY[1]!.content), "the snapshot shows the covered cell retired");
        assert(snapTexts.includes(HISTORY[0]!.content) && snapTexts.includes(HISTORY[4]!.content), "the snapshot shows head/tail live");
    } finally {
        await h.close(h.store);
    }
});

test("#8994 incremental [anchor+delta] — the echoed anchor is absorbed, the delta + reply book, and the snapshot stays comparable", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        const convId = "incr-anchor";
        const post = (messages: Array<Record<string, unknown>>) =>
            fetch(h.base, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": convId },
                body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: false, messages }),
            });
        // Turn 1 — full conversation. The reply is booked carrying the server-minted
        // dir="res" anchor; that stamped reply is exactly what the client echoes back
        // as the next turn's anchor (the production incremental shape, #8994).
        const res1 = await post([m("user", 1), m("assistant", 2)]);
        assert.equal(res1.status, 200);
        const reply1 = ((await res1.json()) as { choices: Array<{ message: { content: string } }> }).choices[0].message.content;
        assert.ok(reply1.includes('dir="res"'), "turn 1's reply carries the server dir=res anchor");
        await settle(h.store, convId);

        // Turn 2 — [anchor+delta]: echo the stamped reply as the anchor, send only the
        // new tail. Two regressions are pinned here:
        //  (A) the echoed anchor must be ABSORBED into its existing ledger row, not
        //      re-booked as a fresh dir="req" echo duplicating the anchor's element id;
        //  (B) the deferred arm must stay text-comparable — the snapshot route must not
        //      409 because the synth body's null conversation marker read as opaque.
        const res2 = await post([{ role: "assistant", content: reply1 }, m("user", 3)]);
        assert.equal(res2.status, 200, "the incremental turn is accepted (no 409)");
        await settle(h.store, convId);

        const bytesOf = h.store.egressOpLogStore()!.egressStateView(convId).map((r2) => r2.bytes ?? "");
        const bookedIds = bytesOf
            .map((b) => { try { const id = (JSON.parse(b) as { id?: unknown }).id; return typeof id === "string" ? id : null; } catch { return null; } })
            .filter((id): id is string => id !== null && id.startsWith("r"));
        const dupIds = bookedIds.filter((id, i) => bookedIds.indexOf(id) !== i);
        assert.deepEqual(dupIds, [], "the echoed anchor is absorbed — no element id booked twice");
        assert.ok(bytesOf.some((b) => b.includes(m("user", 3).content)), "the delta tail is booked");
        assert.ok(bytesOf.some((b) => b.includes("answer-2")), "the turn-2 reply is booked");

        // Snapshot half of (B): the session stays comparable — snapshotFull asserts 200
        // and the snapshot reflects the conversation with no duplicated cell.
        const snap = await snapshotFull(h.origin, convId);
        const rawIds = snap.orderedMessages.map((mm) => mm.rawId);
        assert.equal(new Set(rawIds).size, rawIds.length, "the snapshot carries no duplicated cell");
        assert.ok(snap.messages.some((mm) => (mm.text ?? "").includes(m("user", 3).content)), "the snapshot shows the delta");
    } finally {
        await h.close(h.store);
    }
});

test("#9355 B1: fork a pre-fold rid on a COMPACTED parent — child must get the full pre-fold prefix, never a silently truncated one", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        const seed = await seedParent(h.base, "pb1");
        await settle(h.store, "pb1");

        const snapBefore = await snapshotFull(h.origin, "pb1");
        assert.equal(snapBefore.orderedMessages.length, 6, "seeded parent holds 6 cells (#9675: the echoed reply is a cell)");
        // Fold the head (rid 1-2) through the real tool channel — this is the
        // compaction that prunes the parent's byRaw to live ids (r3..r6 + summary).
        const foldStart = snapBefore.orderedMessages[0]!.ref!;
        const foldEnd = snapBefore.orderedMessages[1]!.ref!;
        await compressTool(h.origin, "pb1", foldStart, foldEnd, "B1 folded the head cells. " + "b".repeat(64), "call-pb1-fold");
        await settle(h.store, "pb1");

        // Informational: does the compress-tool fold prune the folded head ref
        // from the parent's byRaw? (Empirically NO — the kernel compress tool
        // keeps folded refs citable; only NATIVE compaction's pruneRefsToLiveIds
        // drops them. So the fork byRaw filter still sees the folded rid.)
        const parentAfter = peekSession("pb1")!;
        const headRid = snapBefore.orderedRids![0]!;
        const headRefAfterFold = parentAfter.state.messageRefs.byRaw[`r${headRid}`];
        logs.push(`B1-PROBE head rid ${headRid} byRaw after fold = ${String(headRefAfterFold)}`);

        // Fork at rid 4 — a tail message whose PREFIX (rid 1-4) spans the fold.
        // The resolver finds rid 4's birth I-op; the at-W view is the pre-fold
        // conversation [m1..m4]. The child must inherit ALL of it.
        const forkRid = snapBefore.orderedRids![4]!; // a4 — the tail message whose prefix spans the fold
        const anchorRawId = snapBefore.orderedMessages![4]!.rawId;
        const forkTime = snapBefore.timestamps?.[anchorRawId];
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "pb1", childConversationId: "cb1", idempotencyKey: "fork:cb1",
            forkPoint: forkTime === undefined ? { rid: forkRid } : { rid: forkRid, time: forkTime },
        });
        assert.equal(status, 201, JSON.stringify(body));

        // The child's served conversation must be the FULL pre-fold prefix
        // [u1,a2,u3,reply1,a4], not a silent truncation to the still-live tail.
        const childSnap = await snapshotFull(h.origin, "cb1");
        const childTexts = childSnap.messages.map((msg) => bareText(msg.text));
        assert.deepEqual(childTexts, [
            ...HISTORY.slice(0, 3).map((msg) => msg.content), bareText(seed.reply1), HISTORY[3]!.content,
        ], "child must serve the full pre-fold prefix; a truncated prefix is the B1 silent-data-loss bug");
    } finally {
        await h.close(h.store);
    }
});


// #9355 B1 (deadRefs path): native compaction prunes folded rows from byRaw and
// tombstones their refs into deadRefs (pruneRefsToLiveIds). Real native
// compaction needs >=20 known refs plus an active block (REWRITE_MIN_KNOWN_REFS
// = 20), so it cannot be driven through this 5-cell harness. Instead we
// hand-build the EXACT post-compaction state - drop the byRaw/byRef entry of the
// head row and tombstone its ref into deadRefs - and assert the fork still
// carries it. This pins the deadRefs branch of isCitedRow: without it the head
// row is silently truncated out of the child (the B1 data-loss bug).
test("#9355 B1 (deadRefs): a compaction-pruned ref tombstoned in deadRefs must still fork into the child prefix", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        const seed = await seedParent(h.base, "pb1");
        await settle(h.store, "pb1");

        const snapBefore = await snapshotFull(h.origin, "pb1");
        assert.equal(snapBefore.orderedMessages.length, 6, "seeded parent holds 6 cells (#9675: the echoed reply is a cell)");

        // Hand-build the post-native-compaction state for the head row.
        const parent = peekSession("pb1")!;
        const head = snapBefore.orderedMessages[0]!;
        const headRawId = head.rawId;
        const headRef = head.ref!;
        assert.equal(parent.state.messageRefs.byRaw[headRawId], headRef, "precondition: head row is cited before the simulated prune");
        delete parent.state.messageRefs.byRaw[headRawId];
        delete parent.state.messageRefs.byRef[headRef];
        parent.state.deadRefs = [...(parent.state.deadRefs ?? []), headRef];
        assert.equal(parent.state.messageRefs.byRaw[headRawId], undefined, "the simulated prune dropped the head row from byRaw");

        // Fork at the same point as the compress-tool B1 test - the prefix spans
        // the pruned head row. The child must still serve the FULL prefix.
        const forkRid = snapBefore.orderedRids![4]!;
        const anchorRawId = snapBefore.orderedMessages![4]!.rawId;
        const forkTime = snapBefore.timestamps?.[anchorRawId];
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "pb1", childConversationId: "cb1", idempotencyKey: "fork:cb1",
            forkPoint: forkTime === undefined ? { rid: forkRid } : { rid: forkRid, time: forkTime },
        });
        assert.equal(status, 201, JSON.stringify(body));

        const childSnap = await snapshotFull(h.origin, "cb1");
        const childTexts = childSnap.messages.map((msg) => bareText(msg.text));
        assert.deepEqual(childTexts, [
            ...HISTORY.slice(0, 3).map((msg) => msg.content), bareText(seed.reply1), HISTORY[3]!.content,
        ], "child must serve the full prefix even though the head ref lives only in deadRefs");
    } finally {
        await h.close(h.store);
    }
});

// #9526 review (point-cut scoping): a compress-tool fold that lands AFTER the
// fork point must not ride the fork. The child's world ends at the cut: its ref
// namespace is seeded from the prefix only, so inheriting a block whose coverage
// crosses the cut would carry a summary of content the child never received -
// and the fold op never entered the child's published flow, so the inherited
// coverage refs dangle the moment the child's ledger replays from scratch.
// Pre-#9526 the some-in/some-out crossing filter dropped such blocks; the
// root fix keeps that filter verbatim as the point-cut (!forkToNow) branch —
// fork-to-now copies the parent's blocks verbatim instead of re-matching —
// so the crossing exclusion still holds at the cut.
test("#9526: point-cut fork after a compress-tool fold — a block crossing the cut is NOT inherited", async () => {
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        // #9633: a wholesale branch resend against a non-empty ledger is
        // retired — seed with the production [anchor+delta] shape the #8994
        // test pins: turn 1 books the branch head plus its stamped reply;
        // turn 2 echoes the stamped reply (the fork point) and sends only the
        // fresh tail. This keeps the test green on the strict #9633 contract
        // and under either #9633 follow-up (#9642 / #9644).
        const post = (messages: Array<Record<string, unknown>>) =>
            fetch(h.base, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "pc1" },
                body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: false, messages }),
            });
        const res1 = await post(HISTORY.slice(0, 3));
        assert.equal(res1.status, 200);
        const reply1 = ((await res1.json()) as { choices: Array<{ message: { content: string } }> }).choices[0].message.content;
        assert.ok(reply1.includes('dir="res"'), "turn 1's reply carries the server dir=res stamp");
        const res2 = await post([{ role: "assistant", content: reply1 }, m("user", 5)]);
        assert.equal(res2.status, 200, `turn 2: ${res2.status}`);
        await settle(h.store, "pc1");

        const snapBefore = await snapshotFull(h.origin, "pc1");
        // The stamped reply1 books as a mid-conversation cell (r4); the trailing
        // turn-2 reply is not a snapshot cell (the #8994 state-view check covers
        // it), so the parent holds 5 cells: head 3 + stamped reply + tail.
        assert.equal(snapBefore.orderedMessages.length, 5, "seeded parent holds 5 cells (head 3 + stamped reply + tail)");
        {
            const bytesOf = h.store.egressOpLogStore()!.egressStateView("pc1").map((r2) => r2.bytes ?? "");
            assert.ok(bytesOf.some((b) => b.includes("answer-2")), "the turn-2 reply books into the egress state view");
        }

        // Fold rid 2-4 — the block straddles the cut at rid 3: r2,r3 land
        // inside the child's future world, r4 (the turn-1 reply) outside. The
        // tail cell (r5,u5) stays outside the folded range.
        const foldStart = snapBefore.orderedMessages[1]!.ref!;
        const foldEnd = snapBefore.orderedMessages[3]!.ref!;
        await compressTool(h.origin, "pc1", foldStart, foldEnd, "pc1 folded the tail cells. " + "p".repeat(64), "call-pc1-fold");
        await settle(h.store, "pc1");

        const parentAfterFold = peekSession("pc1")!;
        assert.ok(parentAfterFold.state.blocks.some((b) => b.active), "precondition: the fold booked an active block on the parent");

        // Point cut at rid 3: the child's world is the raw prefix [m1..m3].
        const forkRid = snapBefore.orderedRids![2]!; // rid 3
        const anchorRawId = snapBefore.orderedMessages![2]!.rawId;
        const forkTime = snapBefore.timestamps?.[anchorRawId];
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "pc1", childConversationId: "cc1", idempotencyKey: "fork:cc1",
            forkPoint: forkTime === undefined ? { rid: forkRid } : { rid: forkRid, time: forkTime },
        });
        assert.equal(status, 201, JSON.stringify(body));

        // The fold's block straddles the cut (some coverage inside, some
        // outside) -> crossing, not a clean match: status "expanded", zero
        // inherited blocks. Inheriting it (status "exact") is the over-inclusion
        // bug: the child would carry a summary of content it never received.
        assert.equal(body.status, "expanded", `a block straddling the cut must mark the fork expanded, got ${String(body.status)}`);
        const inherited = (body.inheritedBlocks ?? []) as Array<{ id: string }>;
        assert.equal(inherited.length, 0, `no block may be inherited when its coverage crosses the cut, got ${JSON.stringify(inherited)}`);
        const childSession = peekSession("cc1")!;
        assert.equal(childSession.state.blocks.filter((b) => b.active).length, 0, "the child holds no active blocks after a point-cut fork");

        // The child serves its raw pre-cut prefix [m1..m3] verbatim.
        const childSnap = await snapshotFull(h.origin, "cc1");
        const childTexts = childSnap.messages.map((msg) => bareText(msg.text));
        assert.deepEqual(childTexts, HISTORY.slice(0, 3).map((msg) => msg.content),
            "child must serve the raw pre-cut prefix; the folded rows live outside the child's world");

        // The parent keeps its folded state — the cut child never mutated it.
        assert.ok(peekSession("pc1")!.state.blocks.some((b) => b.active), "the parent still holds its folded block");
    } finally {
        await h.close(h.store);
    }
});

// #9355 review fix: time-only anchor path (egressResolveForkOpSeq time branch)
test("#9355 time-anchor: fork with only time (no rid) resolves to op_seq <= time", { timeout: 60_000 }, async () => {
    // The time-only anchor path is for clients that don't have rid (e.g., external systems).
    // egressResolveForkOpSeq(time) → MAX(op_seq) WHERE created_at <= time
    const logs: string[] = [];
    const h = await harness(logs);
    try {
        // Seed a parent with two turns at different times
        const reply1 = await turn(h.base, "parent", HISTORY.slice(0, 3));
        await settle(h.store, "parent");

        // Wait a bit to ensure time advances
        await new Promise(resolve => setTimeout(resolve, 100));
        const midTime = Date.now();

        await turn(h.base, "parent", HISTORY.slice(0, 5));
        await settle(h.store, "parent");

        // Fork with time-only anchor (no rid) - should fork at midTime
        const { status, body } = await postFork(h.origin, {
            parentConversationId: "parent",
            childConversationId: "child-time",
            childModel: MODEL,
            forkPoint: { time: midTime },  // time-only, no rid
            idempotencyKey: "fork-time-anchor-test",
        });
        assert.equal(status, 201, JSON.stringify(body));
        assert.ok(body.forkOpSeq, "forkOpSeq should be set");
        
        // Verify the child got only the first turn (3 messages + the reply
        // booked before midTime) at midTime, not all 5 (#9675: the reply is a
        // cell once the next turn echoes it — and the time cut includes it).
        const childSnap = await snapshotFull(h.origin, "child-time");
        assert.deepEqual(
            childSnap.messages.map(m => bareText(m.text)),
            [...HISTORY.slice(0, 3).map(m => m.content), bareText(reply1)],
            "child must serve only the prefix at midTime (first turn), not the full history"
        );
    } finally {
        await h.close(h.store);
    }
});
