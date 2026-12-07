#!/usr/bin/env node
// selftest-codexoc.mjs — OFFLINE self-check of the codex + opencode S0
// drivers (no model, no network, no proxy). Three parts:
//   1. driver registration: match() hits exactly the right cell sets after
//      full matrix expansion, and findDriver() (the dispatcher) routes a
//      codex / opencode S0 cell to the right driver file — and still routes
//      the dsh cells to the shared drivers (no regression);
//   2. S0 green path: synthetic lane-A evidence (cold start, t1 chunk reads,
//      shrink, fold turns, post-fold cache recovery, codeword finals) pushed
//      through ledger.mjs → assert.mjs must judge overall pass for an
//      opencode cell;
//   3. S0 red path: the t5b final misses one expected codeword (recall loss)
//      → D6 fails by design, overall fail, nothing else red.
//
// Usage: node scripts/gate/ledger/selftest-codexoc.mjs
// Exit 0 = all green.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLedger } from "./ledger.mjs";
import { evaluate } from "./assert.mjs";
import { findDriver } from "./cell-core.mjs";
import { loadMatrix, expandCells, counts } from "./matrix.mjs";
import { match as s0CodexMatch, meta as s0CodexMeta } from "./drivers/s0-codex.mjs";
import { match as s0OcMatch, meta as s0OcMeta } from "./drivers/s0-opencode.mjs";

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
ok(s0CodexMeta.id === "s0-codex" && s0CodexMeta.host === "codex" && s0CodexMeta.scenario === "S0" && s0CodexMeta.foldExpectation === "fold", "s0-codex meta", JSON.stringify(s0CodexMeta));
ok(s0OcMeta.id === "s0-opencode" && s0OcMeta.host === "opencode" && s0OcMeta.scenario === "S0" && s0OcMeta.foldExpectation === "fold", "s0-opencode meta", JSON.stringify(s0OcMeta));

const m = loadMatrix();
const c = counts(expandCells(m));
ok(c.main.total === 840 && c.main.na === 672, "matrix v4: main 840 raw / 672 N-A (Interactions IX egress lane; #8401)", JSON.stringify(c.main));
ok(expandCells(m).filter((x) => !x.na).length === 220, "total valid cells = 220 (4x4 line-holding; v4 adds the Interactions IX lane; #8401)", String(expandCells(m).filter((x) => !x.na).length));

const cells = expandCells(m).filter((x) => !x.na);
const s0CodexHits = cells.filter(s0CodexMatch).map((x) => x.id).sort();
ok(same(s0CodexHits, ["codex-IC-IC-S0-CA", "codex-IC-IC-S0-CB", "codex-IR-IR-S0-CA", "codex-IR-IR-S0-CB"]),
  "S0 codex match = 4 diagonal cells (2 doors IR/IC × CA/CB)", s0CodexHits.join(","));
const s0OcHits = cells.filter(s0OcMatch).map((x) => x.id).sort();
ok(same(s0OcHits, ["opencode-IC-IC-S0-CA", "opencode-IC-IC-S0-CB"]),
  "S0 opencode match = 2 diagonal IC cells (V1 speaks openai-chat only)", s0OcHits.join(","));
