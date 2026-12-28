import { test } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Generic eg-mode DB calibration (scripts/gate/eg-mode-assert.mjs): the
// user-enumerated eg-on invariants (eg<->state join, post-compression summary,
// nudge sanity, rid/op_seq density, U audit, misc reconciliation). Builds
// synthetic index.db planes with raw SQL (precedent: gate-egress-db-assert-9327)
// and runs the script with --json.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "gate", "eg-mode-assert.mjs");
const SESSION = "s-egmode";
const T0 = 1760000000000;

const DDL = [
  "CREATE TABLE egress_flow (session_id TEXT, op_seq INTEGER, row_type TEXT, rid INTEGER, msgid TEXT, part_num INTEGER, type TEXT, direction TEXT, payload TEXT, bytes TEXT, created_at INTEGER)",
  "CREATE TABLE egress_state (session_id TEXT, rid INTEGER, msgid TEXT, part_num INTEGER, pos INTEGER, op_seq INTEGER, tokens INTEGER, type TEXT, direction TEXT, role TEXT, ts INTEGER, sys_in INTEGER, payload TEXT, bytes TEXT, created_at INTEGER)",
  "CREATE TABLE egress_block_flow (session_id TEXT, op_seq INTEGER, flow_op_seq INTEGER, row_type TEXT, block_id TEXT, payload TEXT, kstate_json TEXT, created_at INTEGER)",
  "CREATE TABLE egress_block_state (session_id TEXT, block_id TEXT, pos INTEGER, op_seq INTEGER, flow_op_seq INTEGER, payload TEXT, kstate_json TEXT, created_at INTEGER)",
  "CREATE TABLE egress_usage (session_id TEXT, op_seq INTEGER, row_type TEXT, at INTEGER, payload TEXT, created_at INTEGER)",
  "CREATE TABLE session_ext (session_id TEXT, key TEXT, value_json TEXT, updated_at INTEGER)",
].join("; ");

type Verdict = { verdict: string; session: string; folds: number; checks: { name: string; pass: boolean; detail: string; skip?: boolean }[] };

function buildDb(file: string, build: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(file);
  db.exec(DDL);
  build(db);
  db.close();
}

function runScript(dbPath: string, extraArgs: string[] = []): { status: number | null; json: Verdict | null; output: string } {
  const res = spawnSync(process.execPath, [SCRIPT, dbPath, "--json", ...extraArgs], { encoding: "utf8", timeout: 60000 });
  assert.equal(res.error, undefined, "spawn failed: " + res.error);
  const output = (res.stdout ?? "") + (res.stderr ?? "");
  let json: Verdict | null = null;
  try { json = JSON.parse(res.stdout ?? ""); } catch { json = null; }
  return { status: res.status as number | null, json, output };
}

const insFlow = (db: DatabaseSync, op: number, rowType: string, rid: number | null, msgid: string | null, type: string | null, direction: string | null, payload: string, bytes: string | null) =>
  db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, type, direction, payload, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run(SESSION, op, rowType, rid, msgid, type, direction, payload, bytes, T0 + op);
