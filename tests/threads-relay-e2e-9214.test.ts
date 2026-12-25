/**
 * [#9214] threads relay rendering — end-to-end through the REAL proxy.
 *
 * The lane-level tests (threads-relay-9214.test.ts) pin the resolveThreadsRelay
 * decision table + isThreadsBody, and issue2701-threads-continue.test.ts pins tail recording on a
 * create turn. Neither drives the full request path, so the runLane decision
 * wiring (readResponseAnchor ledger tail → reAnchor → threadsOutbound → toWire thread-field
 * patch) was untested. These two e2e rows close that gap:
 *
 *   1. bootstrap sequence: T1 create (full history) bootstraps the ledger;
 *      T2 continue (delta only) assembles base+delta, the record leg is a pure
 *      append, and the tail recorded on T1 makes T2 a CONTINUE — the outbound
 *      carries thread:{type:"continue", previous_message_id:<T1 response id>}
 *      and ONLY the delta. This is the deadlock the dual review found: before
 *      the tail-recording fix every turn was a CREATE.
 *   2. plane off: with the egress plane off there is no ledger to re-anchor to,
 *      so a continue passes the client's own thread field through verbatim
 *      (toWire ...src) instead of emitting CREATE + delta-only, which would
 *      silently truncate the client's upstream thread.
 */

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "bili-threads-relay-e2e-"));
process.env.XDG_STATE_HOME = join(root, "state");
process.env.XDG_CACHE_HOME = join(root, "cache");
process.env.XDG_DATA_HOME = join(root, "data");
process.env.XDG_CONFIG_HOME = join(root, "config");

// [#9270] This suite drives the threads relay against a LIVE ledger (the rig opens a
// real SessionStore with enabled:true). The relay — and the egress seam it depends on —
// is gated on a running sidecar (replicasAvailable), which only exists when the storage
// mode is NOT legacy. The ambient test baseline pins BILI_STORAGE_UNIFIED=legacy
// (tests/preload-storage-baseline.mjs), which leaves this suite with no sidecar and the
// relay silently degrading to verbatim passthrough. Per the baseline's own rule (any
// suite whose assertions depend on a specific storage mode MUST pin it itself), pin
// full here so the rig's live store actually opens a sidecar. Same pattern as
// tests/affinity-unified-store.test.ts.
process.env.BILI_STORAGE_UNIFIED = "full";

const { defaultConfig } = await import("acp-kernel");
const { startServer } = await import("../src/server.ts");
type ProxyOptions = import("../src/config.ts").ProxyOptions;
const { SessionStore, _setStoreForTest } = await import("../src/persist.ts");
const { THREADS_REANCHOR_KEY } = await import("../src/server/threads-lane.ts");
const { _setForTest: setRegistryForTest } = await import("../src/registry.ts");
const { _resetSessionsForTest } = await import("../src/session.ts");

after(() => {
    delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
    rmSync(root, { recursive: true, force: true });
});