ok(!s0CodexMatch({ host: "codex", s: "S0", door: "IR", doorShape: "IR", ew: "AM", c: "CA" }), "codex off-diagonal EW excluded (4x4 semantics pending)");
ok(!s0OcMatch({ host: "opencode", s: "S0", door: "IC", doorShape: "IC", ew: "IR", c: "CA" }), "opencode off-diagonal EW excluded (V1 has no responses wire)");
ok(!s0CodexMatch({ host: "opencode", s: "S0", door: "IC", doorShape: "IC", ew: "IC", c: "CA" }), "codex driver does not steal opencode cells");
ok(!s0OcMatch({ host: "codex", s: "S0", door: "IC", doorShape: "IC", ew: "IC", c: "CA" }), "opencode driver does not steal codex cells");
ok(!s0CodexMatch({ host: "codex", s: "S1", door: "IC", doorShape: "IC", ew: "IC", c: "CA" }), "S0 codex does not steal S1 cells");
ok(!s0OcMatch({ host: "opencode2", s: "S0", door: "IR", doorShape: "IR", ew: "IR", c: "CA" }), "opencode (V1) driver does not steal opencode2 (V2) cells");
ok(!s0CodexMatch({ host: "dsh", s: "S0", door: "IC", doorShape: "IC", ew: "IC", c: "CA" }), "codex driver does not steal dsh cells");
{
  const rIr = await findDriver(cells.find((x) => x.id === "codex-IR-IR-S0-CA"));
  ok(rIr?.name === "s0-codex.mjs", "findDriver routes codex IR S0 cell → s0-codex.mjs", rIr?.name ?? "null");
  const rIc = await findDriver(cells.find((x) => x.id === "codex-IC-IC-S0-CB"));
  ok(rIc?.name === "s0-codex.mjs", "findDriver routes codex IC S0 cell → s0-codex.mjs", rIc?.name ?? "null");
  const rOc = await findDriver(cells.find((x) => x.id === "opencode-IC-IC-S0-CA"));
  ok(rOc?.name === "s0-opencode.mjs", "findDriver routes opencode S0 cell → s0-opencode.mjs", rOc?.name ?? "null");
  const rDsh = await findDriver(cells.find((x) => x.id === "dsh-IC-IC-S0-CA"));
  ok(rDsh?.name === "s0-dsh.mjs", "findDriver still routes dsh S0 → s0-dsh.mjs (no regression)", rDsh?.name ?? "null");
  const rS1 = await findDriver(cells.find((x) => x.id === "dsh-IC-IC-S1-CB"));
  ok(rS1?.name === "s1-dsh.mjs", "findDriver still routes dsh S1 → s1-dsh.mjs (no regression)", rS1?.name ?? "null");
  const rOc2 = await findDriver(cells.find((x) => x.id === "opencode2-IR-IR-S0-CA"));
  ok(rOc2 === null, "findDriver: opencode2 (V2) cell still not built → null (exit 2 path)", rOc2?.name ?? "null");
  const rOff = expandCells(m).find((x) => x.id === "codex-IR-AM-S0-CA");
  ok(rOff?.na === "NA3", "codex off-diagonal S0 cell is N/A (NA3 line-holding diagonal)", rOff?.na ?? "missing");
}

// ------------------------------------------------- 2/3. synthetic evidence --
const T = (h, min, s) => `2026-12-01T${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(s).padStart(2, "0")}.000Z`;
const usage = (prompt, cached) => JSON.stringify({
  choices: [{ message: { content: "ok" } }],
  usage: { prompt_tokens: prompt, completion_tokens: 5, total_tokens: prompt + 5, prompt_tokens_details: { cached_tokens: cached } },
});
// One egress call (chat shape, like the S1/S3 selftests): [h, reqT min, reqT s,
// respT s, ms, prompt, cached]
const call = (h, rm, rs, ps, ms, prompt, cached) => ({
  req: { seq: 0, tag: "req", t: T(h, rm, rs), method: "POST", path: "/v1/chat/completions", headers: {}, body: { model: "test", messages: [{ role: "user", content: "x".repeat(100) }], tools: [{ type: "function", function: { name: "read" } }] } },
  resp: { seq: 0, tag: "resp", t: T(h, rm, ps), status: 200, ms, bytes: 100, tail: usage(prompt, cached) },
});
// S0 lane-A call stream (hour 11): cold start; t1 chunk reads under the big
// window; shrink; t2 fold turn (nudge → preflight → acp-compress-obs shrink
// 45%) + post-fold recovery; t2b; t5a re-reads fold turn (shrink 38%);
// post-fold; t5b dual recall; t6.
const S0_CALLS = [
  call(11, 0, 20, 25, 1000, 100, 0),        // c1 cold (B8)
  call(11, 1, 30, 35, 1200, 1500, 1200),    // c2 t1 read
  call(11, 2, 30, 35, 1300, 2800, 2500),    // c3 t1 read
  call(11, 4, 0, 5, 1400, 4000, 3700),      // c4 t1 final
  call(11, 6, 30, 40, 14000, 18000, 17000), // c5 t2 (fold turn)
  call(11, 8, 10, 15, 1100, 7000, 6700),    // c6 t2 post-fold
  call(11, 9, 30, 35, 1100, 7100, 6900),    // c7 t2b
  call(11, 11, 20, 25, 1200, 9000, 8400),   // c8 t5a read
  call(11, 13, 30, 35, 14000, 15000, 14500),// c9 t5a (fold turn)
  call(11, 14, 30, 35, 1100, 6000, 5700),   // c10 t5a post-fold
  call(11, 15, 30, 35, 1100, 6100, 5800),   // c11 t5b
  call(11, 18, 30, 35, 1100, 6200, 6000),   // c12 t6
].map((x, i) => ({ req: { ...x.req, seq: i + 1 }, resp: { ...x.resp, seq: i + 1 } }));

