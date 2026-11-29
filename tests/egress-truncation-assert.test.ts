// Per-truncation egress DB assertions (scripts/gate/egress-truncation-assert.mjs)
// — the real-model gate asserts the OP LOG at every truncation (fold /
// restart / steady), not just the bili.log lines (owner ruling 2026-11-29,
// id-envelope rewrite). These unit tests exercise every branch with a
// scratch sqlite db — no model, no network, CI-safe.
//
// Layout model matches the REAL gate (2026-11-29 first run): ONE flat db,
// MANY pfa sessions, op_seq per session; a fold/restart FORKS to a new
// session whose flow re-emits the inherited rows (rids continue from the
// parent's max), re-stamping only the tag time attribute + the ts field.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");
const { findEgressDb, snapshot, activeSession, assertTruncation } = require("../scripts/gate/egress-truncation-assert.mjs");

const DDL = `
CREATE TABLE egress_state (
  session_id TEXT NOT NULL,
  rid INTEGER NOT NULL,
  msgid TEXT NOT NULL,
  pos INTEGER NOT NULL,
  tokens INTEGER NOT NULL,
  type TEXT NOT NULL,
  role TEXT,
  ts INTEGER,
  sys_in INTEGER,
  bytes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, rid)
);
CREATE TABLE egress_flow (
  session_id TEXT NOT NULL,
  op_seq INTEGER NOT NULL,
  row_type TEXT NOT NULL CHECK (row_type IN ('I','D','U')),
  rid INTEGER,
  msgid TEXT,
  part_id TEXT,
  payload TEXT NOT NULL,
  bytes TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, op_seq)
);
`;

type Db = { prepare: (sql: string) => any; exec: (sql: string) => void; close: () => void };

function mkDb(): { root: string; dbFile: string; db: Db } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-gate-assert-"));
  const dbFile = path.join(dir, "index.db");
  const db = new DatabaseSync(dbFile) as unknown as Db;
  db.exec(DDL);
  return { root: dir, dbFile, db };
}

function ins(db: Db, sid: string, opSeq: number, row: { type: "I" | "D" | "U"; rid?: number; msgid?: string; payload: Record<string, unknown>; state?: { bytes?: string; tokens?: number; pos?: number; role?: string } }) {
  if (row.type === "I") {
    db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_id, payload, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?)" )
      .run(sid, opSeq, "I", row.rid ?? null, row.msgid ?? null, null, JSON.stringify(row.payload), row.state?.bytes ?? null, Date.now());
    db.prepare("INSERT INTO egress_state (session_id, rid, msgid, pos, tokens, type, role, ts, sys_in, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(sid, row.rid, row.msgid ?? null, row.state?.pos ?? 0, row.state?.tokens ?? 1, String(row.payload.type ?? "text"), row.state?.role ?? null, null, null, row.state?.bytes ?? row.msgid ?? "", Date.now());
  } else if (row.type === "D") {
    db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_id, payload, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(sid, opSeq, "D", null, null, null, JSON.stringify(row.payload), null, Date.now());
    db.prepare("DELETE FROM egress_state WHERE session_id=? AND rid BETWEEN ? AND ?").run(sid, Number(row.payload.start), Number(row.payload.end));
  } else {
    db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_id, payload, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(sid, opSeq, "U", row.rid ?? null, row.msgid ?? null, null, JSON.stringify(row.payload), row.state?.bytes ?? null, Date.now());
    db.prepare("UPDATE egress_state SET bytes=? WHERE session_id=? AND rid=?").run(row.state?.bytes ?? "", sid, row.rid);
  }
}

/** Seed one session: system row (rid 1) + n content rows (rid 2..n+1).
 * `stamped` controls whether content rows carry native ids (u1..) or the
 * h_ placeholder baseline. Returns { db, sid, dbFile, rows, maxRid }. */
function seed(db: Db, dbFile: string, sid: string, n: number, stamped = true) {
  const now = Date.now();
  let op = 0;
  ins(db, sid, ++op, { type: "I", rid: 1, msgid: "egress-system", payload: { after: null, tokens: 50, type: "system", role: "system" }, state: { bytes: "system-row", pos: 0, tokens: 50, role: "system" } });
  for (let i = 1; i <= n; i++) {
    const msgid = stamped ? `u${i}` : `h_${i.toString(16).padStart(8, "0")}`;
    ins(db, sid, ++op, { type: "I", rid: i + 1, msgid, payload: { after: i, tokens: 10, type: "text", role: "user" }, state: { bytes: `bytes-${i}`, pos: i, tokens: 10, role: "user" } });
  }
  return { db, sid, dbFile, maxRid: n + 1 };
}

