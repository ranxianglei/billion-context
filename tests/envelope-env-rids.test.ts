// `x-bili-env-rids` — the POSITIONAL server-assigned rid for each
// `x_bili_env.entries` element, stamped on all four lanes, gated EXACTLY like
// the ack (envelope present AND the turn recorded). The rid of each position is
// cross-checked against the ledger's own `egress_state` rows (msgid → rid), so
// this proves the header maps each entry to the SAME stable number the tables
// hold — not just "some integers". Negative gating: a no-envelope turn and a
// swallowed record both carry NO rid map (the ack rule, mirrored).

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
import { EgressConcurrentWriteError } from "../src/storage/egress-state.ts";

const MODEL = "gpt-test";
process.env.BILI_TEST_FORCE_FULL_DDL = "1"; // mixed egress/legacy control DB

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

// Minimal body (owner ruling 2026-11-30): envelope sessions ship ONLY envelope
// + model. Entries ride the TARGET lane's wire shape: google `contents` items
// carry `parts`, the other three lanes carry `content` (assertLaneWireEntry).
const mbody = (env: Record<string, unknown>) => ({ model: MODEL, stream: false, x_bili_env: env });
const entry = (id: string, role: "user" | "assistant", text: string) => ({ id, msg: { role, content: text } });
const gentry = (id: string, text: string) => ({ id, msg: { role: "user", parts: [{ text }] } });

