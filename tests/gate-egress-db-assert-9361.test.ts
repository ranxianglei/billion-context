import { test } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// #9361 e2e: the fold-coverage assertion ([5] "each D batch stays within its
// fold target or is a designed retirement") must NOT go false-red on the two
// mechanisms the issue names. Builds two synthetic index.db planes with raw
// SQL (precedent: tests/egress-db-assert-9327.test.ts) and runs
// scripts/gate/egress-db-assert.mjs. Neither DB contains a block birth
// without a D batch — the #9362 shape (birth-opens-group, 判定前不动断言)
// is untouched here and stays pinned by the control test in
// tests/gate-egress-db-assert-9327.test.ts.
//
//   - M1 DB (active flips): two folds + three out-of-band U rows that only
//     flip the block active flag (syncBlocks deactivation, decompress
//     reactivation — coord and ids frozen, no fold and no D batch behind
//     any of them). Pre-fix the fingerprint hashed active, so each flip
//     opened a coverage group and [5] failed with "block group flow_op_seq
//     10/12/14: no D batch" (wide-gate 1225 shapes: opencode op 288, pi
//     b1 off@45/on@88 + b2 off@76/on@106, dsh op 1766). Post-fix the three
//     flips are not coverage changes: [5] PASSes with coverage groups=2.
//   - M3 DB (periodic rows stealing claims): one fold b1 (birth at flow op
//     4, D batch at op 4), periodic survivedCount U rows at flow ops 7 and
//     10, a REFOLD of b1 at flow op 11 (coord [1,3]→[1,7], no D batch of
//     its own), and the retiring D batches at ops 9 and 12 flanking it.
//     Pre-fix the claim rule "a D batch claims the first block event at/
//     after its op" sent D@9's claim onto periodic row 10 and D@12's onto
//     periodic row 13, so the flanked coverage group 11 stayed unclaimed —
//     [5] failed with "block group flow_op_seq 11: no D batch" (wide-gate
//     dsh op 1766: D@1758 claimed periodic 1760 while D@1758/D@1772
//     flanked the group). Post-fix a D batch claims the first COVERAGE
//     GROUP at/after its op: D@9 reaches 11 and [5] PASSes. The coord of
//     every block event here is unchanged except the refold, so this DB
//     isolates the claim-rule fix from the fingerprint fix.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "gate", "egress-db-assert.mjs");
const SESSION = "s9361";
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
type BlockSpec = { op: number; flowOp: number; rowType: "I" | "U"; blockId: string; payload: Record<string, unknown> };
type StateSpec = { rid: number; msgid: string; pos: number; op: number; direction: string; role: string };
const iv = (start: number, end: number) => ({ start, end });

// ---- M1 DB: out-of-band active flips are not coverage ----------------------

// 12 messages (rid/msgid 1..12), two folds, dense ops 1..14. Fold D batches
// always remove the head run (si=0 → anchorRid null), so no flanked exemption
// can mask part 1 of [5] — every D is genuinely target-checked.
const FLOW_M1: FlowSpec[] = [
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
  { op: 12, rowType: "I", rid: 10, msgid: "m10", direction: "res", payload: { after: 9 } },
  { op: 13, rowType: "I", rid: 11, msgid: "m11", direction: "req", payload: { after: 10 } },
  { op: 14, rowType: "I", rid: 12, msgid: "m12", direction: "res", payload: { after: 11 } },
];

const foldPayload = (coveredRanges: { start: number; end: number }[], effectiveMessageIds: string[], tag: string, extra: Record<string, unknown> = {}) => ({
  coveredRanges,
  effectiveMessageIds,
  summaryText: `fold ${tag}: compressed ${effectiveMessageIds.length} references`,
  full: `full transcript text ${tag}`,
  active: true,
  ...extra,
});

