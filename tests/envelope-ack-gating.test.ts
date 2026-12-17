// #8718 ack gating (Review B major / Review A MINOR-1) — a turn whose op-log
// record was SWALLOWED (a concurrent writer moved the log, or a corrupt log
// point) must NOT carry `x-bili-ack`. The ack is the client's tail boundary:
// stamping it when this turn's rows never landed would push the boundary past
// unrecorded elements, silently dropping a turn of context (the client would
// never re-send them). With no ack the client KEEPS its boundary (2026-12-15
// create-fence ruling) and re-ships the same tail as an APPEND next turn —
// the only convergence path left; a create on a live ledger dies with 400
// envelope_create_not_first.
//
// Seam: the race-flag pattern of issue7574-egress-seam.test.ts (MemStore.race
// throws EgressConcurrentWriteError), lifted to the HTTP level. The op-log
// store's append methods are made to throw that exact fault — the one
// recordEgressTurnSafely swallows — while reads still work, so the lane reads
// the base view and only the WRITE fails. The response headers carry the proof.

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
import { EgressConcurrentWriteError } from "../src/storage/egress-state.ts";

const MODEL = "gpt-test";
process.env.BILI_TEST_FORCE_FULL_DDL = "1"; // mixed egress/legacy control DB

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

// Minimal body (owner ruling 2026-11-30, discussions/7978): envelope sessions
// ship ONLY the envelope + model — no vendor `messages`.
const mbody = (env: Record<string, unknown>) => ({ model: MODEL, stream: false, x_bili_env: env });
const entry = (id: string, role: "user" | "assistant", text: string) => ({ id, msg: { role, content: text } });

test("ack gating: a swallowed op-log record carries NO x-bili-ack, and the next append converges (a create on the live ledger is fenced)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-ack-gating-"));
    test.after(() => {
        _resetStoreForTest(); // close the index.db handle BEFORE rmSync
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
        const SID = "conv-ack-gating";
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
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "flush landed");
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "flush settled");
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

        // 1. CREATE — healthy baseline: the record lands and the ack IS stamped.
        const r1 = await post(mbody({ v: 1, cmd: "create", entries: [entry("u1", "user", "hello")] }));
        assert.equal(r1.status, 200, `create turn must succeed (got ${r1.status}: ${r1.body.slice(0, 200)})`);
        assert.match(r1.header("x-bili-ack") ?? "", /^\d+$/, `a healthy turn acks its record (got ${String(r1.header("x-bili-ack"))})`);
        await settle();
        const rowsAfterCreate = stateMsgids().length;
        assert.ok(rowsAfterCreate >= 2, `the healthy turn records ledger rows (got ${rowsAfterCreate})`);

        // 2. SEAM — make the op-log store's append throw EgressConcurrentWriteError
        //    (the exact fault recordEgressTurnSafely swallows). Reads still work, so
        //    the lane reads the base view and only the WRITE fails — the
        //    swallowed-failure shape, deterministically. Both append entry points are
        //    covered (the real store records through the fold write when a block
        //    ledger is present, the plain append otherwise).
        const realOpLog = store.egressOpLogStore();
        assert.ok(realOpLog !== null, "the egress plane is on — the op-log store must exist");
        const origEgOls = store.egressOpLogStore;
        const failAppend = (): never => { throw new EgressConcurrentWriteError(SID, 0, 1); };
        const failingOpLog = new Proxy(realOpLog, {
            get(target, prop, receiver) {
                if (prop === "egressAppendTurn" || prop === "egressAppendFold") return failAppend;
                const value = Reflect.get(target, prop, target);
                return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
            },
        });
        store.egressOpLogStore = () => failingOpLog;

        // 3. APPEND whose record is swallowed: the turn still serves (200, not a
        //    protocol fault), but it must NOT carry x-bili-ack — the record did not
        //    land, so the client's boundary must not advance past unrecorded elements.
        const r2 = await post(
            mbody({ v: 1, cmd: "append", anchorRid: Number(r1.header("x-bili-ack")), entries: [entry("a1", "assistant", "hi there"), entry("u2", "user", "again")] }),
        );
        assert.equal(r2.status, 200, `the swallowed-record turn still serves (got ${r2.status}: ${r1.body.slice(0, 200)})`);
        assert.equal(r2.header("x-bili-env-fault"), null, "a swallowed record is not a protocol fault (no 4xx)");
        assert.equal(r2.header("x-bili-ack"), null, `a swallowed record must NOT stamp the ack (got ${String(r2.header("x-bili-ack"))}) — this is the #8718 gate`);
        await settle();
        assert.equal(
            stateMsgids().length,
            rowsAfterCreate,
            `the swallowed turn records nothing (got ${stateMsgids().length} rows, baseline ${rowsAfterCreate})`,
        );

        // 4. RESTORE + FENCE — with the store healthy again, the OLD recovery
        //    (a full CREATE re-sending everything) is FENCED (owner ruling
        //    2026-12-15): create is the first-message bootstrap only, so a
        //    create on the live ledger dies 400 envelope_create_not_first and
        //    records nothing. The convergence path is an APPEND carrying the
        //    unrecorded tail — exactly what a client that kept its ack re-ships.
        store.egressOpLogStore = origEgOls;
        const r3 = await post(
            mbody({ v: 1, cmd: "create", entries: [entry("u1", "user", "hello"), entry("a1", "assistant", "hi there"), entry("u2", "user", "again"), entry("u3", "user", "third")] }),
        );
        assert.equal(r3.status, 400, `a create on the live ledger must be fenced (got ${r3.status}: ${r3.body.slice(0, 200)})`);
        assert.equal(r3.header("x-bili-env-fault"), "envelope_create_not_first");
        await settle();
        assert.equal(stateMsgids().length, rowsAfterCreate,
            `the fenced create records nothing and retires nothing (got ${stateMsgids().length} rows, baseline ${rowsAfterCreate})`);

        const r4 = await post(
            mbody({ v: 1, cmd: "append", anchorRid: Number(r1.header("x-bili-ack")), entries: [entry("a1", "assistant", "hi there"), entry("u2", "user", "again"), entry("u3", "user", "third")] }),
        );
        assert.equal(r4.status, 200, `the tail append must succeed (got ${r4.status}: ${r4.body.slice(0, 200)})`);
        assert.match(r4.header("x-bili-ack") ?? "", /^\d+$/, `the tail append acks the converged branch (got ${String(r4.header("x-bili-ack"))})`);
        await settle();
        assert.ok(stateMsgids().length > rowsAfterCreate,
            `the append converges — the ledger grew past the swallowed turn (got ${stateMsgids().length} rows, baseline ${rowsAfterCreate})`);
        // The swallow was logged (proves the failure path ran, not a silent skip).
        assert.ok(
            logs.some((l) => l.includes(SID) && /recording skipped this turn|legacy kept|rebuild failed/.test(l)),
            `the swallowed record is logged server-side (got ${logs.filter((l) => l.includes(SID)).slice(-3).join(" | ")})`,
        );
    } finally {
        const closeQuiet = async (s: http.Server): Promise<void> => {
            s.closeAllConnections?.();
            await Promise.race([s.close(() => undefined), new Promise((r) => setTimeout(r, 2_000))]);
        };
        if (srv) await closeQuiet(srv);
        if (upstream) await closeQuiet(upstream);
    }
});