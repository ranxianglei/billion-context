/**
 * #7156 operator tools: `bili storage backup` / `bili storage repair`.
 *
 * Born from the 2026-11-20 production incident: a 3.2 GB index.db proved
 * corrupt and the recovery path was a hand-rolled .recover-equivalent plus
 * manual file surgery. Those moves are now first-class verified commands —
 * this suite pins their contracts:
 *   1. backup = online VACUUM INTO snapshot, quick_check-verified before it
 *      counts, retention prunes to the newest N;
 *   2. repair --from = source verified (quick_check + sessions readable),
 *      broken index quarantined IN PLACE (evidence kept), restored — a
 *      sidecar-less source by plain byte copy (never moved), a source with
 *      uncheckpointed WAL rows as a VACUUM INTO snapshot that is re-counted
 *      BEFORE the swap and must match the source's logical count (#7979),
 *      re-verified after the swap;
 *   3. repair without --from = no-backup salvage: row-by-row extraction
 *      from the corrupt file into a fresh schema — broken page ranges
 *      bisect to single rows, a corrupt cell nulls its own column, small
 *      tables survive intact, WITHOUT ROWID tables are copied whole (no
 *      rowid to walk), and any table the salvager cannot read is reported
 *      as skipped and counts as loss (exit 1) — never silently emptied;
 *      the result self-verifies before the swap;
 *   4. every swap path refuses while another live process holds
 *      index.db.lock (#4175 pid discipline — a quarantined file must not be
 *      stolen out from under an active writer);
 *   5. the verdict helpers classify healthy / corrupt / unopenable files
 *      correctly, and --json output is machine-parseable.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteDatabase, probeBuiltinSqlite, probeHostBetterSqlite3 } from "../src/storage/driver.js";
import { migrateSchema } from "../src/storage/schema.js";
import {
    quickCheckVerdict,
    liveWriterPid,
    runStorageBackupCommand,
    runStorageRepairCommand,
} from "../src/storage-backup-repair.js";

const HAS_ENGINE = probeBuiltinSqlite() || probeHostBetterSqlite3();
const SKIP_NO_ENGINE = HAS_ENGINE ? undefined : "no SQLite engine available on this host";

function tmpDir(): string {
    return mkdtempSync(join(tmpdir(), "bili-backup-repair-"));
}

/** A small realistic index.db: 3 sessions + content rows incl. one ~100 KB
 *  BLOB (overflow-page territory — the shape that dies in field corruption). */
function buildSeedDb(dir: string): string {
    const dbPath = join(dir, "index.db");
    const { db } = openSqliteDatabase(dbPath);
    migrateSchema(db);
    const now = Date.now();
    const insSession = db.prepare(
        "INSERT INTO sessions (session_id, protocol, status, created_at, updated_at, meta_json, stats_json) VALUES (?, ?, 'active', ?, ?, '{}', ?)",
    );
    for (let i = 0; i < 3; i++) {
        insSession.run(`s${i}-seed`, "openai", now, now, JSON.stringify({ requests: i + 1 }));
    }
    const insContent = db.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)");
    for (let i = 0; i < 20; i++) {
        const b = Buffer.from(`small content payload ${i} — padding padding padding`);
        insContent.run(`hash-small-${i}`, b.length, b);
    }
    const big = Buffer.alloc(100 * 1024, 0x41);
    big.write("overflow-row-head", 0);
    insContent.run("hash-big-0", big.length, big);
    // WITHOUT ROWID tables (schema v11): no rowid to walk, so the salvage
    // path must cover them via the whole-table copy — seed real rows.
    db.prepare("INSERT INTO conversations (namespace, conversation_id, session_id, claimed_at) VALUES (?, ?, ?, ?)").run("ns1", "conv-1", "s0-seed", now);
    const insKv = db.prepare("INSERT INTO kv_store (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?)");
    insKv.run("lane:1", "state", JSON.stringify({ a: 1 }), now);
    insKv.run("lane:1", "cursor", JSON.stringify({ n: 42 }), now);
    db.close();
    return dbPath;
}

