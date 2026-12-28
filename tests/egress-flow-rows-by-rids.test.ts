/**
 * #9604 (review F1): egressFlowRowsByRids de-dupes by RID ALONE.
 *
 * A U-edited split part leaves TWO flow rows for the same rid: I(part_num=N)
 * then U(part_num NULL — "the rid is the sole address", #9013). The old
 * de-dup key \`\${rid}\\u0000\${part_num ?? 0}\` treated those as two
 * entries and returned TWO echo slots for one rid, which shifted the
 * occurrence pairing in resolveEgressAuthority and silently dropped the
 * client's next same-key live row (#9604 review F1 — silent content loss in
 * the resend+fresh-tail shape). This test pins the contract: exactly ONE row
 * per rid, last-write-wins by op_seq, partNum carried forward from the I row.
 *
 * Raw-db harness mirrors tests/egress-state.test.ts (openSqliteDatabase +
 * migrateSchema + direct egress_flow inserts) — the function is a db-level
 * query, so the test needs no server.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressFlowRowsByRids } from "../src/storage/egress-state.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-flowrows-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

const S = "sess-9604-f1";
type FlowDb = ReturnType<typeof openSqliteDatabase>["db"];

function openDb(): FlowDb {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-flowrows-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    return db;
}

function insertFlowRow(
    db: FlowDb,
    sid: string,
    opSeq: number,
    rowType: "I" | "D" | "U",
    rid: number | null,
    msgid: string | null,
    partNum: number | null,
    type: string | null,
    direction: string | null,
    payload: string,
    bytes: string | null,
    nowMs: number,
): void {
    db.prepare(
        `INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(sid, opSeq, rowType, rid, msgid, partNum, type, direction, payload, bytes, nowMs);
}

test("#9604 F1: a U-edited split part yields ONE echo slot (last-write-wins), not two", () => {
    const db = openDb();
    const now = 1_798_426_000_000;
    const orig = JSON.stringify({ id: "r5#p2", role: "assistant", content: "original" });
    const edited = JSON.stringify({ id: "r5#p2", role: "assistant", content: "edited" });
    // I row for split part #2 of rid 5 (part_num=2), then a U edit (part_num
    // NULL — U rows write part_num/msgid only on I rows, #9013).
    insertFlowRow(db, S, 1, "I", 5, "split-elem", 2, "text", "req", "{}", orig, now);
    insertFlowRow(db, S, 2, "U", 5, null, null, "text", "req", "{}", edited, now + 1);

    const rows = egressFlowRowsByRids(db, S, [5]);

    assert.equal(rows.length, 1, `expected ONE echo slot for rid 5 (dedup by rid ALONE), got ${rows.length}`);
    assert.equal(rows[0]!.rid, 5);
    assert.equal(rows[0]!.bytes, edited, "last-write-wins by op_seq: the U row's bytes win");
    assert.equal(rows[0]!.partNum, 2, "partNum carried forward from the I row (the U row writes part_num NULL)");
    db.close();
});

test("#9604 F1: unedited rids return one slot each, sorted ascending by rid", () => {
    const db = openDb();
    const now = 1_798_426_000_000;
    insertFlowRow(db, S, 1, "I", 3, "a", null, "text", "req", "{}", JSON.stringify({ id: "r3", content: "a" }), now);
    insertFlowRow(db, S, 2, "I", 7, "b", 1, "text", "req", "{}", JSON.stringify({ id: "r7#p1", content: "b" }), now);

    const rows = egressFlowRowsByRids(db, S, [7, 3]);

    assert.deepEqual(rows.map((r) => r.rid), [3, 7], "rid ascending regardless of query order");
    assert.equal(rows[0]!.partNum, null, "unsplit row: partNum stays null");
    assert.equal(rows[1]!.partNum, 1, "split part: partNum from the I row");
    db.close();
});

test("#9604 F1: unknown rids come back absent; D rows (NULL rid) are never matched", () => {
    const db = openDb();
    const now = 1_798_426_000_000;
    insertFlowRow(db, S, 1, "I", 4, "c", null, "text", "req", "{}", JSON.stringify({ id: "r4", content: "c" }), now);
    // A delete-range row carries NULL rid and row_type 'D' — the query filters
    // row_type IN ('I','U') and rid IN (...), so it can never surface.
    insertFlowRow(db, S, 2, "D", null, null, null, "text", null, "{}", null, now + 1);

    const rows = egressFlowRowsByRids(db, S, [4, 99]);

    assert.deepEqual(rows.map((r) => r.rid), [4], "only the known rid 4 returns; unknown 99 is absent");
    db.close();
});
