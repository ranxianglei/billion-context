// #8868: the stored egress base (sessions.egress_base_rid) must advance only
// when the ack is actually delivered on a 2xx response — not at prepare time.
// Field repro (2026-12-18): a turn recorded at prepare, then rejected by the
// upstream (400). The client never consumed an ack, but buildAck had already
// persisted the new base, so the retry echoed the old base and hard-400'd
// envelope_base_mismatch (79 vs 82) — the session was spent on the first
// retry. Post-fix: the failed turn leaves the stored base untouched, the
// identical retry re-dispatches (replay fence exempt while the boundary
// never advanced), and the fence still holds once the boundary DID advance.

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

const MODEL = "gpt-test";
process.env.BILI_TEST_FORCE_FULL_DDL = "1"; // mixed egress/legacy control DB

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

const mbody = (env: Record<string, unknown>) => ({ model: MODEL, stream: false, x_bili_env: env });
const entry = (id: string, role: "user" | "assistant", text: string) => ({ id, msg: { role, content: text } });

test("envelope #8868: an upstream-failed turn does not advance the stored base; the identical retry re-dispatches, and a replay after success still fences", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-base-persist-"));
    test.after(() => {
        _resetStoreForTest(); // close the index.db handle BEFORE rmSync — Windows cannot unlink an open sqlite file (EBUSY)
        rmSync(dir, { recursive: true, force: true });
        for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE"]) delete process.env[key];
    });
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
    setLogCapture(() => undefined);
    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    let failUpstream = false;
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);
        upstream = http.createServer((req, res) => {
            req.on("data", () => undefined);
            req.on("end", () => {
                if (failUpstream) {
                    res.writeHead(400, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: { message: "upstream boom", type: "invalid_request_error" } }));
                    return;
                }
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
        srv = await startServer(opts);
        await listen(srv);
        const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
        const SID = "conv-base-persist-8868";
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
        const settle = async (): Promise<void> => {
            const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "first flush landed");
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "second flush settled");
        };
        const dbPath = join(dir, "sessions", "index.db");
        const storedBase = (): number | null => {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                const r = db.prepare("SELECT egress_base_rid FROM sessions WHERE session_id = ?").get(SID) as { egress_base_rid: number | null } | undefined;
                return r?.egress_base_rid ?? null;
            } finally {
                db.close();
            }
        };
        const stateMsgids = (): string[] => {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                return (db.prepare("SELECT msgid FROM egress_state WHERE session_id = ? ORDER BY rid").all(SID) as { msgid: string }[]).map((r) => r.msgid);
            } finally {
                db.close();
            }
        };

        // P1. CREATE — the ack is delivered on a 200, so the stored base lands.
        const r1 = await post(mbody({ v: 1, cmd: "create", entries: [entry("u1", "user", "hello")] }));
        assert.equal(r1.status, 200, `create turn must succeed (got ${r1.status}: ${r1.body.slice(0, 200)})`);
        const ack1 = Number(r1.header("x-bili-ack") ?? "0");
        assert.ok(ack1 > 0, `create acks a positive base rid (got ${ack1})`);
        await settle();
        assert.equal(storedBase(), ack1, "①: the delivered ack persisted the stored base");

        // P2. APPEND whose upstream dispatch FAILS (400). The tail is recorded
        // at prepare, but no ack is delivered — the stored base must NOT move.
        const tail = [entry("a1", "assistant", "hi there"), entry("u2", "user", "again")];
        failUpstream = true;
        const r2 = await post(mbody({ v: 1, cmd: "append", anchorRid: ack1, base: ack1, entries: tail }));
        assert.equal(r2.status, 400, `the upstream-failed append surfaces the upstream 400 (got ${r2.status})`);
        failUpstream = false;
        await settle();
        assert.equal(storedBase(), ack1, "②: an undelivered ack must not advance the stored base (#8868)");

        // P3. IDENTICAL RETRY (the client kept its ack boundary): converges on
        // the first retry — no envelope_base_mismatch, no replay fence.
        const r3 = await post(mbody({ v: 1, cmd: "append", anchorRid: ack1, base: ack1, entries: tail }));
        assert.equal(r3.status, 200, `the identical retry must re-dispatch (got ${r3.status}: ${r3.body.slice(0, 200)})`);
        const ack3 = Number(r3.header("x-bili-ack") ?? "0");
        assert.ok(ack3 > ack1, `the retry's ack advances past the old boundary (got ${ack3} vs ${ack1})`);
        await settle();
        assert.equal(storedBase(), ack3, "③: the delivered retry ack persisted the stored base");

        // P4. REPLAY AFTER SUCCESS — the boundary HAS advanced, so a stale
        // client re-echoing the OLD base still fences (the base fence fires
        // before the replay check; the msgid-keyed replay fence itself is
        // covered by tests/envelope-e2e.test.ts phase 4 in CI).
        const rowsBeforeReplay = stateMsgids().length;
        const r4 = await post(mbody({ v: 1, cmd: "append", anchorRid: ack1, base: ack1, entries: tail }));
        assert.equal(r4.status, 400, `a replay after a delivered ack must fence (got ${r4.status}: ${r4.body.slice(0, 200)})`);
        assert.equal(r4.header("x-bili-env-fault"), "envelope_base_mismatch");
        await settle();
        assert.equal(stateMsgids().length, rowsBeforeReplay, "the fenced replay must record nothing");
    } finally {
        srv?.close();
        upstream?.close();
        _resetStoreForTest();
        store = null;
    }
});
