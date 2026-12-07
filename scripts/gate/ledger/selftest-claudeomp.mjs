#!/usr/bin/env node
// selftest-claudeomp.mjs — OFFLINE self-check of the claude + omp S0 drivers
// (no model, no network, no proxy). Three parts:
//   1. driver registration: match() hits exactly the right diagonal cell sets
//      after full matrix expansion, and findDriver() (the dispatcher) routes a
//      claude / omp S0 cell to the right driver file (and still routes dsh);
//   2. S0 green path, both wires: synthetic baseline-dialogue evidence
//      (recorder calls with usage, bili.log nudge/preflight/shrink lines,
//      scenario turn events + codeword finals) pushed through ledger.mjs →
//      assert.mjs must judge overall pass — once for claude on the
//      anthropic-messages (AM) wire, once for omp on openai-completions (IC);
//   3. red path: a recall miss (expected codeword absent from the final
//      answer) → D6 fails, overall fail, and NOTHING else is red.
//
// Usage: node scripts/gate/ledger/selftest-claudeomp.mjs
// Exit 0 = all green.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLedger } from "./ledger.mjs";
import { evaluate } from "./assert.mjs";
import { findDriver } from "./cell-core.mjs";
import { loadMatrix, expandCells, counts } from "./matrix.mjs";
import { match as claudeMatch, meta as claudeMeta } from "./drivers/s0-claude.mjs";
import { match as ompMatch, meta as ompMeta } from "./drivers/s0-omp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const baseline = JSON.parse(fs.readFileSync(path.join(REPO, "gate-reports", "baseline.json"), "utf8"));

