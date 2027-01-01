/**
 * #sessions-list-perf: the egress-instance SQL-paged web session list.
 *
 * The old list rebuilt EVERY session summary on every page request (one full
 * SQL + per-row JSON.parse of stats/metadata + summaryOf for ALL sessions),
 * then sliced the requested page out of memory — "翻页要10s" at scale. The
 * new path filters/sorts over a probe projection of the sessions table (one
 * scan, json_extract scalars behind json_valid guards, zero JSON blobs),
 * fetches full rows for ONLY the visible page, and overlays live in-memory
 * sessions exactly as mergedSummaries did. This suite pins the two paths
 * byte-identical over a filter/paging matrix, plus the stub/live/egress/
 * ledger edge cases and the empty-id short circuit.
 */

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
// The owner's real layout (#7474): unified full + the 7-table egress DDL —
// no legacy messages table, so the probes path is the live one.
process.env.BILI_STORAGE_UNIFIED = "full";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "bili-sessions-list-sql-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");

import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { openSqliteDatabase, type SqliteDatabase } from "../src/storage/driver.ts";
import { getSession, _resetSessionsForTest } from "../src/session.ts";
import { buildSessionPage, hiddenEmptyCount, _resetDiskCacheForTest } from "../src/web/sessions-data.ts";
import { rmrf } from "./tmp-rm.ts";

type Db = SqliteDatabase;

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

interface SeedRow {
    id: string;
    protocol: string | null;
    label?: string | null;
    title?: string | null;
    hostTitle?: string | null;
    updatedAt: number;
    stats?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
}

const SEEDS: SeedRow[] = [
    { id: "sq-a", protocol: "anthropic", label: "L1", title: "Alpha Report", updatedAt: T0 - HOUR, stats: { requests: 5, contextTokens: 1000 }, metadata: { clientHint: "vscode" } },
    { id: "sq-b", protocol: "openai", hostTitle: "Hosted Beta", updatedAt: T0 - 2 * HOUR, stats: { requests: 2, contextTokens: 0 }, metadata: { pluginAgent: "cursor" } },
    { id: "sq-c", protocol: "anthropic", title: "gamma", updatedAt: T0 - 3 * HOUR, stats: { requests: 3, contextTokens: 0 }, metadata: { derivedFromSessionId: "sq-a" } },
    { id: "sq-stub", protocol: "anthropic", title: "stub session", updatedAt: T0 - 4 * HOUR, stats: { requests: 1, contextTokens: 0 } },
    { id: "sq-egress", protocol: "openai", title: "egress one", updatedAt: T0 - 5 * HOUR, stats: { requests: 1, contextTokens: 0 } },
    { id: "sq-ledger", protocol: "openai", title: "ledger", updatedAt: T0 - 6 * HOUR, stats: { requests: 0 }, metadata: { cacheLedger: { agg: { requests: 7 } } } },
    { id: "sq-dup", protocol: "openai", label: "ZZZ", title: "Alpha Dup", updatedAt: T0 - 7 * HOUR, stats: { requests: 4, contextTokens: 0 } },
    { id: "sq-live", protocol: "anthropic", title: "live twin", updatedAt: T0 - 8 * HOUR, stats: { requests: 99, contextTokens: 9999 } },
    // Empty-string pluginAgent must fall through to clientHint (summaryOf semantics).
    { id: "sq-empty-agent", protocol: "openai", title: "empty agent", updatedAt: T0 - 9 * HOUR, stats: { requests: 2, contextTokens: 0 }, metadata: { pluginAgent: "", clientHint: "chrome" } },
    // A JSON-STRING cacheLedger.agg.requests: the old path compares it raw
    // ("3" > 0 is true, Math.max coerces), so it counts as 3 and stays
    // visible — num() would zero it and silently flip stub hiding.
    { id: "sq-strledger", protocol: "openai", title: "string ledger", updatedAt: T0 - 10 * HOUR, stats: { requests: 1, contextTokens: 0 }, metadata: { cacheLedger: { agg: { requests: "3" } } } },
    // label === id: summaryOf treats it as "no title" (#1426) — pins the
    // suppression end-to-end through the SQL-paged row fetch.
    { id: "sq-selflabel", protocol: "anthropic", label: "sq-selflabel", title: "self labeled", updatedAt: T0 - 11 * HOUR, stats: { requests: 2, contextTokens: 0 } },
];

interface Q {
    q?: string;
    protocol?: string;
    client?: string;
    state?: "live" | "history";
    kind?: "top" | "child";
    page?: number;
    pageSize: number;
}

