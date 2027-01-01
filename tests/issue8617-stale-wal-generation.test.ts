/**
 * #8617: stale-generation index.db-wal guard.
 *
 * A leftover `index.db-wal` from an older generation of the database is still
 * a valid SQLite WAL. SQLite replays it on the next open; the commit frame's
 * page count (older, smaller) then truncates the newer main db while page 1
 * still declares the newer count -> "database disk image is malformed".
 *
 * These tests pin:
 *   1. a WAL without a page-1 frame whose last commit shrinks the db is
 *      flagged (`commit-shrinks-db`);
 *   2. a WAL page-1 image with an older change counter is flagged
 *      (`page1-older-generation`), even when its commit grows the db;
 *   3. a current WAL (page-1 change counter >= main, including a VACUUM-shaped
 *      shrink) is NOT flagged;
 *   4. a torn/tampered WAL frame fails the checksum and is ignored;
 *   5. an auto_vacuum db is never flagged;
 *   6. UnifiedStore.open refuses the real stale-WAL file set with
 *      StorageIntegrityError BEFORE SQLite touches it, leaves both files
 *      byte-identical and writes no .chk verdict;
 *   7. the same real SQLite file set opened raw (no guard) fails with
 *      "database disk image is malformed" — the reported failure mode;
 *   8. a live foreign writer's lock suppresses the guard (that WAL is the
 *      live journal, not a leftover) and a current, uncheckpointed WAL from
 *      a real connection is accepted and replayed.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  detectStaleWalGeneration,
  describeStaleWal,
} from "../src/storage/wal-generation.js";
import { UnifiedStore, StorageIntegrityError } from "../src/storage/store.js";

const WAL_MAGIC_LE = 0x377f0682;
const WAL_FORMAT_VERSION = 3007000;

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "bili-8617-"));
}

/** Mirror of SQLite's walChecksumBytes for the little-endian magic (0x377f0682):
 *  words are read little-endian, processed in pairs (s1 += w0 + s2; s2 += w1 + s1). */
function walChecksum(data: Buffer, seed: [number, number]): [number, number] {
  let s1 = seed[0];
  let s2 = seed[1];
  for (let i = 0; i + 8 <= data.length; i += 8) {
    const w0 = data.readUInt32LE(i);
    const w1 = data.readUInt32LE(i + 4);
    s1 = (s1 + w0 + s2) >>> 0;
    s2 = (s2 + w1 + s1) >>> 0;
  }
  return [s1, s2];
}

function writeDbHeader(
  path: string,
  opts: {
    pageSize?: number;
    changeCounter?: number;
    pageCount?: number;
    autoVacuum?: number;
  } = {},
): void {
  const pageSize = opts.pageSize ?? 4096;
  const pageCount = opts.pageCount ?? 100;
  const changeCounter = opts.changeCounter ?? 10;
  const buf = Buffer.alloc(pageSize * pageCount);
  buf.write("SQLite format 3\0", 0, "latin1");
  buf.writeUInt16BE(pageSize === 65536 ? 1 : pageSize, 16);
  buf[18] = 2;
  buf[19] = 2;
  buf.writeUInt32BE(changeCounter, 24);
  buf.writeUInt32BE(pageCount, 28);
  buf.writeUInt32BE(opts.autoVacuum ?? 0, 52);
  buf.writeUInt32BE(changeCounter, 92);
  writeFileSync(path, buf);
}

