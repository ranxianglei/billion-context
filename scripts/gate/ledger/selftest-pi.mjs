#!/usr/bin/env node
// selftest-pi.mjs — OFFLINE self-check of the pi host lane (no model, no
// network): (1) the s0-pi driver's wiring — meta, the exact match set
// against the live matrix (positives + negatives + dispatcher routing),
// (2) a synthetic green S0 run pushed through ledger.mjs → assert.mjs with
// the expected D/A/B/G/H bit map, (3) the red recall-miss path.
//
// Usage: node scripts/gate/ledger/selftest-pi.mjs
// Exit 0 = all green.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLedger } from "./ledger.mjs";
import { evaluate } from "./assert.mjs";
import { loadMatrix, expandCells } from "./matrix.mjs";
import { findDriver } from "./cell-core.mjs";
import { meta, match } from "./drivers/s0-pi.mjs";
import { checkPi, materialize, writeConfig, turnPi, piBinOf } from "./hosts/pi.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const baseline = JSON.parse(fs.readFileSync(path.join(REPO, "gate-reports", "baseline.json"), "utf8"));

let failures = 0;
const ok = (cond, name, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { failures++; console.error(`  ❌ ${name}${extra ? ` — ${extra}` : ""}`); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ------------------------------------------------------------- driver wire ---
console.log("driver wiring (s0-pi):");
ok(meta.id === "s0-pi" && meta.host === "pi" && meta.scenario === "S0" && meta.foldExpectation === "fold",
  "meta fields", JSON.stringify(meta));
ok(typeof checkPi === "function" && typeof materialize === "function" && typeof writeConfig === "function" && typeof turnPi === "function" && typeof piBinOf === "function",
  "hosts/pi.mjs exports the five driver-facing functions");

const m = loadMatrix();
const cells = expandCells(m);
const EXPECTED_PI_S0 = [
  "pi-AM-AM-S0-CA", "pi-AM-AM-S0-CB",
  "pi-IC-IC-S0-CA", "pi-IC-IC-S0-CB",
  "pi-IR-IR-S0-CA", "pi-IR-IR-S0-CB",
].sort();
const matched = cells.filter((c) => match(c));
ok(same(matched.map((c) => c.id).sort(), EXPECTED_PI_S0),
  "match: exactly the 3-door × 2-config pi S0 diagonal", JSON.stringify(matched.map((c) => c.id).sort()));
ok(matched.every((c) => !c.na), "match: no N/A cell claimed");
const offDiag = cells.filter((c) => c.host === "pi" && c.s === "S0" && !match(c));
ok(offDiag.length > 0 && offDiag.every((c) => c.ew !== c.doorShape),
  `match: all ${offDiag.length} pi S0 off-diagonal cells rejected (4×4 unconfirmed)`);
ok(!match({ host: "dsh", s: "S0", door: "IC", doorShape: "IC", ew: "IC" }), "match: other host rejected");
ok(!match({ host: "pi", s: "S1", door: "IC", doorShape: "IC", ew: "IC" }), "match: other scenario rejected");
ok(!match({ host: "pi", s: "S0", door: "IC", doorShape: "IC", ew: "IR" }), "match: off-diagonal ew rejected");
ok(!match({ host: "pi", s: "S0", door: "PRX", doorShape: "IC", ew: "IC" }), "match: PRX door rejected (future-proof)");

const byId = (id) => cells.find((c) => c.id === id);
const drvPi = await findDriver(byId("pi-IC-IC-S0-CA"));
ok(drvPi?.name === "s0-pi.mjs", "findDriver routes pi-IC-IC-S0-CA → s0-pi.mjs", drvPi?.name ?? "null");
const drvIr = await findDriver(byId("pi-IR-IR-S0-CB"));
ok(drvIr?.name === "s0-pi.mjs", "findDriver routes pi-IR-IR-S0-CB → s0-pi.mjs", drvIr?.name ?? "null");
const drvDsh = await findDriver(byId("dsh-IC-IC-S0-CA"));
ok(drvDsh?.name === "s0-dsh.mjs", "findDriver still routes dsh-IC-IC-S0-CA → s0-dsh.mjs (no steal)", drvDsh?.name ?? "null");

// ---------------------------------------------------------- synthetic run ---
// One S0-shaped run (identical wire shape to selftest.mjs — the ledger chain
// is host-agnostic): 7 egress calls (call 1 cold), 2 folds inside their
// expectFold turns, nudges, cache reports, a marker-bearing storage block.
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
  // Tail of healthy t6 calls: the steady set drops the first two calls after
  // each fold/restart boundary, so a short healthy tail keeps it measurable.
  { t: [3, 5, 6], ms: 1100, prompt: 5100, cached: 5050 },
  { t: [3, 7, 8], ms: 1100, prompt: 5200, cached: 5150 },
].map((c, i) => ({
  // Real recorder resp lines carry the body under "body" (ledger.mjs reads
  // r.body ?? r.tail); call 0 keeps "tail" to pin that compat path.
  req: { seq: i + 1, tag: "req", t: T(0, c.t[0], c.t[1]), method: "POST", path: "/v1/chat/completions", headers: {}, body: { model: "test", messages: [{ role: "user", content: "x".repeat(c.prompt * 3) }], tools: [{ type: "function", function: { name: "read" } }] } },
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
].join("\n") + "\n";
const scenBase = [
  { t: T(0, 0, 0), kind: "run-start", cell: "pi-IC-IC-S0-CA", config: { egressPlane: false }, model: "test", version: "0.0.0-test" },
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-ledger-selftest-pi-"));
const recFile = path.join(tmp, "upstream.jsonl");
fs.writeFileSync(recFile, CALLS.flatMap((c) => [c.req, c.resp]).map((l) => JSON.stringify(l)).join("\n") + "\n");
const biliFile = path.join(tmp, "bili.log");
fs.writeFileSync(biliFile, BILILOG);
const storageDir = path.join(tmp, "storage", "sessions");
fs.mkdirSync(storageDir, { recursive: true });
fs.writeFileSync(path.join(storageDir, "blk.json"), JSON.stringify({ blockId: "b1", summary: "acp-compress block: folded t1 reads" }) + "\n");

const readScen = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const run = (scenario, cellId) => {
  const ledger = buildLedger({ recorder: readScen(recFile), bililog: biliFile, scenario, cell: cellId });
  // Strip the live perf section: synthetic timings must stay independent of
  // which cells carry a perf-baseline entry (same pattern as selftest.mjs case 1).
  return evaluate({ ledger, cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] }, baseline: { ...baseline, perf: {} }, storageDir: path.join(tmp, "storage"), scenario });
};

// ---- case 1: green S0 -------------------------------------------------------
console.log("case 1: green S0 run (pi cell) → expect overall pass:");
const g = run(scenBase, "pi-IC-IC-S0-CA");
const expect = {
  D: { D1: "pass", D2: "pass", D3: "pass", D4: "collect", D5: "pass", D6: "pass", D7: "pass" },
  A: { A1: "pass", A2: "pass", A3: "pass", A7: "collect", A9: "collect", A4: "skip", A5: "skip", A6: "skip", A8: "skip" },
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
const r = run(miss, "pi-IC-IC-S0-CA");
ok(r.layers.D.D6.status === "fail", "D6 = fail", r.layers.D.D6.status);
ok(r.overall === "fail", "overall = fail", r.overall);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\nselftest-pi: ${failures} FAILURE(S)` : "\nselftest-pi: all green");
process.exitCode = failures ? 1 : 0;
