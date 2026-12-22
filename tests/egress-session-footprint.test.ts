import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runSessionsCommand } from "../src/storage-maintenance.ts";
import { openSqliteDatabase, type SqliteDatabase } from "../src/storage/driver.ts";
import { UnifiedStore } from "../src/storage/store.ts";

process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
delete process.env.BILI_TEST_FORCE_FULL_DDL;

// Count the live rows and measure their stored payloads independently of the
// accounting query. Retained evidence and the other session cancel in the delta.
function footprint(db: SqliteDatabase) {
    const payloads = {
        sessions: ["meta_json", "stats_json", "metadata_json", "kstate_json", "tail_json", "ccr_json", "orphans_json"],
        session_ext: ["value_json"],
        egress_state: ["bytes", "sys_in", "payload"], egress_flow: ["payload", "bytes"],
        egress_block_state: ["payload", "kstate_json"], egress_block_flow: ["payload", "kstate_json"],
        egress_usage: ["payload"], egress_debug: ["inc_headers"],
    };
    let rows = 0;
    let bytes = 0;
    for (const [table, columns] of Object.entries(payloads)) {
        const records = db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
        rows += records.length;
        for (const record of records) {
            for (const column of columns) {
                const value = record[column];
                if (typeof value === "string") bytes += Buffer.byteLength(value);
            }
        }
    }
    return { rows, bytes };
}

for (const legacyTables of [false, true]) {
    test(`sessions ls and rm account for egress payloads (legacy tables present: ${legacyTables})`, async (t) => {
        const dir = mkdtempSync(join(tmpdir(), "bili-egress-footprint-"));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        process.env.BILI_CONFIG_FILE = join(dir, "no-config.json");
        const path = join(dir, "index.db");
        const store = UnifiedStore.open(path, undefined, { legacyTables });
        try {
            for (const sessionId of ["target", "survivor"]) {
                store.ensureEgressIdentity({
                    sessionId, parentSessionId: null, protocol: "openai", label: sessionId, title: null, hostTitle: null,
                    namespace: "dsh", origin: null, createdAt: 1, updatedAt: 2,
                    metaJson: '{"protocol":"openai"}', metadataJson: '{"egressAuthority":true}',
                });
                store.egressAppendTurn(sessionId, [
                    { type: "I", rid: 1, msgid: "egress-system", after: null, typeTag: "text", role: "system", tokens: 2, sysIn: "系统", bytes: "系统" },
                    { type: "I", rid: 2, msgid: "m1", after: 1, typeTag: "text", role: "user", tokens: 2, bytes: "hello 🌊" },
                ], 0, 2);
                store.egressBlockAppendOps(sessionId, [{ type: "I", blockId: "b1", snapshot: {
                    tier: 1, startMsgid: "m1", startSeq: 1, endMsgid: "m1", endSeq: 1, supersedesBlockId: null,
                    active: true, reaped: false, one: null, full: '{"text":"概要","count":1}',
                } }], "{}", 3);
                store.egressUsageAppend(sessionId, [{ type: "M", at: 4 }]);
                store.setSessionExt(sessionId, "note", { text: "会话" });
            }
            assert.ok(store.egDebugInsert({ sessionId: "target", ts: 1, url: null, incHeaders: '{"keep":"evidence"}', outHeaders: null, ids: null }) > 0);
        } finally {
            store.close();
        }
        const { db } = openSqliteDatabase(path);
        try {
            const listing = await runSessionsCommand({ sub: "ls", dir, json: true });
            assert.equal(listing.code, 0, listing.text);
            const listed = (JSON.parse(listing.text) as { id: string; sizeBytes: number }[]).find((s) => s.id === "target");
            const before = footprint(db);
            const removal = await runSessionsCommand({ sub: "rm", target: "target", dir, json: true, noVacuum: true });
            assert.equal(removal.code, 0, removal.text);
            const after = footprint(db);
            assert.ok(after.rows > 1 && after.bytes > 0);
            // egress_debug, not eg_debug — the wire-evidence table was renamed
            // in the 2026-11-30 owner ruling (src/storage/schema.ts DDL); this
            // test was written against the pre-rename name and failed on first
            // run ("no such table: eg_debug"). #8131: fixed while unred-ing CI.
            assert.ok(db.prepare("SELECT 1 FROM egress_debug WHERE session_id = 'target'").get());
            assert.ok(db.prepare("SELECT 1 FROM egress_flow WHERE session_id = 'survivor'").get());
            const { dbRowsReleased, dbBytesReleased } = JSON.parse(removal.text);
            assert.deepEqual(
                { listedBytes: listed?.sizeBytes, dbRowsReleased, dbBytesReleased },
                { listedBytes: before.bytes - after.bytes, dbRowsReleased: before.rows - after.rows, dbBytesReleased: before.bytes - after.bytes },
            );
        } finally {
            db.close();
        }
    });
}
