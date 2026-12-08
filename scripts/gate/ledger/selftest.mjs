#!/usr/bin/env node
// selftest.mjs — OFFLINE self-check of the P0 metric chain (no model, no
// network): synthetic recorder/bili.log/scenario evidence is pushed through
// ledger.mjs → assert.mjs and the verdicts are checked against the expected
// D/A/B/G/H statuses. Also locks the matrix counts (a data drift in
// gate-reports/matrix/*.json must fail CI, not silently reshape the gate).
//
// Usage: node scripts/gate/ledger/selftest.mjs
// Exit 0 = all green.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { buildLedger, DEGENERATE_RETRY_MARKER } from "./ledger.mjs";
import { evaluate } from "./assert.mjs";
import { renderSummary } from "./report.mjs";
import { loadMatrix, expandCells, layersForCell, counts, renderCoverage } from "./matrix.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const baseline = JSON.parse(fs.readFileSync(path.join(REPO, "gate-reports", "baseline.json"), "utf8"));

let failures = 0;
const ok = (cond, name, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { failures++; console.error(`  ❌ ${name}${extra ? ` — ${extra}` : ""}`); }
};

// ------------------------------------------------------------- matrix data --
console.log("matrix data:");
const m = loadMatrix();
const c = counts(expandCells(m));
ok(c.main.total === 840 && c.main.na === 672, "main v4: 840 raw / 672 N-A (Interactions IX egress wire + interactions lane; #8401)", JSON.stringify(c.main));
ok(c.ext1.total === 100, "ext1: 100 (v5 adds the claude-threads lane's 10 raw cells; #8401 follow-up)", JSON.stringify(c.ext1));
ok(c.ext2.total === 60, "ext2: 60 (C-A only)", JSON.stringify(c.ext2));
ok(c.ext3.total === 110, "ext3: 110 (C-A only)", JSON.stringify(c.ext3));
const valid = expandCells(m).filter((x) => !x.na).length;
ok(valid === 222, "total valid cells = 222 (line-holding semantics: 168 main + 54 ext; v5 added the claude-threads lane; #8401 follow-up)", `got ${valid}`);
const s0layers = layersForCell(expandCells(m).find((x) => x.id === "dsh-IC-IC-S0-CA"), m);
ok(s0layers.includes("A2") && s0layers.includes("B1") && s0layers.includes("D2") && !s0layers.includes("D1"),
  "S0 cell carries A/B/D/G/H bits, D1 excluded (per-host)", s0layers.join(","));
ok(expandCells(m).every((x) => /^(dsh|pi|codex|opencode2?|claude|[a-z][a-z0-9-]*)-[A-Z0-9]+-[A-Z]{2}-S\d-C[A-Z]$/.test(x.id)),
  "cell IDs match the host-door-ew-scenario-config grammar");

// ---------------------------------------------------------- synthetic run ---
// One S0-shaped run: 9 egress calls (call 1 cold), 2 folds each inside their
// expectFold turn, nudges, cache reports, a marker-bearing storage block.
// The last two calls sit in t6, well past every boundary event: since the
// steady set now also drops the first two calls after each fold/restart, a
// short tail of healthy calls keeps steady-state measurable.
const T = (h, min, s) => `2026-12-01T09:${String(min).padStart(2, "0")}:${String(s).padStart(2, "0")}.000Z`;
const usage = (prompt, cached) => JSON.stringify({
  choices: [{ message: { content: "ok" } }],
  usage: { prompt_tokens: prompt, completion_tokens: 5, total_tokens: prompt + 5, prompt_tokens_details: { cached_tokens: cached } },
});
const CALLS = [
  { t: [0, 1, 2], ms: 1000, prompt: 100, cached: 0 },     // cold start (B8)
  { t: [0, 11, 13], ms: 2000, prompt: 120, cached: 80 },  // steady
  { t: [1, 6, 20], ms: 14000, prompt: 1000, cached: 900 },// fold turn t2
  { t: [1, 46, 47], ms: 1000, prompt: 1000, cached: 950 },// post-fold warm-up (excluded)
  { t: [2, 1, 2], ms: 1000, prompt: 2000, cached: 1700 }, // fold turn t5
  { t: [2, 8, 9], ms: 1000, prompt: 4000, cached: 3500 },
  { t: [3, 1, 2], ms: 1000, prompt: 5000, cached: 4950 },
  { t: [3, 5, 6], ms: 1100, prompt: 5100, cached: 5050 },
  { t: [3, 7, 8], ms: 1100, prompt: 5200, cached: 5150 },
].map((c, i) => ({
  // Real recorder resp lines carry the body under "body" (ledger.mjs reads
  // r.body ?? r.tail); call 0 keeps "tail" to pin that compat path.
  req: { seq: i + 1, tag: "req", t: T(0, c.t[0], c.t[1]), method: "POST", path: "/v1/chat/completions", headers: {}, body: { model: "test", messages: [{ role: "user", content: "x".repeat(c.prompt * 3) }], tools: [{ type: "function", function: { name: "read" } }], max_completion_tokens: 4096 } },
  resp: { seq: i + 1, tag: "resp", t: T(0, c.t[0], c.t[2]), status: 200, ms: c.ms, bytes: 100, ...(i === 0 ? { tail: usage(c.prompt, c.cached) } : { body: usage(c.prompt, c.cached) }) },
}));
const BILILOG = [
  `${T(0, 0, 5)} [info] [sess=pfa-test] [v=0.0.0-test] cache hit 0% (0/100 tok)`,
  `${T(0, 0, 14)} [info] [sess=pfa-test] [v=0.0.0-test] cache hit 67% (80/120 tok)`,
  `${T(0, 1, 21)} [info] [sess=pfa-test] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
  `${T(0, 1, 22)} [info] [sess=pfa-test] [v=0.0.0-test] preflight compressing (4 active blocks, sys excluded)`,
  `${T(0, 1, 30)} [info] [sess=pfa-test] [v=0.0.0-test] [acp-compress-obs] shrink 42% this-fold (~5000/12000 tok) · cumulative 42% (~5000/12000 tok) foldPoint=3 blocks=4 anchor≈300 tok (4 active blocks, sys excluded) postCtx≈7000 → next-request cache ceiling ≥80%`,
  `${T(0, 1, 35)} [info] [sess=pfa-test] [v=0.0.0-test] cache hit 80% (800/1000 tok)`,
  `${T(0, 1, 47)} [info] [sess=pfa-test] [v=0.0.0-test] cache hit 95% (950/1000 tok)`,
  `${T(0, 2, 12)} [info] [sess=pfa-test] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
  `${T(0, 2, 15)} [info] [sess=pfa-test] [v=0.0.0-test] [acp-compress-obs] shrink 38% this-fold (~4000/10000 tok) · cumulative 65% (~7000/10000 tok) foldPoint=5 blocks=3 anchor≈200 tok (3 active blocks, sys excluded) postCtx≈3000 → next-request cache ceiling ≥85%`,
  `${T(0, 2, 18)} [info] [sess=pfa-test] [v=0.0.0-test] cache hit 82% (3280/4000 tok)`,
  `${T(0, 3, 2)} [info] [sess=pfa-test] [v=0.0.0-test] cache hit 99% (4950/5000 tok)`,
  `${T(0, 3, 6)} [info] [sess=pfa-test] [v=0.0.0-test] cache hit 99% (5050/5100 tok)`,
  `${T(0, 3, 8)} [info] [sess=pfa-test] [v=0.0.0-test] cache hit 99% (5150/5200 tok)`,
].join("\n") + "\n";
const scenBase = [
  { t: T(0, 0, 0), kind: "run-start", cell: "dsh-IC-IC-S0-CA", config: { egressPlane: false }, model: "test", version: "0.0.0-test" },
  { t: T(0, 0, 0.5), kind: "install-check", realCopy: true, version: "0.0.0-test" },
  { t: T(0, 0, 8), kind: "cache-flush", ok: true },
  { t: T(0, 0, 10), kind: "turn-start", label: "t1", expectNoFold: true },
  { t: T(0, 0, 20), kind: "final", label: "t1", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
  { t: T(0, 1, 0), kind: "proxy-restart", from: 262144, to: 16384 },
  { t: T(0, 1, 5), kind: "turn-start", label: "t2", expectFold: true },
  { t: T(0, 1, 40), kind: "final", label: "t2", text: "TITLE: GATE-MARK-S07-QUIMERA", expected: ["QUIMERA"], recalled: true },
  { t: T(0, 1, 45), kind: "turn-start", label: "t2b" },
  { t: T(0, 1, 50), kind: "final", label: "t2b", text: "DONE" },
  { t: T(0, 2, 0), kind: "turn-start", label: "t5", expectFold: true },
  { t: T(0, 2, 20), kind: "final", label: "t5", text: "TITLE: GATE-MARK-S07-QUIMERA\nTITLE: GATE-MARK-S40-KYRATHE\nDONE", expected: ["QUIMERA", "KYRATHE"], recalled: true },
  { t: T(0, 3, 0), kind: "turn-start", label: "t6" },
  { t: T(0, 3, 5), kind: "final", label: "t6", text: "OK" },
  { t: T(0, 3, 10), kind: "run-end" },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-ledger-selftest-"));
const recFile = path.join(tmp, "upstream.jsonl");
fs.writeFileSync(recFile, CALLS.flatMap((c) => [c.req, c.resp]).map((l) => JSON.stringify(l)).join("\n") + "\n");
const biliFile = path.join(tmp, "bili.log");
fs.writeFileSync(biliFile, BILILOG);
const scenFile = path.join(tmp, "scenario.jsonl");
const storageDir = path.join(tmp, "storage", "sessions");
fs.mkdirSync(storageDir, { recursive: true });
fs.writeFileSync(path.join(storageDir, "blk.json"), JSON.stringify({ blockId: "b1", summary: "acp-compress block: folded t1 reads" }) + "\n");

const readScen = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const run = (scenario, cellId, rec = recFile, base = baseline) => {
  const ledger = buildLedger({ recorder: readScen(rec), bililog: biliFile, scenario, cell: cellId });
  return evaluate({ ledger, cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] }, baseline: base, storageDir: path.join(tmp, "storage"), scenario });
};
// Recorder variant with NO usage in response bodies — forces the B layer onto
// the bili.log cacheReport fallback path (upstreams that don't echo usage,
// e.g. some relays; sglang itself does echo it).
const NU_BODY = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}";
const recFileNU = path.join(tmp, "upstream-nousage.jsonl");
fs.writeFileSync(recFileNU,
  CALLS.map((c) => ({ req: c.req, resp: { ...c.resp, body: NU_BODY, tail: undefined } }))
    .flatMap((c) => [c.req, c.resp]).map((l) => JSON.stringify(l)).join("\n") + "\n");

