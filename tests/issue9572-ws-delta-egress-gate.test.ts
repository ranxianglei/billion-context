// #9572: the egress yield gate for #4804 WS delta continuation gets its
// differential pin.
//
// Background (#9559 / PR #9562): the #4804 anchored prefix renderer was
// restored into the lane spine, consuming the neutral LaneArgs fact
// `wsAnchoredTailSig` that the client entry (handle.ts) publishes from the
// WS-request symbol, gated by `!egressPlaneActive`. Under the egress plane
// the legacy renderer yields and continuation belongs to the #9382 ledger
// delta lane (wire body carries the delta input plus
// previous_response_id; body/echo details are #9382's own contract;
// content authority is the egress flow table). Both
// reviews of #9562 flagged the one uncovered branch: the yield gate itself —
// every existing suite pins the plane OFF, so the gate had zero runtime
// coverage.
//
// Design — ONE fixture factory, TWO legs, the ONLY difference is the gate
// env (the plane is read per call and node:test runs top-level tests
// sequentially, so flipping the env between tests is sound; the storage /
// rollout env is identical for both legs and set at module load):
//   OFF leg (positive control): the identical flow fires the anchored
//     renderer — wsDeltaTurns >= 1, the wire body carries prefix + echoed
//     previous output + new tail (the merged #4804 assertions).
//   ON leg: the identical flow yields — no wsDeltaTurns at all, the turn
//     completes through the egress machinery, and the wire shows the #9382
//     ledger-delta takeover (previous_response_id stamped, delta-only input,
//     tail booked into the flow table).
// The differential is airtight by construction: the inbound short-circuit's
// eligibility (responses-ws.ts deltaEligible) does NOT consult the plane
// gate — its inputs (feature flag, checkpoint id + tailSig, echoable
// outputs) are byte-identical across the two legs — so the OFF leg's fired
// renderer proves the flow stamps the request, and the ON leg's missing
// renderer side effects prove the gate suppressed it.
//
// Why the gate is load-bearing, not just authority hygiene: an egress
// session's canonical transcript lives in the egress flow table and the
// unified transcript tail stays empty (measured: 3 flow rows but 0 tail
// seqs five seconds after turn 1). Without the gate, the anchored render
// would fail deterministically ("transcript-empty" →
// SnapshotAnchorFallbackError → 400 + history.clear()) and EVERY egress-
// plane continuation would bounce into a full replay. The gate converts
// that dead end into the clean ledger-delta takeover pinned here.
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { peekSession } from "../src/session.ts";
import type { ProxyOptions } from "../src/config.ts";
import { validateCodexResponsesWsCreate } from "./wire-contract-fakes.ts";

// Storage / rollout shape is identical for both legs; only the plane gate
// differs and is flipped per test by the fixture. Unified FULL mode + forced
// 7-table DDL so the egress flow table exists on the ON leg exactly like
// production; no zstd, no debounce so the probes settle immediately.
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9572-gate-home-"));
process.env.XDG_STATE_HOME = testHome;
process.env.XDG_DATA_HOME = testHome;
process.env.XDG_CACHE_HOME = testHome;
process.env.BILI_PERSIST_DEBOUNCE_MS = "0";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_CONFIG_FILE = path.join(testHome, "no-such-bili-config.json");
process.env.BILI_ROLLOUT_WS_DELTA_CONTINUATION = "1";

type Item = Record<string, unknown>;
const user = (text: string): Item => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });

