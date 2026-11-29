// Per-truncation egress DB assertions (scripts/gate/egress-truncation-assert.mjs)
// — the real-model gate asserts the OP LOG at every truncation (fold /
// restart / steady), not just the bili.log lines (owner ruling 2026-11-29,
// id-envelope rewrite). These unit tests exercise every branch with a
// scratch sqlite db — no model, no network, CI-safe.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { findEgressDb, egressFacts, assertTruncation } = require("../scripts/gate/egress-truncation-assert.mjs");

// The egress tables carry a session_id column but the gate's db is
// per-session (one index.db per session dir), so the seed omits it.
const DDL = `
CREATE TABLE egress_state (
  session_id TEXT NOT NULL DEFAULT 'g',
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
  session_id TEXT NOT NULL DEFAULT 'g',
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
type Extra = { rid?: number; msgid?: string; bytes?: string; payload?: Record<string, unknown> };

function mkSessionDir() : { root: string; db: Db } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-gate-assert-"));
  const root = path.join(dir, "sessions");
  fs.mkdirSync(path.join(root, "sess1"), { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(root, "sess1", "index.db"));
  db.exec(DDL);
  return { root, db };
}

/** Seed a healthy base: system + `n` content rows, rids 1..n+1, ops 1..n+1. */
function seedBase(db: Db, n: number, prefix = "u") {
  const now = Date.now();
  const sys = { rid: 1, msgid: "egress-system", tokens: 50, type: "system", bytes: "sys", pos: 0 };
  const insS = db.prepare(
    "INSERT INTO egress_state (session_id, rid, msgid, pos, tokens, type, role, ts, sys_in, bytes, created_at) VALUES ('g',?,?,?,?,?,?,?,?,?,?)"
  );
  const insF = db.prepare(
    "INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_id, payload, bytes, created_at) VALUES ('g',?,?,?,?,?,?,?,?)"
  );
  const rows = [sys];
  insS.run(sys.rid, sys.msgid, sys.pos, sys.tokens, sys.type, null, null, null, sys.bytes, now);
  insF.run(1, "I", sys.rid, sys.msgid, null, JSON.stringify({ after: null, tokens: sys.tokens, type: "system", role: "system", ts: 0 }), null, now);
  let pos = 1;
  for (let i = 1; i <= n; i++) {
    const row = { rid: i + 1, msgid: `${prefix}${i}`, tokens: 10, type: "text", bytes: `bytes-${i}`, pos: pos++ };
    rows.push(row);
    insS.run(row.rid, row.msgid, row.pos, row.tokens, row.type, "user", i, null, row.bytes, now);
    insF.run(i + 1, "I", row.rid, row.msgid, null, JSON.stringify({ after: i, tokens: row.tokens, type: "text", role: "user", ts: i }), null, now);
  }
  return rows;
}

/** Apply a flow op to the materialized state (the production invariant the
 * asserts rely on: state == replay(flow)). */
function applyOp(db: Db, type: string, extra: Extra) {
  if (type === "I") {
    const pos = db.prepare("SELECT COALESCE(MAX(pos), -1) + 1 p FROM egress_state").get().p;
    // A reused rid cannot be materialized (PK collision) — that is exactly
    // the corruption the production replay refuses before writing; the
    // negative tests plant such an op in the FLOW and assert on it.
    try {
      db.prepare("INSERT INTO egress_state (session_id, rid, msgid, pos, tokens, type, role, ts, sys_in, bytes, created_at) VALUES ('g',?,?,?,?,?,?,?,?,?,?)")
        .run(extra.rid, extra.msgid, pos, (extra.payload && extra.payload.tokens) ?? 1, (extra.payload && extra.payload.type) ?? "text", (extra.payload && extra.payload.role) ?? null, (extra.payload && extra.payload.ts) ?? null, null, extra.bytes ?? "", Date.now());
    } catch {
      /* PK collision — flow-only corruption, left for the asserts */
    }
  } else if (type === "D") {
    db.prepare("DELETE FROM egress_state WHERE rid BETWEEN ? AND ?").run((extra.payload as any).start, (extra.payload as any).end);
  } else if (type === "U") {
    db.prepare("UPDATE egress_state SET bytes = ?, msgid = ? WHERE rid = ?").run(extra.bytes ?? "", extra.msgid ?? "keep", extra.rid);
  }
}

function appendOp(db: Db, opSeq: number, type: string, extra: Extra) {
  const { DatabaseSync } = require("node:sqlite");
  db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_id, payload, bytes, created_at) VALUES ('g',?,?,?,?,?,?,?,?)")
    .run(opSeq, type, extra.rid ?? null, extra.msgid ?? null, null, JSON.stringify(extra.payload ?? {}), extra.bytes ?? null, Date.now());
  applyOp(db, type, extra);
}

test("findEgressDb / egressFacts: newest per-session db, null when plane off", () => {
  const { root, db } = mkSessionDir();
  seedBase(db, 3);
  db.close();
  // a newer sibling WITHOUT egress tables (plane off) must not shadow
  fs.mkdirSync(path.join(root, "sess2"), { recursive: true });
  const db2 = new (require("node:sqlite").DatabaseSync)(path.join(root, "sess2", "index.db"));
  db2.exec("CREATE TABLE sessions (session_id TEXT)");
  db2.close();
  const found = findEgressDb(root);
  assert.ok(found, "the older session's egress db must be found");
  assert.equal(found.sessionId, "sess1", "the plane-off sibling must not shadow the egress session");
});

test("fold: healthy delta (D range pre-existing, I above max, no U on survivors) passes", () => {
  const { root, db } = mkSessionDir();
  seedBase(db, 5); // rids 1..6
  const before = egressFacts(path.join(root, "sess1", "index.db"));
  assert.equal(before.maxRid, 6);
  const maxSeq = before.flowMaxSeq;
  // the fold retires corpus rows 2..5 and appends the summary block row
  appendOp(db, maxSeq + 1, "D", { payload: { start: 2, end: 5 } });
  appendOp(db, maxSeq + 2, "I", { rid: 7, msgid: "blk", bytes: "block", payload: { after: 6, tokens: 30, type: "summary", role: "assistant", ts: 9 } });
  db.close();
  const found = findEgressDb(root);
  assert.ok(found && found.sessionId === "sess1");
  const r = assertTruncation({ kind: "fold", before, after: egressFacts(found.dbFile), dbAfter: found.dbFile });
  assert.equal(r.pass, true, r.evidence);
});

test("fold: U on a SURVIVOR row (tag churn outside the fold) fails", () => {
  const { root, db } = mkSessionDir();
  seedBase(db, 5);
  const before = egressFacts(path.join(root, "sess1", "index.db"));
  const maxSeq = before.flowMaxSeq;
  appendOp(db, maxSeq + 1, "D", { payload: { start: 2, end: 5 } });
  appendOp(db, maxSeq + 2, "I", { rid: 7, msgid: "blk", bytes: "block", payload: { after: 6, tokens: 30, type: "summary", role: "assistant", ts: 9 } });
  appendOp(db, maxSeq + 3, "U", { rid: 6, msgid: "u5", bytes: "re-rendered", payload: { role: "user" } }); // survivor rid 6 (same id, new bytes)
  db.close();
  const found = findEgressDb(root);
  const r = assertTruncation({ kind: "fold", before, after: egressFacts(found.dbFile), dbAfter: found.dbFile });
  assert.equal(r.pass, false, r.evidence);
  assert.match(r.evidence, /U op\(s\) OUTSIDE the fold region/);
});

test("restart: zero D + numbering continues ⇒ pass; any D ⇒ fail", () => {
  const { root, db } = mkSessionDir();
  seedBase(db, 4);
  const before = egressFacts(path.join(root, "sess1", "index.db"));
  const maxSeq = before.flowMaxSeq;
  appendOp(db, maxSeq + 1, "I", { rid: 6, msgid: "u5", bytes: "post-restart", payload: { after: 5, tokens: 10, type: "text", role: "user", ts: 5 } });
  db.close();
  const found = findEgressDb(root);
  const ok = assertTruncation({ kind: "restart", before, after: egressFacts(found.dbFile), dbAfter: found.dbFile });
  assert.equal(ok.pass, true, ok.evidence);
  assert.match(ok.evidence, /maxRid 5 -> 6/);

  // a fresh session dir for the D case
  const b = mkSessionDir();
  seedBase(b.db, 4);
  const before2 = egressFacts(path.join(b.root, "sess1", "index.db"));
  appendOp(b.db, before2.flowMaxSeq + 1, "D", { payload: { start: 1, end: 4 } });
  b.db.close();
  const f2 = findEgressDb(b.root);
  const bad = assertTruncation({ kind: "restart", before: before2, after: egressFacts(f2.dbFile), dbAfter: f2.dbFile });
  assert.equal(bad.pass, false, bad.evidence);
  assert.match(bad.evidence, /D ops after a plain restart/);
});

test("numbering must keep auto-incrementing: new I below/equal the max rid fails", () => {
  const { root, db } = mkSessionDir();
  seedBase(db, 4); // max rid 5
  const before = egressFacts(path.join(root, "sess1", "index.db"));
  appendOp(db, before.flowMaxSeq + 1, "I", { rid: 3, msgid: "dup", bytes: "x", payload: { after: 2, tokens: 1, type: "text", role: "user", ts: 2 } });
  db.close();
  const found = findEgressDb(root);
  const r = assertTruncation({ kind: "restart", before, after: egressFacts(found.dbFile), dbAfter: found.dbFile });
  assert.equal(r.pass, false, r.evidence);
  assert.match(r.evidence, /numbering must keep auto-incrementing/);
});

test("P1: a placeholder id in the live state fails every kind", () => {
  const { root, db } = mkSessionDir();
  seedBase(db, 3);
  const before = egressFacts(path.join(root, "sess1", "index.db"));
  // simulate the incident: the live state carries a content-hash id
  db.prepare("UPDATE egress_state SET msgid='h_deadbeef' WHERE rid=2").run();
  db.close();
  const found = findEgressDb(root);
  const r = assertTruncation({ kind: "steady", before, after: egressFacts(found.dbFile), dbAfter: found.dbFile });
  assert.equal(r.pass, false, r.evidence);
  assert.match(r.evidence, /P1 violated/);
});

test("steady: any flow op after the watermark fails; none passes", () => {
  const { root, db } = mkSessionDir();
  seedBase(db, 3);
  const dbFile = path.join(root, "sess1", "index.db");
  const facts = egressFacts(dbFile);
  const clean = assertTruncation({ kind: "steady", before: facts, after: egressFacts(dbFile), dbAfter: dbFile });
  assert.equal(clean.pass, true, clean.evidence);
  appendOp(db, facts.flowMaxSeq + 1, "U", { rid: 2, msgid: "u1", bytes: "y", payload: { role: "user" } });
  const churn = assertTruncation({ kind: "steady", before: facts, after: egressFacts(dbFile), dbAfter: dbFile });
  assert.equal(churn.pass, false, churn.evidence);
  assert.match(churn.evidence, /zero churn expected/);
  db.close();
});

test("gapless log: a torn write (row count != max op_seq) fails", () => {
  const { root, db } = mkSessionDir();
  seedBase(db, 3); // ops 1..4
  const before = egressFacts(path.join(root, "sess1", "index.db"));
  appendOp(db, 9, "I", { rid: 5, msgid: "u4", bytes: "z", payload: { after: 4, tokens: 1, type: "text", role: "user", ts: 4 } }); // gap: 5..8 missing
  db.close();
  const found = findEgressDb(root);
  const r = assertTruncation({ kind: "restart", before, after: egressFacts(found.dbFile), dbAfter: found.dbFile });
  assert.equal(r.pass, false, r.evidence);
  assert.match(r.evidence, /op-log gap/);
});