test("findEgressDb: flat db with egress tables is found; none/null otherwise", () => {
  const { root, db } = mkDb();
  seed(db, path.join(root, "index.db"), "s1", 1);
  db.close();
  const found = findEgressDb(root);
  assert.ok(found, "flat egress db must be found");
  assert.equal(found.sessionId, "flat");
  // a dir without any db
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-gate-assert-"));
  assert.equal(findEgressDb(empty), null);
  assert.equal(findEgressDb(path.join(empty, "nope")), null);
});

test("snapshot: active session = the one with the most flow rows", () => {
  const { root, db, dbFile } = mkDb();
  seed(db, dbFile, "old", 2);
  seed(db, dbFile, "live", 5);
  db.close();
  assert.equal(activeSession(dbFile), "live");
  const s = snapshot(root);
  assert.ok(s);
  assert.equal(s.sessionId, "live");
  assert.equal(s.maxRid, 6);
  assert.equal(s.stamped, true);
});

test("fold (same session): healthy delta (D range pre-existing, I above max, no U on survivors) passes", () => {
  const { root, db, dbFile } = mkDb();
  seed(db, dbFile, "s1", 5); // rids 1..6
  const before = snapshot(root)!;
  assert.equal(before.flowMaxSeq, 6);
  ins(db, "s1", 7, { type: "D", payload: { start: 2, end: 5 } });
  ins(db, "s1", 8, { type: "I", rid: 7, msgid: "blk", payload: { after: 6, tokens: 30, type: "summary", role: "assistant" }, state: { bytes: "block", pos: 1, tokens: 30, role: "assistant" } });
  db.close();
  const r = assertTruncation({ kind: "fold", before, after: snapshot(root)! });
  assert.equal(r.pass, true, r.evidence);
});

test("fold (same session): U on a SURVIVOR row (tag churn outside the fold) fails", () => {
  const { root, db, dbFile } = mkDb();
  seed(db, dbFile, "s1", 5);
  const before = snapshot(root)!;
  ins(db, "s1", 7, { type: "D", payload: { start: 2, end: 5 } });
  ins(db, "s1", 8, { type: "I", rid: 7, msgid: "blk", payload: { after: 6, tokens: 30, type: "summary", role: "assistant" }, state: { bytes: "block", pos: 1, tokens: 30, role: "assistant" } });
  ins(db, "s1", 9, { type: "U", rid: 6, msgid: "u5", payload: { role: "user" }, state: { bytes: "re-rendered" } }); // survivor rid 6
  db.close();
  const r = assertTruncation({ kind: "fold", before, after: snapshot(root)! });
  assert.equal(r.pass, false, r.evidence);
  assert.match(r.evidence, /U op\(s\) OUTSIDE the retired region/);
});

test("restart (fork): re-emitted inheritance (clock re-stamped only) passes; identity churn fails", () => {
  const { root, db, dbFile } = mkDb();
  // Real-run byte shape: the core-element JSON carries the render tag whose
  // time="first-seen" attribute (and the trailing ts field) get re-stamped on
  // the fork. Model that exactly: parent rows at 17:00, child at 17:05.
  const tagged = (id: string, m: string, time: string, ts: number) =>
    JSON.stringify({ id, role: "user", text: `<acp tokens="2" type="text" time="${time}">${m}</acp>\nhi`, ts });
  const insSide = (sid: string, time: string, ts: number) => {
    ins(db, sid, 1, { type: "I", rid: 1, msgid: "egress-system", payload: { after: null, tokens: 50, type: "system", role: "system" }, state: { bytes: `system-row ${time}`, pos: 0, tokens: 50, role: "system" } });
    for (let i = 1; i <= 4; i++) {
      ins(db, sid, i + 1, { type: "I", rid: i + 1, msgid: `u${i}`, payload: { after: i, tokens: 10, type: "text", role: "user" }, state: { bytes: tagged(`u${i}`, `m0000${i}`, time, ts), pos: i, tokens: 10, role: "user" } });
    }
  };
  insSide("pfa-parent", "2026-11-29 17:00:00", 1795942800000);
  const before = snapshot(root)!;
  // the fork re-emits the inherited rows — same ids/m-codes/tokens/text, new
  // clocks — plus one genuinely new growth row.
  insSide("pfa-child", "2026-11-29 17:05:00", 1795943100000);
  ins(db, "pfa-child", 6, { type: "I", rid: 6, msgid: "u5", payload: { after: 5, tokens: 10, type: "text", role: "user" }, state: { bytes: tagged("u5", "m00006", "2026-11-29 17:05:00", 1795943100000), pos: 5, tokens: 10, role: "user" } });
  db.close();
  const r = assertTruncation({ kind: "restart", before, after: snapshot(root)! });
  assert.equal(r.pass, true, r.evidence);
  assert.match(r.evidence, /fork from pfa-parent/);
  assert.match(r.evidence, /growth rows 1/);
});