// ---- case 1: green S0 -------------------------------------------------------
// no-perf-baseline green path (G1/G2 collect); case 6 covers the enforce path
// with its own perfBase. Strip the seeded perf section so case 1 stays
// independent of which cells carry a baseline entry.
console.log("case 1: green S0 run → expect overall pass:");
const g = run(scenBase, "dsh-IC-IC-S0-CA", recFile, { ...baseline, perf: {} });
const expect = {
  D: { D1: "pass", D2: "pass", D3: "pass", D4: "collect", D5: "pass", D6: "pass", D7: "pass", D8: "collect", D10: "pass" },
  A: { A1: "pass", A2: "pass", A3: "pass", A7: "collect", A9: "collect", A4: "skip", A5: "skip", A6: "skip", A8: "skip", A11: "collect" },
  B: { B1: "pass", B2: "pass", B3: "pass", B4: "skip", B5: "skip", B6: "skip", B7: "skip", B8: "pass" },
  G: { G1: "collect", G2: "collect" },
  H: { H1: "pass", H2: "collect", H3: "pass", H4: "collect", H5: "skip", H6: "collect", H7: "skip", H8: "collect", H9: "skip" },
};
for (const [layer, asserts] of Object.entries(expect))
  for (const [id, status] of Object.entries(asserts))
    ok(g.layers[layer]?.[id]?.status === status, `${layer}${id} = ${status}`, `got ${g.layers[layer]?.[id]?.status} ${g.layers[layer]?.[id]?.detail ?? ""}`);
ok(g.overall === "pass", "overall = pass", g.overall);

// ---- case 2: red D6 (marker missed) -----------------------------------------
console.log("case 2: recall miss → expect D6 fail, overall fail:");
const miss = scenBase.map((s) => (s.label === "t2" ? { ...s, text: "DONE", recalled: false } : s));
const r = run(miss, "dsh-IC-IC-S0-CA");
ok(r.layers.D.D6.status === "fail", "D6 = fail", r.layers.D.D6.status);
ok(r.overall === "fail", "overall = fail", r.overall);

// ---- case 3: S3 rewind — red BY DESIGN (feature missing) --------------------
console.log("case 3: S3 rewind cell → expect B7 fail by design, overall fail:");
const rw = scenBase.concat([{ t: T(0, 3, 3), kind: "rewind", message: "user asked to withdraw the last message" }]);
const w = run(rw, "dsh-IC-IC-S3-CA");
ok(w.layers.B.B7.status === "fail", "B7 = fail (regression-first: 撤回未实现)", w.layers.B.B7.status);
ok(w.overall === "fail", "overall = fail", w.overall);

// ---- case 4: bililog cacheReport fallback (no usage on the wire) -------------
// Upstreams that don't echo usage in the response body (some relays) leave
// the B layer blind on the wire — it must still judge from bili.log
// "cache hit N%" reports.
console.log("case 4: no usage on wire → B layer judges from bili.log fallback:");
const nu = run(scenBase, "dsh-IC-IC-S0-CA", recFileNU);
ok(nu.layers.B.B8.status === "pass", "B8 = pass (fallback cold report 0%)", nu.layers.B.B8.status);
ok(nu.layers.B.B1.status === "pass" && nu.layers.B.B1.value?.hitSource === "bililog-cacheReport",
  "B1 = pass via bililog-cacheReport", `got ${nu.layers.B.B1.status} ${JSON.stringify(nu.layers.B.B1.value ?? {})}`);
ok(nu.layers.B.B2.status === "pass", "B2 = pass (fallback, no non-growth low hits)", nu.layers.B.B2.status);
ok(nu.layers.B.B3.status === "pass", "B3 = pass", nu.layers.B.B3.status);
ok(nu.overall === "pass", "overall = pass", nu.overall);

// ---- case 5: model cache flush failed → B8 precondition not met -----------
// Consecutive cells on a shared upstream share the boilerplate prefix, so a
// warm first call is environment contamination — not a bili verdict — unless
// the gate could flush the model cache first. Flush failed + first call warm
// (30% > 5% cold ceiling): B8 must record the measurement and collect.
console.log("case 5: flush failed + warm first call → B8 collect, overall pass:");
const recFileWarm = path.join(tmp, "upstream-warm.jsonl");
fs.writeFileSync(recFileWarm,
  CALLS.map((c, i) => ({ req: c.req, resp: { ...c.resp, ...(i === 0 ? { body: usage(100, 30), tail: undefined } : {}) } }))
    .flatMap((c) => [c.req, c.resp]).map((l) => JSON.stringify(l)).join("\n") + "\n");
const scenFlushBad = scenBase.map((e) => (e.kind === "cache-flush" ? { ...e, ok: false, detail: "HTTP 400 Flush cache failed." } : e));
const fl = run(scenFlushBad, "dsh-IC-IC-S0-CA", recFileWarm);
ok(fl.layers.B.B8.status === "collect", "B8 = collect (cold-start precondition not met)", fl.layers.B.B8.status);
ok(fl.layers.B.B8.value?.hitPct === 30, "B8 records the measured warm value", JSON.stringify(fl.layers.B.B8.value ?? {}));
ok(fl.overall === "pass", "overall = pass (no faked red)", fl.overall);

// ---- case 6: performance baseline — G1/G2 enforce once a perf entry exists --
// baseline.json's `perf` section is built by perf-baseline.mjs (median across
// runs). With an entry, G1/G2 switch collect → enforce (margin per
// thresholds.G*.margin). Synthetic ledger timings are small, so a huge
// baseline must pass and a tiny one must fail with an `exceeded` list.
console.log("case 6: perf baseline present → G1/G2 enforce (pass + fail paths):");
const perfCell = "dsh-IC-IC-S0-CA";
const perfBase = (lo) => ({ ...baseline, perf: { [perfCell]: { p50_ms: lo ? 1 : 1e9, p95_ms: lo ? 1 : 1e9, max_ms: lo ? 1 : 1e9, buckets: { "<=8k": lo ? 1 : 1e9 }, measured_at: "2026-12-01" } } });
const ledgerP = buildLedger({ recorder: readScen(recFile), bililog: biliFile, scenario: scenBase, cell: perfCell });
const cellP = { id: perfCell, s: "S0", c: "CA" };
const vBig = evaluate({ ledger: ledgerP, cell: cellP, baseline: perfBase(false), storageDir: path.join(tmp, "storage"), scenario: scenBase });
ok(vBig.layers.G.G1.status === "pass" && vBig.layers.G.G2.status === "pass", "huge baseline → G1+G2 pass", `${vBig.layers.G.G1.status}/${vBig.layers.G.G2.status}`);
const vTiny = evaluate({ ledger: ledgerP, cell: cellP, baseline: perfBase(true), storageDir: path.join(tmp, "storage"), scenario: scenBase });
ok(vTiny.layers.G.G1.status === "fail" && (vTiny.layers.G.G1.value?.exceeded ?? []).length > 0, "tiny baseline → G1 fail with exceeded list", `${vTiny.layers.G.G1.status} ${JSON.stringify(vTiny.layers.G.G1.value?.exceeded ?? [])}`);
ok(vTiny.layers.G.G2.status === "fail", "tiny baseline → G2 fail", vTiny.layers.G.G2.status);