test("#sessions-list-perf: the SQL-paged list matches the full-rebuild path over the whole filter matrix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-sessions-list-sql-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    let db: Db | null = null;
    const vd = (): Db => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        // Live session FIRST (fresh — the table is still empty, so no disk
        // twin is adopted), then seed the SQL rows incl. its stale twin.
        const live = getSession("sq-live", { protocol: "anthropic" });
        live.stats.requests = 4;
        live.stats.contextTokens = 200;
        live.lastSeen = Date.now();

        const ins = vd().prepare(
            "INSERT INTO sessions (session_id, protocol, label, title, host_title, created_at, updated_at, stats_json, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        for (const s of SEEDS) {
            ins.run(s.id, s.protocol, s.label ?? null, s.title ?? null, s.hostTitle ?? null, s.updatedAt, s.updatedAt, JSON.stringify(s.stats ?? {}), JSON.stringify(s.metadata ?? {}));
        }
        // An egress record makes sq-egress non-stub (hasEgress).
        vd().prepare(
            "INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at) VALUES (?, 1, 'm1', 0, 1, 1, 10, 'text', 'req', 'user', ?, 0, '', '{}', ?)",
        ).run("sq-egress", T0, T0);

        // Non-vacuity gate: the fast path must actually run. If the dispatch
        // gate bailed (non-authoritative baseline / legacy tables / degraded
        // sidecar), buildSessionPage silently falls back to the full rebuild
        // and every comparison in the differential below would be legacy vs
        // legacy — passing without testing anything. Counting webListProbes
        // calls does NOT catch that (the bail happens inside the call), so
        // count webSummaryRowsByIds instead: its only production call site
        // (src/web/sessions-data.ts) sits inside the fast path, past every
        // bail point — a count > 0 proves the fast path ran and attempted the
        // SQL page fetch (a degraded or short fetch still counts, but then
        // falls back to the full rebuild with a warn log).
        {
            const original = store.webSummaryRowsByIds;
            let pageFetches = 0;
            store.webSummaryRowsByIds = (ids: readonly string[]) => {
                pageFetches++;
                return original.call(store, ids);
            };
            try {
                const warm = await buildSessionPage({ pageSize: 3 });
                assert.ok(pageFetches > 0, "the SQL-paged path must be active for the differential matrix to mean anything (webSummaryRowsByIds was never called — the dispatch gate bailed)");
                assert.ok(warm.sessions.length > 0, "the warm build must produce a page");
            } finally {
                store.webSummaryRowsByIds = original;
            }
        }

        const queries: Q[] = [
            { pageSize: 3 },
            { page: 2, pageSize: 3 },
            { page: 3, pageSize: 3 },
            { page: 9, pageSize: 3 },
            { q: "alpha", pageSize: 3 },
            { q: "ALPHA", pageSize: 3 },
            { q: "zzz", pageSize: 3 },
            { q: "sq-c", pageSize: 3 },
            { protocol: "anthropic", pageSize: 3 },
            { protocol: "openai", pageSize: 3 },
            { protocol: "bogus", pageSize: 3 },
            { client: "vscode", pageSize: 3 },
            { client: "cursor", pageSize: 3 },
            { client: "chrome", pageSize: 3 },
            { state: "live", pageSize: 3 },
            { state: "history", pageSize: 3 },
            { kind: "top", pageSize: 3 },
            { kind: "child", pageSize: 3 },
            { protocol: "anthropic", state: "history", page: 2, pageSize: 2 },
            { q: "a", pageSize: 200 },
        ];
        for (const q of queries) {
            const fresh = await buildSessionPage(q);
            const original = store.webListProbes;
            store.webListProbes = () => null;
            try {
                const legacy = await buildSessionPage(q);
                assert.deepEqual(fresh, legacy, "SQL-paged path must match the full rebuild for " + JSON.stringify(q));
            } finally {
                store.webListProbes = original;
            }
        }

        // Direct edge assertions on the new path.
        const p1 = await buildSessionPage({ pageSize: 50 });
        assert.equal(p1.unfilteredTotal, 10, "11 seeded, 1 empty stub hidden");
        assert.equal(p1.total, 10);
        assert.equal(hiddenEmptyCount(), 1);
        assert.ok(!p1.sessions.some((s) => s.id === "sq-stub"), "the empty stub stays hidden");
        assert.equal(p1.sessions[0].id, "sq-live", "the live session sorts first");
        assert.equal(p1.sessions[0].requests, 4, "the live overlay beats the stale DB twin (99)");
        assert.equal(p1.sessions[0].contextTokens, 200);
        assert.equal(p1.sessions[0].live, true);
        const eg = p1.sessions.find((s) => s.id === "sq-egress");
        assert.equal(eg?.hasEgress, true, "an egress record keeps a 1-request session visible");
        const led = p1.sessions.find((s) => s.id === "sq-ledger");
        assert.equal(led?.requests, 7, "cacheLedger.agg.requests counts even with stats.requests 0");
        const str = p1.sessions.find((s) => s.id === "sq-strledger");
        assert.equal(str?.requests, 3, "a JSON-string ledger count coerces like the old path (not zero)");
        assert.equal(str?.hasLedger, true);
        const self = p1.sessions.find((s) => s.id === "sq-selflabel");
        assert.equal(self?.label, undefined, "label === id is suppressed as no-title (#1426)");
        assert.deepEqual(p1.protocols, ["anthropic", "openai"]);
        assert.deepEqual(p1.clients, ["chrome", "cursor", "vscode"]);
        // Ordering: live, a, b, c, egress, ledger, dup, empty-agent, strledger, selflabel (updatedAt desc).
        assert.deepEqual(p1.sessions.map((s) => s.id), ["sq-live", "sq-a", "sq-b", "sq-c", "sq-egress", "sq-ledger", "sq-dup", "sq-empty-agent", "sq-strledger", "sq-selflabel"]);
        // The page fetch only ever asks for the visible ids.
        assert.deepEqual(store.webSummaryRowsByIds([]), [], "an empty id list short-circuits");
        const one = store.webSummaryRowsByIds(["sq-a"]);
        assert.equal(one.length, 1);
        assert.equal(one[0].sessionId, "sq-a");
        assert.equal(one[0].title, "Alpha Report");
    } finally {
        _resetSessionsForTest();
        _resetDiskCacheForTest();
        _resetStoreForTest();
        store.closeQuietly();
        try { (db as { close(): void } | null)?.close(); } catch { /* best-effort */ }
        rmrf(dir);
    }
});
