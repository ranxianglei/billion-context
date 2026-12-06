import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LEDGER_LINES_CAP, getCacheLedger, recordCacheSample, trimCacheLedgerLinesInMetadataJson } from "../src/cache-ledger.ts";
import type { Session } from "../src/session.ts";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { UnifiedStore } from "../src/storage/store.ts";

/**
 * #8347 — cacheLedger.lines grows without bound in sessions.metadata_json.
 *
 * recordCacheSample pushed one line per turn with no cap (unlike the sibling
 * recovery ledger's RECOVERY_CAP = 500), so long-lived sessions accumulated
 * thousands of entries — observed 4,700–5,557 lines inflating a single
 * sessions.metadata_json column to 2.5–3.2 MiB, ~50% of the whole column
 * across the store. Fix: the cache-ledger lines cap (compress.cacheLedgerLinesMax,
 * default 500, #8347) enforced on write (recordCacheSample), lazy-trimmed on
 * hydrate (getCacheLedger), and cold rows pruned at archive time
 * (archiveSession, sqlite + mysql). Cumulative stats stay lossless in led.agg;
 * the report already surfaces the gap via linesOmitted (sampleSeq - lines.length).
 */

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_CONFIG_FILE = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "bili-8347-")),
    "no-config.json",
);

let seq = 0;
function makeSession(): Session {
    seq += 1;
    return {
        id: `cl8347-${seq}`,
        metadata: {},
        stats: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} },
    } as unknown as Session;
}

const T0 = Date.parse("2026-09-15T10:00:00Z");

function rmDir(dir: string): void {
    try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch { /* Windows stray handles */ }
}

test("#8347: recordCacheSample caps the line list at the cap, agg stays lossless", () => {
    const session = makeSession();
    const total = LEDGER_LINES_CAP + 123;
    for (let i = 0; i < total; i++) {
        recordCacheSample(session, { at: T0 + i * 1000, input: 10_000 + i, cached: 9_000 });
    }
    const led = getCacheLedger(session);
    assert.equal(led.lines.length, LEDGER_LINES_CAP, "lines capped at write");
    assert.equal(led.sampleSeq, total, "sampleSeq keeps counting past the cap");
    // The newest line survives; the oldest 123 were dropped.
    assert.equal(led.lines[led.lines.length - 1].seq, total);
    assert.equal(led.lines[0].seq, total - LEDGER_LINES_CAP + 1);
    // Cumulative stats are lossless even though old lines are gone.
    assert.equal(led.agg.requests, total);
    assert.equal(led.agg.input, Array.from({ length: total }, (_, i) => 10_000 + i).reduce((a, b) => a + b, 0));
});

test("#8347: getCacheLedger lazy-trims an over-cap ledger persisted before the cap", () => {
    const session = makeSession();
    const stale = 600;
    session.metadata["cacheLedger"] = {
        v: 1,
        lastBlockId: 0,
        consumedFoldSeq: 0,
        sampleSeq: stale,
        foldSeqCounter: 0,
        folds: [],
        lines: Array.from({ length: stale }, (_, i) => ({ seq: i + 1, at: T0 + i * 1000, input: 100, cached: 50, output: 10, hitPct: 50, missed: 50, nc: 0, cr: 0, tr: 0, foldSeq: null, agg: {} })),
        agg: { requests: stale, input: stale * 100, cached: stale * 50, output: stale * 10 },
    };
    const led = getCacheLedger(session);
    assert.equal(led.lines.length, LEDGER_LINES_CAP, "hydrate trims to cap");
    assert.equal(led.lines[led.lines.length - 1].seq, stale, "newest lines kept");
    assert.equal(led.lines[0].seq, stale - LEDGER_LINES_CAP + 1, "oldest dropped");
    assert.equal(led.agg.requests, stale, "agg untouched by the trim");
    // sampleSeq still exceeds lines.length → linesOmitted stays truthful.
    assert.equal(led.sampleSeq - led.lines.length, stale - LEDGER_LINES_CAP);
});

test("#8347: getCacheLedger leaves an at-or-under-cap ledger untouched", () => {
    const session = makeSession();
    const n = LEDGER_LINES_CAP;
    session.metadata["cacheLedger"] = {
        v: 1,
        lastBlockId: 0,
        consumedFoldSeq: 0,
        sampleSeq: n,
        foldSeqCounter: 0,
        folds: [],
        lines: Array.from({ length: n }, (_, i) => ({ seq: i + 1, at: T0 + i * 1000, input: 100, cached: 50, output: 10, hitPct: 50, missed: 0, nc: 0, cr: 0, tr: 0, foldSeq: null })),
        agg: { requests: n },
    };
    const led = getCacheLedger(session);
    assert.equal(led.lines.length, n, "at-cap ledger untouched");
    assert.equal(led.lines[0].seq, 1, "no head dropped when at cap");
});