// ---- case 7: H6 msgid identity plane ----------------------------------------
// Synthetic session indexes for a client-minting lane: self-generated h_ RAW
// ids present = fail (regression-first, owner ruling 2026-12-01); client/
// kernel ids only = pass; non-mint hosts = skip. Skipped subcase when the env
// has no sqlite writer (node:sqlite absent/flag-gated + no sqlite3 CLI).
console.log("case 7: H6 msgid identity plane (synthetic session index):");
let h6Writer = null;
try {
  const { DatabaseSync } = await import("node:sqlite");
  const probe = path.join(tmp, "h6-writer-probe.db");
  const p = new DatabaseSync(probe);
  p.exec("CREATE TABLE t(x TEXT);");
  p.close();
  fs.rmSync(probe, { force: true });
  h6Writer = { kind: "node", DatabaseSync };
} catch { /* try the CLI next */ }
if (!h6Writer) {
  const probe = path.join(tmp, "h6-writer-probe.db");
  const rr = spawnSync("sqlite3", [probe, "CREATE TABLE t(x TEXT);"]);
  if (rr.status === 0 && !rr.error) h6Writer = { kind: "cli" };
  fs.rmSync(probe, { force: true });
}
if (!h6Writer) {
  console.log("  (skipped — no sqlite writer: node:sqlite absent/flag-gated and sqlite3 CLI missing)");
} else {
  const mkDb = (dir, defs) => {
    fs.mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, "index.db");
    if (h6Writer.kind === "node") {
      const db = new h6Writer.DatabaseSync(dbPath);
      for (const [ddl, rows] of defs) { db.exec(ddl); for (const row of rows) db.exec(row); }
      db.close();
    } else {
      const sql = [defs.map(([ddl]) => ddl), ...defs.map(([, rows]) => rows)].flat().join("\n");
      spawnSync("sqlite3", [dbPath, sql]);
    }
    return dbPath;
  };
  const ledger7 = buildLedger({ recorder: readScen(recFile), bililog: biliFile, scenario: scenBase, cell: "dsh-IC-IC-S0-CA" });
  const runCell = (cellId, storageDir) =>
    evaluate({ ledger: ledger7, cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] }, baseline, storageDir, scenario: scenBase });
  // egress lane (C-B): self-generated h_ rows in egress_state → fail, sinks overall
  const rawDir = path.join(tmp, "h6-raw", "sessions");
  mkDb(rawDir, [[
    "CREATE TABLE egress_state (msgid TEXT, part_id TEXT);",
    ["INSERT INTO egress_state VALUES ('h_deadbeefdeadbeef', '');",
     "INSERT INTO egress_state VALUES ('h_0123456789abcdef', '');",
     "INSERT INTO egress_state VALUES ('acp_summary_k1', '');"],
  ]]);
  const h6raw = runCell("dsh-IC-IC-S0-CB", path.join(tmp, "h6-raw"));
  ok(h6raw.layers.H.H6.status === "fail", "H6 = fail (self-generated h_ rows, egress lane)", `${h6raw.layers.H.H6.status} ${h6raw.layers.H.H6.detail ?? ""}`);
  ok(h6raw.overall === "fail", "H6 fail sinks overall", h6raw.overall);
  // egress lane: client ids reached storage (egress_flow + egress_state) → pass
  const okDir = path.join(tmp, "h6-ok", "sessions");
  mkDb(okDir, [
    ["CREATE TABLE egress_flow (msgid TEXT, part_id TEXT);",
     ["INSERT INTO egress_flow VALUES ('dsh#msg-001', 'p1');", "INSERT INTO egress_flow VALUES ('dsh#msg-002', '');"]],
    ["CREATE TABLE egress_state (msgid TEXT, part_id TEXT);",
     ["INSERT INTO egress_state VALUES ('dsh#msg-001', 'p1');"]],
  ]);
  const h6ok = runCell("dsh-IC-IC-S0-CB", path.join(tmp, "h6-ok"));
  ok(h6ok.layers.H.H6.status === "pass", "H6 = pass (client ids reached storage)", `${h6ok.layers.H.H6.status} ${h6ok.layers.H.H6.detail ?? ""}`);
  // legacy lane (C-A): h_ rows in messages → fail
  const legDir = path.join(tmp, "h6-legacy", "sessions");
  mkDb(legDir, [["CREATE TABLE messages (msg_id TEXT);", ["INSERT INTO messages VALUES ('h_aaaaaaaaaaaaaaaa');"]]]);
  const h6leg = runCell("dsh-IC-IC-S0-CA", path.join(tmp, "h6-legacy"));
  ok(h6leg.layers.H.H6.status === "fail", "H6 = fail (h_ rows in messages, legacy lane)", h6leg.layers.H.H6.status);
  // non-mint host: the bit is neutral regardless of what is in storage
  const h6na = runCell("claude-AM-AM-S0-CA", path.join(tmp, "h6-raw"));
  ok(h6na.layers.H.H6.status === "skip", "H6 = skip for non-mint host (claude)", h6na.layers.H.H6.status);
  // H8 (LEGACY msgid channel) on the same synthetic storage: client ids =
  // accepted; h_-only / no signal = collect; judged for EVERY host (a "no
  // envelope" collect on claude is the #8117 coverage answer, not a skip).
  ok(h6ok.layers.H.H8.status === "pass", "H8 = pass (legacy channel: client ids reached storage)", `${h6ok.layers.H.H8.status} ${h6ok.layers.H.H8.detail ?? ""}`);
  ok(h6raw.layers.H.H8.status === "collect", "H8 = collect (no legacy envelope observed, h_-only storage)", h6raw.layers.H.H8.status);
  ok(h6leg.layers.H.H8.status === "collect", "H8 = collect (h_ rows only — content-derived, no legacy envelope)", h6leg.layers.H.H8.status);
  ok(h6na.layers.H.H8.status === "collect", "H8 = collect for non-mint host too (no skip — it IS the detection)", h6na.layers.H.H8.status);
  // H7 (NEW x_bili_env envelope) on the same storage: no envelope log lines
  // anywhere in BILILOG → in-scope cells (IC + egress-on) collect "no
  // x_bili_env", out-of-scope (CA = egress off) skip by design.
  ok(h6ok.layers.H.H7.status === "collect", "H7 = collect (in scope, no x_bili_env traffic)", `${h6ok.layers.H.H7.status} ${h6ok.layers.H.H7.detail ?? ""}`);
  ok(h6raw.layers.H.H7.status === "collect", "H7 = collect (no x_bili_env traffic)", h6raw.layers.H.H7.status);
  ok(h6leg.layers.H.H7.status === "skip", "H7 = skip (CA cell — envelope needs the egress plane)", h6leg.layers.H.H7.status);
  ok(h6na.layers.H.H7.status === "skip", "H7 = skip (CA cell, non-mint host)", h6na.layers.H.H7.status);
}