/** Byte surgery: overwrite the SECOND cell pointer of a table's leaf root
 *  page with the first. The b-tree scan then yields the first cell TWICE —
 *  the 2026-12-03 field shape ("Multiple uses for byte N of page M" +
 *  "Rowid out of order" on quick_check; a range scan returns one rowid
 *  twice, and the overwritten pointer's row is a genuine gap). Deterministic
 *  at the byte level, unlike the 1/3 XOR window. Returns the cell count. */
function corruptDuplicateCellPointer(dbPath: string, table: string): number {
    const { db } = openSqliteDatabase(dbPath);
    const root = db.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { rootpage: number };
    const ps = db.prepare("PRAGMA page_size").get() as { page_size: number };
    db.close();
    const buf = readFileSync(dbPath);
    const off = (root.rootpage - 1) * ps.page_size;
    const type = buf[off];
    // 13 = leaf table page; 10 = leaf index page (WITHOUT ROWID tables).
    assert.ok(type === 13 || type === 10, `expected a leaf page for ${table}, got page type ${type}`);
    const ncell = buf.readUInt16BE(off + 3);
    assert.ok(ncell >= 2, `expected >= 2 cells in ${table}, got ${ncell}`);
    const p0 = buf.readUInt16BE(off + 8);
    buf.writeUInt16BE(p0, off + 10);
    writeFileSync(dbPath, buf);
    return ncell;
}

/** Flip a 4096-byte window at ~1/3 of the file — the durability-test
 *  corruption shape: the db still opens, but scans over the hit pages fail. */
function corruptAtThird(dbPath: string): void {
    const size = statSync(dbPath).size;
    const offset = Math.floor(size / 3);
    const buf = readFileSync(dbPath);
    for (let i = 0; i < 4096; i++) buf[Math.min(offset + i, buf.length - 1)] ^= 0xff;
    writeFileSync(dbPath, buf);
}

function listQuarantined(dir: string): string[] {
    return readdirSync(dir).filter((f) => /^index\.db\.corrupt-/.test(f));
}

function freshDeadPid(): number {
    // spawn + wait: guaranteed-dead pid for the stale-lock facet.
    const r = spawnSync("true");
    return (r.pid as number) > 0 ? (r.pid as number) : 1;
}