test("#8347: trimCacheLedgerLinesInMetadataJson trims over-cap, nulls otherwise", () => {
    const mk = (nLines: number): string =>
        JSON.stringify({ label: "keep-me", cacheLedger: { v: 1, sampleSeq: nLines, lines: Array.from({ length: nLines }, (_, i) => ({ seq: i + 1 })), agg: { requests: nLines } } });

    // Over cap → trimmed to the newest CAP entries, other metadata preserved.
    const over = LEDGER_LINES_CAP + 50;
    const trimmed = trimCacheLedgerLinesInMetadataJson(mk(over));
    assert.ok(trimmed !== null, "over-cap returns rewritten JSON");
    const parsed = JSON.parse(trimmed!) as { label: string; cacheLedger: { lines: Array<{ seq: number }> } };
    assert.equal(parsed.label, "keep-me", "unrelated metadata survives");
    assert.equal(parsed.cacheLedger.lines.length, LEDGER_LINES_CAP);
    assert.equal(parsed.cacheLedger.lines[parsed.cacheLedger.lines.length - 1].seq, over, "newest kept");

    // At cap / under cap / no ledger / corrupt → null (no rewrite).
    assert.equal(trimCacheLedgerLinesInMetadataJson(mk(LEDGER_LINES_CAP)), null);
    assert.equal(trimCacheLedgerLinesInMetadataJson(mk(10)), null);
    assert.equal(trimCacheLedgerLinesInMetadataJson(JSON.stringify({ label: "x" })), null);
    assert.equal(trimCacheLedgerLinesInMetadataJson("{not json"), null);
    assert.equal(trimCacheLedgerLinesInMetadataJson("null"), null);
});

test("#8347: archiveSession prunes the cold row's metadata_json; the export keeps the full row", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8347-arch-"));
    const archiveDir = path.join(dir, "archive");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            const sid = "s8347-cold";
            const nLines = LEDGER_LINES_CAP + 400;
            const msgs = [{ id: "m1", role: "user", contentType: "text", text: "hello" }];
            const legacy = {
                id: sid,
                createdAt: 1_000,
                lastSeen: 2_000,
                meta: { protocol: "openai" },
                stats: {},
                metadata: {
                    label: "cold",
                    cacheLedger: {
                        v: 1,
                        lastBlockId: 0,
                        consumedFoldSeq: 0,
                        sampleSeq: nLines,
                        foldSeqCounter: 0,
                        folds: [],
                        lines: Array.from({ length: nLines }, (_, i) => ({ seq: i + 1, at: T0 + i * 1000, input: 100, cached: 50, output: 10, hitPct: 50, missed: 0, nc: 0, cr: 0, tr: 0, foldSeq: null })),
                        agg: { requests: nLines, input: nLines * 100 },
                    },
                },
                state: { blocks: [], nextBlockId: 1, nextRunId: 1, messageRefs: { byRaw: {}, byRef: {} } },
                blockContents: new Map(),
                lastMessages: msgs,
                lastMessagesFolded: false,
                pluginSnapshot: undefined,
                contentStore: undefined,
            } as unknown as LegacySessionLike;
            store.ingestSession(planIngest(legacy), undefined, { completeLog: true });

            const res = store.archiveSession(sid, { archiveDir });
            assert.ok(res.ok, "archive succeeds");

            // The cold row's metadata_json is now bounded.
            const db = (store as unknown as { db: { prepare: (q: string) => { get: (...a: unknown[]) => unknown } } }).db;
            const row = db.prepare("SELECT metadata_json FROM sessions WHERE session_id = ?").get(sid) as { metadata_json: string };
            const meta = JSON.parse(row.metadata_json) as { cacheLedger: { lines: unknown[]; agg: { requests: number } } };
            assert.equal(meta.cacheLedger.lines.length, LEDGER_LINES_CAP, "cold row trimmed to cap");
            assert.equal(meta.cacheLedger.agg.requests, nLines, "agg lossless on the cold row");

            // The export line still carries the FULL pre-trim row → restore
            // stays lossless.
            const exportPath = res.exportPath!;
            const lines = fs.readFileSync(exportPath, "utf8").split("\n").filter((l) => l.trim());
            let dump: { sessionId: string; session: { metadataJson: string } } | undefined;
            for (const l of lines) {
                const parsed = JSON.parse(l) as { sessionId: string; session: { metadataJson: string } };
                if (parsed.sessionId === sid) { dump = parsed; break; }
            }
            assert.ok(dump, "export line present");
            const exported = JSON.parse(dump!.session.metadataJson) as { cacheLedger: { lines: unknown[] } };
            assert.equal(exported.cacheLedger.lines.length, nLines, "export keeps the full line array");
        } finally {
            store.close();
        }
    } finally {
        rmDir(dir);
    }
});