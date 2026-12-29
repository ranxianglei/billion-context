/**
 * #8617: stale-generation WAL guard.
 *
 * A `index.db-wal` left over from an OLDER generation of the main database
 * (a lane that shared the sessions dir and exited, a copied/restored backup,
 * a replaced db) is still a syntactically valid SQLite WAL. SQLite replays it
 * on the next open: the WAL's commit frame carries a database size (in pages)
 * from the older generation, and the checkpoint that follows applies it to
 * the newer main db. When that size is SMALLER than the main db's header page
 * count, the main db is truncated to the old size while page 1 still declares
 * the newer (larger) count — "database disk image is malformed" on every
 * later open, and (as in the #8617 report) the damage can happen inside the
 * stop/restart window of the host process, before any bili log line is
 * written.
 *
 * Applying such a WAL is never a valid recovery: the frames belong to a
 * database state that no longer exists. The guard below inspects the main db
 * header and the WAL BEFORE SQLite opens the file (opening runs recovery and
 * can checkpoint the stale frames), and refuses to open when:
 *
 *   - the WAL contains a page-1 image whose change counter is older than the
 *     main db header's change counter (an unambiguously stale generation); or
 *   - the WAL's last valid commit shrinks the database (commit size < main
 *     header page count) and the WAL has no page-1 frame, on a database with
 *     auto_vacuum OFF (bili's layout, schema.ts auto_vacuum=0) — the only
 *     operation that legitimately shrinks such a db is VACUUM, which always
 *     writes page 1 into the WAL and is therefore not flagged.
 *
 * WAL frames are validated with SQLite's checksums, so a torn or garbage
 * tail is ignored (never produces a finding). A live foreign writer holds
 * `<db>.lock`; the caller skips the guard then, because a shared writer's
 * WAL is the live journal, not a leftover. Fail-open on unreadable/missing
 * files: the normal open path and its integrity check still run after this.
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";

const DB_HEADER_BYTES = 100;
const DB_MAGIC = "SQLite format 3\u0000";
const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;
const WAL_MAGIC_LE = 0x377f0682;
const WAL_MAGIC_BE = 0x377f0683;
const WAL_FORMAT_VERSION = 3007000;
const DB_HEADER_CHANGE_COUNTER_OFFSET = 24;
const DB_HEADER_PAGE_COUNT_OFFSET = 28;
const DB_HEADER_AUTO_VACUUM_OFFSET = 52;
const DB_HEADER_VERSION_VALID_FOR_OFFSET = 92;

type StaleWalReason = "page1-older-generation" | "commit-shrinks-db";

interface StaleWalFinding {
  walPath: string;
  reason: StaleWalReason;
  /** Page count declared by the main db's header (page 1, offset 28). */
  mainPageCount: number;
  /** Change counter in the main db's header (page 1, offset 24). */
  mainChangeCounter: number;
  /** Database size in pages from the WAL's last valid commit frame. */
  walCommitPageCount: number | null;
  /** Change counter in the WAL's newest page-1 frame, if it has one. */
  walPage1ChangeCounter: number | null;
}

interface MainHeader {
  pageSize: number;
  pageCount: number;
  changeCounter: number;
  autoVacuum: number;
}

interface WalScan {
  lastCommitPageCount: number | null;
  latestPage1ChangeCounter: number | null;
}

function readMainHeader(dbPath: string): MainHeader | null {
  let fd: number;
  try {
    fd = openSync(dbPath, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(DB_HEADER_BYTES);
    const n = readSync(fd, buf, 0, DB_HEADER_BYTES, 0);
    if (n < DB_HEADER_BYTES) return null;
    if (buf.toString("latin1", 0, 16) !== DB_MAGIC) return null;
    const rawPageSize = buf.readUInt16BE(16);
    const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
    if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0)
      return null;
    const changeCounter = buf.readUInt32BE(DB_HEADER_CHANGE_COUNTER_OFFSET);
    const pageCount = buf.readUInt32BE(DB_HEADER_PAGE_COUNT_OFFSET);
    const autoVacuum = buf.readUInt32BE(DB_HEADER_AUTO_VACUUM_OFFSET);
    const versionValidFor = buf.readUInt32BE(
      DB_HEADER_VERSION_VALID_FOR_OFFSET,
    );
    // The header page count is authoritative only when the change counter
    // matches version-valid-for (SQLite's WAL-mode rule: a page-1 image
    // copied through the WAL updates both together). Otherwise the count
    // is likely stale — leave the decision to SQLite's own checks.
    if (pageCount === 0 || changeCounter !== versionValidFor) return null;
    return { pageSize, pageCount, changeCounter, autoVacuum };
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
  }
}

/** SQLite WAL checksum over 8-byte-aligned data. Magic 0x377f0682 means the
 *  words are little-endian (checksum computed on a little-endian host), and
 *  0x377f0683 means big-endian. Words are processed in pairs:
 *  s1 += w0 + s2; s2 += w1 + s1 (wal.c walChecksumBytes). */
function walChecksum(
  data: Buffer,
  bigEndian: boolean,
  seed: [number, number],
): [number, number] {
  let s1 = seed[0];
  let s2 = seed[1];
  for (let i = 0; i + 8 <= data.length; i += 8) {
    const w0 = bigEndian ? data.readUInt32BE(i) : data.readUInt32LE(i);
    const w1 = bigEndian ? data.readUInt32BE(i + 4) : data.readUInt32LE(i + 4);
    s1 = (s1 + w0 + s2) >>> 0;
    s2 = (s2 + w1 + s1) >>> 0;
  }
  return [s1, s2];
}