const insState = (db: DatabaseSync, rid: number, msgid: string, pos: number, op: number, type: string, direction: string, role: string, bytes: string) =>
  db.prepare("INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(SESSION, rid, msgid, null, pos, op, 10, type, direction, role, T0, null, JSON.stringify({}), bytes, T0);
const insBlockFlow = (db: DatabaseSync, op: number, rowType: string, blockId: string, payload: string) =>
  db.prepare("INSERT INTO egress_block_flow (session_id, op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at) VALUES (?,?,?,?,?,?,?,?)").run(SESSION, op, op, rowType, blockId, payload, null, T0 + op);
const insUsage = (db: DatabaseSync, op: number, rowType: string, payload: string) =>
  db.prepare("INSERT INTO egress_usage (session_id, op_seq, row_type, at, payload, created_at) VALUES (?,?,?,?,?,?)").run(SESSION, op, rowType, T0 + op, payload, T0 + op);
const insExt = (db: DatabaseSync, key: string, value: string) =>
  db.prepare("INSERT INTO session_ext (session_id, key, value_json, updated_at) VALUES (?,?,?,?)").run(SESSION, key, value, T0);

// A minimal, well-formed eg-on session: system sentinel + 3 messages (dense
// rids 0..3), one fold block b1 (summaryText + full), traceable state, a usage
// F row, and persisted nudge state.
function validSession(db: DatabaseSync) {
  insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
  insFlow(db, 2, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
  insFlow(db, 3, "I", 2, "m2", "text", "res", JSON.stringify({ after: 1 }), JSON.stringify({ id: "m2", role: "assistant" }));
  insFlow(db, 4, "I", 3, "m3", "text", "req", JSON.stringify({ after: 2 }), JSON.stringify({ id: "m3", role: "user" }));
  insState(db, 1, "m1", 1, 2, "text", "req", "user", JSON.stringify({ id: "m1", role: "user" }));
  insState(db, 2, "m2", 2, 3, "text", "res", "assistant", JSON.stringify({ id: "m2", role: "assistant" }));
  insState(db, 3, "m3", 3, 4, "text", "req", "user", JSON.stringify({ id: "m3", role: "user" }));
  // The fold is retired by a D batch at the fold's flow op (check 2b): a fold
  // block that keeps its summary but is never deleted is the #9414 failure.
  insFlow(db, 5, "D", null, null, null, null, JSON.stringify({ start: 1, end: 2 }), null);
  insBlockFlow(db, 5, "I", "b1", JSON.stringify({ effectiveMessageIds: ["m1", "m2"], coveredRanges: [{ start: 1, end: 2 }], summaryText: "fold 1 compressed 2 refs", full: JSON.stringify({ text: "full transcript b1" }), active: true }));
  insUsage(db, 1, "S", JSON.stringify({ s: { at: T0, input: 100, cached: 0, output: 10 } }));
  insUsage(db, 2, "F", JSON.stringify({ bid: "b1", at: T0 + 2 }));
  insExt(db, "kstate:constants", JSON.stringify({ nudge: { lastPerMessageNudgeTokens: 0, absorbCount: 0 } }));
}

test("valid eg-on session passes all generic assertions", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-valid-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, validSession);
  const { status, json, output } = runScript(dbPath);
  assert.equal(status, 0, "expected PASS exit 0: " + output);
  assert.ok(json, "expected JSON verdict: " + output);
  assert.equal(json.verdict, "PASS");
  const fails = json.checks.filter((c) => !c.skip && !c.pass);
  assert.equal(fails.length, 0, "unexpected failures: " + JSON.stringify(fails));
});

test("rid gap fails the density assertion (the check the old 1224 DB tripped)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-gap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, (db) => {
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    insFlow(db, 2, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
    insFlow(db, 3, "I", 2, "m2", "text", "res", JSON.stringify({ after: 1 }), JSON.stringify({ id: "m2", role: "assistant" }));
    insFlow(db, 4, "I", 4, "m4", "text", "req", JSON.stringify({ after: 2 }), JSON.stringify({ id: "m4", role: "user" }));
  });
  const { status, json, output } = runScript(dbPath);
  assert.equal(status, 1, "expected FAIL exit 1 for a rid gap: " + output);
  assert.ok(json, "expected JSON verdict: " + output);
  const density = json.checks.find((c) => c.name.includes("dense"));
  assert.ok(density, "density assertion missing: " + output);
  assert.equal(density.pass, false, "density should FAIL on a rid gap: " + density.detail);
});

// #9431: a rid gap larger than the display cap must still COUNT every hole and
// MARK the truncation, not silently drop everything past the first few. The old
// density note collected at most 4 holes (and broke the scan at 4) with no marker,
// so a session with dozens of holes looked identical to one with four.
test("holes beyond the display cap are counted in full and marked (+N more), not silently dropped (#9431)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-holes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  // system sentinel rid 0, then 31 I rows at rid 100..130 → uniq=[0,100..130],
  // 31 holes (i=1..31). The density note must show the FIRST 20 (DETAIL_CAP) and
  // append a visible "(+11 more)" marker; the old code showed at most 4 with none.
  buildDb(dbPath, (db) => {
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    for (let k = 0; k < 31; k++) {
      const rid = 100 + k;
      insFlow(db, 2 + k, "I", rid, "m" + rid, "text", "req", JSON.stringify({ after: k === 0 ? 0 : 99 + k }), JSON.stringify({ id: "m" + rid, role: "user" }));
    }
  });
  const { status, json, output } = runScript(dbPath);
  assert.equal(status, 1, "expected FAIL exit 1 for a rid gap: " + output);
  assert.ok(json, "expected JSON verdict: " + output);
  const density = json.checks.find((c) => c.name.includes("dense"));
  assert.ok(density, "density assertion missing: " + output);
  assert.equal(density.pass, false, "density should FAIL on a rid gap: " + density.detail);
  assert.ok(density.detail.includes("HOLES:"), "density detail should list holes: " + density.detail);
  assert.match(density.detail, /\(\+\d+ more\)/, "truncated holes must carry a visible (+N more) marker: " + density.detail);
  const shown = (density.detail.match(/expected/g) || []).length;
  assert.ok(shown > 4, "more than the old cap of 4 holes should be shown (got " + shown + "): " + density.detail);
});

