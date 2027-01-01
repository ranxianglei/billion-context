import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmrf } from "./tmp-rm.ts";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions, _resetSessionsForTest } from "../src/session.ts";
import { CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX, CODEX_COMPACT_ID_PREFIX, CODEX_COMPACT_SENTINEL, nativeCompactionKey } from "../src/codex-compact.ts";
import { egressPlaneGateOn } from "../src/knobs.ts";
import { clientReplyFromProxy } from "./helpers/egress-echo.js";

// Issue #2372 / #9403 regression: codex's LOCAL auto-compaction (rollout
// event type:"compacted") never transits the proxy — no compaction_trigger
// item, no /responses/compact call. The next request replays [compaction
// summary, retained tail…] against the SAME session id, so the folded head's
// covered ids are absent from the resent view.
//
// #9403 doctrine (owner ruling): under eg-on (the production default) the
// ledger (op log) is the content source of truth and is NEVER compressed — it
// retains every covered row. bili tracks folded content through the anchor
// (fold) mechanism; as long as the anchors are not lost, a client local
// compaction is just an ordinary new message stream and the existing chain
// covers it. So these tests assert the ANCHOR behavior under eg-on: the fold
// anchor survives the compacted replay, refs stay stable (no drift, no
// re-seed), no per-wire rebase fires, and the session keeps working. The
// former per-wire rebase assertions (blocks->0 / refs re-seeded / native
// CompactionBoundary) were removed — that mechanism was rejected for eg-on and
// is NOT re-added to lane-run (see #9403, PR #9393 closed). The negative tests
// below (non-codex / no-summary / intact-history shapes) already assert "no
// rebase", which is exactly the anchor behavior.
//
// eg-off has no ledger to retain the covered ids, so a compacted replay there
// deactivates the fold (the #2372 drift); the eg-on-specific tests are gated
// with egressPlaneGateOn() and skipped when the plane is off.

const CODEX_UA = "codex_cli_rs/0.21.0 (Ubuntu 24.04; x86_64)";

function sse(type: string, data: unknown): string {
    return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function completed(inputTokens: number): string {
    return sse("response.completed", {
        response: { id: "resp_done", status: "completed", output: [], usage: { input_tokens: inputTokens, output_tokens: 5, total_tokens: inputTokens + 5 } },
    });
}

function fcEvents(callId: string, args: string): string {
    return [
        sse("response.output_item.added", { item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name: "compress" }, output_index: 0 }),
        sse("response.function_call_arguments.delta", { item_id: `fc_${callId}`, delta: args }),
        sse("response.output_item.done", { item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name: "compress", arguments: args }, output_index: 0 }),
    ].join("");
}

// A genuine assistant MESSAGE reply. Under eg-on the proxy consumes the compress
// function_call (it drives the fold) and emits only an unstamped compression
// marker, which is NOT a model-reply anchor — a turn-2 forking on it bootstraps
// against the non-empty ledger (#9633). A real message gets the res stamp + a
// reasoning anchor, giving the next turn a genuine fork point.
function msgEvents(id: string, text: string): string {
    return [
        sse("response.output_item.added", { item: { type: "message", id, role: "assistant", status: "in_progress", content: [] }, output_index: 0 }),
        sse("response.output_text.delta", { item_id: id, output_index: 0, content_index: 0, delta: text }),
        sse("response.output_text.done", { item_id: id, output_index: 0, content_index: 0, text }),
        sse("response.output_item.done", { item: { type: "message", id, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }, output_index: 0 }),
    ].join("");
}