const S0_BILILOG = [
  `${T(11, 0, 25)} [info] [sess=gate-s0] [v=0.0.0-test] cache hit 0% (0/100 tok)`,
  `${T(11, 6, 35)} [info] [sess=gate-s0] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
  `${T(11, 6, 40)} [info] [sess=gate-s0] [v=0.0.0-test] preflight compressing (2 active blocks, sys excluded)`,
  `${T(11, 7, 30)} [info] [sess=gate-s0] [v=0.0.0-test] [acp-compress-obs] shrink 45% this-fold (~4000/9000 tok) · cumulative 45% (~4000/9000 tok) foldPoint=2 blocks=2 anchor≈200 tok (2 active blocks, sys excluded) postCtx≈5000 → next-request cache ceiling ≥85%`,
  `${T(11, 8, 15)} [info] [sess=gate-s0] [v=0.0.0-test] cache hit 95% (6700/7000 tok)`,
  `${T(11, 9, 35)} [info] [sess=gate-s0] [v=0.0.0-test] cache hit 97% (6900/7100 tok)`,
  `${T(11, 13, 35)} [info] [sess=gate-s0] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
  `${T(11, 13, 40)} [info] [sess=gate-s0] [v=0.0.0-test] preflight compressing (3 active blocks, sys excluded)`,
  `${T(11, 13, 55)} [info] [sess=gate-s0] [v=0.0.0-test] [acp-compress-obs] shrink 38% this-fold (~3000/8000 tok) · cumulative 70% (~9000/13000 tok) foldPoint=1 blocks=1 anchor≈150 tok (3 active blocks, sys excluded) postCtx≈5000 → next-request cache ceiling ≥85%`,
  `${T(11, 14, 35)} [info] [sess=gate-s0] [v=0.0.0-test] cache hit 95% (5700/6000 tok)`,
  `${T(11, 15, 35)} [info] [sess=gate-s0] [v=0.0.0-test] cache hit 95% (5800/6100 tok)`,
  `${T(11, 18, 35)} [info] [sess=gate-s0] [v=0.0.0-test] cache hit 96% (6000/6200 tok)`,
].join("\n") + "\n";

const baseTurns = (cell, egressPlane, warmup, t5bMiss) => {
  const t5bText = t5bMiss
    ? "TITLE: GATE-MARK-S07-QUIMERA"
    : "TITLE: GATE-MARK-S07-QUIMERA\nTITLE: GATE-MARK-S40-KYRATHE";
  const scen = [
    { t: T(11, 0, 0), kind: "run-start", cell, config: { egressPlane }, model: "test", version: "0.0.0-test" },
    { t: T(11, 0, 0.5), kind: "install-check", realCopy: true, version: "0.0.0-test" },
    ...(warmup ? [{ t: T(11, 0, 1), kind: "warmup", ok: true, note: "opencode v1 one-time storage migration absorber" }] : []),
    { t: T(11, 0, 10), kind: "turn-start", label: "t1", turn: 1, expectNoFold: true },
    { t: T(11, 4, 30), kind: "final", label: "t1", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
    { t: T(11, 5, 30), kind: "proxy-restart", from: 262144, to: 16384 },
    { t: T(11, 6, 0), kind: "turn-start", label: "t2", turn: 2, expectFold: true },
    { t: T(11, 8, 30), kind: "final", label: "t2", text: "TITLE: GATE-MARK-S07-QUIMERA", expected: ["QUIMERA"], recalled: true },
    { t: T(11, 9, 0), kind: "turn-start", label: "t2b", turn: "2b", expectNoFold: true },
    { t: T(11, 9, 50), kind: "final", label: "t2b", text: "DONE" },
    { t: T(11, 11, 0), kind: "turn-start", label: "t5a", turn: 5, expectFold: true },
    { t: T(11, 14, 50), kind: "final", label: "t5a", text: "DONE", expected: ["DONE"], recalled: true },
    { t: T(11, 15, 0), kind: "turn-start", label: "t5b", turn: "5b", expectNoFold: true },
    { t: T(11, 16, 0), kind: "final", label: "t5b", text: t5bText, expected: ["QUIMERA", "KYRATHE"], recalled: !t5bMiss },
    { t: T(11, 18, 0), kind: "turn-start", label: "t6", turn: 6, expectNoFold: true },
    { t: T(11, 18, 40), kind: "final", label: "t6", text: "OK", expected: ["OK"], recalled: true },
    { t: T(11, 19, 0), kind: "run-end" },
  ];
  return scen;
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-ledger-selftest-codexoc-"));
const mkFiles = (name, calls, bililog) => {
  const dir = fs.mkdtempSync(path.join(tmp, name));
  const recFile = path.join(dir, "upstream.jsonl");
  fs.writeFileSync(recFile, calls.flatMap((x) => [x.req, x.resp]).map((l) => JSON.stringify(l)).join("\n") + "\n");
  const biliFile = path.join(dir, "bili.log");
  fs.writeFileSync(biliFile, bililog);
  const storageDir = path.join(dir, "storage", "sessions");
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(storageDir, "blk.json"), JSON.stringify({ blockId: "b1", summary: "acp-compress block: synthetic" }) + "\n");
  return { recFile, biliFile, storageDir };
};
const run = (scenario, cellId, files) => {
  const ledger = buildLedger({
    recorder: fs.readFileSync(files.recFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    bililog: files.biliFile,
    scenario,
    cell: cellId,
  });
  return { ledger, verdict: evaluate({ ledger, cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] }, baseline, storageDir: files.storageDir, scenario }) };
};
const GREEN_BITS = {
  D: { D1: "pass", D2: "pass", D3: "pass", D4: "collect", D5: "pass", D6: "pass", D7: "pass" },
  A: { A1: "pass", A2: "pass", A3: "pass", A7: "collect", A9: "collect", A4: "skip", A5: "skip", A6: "skip", A8: "skip" },
  B: { B1: "pass", B2: "pass", B3: "pass", B4: "skip", B5: "skip", B6: "skip", B7: "skip", B8: "pass" },
  G: { G1: "collect", G2: "collect" },
  H: { H1: "pass", H2: "collect", H3: "pass", H4: "collect", H5: "skip", H6: "collect", H7: "collect", H8: "collect", H9: "collect" },
};
const check = (g, cellId, expect, label) => {
  console.log(`${label} (${cellId}):`);
  for (const [layer, asserts] of Object.entries(expect))
    for (const [id, status] of Object.entries(asserts))
      ok(g.layers[layer]?.[id]?.status === status, `${id} = ${status}`, `got ${g.layers[layer]?.[id]?.status ?? "absent"} ${g.layers[layer]?.[id]?.detail ?? ""}`);
};