test("restart (fork): an inherited row whose TEXT changed (true churn) fails", () => {
  const { root, db, dbFile } = mkDb();
  seed(db, dbFile, "pfa-parent", 3);
  const before = snapshot(root)!;
  ins(db, "pfa-child", 1, { type: "I", rid: 1, msgid: "egress-system", payload: { after: null, tokens: 50, type: "system", role: "system" }, state: { bytes: "system-row", pos: 0, tokens: 50, role: "system" } });
  ins(db, "pfa-child", 2, { type: "I", rid: 2, msgid: "u1", payload: { after: 1, tokens: 10, type: "text", role: "user" }, state: { bytes: "TAMPERED-text", pos: 1, tokens: 10, role: "user" } });
  ins(db, "pfa-child", 3, { type: "I", rid: 3, msgid: "u2", payload: { after: 2, tokens: 10, type: "text", role: "user" }, state: { bytes: "bytes-2", pos: 2, tokens: 10, role: "user" } });
  ins(db, "pfa-child", 4, { type: "I", rid: 4, msgid: "u3", payload: { after: 3, tokens: 10, type: "text", role: "user" }, state: { bytes: "bytes-3", pos: 3, tokens: 10, role: "user" } });
  db.close();
  const r = assertTruncation({ kind: "restart", before, after: snapshot(root)! });
  assert.equal(r.pass, false, r.evidence);
  assert.match(r.evidence, /RE-RENDERED across the fork/);
});

test("restart (same session): zero D + numbering continues passes; any D fails", () => {
  const { root, db, dbFile } = mkDb();
  seed(db, dbFile, "s1", 4);
  const before = snapshot(root)!;
  ins(db, "s1", before.flowMaxSeq + 1, { type: "I", rid: 6, msgid: "u5", payload: { after: 5, tokens: 10, type: "text", role: "user" }, state: { bytes: "post-restart", pos: 5, tokens: 10, role: "user" } });
  db.close();
  const ok = assertTruncation({ kind: "restart", before, after: snapshot(root)! });
  assert.equal(ok.pass, true, ok.evidence);
  assert.match(ok.evidence, /maxRid 5 -> 6/);

  const b = mkDb();
  seed(b.db, b.dbFile, "s1", 4);
  const before2 = snapshot(b.root)!;
  b.db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_id, payload, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("s1", before2.flowMaxSeq + 1, "D", null, null, null, JSON.stringify({ start: 1, end: 4 }), null, Date.now());
  b.db.prepare("DELETE FROM egress_state WHERE session_id='s1' AND rid BETWEEN 1 AND 4").run();
  b.db.close();
  const bad = assertTruncation({ kind: "restart", before: before2, after: snapshot(b.root)! });
  assert.equal(bad.pass, false, bad.evidence);
  assert.match(bad.evidence, /D ops after a plain restart/);
});

test("numbering must keep auto-incrementing: new I below/equal the max rid fails", () => {
  const { root, db, dbFile } = mkDb();
  seed(db, dbFile, "s1", 4); // max rid 5
  const before = snapshot(root)!;
  // the allocator reuse shape: rid 3 gets RETIRED, then a new I re-issues
  // it (state PK (session_id, rid) allows the insert once the old row is
  // gone — that is exactly what the assertion must catch).
  ins(db, "s1", before.flowMaxSeq + 1, { type: "D", payload: { start: 3, end: 3 } });
  ins(db, "s1", before.flowMaxSeq + 2, { type: "I", rid: 3, msgid: "dup", payload: { after: 2, tokens: 1, type: "text", role: "user" }, state: { bytes: "x", pos: 3, tokens: 1, role: "user" } });
  db.close();
  const r = assertTruncation({ kind: "restartFold", before, after: snapshot(root)! });
  assert.equal(r.pass, false, r.evidence);
  assert.match(r.evidence, /numbering must keep auto-incrementing/);
});

