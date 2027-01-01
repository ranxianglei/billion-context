/**
 * #9712 regression tests — webSummaryRows streams instead of materializing.
 *
 * The admin panel's /__bili/pricing ran getStore().unifiedWebSummaries() →
 * webSummaryRows(), whose `.all()` materialized EVERY row of the sessions
 * table INCLUDING the full stats_json/metadata_json TEXT (~540MB across
 * ~61.6k sessions on the reported ledger) inside one engine call
 * (node:sqlite StatementSync::All). Peak heap ~1.4GB → OOM kill of a 512MB
 * process the moment the panel was opened. Reproduced on 0.1.218 AND
 * 0.1.219: a bare `GET /__bili/pricing` against a 61.6k-session ledger
 * snapshot with a 512MB heap killed the process in ~12-14s with "Reached
 * heap limit Allocation failed - JavaScript heap out of memory" ending in
 * StatementSync::All.
 *
 * Fix contract pinned here:
 *   1. Streaming parity: the streamed rows carry EXACTLY the aggregates the
 *      .all() rows carried (block counts, first-topic/summary lead by ord,
 *      active compressed-token sum, json_valid degradation, JSON TEXT
 *      passthrough).
 *   2. One-shot: the iterable is a stream — a second iteration yields
 *      nothing (consumers must materialize if they need the rows twice).
 *   3. A mid-scan database failure surfaces from the ITERATION site —
 *      logged (not silent), then re-thrown. Call-time statement failure
 *      keeps the #7156 contract (null → disk walk); that facet is pinned in
 *      issue7156-storage-corruption.test.ts FIX 2 and not duplicated here.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { UnifiedStore, type WebSummaryRow } from "../src/storage/store.js";
import { probeBuiltinSqlite, probeHostBetterSqlite3, setDatabaseSyncFactoryForTests } from "../src/storage/driver.js";
import type { NodeSqliteDatabase } from "../src/storage/driver.js";
import { setLogCapture } from "../src/logger.js";

// Egress plane defaults ON since #8452; this suite exercises the LEGACY tier's
// streaming (sessions + blocks), so pin it OFF like issue7156 does.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

const SKIP = probeBuiltinSqlite() || probeHostBetterSqlite3() ? undefined : "no SQLite engine available on this host";

function tmpDir(): string {
    return mkdtempSync(join(tmpdir(), "bili-issue9712-"));
}

interface SeedSession {
    id: string;
    title?: string;
    updatedAt: number;
    statsJson?: string;
    metadataJson?: string;
    blocks?: Array<{ id: string; ord: number; active: number; payload: string }>;
}

/** Build the real schema (open+close creates the tables), then seed sessions
 *  and blocks via a raw connection. Returns the db path. */
function seedLegacy(dir: string, sessions: SeedSession[]): string {
    const p = join(dir, "index.db");
    const s0 = UnifiedStore.open(p);
    s0.close();
    const ro = new DatabaseSync(p);
    try {
        // blocks carries a FOREIGN KEY to content (summary/covered hash) —
        // seed the content row first (same as issue7156's helper).
        ro.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES ('h', 1, 1, 'sha256', x'00')").run();
        for (const sess of sessions) {
            ro.prepare(
                "INSERT INTO sessions (session_id, title, created_at, updated_at, stats_json, metadata_json) VALUES (?, ?, 1, ?, ?, ?)",
            ).run(sess.id, sess.title ?? sess.id, sess.updatedAt, sess.statsJson ?? "{}", sess.metadataJson ?? "{}");
            for (const b of sess.blocks ?? []) {
                ro.prepare(
                    "INSERT INTO blocks (block_id, session_id, ord, start_seq, end_seq, tier, summary_hash, covered_hash, payload_json, created_at, active) VALUES (?, ?, ?, 0, 1, 1, 'h', 'h', ?, 1, ?)",
                ).run(b.id, sess.id, b.ord, b.payload, b.active);
            }
        }
    } finally {
        ro.close();
    }
    return p;
}

function collect(rows: Iterable<WebSummaryRow>): Map<string, WebSummaryRow> {
    const out = new Map<string, WebSummaryRow>();
    for (const r of rows) out.set(r.sessionId, r);
    return out;
}

function countRows(rows: Iterable<unknown>): number {
    let n = 0;
    for (const _row of rows) n++;
    return n;
}

