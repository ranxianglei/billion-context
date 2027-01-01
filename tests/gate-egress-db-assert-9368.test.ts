import { test } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// #9368 e2e: the failure-detail lists in egress-db-assert.mjs used to be
// capped at 3–4 entries with NO marker — everything past the cap was
// silently dropped, so a red light showed "dangling=4" (a truncated count
// standing in for the real one on the mismatch line) and the operator could
// never see HOW MUCH was wrong or which items made the cut. Post-fix the
// detail cap is 20 and a truncated list ends with "(+N more)"; the COUNTS
// in the note are always the full totals; and record()'s note cap (was 220
// chars — it would have eaten the marker itself on a long list) is 4000.
//
// Three synthetic planes (raw SQL, precedent: tests/gate-egress-db-assert-
// 9361.test.ts), each driving ONE detail list past the cap:
//   - 25 dangling effectiveMessageIds → "dangling=25" + "(+5 more)",
//     20 items shown, item 21 NOT shown (display capped, count full). The
//     note also exceeds the old 220-char record cap, pinning that fix too.
//   - 25 live rids missing from state → "mismatch=25" (pre-fix the
//     collection cap made this under-report as 4) + "(+5 more)".
//   - 25 msgid mismatches (state msgid != flow msgid) → "mismatch=25" +
//     "(+5 more)", displayed entries capped at 20.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "gate", "egress-db-assert.mjs");
const SESSION = "s9368";
const T0 = 1760000000000;

// Mirrors src/storage/schema.ts (the columns the assert script reads).
const DDL = `
CREATE TABLE egress_flow (
    session_id TEXT NOT NULL,
    op_seq INTEGER NOT NULL,
    row_type TEXT NOT NULL CHECK (row_type IN ('I','D','U')),
    rid INTEGER,
    msgid TEXT,
    part_num INTEGER,
    type TEXT,
    direction TEXT,
    payload TEXT NOT NULL,
    bytes TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, op_seq)
);
CREATE TABLE egress_state (
    session_id TEXT NOT NULL,
    rid INTEGER NOT NULL,
    msgid TEXT NOT NULL,
    part_num INTEGER,
    pos INTEGER NOT NULL,
    op_seq INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL,
    type TEXT NOT NULL,
    direction TEXT NOT NULL,
    role TEXT,
    ts INTEGER,
    sys_in TEXT,
    payload TEXT,
    bytes TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, rid)
);
CREATE TABLE egress_block_flow (
    session_id TEXT NOT NULL,
    op_seq INTEGER NOT NULL,
    flow_op_seq INTEGER NOT NULL DEFAULT 0,
    row_type TEXT NOT NULL CHECK (row_type IN ('I','U','D')),
    block_id TEXT,
    payload TEXT NOT NULL,
    kstate_json TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, op_seq)
);
CREATE TABLE egress_block_state (
    session_id TEXT NOT NULL,
    block_id TEXT NOT NULL,
    pos INTEGER NOT NULL,
    op_seq INTEGER NOT NULL,
    flow_op_seq INTEGER NOT NULL DEFAULT 0,
    payload TEXT NOT NULL,
    kstate_json TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, block_id)
);
CREATE TABLE egress_usage (
    session_id TEXT NOT NULL,
    op_seq INTEGER NOT NULL,
    row_type TEXT NOT NULL CHECK (row_type IN ('S','F','M')),
    at INTEGER NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, op_seq)
);
`;

type FlowSpec = { op: number; rowType: "I" | "D"; rid: number | null; msgid: string | null; direction: string | null; payload: Record<string, unknown> };
type BlockSpec = { op: number; flowOp: number; rowType: "I" | "U"; blockId: string; payload: Record<string, unknown> };
type StateSpec = { rid: number; msgid: string; pos: number; op: number; direction: string; role: string };

