import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { storagePragmas, WAL_JOURNAL_SIZE_LIMIT } from "../src/storage/schema.ts";

/**
 * #8215 (owner decision 2026-12-04) — index.db files are created with
 * auto_vacuum=0, the opencode-aligned layout that replaced
 * auto_vacuum=INCREMENTAL (#3901/#3463): the INCREMENTAL page-moving layout
 * is the #8210 corruption surface, and the online-shrink convenience it
 * bought is not worth it.
 *
 * The pragma is still issued explicitly (and first, #6323 ordering
 * discipline): on an EXISTING INCREMENTAL-layout file it only arms the
 * connection, and the next full VACUUM converts the header to 0 in the same
 * atomic rewrite — the one-time migration for existing databases. On the
 * 0 default it is a no-op at open; `incremental_vacuum` reclaims nothing on
 * a 0-layout file (freed pages are reused in place; the offline full
 * rewrite is the only reclamation left).
 */

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_CONFIG_FILE = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "bili-auto-vacuum-")),
    "no-config.json",
);

interface CoreMsg { id: string; role: string; contentType: string; text: string }

const mkSession = (id: string, msgs: CoreMsg[]): LegacySessionLike => ({
    id,
    createdAt: 1_000,
    lastSeen: 2_000,
    meta: { protocol: "openai" },
    stats: {},
    metadata: { label: `label-${id}` },
    state: { blocks: [], nextBlockId: 1, nextRunId: 1, messageRefs: { byRaw: {}, byRef: {} } },
    blockContents: new Map(),
    lastMessages: msgs as unknown as LegacySessionLike["lastMessages"],
    lastMessagesFolded: false,
    pluginSnapshot: undefined,
    contentStore: undefined,
} as unknown as LegacySessionLike);

/** ~1.6 MiB of unique message bodies spread over 20 sessions. */
function fill(store: UnifiedStore): string[] {
    const ids: string[] = [];
    for (let s = 0; s < 20; s++) {
        const id = `sess-${s}`;
        const msgs: CoreMsg[] = [];
        for (let m = 0; m < 4; m++) {
            msgs.push({ id: `m-${s}-${m}`, role: "user", contentType: "text", text: `body ${s}/${m} `.repeat(2_000) });
        }
        store.ingestSession(planIngest(mkSession(id, msgs)));
        ids.push(id);
    }
    return ids;
}

function pragmaNumber(dbPath: string, name: "auto_vacuum" | "page_count" | "freelist_count"): number {
    const { db } = openSqliteDatabase(dbPath);
    try {
        const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>;
        return Number(row[name]);
    } finally {
        db.close();
    }
}

function quickCheckOk(dbPath: string): boolean {
    const { db } = openSqliteDatabase(dbPath);
    try {
        const row = db.prepare("PRAGMA quick_check").get() as Record<string, unknown>;
        return String(row["quick_check"]) === "ok";
    } finally {
        db.close();
    }
}

const rmDir = (dir: string): void => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows stray handles */ }
};

test("storagePragmas: auto_vacuum is issued before journal_mode", () => {
    const pragmas = storagePragmas(WAL_JOURNAL_SIZE_LIMIT);
    const autoVacuum = pragmas.findIndex((p) => /\bauto_vacuum\b/.test(p));
    const journalMode = pragmas.findIndex((p) => /\bjournal_mode\b/.test(p));
    assert.ok(autoVacuum >= 0 && journalMode >= 0, "both pragmas are present");
    assert.ok(autoVacuum < journalMode, "auto_vacuum only sticks while the file is empty; switching to WAL writes page 1");
    assert.match(pragmas[autoVacuum]!, /auto_vacuum\s*=\s*0\b/, "#8215: the armed default is 0 (opencode-aligned layout)");
});

test("a brand-new index.db is created with auto_vacuum=0 (#8215)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storage-auto-vacuum-new-"));
    try {
        const dbPath = path.join(dir, "index.db");
        UnifiedStore.open(dbPath).close();
        assert.equal(pragmaNumber(dbPath, "auto_vacuum"), 0, "#8215 default: 0 = NONE (opencode-aligned layout), retired INCREMENTAL (2)");
    } finally {
        rmDir(dir);
    }
});

