import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { UnifiedStore } from "../src/storage/store.ts";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import type { CoreMessage } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "legacy"; // hermetic tier baseline; tests drive UnifiedStore directly

/**
 * #4801 review (P2 storage), re-expressed under #9062: a block's coverage is
 * the kernel-attested rid interval [startSeq, endSeq] (1-based ledger), and
 * the store persists it VERBATIM — boundsForCovered maps the interval to
 * 0-based table bounds [ps-1, pe-1] and never re-resolves it from covered ids
 * (the id point-query resolution is retired). Realistic trigger: a message is
 * edited in place (same client id, new bytes → new identity); a complete-log
 * save sweeps the old generation to a tombstone and lands the new one past
 * max(seq). The attested interval must survive that edit untouched — it is
 * neither widened onto the new generation (the fold never covered it) nor
 * clobbered by plan-relative numbers from the re-save. An unattested block
 * keeps the -1/-1 sentinel, which preserves stored bounds on re-save (#4608;
 * pinned in issue4725-covered-seq-sentinel.test.ts).
 */

function msg(id: string): CoreMessage {
    return { id, role: "user", contentType: "text", text: `body ${id}` } as unknown as CoreMessage;
}

function session(id: string, tail: CoreMessage[]): LegacySessionLike {
    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    tail.forEach((m, i) => {
        const ref = `m${String(i + 1).padStart(5, "0")}`;
        byRaw[m.id] = ref;
        byRef[ref] = m.id;
    });
    const blk = {
        blockId: "blk1",
        runId: 1,
        createdAt: 1_000,
        tier: 1,
        active: true,
        summary: "summary body",
        kind: "fold",
        reason: "test",
        // #9062: coverage is the rid interval — the kernel attests the folded
        // span's ledger positions; the msgid coverage list is retired.
        startSeq: 1,
        endSeq: tail.length,
    };
    return {
        id,
        createdAt: 1_000,
        lastSeen: 2_000,
        meta: { protocol: "openai" },
        stats: {},
        metadata: {},
        state: { blocks: [blk as never], nextBlockId: 2, nextRunId: 2, messageRefs: { byRaw, byRef } },
        blockContents: new Map(),
        lastMessages: tail,
        lastMessagesFolded: false,
        pluginSnapshot: undefined,
        contentStore: undefined,
    };
}

interface Handle {
    dir: string;
    store: UnifiedStore;
    bounds(): [number, number];
    close(): void;
}

function open(label: string): Handle {
    const dir = mkdtempSync(path.join(tmpdir(), `bili-block-bounds-${label}-`));
    const dbPath = path.join(dir, "index.db");
    const store = UnifiedStore.open(dbPath);
    // Engine unpinned on purpose: the store above opened this file through
    // auto-detect, and bun has no node:sqlite to pin.
    const raw = openSqliteDatabase(dbPath);
    const q = raw.db as unknown as { prepare(sql: string): { get(...a: unknown[]): unknown; run(...a: unknown[]): unknown }; close?(): void };
    return {
        dir,
        store,
        bounds() {
            const row = q.prepare("SELECT start_seq, end_seq FROM blocks WHERE session_id = ? AND block_id = ?").get("sess-bounds", "blk1") as { start_seq: number; end_seq: number } | undefined;
            assert.ok(row, "block row present");
            return [row.start_seq, row.end_seq];
        },
        close() {
            try { store.close(); } catch { /* already closed */ }
            try { q.close?.(); } catch { /* no-op */ }
            rmSync(dir, { recursive: true, force: true });
        },
    };
}

test("block seq bounds are the attested interval: an in-place edit never re-resolves or widens them", () => {
    const h = open("retired");
    try {
        const S = session("sess-bounds", ["A", "B", "C"].map(msg));
        h.store.ingestSession(planIngest(S));
        assert.deepEqual(h.bounds(), [0, 2], "fixture sanity: attested interval [1,3] maps to table bounds [0,2]");

        // Pinned-id edit shape: A is rewritten in place (same id, new bytes →
        // new identity). A complete-log save tombstones the old generation
        // (its identity is absent from the incoming log) and lands the new one
        // past max(seq) — the block's covered span now straddles two
        // generations, but the ATTESTED interval is what the fold proved, and
        // the store never re-derives it from ids.
        const edited = ["A", "B", "C"].map((id) => (id === "A" ? { ...msg(id), text: "body A v2" } : msg(id)));
        h.store.ingestSession(planIngest(session("sess-bounds", edited)), undefined, { completeLog: true });

        assert.deepEqual(h.bounds(), [0, 2], "the attested interval survives the edit verbatim: no widening onto the new generation A'@3 (the fold never covered it), no re-resolution onto live rows, no plan-relative clobber from the re-save");
    } finally {
        h.close();
    }
});