test("#9712 streaming parity: the streamed rows carry the same aggregates .all() produced", { skip: SKIP }, () => {
    const dir = tmpDir();
    try {
        const p = seedLegacy(dir, [
            {
                id: "s1",
                title: "multi",
                updatedAt: 100,
                statsJson: JSON.stringify({ turns: 3 }),
                metadataJson: JSON.stringify({ cacheLedger: { agg: { saved: 123 } } }),
                blocks: [
                    // Lead block: has a summary but no topic → firstSummary is
                    // the lead, firstTopic degrades to null (7156 semantics).
                    { id: "b1", ord: 1, active: 1, payload: JSON.stringify({ topic: null, summary: "lead summary", compressedTokens: 10 }) },
                    // Inactive block: counted in `blocks`, NOT in the token sum.
                    { id: "b2", ord: 2, active: 0, payload: JSON.stringify({ topic: "t2", summary: null, compressedTokens: 20 }) },
                    // Corrupt block: counted, its tokens not summed (#7156).
                    { id: "b3", ord: 3, active: 1, payload: "{oops" },
                ],
            },
            {
                id: "s2",
                title: "single",
                updatedAt: 200,
                blocks: [{ id: "b4", ord: 1, active: 1, payload: JSON.stringify({ topic: "lead", summary: "s", compressedTokens: 5 }) }],
            },
            { id: "s3", title: "stub", updatedAt: 300 },
        ]);
        const s = UnifiedStore.open(p);
        try {
            const rows = collect(s.webSummaryRows());
            assert.equal(rows.size, 3, "all sessions streamed");
            const s1 = rows.get("s1")!;
            assert.equal(s1.blocks, 3, "block COUNT includes corrupt/inactive blocks");
            assert.equal(s1.firstSummary, "lead summary", "the lead comes from the first block WITH a topic/summary, by ord");
            assert.equal(s1.firstTopic, null, "topic null when the lead block has none");
            assert.equal(s1.activeCompressedTokens, 10, "only valid ACTIVE blocks sum (corrupt → skipped, inactive → excluded)");
            assert.equal(s1.status, "active");
            assert.equal(s1.updatedAt, 100);
            assert.equal((JSON.parse(s1.statsJson) as { turns: number }).turns, 3, "statsJson TEXT carried whole");
            assert.equal((JSON.parse(s1.metadataJson) as { cacheLedger: { agg: { saved: number } } }).cacheLedger.agg.saved, 123, "metadataJson TEXT carried whole");
            const s2 = rows.get("s2")!;
            assert.equal(s2.blocks, 1);
            assert.equal(s2.firstTopic, "lead");
            assert.equal(s2.firstSummary, "s");
            assert.equal(s2.activeCompressedTokens, 5);
            const s3 = rows.get("s3")!;
            assert.equal(s3.blocks, 0, "a blockless session streams as a stub");
            assert.equal(s3.firstTopic, null);
            assert.equal(s3.firstSummary, null);
            assert.equal(s3.activeCompressedTokens, 0);
            assert.equal(s3.egressRecords, 0, "legacy instances report 0 egress records");
        } finally {
            s.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#9712 one-shot contract: re-iterating the SAME webSummaryRows iterable yields nothing", { skip: SKIP }, () => {
    const dir = tmpDir();
    try {
        const p = seedLegacy(dir, [{ id: "s1", updatedAt: 1 }]);
        const s = UnifiedStore.open(p);
        try {
            const rows = s.webSummaryRows();
            assert.equal(countRows(rows), 1, "first iteration delivers the row");
            assert.equal(countRows(rows), 0, "the iterable is a one-shot stream (materialize if you need the rows twice)");
        } finally {
            s.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#9712 mid-scan failure: surfaces from the iteration site, logged, re-thrown", { skip: SKIP }, () => {
    const dir = tmpDir();
    try {
        const p = seedLegacy(dir, [
            { id: "s1", updatedAt: 1 },
            { id: "s2", updatedAt: 2 },
        ]);
        // Fault injection through the driver's node:sqlite factory seam: the
        // web-summary statement streams its FIRST row, then blows up.
        setDatabaseSyncFactoryForTests((path: string): NodeSqliteDatabase => {
            const real = new DatabaseSync(path);
            const realAny = real as unknown as NodeSqliteDatabase & { prepare: (sql: string) => ReturnType<NodeSqliteDatabase["prepare"]> };
            const wrapped: NodeSqliteDatabase = {
                exec: (sql) => realAny.exec(sql),
                prepare: (sql: string) => {
                    const stmt = realAny.prepare(sql);
                    if (typeof stmt.iterate !== "function" || !sql.includes("WITH bl AS")) return stmt;
                    const origIterate = stmt.iterate.bind(stmt);
                    let first = true;
                    const patched = function* (...args: unknown[]) {
                        for (const row of origIterate(...args)) {
                            if (!first) throw new Error("injected mid-scan I/O fault (#9712 test)");
                            first = false;
                            yield row;
                        }
                    };
                    return { ...stmt, iterate: patched };
                },
                getAutoCommit: () => realAny.getAutoCommit(),
                open: realAny.open,
                close: () => realAny.close(),
            };
            return wrapped;
        });
        const s = UnifiedStore.open(p);
        const warns: string[] = [];
        setLogCapture((level, msg) => {
            if (level === "warn") warns.push(String(msg));
        });
        try {
            const seen: string[] = [];
            assert.throws(
                () => {
                    for (const r of s.webSummaryRows()) seen.push(r.sessionId);
                },
                /injected mid-scan I\/O fault/,
                "the error surfaces from the iteration site, not silently swallowed",
            );
            assert.deepEqual(seen, ["s1"], "the first row was delivered before the fault");
            assert.ok(
                warns.some((m) => m.includes("webSummaryRows")),
                `the failure is logged, not silent; got ${JSON.stringify(warns)}`,
            );
        } finally {
            setLogCapture(null);
            setDatabaseSyncFactoryForTests(null);
            s.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