test("P1: stamped session — new placeholder row fails; unstamped h_ baseline passes", () => {
  // stamped session, fork with a placeholder growth row -> FAIL
  const a = mkDb();
  seed(a.db, a.dbFile, "pfa-parent", 2, true);
  const beforeA = snapshot(a.root)!;
  ins(a.db, "pfa-child", 1, { type: "I", rid: 1, msgid: "egress-system", payload: { after: null, tokens: 50, type: "system", role: "system" }, state: { bytes: "system-row", pos: 0, tokens: 50, role: "system" } });
  ins(a.db, "pfa-child", 2, { type: "I", rid: 2, msgid: "u1", payload: { after: 1, tokens: 10, type: "text", role: "user" }, state: { bytes: "bytes-1", pos: 1, tokens: 10, role: "user" } });
  ins(a.db, "pfa-child", 3, { type: "I", rid: 3, msgid: "u2", payload: { after: 2, tokens: 10, type: "text", role: "user" }, state: { bytes: "bytes-2", pos: 2, tokens: 10, role: "user" } });
  ins(a.db, "pfa-child", 4, { type: "I", rid: 4, msgid: "h_deadbeef", payload: { after: 3, tokens: 10, type: "text", role: "user" }, state: { bytes: "incident", pos: 3, tokens: 10, role: "user" } });
  a.db.close();
  const fail = assertTruncation({ kind: "restart", before: beforeA, after: snapshot(a.root)! });
  assert.equal(fail.pass, false, fail.evidence);
  assert.match(fail.evidence, /P1 violated/);

  // unstamped session (the gate's dsh headless shape: everything h_) -> PASS,
  // P1 explicitly n/a in the evidence
  const b = mkDb();
  seed(b.db, b.dbFile, "pfa-unstamped", 3, false);
  const beforeB = snapshot(b.root)!;
  assert.equal(beforeB.stamped, false);
  ins(b.db, "pfa-unstamped", beforeB.flowMaxSeq + 1, { type: "I", rid: 5, msgid: "h_cafe0001", payload: { after: 4, tokens: 10, type: "text", role: "user" }, state: { bytes: "next", pos: 4, tokens: 10, role: "user" } });
  b.db.close();
  const ok = assertTruncation({ kind: "restart", before: beforeB, after: snapshot(b.root)! });
  assert.equal(ok.pass, true, ok.evidence);
  assert.match(ok.evidence, /unstamped session — h_ baseline by design, P1 n\/a/);
});

test("steady: any flow op after the watermark fails; none passes", () => {
  const { root, db, dbFile } = mkDb();
  seed(db, dbFile, "s1", 3);
  const before = snapshot(root)!;
  const clean = assertTruncation({ kind: "steady", before, after: snapshot(root)! });
  assert.equal(clean.pass, true, clean.evidence);
  ins(db, "s1", before.flowMaxSeq + 1, { type: "U", rid: 2, msgid: "u1", payload: { role: "user" }, state: { bytes: "y" } });
  db.close();
  const churn = assertTruncation({ kind: "steady", before, after: snapshot(root)! });
  assert.equal(churn.pass, false, churn.evidence);
  assert.match(churn.evidence, /zero churn expected/);
});

test("gapless log: a torn write (row count != max op_seq) fails", () => {
  const { root, db, dbFile } = mkDb();
  seed(db, dbFile, "s1", 3); // ops 1..4
  const before = snapshot(root)!;
  ins(db, "s1", 9, { type: "I", rid: 5, msgid: "u4", payload: { after: 4, tokens: 1, type: "text", role: "user" }, state: { bytes: "z", pos: 4, tokens: 1, role: "user" } }); // gap: 5..8 missing
  db.close();
  const r = assertTruncation({ kind: "restart", before, after: snapshot(root)! });
  assert.equal(r.pass, false, r.evidence);
  assert.match(r.evidence, /op-log gap/);
});