function buildWal(opts: {
  pageSize?: number;
  frames: Array<{
    pageNumber: number;
    dbSize: number;
    page1ChangeCounter?: number;
  }>;
}): Buffer {
  const pageSize = opts.pageSize ?? 4096;
  const salt1 = 0x11111111;
  const salt2 = 0x22222222;
  const header = Buffer.alloc(32);
  header.writeUInt32BE(WAL_MAGIC_LE, 0);
  header.writeUInt32BE(WAL_FORMAT_VERSION, 4);
  header.writeUInt32BE(pageSize, 8);
  header.writeUInt32BE(1, 12);
  header.writeUInt32BE(salt1, 16);
  header.writeUInt32BE(salt2, 20);
  const headerChecksum = walChecksum(header.subarray(0, 24), [0, 0]);
  header.writeUInt32BE(headerChecksum[0], 24);
  header.writeUInt32BE(headerChecksum[1], 28);
  const chunks: Buffer[] = [header];
  let state = headerChecksum;
  for (const frame of opts.frames) {
    const fh = Buffer.alloc(24 + pageSize);
    fh.writeUInt32BE(frame.pageNumber, 0);
    fh.writeUInt32BE(frame.dbSize, 4);
    fh.writeUInt32BE(salt1, 8);
    fh.writeUInt32BE(salt2, 12);
    if (frame.pageNumber === 1) {
      const page = fh.subarray(24);
      page.write("SQLite format 3\0", 0, "latin1");
      page.writeUInt16BE(pageSize === 65536 ? 1 : pageSize, 16);
      page[18] = 2;
      page[19] = 2;
      const counter = frame.page1ChangeCounter ?? 11;
      page.writeUInt32BE(counter, 24);
      page.writeUInt32BE(100, 28);
      page.writeUInt32BE(counter, 92);
    }
    const first = walChecksum(fh.subarray(0, 8), state);
    const frameChecksum = walChecksum(fh.subarray(24, 24 + pageSize), first);
    fh.writeUInt32BE(frameChecksum[0], 16);
    fh.writeUInt32BE(frameChecksum[1], 20);
    state = frameChecksum;
    chunks.push(fh);
  }
  return Buffer.concat(chunks);
}