function anthropicSse(id: string): string {
    const block = (event: string, data: Record<string, unknown>): string =>
        `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    return (
        block("message_start", { type: "message_start", message: { id, role: "assistant", usage: { input_tokens: 10 } } }) +
        block("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
        block("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }) +
        block("content_block_stop", { type: "content_block_stop", index: 0 }) +
        block("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } }) +
        block("message_stop", { type: "message_stop" })
    );
}

interface Harness {
    proxyPort: number;
    upstreamPort: number;
    forwarded: Record<string, unknown>[];
    store: InstanceType<typeof SessionStore>;
    /** [#9214] M1 test: mode="destroy" makes the upstream reset the connection
     *  (the forward fails) instead of replying 200. */
    upstreamFail: { mode: "ok" | "destroy" };
    close(): Promise<void>;
}

async function startHarness(): Promise<Harness> {
    const forwarded: Record<string, unknown>[] = [];
    const upstreamFail: { mode: "ok" | "destroy" } = { mode: "ok" };
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            forwarded.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
            if (upstreamFail.mode === "destroy") { res.destroy(); return; }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.end(anthropicSse("msg_fixture"));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _resetSessionsForTest();
    // A LIVE store (dir + enabled) is required: egressOpLogStore() returns null
    // without a running sidecar (replicasAvailable), and the egress seam — the
    // whole relay — is gated on it. {enabled:false} would silently fall back to
    // verbatim passthrough and the relay path would never run.
    const store = new SessionStore({ dir: join(root, "sessions-" + Math.random().toString(36).slice(2, 10)), enabled: true, debounceMs: 5 });
    _setStoreForTest(store);
    setRegistryForTest({});
    const routes: ProxyOptions["routes"] = {
        [`http://127.0.0.1:${upstreamPort}`]: { models: { "claude-test": { context: 100_000 } } },
    };
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes,
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        log: false,
        sessionHeader: "x-acp-session",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null, autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
    });
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    return {
        proxyPort,
        upstreamPort,
        forwarded,
        store,
        upstreamFail,
        close: async () => {
            proxy.close();
            proxy.closeIdleConnections?.();
            await once(proxy, "close");
            await new Promise<void>((resolve) => upstream.close(() => resolve()));
        },
    };
}

function post(h: Harness, body: Record<string, unknown>): Promise<Response> {
    return fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

function body(thread: Record<string, unknown> | undefined, promptCacheKey: string, messages: unknown[]): Record<string, unknown> {
    return {
        model: "claude-test",
        max_tokens: 1024,
        stream: true,
        system: "You are a test assistant.",
        prompt_cache_key: promptCacheKey,
        ...(thread ? { thread } : {}),
        messages,
    };
}

test("#9214 bootstrap sequence: create bootstraps the ledger, a delta-only continue is rendered as CONTINUE from the recorded tail", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const h = await startHarness();
    try {
        // T1 — create: full history, bootstraps the ledger (no base yet).
        const r1 = await post(h, body({ type: "create" }, "thread-e2e", [
            { role: "user", content: "hello" },
            { role: "assistant", content: "hi there" },
            { role: "user", content: "q1" },
            { role: "assistant", content: "a1" },
            { role: "user", content: "q2" },
            { role: "assistant", content: "a2" },
            { role: "user", content: "q3" },
            { role: "assistant", content: "a3" },
        ]));
        const r1body = await r1.text();
        assert.equal(r1.status, 200, r1body);
        assert.equal(h.forwarded.length, 1);
        assert.equal((h.forwarded[0]!.thread as { type?: string } | undefined)?.type, "create",
            "T1 create re-anchors upstream to the full history");

        // T2 — continue: delta only. The ledger holds T1's full history, so the
        // relay assembles base+delta, records a pure append, and the tail
        // recorded on T1 (msg_fixture) makes this a CONTINUE — not a re-create.
        const r2 = await post(h, body({ type: "continue", previous_message_id: "stale-client-id" }, "thread-e2e", [
            { role: "user", content: "next question" },
        ]));
        const r2body = await r2.text();
        assert.equal(r2.status, 200, r2body);
        assert.equal(h.forwarded.length, 2);
        const t2 = h.forwarded[1]!;
        const thread = t2.thread as { type?: string; previous_message_id?: string } | undefined;
        assert.equal(thread?.type, "continue",
            `T2 delta-only continue must render as CONTINUE (was CREATE — the deadlock). got ${JSON.stringify(thread)}`);
        assert.equal(thread?.previous_message_id, "msg_fixture",
            "the continue references the tail recorded on T1's response, not the client's stale id");
        const t2msgs = t2.messages as unknown[];
        // 8-msg T1 history: a broken tail slice would send all 9, not 1.
        assert.ok(t2msgs.length <= 3,
            `T2 outbound carries the delta (+ at most a nudge), not the full re-uploaded history; got ${t2msgs.length} messages`);
        // The delta must actually be PRESENT — a mis-slice yielding empty messages would
        // pass a length-only check. The T2 delta is the single user "next question".
        assert.ok(t2msgs.some((m) => JSON.stringify(m).includes("next question")),
            `T2 outbound must carry the client's delta message; got ${JSON.stringify(t2msgs)}`);
        // #9214: the message-threads API fixes `system` AND `tools` at thread
        // creation — a continue must NOT carry either (upstream rejects with
        // thread_unsupported_request: system / : tools). Pin the strip so a
        // regression is caught in CI without a real stateful upstream.
        assert.ok(!("system" in t2),
            `T2 continue must not carry system (fixed at create); keys=${JSON.stringify(Object.keys(t2))}`);
        assert.ok(!("tools" in t2),
            `T2 continue must not carry tools (fixed at create); keys=${JSON.stringify(Object.keys(t2))}`);
    } finally {
        await h.close();
    }
});

