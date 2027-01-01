import { test } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// #9327 e2e: the fold-coverage assertion ([5] "each D batch stays within its
// fold target or is a designed retirement") must NOT go false-red when a
// block is distilled/recompressed — effectiveMessageIds (summary references)
// grow while coveredRanges stays the birth fact (#8242 carried blocks).
// Builds two synthetic index.db planes with raw SQL (precedent:
// tests/egress-state.test.ts) and runs scripts/gate/egress-db-assert.mjs:
//   - main DB: 5 folds + 2 distill U rows. After the fix every assertion
//     passes; before the fix [5] failed with "block group flow_op_seq 9/17:
//     no D batch" — the permanent false red from issue #9327.
//   - control DB: main + block b6 born with coverage [{15,16}] at flow op 21
//     and NO D batch ever retiring those rids (#8152 shape). [5] must STILL
//     fail there, with the unbooked group as the ONLY red — the fix removes
//     the false class, it must not dull the assertion.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "gate", "egress-db-assert.mjs");
const SESSION = "s9327";
const T0 = 1760000000000;

// Mirrors src/storage/schema.ts (the columns the assert script reads, with
// the NOT NULL constraints; IF NOT EXISTS dropped for clean temp files).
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

// 16 messages (rid/msgid 1..16), five folds, dense op_seq 1..21. Fold D
// batches always remove the head run (si=0 → anchorRid null), so no flanked
// exemption can mask part 1 of [5] — every D is genuinely target-checked.
const FLOW: FlowSpec[] = [
  { op: 1, rowType: "I", rid: 1, msgid: "m1", direction: "req", payload: { after: null } },
  { op: 2, rowType: "I", rid: 2, msgid: "m2", direction: "res", payload: { after: 1 } },
  { op: 3, rowType: "I", rid: 3, msgid: "m3", direction: "req", payload: { after: 2 } },
  { op: 4, rowType: "D", rid: null, msgid: null, direction: null, payload: { start: 1, end: 3 } },
  { op: 5, rowType: "I", rid: 4, msgid: "m4", direction: "req", payload: { after: null } },
  { op: 6, rowType: "I", rid: 5, msgid: "m5", direction: "res", payload: { after: 4 } },
  { op: 7, rowType: "I", rid: 6, msgid: "m6", direction: "req", payload: { after: 5 } },
  { op: 8, rowType: "D", rid: null, msgid: null, direction: null, payload: { start: 4, end: 6 } },
  { op: 9, rowType: "I", rid: 7, msgid: "m7", direction: "req", payload: { after: null } },
  { op: 10, rowType: "I", rid: 8, msgid: "m8", direction: "res", payload: { after: 7 } },
  { op: 11, rowType: "I", rid: 9, msgid: "m9", direction: "req", payload: { after: 8 } },
  { op: 12, rowType: "D", rid: null, msgid: null, direction: null, payload: { start: 7, end: 9 } },
  { op: 13, rowType: "I", rid: 10, msgid: "m10", direction: "req", payload: { after: null } },
  { op: 14, rowType: "I", rid: 11, msgid: "m11", direction: "res", payload: { after: 10 } },
  { op: 15, rowType: "I", rid: 12, msgid: "m12", direction: "req", payload: { after: 11 } },
  { op: 16, rowType: "D", rid: null, msgid: null, direction: null, payload: { start: 10, end: 12 } },
  { op: 17, rowType: "I", rid: 13, msgid: "m13", direction: "req", payload: { after: null } },
  { op: 18, rowType: "I", rid: 14, msgid: "m14", direction: "res", payload: { after: 13 } },
  { op: 19, rowType: "D", rid: null, msgid: null, direction: null, payload: { start: 13, end: 14 } },
  { op: 20, rowType: "I", rid: 15, msgid: "m15", direction: "req", payload: { after: null } },
  { op: 21, rowType: "I", rid: 16, msgid: "m16", direction: "res", payload: { after: 15 } },
];

type BlockSpec = { op: number; flowOp: number; rowType: "I" | "U"; blockId: string; payload: Record<string, unknown> };
const iv = (start: number, end: number) => ({ start, end });
const blockPayload = (coveredRanges: { start: number; end: number }[], effectiveMessageIds: string[], tag: string) => ({
  coveredRanges,
  effectiveMessageIds,
  summaryText: `fold ${tag}: compressed ${effectiveMessageIds.length} references`,
  full: `full transcript text ${tag}`,
  active: true,
});

// Block plane: five folds b1..b5 (I rows at the flow ops of their D batches)
// plus two distill U rows — b1 re-snapshotted during the op-9 turn, b3 during
// the op-17 turn. Distill keeps coveredRanges frozen (birth fact) and only
// grows effectiveMessageIds: exactly the #9327 false-red trigger.
const BLOCKS: BlockSpec[] = [
  { op: 1, flowOp: 4, rowType: "I", blockId: "b1", payload: blockPayload([iv(1, 3)], ["m1", "m2", "m3"], "b1") },
  { op: 2, flowOp: 8, rowType: "I", blockId: "b2", payload: blockPayload([iv(4, 6)], ["m4", "m5", "m6"], "b2") },
  { op: 3, flowOp: 9, rowType: "U", blockId: "b1", payload: blockPayload([iv(1, 3)], ["m1", "m2", "m3", "m4", "m5", "m6"], "b1-distilled") },
  { op: 4, flowOp: 12, rowType: "I", blockId: "b3", payload: blockPayload([iv(7, 9)], ["m7", "m8", "m9"], "b3") },
  { op: 5, flowOp: 16, rowType: "I", blockId: "b4", payload: blockPayload([iv(10, 12)], ["m10", "m11", "m12"], "b4") },
  { op: 6, flowOp: 17, rowType: "U", blockId: "b3", payload: blockPayload([iv(7, 9)], ["m7", "m8", "m9", "m10", "m11", "m12"], "b3-distilled") },
  { op: 7, flowOp: 19, rowType: "I", blockId: "b5", payload: blockPayload([iv(13, 14)], ["m13", "m14"], "b5") },
];