let failures = 0;
const ok = (cond, name, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { failures++; console.error(`  ❌ ${name}${extra ? ` — ${extra}` : ""}`); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ----------------------------------------------------- 1. driver wiring ----
console.log("driver wiring:");
ok(claudeMeta.id === "s0-claude" && claudeMeta.host === "claude" && claudeMeta.scenario === "S0" && claudeMeta.foldExpectation === "fold", "s0-claude meta", JSON.stringify(claudeMeta));
ok(ompMeta.id === "s0-omp" && ompMeta.host === "omp" && ompMeta.scenario === "S0" && ompMeta.foldExpectation === "fold", "s0-omp meta", JSON.stringify(ompMeta));

const m = loadMatrix();
const c = counts(expandCells(m));
ok(c.main.total === 840 && c.main.na === 672, "matrix v4: main 840 raw / 672 N-A (Interactions IX egress lane; #8401)", JSON.stringify(c.main));
ok(expandCells(m).filter((x) => !x.na).length === 220, "total valid cells = 220 (4x4 line-holding; v4 adds the Interactions IX lane; #8401)", String(expandCells(m).filter((x) => !x.na).length));

const cells = expandCells(m).filter((x) => !x.na);
const claudeHits = cells.filter(claudeMatch).map((x) => x.id).sort();
ok(same(claudeHits, ["claude-AM-AM-S0-CA", "claude-AM-AM-S0-CB"]),
  "claude S0 match = 2 AM-diagonal cells (claude speaks one wire)", claudeHits.join(","));
const ompHits = cells.filter(ompMatch).map((x) => x.id).sort();
ok(same(ompHits, ["omp-IC-IC-S0-CA", "omp-IC-IC-S0-CB"]),
  "omp S0 match = 2 IC-diagonal cells (omp speaks one wire)", ompHits.join(","));
ok(!claudeMatch({ host: "claude", s: "S0", door: "AM", doorShape: "AM", ew: "IC", c: "CA" }), "claude off-diagonal EW excluded");
ok(!claudeMatch({ host: "claude", s: "S1", door: "AM", doorShape: "AM", ew: "AM", c: "CB" }), "claude does not steal S1 cells");
ok(!claudeMatch({ host: "claude", s: "S4", door: "AM", doorShape: "AM", ew: "AM", c: "CA" }), "claude does not steal S4 cells");
ok(!claudeMatch({ host: "claude", s: "S0", door: "PRX", doorShape: "IC", ew: "IC", c: "CA" }), "claude PRX door excluded (by door id — doorShape is the wire shape)");
ok(!ompMatch({ host: "omp", s: "S0", door: "IC", doorShape: "IC", ew: "AM", c: "CB" }), "omp off-diagonal EW excluded");
ok(!ompMatch({ host: "omp", s: "S4", door: "IC", doorShape: "IC", ew: "IC", c: "CA" }), "omp does not steal S4 cells");
ok(!ompMatch({ host: "dsh", s: "S0", door: "IC", doorShape: "IC", ew: "IC", c: "CB" }), "omp does not steal dsh cells");
ok(!claudeMatch({ host: "omp", s: "S0", door: "IC", doorShape: "IC", ew: "IC", c: "CB" }), "claude does not steal omp cells");
ok(!ompMatch({ host: "omp", s: "S0", door: "PRX", doorShape: "IC", ew: "IC", c: "CA" }), "omp PRX door excluded (by door id)");
{
  const rc = await findDriver(cells.find((x) => x.id === "claude-AM-AM-S0-CA"));
  ok(rc?.name === "s0-claude.mjs", "findDriver routes claude S0 cell → s0-claude.mjs", rc?.name ?? "null");
  const ro = await findDriver(cells.find((x) => x.id === "omp-IC-IC-S0-CB"));
  ok(ro?.name === "s0-omp.mjs", "findDriver routes omp S0 cell → s0-omp.mjs", ro?.name ?? "null");
  const r0 = await findDriver(cells.find((x) => x.id === "dsh-IC-IC-S0-CA"));
  ok(r0?.name === "s0-dsh.mjs", "findDriver still routes dsh S0 → s0-dsh.mjs", r0?.name ?? "null");
  const rNull = expandCells(m).find((x) => x.id === "claude-AM-IC-S0-CA");
  ok(rNull?.na === "NA3", "claude off-diagonal S0 cell is matrix-N/A (NA3 line-holding diagonal)", rNull?.na ?? "missing");
}

// ------------------------------------------------- 2/3. synthetic evidence --
const T = (h, min, s) => `2026-12-01T${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(s).padStart(2, "0")}.000Z`;
const usageIC = (prompt, cached) => JSON.stringify({
  choices: [{ message: { content: "ok" } }],
  usage: { prompt_tokens: prompt, completion_tokens: 5, total_tokens: prompt + 5, prompt_tokens_details: { cached_tokens: cached } },
});
// Anthropic wire: input_tokens EXCLUDES the cached read — the caller passes
// the TOTAL prompt (same semantics as the IC column) and we derive the fresh
// part. Effective total after the ledger merge = fresh + cache_read = total.
const usageAM = (totalPrompt, cached) => JSON.stringify({
  id: "msg_test", type: "message", role: "assistant",
  content: [{ type: "text", text: "ok" }],
  message: { usage: { input_tokens: Math.max(0, totalPrompt - cached), cache_read_input_tokens: cached, output_tokens: 5 } },
});
const bodyFor = (ew) => ew === "AM"
  ? { model: "test", max_tokens: 1024, system: "gate", messages: [{ role: "user", content: "x".repeat(100) }], tools: [{ name: "Read", description: "read file", input_schema: { type: "object" } }] }
  : { model: "test", messages: [{ role: "user", content: "x".repeat(100) }], tools: [{ type: "function", function: { name: "read" } }] };
// One egress call: [reqT h,reqT min,reqT s, respT s, ms, prompt, cached]
const call = (ew, h, rm, rs, ps, ms, prompt, cached) => ({
  req: { seq: 0, tag: "req", t: T(h, rm, rs), method: "POST", path: ew === "AM" ? "/v1/messages" : "/v1/chat/completions", headers: {}, body: bodyFor(ew) },
  resp: { seq: 0, tag: "resp", t: T(h, rm, ps), status: 200, ms, bytes: 100, tail: ew === "AM" ? usageAM(prompt, cached) : usageIC(prompt, cached) },
});
// S0 call stream (hour 11): cold start, t1 chunked reads, shrink, t2 fold
// turn + post-fold, t2b, t5a re-reads (second fold turn), t5b recall, t6.
// Both wires share the stream; only the request/response shapes differ.
const s0Times = [
  [0, 20, 25, 1000, 100, 0],         // c1 cold (B8)
  [1, 30, 35, 1200, 1500, 1200],     // c2 t1 read
  [2, 30, 35, 1300, 2800, 2500],     // c3 t1 read
  [3, 30, 35, 1400, 3600, 3300],     // c4 t1 read
  [4, 0, 5, 1400, 4000, 3700],       // c5 t1 final
  [6, 30, 40, 14000, 18000, 17000],  // c6 t2 (fold turn)
  [8, 10, 15, 1100, 7000, 6700],     // c7 t2 post-fold (fold turn)
  [9, 30, 35, 1100, 7100, 6900],     // c8 t2b
  [10, 30, 35, 1100, 8000, 7000],    // c9 t5a read (fold turn)
  [11, 30, 35, 1200, 10000, 9300],   // c10 t5a read (fold turn)
  [12, 30, 35, 1300, 15000, 14500],  // c11 t5a read (fold turn)
  [14, 10, 15, 1100, 6000, 5700],    // c12 t5b recall
  [15, 5, 10, 1100, 6100, 5800],     // c13 t6
];
const mkCalls = (ew) => s0Times.map(([rm, rs, ps, ms, prompt, cached], i) => {
  const x = call(ew, 11, rm, rs, ps, ms, prompt, cached);
  return { req: { ...x.req, seq: i + 1 }, resp: { ...x.resp, seq: i + 1 } };
});
const S0_CALLS_AM = mkCalls("AM");
const S0_CALLS_IC = mkCalls("IC");

const S0_BILILOG = [
  `${T(11, 0, 25)} [info] [sess=sess-gate] [v=0.0.0-test] cache hit 0% (0/100 tok)`,
  `${T(11, 1, 35)} [info] [sess=sess-gate] [v=0.0.0-test] cache hit 80% (1200/1500 tok)`,
  `${T(11, 2, 35)} [info] [sess=sess-gate] [v=0.0.0-test] cache hit 89% (2500/2800 tok)`,
  `${T(11, 3, 35)} [info] [sess=sess-gate] [v=0.0.0-test] cache hit 91% (3300/3600 tok)`,
  `${T(11, 4, 5)} [info] [sess=sess-gate] [v=0.0.0-test] cache hit 92% (3700/4000 tok)`,
  `${T(11, 6, 35)} [info] [sess=sess-gate] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
  `${T(11, 6, 40)} [info] [sess=sess-gate] [v=0.0.0-test] preflight compressing (3 active blocks, sys excluded)`,
  `${T(11, 7, 30)} [info] [sess=sess-gate] [v=0.0.0-test] [acp-compress-obs] shrink 45% this-fold (~4000/9000 tok) · cumulative 45% (~4000/9000 tok) foldPoint=2 blocks=2 anchor≈200 tok (2 active blocks, sys excluded) postCtx≈5000 → next-request cache ceiling ≥85%`,
  `${T(11, 8, 15)} [info] [sess=sess-gate] [v=0.0.0-test] cache hit 95% (6700/7000 tok)`,
  `${T(11, 9, 35)} [info] [sess=sess-gate] [v=0.0.0-test] cache hit 97% (6900/7100 tok)`,
  `${T(11, 10, 35)} [info] [sess=sess-gate] [v=0.0.0-test] cache hit 87% (7000/8000 tok)`,
  `${T(11, 12, 50)} [info] [sess=sess-gate] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
  `${T(11, 13, 0)} [info] [sess=sess-gate] [v=0.0.0-test] [acp-compress-obs] shrink 38% this-fold (~3000/8000 tok) · cumulative 52% (~5000/9000 tok) foldPoint=1 blocks=1 anchor≈150 tok (1 active block, sys excluded) postCtx≈4000 → next-request cache ceiling ≥85%`,
  `${T(11, 14, 15)} [info] [sess=sess-gate] [v=0.0.0-test] cache hit 95% (5700/6000 tok)`,
  `${T(11, 15, 10)} [info] [sess=sess-gate] [v=0.0.0-test] cache hit 95% (5800/6100 tok)`,
].join("\n") + "\n";

const S0_SCEN = (cellId, egressPlane) => [
  { t: T(11, 0, 0), kind: "run-start", cell: cellId, config: { egressPlane }, model: "test", version: "0.0.0-test" },
  { t: T(11, 0, 3), kind: "install-check", realCopy: true, version: "0.0.0-test" },
  { t: T(11, 0, 10), kind: "turn-start", label: "t1", turn: 1, expectNoFold: true },
  { t: T(11, 4, 30), kind: "final", label: "t1", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
  { t: T(11, 5, 30), kind: "proxy-restart", from: 262144, to: 16384 },
  { t: T(11, 6, 0), kind: "turn-start", label: "t2", turn: 2, expectFold: true },
  { t: T(11, 8, 30), kind: "final", label: "t2", text: "TITLE: GATE-MARK-S07-QUIMERA", expected: ["QUIMERA"], recalled: true },
  { t: T(11, 9, 0), kind: "turn-start", label: "t2b", turn: "2b", expectFold: false },
  { t: T(11, 9, 50), kind: "final", label: "t2b", text: "DONE" },
  { t: T(11, 10, 0), kind: "turn-start", label: "t5a", turn: 5, expectFold: true },
  { t: T(11, 13, 30), kind: "final", label: "t5a", text: "DONE", expected: ["DONE"], recalled: true },
  { t: T(11, 14, 0), kind: "turn-start", label: "t5b", turn: "5b", expectFold: false },
  { t: T(11, 14, 40), kind: "final", label: "t5b", text: "TITLE: GATE-MARK-S07-QUIMERA\nTITLE: GATE-MARK-S40-KYRATHE", expected: ["QUIMERA", "KYRATHE"], recalled: true },
  { t: T(11, 15, 30), kind: "turn-start", label: "t6", turn: 6, expectFold: false },
  { t: T(11, 16, 0), kind: "final", label: "t6", text: "OK", expected: ["OK"], recalled: true },
  { t: T(11, 16, 30), kind: "run-end" },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-ledger-selftest-claudeomp-"));
const mkFiles = (name, calls, bililog, scen) => {
  const dir = fs.mkdtempSync(path.join(tmp, name));
  const recFile = path.join(dir, "upstream.jsonl");
  fs.writeFileSync(recFile, calls.flatMap((x) => [x.req, x.resp]).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const biliFile = path.join(dir, "bili.log");
  fs.writeFileSync(biliFile, bililog);
  const storageDir = path.join(dir, "storage", "sessions");
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(storageDir, "blk.json"), JSON.stringify({ blockId: "b1", summary: "acp-compress block: folded t1 reads" }) + "\n");
  return { recFile, biliFile, storageDir };
};
const run = (scenario, cellId, files) => {
  const ledger = buildLedger({
    recorder: fs.readFileSync(files.recFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    bililog: files.biliFile,
    scenario,
    cell: cellId,
  });
  // Strip the live perf section: synthetic timings must stay independent of
  // which cells carry a perf-baseline entry (same pattern as selftest.mjs case 1).
  return { ledger, verdict: evaluate({ ledger, cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] }, baseline: { ...baseline, perf: {} }, storageDir: files.storageDir, scenario }) };
};
const check = (g, cellId, expect, label) => {
  console.log(`${label} (${cellId}):`);
  for (const [layer, asserts] of Object.entries(expect))
    for (const [id, status] of Object.entries(asserts))
      ok(g.layers[layer]?.[id]?.status === status, `${id} = ${status}`, `got ${g.layers[layer]?.[id]?.status ?? "absent"} ${g.layers[layer]?.[id]?.detail ?? ""}`);
};
// The green S0 expectation, shared by both wires (data-driven bits only).
const GREEN_BITS = {
  D: { D1: "pass", D2: "pass", D3: "pass", D4: "collect", D5: "pass", D6: "pass", D7: "pass" },
  A: { A1: "pass", A2: "pass", A3: "pass", A7: "collect", A9: "collect", A4: "skip", A5: "skip", A6: "skip", A8: "skip" },
  B: { B1: "pass", B2: "pass", B3: "pass", B4: "skip", B5: "skip", B6: "skip", B7: "skip", B8: "pass" },
  G: { G1: "collect", G2: "collect" },
  H: { H1: "pass", H2: "collect", H3: "pass", H4: "collect", H5: "skip", H6: "skip", H7: "skip", H8: "collect", H9: "skip" },
};

// ---- case 1: claude S0 green on the AM wire --------------------------------
console.log("case 1: claude S0 baseline-dialogue on AM wire → expect overall pass:");
const amScen = S0_SCEN("claude-AM-AM-S0-CA", false);
const amf = mkFiles("claude-am", S0_CALLS_AM, S0_BILILOG, amScen);
const am = run(amScen, "claude-AM-AM-S0-CA", amf);
check(am.verdict, "claude-AM-AM-S0-CA", GREEN_BITS, "case 1");
ok(am.verdict.overall === "pass", "claude S0 overall = pass (green by design)", am.verdict.overall);
ok(am.ledger.filter((r) => r.kind === "call").every((r) => r.wire === "AM"),
  "every ledger call is classified AM (anthropic-messages egress)");

// ---- case 2: omp S0 green on the IC wire ------------------------------------
console.log("case 2: omp S0 baseline-dialogue on IC wire → expect overall pass:");
const icScen = S0_SCEN("omp-IC-IC-S0-CB", true);
const icf = mkFiles("omp-ic", S0_CALLS_IC, S0_BILILOG, icScen);
const ic = run(icScen, "omp-IC-IC-S0-CB", icf);
check(ic.verdict, "omp-IC-IC-S0-CB", { ...GREEN_BITS, H: { ...GREEN_BITS.H, H7: "collect", H9: "collect" } }, "case 2");
ok(ic.verdict.overall === "pass", "omp S0 overall = pass (green by design)", ic.verdict.overall);
ok(ic.ledger.filter((r) => r.kind === "call").every((r) => r.wire === "IC"),
  "every ledger call is classified IC (openai-completions egress)");

// ---- case 3: red by design (recall miss → D6 only) ---------------------------
console.log("case 3: S0 recall miss → expect D6 fail, overall fail, nothing else red:");
const redScen = S0_SCEN("claude-AM-AM-S0-CB", true).map((e) =>
  e.kind === "final" && e.label === "t2"
    ? { t: e.t, kind: "final", label: "t2", text: "I don't remember that section.", expected: ["QUIMERA"], recalled: false }
    : e);
const redf = mkFiles("claude-am-red", S0_CALLS_AM, S0_BILILOG, redScen);
const red = run(redScen, "claude-AM-AM-S0-CB", redf);
check(red.verdict, "claude-AM-AM-S0-CB", {
  ...GREEN_BITS,
  D: { ...GREEN_BITS.D, D6: "fail" },
  H: { ...GREEN_BITS.H, H9: "collect" },
}, "case 3");
ok(red.verdict.layers.D.D6.status === "fail", "D6 = fail (codeword recall broken — the baseline contract is red)", red.verdict.layers.D.D6?.status);
ok(red.verdict.overall === "fail", "overall = fail (red by design)", red.verdict.overall);
const nonD6 = Object.entries({ ...red.verdict.layers.A, ...red.verdict.layers.B, ...red.verdict.layers.D, ...red.verdict.layers.H })
  .filter(([id, v]) => v.status === "fail" && id !== "D6");
ok(nonD6.length === 0, "only D6 is red (fold/cache mechanics themselves are healthy)", nonD6.map(([id, v]) => `${id}:${v.detail ?? ""}`).join(" "));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\nselftest-claudeomp: ${failures} FAILURE(S)` : "\nselftest-claudeomp: all green");
process.exitCode = failures ? 1 : 0;