function buildDb(file: string, flow: FlowSpec[], blocks: BlockSpec[], finalState: StateSpec[]) {
  const db = new DatabaseSync(file);
  db.exec(DDL);
  const insFlow = db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  for (const f of flow) {
    const isD = f.rowType === "D";
    insFlow.run(SESSION, f.op, f.rowType, f.rid, f.msgid, null, isD ? null : "text", f.direction, JSON.stringify(f.payload), f.msgid ? JSON.stringify({ id: f.msgid, contentType: "text" }) : null, T0 + f.op);
  }
  const insBFlow = db.prepare("INSERT INTO egress_block_flow (session_id, op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at) VALUES (?,?,?,?,?,?,?,?)");
  for (const b of blocks) insBFlow.run(SESSION, b.op, b.flowOp, b.rowType, b.blockId, JSON.stringify(b.payload), null, T0 + b.op);
  const last = new Map<string, BlockSpec>();
  for (const b of blocks) last.set(b.blockId, b);
  const insBState = db.prepare("INSERT INTO egress_block_state (session_id, block_id, pos, op_seq, flow_op_seq, payload, kstate_json, created_at) VALUES (?,?,?,?,?,?,?,?)");
  let pos = 0;
  for (const [blockId, b] of last) insBState.run(SESSION, blockId, pos++, b.op, b.flowOp, JSON.stringify(b.payload), null, T0 + b.op);
  const insUsage = db.prepare("INSERT INTO egress_usage (session_id, op_seq, row_type, at, payload, created_at) VALUES (?,?,?,?,?,?)");
  blocks.filter((b) => b.rowType === "I").forEach((b, i) => insUsage.run(SESSION, i + 1, "F", T0 + (i + 1), JSON.stringify({ bid: b.blockId }), T0 + (i + 1)));
  const insState = db.prepare("INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  for (const s of finalState) {
    insState.run(SESSION, s.rid, s.msgid, null, s.pos, s.op, 10, "text", s.direction, s.role, T0, null, null, JSON.stringify({ id: s.msgid, contentType: "text" }), T0);
  }
  db.close();
}

