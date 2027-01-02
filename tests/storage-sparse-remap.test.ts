import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { CoreMessage } from "../kernel/src/types.js";
import type { SqliteDatabase } from "../src/storage/driver.ts";
import { planIngest } from "../src/storage/ingest.ts";
import { sha256Hex, UnifiedStore } from "../src/storage/store.ts";

const sid = "sparse";
const complete = { completeLog: true };

function message(i: number): CoreMessage {
    return { id: "h_" + i, role: "user", contentType: "text", text: "body " + i };
}

function plan(lastMessages: CoreMessage[]) {
    return planIngest({
        id: sid, createdAt: 1, lastSeen: 2, meta: {}, metadata: {}, stats: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, nextBlockId: 1, nextRunId: 1 },
        blockContents: new Map(), lastMessages, lastMessagesFolded: false,
    });
}

function fixture(t: TestContext, rows: CoreMessage[]) {
    const dir = mkdtempSync(join(tmpdir(), "bili-sparse-"));
    const store = UnifiedStore.open(join(dir, "index.db"), undefined, { legacyTables: true });
    t.after(() => {
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    const db = (store as unknown as { db: SqliteDatabase }).db;
    assert.equal(store.ingestSession(plan([...rows, message(-1)])), true);
    // A retired high water mark outside the requested window still owns its slot.
    db.prepare("UPDATE messages SET seq = 4096, retired_at = 7 WHERE seq = ?").run(rows.length);
    return { store, db };
}

// Count rows crossing the driver boundary, independent of timings and engine.
function measure(db: SqliteDatabase, save: () => boolean) {
    const reads = { pages: [] as number[], remapped: 0, swept: 0, counts: 0 };
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
        const stmt = prepare(sql);
        if (sql.includes("COUNT(*) AS c FROM messages") && sql.includes("retired_at")) reads.counts++;
        if (!sql.includes("FROM messages WHERE session_id") || !sql.includes("retired_at") || !sql.includes("identity")) return stmt;
        const all = stmt.all.bind(stmt);
        stmt.all = (...params) => {
            const rows = all(...params);
            if (sql.includes("content_hash")) {
                reads.remapped += rows.length;
                if (sql.includes("msg_id IN")) {
                    reads.pages.push(params.length - 1);
                    assert.doesNotMatch(sql, /ORDER BY/i, "let the msg_id index serve each page");
                }
            } else reads.swept += rows.length;
            return rows;
        };
        return stmt;
    };
    try {
        assert.equal(save(), true);
        return reads;
    } finally {
        db.prepare = prepare;
    }
}

test("sparse full remap batches unique IDs, preserves pointers and sweeps only live rows", (t) => {
    const rows = Array.from({ length: 1024 }, (_, i) => message(i));
    const { store, db } = fixture(t, rows);
    db.exec("UPDATE messages SET retired_at = 7 WHERE seq BETWEEN 1 AND 1022");
    const window = rows.slice(0, 1001).reverse();
    const edited = { ...rows[0], text: "new version" };
    const input = plan([...window, edited, edited, rows[0]]);
    const reads = measure(db, () => store.ingestSession(input, undefined, complete));
    assert.deepEqual(store.ingestWatermark(sid)?.tailSeqs, [...window.map((_, i) => 1000 - i), 4097, 4097, 0]);
    assert.deepEqual(store.getMessages(sid).map((m) => m.seq), [...window.map((_, i) => i), 4097]);
    assert.deepEqual(reads, { pages: [500, 500, 1], remapped: 1001, swept: 1002, counts: 0 });
    const empty = measure(db, () => store.ingestSession(plan([]), undefined, complete));
    assert.deepEqual(empty, { pages: [], remapped: 0, swept: 1002, counts: 0 });
    assert.equal(store.ingestWatermark(sid), null);
    assert.equal(store.getMessages(sid).length, 0);
    const replay = plan([rows[17]]);
    // A direct caller may supply neither identity nor a precomputed hash.
    delete replay.messages[0].identity;
    delete replay.messages[0].contentHash;
    assert.deepEqual(measure(db, () => store.ingestSession(replay, undefined, complete)), {
        pages: [1], remapped: 1, swept: 1, counts: 0,
    });
    assert.deepEqual(store.ingestWatermark(sid)?.tailSeqs, [17]);
});

test("a legacy BLOB message ID retains the full scan's identity and sequence semantics", (t) => {
    const { store, db } = fixture(t, [message(0)]);
    db.exec("UPDATE messages SET msg_id = CAST(msg_id AS BLOB) WHERE seq = 0");
    // Drivers expose historical BLOBs as Buffer or Uint8Array. Read through
    // the same driver so the incoming ID matches the original string key.
    const row = db.prepare("SELECT msg_id FROM messages WHERE seq = 0").get() as { msg_id: Uint8Array };
    const request = plan([{ ...message(0), id: String(row.msg_id) }]);
    const reads = measure(db, () => store.ingestSession(request, undefined, complete));
    assert.deepEqual(store.ingestWatermark(sid)?.tailSeqs, [0]);
    assert.deepEqual(reads.pages, []);
});

test("sparse remap honors the density cutoff and does not retire a partial window or lane history", (t) => {
    const rows = Array.from({ length: 1025 }, (_, i) => message(i));
    const { store, db } = fixture(t, rows);
    assert.deepEqual(measure(db, () => store.ingestSession(plan(rows))).pages, []);
    assert.deepEqual(measure(db, () => store.ingestSession(plan(rows.slice(1)))).pages, [500, 500, 24]);
    assert.equal(store.getMessages(sid).length, rows.length);
    store.setSessionExt(sid, "inc:base-seq", 1);
    assert.equal(store.ingestSession(plan([rows[2]]), undefined, complete), true);
    assert.equal(store.getMessages(sid).length, rows.length);
    db.exec("UPDATE messages SET seq = 4095 WHERE seq = 4096");
    assert.deepEqual(measure(db, () => store.ingestSession(plan([rows[0]]))).pages, []);
    // Legacy non-STRICT imports can store text, even in an INTEGER column.
    db.exec("UPDATE messages SET seq = '0x1000' WHERE seq = 4095");
    assert.deepEqual(measure(db, () => store.ingestSession(plan([rows[1]]))).pages, []);
    assert.deepEqual(store.ingestWatermark(sid)?.tailSeqs, [1]);
});

test("empty block saves invalidate the count memo and still reconcile egress", (t) => {
    const rows = [message(0), message(1)];
    const { store, db } = fixture(t, rows);
    const summary = JSON.stringify({ text: "summary", count: 2 });
    const payloadJson = JSON.stringify({ effectiveMessageIds: rows.map((row) => row.id) });
    function withBlock(messages: CoreMessage[]) {
        const input = plan(messages);
        input.blocks.push({
            blockId: "b1", ord: 0, startSeq: 0, endSeq: 1, startRef: null, endRef: null, tier: 1,
            summary, summaryHash: sha256Hex(summary), one: null, oneHash: null, supersedesBlockId: null,
            active: true, createdAt: 1, coveredHash: sha256Hex(payloadJson), payloadJson,
        });
        return input;
    }
    const end = () => (db.prepare("SELECT end_seq FROM blocks WHERE block_id = 'b1'").get() as { end_seq: number }).end_seq;
    assert.equal(store.ingestSession(withBlock(rows), undefined, complete), true);
    assert.equal(store.ingestSession(withBlock(rows), undefined, complete), true);
    assert.equal(end(), 1);
    assert.equal(store.ingestSession(plan([rows[0]]), undefined, complete), true);
    assert.equal(store.ingestSession(plan([rows[0]]), undefined, complete), true);
    assert.equal(store.ingestSession(withBlock([rows[0]]), undefined, complete), true);
    assert.equal(end(), 0);
    assert.equal(store.ingestSession(withBlock(rows), undefined, complete), true);
    assert.equal(end(), 1, "reactivation after a block-free period must recompute the live span");
    // A fork can inherit ledger rows even when its birth plan has no blocks.
    const armed = withBlock(rows);
    armed.blocks[0].active = false;
    armed.session.metadataJson = JSON.stringify({ egressAuthority: true });
    assert.equal(store.ingestSession(armed, undefined, complete), true);
    const birth = plan(rows);
    birth.session.metadataJson = armed.session.metadataJson;
    assert.equal(store.ingestSession(birth, undefined, { forkBirth: true }), true);
    assert.ok(store.egressBlockView(sid).has("b1"));
    const egress = plan([rows[0]]);
    egress.session.metadataJson = armed.session.metadataJson;
    assert.equal(store.ingestSession(egress, undefined, complete), true);
    assert.equal(store.egressBlockView(sid).size, 0);
});

test("a trigger retiring another presented row during ref backfill still gets a fresh sweep", (t) => {
    const { store, db } = fixture(t, [message(0), message(1)]);
    for (const scope of ["", "TEMP"]) {
        db.exec("UPDATE messages SET ref = NULL, ref_num = NULL");
        db.exec("CREATE " + scope + " TRIGGER retire_sibling AFTER UPDATE OF ref ON MESSAGES BEGIN " +
            "UPDATE messages SET retired_at = 9 WHERE seq = 1; END");
        const replay = plan([message(0), message(1)]);
        replay.messages[0].ref = "m00001";
        replay.messages[0].refNum = 1;
        assert.equal(store.ingestSession(replay, undefined, complete), true);
        assert.deepEqual(store.getMessages(sid).map((m) => m.seq), [0, 1]);
        db.exec("DROP TRIGGER retire_sibling");
    }
});

for (const analyze of [false, true]) {
    test("duplicate identities preserve the original winner through reactivation and repair, ANALYZE=" + analyze, (t) => {
        const a = message(0);
        const b = { ...a, text: "version B" };
        const { store, db } = fixture(t, [a, b]);
        // Physical insertion order is the reverse of seq order, as in an archive import.
        db.exec("UPDATE messages SET retired_at = 7, seq = 12 WHERE seq = 0");
        db.exec("UPDATE messages SET identity = (SELECT identity FROM messages WHERE seq = 12), retired_at = 7 WHERE seq = 1");
        if (analyze) db.exec("ANALYZE");
        const baseline = db.prepare("SELECT seq, msg_id, identity, content_hash, retired_at, ref FROM messages WHERE session_id = ?")
            .all(sid) as { seq: number; msg_id: string }[];
        const winner = baseline.filter((row) => row.msg_id === a.id).at(-1)?.seq;
        assert.ok(winner === 1 || winner === 12);
        const input = plan([winner === 1 ? b : a]);
        input.messages[0].identity = plan([a]).messages[0].identity;
        assert.equal(store.ingestSession(input, undefined, complete), true);
        assert.deepEqual(store.ingestWatermark(sid)?.tailSeqs, [winner]);
        assert.deepEqual(store.getMessages(sid).map((m) => m.seq), [1, 12]);

        const repaired = plan([winner === 1 ? a : b]);
        repaired.messages[0].identity = input.messages[0].identity;
        assert.equal(store.ingestSession(repaired, undefined, complete), true);
        assert.deepEqual(store.ingestWatermark(sid)?.tailSeqs, [winner]);
        assert.deepEqual(store.getMessages(sid).map((m) => m.seq), [winner]);
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
        assert.deepEqual(db.prepare("SELECT hash FROM content WHERE refcount <> " +
            "(SELECT count(*) FROM messages WHERE content_hash = content.hash)").all(), []);
    });
}

test("sparse reactivation rolls back with media and refs, then retries at the same sequence", (t) => {
    const image = { ...message(1), imageBase64: "a".repeat(4096), imageMediaType: "image/png", ts: 0 };
    const { store, db } = fixture(t, [message(0), image]);
    assert.equal(store.ingestSession(plan([message(0)]), undefined, complete), true);
    assert.equal(store.mediaRefCount(image.imageBase64), 0);
    const replay = plan([image, message(2)]);
    replay.messages[0].ref = "m00042";
    replay.messages[0].refNum = 42;
    const metadata = replay.session.metadataJson;
    replay.session.metadataJson = "[";
    assert.throws(() => store.ingestSession(replay, undefined, complete), /metadataJson is corrupt/);
    assert.deepEqual(store.ingestWatermark(sid)?.tailSeqs, [0]);
    assert.deepEqual(store.getMessages(sid).map((m) => m.seq), [0]);
    assert.equal(store.mediaRefCount(image.imageBase64), 0);
    replay.session.metadataJson = metadata;
    assert.equal(store.ingestSession(replay, undefined, complete), true);
    assert.deepEqual(store.ingestWatermark(sid)?.tailSeqs, [1, 4097]);
    assert.equal(store.mediaRefCount(image.imageBase64), 1);
    const [row] = store.getMessages(sid);
    assert.equal(row.ref, "m00042");
    assert.equal(row.ts, 0);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});