test("DB without egress plane tables skips (eg not recorded)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-noeg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE unrelated (x INTEGER)");
  db.exec("INSERT INTO unrelated VALUES (1)");
  db.close();
  const { status, output } = runScript(dbPath);
  assert.equal(status, 2, "expected SKIP exit 2 for a non-eg DB: " + output);
});

// A SUBSTANTIAL session (>=20 messages, >16KB payload) that never folded and
// has no U rows - the shape of a record-only / review lane. Proves the nudge
// should-have-folded check is a FAILURE only under --fold-workload (marathon)
// and informational otherwise (reviewer P2: record-only lanes must not false-FAIL).
function substantialNoFoldSession(db: DatabaseSync) {
  insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
  for (let rid = 1; rid <= 20; rid++) {
    const role = rid % 2 === 1 ? "user" : "assistant";
    const dir = rid % 2 === 1 ? "req" : "res";
    const bytes = JSON.stringify({ id: "m" + rid, role, text: "x".repeat(950) });
    insFlow(db, rid + 1, "I", rid, "m" + rid, "text", dir, JSON.stringify({ after: rid - 1 }), bytes);
    insState(db, rid, "m" + rid, rid, rid + 1, "text", dir, role, bytes);
  }
  insExt(db, "kstate:constants", JSON.stringify({ nudge: { lastPerMessageNudgeTokens: 0, absorbCount: 0 } }));
}

test("nudge should-have-folded check FAILS only under --fold-workload (record-only lanes not false-FAILed)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-foldwl-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, substantialNoFoldSession);

  const without = runScript(dbPath);
  assert.equal(without.status, 0, "record-only session must not false-FAIL: " + without.output);
  assert.equal(without.json?.verdict, "PASS");
  const nudgeCheck = without.json?.checks.find((c) => c.name.includes("nudge"));
  assert.ok(nudgeCheck, "nudge check missing: " + without.output);
  assert.equal(nudgeCheck.pass, true, "nudge check should PASS without --fold-workload: " + nudgeCheck.detail);

  const withFlag = runScript(dbPath, ["--fold-workload"]);
  assert.equal(withFlag.status, 1, "fold workload with 0 folds must FAIL: " + withFlag.output);
  assert.equal(withFlag.json?.verdict, "FAIL");
  const nudgeCheckF = withFlag.json?.checks.find((c) => c.name.includes("nudge"));
  assert.ok(nudgeCheckF, "nudge check missing: " + withFlag.output);
  assert.equal(nudgeCheckF.pass, false, "nudge check should FAIL under --fold-workload with 0 folds: " + nudgeCheckF.detail);
});

test("an explicit --session that matches no flow rows SKIPs instead of false-FAILing", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-badsess-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, validSession);
  const { status, json, output } = runScript(dbPath, ["--session", "no-such-session"]);
  assert.equal(status, 2, "wrong --session must SKIP (exit 2), not FAIL: " + output);
  assert.equal(json?.verdict, "SKIP");
});

test("--max-u rejects a non-integer value", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-maxu-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, validSession);
  const res = spawnSync(process.execPath, [SCRIPT, dbPath, "--max-u", "abc"], { encoding: "utf8", timeout: 60000 });
  assert.equal(res.status, 2, "bad --max-u must exit 2: " + (res.stdout ?? "") + (res.stderr ?? ""));
  assert.match(res.stderr ?? "", /non-negative integer/);
});