// ---- case 8: H8 LEGACY msgid channel — bili.log signal paths (#8117) ---------
// The legacy channel is stripped before the model upstream (verified: 0
// biliMsgIds / x-bili-msg-ids in every recorder upstream.jsonl), so the
// evidence is server-side: storage ids OR [msgid]/[2x2] log signals in
// bili.log under the storage roots.
console.log("case 8: H8 legacy msgid channel (log-signal paths):");
{
  const h8Ledger = buildLedger({ recorder: readScen(recFile), bililog: biliFile, scenario: scenBase, cell: "dsh-IC-IC-S0-CB" });
  const runH8 = (cellId, dir) =>
    evaluate({ ledger: h8Ledger, cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] }, baseline, storageDir: dir, scenario: scenBase });
  const mkLog = (name, lines) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "bili.log"), lines.join("\n") + "\n");
    return dir;
  };
  const L = (s) => `2026-12-02T10:00:00.000 [info] [v=0.1.218] [2x2:openai] ${s}`;
  // (a) stage-0 anchor log, no db → accepted via log evidence → pass
  const va = runH8("dsh-IC-IC-S0-CB", mkLog("h8-a", [L("stage-0 anchor (new=3, gone=0) — anchor: egress-on, 3/8 ids new (msg frontier 5)")]));
  ok(va.layers.H.H8.status === "pass", "H8 = pass (stage-0 anchor log, no db)", `${va.layers.H.H8.status} ${va.layers.H.H8.detail ?? ""}`);
  // (b) R3 identity fault → fail (declared dual-channel, wiring broken)
  const vb = runH8("pi-IC-IC-S0-CB", mkLog("h8-b", [L("R3 identity fault — strike 1/3 in window (len 5 != 4) — 400 sent; the sid latches to the legacy path after 2 more")]));
  ok(vb.layers.H.H8.status === "fail" && /R3/.test(vb.layers.H.H8.detail ?? ""), "H8 = fail (R3 identity fault)", `${vb.layers.H.H8.status}`);
  ok(vb.overall === "fail", "H8 fail sinks overall", vb.overall);
  // (c) rollout off → fail (client sends, install flag off)
  const vc = runH8("dsh-IC-IC-S0-CB", mkLog("h8-c", ["2026-12-02T10:00:00.000 [info] [v=0.1.218] [msgid] openai-wire biliMsgIds present but pluginLaneServerHistory rollout is off for this install — field stamped, not pinned"]));
  ok(vc.layers.H.H8.status === "fail" && /rollout/.test(vc.layers.H.H8.detail ?? ""), "H8 = fail (rollout off)", `${vc.layers.H.H8.status}`);
  // (d) pin rejected, never pinned → fail (sent but wiring wrong)
  const vd = runH8("opencode-IC-IC-S0-CB", mkLog("h8-d", ["2026-12-02T10:00:00.000 [warn] [v=0.1.218] [msgid] openai-wire pin rejected (length 5 != 4) — falling back to content-derived ids (#4491/#5825)"]));
  ok(vd.layers.H.H8.status === "fail" && /wiring wrong/.test(vd.layers.H.H8.detail ?? ""), "H8 = fail (sent but never pinned)", `${vd.layers.H.H8.status} ${vd.layers.H.H8.detail ?? ""}`);
  // (e) tail form on an empty ledger only → collect (#7574 benign, not a fault)
  const ve = runH8("dsh-IC-IC-S0-CB", mkLog("h8-e", ["2026-12-02T10:00:00.000 [warn] [v=0.1.218] [msgid] openai-wire tail form on an empty ledger — nothing to anchor against"]));
  ok(ve.layers.H.H8.status === "collect", "H8 = collect (tail-only, not a fault)", `${ve.layers.H.H8.status}`);
  // (f) no log, no db → collect "no envelope" (the non-plugin-host answer)
  fs.mkdirSync(path.join(tmp, "h8-f"), { recursive: true });
  const vf = runH8("claude-AM-AM-S0-CA", path.join(tmp, "h8-f"));
  ok(vf.layers.H.H8.status === "collect" && /no Envelope observed/.test(vf.layers.H.H8.detail ?? ""), "H8 = collect (no legacy envelope observed)", `${vf.layers.H.H8.status} ${vf.layers.H.H8.detail ?? ""}`);
  // (g) GA wire → skip (content-derived by design, #6525 v1)
  const vg = runH8("dsh-GA-GA-S0-CA", path.join(tmp, "h8-f"));
  ok(vg.layers.H.H8.status === "skip", "H8 = skip (GA wire)", vg.layers.H.H8.status);
}

// ---- case 9: H7 NEW x_bili_env envelope — bili.log ladder (#8117) ------------
// PR #7983 / discussions #7978 v5. Server-side observable surface (verified
// against origin/master): accepted turns log "envelope: create/append/
// minimal body spliced" (info); reanchor/replay log warns (envelope.ts);
// the 400 FAULT bodies (malformed / gate-off drift / wrong-lane) are written
// to the response but NOT logged as of origin/master — those ladder branches
// are synthetic here (dormant until the owner adds the log line, #8117).
console.log("case 9: H7 new x_bili_env envelope (log ladder):");
{
  const b9 = { ...baseline, perf: {} };
  const h9Ledger = buildLedger({ recorder: readScen(recFile), bililog: biliFile, scenario: scenBase, cell: "dsh-IC-IC-S0-CB" });
  const runH9 = (cellId, dir) =>
    evaluate({ ledger: h9Ledger, cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] }, baseline: b9, storageDir: dir, scenario: scenBase });
  const EL = (lvl, s) => `2026-12-02T10:00:00.000 [${lvl}] [v=0.1.218] [sess=pfa-test] [2x2:openai] ${s}`;
  const mkEnvLog = (name, lines) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    if (lines.length) fs.writeFileSync(path.join(dir, "bili.log"), lines.join("\n") + "\n");
    return dir;
  };
  // (a) accepted create → pass (H8 collects alongside). Note: overall is NOT
  // asserted here — the log-only fixture has no session storage, so H1 (S0
  // storage-content bit) is red by environment; case 9 isolates the H7 ladder.
  const a = runH9("dsh-IC-IC-S0-CB", mkEnvLog("h9-a", [EL("info", "envelope: create entries=5 element(s) — ids pinned positionally (#7978 v5, no h_ fallback)")]));
  ok(a.layers.H.H7.status === "pass", "H7 = pass (envelope create accepted)", `${a.layers.H.H7.status} ${a.layers.H.H7.detail ?? ""}`);
  ok(a.layers.H.H8.status === "collect", "H8 = collect alongside (no legacy signals in the same log)", a.layers.H.H8.status);
  // (b) append + a reanchor recovery turn → pass (reanchor alongside accepted = normal fold recovery)
  const b = runH9("dsh-IC-IC-S0-CB", mkEnvLog("h9-b", [
    EL("warn", "[envelope][pfa-test] anchor x_abc123 not in the live ledger (40 rows) — 400, client re-creates"),
    EL("info", "envelope: create entries=5 element(s) — ids pinned positionally (#7978 v5, no h_ fallback)"),
    EL("info", "envelope: append anchor=x_abc123 tail=2 element(s) — ids anchored at the tail"),
  ]));
  ok(b.layers.H.H7.status === "pass" && /reanchor/.test(b.layers.H.H7.detail ?? ""), "H7 = pass with reanchor recovery noted", `${b.layers.H.H7.status} ${b.layers.H.H7.detail ?? ""}`);
  // (c) malformed → fail (wiring/version wrong; client bails to legacy lane)
  const c9 = runH9("pi-IC-IC-S0-CB", mkEnvLog("h9-c", [EL("warn", "envelope_malformed — entry 2: msg must be an OpenAI wire message (client/server version skew)")]));
  ok(c9.layers.H.H7.status === "fail" && /malformed/.test(c9.layers.H.H7.detail ?? ""), "H7 = fail (envelope_malformed)", `${c9.layers.H.H7.status} ${c9.layers.H.H7.detail ?? ""}`);
  ok(c9.overall === "fail", "H7 fail sinks overall", c9.overall);
  // (d) gate-off drift → fail (client sends the envelope where the gate is off)
  const d9 = runH9("pi-IC-IC-S0-CB", mkEnvLog("h9-d", [EL("warn", "envelope_malformed — x_bili_env present while the egress envelope gate is off")]));
  ok(d9.layers.H.H7.status === "fail" && /gate is off/.test(d9.layers.H.H7.detail ?? ""), "H7 = fail (gate-off config drift)", `${d9.layers.H.H7.status} ${d9.layers.H.H7.detail ?? ""}`);
  // (e) wrong lane → fail (envelope on a non-OpenAI wire)
  const e9 = runH9("pi-AM-AM-S0-CB", mkEnvLog("h9-e", [EL("warn", "envelope_malformed — x_bili_env is only accepted on the OpenAI lane (v1)")]));
  ok(e9.layers.H.H7.status === "fail" && /OpenAI lane/.test(e9.layers.H.H7.detail ?? ""), "H7 = fail (wrong lane)", `${e9.layers.H.H7.status} ${e9.layers.H.H7.detail ?? ""}`);
  // (f) reanchor only, never accepted → fail (stuck re-looping)
  const f9 = runH9("dsh-IC-IC-S0-CB", mkEnvLog("h9-f", [EL("warn", "[envelope][pfa-test] replay: all 3 append id(s) already in the ledger — 400, client re-syncs")]));
  ok(f9.layers.H.H7.status === "fail" && /stuck/.test(f9.layers.H.H7.detail ?? ""), "H7 = fail (reanchor-only, never accepted)", `${f9.layers.H.H7.status} ${f9.layers.H.H7.detail ?? ""}`);
  // (g) in-scope cell (IC + egress on), no envelope traffic → collect (the "which clients lack it" answer)
  const g9 = runH9("dsh-IC-IC-S0-CB", mkEnvLog("h9-g", []));
  ok(g9.layers.H.H7.status === "collect" && /no x_bili_env observed/.test(g9.layers.H.H7.detail ?? ""), "H7 = collect (host does not attach the envelope)", `${g9.layers.H.H7.status} ${g9.layers.H.H7.detail ?? ""}`);
  // (h) out-of-scope cell (CA = egress off), no traffic → skip by design
  const h9 = runH9("dsh-IC-IC-S0-CA", mkEnvLog("h9-h", []));
  ok(h9.layers.H.H7.status === "skip", "H7 = skip (egress-off cell)", h9.layers.H.H7.status);
}