// ---- case 1: S0 green (opencode cell, warmup event present) ---------------
console.log("case 1: S0 green lane-A run (opencode) → expect overall pass:");
const ocScen = baseTurns("opencode-IC-IC-S0-CB", true, true, false);
const ocf = mkFiles("oc", S0_CALLS, S0_BILILOG);
const oc = run(ocScen, "opencode-IC-IC-S0-CB", ocf);
check(oc.verdict, "opencode-IC-IC-S0-CB", GREEN_BITS, "case 1");
ok(oc.verdict.overall === "pass", "S0 opencode overall = pass (green by design)", oc.verdict.overall);
ok(oc.ledger.some((r) => r.kind === "fold"), "ledger parsed the [acp-compress-obs] fold lines", JSON.stringify(oc.ledger.filter((r) => r.kind === "fold").map((r) => r.shrinkPct)));

// ---- case 2: S0 red (codex cell, t5b recall miss) --------------------------
console.log("case 2: S0 recall-miss run (codex) → expect D6 fail only, overall fail:");
const cxScen = baseTurns("codex-IC-IC-S0-CA", false, false, true);
const cxf = mkFiles("cx", S0_CALLS, S0_BILILOG);
const cx = run(cxScen, "codex-IC-IC-S0-CA", cxf);
const RED_BITS = { ...GREEN_BITS, D: { ...GREEN_BITS.D, D6: "fail" }, H: { ...GREEN_BITS.H, H6: "skip", H7: "skip", H9: "skip" } };
check(cx.verdict, "codex-IC-IC-S0-CA", RED_BITS, "case 2");
ok(cx.verdict.overall === "fail", "S0 codex overall = fail (red by design on recall miss)", cx.verdict.overall);
const nonD6 = Object.entries({ ...cx.verdict.layers.A, ...cx.verdict.layers.B, ...cx.verdict.layers.D, ...cx.verdict.layers.H, ...cx.verdict.layers.G })
  .filter(([id, v]) => v.status === "fail" && id !== "D6");
ok(nonD6.length === 0, "only D6 is red (fold mechanics + cache itself are healthy)", nonD6.map(([id, v]) => `${id}:${v.detail ?? ""}`).join(" "));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\nselftest-codexoc: ${failures} FAILURE(S)` : "\nselftest-codexoc: all green");
process.exitCode = failures ? 1 : 0;