test("quickCheckVerdict: healthy db passes, truncation is a corrupt FAIL verdict", { skip: SKIP_NO_ENGINE }, () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        const ok = quickCheckVerdict(dbPath);
        assert.equal(ok.ok, true, `healthy db must pass: ${ok.detail}`);
        truncateSync(dbPath, Math.floor(statSync(dbPath).size / 2));
        const bad = quickCheckVerdict(dbPath);
        assert.equal(bad.ok, false);
        assert.equal(bad.corrupt, true, `truncation must classify as corruption: ${bad.detail}`);
        const notDb = join(dir, "garbage.bin");
        writeFileSync(notDb, Buffer.from("definitely not a sqlite database, just text bytes"));
        const g = quickCheckVerdict(notDb);
        assert.equal(g.ok, false);
        assert.equal(g.corrupt, true, `garbage header must classify as corruption: ${g.detail}`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("liveWriterPid: live pid detected, dead/stale/absent/malformed all clear", { skip: SKIP_NO_ENGINE }, () => {
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        writeFileSync(dbPath, "x");
        assert.equal(liveWriterPid(dbPath), null, "no lock file = no live writer");
        const lockPath = `${dbPath}.lock`;
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, boot: Date.now() }));
        assert.equal(liveWriterPid(dbPath), process.pid, "our own pid must be seen as live");
        const dead = freshDeadPid();
        writeFileSync(lockPath, JSON.stringify({ pid: dead }));
        assert.equal(liveWriterPid(dbPath), null, `dead pid (${dead}) = stale lock`);
        writeFileSync(lockPath, "not json at all");
        assert.equal(liveWriterPid(dbPath), null, "malformed lock = unreadable, treated as absent");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("backup: verified snapshot + retention keeps the newest N", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        buildSeedDb(dir);
        const first = await runStorageBackupCommand({ dir, keep: 2, json: true });
        assert.equal(first.code, 0, first.text);
        const data = JSON.parse(first.text) as { backup: string; quickCheck: string; keep: number; pruned: string[] };
        assert.ok(existsSync(data.backup), "snapshot file exists");
        assert.equal(data.quickCheck, "ok");
        assert.equal(data.keep, 2);
        assert.equal(quickCheckVerdict(data.backup).ok, true, "the snapshot itself must pass quick_check");
        // The snapshot sees the same data as the source.
        const v = quickCheckVerdict(data.backup);
        assert.equal(v.ok, true, v.detail);
        const backupsDir = join(dir, "backups");
        for (let i = 0; i < 3; i++) {
            const r = await runStorageBackupCommand({ dir, keep: 2 });
            assert.equal(r.code, 0, r.text);
        }
        const survivors = readdirSync(backupsDir).filter((f) => /^index-.*\.db$/.test(f));
        assert.equal(survivors.length, 2, `retention keep=2 must leave exactly 2 (got ${survivors.join(", ")})`);
        const noDb = tmpDir();
        const missing = await runStorageBackupCommand({ dir: noDb });
        assert.equal(missing.code, 1);
        assert.match(missing.text, /nothing to back up/);
        rmSync(noDb, { recursive: true, force: true });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("backup: a failed snapshot cannot displace an earlier verified backup", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const source = join(dir, "index.db");
        const seed = openSqliteDatabase(source).db;
        try {
            seed.exec("CREATE TABLE sessions (session_id TEXT); INSERT INTO sessions VALUES ('s0-seed')");
            seed.exec("CREATE TABLE payload (bytes BLOB); INSERT INTO payload VALUES (zeroblob(48000))");
        } finally {
            seed.close();
        }
        const backup = () => runStorageBackupCommand({ dir, keep: 2, json: true });
        const first = await backup();
        assert.equal(first.code, 0, first.text);
        const oldest: string = JSON.parse(first.text).backup;
        utimesSync(oldest, 1, 1); // oldest regardless of filesystem timestamp resolution
        truncateSync(source, Math.floor(statSync(source).size / 2));
        const failed = await backup();
        assert.equal(failed.code, 1, failed.text);
        const backups = join(dir, "backups");
        assert.deepEqual(readdirSync(backups).map((f) => join(backups, f)), [oldest]);

        copyFileSync(oldest, source);
        // Older releases could leave an empty file with a published name.
        writeFileSync(join(backups, "index-20000101-000000.db"), "");
        const next = await backup();
        assert.equal(next.code, 0, next.text);
        const newest: string = JSON.parse(next.text).backup;
        assert.notEqual(newest, oldest);
        for (const path of [oldest, newest]) {
            assert.ok(existsSync(path), `missing verified snapshot: ${path}`);
            const { db } = openSqliteDatabase(path);
            try {
                const row = db.prepare("SELECT session_id FROM sessions").get() as { session_id: string };
                assert.equal(row.session_id, "s0-seed");
            } finally {
                db.close();
            }
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair --from: verifies the backup, quarantines in place, copies (never moves)", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        const bak = await runStorageBackupCommand({ dir, json: true });
        assert.equal(bak.code, 0, bak.text);
        const backupPath = (JSON.parse(bak.text) as { backup: string }).backup;
        const backupSize = statSync(backupPath).size;

        corruptAtThird(dbPath);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the live index must be corrupt");

        // A corrupt backup must be refused, not swapped in.
        const refused = await runStorageRepairCommand({ dir, from: dbPath });
        assert.equal(refused.code, 1);
        assert.match(refused.text, /refused/);
        assert.equal(listQuarantined(dir).length, 0, "a refused repair must not quarantine anything");
        const noSuch = await runStorageRepairCommand({ dir, from: join(dir, "no-such.db") });
        assert.equal(noSuch.code, 1);
        assert.match(noSuch.text, /no such backup file/);

        const r = await runStorageRepairCommand({ dir, from: backupPath });
        assert.equal(r.code, 0, r.text);
        assert.match(r.text, /sessions in backup: 3/);
        assert.equal(quickCheckVerdict(dbPath).ok, true, "restored index must pass quick_check");
        const q = listQuarantined(dir);
        assert.ok(q.length >= 1, "the corrupt original is quarantined in place");
        assert.ok(existsSync(backupPath), "the backup itself stays untouched");
        assert.equal(statSync(backupPath).size, backupSize, "copy, never move");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair --from: source with uncheckpointed WAL rows restores ALL rows via snapshot (issue #7979)", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    const srcDir = tmpDir();
    try {
        // The #7979 shape: a WAL-mode source where the latest committed row
        // is not yet in the main file (the previous one was checkpointed, the
        // writer connection is still open) — a byte copy of the main file
        // would lose that row while reporting the source's logical count.
        const src = join(srcDir, "index.db");
        const { db } = openSqliteDatabase(src);
        migrateSchema(db);
        const now = Date.now();
        assert.equal((db.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode: string }).journal_mode, "wal");
        const ins = db.prepare("INSERT INTO sessions (session_id, protocol, status, created_at, updated_at, meta_json, stats_json) VALUES (?, ?, 'active', ?, ?, '{}', ?)");
        ins.run("s0-wal", "openai", now, now, "{}");
        db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        assert.equal(statSync(`${src}-wal`).size, 0, "precondition: row1 is checkpointed into the main file");
        ins.run("s1-wal", "openai", now, now, "{}");
        assert.ok(existsSync(`${src}-wal`) && statSync(`${src}-wal`).size > 0, "precondition: row2 must be sitting in the -wal");

        const dbPath = buildSeedDb(dir);
        corruptAtThird(dbPath);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the live index must be corrupt");

        const r = await runStorageRepairCommand({ dir, from: src, json: true });
        assert.equal(r.code, 0, r.text);
        const data = JSON.parse(r.text) as { sessionsRestored: number; sessionsVerified: number; restorePath: string };
        assert.match(data.restorePath, /VACUUM INTO snapshot/);
        assert.equal(data.sessionsRestored, 2, "the source's logical count includes the WAL row");
        assert.equal(data.sessionsVerified, 2, "the restored file is re-counted, not assumed");

        // Measured, not claimed: the restored file really holds both rows.
        const { db: roDb } = openSqliteDatabase(dbPath);
        try {
            const rows = roDb.prepare("SELECT session_id FROM sessions ORDER BY session_id").all() as Array<{ session_id: string }>;
            assert.deepEqual(rows.map((x) => x.session_id), ["s0-wal", "s1-wal"]);
        } finally {
            roDb.close();
        }
        assert.equal(quickCheckVerdict(dbPath).ok, true, "restored index must pass quick_check");
        assert.ok(listQuarantined(dir).length >= 1, "the corrupt original is quarantined in place");

        // The source files stay byte-untouched: still verifiable, and the
        // writer connection's own view is intact.
        assert.equal(quickCheckVerdict(src).ok, true, "the source must never be damaged by the repair");
        assert.equal((db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n, 2);
        db.close();

        // No staging/pending debris left in the repair dir.
        const debris = readdirSync(dir).filter((f) => /-staging$|\.pending$/.test(f));
        assert.deepEqual(debris, [], "staging and pending artifacts are cleaned up");
    } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(srcDir, { recursive: true, force: true });
    }
});

test("repair --from gate: a sidecar-less source takes the plain byte-copy path (no -wal)", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        const bak = await runStorageBackupCommand({ dir, json: true });
        assert.equal(bak.code, 0, bak.text);
        const backupPath = (JSON.parse(bak.text) as { backup: string }).backup;
        assert.ok(!existsSync(`${backupPath}-wal`), "precondition: the VACUUM INTO backup has no -wal sidecar");

        corruptAtThird(dbPath);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the live index must be corrupt");

        const r = await runStorageRepairCommand({ dir, from: backupPath, json: true });
        assert.equal(r.code, 0, r.text);
        const data = JSON.parse(r.text) as { restorePath: string; sessionsRestored: number; sessionsVerified: number };
        assert.equal(data.restorePath, "byte copy", "no -wal sidecar => the plain byte copy is kept");
        assert.equal(data.sessionsRestored, 3);
        assert.equal(data.sessionsVerified, 3, "the restored file is re-counted on the byte path too");
        const { db: roDb } = openSqliteDatabase(dbPath);
        try {
            const n = (roDb.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n;
            assert.equal(n, 3);
        } finally {
            roDb.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair refuses to swap a HEALTHY index for a backup (rollback-by-typo guard)", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        buildSeedDb(dir);
        const bak = await runStorageBackupCommand({ dir, json: true });
        assert.equal(bak.code, 0, bak.text);
        const backupPath = (JSON.parse(bak.text) as { backup: string }).backup;
        const r = await runStorageRepairCommand({ dir, from: backupPath });
        assert.equal(r.code, 1);
        assert.match(r.text, /PASSES quick_check/);
        assert.ok(listQuarantined(dir).length === 0, "nothing was quarantined");
        const r2 = await runStorageRepairCommand({ dir });
        assert.equal(r2.code, 1);
        assert.match(r2.text, /PASSES quick_check/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair (no --from): salvage extracts what survived into a fresh schema", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        corruptAtThird(dbPath);
        const r = await runStorageRepairCommand({ dir, json: true });
        assert.ok(r.code === 0 || r.code === 1, "salvage must not throw");
        const data = JSON.parse(r.text) as {
            mode: string;
            rowsLost: number;
            skippedTables: string[];
            quarantined: string[];
            tables: Array<{ table: string; salvaged: number; lost: number; note?: string }>;
        };
        assert.equal(data.mode, "salvage");
        assert.ok(Array.isArray(data.tables) && data.tables.length > 0, "per-table report");
        assert.ok(Array.isArray(data.skippedTables), "skippedTables in the JSON report");
        const sessions = data.tables.find((t) => t.table === "sessions");
        assert.ok(sessions && sessions.salvaged === 3, `small tables survive intact (got ${JSON.stringify(sessions)})`);
        assert.ok(data.quarantined.length >= 1 && data.quarantined.some((f) => f.includes("index.db.corrupt-")), `the corrupt original is quarantined in place (${JSON.stringify(data.quarantined)})`);
        assert.ok(listQuarantined(dir).length >= 1);
        assert.equal(quickCheckVerdict(dbPath).ok, true, "the salvaged db self-verifies before it counts");
        // And a fresh store can open + read it.
        const ro = openSqliteDatabase(dbPath);
        try {
            const rows = ro.db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number };
            assert.equal(rows.n, 3);
            // WITHOUT ROWID tables are in the report and self-consistent:
            // whatever the salvager claims, the new db must agree.
            const kv = data.tables.find((t) => t.table === "kv_store");
            assert.ok(kv, "kv_store (WITHOUT ROWID) must appear in the per-table report");
            const n = (ro.db.prepare("SELECT count(*) AS n FROM kv_store").get() as { n: number }).n;
            assert.equal(kv.salvaged, n, "kv_store salvaged count must match the new db");
            if (n < 2) assert.ok(kv.note, "a lost WITHOUT ROWID table must carry a note");
        } finally {
            ro.db.close();
        }
        // Unopenable garbage = an honest refusal, not a swap.
        const dir2 = tmpDir();
        try {
            const bad = join(dir2, "index.db");
            writeFileSync(bad, Buffer.from("this file is not a database at all, just plain text bytes here"));
            const g = await runStorageRepairCommand({ dir: dir2 });
            assert.equal(g.code, 1);
            assert.match(g.text, /salvage|open/i);
            assert.ok(!existsSync(`${bad}.corrupt-`), "nothing was quarantined for the unreadable file");
        } finally {
            rmSync(dir2, { recursive: true, force: true });
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair (no --from): a corrupt WITHOUT ROWID table is reported as loss, not silently emptied", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        // Corrupt EXACTLY the kv_store root page (a deterministic target,
        // unlike the 1/3 window): the DDL survives in sqlite_master, but
        // the table's single data page is unreadable.
        const { db } = openSqliteDatabase(dbPath);
        const root = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'kv_store'").get() as { rootpage: number };
        const ps = db.prepare("PRAGMA page_size").get() as { page_size: number };
        db.close();
        const buf = readFileSync(dbPath);
        const off = (root.rootpage - 1) * ps.page_size;
        for (let i = 0; i < ps.page_size; i++) buf[off + i] ^= 0xff;
        writeFileSync(dbPath, buf);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the corrupt index must fail quick_check");
        const r = await runStorageRepairCommand({ dir, json: true });
        const data = JSON.parse(r.text) as {
            ok: boolean;
            skippedTables: string[];
            tables: Array<{ table: string; salvaged: number; note?: string }>;
        };
        assert.equal(r.code, 1, "a skipped table is loss — exit 1, not a silent ok");
        assert.equal(data.ok, false);
        const kv = data.tables.find((t) => t.table === "kv_store");
        assert.ok(kv && kv.salvaged === 0, `the corrupt WITHOUT ROWID table salvages nothing (${JSON.stringify(kv)})`);
        assert.ok(typeof kv.note === "string" && kv.note.length > 0, `a lost table carries a note (${JSON.stringify(kv)})`);
        assert.match(kv.note, /WITHOUT ROWID/);
        assert.ok(data.skippedTables.includes("kv_store"), "kv_store named in skippedTables");
        const conv = data.tables.find((t) => t.table === "conversations");
        assert.ok(conv && conv.salvaged === 1, "an intact WITHOUT ROWID table is copied whole");
        const sessions = data.tables.find((t) => t.table === "sessions");
        assert.ok(sessions && sessions.salvaged === 3, "rowid tables unaffected");
        assert.equal(quickCheckVerdict(dbPath).ok, true, "the salvaged db self-verifies before it counts");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair (no --from): FK orphans (readable child, lost content parent) are counted as lost, not an abort", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        const { db } = openSqliteDatabase(dbPath);
        migrateSchema(db);
        const now = Date.now();
        db.prepare("INSERT INTO sessions (session_id, protocol, status, created_at, updated_at, meta_json, stats_json) VALUES (?, ?, 'active', ?, ?, '{}', ?)").run("s-orphan", "openai", now, now, "{}");
        const insContent = db.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)");
        const insMsg = db.prepare("INSERT INTO messages (session_id, seq, msg_id, role, content_hash) VALUES (?, ?, ?, 'user', ?)");
        const insMedia = db.prepare("INSERT INTO message_media (session_id, seq, media_hash) VALUES (?, ?, ?)");
        for (let i = 0; i < 40; i++) {
            const b = Buffer.from(`orphan-test content ${i} — padding padding padding`);
            insContent.run(`hash-orphan-${i}`, b.length, b);
            insMsg.run("s-orphan", i, `m-orphan-${i}`, `hash-orphan-${i}`);
        }
        for (let i = 0; i < 3; i++) insMedia.run("s-orphan", i, `hash-orphan-${i}`);
        db.close();

        // Corrupt the content btree root page: the content table becomes
        // unreadable (skipped), so every messages / message_media row is an
        // FK orphan (its content parent is gone) while the child rows
        // themselves are fully readable. Before the fix this aborted the
        // WHOLE salvage with "FOREIGN KEY constraint failed"; after the fix
        // the orphans are counted as lost and the salvage completes.
        const ro = openSqliteDatabase(dbPath);
        const root = ro.db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'content'").get() as { rootpage: number };
        const ps = ro.db.prepare("PRAGMA page_size").get() as { page_size: number };
        ro.db.close();
        const buf = readFileSync(dbPath);
        const off = (root.rootpage - 1) * ps.page_size;
        for (let i = 0; i < ps.page_size; i++) buf[off + i] ^= 0xff;
        writeFileSync(dbPath, buf);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the corrupt index must fail quick_check");

        const r = await runStorageRepairCommand({ dir, json: true });
        assert.ok(!/salvage aborted mid-run/.test(r.text), `FK orphans must not abort the whole salvage (got: ${r.text.slice(0, 200)})`);
        const data = JSON.parse(r.text) as {
            mode: string;
            tables: Array<{ table: string; salvaged: number; lost: number; note?: string }>;
        };
        assert.equal(data.mode, "salvage", "a completed salvage, not an abort");
        const content = data.tables.find((t) => t.table === "content");
        assert.ok(content && content.salvaged === 0, `the corrupt content table salvages nothing (${JSON.stringify(content)})`);
        const msgs = data.tables.find((t) => t.table === "messages");
        assert.ok(msgs && msgs.salvaged === 0 && msgs.lost === 40, `every messages row is an FK orphan — counted as lost, not an abort (${JSON.stringify(msgs)})`);
        const media = data.tables.find((t) => t.table === "message_media");
        assert.ok(media && media.salvaged === 0 && media.lost === 3, `WITHOUT ROWID orphans counted as lost, not a skipped table (${JSON.stringify(media)})`);
        assert.equal(media.note, undefined, "a processed (lossy) WITHOUT ROWID table must not carry a skipped note");
        assert.equal(quickCheckVerdict(dbPath).ok, true, "the salvaged db self-verifies before it counts");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair (no --from): a duplicate cell pointer in a rowid table de-dups instead of aborting the run", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        corruptDuplicateCellPointer(dbPath, "sessions");
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the corrupt index must fail quick_check");
        const r = await runStorageRepairCommand({ dir, json: true });
        assert.doesNotMatch(r.text, /aborted mid-run/, "a dup rowid must not abort the whole salvage (the 2026-12-03 failure)");
        const data = JSON.parse(r.text) as {
            mode: string;
            rowsDups: number;
            skippedTables: string[];
            quarantined: string[];
            tables: Array<{ table: string; total: number | null; salvaged: number; lost: number; dups: number; note?: string }>;
        };
        assert.equal(data.mode, "salvage");
        const sessions = data.tables.find((t) => t.table === "sessions");
        assert.ok(sessions, "sessions in the per-table report");
        // The scan yields rowid 1 twice and never rowid 2 (its pointer was
        // destroyed — a gap, indistinguishable from a deletion): kept once,
        // the other row survives, nothing is "lost" in the report.
        assert.equal(sessions.total, 3, JSON.stringify(sessions));
        assert.equal(sessions.salvaged, 2, JSON.stringify(sessions));
        assert.equal(sessions.dups, 1, JSON.stringify(sessions));
        assert.equal(sessions.lost, 0, JSON.stringify(sessions));
        const content = data.tables.find((t) => t.table === "content");
        assert.ok(content && content.salvaged === 21, "an intact rowid table still salvages fully");
        assert.equal(data.rowsDups, 1, "dups are surfaced at the top level too");
        assert.ok(!data.skippedTables.includes("l1_world"), "healthy empty tables are not skipped");
        assert.ok(data.quarantined.some((f) => f.includes("index.db.corrupt-")), "the corrupt original is quarantined in place");
        assert.equal(quickCheckVerdict(dbPath).ok, true, "the salvaged db self-verifies before it counts");
        const ro = openSqliteDatabase(dbPath);
        try {
            const ids = (ro.db.prepare("SELECT session_id FROM sessions ORDER BY session_id").all() as Array<{ session_id: string }>).map((x) => x.session_id);
            assert.deepEqual(ids, ["s0-seed", "s2-seed"], "the dup row landed once; the destroyed-pointer row is the honest gap");
        } finally {
            ro.db.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair (no --from): a duplicate primary key in a WITHOUT ROWID table keeps the surviving rows", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        corruptDuplicateCellPointer(dbPath, "kv_store");
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the corrupt index must fail quick_check");
        const r = await runStorageRepairCommand({ dir, json: true });
        const data = JSON.parse(r.text) as {
            mode: string;
            skippedTables: string[];
            tables: Array<{ table: string; total: number | null; salvaged: number; lost: number; dups: number; note?: string }>;
        };
        const kv = data.tables.find((t) => t.table === "kv_store");
        assert.ok(kv, "kv_store in the per-table report");
        // The leaf re-lists its first cell (PK (lane:1, cursor) sorts before
        // (lane:1, state)): the scan returns cursor twice and never state.
        // Old code: one UNIQUE throw lost the WHOLE table. First occurrence
        // wins now; the gap is not "loss".
        assert.equal(kv.total, 2, JSON.stringify(kv));
        assert.equal(kv.salvaged, 1, JSON.stringify(kv));
        assert.equal(kv.dups, 1, JSON.stringify(kv));
        assert.equal(kv.lost, 0, JSON.stringify(kv));
        assert.ok(!kv.note, `a duplicate key is not "unreadable (corrupt)": ${kv.note}`);
        assert.ok(!data.skippedTables.includes("kv_store"));
        const sessions = data.tables.find((t) => t.table === "sessions");
        assert.ok(sessions && sessions.salvaged === 3, "rowid tables unaffected");
        assert.equal(quickCheckVerdict(dbPath).ok, true, "the salvaged db self-verifies before it counts");
        const ro = openSqliteDatabase(dbPath);
        try {
            // node:sqlite rows are null-prototype objects — map to plain
            // shapes before the strict deepEqual.
            const rows = (ro.db.prepare("SELECT namespace, key FROM kv_store").all() as Array<{ namespace: string; key: string }>)
                .map((x) => ({ namespace: x.namespace, key: x.key }));
            assert.deepEqual(rows, [{ namespace: "lane:1", key: "cursor" }], "the dup key landed once, the destroyed-pointer key is the gap");
        } finally {
            ro.db.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair (no --from): a corrupt overflow cell loses only its own row; the rest salvages via point reads", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        // Add a kv row whose value_json overflows to dedicated pages, then
        // corrupt exactly those pages: the full scan (all columns) dies on
        // the broken overflow chain, but the primary-key scan (small inline
        // columns) still reads every key. The salvage must fall back to
        // per-key point reads — the healthy rows land, the corrupt row is
        // honestly lost (not a skipped table, not a silent null).
        const { db } = openSqliteDatabase(dbPath);
        const pagesBefore = (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
        const ps = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
        const payload = "x".repeat(100 * 1024);
        db.prepare("INSERT INTO kv_store (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?)").run("lane:2", "big", JSON.stringify({ payload }), Date.now());
        const pagesAfter = (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
        db.close();
        assert.ok(pagesAfter > pagesBefore, `the wide kv row must overflow to new pages (before=${pagesBefore}, after=${pagesAfter})`);
        const buf = readFileSync(dbPath);
        for (let p = pagesBefore + 1; p <= pagesAfter; p++) {
            const off = (p - 1) * ps;
            buf.writeUInt32BE(0xffffffff, off);
            for (let i = 4; i < ps; i += 97) buf[off + i] ^= 0xff;
        }
        writeFileSync(dbPath, buf);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the corrupt index must fail quick_check");
        const r = await runStorageRepairCommand({ dir, json: true });
        const data = JSON.parse(r.text) as {
            mode: string;
            skippedTables: string[];
            tables: Array<{ table: string; total: number | null; salvaged: number; lost: number; dups: number; nulls: number; note?: string }>;
        };
        assert.equal(data.mode, "salvage");
        const kv = data.tables.find((t) => t.table === "kv_store");
        assert.ok(kv, "kv_store in the per-table report");
        // Full scan fails (overflow corrupt) -> PK-only scan + point reads:
        // the two small rows land, the wide row's columns all fail to read so
        // it is honestly lost. No dup, no null on the survivors.
        assert.equal(kv.total, 3, JSON.stringify(kv));
        assert.equal(kv.salvaged, 2, JSON.stringify(kv));
        assert.equal(kv.lost, 1, JSON.stringify(kv));
        assert.equal(kv.dups, 0, JSON.stringify(kv));
        assert.equal(kv.nulls, 0, JSON.stringify(kv));
        assert.ok(!kv.note, `a point-read-salvaged table is not "unreadable (corrupt)": ${kv.note}`);
        assert.ok(!data.skippedTables.includes("kv_store"), "kv_store is processed (lossy), not skipped");
        const sessions = data.tables.find((t) => t.table === "sessions");
        assert.ok(sessions && sessions.salvaged === 3, "rowid tables unaffected");
        const content = data.tables.find((t) => t.table === "content");
        assert.ok(content && content.salvaged === 21, "the intact content table (its own overflow untouched) still salvages fully");
        assert.equal(quickCheckVerdict(dbPath).ok, true, "the salvaged db self-verifies before it counts");
        const ro = openSqliteDatabase(dbPath);
        try {
            const rows = (ro.db.prepare("SELECT namespace, key FROM kv_store ORDER BY namespace, key").all() as Array<{ namespace: string; key: string }>)
                .map((x) => ({ namespace: x.namespace, key: x.key }));
            assert.deepEqual(rows, [
                { namespace: "lane:1", key: "cursor" },
                { namespace: "lane:1", key: "state" },
            ], "the two healthy rows survive; the corrupt-overflow row is the honest loss");
        } finally {
            ro.db.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair refuses while another live process holds index.db.lock", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        buildSeedDb(dir);
        writeFileSync(join(dir, "index.db.lock"), JSON.stringify({ pid: process.pid, boot: Date.now() }));
        const r = await runStorageRepairCommand({ dir });
        assert.equal(r.code, 1);
        assert.match(r.text, /pid \d+/);
        assert.match(r.text, /index\.db\.lock/);
        assert.ok(listQuarantined(dir).length === 0, "refused repair touches nothing");
        // backup stays online-safe even with a live writer present.
        const b = await runStorageBackupCommand({ dir });
        assert.equal(b.code, 0, `backup must not refuse a live writer (online VACUUM INTO): ${b.text}`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
