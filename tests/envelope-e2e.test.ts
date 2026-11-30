// Plugin envelope (discussions/7978) — end-to-end: a real proxy (egress
// plane + pluginEnvelope on), a fake upstream, and a scripted "pi-shaped"
// client that speaks create → append (anchorId + new entries only) →
// stale-anchor 400 → replay 400 → create recovery.
// DB asserts: the client ids are what lands in the egress ledger (no h_
// rows for a stamped session), and the ack is the client's branch offset.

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

// Minimal body (owner ruling 2026-11-30, discussions/7978): envelope
// sessions ship ONLY the envelope + model — no vendor `messages`.
const mbody = (env: Record<string, unknown>) => ({ model: MODEL, stream: false, x_bili_env: env });
const entry = (id: string, role: "user" | "assistant", text: string) => ({ id, msg: { role, content: text } });

test("envelope e2e: create → append → replay 400 → create recovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-e2e-"));
    test.after(() => {
        _resetStoreForTest(); // close the index.db handle BEFORE rmSync — Windows cannot unlink an open sqlite file (EBUSY)
        rmSync(dir, { recursive: true, force: true });
        for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE"]) delete process.env[key];
    });
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
    const logs: string[] = [];
    setLogCapture((_lvl, m) => { logs.push(m); });
    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);
        upstream = http.createServer((req, res) => {
            req.on("data", () => undefined);
            req.on("end", () => {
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
        const SID = "conv-envelope-e2e";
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
        const stateMsgids = (): string[] => {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                return (db.prepare("SELECT msgid FROM egress_state WHERE session_id = ? ORDER BY rid").all(SID) as { msgid: string }[]).map((r) => r.msgid);
            } finally {
                db.close();
            }
        };

        // 1. CREATE — first turn of a stamped session.
        const r1 = await post(mbody({ v: 1, cmd: "create", entries: [entry("u1", "user", "hello")] }));
        assert.equal(r1.status, 200, `create turn must succeed (got ${r1.status}: ${r1.body.slice(0, 200)})`);
        const ack1 = r1.header("x-bili-ack");
        assert.match(ack1 ?? "", /^\d+,1$/, `create acks the branch count (got ${String(ack1)})`);
        assert.equal(r1.header("x-bili-env-fault"), null);
        await settle();
        assert.ok(stateMsgids().includes("u1"), `client id must land in the ledger (got ${JSON.stringify(stateMsgids())})`);
        assert.ok(!stateMsgids().some((m) => m.startsWith("h_")), `a stamped session has no hash ids (got ${JSON.stringify(stateMsgids())})`);
        assert.ok(logs.some((l) => l.includes(SID) && l.includes("envelope: create")), "the lane logged the envelope turn");

        // 2. APPEND — model response + new input. The anchor is an ID (the
        //    last-acked entry stays in the server's ledger — never re-sent,
        //    owner ruling 2026-11-30); entries = only the new tail.
        const r2 = await post(
            mbody({ v: 1, cmd: "append", anchorId: "u1", entries: [entry("a1", "assistant", "hi there"), entry("u2", "user", "again")] }),
        );
        assert.equal(r2.status, 200, `append turn must succeed (got ${r2.status}: ${r2.body.slice(0, 200)})`);
        await settle();
        const ack2 = r2.header("x-bili-ack");
        assert.match(ack2 ?? "", /^\d+,3$/, `append acks the grown branch (got ${String(ack2)})`);
        await settle();
        const ids2 = stateMsgids();
        for (const id of ["u1", "a1", "u2"]) assert.ok(ids2.includes(id), `ledger holds ${id} (got ${JSON.stringify(ids2)})`);
        assert.ok(!ids2.some((m) => m.startsWith("h_")), `still no hash ids (got ${JSON.stringify(ids2)})`);

        // 3. STALE ANCHOR — the anchor id is not in the live ledger (a
        //    compaction/fork retired it, or the session half-reset): a hard
        //    400 re-anchor, no half-positioned tail.
        const r3 = await post(
            mbody({ v: 1, cmd: "append", anchorId: "u9", entries: [entry("u4", "user", "x")] }),
        );
        assert.equal(r3.status, 400, `a stale-anchor append must fail (got ${r3.status}: ${r3.body.slice(0, 200)})`);
        assert.equal(r3.header("x-bili-env-fault"), "envelope_reanchor");

        // 4. REPLAY — the same append twice (lost ack / retry) is a hard 400
        //    with the machine-readable fault; the ledger must not double-apply.
        const r3b = await post(
            mbody({ v: 1, cmd: "append", anchorId: "u1", entries: [entry("a1", "assistant", "hi there"), entry("u2", "user", "again")] }),
        );
        assert.equal(r3b.status, 400, `a replayed append must fail (got ${r3b.status}: ${r3b.body.slice(0, 200)})`);
        assert.equal(r3b.header("x-bili-env-fault"), "envelope_reanchor");
        await settle();
        assert.ok(stateMsgids().filter((m) => m === "a1").length === 1, "the replay must not double-record");

        // 5. RECOVERY — the client re-creates with the full branch and a new
        //    entry; the ledger converges in one turn.
        const r4 = await post(
            mbody({ v: 1, cmd: "create", entries: [entry("u1", "user", "hello"), entry("a1", "assistant", "hi there"), entry("u2", "user", "again"), entry("u3", "user", "third")] }),
        );
        assert.equal(r4.status, 200, `recovery create must succeed (got ${r4.status}: ${r4.body.slice(0, 200)})`);
        assert.match(r4.header("x-bili-ack") ?? "", /^\d+,4$/);
        await settle();
        const ids4 = stateMsgids();
        for (const id of ["u1", "a1", "u2", "u3"]) assert.ok(ids4.includes(id), `ledger holds ${id} after recovery (got ${JSON.stringify(ids4)})`);
        assert.ok(!ids4.some((m) => m.startsWith("h_")), `recovery leaves no hash ids (got ${JSON.stringify(ids4)})`);

        // 5b. WIRE EVIDENCE — egress_debug's ids plane tracked the envelope channel
        //     (discussions/7978): identity only (cmd + anchorId + entry count),
        //     never folded into the header JSON, plus the matching x-bili-ack.
        {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                const rows = (db.prepare("SELECT ids FROM egress_debug WHERE session_id = ? ORDER BY id").all(SID) as { ids: string }[]).map((r) => JSON.parse(r.ids) as Record<string, unknown>);
                assert.ok(rows.length >= 3, `egress_debug recorded the forwarded envelope turns (got ${rows.length} rows)`); // the two 400 faults never forward, so no rows
                const creates = rows.filter((r) => (r["body.x_bili_env"] as Record<string, unknown> | undefined)?.["cmd"] === "create");
                const appends = rows.filter((r) => (r["body.x_bili_env"] as Record<string, unknown> | undefined)?.["cmd"] === "append");
                assert.ok(creates.length >= 2, `ids plane saw the create envelopes (got ${creates.length})`);
                assert.ok(appends.length >= 1, `ids plane saw the append envelopes (got ${appends.length})`);
                const firstCreate = creates[0]!["body.x_bili_env"] as Record<string, unknown>;
                assert.equal(firstCreate["entries"], 1, "create identity records the entry count");
                assert.ok(appends.every((r) => typeof (r["body.x_bili_env"] as Record<string, unknown>)["anchorId"] === "string"), "append identity records the anchorId");
                assert.ok(rows.some((r) => typeof r["resp.x-bili-ack"] === "string"), "the matching x-bili-ack fence is recorded");
            } finally {
                db.close();
            }
        }

        // 6. MALFORMED — P1: a bad envelope is a 400 fault, never a degrade.
        const r5 = await post(mbody({ v: 1, cmd: "create", entries: [{ msg: { role: "user", content: "x" } }] }));
        assert.equal(r5.status, 400);
        assert.equal(r5.header("x-bili-env-fault"), "envelope_malformed");
    } finally {
        const closeQuiet = async (s: http.Server): Promise<void> => {
            s.closeAllConnections?.();
            await Promise.race([s.close(() => undefined), new Promise((r) => setTimeout(r, 2_000))]);
        };
        if (srv) await closeQuiet(srv);
        if (upstream) await closeQuiet(upstream);
    }
});