test("scopes to a single session and does not mix rid spaces across sessions", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-multisess-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  const ins = (db: DatabaseSync, sess: string, op: number, rid: number) =>
    db.prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, type, direction, payload, bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(sess, op, "I", rid, sess + rid, "text", "req", JSON.stringify({ after: rid - 1 }), JSON.stringify({ id: sess + rid, role: "user" }), T0 + op);
  buildDb(dbPath, (db) => {
    // alpha = dominant (5 dense I rows rids 0..4); beta = fewer rows with a rid gap [0,1,3].
    for (let rid = 0; rid <= 4; rid++) ins(db, "alpha", rid + 1, rid);
    ins(db, "beta", 1, 0); ins(db, "beta", 2, 1); ins(db, "beta", 3, 3);
  });
  // Default scopes to the dominant session (alpha): dense -> PASS. If rid spaces
  // were mixed, rid 0 would appear in both sessions (a duplicate) and check4 would
  // false-FAIL — so this also proves no cross-session rid mixing.
  const def = runScript(dbPath);
  assert.equal(def.status, 0, "dominant session alpha is dense -> PASS: " + def.output);
  assert.equal(def.json?.session, "alpha", "should scope to the dominant session: " + def.output);
  // Explicit --session beta: beta's rid gap [0,1,3] -> FAIL density.
  const beta = runScript(dbPath, ["--session", "beta"]);
  assert.equal(beta.status, 1, "beta has a rid gap -> FAIL: " + beta.output);
  assert.equal(beta.json?.session, "beta");
});

test("usage F row pointing at a non-existent block FAILs reconciliation (real payload key is bid)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-danglingf-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, (db) => {
    // The real usage-F payload key is `bid` (src/cache-ledger.ts UsageForkRow);
    // reading blockId/block_id would miss it and vacuously pass (the MAJOR-1 bug).
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    insFlow(db, 2, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
    insFlow(db, 3, "I", 2, "m2", "text", "res", JSON.stringify({ after: 1 }), JSON.stringify({ id: "m2", role: "assistant" }));
    insState(db, 1, "m1", 1, 2, "text", "req", "user", JSON.stringify({ id: "m1", role: "user" }));
    insState(db, 2, "m2", 2, 3, "text", "res", "assistant", JSON.stringify({ id: "m2", role: "assistant" }));
    insBlockFlow(db, 4, "I", "b1", JSON.stringify({ coveredRanges: [{ start: 1, end: 1 }], summaryText: "s", full: JSON.stringify({ text: "f" }), active: true }));
    insUsage(db, 5, "F", JSON.stringify({ bid: "does-not-exist", at: T0 + 5 }));
  });
  const { status, json, output } = runScript(dbPath);
  assert.equal(status, 1, "dangling usage F must FAIL: " + output);
  const recon = json?.checks.find((c) => c.name.includes("other reconciliation"));
  assert.ok(recon, "reconciliation check missing: " + output);
  assert.equal(recon.pass, false, "reconciliation should FAIL on a dangling F row: " + recon.detail);
});

test("usage F row with a missing/blank bid FAILs reconciliation (the writer always records a block id)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-nobid-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, (db) => {
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    insFlow(db, 2, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
    insState(db, 1, "m1", 1, 2, "text", "req", "user", JSON.stringify({ id: "m1", role: "user" }));
    insBlockFlow(db, 3, "I", "b1", JSON.stringify({ coveredRanges: [{ start: 1, end: 1 }], summaryText: "s", full: JSON.stringify({ text: "f" }), active: true }));
    // F row with NO bid — the real writer (recordUsage) always sets a non-empty
    // blockId, so this is malformed; a vacuous pass would swallow it.
    insUsage(db, 4, "F", JSON.stringify({ at: T0 + 4 }));
  });
  const { status, json, output } = runScript(dbPath);
  assert.equal(status, 1, "usage F with missing bid must FAIL: " + output);
  const recon = json?.checks.find((c) => c.name.includes("other reconciliation"));
  assert.ok(recon, "reconciliation check missing: " + output);
  assert.equal(recon.pass, false, "reconciliation should FAIL on a missing-bid F row: " + recon.detail);
});

test("usage F row with a malformed (non-JSON) payload FAILs reconciliation (not silently skipped)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-malformedf-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, (db) => {
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    insFlow(db, 2, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
    insState(db, 1, "m1", 1, 2, "text", "req", "user", JSON.stringify({ id: "m1", role: "user" }));
    insBlockFlow(db, 3, "I", "b1", JSON.stringify({ coveredRanges: [{ start: 1, end: 1 }], summaryText: "s", full: JSON.stringify({ text: "f" }), active: true }));
    // Malformed (non-JSON) F payload — safeJson returns null, so no readable bid.
    insUsage(db, 4, "F", "THIS-IS-NOT-JSON");
  });
  const { status, json, output } = runScript(dbPath);
  assert.equal(status, 1, "malformed F payload must FAIL: " + output);
  const recon = json?.checks.find((c) => c.name.includes("other reconciliation"));
  assert.ok(recon, "reconciliation check missing: " + output);
  assert.equal(recon.pass, false, "reconciliation should FAIL on a malformed F payload: " + recon.detail);
});

