// issue 7884 (2026-11-30 field report): `bili -c eg pi` — the egress plane was
// ON but pluginEnvelope was absent from the config. The pi client stamped
// x_bili_env (and stripped the vendor messages) regardless of the SERVER's
// envelope gate, so the legacy lane forwarded an envelope-only minimal body
// upstream → 502 "acp-proxy failure".
// 2026-11-30 owner ruling (three-part fix, this file pins all three):
//   1. the client attaches the envelope only when the server would ACT on it
//      (the same two-gate expression as the server's envelopeGateOn — egress
//      plane AND pluginEnvelope feature);
//   2. the server hard-rejects (400 + x-bili-env-fault, not a silent strip)
//      an x_bili_env that arrives while its own gate is off, so a stale client
//      re-anchors with a full body on its next turn instead of dying upstream;
//   3. the egress_debug wire-evidence table (renamed from eg_debug in the same
//      ruling) is created ONLY under the egress-plane gate.

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";
import type { Ctx } from "../src/agent/pi.ts";
import { _attachEnvelopeForTest } from "../src/agent/pi.ts";

const MODEL = "gpt-test";
process.env.BILI_TEST_FORCE_FULL_DDL = "1"; // mixed egress/legacy control DB

const XDG_KEYS = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"] as const;
const GATE_KEYS = ["BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE"] as const;
const ENV_KEYS = [...XDG_KEYS, "BILI_STORAGE_UNIFIED", ...GATE_KEYS] as const;

function saveEnv(): Record<string, string | undefined> {
    const saved: Record<string, string | undefined> = {};
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    return saved;
}
function restoreEnv(saved: Record<string, string | undefined>): void {
    for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k]!;
    }
}
function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