async function fixture(gate: "off" | "on") {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = gate === "on" ? "1" : "0";
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9572-gate-"));
    _setStoreForTest(new SessionStore({ dir: path.join(tmp, "sessions"), enabled: true, debounceMs: 0 }));
    setRegistryForTest({});
    const rows: Array<{ request: Item; headers: http.IncomingHttpHeaders }> = [];
    let serial = 0;
    const upstream = http.createServer((req, res) => { res.writeHead(404).end(); });
    const wss = new WebSocketServer({ server: upstream });
    wss.on("connection", (peer, req) => { peer.on("error", e => console.error("[FAKE-UPSTREAM-PEER-ERR]", e.message)); peer.on("message", raw => {
        const request = JSON.parse(raw.toString()) as Item;
        const violations = validateCodexResponsesWsCreate(request);
        if (violations.length) { peer.send(JSON.stringify({ type: "error", status: 400, error: { code: "invalid_request", message: violations.join("; ") } })); return; }
        rows.push({ request, headers: req.headers });
        const id = `resp_delta_${++serial}`;
        const send = (type: string, fields: Item): void => peer.send(JSON.stringify({ type, ...fields }));
        if (Array.isArray(request.input) && request.input.length === 0) {
            send("response.created", { response: { id, status: "in_progress", output: [] } });
            send("response.completed", { response: { id, status: "completed", output: [], usage: { input_tokens: 0, output_tokens: 1, total_tokens: 1 } } });
            return;
        }
        const item: Item = { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: `ok-${serial}` }] };
        send("response.created", { response: { id, status: "in_progress", output: [] } });
        send("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } });
        send("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: `ok-${serial}` });
        send("response.output_text.done", { item_id: item.id, output_index: 0, content_index: 0, text: `ok-${serial}` });
        send("response.output_item.done", { output_index: 0, item });
        send("response.completed", { response: { id, object: "response", status: "completed", output: [item], usage: { input_tokens: 500, output_tokens: 10, total_tokens: 510 } } });
    }); });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const config = defaultConfig(200000);
    config.preserveRecentTokens = 0;
    const opts: ProxyOptions = { host: "127.0.0.1", port: 0, upstream: "http://127.0.0.1", routes: {}, modelContextLimit: 200000, kernelConfig: config, compress: { injectTool: true, injectNudge: false }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: true, logFile: path.join(tmp, "bili.log"), debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const proxyOrigin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const sid = `codex-thread-${randomUUID()}`;
    const openPeer = async () => {
        const client = new WebSocket(`${proxyOrigin.replace(/^http/, "ws")}/bili/${upstreamOrigin}/v1/responses`, { headers: { authorization: "Bearer fake-credential", "session-id": sid, "thread-id": sid, "openai-beta": "responses_websockets=2026-02-06", "user-agent": "codex_exec/0.147.0 (Ubuntu 24.4.0; x86_64) gnome-terminal (codex_exec; 0.147.0)", originator: "codex_exec" } });
        await once(client, "open");
        return client;
    };
    const frame = (input: Item[], extra: Item = {}): string => JSON.stringify({ type: "response.create", model: "gpt-5.2", instructions: "You are Codex", store: false, stream: true, include: ["reasoning.encrypted_content"], prompt_cache_key: sid, reasoning: { effort: "medium", summary: "auto" }, text: { verbosity: "low" }, tools: [], input, client_metadata: { session_id: sid, thread_id: sid }, ...extra });
    async function exchange(payload: string, client: WebSocket): Promise<Item[]> {
        client.send(payload);
        return new Promise((resolve, reject) => {
            const events: Item[] = [];
            const cleanup = (): void => { clearTimeout(timer); client.off("message", onMessage); client.off("close", onClose); };
            const timer = setTimeout(() => { cleanup(); reject(new Error("WS turn timed out")); }, 10000);
            const onClose = (): void => { cleanup(); reject(new Error("WS client closed")); };
            const onMessage = (raw: WebSocket.RawData): void => {
                const event = JSON.parse(raw.toString()) as Item;
                events.push(event);
                if (["response.completed", "response.failed", "response.incomplete", "error"].includes(String(event.type))) {
                    cleanup();
                    resolve(events);
                }
            };
            client.on("message", onMessage);
            client.once("close", onClose);
        });
    }
    // Codex opens every connection with a prewarm probe first (#3073 ordering).
    const probe = (client: WebSocket = peer): Promise<Item[]> => exchange(frame([], { generate: false }), client);
    const turn = (input: Item[], client: WebSocket = peer): Promise<Item[]> => exchange(frame(input), client);
    const continueTurn = (previousResponseId: string, input: Item[], client: WebSocket = peer): Promise<Item[]> => exchange(frame(input, { previous_response_id: previousResponseId }), client);
    const peer = await openPeer();
    peer.on("error", e => console.error("[TEST-CLIENT-ERR]", e.message));
    const store = getStore()!;
    return { rows, sid, store, proxy, peer, turn, probe, frame, continueTurn, openPeer, close: async () => {
        peer.terminate();
        for (const client of wss.clients) client.terminate();
        await Promise.all([new Promise<void>(resolve => proxy.close(() => resolve())), new Promise<void>(resolve => upstream.close(() => resolve()))]);
        wss.close();
    } };
}

const completed = (events: Item[]): Item => {
    const event = events.find(e => e.type === "response.completed");
    assert.ok(event, JSON.stringify(events));
    return event.response as Item;
};

// Same conversation-marker pinning as issue4804-ws-delta-e2e: the pipeline
// prepends its injected prompt head and may reshape item contents, so pin
// the markers' presence and order instead of exact arrays.
function orderedIn(request: Item, ...needles: string[]): boolean {
    const s = JSON.stringify(request);
    let from = 0;
    for (const needle of needles) {
        const idx = s.indexOf(needle, from);
        if (idx < 0) return false;
        from = idx + needle.length;
    }
    return true;
}

test("#9572 OFF leg (positive control): the identical flow fires the anchored renderer — prefix + echo + tail on the wire", { timeout: 30000 }, async () => {
    const f = await fixture("off");
    try {
        await f.probe();
        const first = completed(await f.turn([user("m1-first-turn-marker")]));
        assert.equal(first.status, "completed");
        const firstId = String(first.id);
        // Wait for the unified transcript to hold turn 1's request rows (the
        // anchored renderer's prefix source — settled quickly with the gate OFF).
        const deadline = Date.now() + 5000;
        for (;;) {
            if ((getStore().unifiedTailSeqs(f.sid)?.length ?? 0) > 0) break;
            if (Date.now() >= deadline) throw new Error("unified transcript never settled for the delta probe");
            await new Promise(r => setTimeout(r, 20));
        }
        completed(await f.continueTurn(firstId, [user("m2-delta-tail-marker")]));
        assert.equal(f.rows.length, 3);
        // The merged #4804 assertions, verbatim: prefix + echoed previous
        // output + new tail, in order — the anchored renderer produced this.
        assert.ok(orderedIn(f.rows[2]!.request, "m1-first-turn-marker", "ok-2", "m2-delta-tail-marker"));
        const session = peekSession(f.sid);
        assert.ok(session);
        assert.equal(session.metadata["egressAuthority"], undefined, "the OFF leg is genuinely off the plane");
        // The positive control: the renderer's own counter proves it ran on
        // this exact flow — the ON leg's absence of the counter is what the
        // gate then suppresses (deltaEligible inputs are gate-independent).
        assert.ok(Number(session.metadata["wsDeltaTurns"] ?? 0) >= 1, "the anchored renderer fired (noteAnchoredRender counted it)");
    } finally { await f.close(); }
});

test("#9572 ON leg: the anchored renderer yields, the #9382 ledger delta lane takes over, the flow table books the tail", { timeout: 30000 }, async () => {
    const f = await fixture("on");
    try {
        await f.probe();
        const first = completed(await f.turn([user("m1-first-turn-marker")]));
        assert.equal(first.status, "completed");
        const firstId = String(first.id);
        // The egress flow table is this session's content authority — wait
        // for turn 1 to be booked there. Do NOT wait on unifiedTailSeqs:
        // under the plane the unified transcript tail stays empty by design
        // (the canonical transcript is the flow table) — that is exactly why
        // the anchored renderer would fail without the gate.
        const deadline = Date.now() + 5000;
        let flowRows = 0;
        for (;;) {
            flowRows = f.store.egressOpLogStore()?.egressStateView(f.sid).length ?? 0;
            if (flowRows > 0) break;
            if (Date.now() >= deadline) throw new Error("the egress flow table never recorded turn 1");
            await new Promise(r => setTimeout(r, 20));
        }
        const cont = await f.continueTurn(firstId, [user("m2-delta-tail-marker")]);
        const errorEvent = cont.find(e => e.type === "error");
        assert.equal(errorEvent, undefined, `no error frame — the continuation completed cleanly: ${JSON.stringify(cont.map(e => e.type))}`);
        assert.ok(cont.some(e => e.type === "response.completed"), JSON.stringify(cont.map(e => e.type)));
        assert.equal(f.rows.length, 3);
        // #9382 ledger delta lane took over: the wire stamps the checkpoint
        // and carries the new delta input with no server-rendered transcript
        // prefix and no resent conversation (the anchored renderer yielded;
        // the plane's own machinery rendered this row). Whether the body also
        // echoes the checkpoint output is #9382's contract — pinned by its
        // suite, deliberately not re-pinned here (no cross-suite coupling).
        const contReq = f.rows[2]!.request;
        assert.equal(contReq.previous_response_id, firstId);
        const wire = JSON.stringify(contReq);
        assert.ok(wire.includes("m2-delta-tail-marker"), "the delta carries the new tail");
        assert.ok(!wire.includes("m1-first-turn-marker"), "the delta does NOT resend the transcript prefix");
        // The yield itself: zero anchored renders for this session.
        const session = peekSession(f.sid);
        assert.ok(session);
        assert.equal(session.metadata["egressAuthority"], true, "the leg genuinely ran under the egress plane");
        assert.equal(session.metadata["wsDeltaTurns"], undefined, "the anchored renderer yielded — the gate suppressed it");
        // The plane's own delta machinery kept the ledger growing.
        const flowAfter = f.store.egressOpLogStore()?.egressStateView(f.sid).length ?? 0;
        assert.ok(flowAfter > flowRows, `flow table grew: ${flowRows} -> ${flowAfter}`);
    } finally { await f.close(); }
});