test("system-sentinel U (rid 0) with 0 folds does NOT fail the U audit (designed cache-anchor refresh)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-sysu-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, (db) => {
    // The system row (rid 0) is the designed cache-anchor refresh — legitimate
    // regardless of compression (egress-record.ts), reported not failed (R7). A
    // short native review lane with a system-prompt change and 0 folds must not be
    // red-lined by the "no U without compression" heuristic.
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    insFlow(db, 2, "U", 0, null, "system", "req", "{}", "Compression Philosophy v2 (refresh)");
    insFlow(db, 3, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
    insFlow(db, 4, "I", 2, "m2", "text", "res", JSON.stringify({ after: 1 }), JSON.stringify({ id: "m2", role: "assistant" }));
    insState(db, 1, "m1", 1, 3, "text", "req", "user", JSON.stringify({ id: "m1", role: "user" }));
    insState(db, 2, "m2", 2, 4, "text", "res", "assistant", JSON.stringify({ id: "m2", role: "assistant" }));
    insExt(db, "kstate:constants", JSON.stringify({ nudge: { lastPerMessageNudgeTokens: 0, absorbCount: 0 } }));
  });
  const { status, json, output } = runScript(dbPath);
  assert.equal(status, 0, "system-U + 0 folds must PASS (system sentinel exempt): " + output);
  const uAudit = json?.checks.find((c) => c.name.includes("U-message audit"));
  assert.ok(uAudit, "U audit check missing: " + output);
  assert.equal(uAudit.pass, true, "U audit must PASS on an exempt system-U with 0 folds: " + uAudit.detail);
});

test("NULL-rid I row FAILs the density assertion (corruption, not silently filtered)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-nullrid-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, (db) => {
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    insFlow(db, 2, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
    insFlow(db, 3, "I", null, "m2", "text", "res", JSON.stringify({ after: 1 }), JSON.stringify({ id: "m2", role: "assistant" }));
  });
  const { status, json, output } = runScript(dbPath);
  assert.equal(status, 1, "NULL-rid I row must FAIL density: " + output);
  const density = json?.checks.find((c) => c.name.includes("dense"));
  assert.ok(density, "density check missing: " + output);
  assert.equal(density.pass, false, "density should FAIL on a NULL-rid I row: " + density.detail);
});

// ---- compression ⇒ D (check 2b, the #9414 catch) --------------------------

// A fold block that records its summary but is never retired by a D batch is the
// #9414 failure: the folded messages stay live in egress_state forever. The
// generic assertion must FAIL it (it shares the checkFoldCoverage module with the
// marathon verdict, so both agree).
test("fold block with NO D batch FAILs compression-retires (#9414)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-nod-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, (db) => {
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    insFlow(db, 2, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
    insFlow(db, 3, "I", 2, "m2", "text", "res", JSON.stringify({ after: 1 }), JSON.stringify({ id: "m2", role: "assistant" }));
    insState(db, 1, "m1", 1, 2, "text", "req", "user", JSON.stringify({ id: "m1", role: "user" }));
    insState(db, 2, "m2", 2, 3, "text", "res", "assistant", JSON.stringify({ id: "m2", role: "assistant" }));
    insBlockFlow(db, 4, "I", "b1", JSON.stringify({ effectiveMessageIds: ["m1", "m2"], summaryText: "folded m1,m2", full: JSON.stringify({ text: "full transcript" }), active: true }));
    insUsage(db, 1, "S", JSON.stringify({ s: { at: T0, input: 100, cached: 0, output: 10 } }));
    insUsage(db, 2, "F", JSON.stringify({ bid: "b1", at: T0 + 2 }));
  });
  const { status, json, output } = runScript(dbPath);
  assert.equal(status, 1, "fold block without a D batch must FAIL: " + output);
  const retire = json?.checks.find((c) => c.name.includes("compression retires"));
  assert.ok(retire, "compression-retires check missing: " + output);
  assert.equal(retire.pass, false, "compression-retires must FAIL when no D batch claims the fold: " + retire.detail);
  assert.match(retire.detail, /no D batch/, "detail should name the unclaimed coverage group: " + retire.detail);
});