test("on the #8215 0-layout gc({vacuum:'incremental'}) reclaims nothing; gc({vacuum:'full'}) shrinks and keeps 0", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storage-auto-vacuum-gc-"));
    try {
        const dbPath = path.join(dir, "index.db");
        let store = UnifiedStore.open(dbPath);
        const ids = fill(store);
        store.close();
        const pagesFull = pragmaNumber(dbPath, "page_count");
        const bytesFull = fs.statSync(dbPath).size;

        store = UnifiedStore.open(dbPath);
        for (const id of ids) store.deleteSession(id);
        store.gc({ archiveAfterDays: 0, archiveDir: path.join(dir, "archive"), vacuum: "incremental" });
        store.close();

        // 0-layout file: incremental_vacuum is a no-op — the freed pages stay
        // on the freelist for in-place reuse and the file does not shrink.
        assert.ok(pragmaNumber(dbPath, "freelist_count") > 0, "incremental_vacuum reclaims nothing on an auto_vacuum=0 file");
        assert.equal(pragmaNumber(dbPath, "auto_vacuum"), 0, "the no-op incremental pass does not touch the layout");
        assert.equal(fs.statSync(dbPath).size, bytesFull, "index.db does not shrink under incremental reclamation on the 0-layout");

        store = UnifiedStore.open(dbPath);
        store.gc({ archiveAfterDays: 0, archiveDir: path.join(dir, "archive"), vacuum: "full" });
        store.close();

        const pagesAfter = pragmaNumber(dbPath, "page_count");
        assert.equal(pragmaNumber(dbPath, "freelist_count"), 0, "the full rewrite drains the freelist");
        assert.ok(pagesAfter < pagesFull / 2, `page count dropped (${pagesFull} -> ${pagesAfter})`);
        assert.ok(fs.statSync(dbPath).size < bytesFull / 2, `index.db shrank on disk (${bytesFull} -> ${fs.statSync(dbPath).size} bytes)`);
        assert.equal(pragmaNumber(dbPath, "auto_vacuum"), 0, "the full rewrite keeps the 0-layout");
    } finally {
        rmDir(dir);
    }
});

test("legacy INCREMENTAL file: incremental still works until one full VACUUM converts the header to 0 (#8215 migration)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storage-auto-vacuum-legacy-"));
    try {
        const dbPath = path.join(dir, "index.db");
        // Build a real legacy file: arm INCREMENTAL while the file is still
        // empty (SQLite only honours it then), then switch to WAL and write.
        {
            const { db } = openSqliteDatabase(dbPath);
            db.exec("PRAGMA auto_vacuum = INCREMENTAL");
            db.exec("PRAGMA journal_mode = WAL");
            db.exec("CREATE TABLE legacy_marker (x INTEGER)");
            db.close();
        }
        assert.equal(pragmaNumber(dbPath, "auto_vacuum"), 2, "precondition: a real INCREMENTAL-layout file");

        let store = UnifiedStore.open(dbPath);
        const ids = fill(store);
        for (const id of ids) store.deleteSession(id);
        assert.equal(pragmaNumber(dbPath, "auto_vacuum"), 2, "opening an existing file does not migrate it (the armed 0 only takes effect at the next full VACUUM)");

        // Unconverted legacy files keep the online-safe shrink they always had.
        store.gc({ archiveAfterDays: 0, archiveDir: path.join(dir, "archive"), vacuum: "incremental" });
        assert.equal(pragmaNumber(dbPath, "freelist_count"), 0, "incremental_vacuum still drains the freelist on an unconverted INCREMENTAL file");
        assert.equal(pragmaNumber(dbPath, "auto_vacuum"), 2, "incremental reclamation does not convert the layout");
        store.close();

        // The one-time migration: a full VACUUM on a connection that armed 0
        // converts the header in the same atomic rewrite.
        store = UnifiedStore.open(dbPath);
        store.vacuum("full");
        store.close();
        assert.equal(pragmaNumber(dbPath, "auto_vacuum"), 0, "the full rewrite applies the armed #8215 default — this is the migration");
        assert.equal(pragmaNumber(dbPath, "freelist_count"), 0);
        assert.ok(quickCheckOk(dbPath), "the migrated file passes the SOP's integrity verification (PRAGMA quick_check = ok)");
    } finally {
        rmDir(dir);
    }
});