function scanWal(walPath: string, pageSize: number): WalScan | null {
  let size: number;
  try {
    size = statSync(walPath).size;
  } catch {
    return null;
  }
  if (size < WAL_HEADER_BYTES + WAL_FRAME_HEADER_BYTES + pageSize) return null;
  let buf: Buffer;
  try {
    buf = readFileSync(walPath);
  } catch {
    return null;
  }
  if (buf.length < WAL_HEADER_BYTES) return null;
  const magic = buf.readUInt32BE(0);
  if (magic !== WAL_MAGIC_LE && magic !== WAL_MAGIC_BE) return null;
  const bigEndian = magic === WAL_MAGIC_BE;
  if (buf.readUInt32BE(4) !== WAL_FORMAT_VERSION) return null;
  if (buf.readUInt32BE(8) !== pageSize) return null;
  const salt1 = buf.readUInt32BE(16);
  const salt2 = buf.readUInt32BE(20);
  const headerChecksum = walChecksum(buf.subarray(0, 24), bigEndian, [0, 0]);
  if (
    headerChecksum[0] !== buf.readUInt32BE(24) ||
    headerChecksum[1] !== buf.readUInt32BE(28)
  )
    return null;

  let state: [number, number] = headerChecksum;
  let lastCommitPageCount: number | null = null;
  let latestPage1ChangeCounter: number | null = null;
  const frameBytes = WAL_FRAME_HEADER_BYTES + pageSize;
  let offset = WAL_HEADER_BYTES;
  while (offset + frameBytes <= buf.length) {
    const pageNumber = buf.readUInt32BE(offset);
    const dbSizePages = buf.readUInt32BE(offset + 4);
    if (
      buf.readUInt32BE(offset + 8) !== salt1 ||
      buf.readUInt32BE(offset + 12) !== salt2
    )
      break;
    if (pageNumber === 0) break;
    const first = walChecksum(
      buf.subarray(offset, offset + 8),
      bigEndian,
      state,
    );
    const frameChecksum = walChecksum(
      buf.subarray(offset + WAL_FRAME_HEADER_BYTES, offset + frameBytes),
      bigEndian,
      first,
    );
    if (
      frameChecksum[0] !== buf.readUInt32BE(offset + 16) ||
      frameChecksum[1] !== buf.readUInt32BE(offset + 20)
    )
      break;
    state = frameChecksum;
    if (pageNumber === 1) {
      latestPage1ChangeCounter = buf.readUInt32BE(
        offset + WAL_FRAME_HEADER_BYTES + DB_HEADER_CHANGE_COUNTER_OFFSET,
      );
    }
    if (dbSizePages > 0) lastCommitPageCount = dbSizePages;
    offset += frameBytes;
  }
  if (lastCommitPageCount === null && latestPage1ChangeCounter === null)
    return null;
  return { lastCommitPageCount, latestPage1ChangeCounter };
}

/** Inspect `dbPath` and its `-wal` sidecar WITHOUT opening the database.
 *  Returns a finding when the WAL is from an older generation of the main db
 *  and must not be replayed; null otherwise (no WAL, valid WAL, auto_vacuum
 *  db, or unreadable/untrusted header — fail-open). */
export function detectStaleWalGeneration(
  dbPath: string,
): StaleWalFinding | null {
  try {
    const main = readMainHeader(dbPath);
    if (main === null) return null;
    // auto_vacuum ON: a commit may legitimately shrink the page count.
    if (main.autoVacuum !== 0) return null;
    const walPath = `${dbPath}-wal`;
    const wal = scanWal(walPath, main.pageSize);
    if (wal === null) return null;
    const base = {
      walPath,
      mainPageCount: main.pageCount,
      mainChangeCounter: main.changeCounter,
      walCommitPageCount: wal.lastCommitPageCount,
      walPage1ChangeCounter: wal.latestPage1ChangeCounter,
    };
    // A page-1 frame whose change counter is older than the main db's
    // proves the WAL belongs to a previous generation, whatever its size.
    if (
      wal.latestPage1ChangeCounter !== null &&
      wal.latestPage1ChangeCounter < main.changeCounter
    ) {
      return { ...base, reason: "page1-older-generation" };
    }
    // No page-1 frame in the WAL (so not a VACUUM/rewrite), auto_vacuum
    // is OFF, yet the commit would shrink the database: a leftover WAL.
    if (
      wal.latestPage1ChangeCounter === null &&
      wal.lastCommitPageCount !== null &&
      wal.lastCommitPageCount < main.pageCount
    ) {
      return { ...base, reason: "commit-shrinks-db" };
    }
    return null;
  } catch {
    return null;
  }
}

/** Operator-facing one-line description of a stale-WAL finding (repair hint). */
export function describeStaleWal(
  finding: StaleWalFinding,
  dbPath: string,
): string {
  const wal =
    finding.reason === "page1-older-generation"
      ? `its page-1 image has change counter ${finding.walPage1ChangeCounter}, older than the main db's ${finding.mainChangeCounter}`
      : `its last commit shrinks the database to ${finding.walCommitPageCount} pages, below the main db's ${finding.mainPageCount} pages (auto_vacuum=0)`;
  return (
    `stale-generation WAL ${finding.walPath}: ${wal}. Refusing to apply it — the WAL belongs to an older index.db and replaying it corrupts the current file. ` +
    `Both files were left UNTOUCHED; back up ${dbPath}{,-wal,-shm}, move ${finding.walPath} aside by hand, then start again (#8617)`
  );
}
