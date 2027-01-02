/**
 * #8899: dbFileIsAlreadyWal must read only the 100-byte SQLite header.
 * It used readFileSync(dbPath) with no length, so every startup pulled the
 * whole index.db (1.43 GB in the report) into memory just to check header
 * bytes 18-19, blocking boot for 12-28s. Pinned here: WAL / rollback /
 * short / missing files keep their exact verdicts, and the source keeps
 * the bounded readSync (a behavior test alone cannot see bytes read).
 */
import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { dbFileIsAlreadyWal } from "../src/storage/store.ts";

let dir: string;

function headerFile(name: string, size: number, byte18: number, byte19: number): string {
    const p = path.join(dir, name);
    const head = Buffer.alloc(Math.min(size, 100));
    if (size > 19) {
        head[18] = byte18;
        head[19] = byte19;
    }
    writeFileSync(p, head);
    if (size > 100) truncateSync(p, size); // sparse tail: verdict must not need it
    return p;
}

before(() => {
    dir = mkdtempSync(path.join(tmpdir(), "bili-8899-"));
});

after(() => {
    rmSync(dir, { recursive: true, force: true });
});

test("#8899: WAL header on a large db file reads as WAL", () => {
    assert.equal(dbFileIsAlreadyWal(headerFile("wal.db", 200 * 1024 * 1024, 0x00, 0x02)), true);
});

test("#8899: rollback-journal header reads as not WAL", () => {
    assert.equal(dbFileIsAlreadyWal(headerFile("rollback.db", 200 * 1024 * 1024, 0x01, 0x01)), false);
});

test("#8899: file shorter than the 100-byte header reads as not WAL", () => {
    assert.equal(dbFileIsAlreadyWal(headerFile("short.db", 50, 0x00, 0x02)), false);
});

test("#8899: missing file reads as not WAL", () => {
    assert.equal(dbFileIsAlreadyWal(path.join(dir, "missing.db")), false);
});

test("#8899: the check stays a bounded header read, never a whole-file read", () => {
    const src = readFileSync(new URL("../src/storage/store.ts", import.meta.url), "utf8");
    assert.ok(!src.includes("readFileSync(dbPath)"), "whole-file read of index.db must not return");
    assert.ok(src.includes("readSync(fd, head, 0, 100, 0)"), "bounded 100-byte header read expected");
});