// 1. CLIENT — the stamp gate mirrors the server's envelopeGateOn exactly.
test("issue 7884 client: x_bili_env attaches only under the server's two-gate", () => {
    const dir = mkdtempSync(join(tmpdir(), "issue7884-client-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    for (const k of XDG_KEYS) process.env[k] = dir; // empty config: the file tier cannot re-arm the gate
    delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
    delete process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE;

    const ctx = {
        sessionManager: {
            getSessionId: () => "conv-7884-client",
            getBranch: () => [{ id: "u1", type: "message", message: { role: "user", content: "hi" } }],
        },
    } as unknown as Ctx;
    const payload = () => ({
        model: MODEL,
        stream: false,
        messages: [
            { role: "system", content: "you are t" },
            { role: "user", content: "hi" },
        ],
    });

    // Both gates explicitly off: no stamp — the vendor body stays intact.
    // (#8452: egress plane + pluginEnvelope now default ON, so "fresh install,
    // no rollout config" no longer means off — the gates must be set off
    // explicitly, exactly as the field-state case below sets them.)
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "0";
    assert.equal(_attachEnvelopeForTest(payload(), ctx), undefined);

    // THE 7884 FIELD STATE: egress plane ON, pluginEnvelope OFF — the client
    // must NOT stamp (pre-fix it did, producing the 502). (#8279 GA:
    // pluginEnvelope ships percent 100, so "off" is now an EXPLICIT "0" —
    // deleting the env no longer means off.)
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "0";
    assert.equal(_attachEnvelopeForTest(payload(), ctx), undefined);

    // Both gates on: a minimal envelope body (client ids, no vendor messages).
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
    const body = _attachEnvelopeForTest(payload(), ctx);
    assert.ok(body, "both gates on: the envelope body attaches");
    const env = body!["x_bili_env"] as Record<string, unknown>;
    assert.equal(env.v, 1);
    assert.equal(env.cmd, "base"); // fresh sid — no ack yet, the whole branch rides the #8753 handshake
    assert.deepEqual(env.entries, [{ id: "u1", msg: { role: "user", content: "hi" } }]);
    assert.equal(body!["x_bili_system"], "you are t");
    assert.ok(!("messages" in body!), "the vendor messages are stripped for the envelope body");
    assert.equal(body!["model"], MODEL);
});

// 2. SERVER — a stale client's envelope-only body is rejected loudly (400)
//    while the gate is off, and the next full body converges on the legacy lane.
test("issue 7884 server: x_bili_env with the gate off → 400, then legacy converges", async () => {
    const dir = mkdtempSync(join(tmpdir(), "issue7884-srv-"));
    const saved = saveEnv();
    test.after(() => {
        // close the store BEFORE the rimraf: on Windows the open index.db
        // handle pins the file and rmSync throws EBUSY (the #2690 review-4
        // class that _resetStoreForTest documents)
        _resetStoreForTest();
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    for (const k of XDG_KEYS) process.env[k] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    // #8452 made the egress plane default ON, and its identity gate (h_ reject)
    // now 400s the plain legacy-convergence body below (it carries no host
    // msgid). This test isolates the ENVELOPE gate (#7884), so pin egress OFF:
    // the envelope gate stays OFF (envelopeGateOn = AND(egress, feature)) —
    // r1's envelope-only body still 400s envelope_malformed (the reject keys on
    // envelopeGateOn, not which arm is off), and r2's full body converges on the
    // legacy lane exactly as the #7884 flow describes. The #8452 identity gate
    // is exercised by the dedicated egress tests, not weakened here.
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "0"; // pluginEnvelope explicitly OFF (#8279 GA: percent 100, so "absent"/deleted ≠ off — it must be set to "0")

    setLogCapture(() => undefined);
    setRegistryForTest({});
    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    let upstreamMessages = -1;
    const upstream = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            try {
                const b = JSON.parse(raw) as { messages?: unknown };
                upstreamMessages = Array.isArray(b.messages) ? b.messages.length : -1;
            } catch { upstreamMessages = -1; }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-test", object: "chat.completion", model: MODEL,
                choices: [{ index: 0, message: { role: "assistant", content: "hi there" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await listen(upstream);
    const llmUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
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
    const srv = await startServer(opts);
    await listen(srv);
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const SID = "conv-7884-srv";
    const post = async (body: Record<string, unknown>): Promise<{ status: number; header: (n: string) => string | null; body: string }> => {
        const resp = await fetch(`${base}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": SID },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
        });
        const text = await resp.text();
        const h = new Map([...resp.headers].map(([k, v]) => [k.toLowerCase(), v]));
        return { status: resp.status, header: (n) => h.get(n) ?? null, body: text };
    };
    try {
        // A stale client's envelope-only body while the gate is off. Pre-fix
        // this was silently stripped and forwarded with NO vendor messages
        // (the 502). Now: a hard reject the client can recover from.
        const r1 = await post({
            model: MODEL, stream: false,
            x_bili_env: { v: 1, cmd: "create", entries: [{ id: "u1", msg: { role: "user", content: "hello" } }] },
        });
        assert.equal(r1.status, 400, `gate-off envelope must be rejected (got ${r1.status}: ${r1.body.slice(0, 200)})`);
        assert.equal(r1.header("x-bili-env-fault"), "envelope_malformed");
        assert.equal((JSON.parse(r1.body) as { error?: { type?: string } }).error?.type, "envelope_malformed");

        // The client's recovery — a full body without x_bili_env — is served
        // on the legacy lane and the upstream sees the real vendor messages.
        const r2 = await post({
            model: MODEL, stream: false,
            messages: [
                { role: "system", content: "you are t" },
                { role: "user", content: "hello" },
            ],
        });
        assert.equal(r2.status, 200, `legacy convergence must succeed (got ${r2.status}: ${r2.body.slice(0, 200)})`);
        assert.equal(upstreamMessages, 2, "the legacy turn forwards the real vendor messages");
    } finally {
        srv.close();
        upstream.close();
    }
});

// 3. STORAGE — the egress_debug evidence table is created only under the gate.
test("issue 7884 storage: egress_debug table exists only with the gate on", async () => {
    const saved = saveEnv();
    test.after(() => restoreEnv(saved));
    process.env.BILI_STORAGE_UNIFIED = "full";
    for (const [gate, want] of [["0", 0], ["1", 1]] as const) {
        const dir = mkdtempSync(join(tmpdir(), `issue7884-db-${gate}-`));
        let store: SessionStore | undefined;
        try {
            for (const k of XDG_KEYS) process.env[k] = dir;
            process.env.BILI_ROLLOUT_EGRESS_PLANE = gate;
            delete process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE;
            store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
            const dbPath = join(dir, "sessions", "index.db");
            const deadline = Date.now() + 5000;
            while (!existsSync(dbPath)) {
                if (Date.now() > deadline) throw new Error("the store did not open index.db");
                await new Promise((r) => setTimeout(r, 20));
            }
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                const n = (db.prepare(
                    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'egress_debug'",
                ).get() as { n: number }).n;
                assert.equal(n, want, `gate=${gate}: egress_debug presence must be ${want} (got ${n})`);
            } finally {
                db.close();
            }
        } finally {
            // close the store's index.db handle BEFORE the rimraf: on Windows
            // the open handle pins the file and rmSync throws EBUSY
            store?.closeQuietly();
            _resetStoreForTest();
            rmSync(dir, { recursive: true, force: true });
        }
    }
});