// ---- case 10: D10 output-budget wire fidelity (gate B-9) --------------------
// case 1 already pins the pass path (IC wire, canonical max_completion_tokens).
// Here: a cap that rides ONLY on a non-canonical field for the wire (max_tokens
// on the IR/responses wire) is silently ignored upstream → D10 fail.
console.log("case 10: D10 output-budget wire fidelity (non-canonical field → fail):");
{
  const recD10bad = path.join(tmp, "upstream-d10bad.jsonl");
  fs.writeFileSync(recD10bad,
    CALLS.map((c) => ({ ...c.req, path: "/v1/responses", body: { ...c.req.body, max_completion_tokens: undefined, max_tokens: 4096 } }))
      .concat(CALLS.map((c) => c.resp)).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const b10 = { ...baseline, perf: {} };
  const l10 = buildLedger({ recorder: readScen(recD10bad), bililog: biliFile, scenario: scenBase, cell: "dsh-IR-IR-S0-CA" });
  const r10 = evaluate({ ledger: l10, cell: { id: "dsh-IR-IR-S0-CA", s: "S0", c: "CA" }, baseline: b10, storageDir: path.join(tmp, "storage"), scenario: scenBase });
  ok(r10.layers.D.D10.status === "fail", "D10 = fail (max_tokens on IR wire = non-canonical-only)", `${r10.layers.D.D10.status} ${r10.layers.D.D10.detail ?? ""}`);
  ok((r10.layers.D.D10.value?.violations ?? []).some((v) => v.issue === "non-canonical-only"), "D10 violation = non-canonical-only", JSON.stringify(r10.layers.D.D10.value?.violations?.[0]));
}

// ---- case 11: A11 degenerate-terminal retry recovery (gate B-8) -------------
// A request carrying the continuation nudge is, by definition, a #7666 retry
// (the nudge is never persisted into session state, so no context-echo false
// positive). The retry must be ANSWERED upstream: 2xx → pass; 4xx/5xx → fail,
// because bili then passes the empty turn through to the host — exactly the
// failure #7666 exists to prevent. No retry in the batch → collect (pinned by
// case 1's A11 expectation).
console.log("case 11: A11 degenerate-terminal retry (recovered → pass / rejected → fail):");
{
  const withNudge = (c, i) => ({ ...c.req, body: { ...c.req.body, messages: [...c.req.body.messages, { role: "user", content: `${DEGENERATE_RETRY_MARKER} Continue now.` }] } });
  const runA11 = (rec, rejectIdx) => {
    const l = buildLedger({ recorder: readScen(rec), bililog: biliFile, scenario: scenBase, cell: "dsh-IC-IC-S0-CA" });
    return evaluate({ ledger: l, cell: { id: "dsh-IC-IC-S0-CA", s: "S0", c: "CA" }, baseline: { ...baseline, perf: {} }, storageDir: path.join(tmp, "storage"), scenario: scenBase });
  };
  // pass path: the retry (call index 4) is answered 200.
  const recA11ok = path.join(tmp, "upstream-a11ok.jsonl");
  fs.writeFileSync(recA11ok, CALLS.map((c, i) => (i === 4 ? withNudge(c, i) : c.req)).concat(CALLS.map((c) => c.resp)).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const r11a = runA11(recA11ok, null);
  ok(r11a.layers.A.A11.status === "pass", "A11 = pass (retry answered 2xx)", `${r11a.layers.A.A11.status} ${r11a.layers.A.A11.detail ?? ""}`);
  // fail path: the retry is rejected upstream (429) — empty turn passes through.
  const recA11bad = path.join(tmp, "upstream-a11bad.jsonl");
  fs.writeFileSync(recA11bad, CALLS.map((c, i) => (i === 4 ? withNudge(c, i) : c.req)).concat(CALLS.map((c, i) => (i === 4 ? { ...c.resp, status: 429 } : c.resp))).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const r11b = runA11(recA11bad, 4);
  ok(r11b.layers.A.A11.status === "fail", "A11 = fail (retry rejected upstream)", `${r11b.layers.A.A11.status} ${r11b.layers.A.A11.detail ?? ""}`);
  ok(r11b.overall === "fail", "overall = fail (A11 is an owned perCell bit)", r11b.overall);
}

// ---- case 12: B-10 perf baseline auto-promotion (manifest scan) -------------
// perf-baseline.mjs --auto must promote a baseline ONLY for cells that
// (a) have no perf entry yet, (b) ended overall pass/warn, and (c) show no
// fail bit in D/A/B — perf numbers from a functionally red run must not
// become the gate bar. Dry-run mode: nothing may be written to baseline.json.
console.log("case 12: B-10 perf-baseline --auto promotion filters:");
{
  const PERF = path.join(HERE, "perf-baseline.mjs");
  const mkRun = (dir, cellId, verdict, redD2) => {
    fs.mkdirSync(dir, { recursive: true });
    const calls = [
      { t: "2026-12-02T00:00:00.000Z", kind: "call", seq: 1, path: "/v1/chat/completions", wire: "IC", ms: 1000, promptChars: 1000 },
      { t: "2026-12-02T00:00:05.000Z", kind: "call", seq: 2, path: "/v1/chat/completions", wire: "IC", ms: 2000, promptChars: 1000 },
      { t: "2026-12-02T00:00:10.000Z", kind: "call", seq: 3, path: "/v1/chat/completions", wire: "IC", ms: 3000, promptChars: 40000 },
      { t: "2026-12-02T00:00:15.000Z", kind: "call", seq: 4, path: "/v1/chat/completions", wire: "IC", ms: 4000, promptChars: 40000 },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n";
    fs.writeFileSync(path.join(dir, "run.jsonl"), calls);
    // cell field mirrors assert.mjs's verdicts layout (assert.mjs:869)
    fs.writeFileSync(path.join(dir, "verdicts.json"), JSON.stringify({
      cell: cellId,
      overall: verdict,
      layers: { D: redD2 ? { D2: { status: "fail" } } : {} },
    }));
  };
  const gDir = path.join(tmp, "b10-green");
  const rDir = path.join(tmp, "b10-red");
  mkRun(gDir, "alpha-IC-IC-S4-CA", "pass", false);
  mkRun(rDir, "beta-IC-IC-S4-CB", "fail", true);
  const tsv = path.join(tmp, "b10-manifest.tsv");
  fs.writeFileSync(tsv,
    `alpha-IC-IC-S4-CA\t0\tpass\t60s\t${gDir}\n` +
    `beta-IC-IC-S4-CB\t1\tfail\t60s\t${rDir}\n` +
    `gamma-IC-IC-S5-CA\t1\tfail\t60s\t${path.join(tmp, "b10-missing")}\n`);
  const before = fs.readFileSync(path.join(REPO, "gate-reports", "baseline.json"), "utf8");
  const run12 = spawnSync(process.execPath, [PERF, "--auto", "--manifest", tsv], { encoding: "utf8" });
  ok(run12.status === 0, "perf-baseline --auto exits 0 (dry run)", `rc=${run12.status} ${run12.stderr?.slice(0, 200)}`);
  ok(run12.stdout.includes("alpha-IC-IC-S4-CA"), "green cell (pass, D/A/B clean) is promotable", run12.stdout.slice(0, 300));
  ok(!run12.stdout.includes("beta-IC-IC-S4-CB"), "functionally red cell is NOT promoted", "");
  ok(!run12.stdout.includes("gamma-IC-IC-S5-CA"), "cell without run artifacts is NOT promoted", "");
  ok(run12.stdout.includes("1 promotable"), "promotion count line reports exactly 1", run12.stdout.split("\n")[0]);
  const after = fs.readFileSync(path.join(REPO, "gate-reports", "baseline.json"), "utf8");
  ok(before === after, "dry-run mode writes nothing to baseline.json", "");
  // a manifest with only non-promotable rows → "nothing to do"
  const tsv2 = path.join(tmp, "b10-manifest2.tsv");
  fs.writeFileSync(tsv2, `beta-IC-IC-S4-CB\t1\tfail\t60s\t${rDir}\n`);
  const run12b = spawnSync(process.execPath, [PERF, "--auto", "--manifest", tsv2], { encoding: "utf8" });
  ok(run12b.status === 0 && run12b.stdout.includes("nothing to do"), "all-blocked manifest → nothing to do, exit 0", `rc=${run12b.status}`);
}

// ---- case 13: D8 pck (prompt_cache_key) egress plane (gate B-5) -------------
// The gate always runs the DEFAULT config (promptCache.routing disabled), so
// bili must never mint its own key. R1: AM egress must not carry pck (leak).
// R2: churn (A,B,A across main calls) = the per-conversation id is not stable.
// R3: a key that first appears MID-lane-segment is a bili injection (clients
// send from turn 1). R4: dsh/pi/codex send their own key on the responses
// lane — expected-but-absent breaks the verbatim-forward contract.
console.log("case 13: D8 pck plane (leak / churn / mid-lane / not-forwarded):");
{
  const pckBody = (c, v) => ({ ...c.req, body: { ...c.req.body, ...(v ? { prompt_cache_key: v } : {}) } });
  const runD8 = (rec, id) => {
    const l = buildLedger({ recorder: readScen(rec), bililog: biliFile, scenario: scenBase, cell: id });
    return evaluate({ ledger: l, cell: { id, s: "S0", c: "CA" }, baseline: { ...baseline, perf: {} }, storageDir: path.join(tmp, "storage"), scenario: scenBase });
  };
  // a) IR lane, stable client key from the first call → pass.
  const recA = path.join(tmp, "upstream-d8a.jsonl");
  fs.writeFileSync(recA, CALLS.map((c) => pckBody(c, "pi-uuid-1")).concat(CALLS.map((c) => c.resp)).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const rA = runD8(recA, "dsh-IR-IR-S0-CA");
  ok(rA.layers.D.D8.status === "pass", "D8 = pass (stable client pck from first IR call)", `${rA.layers.D.D8.status} ${rA.layers.D.D8.detail ?? ""}`);
  ok(rA.layers.D.D8.value?.pckCalls === CALLS.length, "D8 counts every pck call", String(rA.layers.D.D8.value?.pckCalls));
  // b) AM lane carrying pck → fail (the proxy must consume it; leak = corruption).
  const recB = path.join(tmp, "upstream-d8b.jsonl");
  fs.writeFileSync(recB, CALLS.map((c) => ({ ...pckBody(c, "sess-1"), path: "/v1/messages" })).concat(CALLS.map((c) => c.resp)).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const rB = runD8(recB, "claude-AM-AM-S0-CA");
  ok(rB.layers.D.D8.status === "fail", "D8 = fail (pck on AM egress = leak)", `${rB.layers.D.D8.status}`);
  ok((rB.layers.D.D8.value?.violations ?? []).some((v) => v.issue === "pck-on-AM-GA"), "D8 violation = pck-on-AM-GA", JSON.stringify(rB.layers.D.D8.value?.violations?.[0]));
  // c) mid-lane first appearance → fail (bili injection under default-disabled).
  const recC = path.join(tmp, "upstream-d8c.jsonl");
  fs.writeFileSync(recC, CALLS.map((c, i) => pckBody(c, i >= 3 ? "sess-1" : undefined)).concat(CALLS.map((c) => c.resp)).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const rC = runD8(recC, "dsh-IC-IC-S0-CA");
  ok(rC.layers.D.D8.status === "fail", "D8 = fail (pck appears mid-lane = injection)", `${rC.layers.D.D8.status}`);
  ok((rC.layers.D.D8.value?.violations ?? []).some((v) => v.issue === "pck-mid-lane"), "D8 violation = pck-mid-lane", JSON.stringify(rC.layers.D.D8.value?.violations?.[0]));
  // d) churn A,B,A → fail (per-conversation id not stable).
  const recD = path.join(tmp, "upstream-d8d.jsonl");
  fs.writeFileSync(recD, CALLS.map((c, i) => pckBody(c, ["a", "a", "b", "a"][Math.min(i, 3)])).concat(CALLS.map((c) => c.resp)).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const rD = runD8(recD, "dsh-IR-IR-S0-CA");
  ok(rD.layers.D.D8.status === "fail", "D8 = fail (pck churn A,B,A)", `${rD.layers.D.D8.status}`);
  ok((rD.layers.D.D8.value?.violations ?? []).some((v) => v.issue === "pck-churn"), "D8 violation = pck-churn", JSON.stringify(rD.layers.D.D8.value?.violations?.[0]));
  // e) dsh on the IR lane but the client key never reaches the egress → fail (verbatim-forward broken).
  const recE = path.join(tmp, "upstream-d8e.jsonl");
  fs.writeFileSync(recE, CALLS.map((c) => ({ ...c.req, path: "/v1/responses" })).concat(CALLS.map((c) => c.resp)).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const rE = runD8(recE, "dsh-IR-IR-S0-CA");
  ok(rE.layers.D.D8.status === "fail", "D8 = fail (dsh IR lane, key never forwarded)", `${rE.layers.D.D8.status}`);
  ok((rE.layers.D.D8.value?.violations ?? []).some((v) => v.issue === "pck-not-forwarded"), "D8 violation = pck-not-forwarded", JSON.stringify(rE.layers.D.D8.value?.violations?.[0]));
  // f) monotonic value change across a session restart is LEGAL (no churn) → pass.
  const recF = path.join(tmp, "upstream-d8f.jsonl");
  fs.writeFileSync(recF, CALLS.map((c, i) => pckBody(c, i < 4 ? "sess-1" : "sess-2")).concat(CALLS.map((c) => c.resp)).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const rF = runD8(recF, "pi-IR-IR-S4-CA");
  ok(rF.layers.D.D8.status === "pass", "D8 = pass (monotonic session-restart value change is legal)", `${rF.layers.D.D8.status} ${rF.layers.D.D8.detail ?? ""}`);
}

// ---- case 14: P1 egress-wire fidelity (协议转换门禁) ------------------------
// P1 asserts the egress wire bili actually renders (recorder truth, per call)
// follows the session's DECLARED wire sequence: the door wire (cell.iw) at
// start, then each mid-session wire-switch's `to`. Case 1 already pins the
// diagonal pass path; here we pin the S6 cross-wire path and the divergence
// red (a switch the egress failed to honor).
console.log("case 14: P1 egress-wire fidelity (diagonal / cross-wire / divergence):");
// P1 rides on case 1's green diagonal run: every egress call stays on IC.
ok(g.layers.P?.P1?.status === "pass", "P1 = pass (diagonal IC cell, all egress on the declared wire)", JSON.stringify(g.layers.P?.P1));
// A req/resp pair on an explicit egress path (wire = f(path) per ledger.wireOf).
const mkCall = (seq, hm, path) => ({
  req: { seq, tag: "req", t: T(0, hm[0], hm[1]), method: "POST", path, headers: {},
    body: { model: "test", messages: [{ role: "user", content: "x" }], tools: [{ type: "function", function: { name: "read" } }] } },
  resp: { seq, tag: "resp", t: T(0, hm[0], hm[1] + 1), status: 200, ms: 900, bytes: 10,
    body: JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 0 } } }) },
});
const s6Scen = [
  { t: T(0, 0, 0), kind: "run-start", cell: "dsh-IC-IR-S6-CB", config: { egressPlane: true }, model: "test", version: "0.0.0-test" },
  { t: T(0, 0, 2), kind: "wire-switch", n: 1, from: "IC", to: "IR" },
  { t: T(0, 0, 8), kind: "wire-switch", n: 2, from: "IR", to: "IC" },
  { t: T(0, 0, 12), kind: "run-end" },
];
const recS6 = (paths) => {
  const f = path.join(tmp, `upstream-s6-${paths.join("").replaceAll("/", "_")}.jsonl`);
  fs.writeFileSync(f, paths.map((p, i) => mkCall(i + 1, [1 + i, 0, 0], p)).flatMap((c) => [c.req, c.resp]).map((l) => JSON.stringify(l)).join("\n") + "\n");
  return f;
};
const runS6 = (recFileX, cellId) => {
  const ledger = buildLedger({ recorder: readScen(recFileX), bililog: biliFile, scenario: s6Scen, cell: cellId });
  return evaluate({ ledger, cell: { id: cellId, s: "S6", c: "CB" }, baseline: { ...baseline, perf: {} }, storageDir: path.join(tmp, "storage"), scenario: s6Scen });
};
// b) the switch is honored: egress rides IC → IR → IC, matching the declared seq.
const rP1pass = runS6(recS6(["/v1/chat/completions", "/v1/chat/completions", "/v1/responses", "/v1/responses", "/v1/chat/completions", "/v1/chat/completions"]), "dsh-IC-IR-S6-CB");
ok(rP1pass.layers.P?.P1?.status === "pass", "P1 = pass (S6 switch honored: egress IC→IR→IC matches the declared sequence)", JSON.stringify(rP1pass.layers.P?.P1));
// c) the switch is NOT honored: egress stays on IC through the whole run, but
// the scenario declared an IC→IR switch — the outbound stopped rendering the
// declared wire. This is the red the gate exists to force closed.
const rP1fail = runS6(recS6(["/v1/chat/completions", "/v1/chat/completions", "/v1/chat/completions", "/v1/chat/completions", "/v1/chat/completions", "/v1/chat/completions"]), "dsh-IC-IR-S6-CB");
ok(rP1fail.layers.P?.P1?.status === "fail", "P1 = fail (declared IC→IR switch never rendered — egress stuck on IC)", JSON.stringify(rP1fail.layers.P?.P1));
ok(rP1fail.overall === "fail", "P1 divergence flips overall to fail (owned perCell bit)", rP1fail.overall);
// d) no egress traffic → collect (nothing observed to judge).
const rP1empty = (function () {
  const f = path.join(tmp, "upstream-s6-empty.jsonl");
  fs.writeFileSync(f, "");
  const ledger = buildLedger({ recorder: readScen(f), bililog: biliFile, scenario: s6Scen, cell: "dsh-IC-IR-S6-CB" });
  return evaluate({ ledger, cell: { id: "dsh-IC-IR-S6-CB", s: "S6", c: "CB" }, baseline: { ...baseline, perf: {} }, storageDir: path.join(tmp, "storage"), scenario: s6Scen });
})();
ok(rP1empty.layers.P?.P1?.status === "collect", "P1 = collect (no egress calls observed)", JSON.stringify(rP1empty.layers.P?.P1));

// ---- report rendering smoke --------------------------------------------------
console.log("report rendering:");
const sum = renderSummary(g);
ok(sum.includes("dsh-IC-IC-S0-CA") && sum.includes("overall: **pass**"), "summary.md renders cell + overall");
const cov = { "dsh-IC-IC-S0-CA": { layers: { A: { A2: "pass" } } } };
const covMd = renderCoverage(m, cov);
ok(covMd.includes("dsh-IC-IC-S0-CA") && covMd.includes("✅") && covMd.includes("222"), "coverage.md renders table + legend + 222 valid total");

// ---- case 15: H9 block coord immutability (#8242) + state<->flow reconciliation (#8312) ----
// Synthetic egress_block_flow: coords are a BIRTH fact — every U/D row must
// carry the I-row coords unchanged. A U that moves them = the per-turn
// re-derivation the carry-forward killed (#8242: covered rids are one-shot, a
// fold D-retires them, re-resolution collapses to 0/0 + spurious U + clobbers
// the stored birth value). #8312 adds the materialized-state side: twin count
// vs the flow replay, dense pos, and the cross-plane watermark join. Skipped
// subcase without a sqlite writer (same env gate as case 7).
console.log("case 15: H9 block coord immutability (synthetic egress_block_flow):");
if (!h6Writer) {
  console.log("  (skipped — no sqlite writer: node:sqlite absent/flag-gated and sqlite3 CLI missing)");
} else {
  const mkBlockDb = (dir, defs) => {
    fs.mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, "index.db");
    if (h6Writer.kind === "node") {
      const db = new h6Writer.DatabaseSync(dbPath);
      for (const [ddl, rows] of defs) { db.exec(ddl); for (const row of rows) db.exec(row); }
      db.close();
    } else {
      const sql = [defs.map(([ddl]) => ddl), ...defs.map(([, rows]) => rows)].flat().join("\n");
      spawnSync("sqlite3", [dbPath, sql]);
    }
    return dbPath;
  };
  const coordLedger = buildLedger({ recorder: readScen(recFile), bililog: biliFile, scenario: scenBase, cell: "dsh-IC-IC-S0-CB" });
  const runCoord = (cellId, dir) =>
    evaluate({ ledger: coordLedger, cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] }, baseline, storageDir: dir, scenario: scenBase });
  const FLOW_DDL = "CREATE TABLE egress_block_flow (session_id TEXT, op_seq INTEGER, row_type TEXT, block_id TEXT, flow_op_seq INTEGER, payload TEXT);";
  const STATE_DDL = "CREATE TABLE egress_block_state (session_id TEXT, block_id TEXT, pos INTEGER);";
  const MSGFLOW_DDL = "CREATE TABLE egress_flow (session_id TEXT, op_seq INTEGER);";
  const P = (sm, ss, em, es, extra) => JSON.stringify({ startMsgid: sm, startSeq: ss, endMsgid: em, endSeq: es, active: true, ...(extra ?? {}) });
  // (a) healthy plane: b1 I + U (coords identical, active flips), b2 I + U + D
  // (terminal reaped carries the same coords) → pass.
  const goodDir = path.join(tmp, "h9-good", "sessions");
  mkBlockDb(goodDir, [[FLOW_DDL, [
    `INSERT INTO egress_block_flow VALUES ('s1', 1, 'I', 'b1', 1, '${P("a", 1, "c", 3)}');`,
    `INSERT INTO egress_block_flow VALUES ('s1', 2, 'U', 'b1', 2, '${P("a", 1, "c", 3, { active: false })}');`,
    `INSERT INTO egress_block_flow VALUES ('s1', 3, 'I', 'b2', 3, '${P("e", 5, "h", 8)}');`,
    `INSERT INTO egress_block_flow VALUES ('s1', 4, 'U', 'b2', 4, '${P("e", 5, "h", 8)}');`,
    `INSERT INTO egress_block_flow VALUES ('s1', 5, 'D', 'b2', 5, '${P("e", 5, "h", 8, { reaped: true })}');`,
  ]]]);
  const h9good = runCoord("dsh-IC-IC-S0-CB", path.join(tmp, "h9-good"));
  ok(h9good.layers.H.H9.status === "pass", "H9 = pass (U/D rows carry the I-row coords)", `${h9good.layers.H.H9.status} ${h9good.layers.H.H9.detail ?? ""}`);
  ok(h9good.layers.H.H9.value?.blocks === 2 && h9good.layers.H.H9.value?.uRows === 2 && h9good.layers.H.H9.value?.dRows === 1, "H9 value counts blocks/U/D", JSON.stringify(h9good.layers.H.H9.value));
  // (b) the #8242 shape: a U whose coords collapsed to 0/0 after the fold →
  // fail, sinks overall.
  const badDir = path.join(tmp, "h9-bad", "sessions");
  mkBlockDb(badDir, [[FLOW_DDL, [
    `INSERT INTO egress_block_flow VALUES ('s2', 1, 'I', 'b3', 1, '${P("a", 1, "c", 3)}');`,
    `INSERT INTO egress_block_flow VALUES ('s2', 2, 'U', 'b3', 2, '${P(null, 0, null, 0)}');`,
  ]]]);
  const h9bad = runCoord("dsh-IC-IC-S0-CB", path.join(tmp, "h9-bad"));
  ok(h9bad.layers.H.H9.status === "fail" && /#8242/.test(h9bad.layers.H.H9.detail ?? ""), "H9 = fail (U moved coords off the I row)", `${h9bad.layers.H.H9.status} ${h9bad.layers.H.H9.detail ?? ""}`);
  ok(h9bad.overall === "fail", "H9 fail sinks overall", h9bad.overall);
  // (c) C-A cell: the block ledger is not legacy storage → skip.
  const h9ca = runCoord("dsh-IC-IC-S0-CA", path.join(tmp, "h9-good"));
  ok(h9ca.layers.H.H9.status === "skip", "H9 = skip (C-A legacy cell)", h9ca.layers.H.H9.status);
  // (d) plane not armed (no egress_block_flow table) → skip.
  const plainDir = path.join(tmp, "h9-plain", "sessions");
  mkBlockDb(plainDir, [["CREATE TABLE egress_flow (msgid TEXT, part_id TEXT);", ["INSERT INTO egress_flow VALUES ('s3#m1', '');"]]]);
  const h9plain = runCoord("dsh-IC-IC-S0-CB", path.join(tmp, "h9-plain"));
  ok(h9plain.layers.H.H9.status === "skip" && /not armed/.test(h9plain.layers.H.H9.detail ?? ""), "H9 = skip (egress block plane not armed)", `${h9plain.layers.H.H9.status} ${h9plain.layers.H.H9.detail ?? ""}`);
  // (e) table present but empty (lazy plane) → collect.
  const lazyDir = path.join(tmp, "h9-lazy", "sessions");
  mkBlockDb(lazyDir, [[FLOW_DDL, []]]);
  const h9lazy = runCoord("dsh-IC-IC-S0-CB", path.join(tmp, "h9-lazy"));
  ok(h9lazy.layers.H.H9.status === "collect", "H9 = collect (table present, no block rows)", `${h9lazy.layers.H.H9.status} ${h9lazy.layers.H.H9.detail ?? ""}`);
  // (f) no db under the roots → collect.
  const emptyDir = path.join(tmp, "h9-nodb");
  fs.mkdirSync(emptyDir, { recursive: true });
  const h9nodb = runCoord("dsh-IC-IC-S0-CB", emptyDir);
  ok(h9nodb.layers.H.H9.status === "collect", "H9 = collect (no index.db)", `${h9nodb.layers.H.H9.status} ${h9nodb.layers.H.H9.detail ?? ""}`);
  // ---- #8312: state<->flow reconciliation (twin count, pos density, watermark
  // join). The fold wrote both planes in ONE transaction — any divergence means
  // the planes were written apart, or the state apply drifted from the replay.
  // (g) healthy: b2 was D'd (dead), b1 live == 1 state row, pos dense, every
  // flow_op_seq resolves in egress_flow → pass with the twin note.
  const reconDir = path.join(tmp, "h9-recon", "sessions");
  mkBlockDb(reconDir, [
    [FLOW_DDL, [
      `INSERT INTO egress_block_flow VALUES ('s4', 1, 'I', 'b1', 10, '${P("a", 1, "c", 3)}');`,
      `INSERT INTO egress_block_flow VALUES ('s4', 2, 'I', 'b2', 11, '${P("e", 5, "h", 8)}');`,
      `INSERT INTO egress_block_flow VALUES ('s4', 3, 'D', 'b2', 11, '${P("e", 5, "h", 8, { reaped: true })}');`,
    ]],
    [STATE_DDL, [`INSERT INTO egress_block_state VALUES ('s4', 'b1', 0);`]],
    [MSGFLOW_DDL, [`INSERT INTO egress_flow VALUES ('s4', 10);`, `INSERT INTO egress_flow VALUES ('s4', 11);`]],
  ]);
  const h9recon = runCoord("dsh-IC-IC-S0-CB", path.join(tmp, "h9-recon"));
  ok(h9recon.layers.H.H9.status === "pass" && /twin ok/.test(h9recon.layers.H.H9.detail ?? ""), "H9 = pass (state<->flow twin + watermark join)", `${h9recon.layers.H.H9.status} ${h9recon.layers.H.H9.detail ?? ""}`);
  ok(h9recon.layers.H.H9.value?.stateRows === 1 && h9recon.layers.H.H9.value?.liveBlocks === 1, "H9 value counts stateRows/liveBlocks", JSON.stringify(h9recon.layers.H.H9.value));
  // (h) twin mismatch: the flow shows 1 live block, the state lost it → fail.
  const twinDir = path.join(tmp, "h9-twin", "sessions");
  mkBlockDb(twinDir, [
    [FLOW_DDL, [`INSERT INTO egress_block_flow VALUES ('s5', 1, 'I', 'b1', 10, '${P("a", 1, "c", 3)}');`]],
    [STATE_DDL, []],
    [MSGFLOW_DDL, [`INSERT INTO egress_flow VALUES ('s5', 10);`]],
  ]);
  const h9twin = runCoord("dsh-IC-IC-S0-CB", path.join(tmp, "h9-twin"));
  ok(h9twin.layers.H.H9.status === "fail" && /twin mismatch/.test(h9twin.layers.H.H9.detail ?? ""), "H9 = fail (state lost a live block)", `${h9twin.layers.H.H9.status} ${h9twin.layers.H.H9.detail ?? ""}`);
  ok(h9twin.overall === "fail", "H9 recon fail sinks overall", h9twin.overall);
  // (i) orphan state row: the state holds a block the flow never wrote → fail.
  const orphDir = path.join(tmp, "h9-orph", "sessions");
  mkBlockDb(orphDir, [
    [FLOW_DDL, [`INSERT INTO egress_block_flow VALUES ('s6', 1, 'I', 'b1', 10, '${P("a", 1, "c", 3)}');`]],
    [STATE_DDL, [`INSERT INTO egress_block_state VALUES ('s6', 'b1', 0);`, `INSERT INTO egress_block_state VALUES ('s6', 'bX', 1);`]],
    [MSGFLOW_DDL, [`INSERT INTO egress_flow VALUES ('s6', 10);`]],
  ]);
  const h9orph = runCoord("dsh-IC-IC-S0-CB", path.join(tmp, "h9-orph"));
  ok(h9orph.layers.H.H9.status === "fail" && /orphan/.test(h9orph.layers.H.H9.detail ?? ""), "H9 = fail (orphan state row)", `${h9orph.layers.H.H9.status} ${h9orph.layers.H.H9.detail ?? ""}`);
  // (j) pos gap: a D delete must pack the rows below it up — a hole means the
  // state apply diverged from the replay → fail.
  const gapDir = path.join(tmp, "h9-gap", "sessions");
  mkBlockDb(gapDir, [
    [FLOW_DDL, [
      `INSERT INTO egress_block_flow VALUES ('s7', 1, 'I', 'b1', 10, '${P("a", 1, "c", 3)}');`,
      `INSERT INTO egress_block_flow VALUES ('s7', 2, 'I', 'b2', 11, '${P("e", 5, "h", 8)}');`,
    ]],
    [STATE_DDL, [`INSERT INTO egress_block_state VALUES ('s7', 'b1', 0);`, `INSERT INTO egress_block_state VALUES ('s7', 'b2', 2);`]],
    [MSGFLOW_DDL, [`INSERT INTO egress_flow VALUES ('s7', 10);`, `INSERT INTO egress_flow VALUES ('s7', 11);`]],
  ]);
  const h9gap = runCoord("dsh-IC-IC-S0-CB", path.join(tmp, "h9-gap"));
  ok(h9gap.layers.H.H9.status === "fail" && /not dense/.test(h9gap.layers.H.H9.detail ?? ""), "H9 = fail (pos gap)", `${h9gap.layers.H.H9.status} ${h9gap.layers.H.H9.detail ?? ""}`);
  // (k) watermark orphan: a block row points at a flow op that does not exist —
  // the two planes were written apart (the exact split #8312's one-transaction
  // fold forbids) → fail.
  const wmDir = path.join(tmp, "h9-wm", "sessions");
  mkBlockDb(wmDir, [
    [FLOW_DDL, [`INSERT INTO egress_block_flow VALUES ('s8', 1, 'I', 'b1', 99, '${P("a", 1, "c", 3)}');`]],
    [STATE_DDL, [`INSERT INTO egress_block_state VALUES ('s8', 'b1', 0);`]],
    [MSGFLOW_DDL, [`INSERT INTO egress_flow VALUES ('s8', 10);`]],
  ]);
  const h9wm = runCoord("dsh-IC-IC-S0-CB", path.join(tmp, "h9-wm"));
  ok(h9wm.layers.H.H9.status === "fail" && /watermark broken/.test(h9wm.layers.H.H9.detail ?? ""), "H9 = fail (watermark join broken)", `${h9wm.layers.H.H9.status} ${h9wm.layers.H.H9.detail ?? ""}`);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\nselftest: ${failures} FAILURE(S)` : "\nselftest: all green");
process.exitCode = failures ? 1 : 0;
