// #8692 follow-up: the anthropic / google lanes pin INLINE (no runStage0),
// and their lane-local pin blocks missed f93c3ad94's §14 allowEmpty — the
// same whole-turn degradation the openai/responses lanes had (#8692): an
// envelope create whose tool-result element rides as "" (the §14 empty-id
// contract, legitimate since f93c3ad94) was rejected with "bad-entry" and
// the turn fell back to content-derived h_ ids. Both lanes consume the
// envelope too (envelopePinHandoff), so the field shape reaches them: a
// split assistant element + an "" tool-result element. These tests drive
// BOTH lanes over HTTP (crosslane/issue2407 harness shape) — wire form
// (split element) AND the 1:1 full form — and pin the outcome: host ids
// recorded, no h_ mint, no "pin rejected" log.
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
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";

const ANTHROPIC_MODEL = "claude-empty-test";
const GOOGLE_MODEL = "gemini-empty-test";
const CTX = 200_000;

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

// One harness per lane: mock upstream (anthropic JSON / google single-shot
// JSON), proxy with the egress plane on (the envelope gate rides it), and
// the same store/log capture the crosslane test uses.
async function harness(lane: "anthropic" | "google") {
    const dir = mkdtempSync(join(tmpdir(), `lane-empty-${lane}-`));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const logs: string[] = [];
    setLogCapture((_lvl, m) => { logs.push(m); });
    setRegistryForTest({});
    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            if (lane === "anthropic") {
                res.end(JSON.stringify({
                    id: "msg-test", type: "message", role: "assistant", model: ANTHROPIC_MODEL,
                    content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
                    usage: { input_tokens: 10, output_tokens: 5 },
                }));
            } else {
                res.end(JSON.stringify({
                    candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, index: 0, finishReason: "STOP" }],
                    modelVersion: GOOGLE_MODEL,
                    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
                }));
            }
        });
    });
    upstream.listen(0, "127.0.0.1");
    await listen(upstream);
    const llmUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const model = lane === "anthropic" ? ANTHROPIC_MODEL : GOOGLE_MODEL;
    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: llmUrl,
        routes: { [llmUrl]: { models: { [model]: { context: CTX } } } },
        modelContextLimit: CTX, kernelConfig: defaultConfig(CTX),
        compress: { injectTool: false, injectNudge: false },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: true, debug: true, passthrough: false, autoUpdate: false,
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
        autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };
    const srv = await startServer(opts);
    await listen(srv);
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const post = async (sessionId: string, body: Record<string, unknown>): Promise<{ status: number; body: string }> => {
        const path = lane === "anthropic" ? "/v1/messages" : `/v1beta/models/${model}:generateContent`;
        const resp = await fetch(`${base}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode", "x-acp-session": sessionId },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
        });
        return { status: resp.status, body: await resp.text() };
    };
    const settle = async (sessionId: string): Promise<void> => {
        const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
        assert.equal(await race(store.afterNextFlush(sessionId), 10_000), true, "first debounced flush landed");
        assert.equal(await race(store.afterNextFlush(sessionId), 10_000), true, "second flush settled");
    };
    const close = async (): Promise<void> => {
        // Close the store before removing the temp dir: it pins sessions/index.db,
        // and Windows cannot delete a file a live handle holds. The store is on a
        // private path here (temp dir), so closing releases the handle (#2771/#4347).
        store.closeQuietly();
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => { srv.close(() => resolve()); });
        upstream.closeAllConnections?.();
        await new Promise<void>((resolve) => { upstream.close(() => resolve()); });
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    };
    return { post, settle, store, logs, close };
}

// The field shape (#8692): 4 wire elements — the assistant element SPLITS
// (text + tool_use → 2 cores, so the pin takes the WIRE form), and the
// tool-result element rides as "" (§14: the client has no host id for it).
const ANTHROPIC_WIRE_ENTRIES = [
    { id: "host-0", msg: { role: "user", content: "q" } },
    { id: "host-1", msg: { role: "assistant", content: [{ type: "text", text: "talking" }, { type: "tool_use", id: "call_1", name: "t", input: {} }] } },
    { id: "", msg: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "result" }] } },
    { id: "host-3", msg: { role: "user", content: "next" } },
];
const GOOGLE_WIRE_ENTRIES = [
    { id: "host-0", msg: { role: "user", parts: [{ text: "q" }] } },
    { id: "host-1", msg: { role: "model", parts: [{ text: "talking" }, { functionCall: { id: "call_1", name: "t", args: {} } }] } },
    { id: "", msg: { role: "user", parts: [{ functionResponse: { id: "call_1", name: "t", response: { output: "result" } } }] } },
    { id: "host-3", msg: { role: "user", parts: [{ text: "next" }] } },
];
// The 1:1 full form: 3 elements = 3 cores (no split) — the OTHER arm of
// the same pin block (validateMsgIds instead of validateWireMsgIds).
const ANTHROPIC_FLAT_ENTRIES = [
    { id: "host-0", msg: { role: "user", content: "q" } },
    { id: "host-1", msg: { role: "assistant", content: "ok" } },
    { id: "", msg: { role: "user", content: "again" } },
];
const GOOGLE_FLAT_ENTRIES = [
    { id: "host-0", msg: { role: "user", parts: [{ text: "q" }] } },
    { id: "host-1", msg: { role: "model", parts: [{ text: "ok" }] } },
    { id: "", msg: { role: "user", parts: [{ text: "again" }] } },
];

function assertPinned(logs: string[], sid: string, pinIds: string[], hosts: string[]): void {
    assert.ok(!logs.some((l) => l.includes(sid) && l.includes("pin rejected")),
        `the pin must not hit the reject path (log: ${logs.filter((l) => l.includes(sid)).join(" || ")})`);
    for (const id of hosts) {
        assert.ok(pinIds.includes(id), `ledger must carry ${id} (got: ${JSON.stringify(pinIds)})`);
    }
    assert.ok(!pinIds.some((id) => id && id.startsWith("h_")),
        `no content-derived ids may survive the turn (got: ${JSON.stringify(pinIds)})`);
}

test("anthropic lane: envelope create with a \"\" tool-result element pins — WIRE form (#8692 follow-up)", async (t) => {
    const h = await harness("anthropic");
    t.after(h.close);
    const sid = "lane-empty-anthropic-wire";
    const r = await h.post(sid, {
        model: ANTHROPIC_MODEL, max_tokens: 1024, stream: false,
        x_bili_env: { v: 1, cmd: "create", entries: ANTHROPIC_WIRE_ENTRIES },
    });
    assert.equal(r.status, 200, `the "" tool-result element must not degrade the turn (got ${r.status}: ${r.body.slice(0, 300)})`);
    await h.settle(sid);
    // host-1's element splits (text + tool_use): the head core keeps the
    // host id, the sibling derives #p1 — the same pin shape as the openai
    // lane's stage0 wire form.
    assertPinned(h.logs, sid, h.store.snapPinLiveIds(sid), ["host-0", "host-1", "host-1#p1", "host-3"]);
});

test("anthropic lane: envelope create with a \"\" element pins — 1:1 full form (#8692 follow-up)", async (t) => {
    const h = await harness("anthropic");
    t.after(h.close);
    const sid = "lane-empty-anthropic-flat";
    const r = await h.post(sid, {
        model: ANTHROPIC_MODEL, max_tokens: 1024, stream: false,
        x_bili_env: { v: 1, cmd: "create", entries: ANTHROPIC_FLAT_ENTRIES },
    });
    assert.equal(r.status, 200, `the "" element must not degrade the turn (got ${r.status}: ${r.body.slice(0, 300)})`);
    await h.settle(sid);
    assertPinned(h.logs, sid, h.store.snapPinLiveIds(sid), ["host-0", "host-1"]);
});

test("google lane: envelope create with a \"\" function-response element pins — WIRE form (#8692 follow-up)", async (t) => {
    const h = await harness("google");
    t.after(h.close);
    const sid = "lane-empty-google-wire";
    const r = await h.post(sid, {
        x_bili_env: { v: 1, cmd: "create", entries: GOOGLE_WIRE_ENTRIES },
    });
    assert.equal(r.status, 200, `the "" function-response element must not degrade the turn (got ${r.status}: ${r.body.slice(0, 300)})`);
    await h.settle(sid);
    // the model element splits (text + functionCall → 2 cores): head keeps
    // the host id, the sibling derives #p1.
    assertPinned(h.logs, sid, h.store.snapPinLiveIds(sid), ["host-0", "host-1", "host-1#p1", "host-3"]);
});

test("google lane: envelope create with a \"\" element pins — 1:1 full form (#8692 follow-up)", async (t) => {
    const h = await harness("google");
    t.after(h.close);
    const sid = "lane-empty-google-flat";
    const r = await h.post(sid, {
        x_bili_env: { v: 1, cmd: "create", entries: GOOGLE_FLAT_ENTRIES },
    });
    assert.equal(r.status, 200, `the "" element must not degrade the turn (got ${r.status}: ${r.body.slice(0, 300)})`);
    await h.settle(sid);
    assertPinned(h.logs, sid, h.store.snapPinLiveIds(sid), ["host-0", "host-1"]);
});