function runAssert(dbPath: string, minFolds: number) {
  const res = spawnSync(process.execPath, [SCRIPT, dbPath, "--min-folds", String(minFolds)], { encoding: "utf8", timeout: 60000 });
  assert.equal(res.error, undefined, `spawn failed: ${res.error}`);
  return { status: res.status as number | null, output: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

const lineOf = (output: string, needle: string) => output.split("\n").find((l) => l.includes(needle));

// 25 plain I rows (rid/msgid 1..25), dense ops 1..25.
const FLOW_25: FlowSpec[] = Array.from({ length: 25 }, (_, i) => ({
  op: i + 1,
  rowType: "I" as const,
  rid: i + 1,
  msgid: `m${i + 1}`,
  direction: "req",
  payload: { after: i === 0 ? null : i },
}));

// Long ids so the 20-item display list blows past the OLD 220-char record
// note cap — pins the record() cap fix as well as the display cap.
const danglingId = (n: number) => `dangling-coverage-reference-id-${String(n).padStart(2, "0")}`;

test("#9368: 25 dangling effectiveMessageIds — full count, 20 shown, (+5 more) marker survives the record() cap", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate9368-dangling-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  // One fold b1: coveredRanges join real flow rids 1..3 (that assertion
  // stays green); 25 effectiveMessageIds resolve to nothing. The block is
  // retired by a D batch at op 4 so the fold-coverage assertion is not the
  // red light under test.
  const flow: FlowSpec[] = [
    ...FLOW_25.slice(0, 3),
    { op: 4, rowType: "D", rid: null, msgid: null, direction: null, payload: { start: 1, end: 3 } },
  ];
  const blocks: BlockSpec[] = [
    {
      op: 1, flowOp: 4, rowType: "I", blockId: "b1",
      payload: {
        coveredRanges: [{ start: 1, end: 3 }],
        effectiveMessageIds: Array.from({ length: 25 }, (_, i) => danglingId(i + 1)),
        summaryText: "fold b1: compressed 3 references",
        full: "full transcript text b1",
        active: true,
      },
    },
  ];
  // Live view after the D: rids 4..25 remain — matches state exactly, so
  // the replay assertion is not the red light under test either.
  const finalState: StateSpec[] = FLOW_25.slice(3).map((f, i) => ({
    rid: f.rid as number, msgid: f.msgid as string, pos: i, op: f.op, direction: "req", role: "user",
  }));
  buildDb(dbPath, flow, blocks, finalState);
  const { status, output } = runAssert(dbPath, 1);
  assert.equal(status, 1, `expected exit 1 (red light), got ${status}\n${output}`);
  const line = lineOf(output, "block effectiveMessageIds all resolve");
  assert.ok(line, `dangling-ids assertion line missing:\n${output}`);
  assert.ok(line.startsWith("FAIL"), `expected FAIL, got:\n${line}`);
  // The count is the FULL total, not the capped list length (pre-fix the
  // collection cap stood in for it: "dangling=4").
  assert.match(line, /dangling=25/);
  assert.match(line, /checked=25/);
  // The list shows at most DETAIL_CAP=20 entries and ends with the marker.
  assert.match(line, /\(\+5 more\)/);
  assert.ok(line.includes(danglingId(20)), `item 20 must be displayed:\n${line}`);
  assert.ok(!line.includes(danglingId(21)), `item 21 must NOT be displayed (display cap 20):\n${line}`);
  // The marker itself survived record()'s note cap (note length > 220).
  assert.ok(line.length > 220, `note should exceed the old 220-char cap (pinning the record() fix), length=${line.length}`);
});

test("#9368: 25 live rids missing from state — mismatch count is FULL (pre-fix under-reported as 4), (+5 more) marker", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate9368-missing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  // 25 live rows, ZERO state rows: every live rid is "missing from state".
  // Pre-fix the mism collection was capped at 4, so the note read
  // "mismatch=4" — a truncated count standing in for the real total.
  buildDb(dbPath, FLOW_25, [], []);
  const { status, output } = runAssert(dbPath, 1);
  assert.equal(status, 1, `expected exit 1 (red light), got ${status}\n${output}`);
  const line = lineOf(output, "egress_state == egress_flow replay");
  assert.ok(line, `replay assertion line missing:\n${output}`);
  assert.ok(line.startsWith("FAIL"), `expected FAIL, got:\n${line}`);
  assert.match(line, /mismatch=25/);
  assert.match(line, /extra=0/);
  assert.match(line, /\(\+5 more\)/);
  assert.ok(line.includes("live rid 20 missing from state"), `item 20 must be displayed:\n${line}`);
  assert.ok(!line.includes("live rid 21 missing from state"), `item 21 must NOT be displayed (display cap 20):\n${line}`);
});

test("#9368: 25 msgid mismatches (state != flow) — full count + marker, display capped at 20", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate9368-msgid-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  // 25 state rows with wrong msgids: every replayed row mismatches.
  const finalState: StateSpec[] = FLOW_25.map((f) => ({
    rid: f.rid as number, msgid: `wrong-${f.rid}`, pos: (f.rid as number) - 1, op: f.op, direction: "req", role: "user",
  }));
  buildDb(dbPath, FLOW_25, [], finalState);
  const { status, output } = runAssert(dbPath, 1);
  assert.equal(status, 1, `expected exit 1 (red light), got ${status}\n${output}`);
  const line = lineOf(output, "egress_state == egress_flow replay");
  assert.ok(line, `replay assertion line missing:\n${output}`);
  assert.ok(line.startsWith("FAIL"), `expected FAIL, got:\n${line}`);
  assert.match(line, /mismatch=25/);
  assert.match(line, /\(\+5 more\)/);
  assert.ok(line.includes("rid 1 msgid wrong-1 != flow m1"), `item 1 must be displayed:\n${line}`);
  assert.ok(!line.includes("rid 21 msgid wrong-21"), `item 21 must NOT be displayed (display cap 20):\n${line}`);
});
