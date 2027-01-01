// #7857 review F3 (KDD #25 WRITE side): a fresh egress-plane database
// creates exactly the core trio (sessions/session_ext/kv_store) plus the
// egress tables — none of the 12 legacy tables (schema.ts
// STORAGE_DDL_V1_CORE vs _LEGACY; the gate: shadow.ts
// `legacyTables: !egressPlaneGateOn() || BILI_TEST_FORCE_FULL_DDL`).
//
// Since #8821 arm-all (#8854), EVERY wire lane arms the egress authority —
// the plain (non-pinned) proxy session is no longer record-only; the op log
// is its authority and the unified sessions row freezes at the arm point
// (#7474 P2). The #7857 F3 bug class survives the premise change and is
// still what this pins: a fresh egress DB must not crash the FIRST unified
// write (`no such table: messages` used to roll back the whole ingest
// transaction — the sessions row was lost and every later save re-crashed).
// For a plain session the arm-point write IS that first unified write now.
//
// Pinned here: egress plane ON, fresh DB, two turns of a plain (non-pinned)
// header conversation — the core row lands AT THE ARM POINT with its
// metadata, no no-such-table crash on any save, BOTH turns reach the op log
// (the authority that now holds the session — pre-fix the row was lost and
// nothing was recoverable), and the DB carries exactly the 8 core+egress
// tables. (stats no longer accumulate in the frozen row; the requests>=2
// proxy is replaced by the op-log assertion.)

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
// Deliberately NO BILI_TEST_FORCE_FULL_DDL — the production 7-table shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { dataDir } from "../src/paths.js";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";

const WINDOW = 4_000_000;
const MODEL = "f3-nonpinned-7857";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

// #9732: turn 1 bootstraps the (empty-ledger) conversation; a turn > 1 is an
// anchored incremental resend that carries the previous turn's server-stamped
// reply as the fork point (#9633 retired the full-history path), so the gate
// sees an anchor-lost fork instead of a bootstrap against a non-empty ledger.
const body = (turn: number, echo?: string): string =>
    JSON.stringify({
        model: MODEL, stream: false, max_tokens: 4096,
        messages: turn > 1 && echo !== undefined
            ? [{ role: "assistant", content: echo }, { role: "user", content: `f3 conversation turn ${turn}` }]
            : [{ role: "user", content: `f3 conversation turn ${turn}` }],
    });