test("x-bili-env-rids: positional rids per entry on all four lanes, gated like the ack", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-env-rids-"));
    test.after(() => {
        _resetStoreForTest(); // close the index.db handle BEFORE rmSync
        rmSync(dir, { recursive: true, force: true });
        for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE"]) delete process.env[key];
    });
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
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
        const dbPath = join(dir, "sessions", "index.db");
        // The ledger ground truth: (rid, msgid) in rid order for one session.
        const stateRows = (sid: string): Array<{ rid: number; msgid: string }> => {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                return db.prepare("SELECT rid, msgid FROM egress_state WHERE session_id = ? ORDER BY rid").all(sid) as Array<{ rid: number; msgid: string }>;
            } finally {
                db.close();
            }
        };
        const post = async (path: string, body: Record<string, unknown>, sid: string): Promise<{ status: number; header: (n: string) => string | null; body: string }> => {
            const resp = await fetch(`${base}${path}`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": sid },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(30_000),
            });
            const text = await resp.text();
            const h = new Map([...resp.headers].map(([k, v]) => [k.toLowerCase(), v]));
            return { status: resp.status, header: (n) => h.get(n) ?? null, body: text };
        };
        const settle = async (sid: string): Promise<void> => {
            const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
            assert.equal(await race(store!.afterNextFlush(sid), 10_000), true, "flush landed");
            assert.equal(await race(store!.afterNextFlush(sid), 10_000), true, "flush settled");
        };

        // 1. OPENAI create — three entries, rids positional AND equal to the ledger.
        const sidO = "envrids-openai";
        const r1 = await post("/v1/chat/completions", mbody({ v: 1, cmd: "create", entries: [entry("m1", "user", "one"), entry("m2", "assistant", "two"), entry("m3", "user", "three")] }), sidO);
        assert.equal(r1.status, 200, `create must succeed (got ${r1.status}: ${r1.body.slice(0, 200)})`);
        assert.equal(r1.header("x-bili-env-rids"), "1,2,3", `create rids are positional (got ${String(r1.header("x-bili-env-rids"))})`);
        await settle(sidO);
        const rows1 = stateRows(sidO).filter((r) => r.msgid !== "egress-system");
        assert.deepEqual(rows1.map((r) => [r.rid, r.msgid]), [[1, "m1"], [2, "m2"], [3, "m3"]], `the header rids ARE the ledger rids (got ${JSON.stringify(rows1.map((r) => [r.rid, r.msgid]))})`);

        // 2. OPENAI append — rids continue (4,5); the map is positional per turn.
        const r2 = await post("/v1/chat/completions", mbody({ v: 1, cmd: "append", anchorId: "m3", entries: [entry("m4", "assistant", "four"), entry("m5", "user", "five")] }), sidO);
        assert.equal(r2.status, 200, `append must succeed (got ${r2.status}: ${r2.body.slice(0, 200)})`);
        assert.equal(r2.header("x-bili-env-rids"), "4,5", `append rids continue the ledger (got ${String(r2.header("x-bili-env-rids"))})`);
        await settle(sidO);
        const rows2 = stateRows(sidO).filter((r) => r.msgid !== "egress-system");
        assert.deepEqual(rows2.map((r) => [r.rid, r.msgid]), [[1, "m1"], [2, "m2"], [3, "m3"], [4, "m4"], [5, "m5"]], `ledger after append (got ${JSON.stringify(rows2.map((r) => [r.rid, r.msgid]))})`);

        // 3. ANTHROPIC / RESPONSES / GOOGLE — each on its own fresh session; the
        //    header is positional and matches that session's ledger.
        const lanes: Array<{ path: string; sid: string; entries: Array<{ id: string; msg: Record<string, unknown> }>; msgids: string[] }> = [
            { path: "/v1/messages", sid: "envrids-anthropic", entries: [entry("a1", "user", "alpha"), entry("a2", "assistant", "beta")], msgids: ["a1", "a2"] },
            { path: "/v1/responses", sid: "envrids-responses", entries: [entry("r1", "user", "epsilon"), entry("r2", "assistant", "zeta")], msgids: ["r1", "r2"] },
            { path: `/v1beta/models/${MODEL}:generateContent`, sid: "envrids-google", entries: [gentry("g1", "gamma"), gentry("g2", "delta")], msgids: ["g1", "g2"] },
        ];
        for (const lane of lanes) {
            const r = await post(lane.path, mbody({ v: 1, cmd: "create", entries: lane.entries }), lane.sid);
            assert.equal(r.status, 200, `create on ${lane.path} must succeed (got ${r.status}: ${r.body.slice(0, 200)})`);
            assert.equal(r.header("x-bili-env-rids"), "1,2", `${lane.path} rids are positional (got ${String(r.header("x-bili-env-rids"))})`);
            await settle(lane.sid);
            const rows = stateRows(lane.sid).filter((r) => r.msgid !== "egress-system");
            assert.deepEqual(rows.map((x) => [x.rid, x.msgid]), [[1, lane.msgids[0]], [2, lane.msgids[1]]], `${lane.path} ledger rids match the header (got ${JSON.stringify(rows.map((x) => [x.rid, x.msgid]))})`);
        }

        // 4. NEGATIVE — no envelope: whatever the turn's fate (this config
        //    serves it), the rid map is gated on the envelope being present,
        //    exactly like the ack.
        const sidNone = "envrids-none";
        const rNone = await post("/v1/chat/completions", { model: MODEL, stream: false, messages: [{ role: "user", content: "hi" }] }, sidNone);
        assert.equal(rNone.header("x-bili-env-rids"), null, `a no-envelope turn carries no rid map (got ${String(rNone.header("x-bili-env-rids"))}, status ${rNone.status})`);
        assert.equal(rNone.header("x-bili-ack"), null, `a no-envelope turn carries no ack (got ${String(rNone.header("x-bili-ack"))})`);

        // 5. NEGATIVE — a swallowed op-log record (the #8718 fault): the turn
        //    still serves 200 but carries NEITHER ack NOR rid map (record failed).
        const sidSwallow = "envrids-swallow";
        // Seed a HEALTHY create first (seam not yet installed) so the session
        // has a ledger to append to.
        const seed = await post("/v1/chat/completions", mbody({ v: 1, cmd: "create", entries: [entry("s0", "user", "seed")] }), sidSwallow);
        assert.equal(seed.status, 200, `seed create must succeed (got ${seed.status}: ${seed.body.slice(0, 200)})`);
        await settle(sidSwallow);
        // NOW install the swallow seam (the #8718 fault) and append.
        const realOpLog = store.egressOpLogStore();
        assert.ok(realOpLog !== null, "the egress plane is on — the op-log store must exist");
        const origEgOls = store.egressOpLogStore;
        const failAppend = (): never => { throw new EgressConcurrentWriteError(sidSwallow, 0, 1); };
        const failingOpLog = new Proxy(realOpLog, {
            get(target, prop, receiver) {
                if (prop === "egressAppendTurn" || prop === "egressAppendFold") return failAppend;
                const value = Reflect.get(target, prop, target);
                return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
            },
        });
        store.egressOpLogStore = () => failingOpLog;
        const rSwallow = await post("/v1/chat/completions", mbody({ v: 1, cmd: "append", anchorId: "s0", entries: [entry("s1", "assistant", "swallowed")] }), sidSwallow);
        store.egressOpLogStore = origEgOls; // restore before asserting
        assert.equal(rSwallow.status, 200, `the swallowed-record turn still serves (got ${rSwallow.status}: ${rSwallow.body.slice(0, 200)})`);
        assert.equal(rSwallow.header("x-bili-ack"), null, `a swallowed record carries no ack (the #8718 gate)`);
        assert.equal(rSwallow.header("x-bili-env-rids"), null, `a swallowed record carries no rid map (got ${String(rSwallow.header("x-bili-env-rids"))})`);
        await settle(sidSwallow);
        assert.ok(!stateRows(sidSwallow).some((r) => r.msgid === "s1"), `the swallowed turn records nothing (got ${JSON.stringify(stateRows(sidSwallow).map((r) => r.msgid))})`);
    } finally {
        const closeQuiet = async (s: http.Server): Promise<void> => {
            s.closeAllConnections?.();
            await Promise.race([s.close(() => undefined), new Promise((r) => setTimeout(r, 2_000))]);
        };
        if (srv) await closeQuiet(srv);
        if (upstream) await closeQuiet(upstream);
    }
});