test("#9214 plane off: a continue passes the client's own thread field through verbatim (no CREATE + delta-only truncation)", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    const h = await startHarness();
    try {
        const clientThread = { type: "continue", previous_message_id: "msg_client_tail" };
        const r = await post(h, body(clientThread, "thread-plane-off", [
            { role: "user", content: "hello" },
            { role: "assistant", content: "hi" },
            { role: "user", content: "next" },
        ]));
        const rbody = await r.text();
        assert.equal(r.status, 200, rbody);
        assert.equal(h.forwarded.length, 1);
        const thread = h.forwarded[0]!.thread as { type?: string; previous_message_id?: string } | undefined;
        assert.deepEqual(thread, clientThread,
            "plane off leaves the client's thread field intact (verbatim passthrough) — never CREATE + delta-only");
    } finally {
        await h.close();
    }
});

test("#9214 fold guard: a pending re-anchor flag (stamped by an out-of-band compress fold) forces CREATE on the next continue", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const h = await startHarness();
    try {
        // T1 — create: bootstrap the ledger and record the response tail.
        const r1 = await post(h, body({ type: "create" }, "fold-e2e", [
            { role: "user", content: "hello" },
            { role: "assistant", content: "hi there" },
        ]));
        assert.equal(r1.status, 200, await r1.text());
        assert.equal(h.forwarded.length, 1);

        // Discover the session the lane just created, then stamp the re-anchor
        // flag exactly as the plugin's compress-fold writer does (plugin.ts: the
        // fold runs mid-turn and never reaches save(), so it persists the flag
        // in session_ext, not session.metadata).
        let sessionId: string | undefined;
        for (let i = 0; i < 30 && sessionId === undefined; i++) {
            const ids = h.store.unifiedListSessionIds();
            if (ids && ids.length >= 1) sessionId = ids[0]!;
            else await new Promise((res) => setTimeout(res, 10));
        }
        assert.ok(sessionId !== undefined, "the create turn must create a session in the store");
        h.store.setSessionExt(sessionId, THREADS_REANCHOR_KEY, true);

        // T2 — continue: without the flag this would be a CONTINUE (pure append
        // over T1's ledger + a live tail). The pending fold flag must force
        // CREATE so the folded view is re-anchored to upstream.
        const r2 = await post(h, body({ type: "continue", previous_message_id: "msg_fixture" }, "fold-e2e", [
            { role: "user", content: "next question" },
        ]));
        const r2body = await r2.text();
        assert.equal(r2.status, 200, r2body);
        assert.equal(h.forwarded.length, 2);
        const thread = h.forwarded[1]!.thread as { type?: string } | undefined;
        assert.equal(thread?.type, "create",
            `a pending fold flag must force CREATE (re-anchor the folded view), got ${JSON.stringify(thread)}`);
        // The flag is cleared once it has forced a re-anchor.
        assert.ok(h.store.getSessionExt(sessionId, THREADS_REANCHOR_KEY) !== true,
            "the re-anchor flag is cleared after forcing a CREATE");
    } finally {
        await h.close();
    }
});