// Block plane: two folds (I rows at the flow ops of their D batches) plus
// three out-of-band flips — coord and ids frozen at the birth fact, only
// active changes. Exactly the #9361 category-1 false-red trigger: no fold
// happened at flow ops 10/12/14, so no D batch can exist for them.
const BLOCKS_M1: BlockSpec[] = [
  { op: 1, flowOp: 4, rowType: "I", blockId: "b1", payload: foldPayload([iv(1, 3)], ["m1", "m2", "m3"], "b1") },
  { op: 2, flowOp: 8, rowType: "I", blockId: "b2", payload: foldPayload([iv(4, 6)], ["m4", "m5", "m6"], "b2") },
  // syncBlocks (#3844/#3845) deactivates b1 out-of-band
  { op: 3, flowOp: 10, rowType: "U", blockId: "b1", payload: foldPayload([iv(1, 3)], ["m1", "m2", "m3"], "b1", { active: false, survivedCount: 5 }) },
  // decompress (#5765) reactivates b1 out-of-band
  { op: 4, flowOp: 12, rowType: "U", blockId: "b1", payload: foldPayload([iv(1, 3)], ["m1", "m2", "m3"], "b1", { survivedCount: 5 }) },
  // syncBlocks deactivates b2 out-of-band
  { op: 5, flowOp: 14, rowType: "U", blockId: "b2", payload: foldPayload([iv(4, 6)], ["m4", "m5", "m6"], "b2", { active: false, survivedCount: 3 }) },
];

// Final live view after the 14 flow ops: rid 7..12 in pos order (each written
// at its insert op; no U rows on the flow plane).
const FINAL_STATE_M1: StateSpec[] = [
  { rid: 7, msgid: "m7", pos: 0, op: 9, direction: "req", role: "user" },
  { rid: 8, msgid: "m8", pos: 1, op: 10, direction: "res", role: "assistant" },
  { rid: 9, msgid: "m9", pos: 2, op: 11, direction: "req", role: "user" },
  { rid: 10, msgid: "m10", pos: 3, op: 12, direction: "res", role: "assistant" },
  { rid: 11, msgid: "m11", pos: 4, op: 13, direction: "req", role: "user" },
  { rid: 12, msgid: "m12", pos: 5, op: 14, direction: "res", role: "assistant" },
];

// ---- M3 DB: periodic rows must not steal a D batch's claim -----------------

// 9 messages (rid/msgid 1..9), one fold b1, dense ops 1..12. D batches
// remove head runs only (si=0 → anchorRid null), so part 1 is genuinely
// target-checked everywhere.
const FLOW_M3: FlowSpec[] = [
  { op: 1, rowType: "I", rid: 1, msgid: "m1", direction: "req", payload: { after: null } },
  { op: 2, rowType: "I", rid: 2, msgid: "m2", direction: "res", payload: { after: 1 } },
  { op: 3, rowType: "I", rid: 3, msgid: "m3", direction: "req", payload: { after: 2 } },
  { op: 4, rowType: "D", rid: null, msgid: null, direction: null, payload: { start: 1, end: 2 } },
  { op: 5, rowType: "I", rid: 4, msgid: "m4", direction: "req", payload: { after: 3 } },
  { op: 6, rowType: "I", rid: 5, msgid: "m5", direction: "res", payload: { after: 4 } },
  { op: 7, rowType: "I", rid: 6, msgid: "m6", direction: "req", payload: { after: 5 } },
  { op: 8, rowType: "I", rid: 7, msgid: "m7", direction: "res", payload: { after: 6 } },
  { op: 9, rowType: "D", rid: null, msgid: null, direction: null, payload: { start: 3, end: 3 } },
  { op: 10, rowType: "I", rid: 8, msgid: "m8", direction: "req", payload: { after: 7 } },
  { op: 11, rowType: "I", rid: 9, msgid: "m9", direction: "res", payload: { after: 8 } },
  { op: 12, rowType: "D", rid: null, msgid: null, direction: null, payload: { start: 4, end: 7 } },
];