// Control-only: a fold that could never be booked (#8152 shape) — block b6
// born with coverage over rid 15..16, but no D batch ever retires them.
const UNBOOKED: BlockSpec = { op: 8, flowOp: 21, rowType: "I", blockId: "b6", payload: blockPayload([iv(15, 16)], ["m15", "m16"], "b6") };

// Final live view after the 21 flow ops: rid 15 (pos 0, written op 20) and
// rid 16 (pos 1, written op 21).
const FINAL_STATE = [
  { rid: 15, msgid: "m15", pos: 0, op: 20, direction: "req", role: "user", after: null },
  { rid: 16, msgid: "m16", pos: 1, op: 21, direction: "res", role: "assistant", after: 15 },
];

function buildDb(file: string, opts: { withUnbookedBlock: boolean }) {
  const specs = opts.withUnbookedBlock ? [...BLOCKS, UNBOOKED] : BLOCKS;
  const db = new DatabaseSync(file);
  db.exec(DDL);
  const insFlow = db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  for (const f of FLOW) {
    const isD = f.rowType === "D";
    insFlow.run(SESSION, f.op, f.rowType, f.rid, f.msgid, null, isD ? null : "text", f.direction, JSON.stringify(f.payload), f.msgid ? JSON.stringify({ id: f.msgid, contentType: "text" }) : null, T0 + f.op);
  }
  const insBFlow = db.prepare("INSERT INTO egress_block_flow (session_id, op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at) VALUES (?,?,?,?,?,?,?,?)");
  for (const b of specs) insBFlow.run(SESSION, b.op, b.flowOp, b.rowType, b.blockId, JSON.stringify(b.payload), null, T0 + b.op);
  // block_state = last flow row per block (dual clock: op_seq + flow_op_seq)
  const last = new Map<string, BlockSpec>();
  for (const b of specs) last.set(b.blockId, b);
  const insBState = db.prepare("INSERT INTO egress_block_state (session_id, block_id, pos, op_seq, flow_op_seq, payload, kstate_json, created_at) VALUES (?,?,?,?,?,?,?,?)");
  let pos = 0;
  for (const [blockId, b] of last) insBState.run(SESSION, blockId, pos++, b.op, b.flowOp, JSON.stringify(b.payload), null, T0 + b.op);
  // usage F rows for every born block (the fold count plane)
  const insUsage = db.prepare("INSERT INTO egress_usage (session_id, op_seq, row_type, at, payload, created_at) VALUES (?,?,?,?,?,?)");
  specs.filter((b) => b.rowType === "I").forEach((b, i) => insUsage.run(SESSION, i + 1, "F", T0 + (i + 1), JSON.stringify({ bid: b.blockId }), T0 + (i + 1)));
  const insState = db.prepare("INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  for (const s of FINAL_STATE) {
    insState.run(SESSION, s.rid, s.msgid, null, s.pos, s.op, 10, "text", s.direction, s.role, T0, null, JSON.stringify({ after: s.after }), JSON.stringify({ id: s.msgid, contentType: "text" }), T0);
  }
  db.close();
}

function runAssert(dbPath: string) {
  const res = spawnSync(process.execPath, [SCRIPT, dbPath], { encoding: "utf8", timeout: 60000 });
  assert.equal(res.error, undefined, `spawn failed: ${res.error}`);
  return { status: res.status as number | null, output: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

const line5 = (output: string) => output.split("\n").find((l) => l.includes("each D batch stays within its fold target"));

test("#9327: distill U rows (ids grow, coveredRanges frozen) do NOT open coverage groups — [5] stays green", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate9327-main-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, { withUnbookedBlock: false });
  const { status, output } = runAssert(dbPath);
  // the synthetic plane is well-formed: everything passes, [5] included
  assert.match(output, /PASS fold count/);
  const l5 = line5(output);
  assert.ok(l5, `[5] assertion line missing from output:\n${output}`);
  assert.ok(l5.startsWith("PASS"), `expected [5] PASS, got:\n${l5}\nfull output:\n${output}`);
  // the five real fold groups remain; the two distill events (flow ops 9, 17)
  // no longer count as coverage changes (pre-#9327: coverage groups=7)
  assert.match(l5, /coverage groups=5\b/);
  assert.equal(status, 0, `expected exit 0 (ALL PASS):\n${output}`);
  assert.match(output, /# ALL PASS/);
});

test("#9327 control: a covered block with NO D batch still fails [5] — the fix does not dull the assertion", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate9327-ctrl-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, { withUnbookedBlock: true });
  const { status, output } = runAssert(dbPath);
  assert.equal(status, 1, `expected exit 1, got ${status}:\n${output}`);
  const l5 = line5(output);
  assert.ok(l5, `[5] assertion line missing from output:\n${output}`);
  assert.ok(l5.startsWith("FAIL"), `expected [5] FAIL, got:\n${l5}`);
  // the unbooked group (b6 born at flow op 21, coverage never retired) is
  // the reported failure …
  assert.match(l5, /flow_op_seq 21: no D batch/);
  // … and the distill events are NOT (they are not coverage changes)
  assert.doesNotMatch(l5, /flow_op_seq 9:/);
  assert.doesNotMatch(l5, /flow_op_seq 17:/);
  // exactly one failing assertion: the unbooked block is the only red
  const failLines = output.split("\n").filter((l) => l.startsWith("FAIL "));
  assert.equal(failLines.length, 1, `expected exactly one FAIL, got:\n${output}`);
});