test("#7857 F3: a non-pinned session persists its core row on a 7-table egress DB (no no-such-table crash, metadata survives repeated saves)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "f3-nonpinned-7857-"));
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    const warnLines: string[] = [];
    setLogCapture((lvl, m) => { if (lvl === "warn" || lvl === "error") warnLines.push(m); });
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
                    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                }));
            });
        });
        upstream.listen(0, "127.0.0.1");
        await listen(upstream);
        const llmUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: llmUrl,
            routes: {},
            modelContextLimit: WINDOW, kernelConfig: defaultConfig(WINDOW),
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
        const post = (b: string): Promise<{ status: number; text: string }> =>
            fetch(`${base}/v1/chat/completions`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": "f3-conv" },
                body: b,
                signal: AbortSignal.timeout(60_000),
            }).then(async (r) => ({ status: r.status, text: await r.text() }));
        const postOk = async (p: Promise<{ status: number; text: string }>, label: string): Promise<void> => {
            const r = await p;
            assert.equal(r.status, 200, `${label} (got ${r.status}: ${r.text.slice(0, 300)})`);
        };
        // Two turns of the same (non-pinned) conversation: the FIRST save
        // pre-fix crashed AND the SECOND re-crashed (WARN on every save).
        // #9732: turn 2 is an anchored incremental resend carrying turn 1's
        // server-stamped reply as the fork point (#9633 retired the full path).
        const r1 = await post(body(1));
        assert.equal(r1.status, 200, `turn 1 (got ${r1.status}: ${r1.text.slice(0, 300)})`);
        const reply1 = ((JSON.parse(r1.text) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content) ?? "";
        await postOk(post(body(2, reply1)), "turn 2");

        const candidates = [
            join(dataDir(), "sessions", "index.db"), // XDG_DATA_HOME=dir; local (tsx) builds use the channel-suffixed data root
            join(dir, "sessions", "index.db"),
            join(dir, "data", "billion-context", "sessions", "index.db"),
        ];
        const dbPath = candidates.find((p) => existsSync(p)) ?? candidates[0];
        // Open a SECOND, read-write connection: the writer's committed
        // frames sit in index.db-wal while it is open, and a readOnly
        // connection cannot rebuild the WAL index (it needs write access
        // to -shm) — a normal connection reads the committed WAL frames
        // through the writer's existing -shm.
        // Poll: the flush is debounced (15ms here) but the row must appear.
        let row: { metadata: string; title: string | null } | null = null;
        let allIds: string[] = [];
        for (let i = 0; i < 100 && row === null; i++) {
            if (!existsSync(dbPath)) {
                await new Promise((res) => setTimeout(res, 100));
                continue;
            }
            const db = new DatabaseSync(dbPath);
            try {
                allIds = (db.prepare("SELECT session_id FROM sessions").all() as { session_id: string }[]).map((r) => r.session_id);
                const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
                // The production 7-table (+) shape: no legacy group.
                for (const t of ["messages", "content", "blocks", "orphan_blocks", "conversations", "refs", "dead_refs", "ccr_entries", "message_media"]) {
                    assert.ok(!tables.includes(t), `fresh egress DB must not create the legacy table ${t} (got ${tables.join(", ")})`);
                }
                // The armed lane's arm-point write is the target now: the row
                // lands with the egressAuthority latch, and the freeze (#7474
                // P2 — op log is the authority) means no later save updates it.
                const r = db.prepare("SELECT metadata_json AS metadata, title FROM sessions WHERE session_id LIKE 'f3-conv%'").get() as { metadata: string; title: string | null } | undefined;
                if (r && r.metadata.includes('"egressAuthority":true')) row = r;
            } finally {
                db.close();
            }
            if (row === null) await new Promise((res) => setTimeout(res, 100));
        }
        assert.ok(row !== null, `the core sessions row for the non-pinned session landed at the arm point with the egressAuthority latch (sessions table: ${JSON.stringify(allIds)}; warns: ${warnLines.slice(0, 4).join(" | ")})`);
        assert.ok(row.metadata.length > 0, `the metadata column landed (got ${JSON.stringify(row.metadata)})`);
        const meta = JSON.parse(row.metadata) as Record<string, unknown>;
        assert.ok(Object.keys(meta).length > 0, "metadata_json is a non-empty object");
        assert.ok(meta.egressAuthority === true, `the arm-point latch is in the metadata (got ${JSON.stringify(meta)})`);
        // Both turns must have reached the op log — the authority that now
        // holds the session (the frozen sessions row is not the counter; the
        // pre-fix bug lost the row entirely, so nothing was recoverable).
        const dbFlow = new DatabaseSync(dbPath);
        let flowTotal = -1;
        try {
            flowTotal = (dbFlow.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id LIKE 'f3-conv%'").get() as { n: number }).n;
        } finally { dbFlow.close(); }
        assert.ok(flowTotal >= 2, `both turns reached the op log — the authority (got ${flowTotal} egress_flow rows)`);
        assert.ok(!warnLines.some((l) => l.includes("no such table")), `no no-such-table crash on any save (saw: ${warnLines.filter((l) => l.includes("no such table")).slice(0, 3).join(" | ")})`);
        assert.ok(!warnLines.some((l) => l.includes("failed to ingest")), `no failed-to-ingest WARN on any save (saw: ${warnLines.filter((l) => l.includes("failed to ingest")).slice(0, 3).join(" | ")})`);
    } finally {
        setLogCapture(null);
        store?.closeQuietly();
        srv?.closeAllConnections?.();
        await new Promise<void>((r) => { if (srv) srv.close(() => r()); else r(); });
        await new Promise<void>((r) => { if (upstream) upstream.close(() => r()); else r(); });
    }
});