// Block plane: b1 born at flow op 4 (the fold's D batch retires it at the
// same op), then periodic survivedCount U rows (payload identical to the
// previous row — block events but NOT coverage changes), then the refold at
// flow op 11 (a REAL coverage change with no D batch of its own — the rids
// it newly covers were retired by the D batch at op 12, which [5] part1
// checks against the block set live at each D; part2's claim loop only asks
// whether SOME D's forward search lands on the group, not which rids it
// retired), then one more periodic row. Pre-fix, D@9's claim landed on
// periodic row 10 and D@12's on periodic row 13, leaving group 11
// unclaimed → false red.
const BLOCKS_M3: BlockSpec[] = [
  { op: 1, flowOp: 4, rowType: "I", blockId: "b1", payload: foldPayload([iv(1, 3)], ["m1", "m2", "m3"], "b1") },
  { op: 2, flowOp: 7, rowType: "U", blockId: "b1", payload: foldPayload([iv(1, 3)], ["m1", "m2", "m3"], "b1", { survivedCount: 2 }) },
  { op: 3, flowOp: 10, rowType: "U", blockId: "b1", payload: foldPayload([iv(1, 3)], ["m1", "m2", "m3"], "b1", { survivedCount: 5 }) },
  { op: 4, flowOp: 11, rowType: "U", blockId: "b1", payload: foldPayload([iv(1, 7)], ["m1", "m2", "m3", "m4", "m5", "m6", "m7"], "b1-refold", { survivedCount: 6 }) },
  { op: 5, flowOp: 13, rowType: "U", blockId: "b1", payload: foldPayload([iv(1, 7)], ["m1", "m2", "m3", "m4", "m5", "m6", "m7"], "b1-refold", { survivedCount: 9 }) },
];

// Final live view after the 12 flow ops: rid 8 (pos 0, written op 10) and
// rid 9 (pos 1, written op 11).
const FINAL_STATE_M3: StateSpec[] = [
  { rid: 8, msgid: "m8", pos: 0, op: 10, direction: "req", role: "user" },
  { rid: 9, msgid: "m9", pos: 1, op: 11, direction: "res", role: "assistant" },
];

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
  // block_state = last flow row per block (dual clock: op_seq + flow_op_seq)
  const last = new Map<string, BlockSpec>();
  for (const b of blocks) last.set(b.blockId, b);
  const insBState = db.prepare("INSERT INTO egress_block_state (session_id, block_id, pos, op_seq, flow_op_seq, payload, kstate_json, created_at) VALUES (?,?,?,?,?,?,?,?)");
  let pos = 0;
  for (const [blockId, b] of last) insBState.run(SESSION, blockId, pos++, b.op, b.flowOp, JSON.stringify(b.payload), null, T0 + b.op);
  // usage F rows for every born block (the fold count plane)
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

const line5 = (output: string) => output.split("\n").find((l) => l.includes("each D batch stays within its fold target"));

test("#9361 M1: out-of-band active flips (syncBlocks/decompress) do NOT open coverage groups — [5] stays green", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate9361-m1-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, FLOW_M1, BLOCKS_M1, FINAL_STATE_M1);
  const { status, output } = runAssert(dbPath, 2);
  // the synthetic plane is well-formed: everything passes, [5] included
  assert.match(output, /PASS fold count/);
  const l5 = line5(output);
  assert.ok(l5, `[5] assertion line missing from output:\n${output}`);
  assert.ok(l5.startsWith("PASS"), `expected [5] PASS, got:\n${l5}\nfull output:\n${output}`);
  // the two real fold groups remain; the three active flips (flow ops 10,
  // 12, 14) are not coverage changes (pre-#9361: coverage groups=5 and [5]
  // failed with "block group flow_op_seq 10/12/14: no D batch")
  assert.match(l5, /coverage groups=2\b/);
  assert.equal(status, 0, `expected exit 0 (ALL PASS):\n${output}`);
  assert.match(output, /# ALL PASS/);
});

test("#9361 M3: periodic survivedCount rows do not steal a D batch's claim — a coverage group flanked by D batches stays claimed", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate9361-m3-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, FLOW_M3, BLOCKS_M3, FINAL_STATE_M3);
  const { status, output } = runAssert(dbPath, 1);
  assert.match(output, /PASS fold count/);
  const l5 = line5(output);
  assert.ok(l5, `[5] assertion line missing from output:\n${output}`);
  assert.ok(l5.startsWith("PASS"), `expected [5] PASS, got:\n${l5}\nfull output:\n${output}`);
  // the refold at flow op 11 is a coverage group; D@9 (the first D whose
  // forward search passes it) claims it under the fixed rule. Pre-#9361
  // D@9's claim was absorbed by periodic block event 10 and [5] failed
  // with "block group flow_op_seq 11: no D batch" — the flanking D@4/D@12
  // could not reach back.
  assert.match(l5, /coverage groups=2\b/);
  assert.equal(status, 0, `expected exit 0 (ALL PASS):\n${output}`);
  assert.match(output, /# ALL PASS/);
});