test("#9214 M2: a continue against an empty ledger fails loud instead of a delta-only CREATE that would truncate the upstream thread", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const h = await startHarness();
    try {
        // The FIRST request on a fresh session is a CONTINUE — the client
        // believes a thread exists, but bili's ledger is empty (lost, an
        // egress/reset was run, or the plane was enabled mid-session). A
        // delta-only CREATE here would orphan the client's entire upstream
        // history; the relay must fail loud (rule 0), not truncate. A legitimate
        // bootstrap is a client CREATE, never a continue.
        const r = await post(h, body({ type: "continue", previous_message_id: "msg_somewhere" }, "m2-empty-e2e", [
            { role: "user", content: "hello" },
        ]));
        const rbody = await r.text();
        assert.ok(r.status >= 400, `continue against an empty ledger must fail loud, got ${r.status}: ${rbody}`);
        assert.equal(h.forwarded.length, 0,
            "nothing may be forwarded upstream — a delta-only CREATE would truncate the client's thread");
    } finally {
        await h.close();
    }
});

test("#9214 M1: a fold re-anchor whose forward fails leaves the flag set, so the retry re-CREATEs instead of CONTINUEing a stale thread", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const h = await startHarness();
    try {
        // T1 — create: bootstrap the ledger and record the response tail.
        const r1 = await post(h, body({ type: "create" }, "m1-fail-e2e", [
            { role: "user", content: "hello" },
            { role: "assistant", content: "hi there" },
        ]));
        assert.equal(r1.status, 200, await r1.text());

        // Discover the session + stamp the fold flag (as the compress-fold writer does).
        let sessionId: string | undefined;
        for (let i = 0; i < 30 && sessionId === undefined; i++) {
            const ids = h.store.unifiedListSessionIds();
            if (ids && ids.length >= 1) sessionId = ids[0]!;
            else await new Promise((res) => setTimeout(res, 10));
        }
        assert.ok(sessionId !== undefined, "the create turn must create a session in the store");
        h.store.setSessionExt(sessionId, THREADS_REANCHOR_KEY, true);

        // T2 — continue: foldPending forces CREATE, but the forward FAILS (the
        // upstream resets the connection). The re-anchor never reaches upstream
        // and the batch never commits at res-done, so the flag MUST stay set —
        // clearing it at decision time would let the retry CONTINUE a stale
        // pre-fold upstream thread (permanent silent divergence).
        h.upstreamFail.mode = "destroy";
        const r2 = await post(h, body({ type: "continue", previous_message_id: "msg_fixture" }, "m1-fail-e2e", [
            { role: "user", content: "next question" },
        ]));
        await r2.text();
        assert.equal(h.store.getSessionExt(sessionId, THREADS_REANCHOR_KEY), true,
            "a failed re-anchor forward must leave the flag set (cleared only when the batch commits at res-done)");

        // T3 — retry: the flag is still set, so this re-CREATEs (not CONTINUE),
        // and the successful forward clears the flag at res-done.
        h.upstreamFail.mode = "ok";
        const r3 = await post(h, body({ type: "continue", previous_message_id: "msg_fixture" }, "m1-fail-e2e", [
            { role: "user", content: "next question" },
        ]));
        assert.equal(r3.status, 200, await r3.text());
        const thread = h.forwarded[h.forwarded.length - 1]!.thread as { type?: string } | undefined;
        assert.equal(thread?.type, "create",
            `the retry must re-CREATE while the flag is set, got ${JSON.stringify(thread)}`);
        assert.ok(h.store.getSessionExt(sessionId, THREADS_REANCHOR_KEY) !== true,
            "the successful retry clears the flag at res-done");
    } finally {
        await h.close();
    }
});