// 14 messages at ~1100 tokens each (~15.4K total, under the 30K window —
// preflight stays off for the seed turn). The kernel protects the last 5
// messages and a 5K-token tail, so with the first 9 at ~9.9K tokens they sit
// above the tail floor and the fold covers 9 raw ids — above the 8-id
// detection floor, decimated by the compacted replay (summary + last 2).
function seedInput() {
    return Array.from({ length: 14 }, (_, i) => ({
        type: "message",
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Message ${i} of the folded conversation. ` + `FILLER_${i}_content_`.repeat(230),
    }));
}

function compactedInput() {
    return [
        {
            type: "message",
            role: "user",
            content: `${CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX} of the conversation so far, as context for continuing. The work established the test harness, drove one fold, and then codex compacted locally. Continue with the retained tail.`,
        },
        seedInput()[12],
        seedInput()[13],
    ];
}

type Harness = {
    url: string;
    bodies: string[];
    store: SessionStore;
    close: () => Promise<void>;
};

async function startHarness(dir?: string): Promise<Harness> {
    const bodies: string[] = [];
    // Each harness gets its OWN store dir: the no-dir default is a single shared
    // per-process test dir, so the eg-on egress ledger (keyed by session_id) would
    // leak across tests and a later seed would bootstrap against a NON-EMPTY
    // ledger (#9633). Isolation keeps every test's first turn a fresh bootstrap.
    const ownedDir = dir === undefined ? mkdtempSync(join(tmpdir(), "bili-local-compaction-")) : undefined;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            bodies.push(raw);
            if (bodies.length === 1) {
                const compressArgs = JSON.stringify({
                    content: [
                        {
                            startId: "m00001",
                            endId: "m00009",
                            topic: "folded head",
                            summary: "MAIN-SUMMARY-SETUP-CONTEXT-FOLDED-BY-COMPRESSION-LONG-ENOUGH-FOR-KERNEL-MIN-LENGTH-CHECK",
                        },
                    ],
                });
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                res.write(fcEvents("call_p", compressArgs));
                res.write(msgEvents("msg_seed", "Seed reply."));
                res.write(completed(3000));
            } else {
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                res.write(msgEvents(`msg_turn_${bodies.length}`, "Continued reply."));
                res.write(completed(800));
            }
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const store = new SessionStore({ dir: dir ?? ownedDir, enabled: true });
    _setStoreForTest(store);
    setRegistryForTest({});
    _resetSessionsForTest();
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-resp": { context: 30_000 } } } },
        modelContextLimit: 30_000,
        kernelConfig: defaultConfig(30_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    });
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    return {
        url: `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/responses`,
        bodies,
        store,
        close: async () => {
            proxy.close();
            proxy.closeIdleConnections?.();
            await once(proxy, "close");
            upstream.close();
            upstream.closeIdleConnections?.();
            await once(upstream, "close");
            store.closeQuietly();
            if (ownedDir !== undefined) rmrf(ownedDir);
        },
    };
}

async function seedFoldedSession(h: Harness): Promise<unknown[]> {
    const r = await fetch(h.url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": CODEX_UA },
        body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: "codex-sess-a", instructions: "You are the test coding agent.", input: seedInput() }),
    });
    assert.equal(r.status, 200);
    const seedText = await r.text();
    const s = listSessions().find((x) => x.meta.label === "codex-sess-a");
    assert.ok(s, "seed session exists");
    assert.ok((s!.state.blocks ?? []).some((b) => b.active), "seed session has an active fold");
    // The stamped seed reply is the fork point: eg-on needs the turn-1 assistant
    // echo (with its reasoning anchor) before any turn-2 user item, exactly as
    // codex-turn-isolation.test.ts does.
    const echo = clientReplyFromProxy("responses", seedText, true);
    assert.ok(Array.isArray(echo) && echo.length > 0, "seed reply echoes output items");
    // Booking turn: fork on the stamped seed reply so the ledger books it, and
    // receive a genuine assistant MESSAGE reply (the mock's turn-2+ message). A
    // message reply is booked as a messageRef immediately, so the echo we return
    // is an ALREADY-BOOKED, latest-issued anchor: a test turn-2 forking on it
    // re-uses existing refs (no drift / no re-seed) instead of booking the echoed
    // reply as a brand-new ref. Without this, the first turn-2 books the seed
    // reply as a new ref and the refs-stability assertions drift by one.
    const r2 = await fetch(h.url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": CODEX_UA },
        body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: "codex-sess-a", instructions: "You are the test coding agent.", input: [...seedInput(), ...echo] }),
    });
    assert.equal(r2.status, 200, "booking turn succeeds");
    await r2.text();
    // Return the SEED reply echo (now booked as a ref by the booking turn), not
    // the booking reply: a test turn-2 forking on this already-booked anchor
    // re-uses its ref (no drift). The booking reply is an orphan the eg-on
    // reconcile path retires when the client forks on the older received anchor.
    return echo;
}

test("drift pin: codex local-compaction summary template header is versioned (#2372)", () => {
    assert.equal(
        CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX,
        "Another language model started to solve this problem and produced a summary",
    );
});

test("opaque native compaction with a pending epoch is handled transparently by the anchor mechanism under eg-on", async (t) => {
    if (!egressPlaneGateOn()) { t.skip("eg-on anchor mechanism only; the eg-off rebase path was removed by owner ruling (#9403)"); return; }
    const dir = mkdtempSync(join(tmpdir(), "bili-native-checkpoint-"));
    const h = await startHarness(dir);
    try {
        await seedFoldedSession(h);
        const session = listSessions().find(s => s.meta.label === "codex-sess-a")!;
        for (const block of session.state.blocks) {
            block.effectiveMessageIds = block.effectiveMessageIds.slice(0, 4);
            block.directMessageIds = block.directMessageIds.slice(0, 4);
        }
        session.metadata.foldEpochConfirmPending = true;
        session.stats.lastInputTokens = 299_686;
        session.stats.lastInputTokensSource = "usage";
        const refsBefore = { ...session.state.messageRefs.byRaw };
        const checkpoint = { type: "compaction", id: "native-checkpoint", encrypted_content: "opaque-native-checkpoint-payload" };
        const input = [checkpoint, ...seedInput().slice(-2)];
        const send = async (items: unknown[]) => {
            const response = await fetch(h.url, {
                method: "POST", headers: { "content-type": "application/json", "user-agent": CODEX_UA },
                body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: "codex-sess-a", input: items }),
            });
            const body = await response.text(); assert.equal(response.status, 200, body);
        };
        await send(input);
        // #9403 anchor mechanism: the ledger is the content source of truth and
        // is never compressed, so an opaque native checkpoint with fewer than
        // eight missing ids does NOT consume/reset the fold epoch. The fold
        // anchor survives and refs stay stable. (The former rebase assertions
        // blocks->0 / nativeCompactionAt / codexNativeCompactionKey persistence
        // are dropped — that per-wire mechanism was rejected for eg-on.)
        assert.ok(session.state.blocks.some(block => block.active), "fold anchor survives the opaque checkpoint");
        assert.deepEqual(session.state.messageRefs.byRaw, refsBefore, "refs are stable — no drift");
        assert.ok(h.bodies.at(-1)!.includes(checkpoint.encrypted_content), "native blob is forwarded verbatim");
        // Continued work: the pending epoch resolves as the ledger processes the
        // stream, and the fold stays active for further work.
        const continued = [...input, ...Array.from({ length: 8 }, (_, i) => ({ type: "message", role: i % 2 ? "assistant" : "user", content: `Post-checkpoint message ${i}. ` + "retained decision ".repeat(200) }))];
        await send(continued);
        assert.equal(session.metadata.foldEpochConfirmPending, undefined, "pending epoch resolves as the ledger processes the stream");
        assert.ok(session.state.blocks.some(block => block.active), "fold stays active after continued work");
        // A hot echo of the same stream keeps refs stable (append-only ledger).
        const refsAfter = { ...session.state.messageRefs.byRaw };
        await send(continued);
        assert.deepEqual(session.state.messageRefs.byRaw, refsAfter, "hot checkpoint echo keeps stable refs");
    } finally { await h.close(); rmrf(dir); }
});

test("native checkpoint identity excludes bili carriers and malformed input, and follows the last native checkpoint", () => {
    const native = (encrypted_content: string) => ({ type: "compaction", encrypted_content });
    const first = native("opaque-first"), last = native("opaque-last");
    const bili = { ...native("bili"), id: `${CODEX_COMPACT_ID_PREFIX}echo` };
    for (const input of [undefined, {}, [null], [native("")], [bili], [native(`${CODEX_COMPACT_SENTINEL}summary`)]]) {
        assert.equal(nativeCompactionKey(input), undefined);
    }
    assert.notEqual(nativeCompactionKey([first]), nativeCompactionKey([last]));
    assert.equal(nativeCompactionKey([first, last, bili]), nativeCompactionKey([last]));
});

test("a non-Codex opaque item does not reset active folds", async () => {
    const h = await startHarness();
    try {
        const seedEcho = await seedFoldedSession(h);
        const session = listSessions().find(s => s.meta.label === "codex-sess-a")!;
        const ids = session.state.blocks.map(block => block.blockId);
        const response = await fetch(h.url, {
            method: "POST", headers: { "content-type": "application/json", "user-agent": "ordinary-responses-client" },
            body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: "codex-sess-a", input: [
                { type: "compaction", encrypted_content: "opaque-client-data" }, ...seedInput(), ...seedEcho,
            ] }),
        });
        assert.equal(response.status, 200, await response.text());
        assert.deepEqual(session.state.blocks.map(block => block.blockId), ids);
        assert.equal(session.metadata.codexNativeCompactionKey, undefined);
    } finally { await h.close(); }
});

test("first observing an older native checkpoint preserves fully covered folds", async () => {
    const h = await startHarness();
    try {
        const seedEcho = await seedFoldedSession(h);
        const session = listSessions().find(s => s.meta.label === "codex-sess-a")!;
        const ids = session.state.blocks.map(block => block.blockId);
        const refsBefore = { ...session.state.messageRefs.byRaw };
        const response = await fetch(h.url, {
            method: "POST", headers: { "content-type": "application/json", "user-agent": CODEX_UA },
            body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: "codex-sess-a", input: [
                { type: "compaction", encrypted_content: "older-native-checkpoint" }, ...seedInput(), ...seedEcho,
            ] }),
        });
        assert.equal(response.status, 200, await response.text());
        // #9403 anchor mechanism: a checkpoint that is NOT newer than the fold
        // changes nothing. The fully covered fold is preserved, refs are not
        // re-seeded, and no rebase boundary is written. (The former rebase
        // assertion `codexNativeCompactionKey` is dropped — that per-wire
        // mechanism was rejected for eg-on by the owner; the anchor mechanism
        // needs no checkpoint identity because the ledger already retains all
        // covered content.)
        assert.deepEqual(session.state.blocks.map(block => block.blockId), ids, "fully covered folds are preserved");
        assert.ok(session.state.blocks.some(block => block.active), "the preserved fold stays active");
        assert.deepEqual(session.state.messageRefs.byRaw, refsBefore, "refs are stable — no drift, no re-seed");
        assert.equal(session.metadata.nativeCompactionBoundary, undefined, "no rebase boundary — anchor mechanism, not per-wire rebase");
        assert.equal(session.metadata.nativeCompactionAt, undefined);
    } finally { await h.close(); }
});

test("e2e #2372: codex replaying [summary, retained tail] is handled transparently by the anchor mechanism under eg-on (#9403)", async (t) => {
    if (!egressPlaneGateOn()) { t.skip("eg-on anchor mechanism only; the eg-off rebase path was removed by owner ruling (#9403)"); return; }
    const h = await startHarness();
    try {
        await seedFoldedSession(h);
        const before = listSessions().find((x) => x.meta.label === "codex-sess-a")!;
        const coveredBefore = new Set(before.state.blocks.flatMap((b) => (b.active ? b.effectiveMessageIds : [])));
        assert.ok(coveredBefore.size >= 8, `seed fold covers >=8 ids (got ${coveredBefore.size})`);
        const refsBefore = { ...before.state.messageRefs.byRaw };

        // The compacted replay: same session id, codex UA, summary + retained
        // tail. Under eg-on the ledger is the content source of truth and is
        // never compressed, so this is just an ordinary new message stream: the
        // fold anchor survives, refs stay stable (no drift), and no per-wire
        // rebase fires. (The former rebase assertions — blocks->0, refs
        // re-seeded to 4, nativeCompactionBoundary/At — are dropped: that
        // mechanism was rejected for eg-on by the owner; #9403.)
        const r = await fetch(h.url, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": CODEX_UA },
            body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: "codex-sess-a", instructions: "You are the test coding agent.", input: compactedInput() }),
        });
        assert.equal(r.status, 200, "compacted replay request succeeds");
        await r.text();

        const s = listSessions().find((x) => x.meta.label === "codex-sess-a")!;
        assert.ok((s.state.blocks ?? []).some((b) => b.active), "fold anchor survives the compacted replay (anchors are not lost)");
        const coveredAfter = new Set(s.state.blocks.flatMap((b) => (b.active ? b.effectiveMessageIds : [])));
        for (const id of coveredBefore) assert.ok(coveredAfter.has(id), `covered id ${id} is still covered after the replay`);
        assert.deepEqual(s.state.messageRefs.byRaw, refsBefore, "refs are stable — no drift, no re-seed");
        assert.equal(s.metadata.nativeCompactionBoundary, undefined, "no rebase boundary — anchor mechanism, not per-wire rebase");
        assert.equal(s.metadata.nativeCompactionAt, undefined);

        // The compacted view actually reached the upstream (summary + tail).
        const forward = h.bodies[h.bodies.length - 1];
        assert.ok(forward.includes(CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX), "compaction summary forwarded upstream");
        assert.ok(forward.includes("FILLER_13_"), "retained tail forwarded upstream");

        // The session keeps working afterwards (append + forward); the fold stays
        // active and refs accumulate append-only (never reset).
        const r2 = await fetch(h.url, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": CODEX_UA },
            body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: "codex-sess-a", instructions: "You are the test coding agent.", input: [...compactedInput(), { type: "message", role: "user", content: "Post-compaction turn continues fine." }] }),
        });
        assert.equal(r2.status, 200, "post-compaction turn succeeds");
        await r2.text();
        const s2 = listSessions().find((x) => x.meta.label === "codex-sess-a")!;
        assert.ok((s2.state.blocks ?? []).some((b) => b.active), "fold anchor still active after the post-compaction turn");
        assert.ok(Object.keys(s2.state.messageRefs.byRaw).length >= Object.keys(refsBefore).length, "refs accumulate append-only (never reset)");
    } finally {
        await h.close();
    }
});

test("negative #2372: non-codex UA with the same compacted shape does NOT rebase", async () => {
    const h = await startHarness();
    try {
        const seedEcho = await seedFoldedSession(h);
        const r = await fetch(h.url, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "TraeCode/2.4.3 (Linux; x86_64)" },
            body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: "codex-sess-a", instructions: "You are the test coding agent.", input: [...compactedInput(), ...seedEcho] }),
        });
        assert.equal(r.status, 200);
        await r.text();
        const s = listSessions().find((x) => x.meta.label === "codex-sess-a")!;
        // No rebase: the boundary is unset and the ref map is NOT re-seeded.
        // (The kernel's own syncBlocks may still deactivate the fully-drifted
        // block — the benign same-session path — so block liveness is not the
        // discriminator here; the ref map and boundary are.)
        assert.ok(s.metadata.nativeCompactionBoundary === undefined, "no boundary recorded for a non-codex client");
        assert.ok(Object.keys(s.state.messageRefs.byRaw).length > 4, `ref map not re-seeded (got ${Object.keys(s.state.messageRefs.byRaw).length} ids — rebase would leave exactly 4)`);
    } finally {
        await h.close();
    }
});

test("negative #2372: codex UA + decimated coverage but no summary template does NOT rebase (#1195 churn path stays on fold-reconcile)", async () => {
    const h = await startHarness();
    try {
        const seedEcho = await seedFoldedSession(h);
        const r = await fetch(h.url, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": CODEX_UA },
            body: JSON.stringify({
                model: "gpt-resp",
                stream: true,
                session_id: "codex-sess-a",
                instructions: "You are the test coding agent.",
                input: [
                    { type: "message", role: "user", content: "A different rewritten head — no codex template here. " + "HEAD_.repeat".repeat(40) },
                    seedInput()[12],
                    seedInput()[13],
                    ...seedEcho,
                ],
            }),
        });
        assert.equal(r.status, 200);
        await r.text();
        const s = listSessions().find((x) => x.meta.label === "codex-sess-a")!;
        assert.ok(s.metadata.nativeCompactionBoundary === undefined, "no boundary without the summary template");
    } finally {
        await h.close();
    }
});

test("negative #2372: user pasting the template text while history is intact does NOT rebase", async () => {
    const h = await startHarness();
    try {
        const seedEcho = await seedFoldedSession(h);
        const r = await fetch(h.url, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": CODEX_UA },
            body: JSON.stringify({
                model: "gpt-resp",
                stream: true,
                session_id: "codex-sess-a",
                instructions: "You are the test coding agent.",
                input: [...seedInput(), ...seedEcho, { type: "message", role: "user", content: `${CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX} that a colleague pasted into the chat for reference — not a compaction boundary.` }],
            }),
        });
        assert.equal(r.status, 200);
        await r.text();
        const s = listSessions().find((x) => x.meta.label === "codex-sess-a")!;
        assert.ok((s.state.blocks ?? []).some((b) => b.active), "full replay keeps the fold — no gap, no rebase");
        assert.ok(s.metadata.nativeCompactionBoundary === undefined, "no boundary without coverage decimation");
    } finally {
        await h.close();
    }
});