// The healthy counterpart: the fold block IS retired by a D batch at the fold's
// flow op, so compression-retires PASSes.
test("fold block retired by a D batch PASSes compression-retires", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-withd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, (db) => {
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    insFlow(db, 2, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
    insFlow(db, 3, "I", 2, "m2", "text", "res", JSON.stringify({ after: 1 }), JSON.stringify({ id: "m2", role: "assistant" }));
    insFlow(db, 4, "D", null, null, null, null, JSON.stringify({ start: 1, end: 2 }), null);
    insBlockFlow(db, 4, "I", "b1", JSON.stringify({ effectiveMessageIds: ["m1", "m2"], summaryText: "folded m1,m2", full: JSON.stringify({ text: "full transcript" }), active: true }));
    insUsage(db, 1, "S", JSON.stringify({ s: { at: T0, input: 100, cached: 0, output: 10 } }));
    insUsage(db, 2, "F", JSON.stringify({ bid: "b1", at: T0 + 2 }));
  });
  const { json, output } = runScript(dbPath);
  const retire = json?.checks.find((c) => c.name.includes("compression retires"));
  assert.ok(retire, "compression-retires check missing: " + output);
  assert.equal(retire.pass, true, "compression-retires must PASS when a D batch claims the fold: " + retire.detail);
});

// ---- bili:state metadata (check 8, the #9413 catch) ------------------------

test("bili:state present and well-formed PASSes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-state-ok-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, (db) => {
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    insFlow(db, 2, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
    insState(db, 1, "m1", 1, 2, "text", "req", "user", JSON.stringify({ id: "m1", role: "user" }));
    insUsage(db, 1, "S", JSON.stringify({ s: { at: T0, input: 100, cached: 0, output: 10 } }));
    insExt(db, "bili:state", JSON.stringify({ anchor: { tok: 100, src: "usage" }, selfHeal: { detected: "idle", action: "suppress", since: T0 } }));
  });
  const { json, output } = runScript(dbPath);
  const meta = json?.checks.find((c) => c.name.includes("bili:state"));
  assert.ok(meta, "bili:state check missing: " + output);
  assert.equal(meta.pass, true, "well-formed bili:state must PASS: " + meta.detail);
});

test("bili:state malformed (bad anchor src) FAILs", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-state-bad-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, (db) => {
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    insFlow(db, 2, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
    insState(db, 1, "m1", 1, 2, "text", "req", "user", JSON.stringify({ id: "m1", role: "user" }));
    insUsage(db, 1, "S", JSON.stringify({ s: { at: T0, input: 100, cached: 0, output: 10 } }));
    insExt(db, "bili:state", JSON.stringify({ anchor: { tok: 100, src: "bogus" } }));
  });
  const { status, json, output } = runScript(dbPath);
  assert.equal(status, 1, "malformed bili:state must FAIL: " + output);
  const meta = json?.checks.find((c) => c.name.includes("bili:state"));
  assert.ok(meta, "bili:state check missing: " + output);
  assert.equal(meta.pass, false, "malformed bili:state must FAIL: " + meta.detail);
});

test("bili:state absent under --fold-workload with usage FAILs (#9413)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egmode-state-absent-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "index.db");
  buildDb(dbPath, (db) => {
    insFlow(db, 1, "I", 0, null, "system", "req", "{}", "Compression Philosophy");
    insFlow(db, 2, "I", 1, "m1", "text", "req", JSON.stringify({ after: null }), JSON.stringify({ id: "m1", role: "user" }));
    insState(db, 1, "m1", 1, 2, "text", "req", "user", JSON.stringify({ id: "m1", role: "user" }));
    insUsage(db, 1, "S", JSON.stringify({ s: { at: T0, input: 100, cached: 0, output: 10 } }));
  });
  const without = runScript(dbPath);
  const metaW = without.json?.checks.find((c) => c.name.includes("bili:state"));
  assert.ok(metaW && metaW.pass === true, "absent bili:state without --fold-workload is informational: " + without.output);
  const withFlag = runScript(dbPath, ["--fold-workload"]);
  assert.equal(withFlag.status, 1, "absent bili:state under fold workload with usage must FAIL: " + withFlag.output);
  const meta = withFlag.json?.checks.find((c) => c.name.includes("bili:state"));
  assert.ok(meta, "bili:state check missing: " + withFlag.output);
  assert.equal(meta.pass, false, "absent bili:state under fold workload must FAIL: " + meta.detail);
});
