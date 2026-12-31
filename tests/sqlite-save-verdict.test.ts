import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SessionStore } from "../src/persist.ts";
import { createSession } from "../src/session.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_STORAGE_JSON_WRITER = "off";

function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "save-verdict-"));
    const store = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
    const s = createSession("save-verdict", { protocol: "openai" });
    s.inFlight = 1;
    s.revisionEpoch = 5;
    const { db } = openSqliteDatabase(join(dir, "index.db"));
    t.after(() => {
        db.close();
        store.cancelAll();
        store.closeQuietly();
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    // Abort the actual transaction. Read through a second connection to
    // distinguish a committed row from the live in-memory session.
    db.exec("CREATE TRIGGER reject_write BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
    const persisted = () => !!db.prepare("SELECT 1 FROM sessions WHERE session_id = ?").get(s.id);
    const allow = () => db.exec("DROP TRIGGER reject_write");
    return { s, store, persisted, allow };
}

test("a rolled-back SQLite-only save gives a negative verdict and can be retried", async (t) => {
    const { s, store, persisted, allow } = fixture(t);
    store.scheduleSave(s);
    const ok = await store.afterNextFlush(s.id);
    assert.equal(persisted(), false);
    assert.equal(ok, false);
    allow();
    store.scheduleSave(s);
    assert.equal(await store.afterNextFlush(s.id), true);
    assert.equal(persisted(), true);
});

test("a failed pre-forward write cannot suppress the following save", async (t) => {
    const { s, store, persisted, allow } = fixture(t);
    store.ingestRowsNow(s);
    assert.equal(persisted(), false);
    allow();
    s.revisionEpoch = 6;
    store.scheduleSave(s);
    assert.equal(await store.afterNextFlush(s.id), true);
    assert.equal(persisted(), true);
});

test("immediate writers surface SQLite-only failure to eviction and snapshot callers", async (t) => {
    const { s, store, persisted, allow } = fixture(t);
    assert.equal(store.flushSync(s), false);
    await assert.rejects(store.writeNow(s), /SQLite/);
    assert.equal((await store.flushSessionNow(s)).ok, false);
    assert.equal(persisted(), false);
    allow();
    assert.equal(store.flushSync(s), true);
    assert.equal(persisted(), true);
});