test("detectStaleWalGeneration: a WAL without a page-1 frame that shrinks the db is flagged", () => {
  const dir = tmpDir();
  try {
    const dbPath = join(dir, "index.db");
    writeDbHeader(dbPath, { changeCounter: 10, pageCount: 100 });
    writeFileSync(
      `${dbPath}-wal`,
      buildWal({ frames: [{ pageNumber: 5, dbSize: 90 }] }),
    );
    const finding = detectStaleWalGeneration(dbPath);
    assert.ok(finding !== null, "stale WAL must be detected");
    assert.equal(finding.reason, "commit-shrinks-db");
    assert.equal(finding.mainPageCount, 100);
    assert.equal(finding.walCommitPageCount, 90);
    assert.equal(finding.walPage1ChangeCounter, null);
    assert.match(
      describeStaleWal(finding, dbPath),
      /stale-generation WAL.*shrinks.*left UNTOUCHED/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("detectStaleWalGeneration: a page-1 image with an older change counter is flagged even when the commit grows the db", () => {
  const dir = tmpDir();
  try {
    const dbPath = join(dir, "index.db");
    writeDbHeader(dbPath, { changeCounter: 10, pageCount: 100 });
    writeFileSync(
      `${dbPath}-wal`,
      buildWal({
        frames: [{ pageNumber: 1, dbSize: 120, page1ChangeCounter: 7 }],
      }),
    );
    const finding = detectStaleWalGeneration(dbPath);
    assert.ok(finding !== null);
    assert.equal(finding.reason, "page1-older-generation");
    assert.equal(finding.walPage1ChangeCounter, 7);
    assert.equal(finding.mainChangeCounter, 10);
    assert.match(
      describeStaleWal(finding, dbPath),
      /change counter 7, older than the main db's 10/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("detectStaleWalGeneration: a current WAL (newer page-1 counter, including a VACUUM-shaped shrink) is not flagged", () => {
  const dir = tmpDir();
  try {
    const dbPath = join(dir, "index.db");
    writeDbHeader(dbPath, { changeCounter: 10, pageCount: 100 });
    writeFileSync(
      `${dbPath}-wal`,
      buildWal({
        frames: [{ pageNumber: 1, dbSize: 120, page1ChangeCounter: 11 }],
      }),
    );
    assert.equal(
      detectStaleWalGeneration(dbPath),
      null,
      "newer page-1 frame with growth",
    );
    writeFileSync(
      `${dbPath}-wal`,
      buildWal({
        frames: [{ pageNumber: 1, dbSize: 90, page1ChangeCounter: 11 }],
      }),
    );
    assert.equal(
      detectStaleWalGeneration(dbPath),
      null,
      "VACUUM-shaped shrink carries a newer page-1 frame",
    );
    writeFileSync(
      `${dbPath}-wal`,
      buildWal({ frames: [{ pageNumber: 7, dbSize: 120 }] }),
    );
    assert.equal(
      detectStaleWalGeneration(dbPath),
      null,
      "growth without a page-1 frame is not a shrink",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("detectStaleWalGeneration: a tampered WAL frame fails its checksum and is ignored", () => {
  const dir = tmpDir();
  try {
    const dbPath = join(dir, "index.db");
    writeDbHeader(dbPath, { changeCounter: 10, pageCount: 100 });
    const wal = buildWal({ frames: [{ pageNumber: 5, dbSize: 90 }] });
    wal[32 + 24 + 10] ^= 0xff; // flip a byte in the frame's page image
    writeFileSync(`${dbPath}-wal`, wal);
    assert.equal(
      detectStaleWalGeneration(dbPath),
      null,
      "a corrupt frame must never produce a stale finding",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("detectStaleWalGeneration: an auto_vacuum db may legitimately shrink and is not flagged", () => {
  const dir = tmpDir();
  try {
    const dbPath = join(dir, "index.db");
    writeDbHeader(dbPath, { changeCounter: 10, pageCount: 100, autoVacuum: 1 });
    writeFileSync(
      `${dbPath}-wal`,
      buildWal({ frames: [{ pageNumber: 5, dbSize: 90 }] }),
    );
    assert.equal(detectStaleWalGeneration(dbPath), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Real SQLite file set: generation 1 writes a small db and leaves WAL frames
 *  (saved aside), then generation 2 grows the main db and checkpoints. Putting
 *  the generation-1 WAL back next to the generation-2 db is the #8617 shape. */
function seedStaleWalDb(dir: string): { dbPath: string; staleWal: Buffer } {
  const dbPath = join(dir, "index.db");
  let db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA auto_vacuum=0");
  db.exec("CREATE TABLE t(x INTEGER PRIMARY KEY, v TEXT)");
  for (let i = 0; i < 20; i++)
    db.exec(`INSERT INTO t(v) VALUES ('${"a".repeat(200)}')`);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  for (let i = 0; i < 5; i++)
    db.exec(`UPDATE t SET v='${"b".repeat(200)}' WHERE x=${i + 1}`);
  const staleWal = readFileSync(`${dbPath}-wal`);
  db.close();
  // Generation 2: the main db grows and is checkpointed cleanly (no WAL).
  db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL");
  for (let i = 0; i < 400; i++)
    db.exec(`INSERT INTO t(v) VALUES ('${"c".repeat(200)}')`);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  assert.equal(
    existsSync(`${dbPath}-wal`),
    false,
    "generation 2 closed without a WAL",
  );
  writeFileSync(`${dbPath}-wal`, staleWal);
  if (existsSync(`${dbPath}-shm`)) unlinkSync(`${dbPath}-shm`);
  return { dbPath, staleWal };
}

test("UnifiedStore.open refuses the real stale-WAL file set before SQLite touches it and leaves both files untouched", () => {
  const dir = tmpDir();
  try {
    const { dbPath, staleWal } = seedStaleWalDb(dir);
    const dbBefore = readFileSync(dbPath);
    const mainHeader = readFileSync(dbPath).subarray(0, 100);
    const mainPages = mainHeader.readUInt32BE(28);
    const mainCounter = mainHeader.readUInt32BE(24);
    assert.ok(
      mainPages > 20,
      `sanity: grown main db has many pages (${mainPages})`,
    );
    assert.ok(
      mainCounter > 2,
      `sanity: grown main db has an advanced change counter (${mainCounter})`,
    );

    const finding = detectStaleWalGeneration(dbPath);
    assert.ok(finding !== null, "the seeded stale WAL must be detected");
    assert.equal(finding.mainPageCount, mainPages);

    let thrown: unknown;
    try {
      UnifiedStore.open(dbPath);
    } catch (err) {
      thrown = err;
    }
    assert.ok(
      thrown instanceof StorageIntegrityError,
      `expected StorageIntegrityError, got ${String(thrown)}`,
    );
    assert.match(
      (thrown as StorageIntegrityError).detail,
      /stale-generation WAL/,
    );
    assert.match((thrown as StorageIntegrityError).detail, /left UNTOUCHED/);
    // Both files stay byte-identical: the guard throws before SQLite opens
    // the file, so no WAL recovery/checkpoint can touch them.
    assert.deepEqual(
      readFileSync(dbPath),
      dbBefore,
      "index.db must be unchanged",
    );
    assert.deepEqual(
      readFileSync(`${dbPath}-wal`),
      staleWal,
      "index.db-wal must be unchanged",
    );
    assert.equal(
      existsSync(`${dbPath}-chk`),
      false,
      "no verdict cache may be written for the refusal",
    );
    assert.equal(
      existsSync(`${dbPath}-shm`),
      false,
      "the guard never opened SQLite (no -shm)",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the same stale-WAL file set opened raw (no guard) fails with 'database disk image is malformed'", () => {
  const dir = tmpDir();
  try {
    const { dbPath } = seedStaleWalDb(dir);
    const rawDir = join(dir, "raw");
    mkdirSync(rawDir);
    const copyPath = join(rawDir, "index.db");
    copyFileSync(dbPath, copyPath);
    copyFileSync(`${dbPath}-wal`, `${copyPath}-wal`);
    let message = "";
    try {
      const raw = new DatabaseSync(copyPath);
      try {
        raw.prepare("PRAGMA quick_check").all();
      } finally {
        raw.close();
      }
    } catch (err) {
      message = String(err);
    }
    assert.match(
      message,
      /database disk image is malformed/,
      "repro: replaying the stale WAL corrupts the newer main db",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a live foreign writer lock suppresses the guard, and a current uncheckpointed WAL is accepted and replayed", () => {
  const dir = tmpDir();
  try {
    // (a) current WAL from a real open connection, copied before close:
    const liveDir = join(dir, "live");
    mkdirSync(liveDir);
    const livePath = join(liveDir, "index.db");
    const live = new DatabaseSync(livePath);
    live.exec("PRAGMA journal_mode=WAL");
    live.exec("PRAGMA auto_vacuum=0");
    live.exec("CREATE TABLE t(x INTEGER PRIMARY KEY, v TEXT)");
    for (let i = 0; i < 10; i++)
      live.exec(`INSERT INTO t(v) VALUES ('${"v".repeat(120)}')`);
    const copyDir = join(dir, "copy");
    mkdirSync(copyDir);
    const copyPath = join(copyDir, "index.db");
    copyFileSync(livePath, copyPath);
    copyFileSync(`${livePath}-wal`, `${copyPath}-wal`);
    live.close();
    assert.equal(
      detectStaleWalGeneration(copyPath),
      null,
      "a current WAL is not stale",
    );
    const reopened = UnifiedStore.open(copyPath);
    reopened.close();

    // (b) the same stale file set, but with a live foreign writer's lock:
    // the guard must NOT fire (a shared writer's WAL is the live journal).
    const staleDir = join(dir, "stale-locked");
    mkdirSync(staleDir);
    const { dbPath } = seedStaleWalDb(staleDir);
    const livePid = process.pid === 1 ? process.ppid : 1;
    writeFileSync(`${dbPath}.lock`, JSON.stringify({ pid: livePid }));
    let staleGuardFired = false;
    try {
      const s = UnifiedStore.open(dbPath);
      s.close();
    } catch (err) {
      staleGuardFired =
        err instanceof StorageIntegrityError &&
        /stale-generation WAL/.test(err.detail);
    }
    assert.equal(
      staleGuardFired,
      false,
      "a live foreign writer lock must suppress the stale-WAL guard",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
