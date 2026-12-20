// #8989 — plugin/proxy resend-detector unification: the plugin lane forwards a
// PLAIN body (anchor-body mode) and rides the proxy's content-tailKey resend
// detector instead of the envelope's structural fences.
//
// Two layers:
//   1. unit — createEnvelopeAttach().attach() returns the payload VERBATIM when
//      pluginAnchorBody is on (no x_bili_env, no minimal body).
//   2. integration — a plugin-lane plain body is recorded (200 + ack + rid tag)
//      and an in-flight resend of the SAME body is rejected 400
//      egress_resend_in_flight by the shared tailKey matcher — the exact
//      detector the proxy channel uses.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";
import { createEnvelopeAttach } from "../src/agent/envelope-attach.ts";

const MODEL = "gpt-test";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
const EGRESS_KEYS = ["BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE", "BILI_ROLLOUT_PLUGIN_ANCHOR_BODY"];
function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

test("unit: anchor-body mode returns the payload verbatim (no x_bili_env)", () => {
    const saved = EGRESS_KEYS.map((k) => [k, process.env[k]] as const);
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ANCHOR_BODY = "1";
    try {
        const attach = createEnvelopeAttach();
        const payload = { model: MODEL, stream: false, messages: [{ role: "user", content: "hi" }] };
        // entriesOf must NEVER be consulted in anchor-body mode — the plain body
        // carries the conversation; there is no envelope to shape.
        const out = attach.attach(payload, "sid-unit", () => {
            throw new Error("entriesOf must not be called in anchor-body mode");
        });
        assert.equal(out, payload, "anchor-body mode must forward the payload verbatim");
        assert.equal((out as Record<string, unknown> | undefined)?.["x_bili_env"], undefined, "no x_bili_env in anchor-body mode");
        assert.equal(attach.lastBail, "", "anchor-body mode is not a bail");
    } finally {
        for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
});

test("unit: anchor-body mode is OFF by default — the envelope path is unchanged (additive flag)", () => {
    const saved = EGRESS_KEYS.map((k) => [k, process.env[k]] as const);
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ANCHOR_BODY = "0";
    try {
        const attach = createEnvelopeAttach();
        // detectWireFormat resolves this to "anthropic" (messages array + a
        // top-level system), so the envelope path runs to completion and the
        // test proves the FLAG — not the wire — is what changes behavior.
        const payload = { model: MODEL, system: "sys", messages: [{ role: "user", content: "hi" }] };
        const entries = [{ id: "m1", msg: { role: "user", content: "hi" } }];
        const out = attach.attach(payload, "sid-neg", () => entries);
        assert.notEqual(out, payload, "anchor-body off must NOT forward the payload verbatim");
        assert.ok(out !== undefined && "x_bili_env" in out, "anchor-body off must shape the x_bili_env envelope");
    } finally {
        for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
});

test("integration: plugin plain body is recorded; in-flight resend is 400 (shared tailKey)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "issue8989-"));
    const saved = [...EGRESS_KEYS, "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"].map((k) => [k, process.env[k]] as const);
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
    setLogCapture(() => undefined);
    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    let replyN = 0;
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);
        upstream = http.createServer((req, res) => {
            req.on("data", () => undefined);
            req.on("end", () => {
                replyN += 1;
                const n = replyN;
                // Hold the FIRST response open so that request stays in-flight
                // (its pending tailKey is in the basket) while the resend fires.
                const delay = n <= 2 ? 1500 : 50;
                setTimeout(() => {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({
                        id: "chatcmpl-" + n, object: "chat.completion", model: MODEL,
                        choices: [{ index: 0, message: { role: "assistant", content: "reply-" + n }, finish_reason: "stop" }],
                        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                    }));
                }, delay);
            });
        });
        upstream.listen(0, "127.0.0.1");
        await listen(upstream);
        const upPort = (upstream.address() as { port: number }).port;
        const llmUrl = "http://127.0.0.1:" + upPort;
        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: llmUrl,
            routes: { [llmUrl]: { models: { [MODEL]: { context: 400_000 } } } },
            modelContextLimit: 400_000, kernelConfig: defaultConfig(400_000),
            compress: { injectTool: false, injectNudge: false },
            promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
            log: true, debug: true, passthrough: false, autoUpdate: false,
            compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
            autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        };
        srv = await startServer(opts);
        await listen(srv);
        const base = "http://127.0.0.1:" + (srv.address() as { port: number }).port;
        const SID = "conv-issue8989";
        const post = async (body: Record<string, unknown>): Promise<{ status: number; ack: string | null; text: string }> => {
            const resp = await fetch(base + "/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": SID, "x-bili-plugin": "pi" },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(30_000),
            });
            return { status: resp.status, ack: resp.headers.get("x-bili-ack"), text: await resp.text() };
        };
        const settle = async (): Promise<void> => {
            const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
            await race(store!.afterNextFlush(SID), 10_000);
            await race(store!.afterNextFlush(SID), 10_000);
        };
        const BODY = { model: MODEL, stream: false, messages: [{ role: "user", content: "unify-me" }] };

        // (1) Normal flow: a plugin-lane PLAIN body is recorded like any proxy turn.
        const r1 = await post(BODY);
        assert.equal(r1.status, 200, "plain plugin body must be accepted: " + r1.text.slice(0, 200));
        assert.ok(r1.ack !== null && /^\d+$/.test(r1.ack), "a plain plugin body must still earn an x-bili-ack, got " + r1.ack);
        assert.ok(r1.text.includes("\x3cacp dir="), "the response must carry a server-dispatched rid tag");
        await settle();
        const dbPath = join(dir, "sessions", "index.db");
        const countRows = (): number => {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try { return (db.prepare("SELECT COUNT(*) AS n FROM egress_state WHERE session_id = ?").get(SID) as { n: number }).n; }
            finally { db.close(); }
        };
        assert.ok(countRows() >= 3, "the turn must land in the egress ledger (system + req + res), got " + countRows());

        // (2) In-flight resend: the SAME body while request 1 is still in flight
        // must be rejected by the SHARED content-tailKey matcher — the exact
        // detector the proxy channel uses (#8970 deferred booking).
        const p1 = post(BODY);
        await new Promise((r) => setTimeout(r, 400));
        const r2 = await post(BODY);
        assert.equal(r2.status, 400, "in-flight same-body resend must be 400, got " + r2.status + ": " + r2.text.slice(0, 200));
        assert.ok(r2.text.includes("egress_resend_in_flight"), "resend must be rejected as in-flight");
        const r1Done = await p1;
        assert.equal(r1Done.status, 200, "the original request must still complete");
    } finally {
        srv?.close(); upstream?.close();
        _resetStoreForTest();
        rmSync(dir, { recursive: true, force: true });
        for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
});