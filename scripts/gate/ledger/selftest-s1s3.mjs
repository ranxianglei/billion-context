#!/usr/bin/env node
// selftest-s1s3.mjs — OFFLINE self-check of the S1/S3 dsh drivers (no model,
// no network, no proxy). Three parts:
//   1. driver registration: match() hits exactly the right cell sets after
//      full matrix expansion, and findDriver() (the dispatcher) routes an S1
//      / S3 cell to the right driver file;
//   2. S1 green path: synthetic fork evidence (recorder calls with usage,
//      bili.log fork/adoption lines, scenario fork event + codeword finals)
//      pushed through ledger.mjs → assert.mjs must judge overall pass, with
//      fork/adoption events recognized in the ledger;
//   3. S3 red path: the rewind feature is missing (scenario event
//      {kind:"rewind", available:false}) → B7 fails by design, overall fail.
//
// Usage: node scripts/gate/ledger/selftest-s1s3.mjs
// Exit 0 = all green.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLedger } from "./ledger.mjs";
import { evaluate } from "./assert.mjs";
import { findDriver } from "./cell-core.mjs";
import { loadMatrix, expandCells, counts } from "./matrix.mjs";
import { match as s1Match, meta as s1Meta } from "./drivers/s1-dsh.mjs";
import { match as s3Match, meta as s3Meta } from "./drivers/s3-dsh.mjs";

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
ok(s1Meta.id === "s1-dsh" && s1Meta.host === "dsh" && s1Meta.scenario === "S1" && s1Meta.foldExpectation === "fold", "s1 meta", JSON.stringify(s1Meta));
ok(s3Meta.id === "s3-dsh" && s3Meta.host === "dsh" && s3Meta.scenario === "S3" && s3Meta.foldExpectation === "fold", "s3 meta", JSON.stringify(s3Meta));

const m = loadMatrix();
const c = counts(expandCells(m));
ok(c.main.total === 840 && c.main.na === 672, "matrix v4: main 840 raw / 672 N-A (Interactions IX egress lane; #8401)", JSON.stringify(c.main));
ok(expandCells(m).filter((x) => !x.na).length === 220, "total valid cells = 220 (4x4 line-holding; v4 adds the Interactions IX lane; #8401)", String(expandCells(m).filter((x) => !x.na).length));

const cells = expandCells(m).filter((x) => !x.na);
const s1Hits = cells.filter(s1Match).map((x) => x.id).sort();
ok(same(s1Hits, ["dsh-AM-AM-S1-CB", "dsh-IC-IC-S1-CB", "dsh-IR-IR-S1-CB"]),
  "S1 match = 3 diagonal CB cells (CA is N-A per NA1, PRX excluded; v3 dropped the dsh GA door)", s1Hits.join(","));
const s3Hits = cells.filter(s3Match).map((x) => x.id).sort();
ok(same(s3Hits, [
  "dsh-AM-AM-S3-CA", "dsh-AM-AM-S3-CB",
  "dsh-IC-IC-S3-CA", "dsh-IC-IC-S3-CB",
  "dsh-IR-IR-S3-CA", "dsh-IR-IR-S3-CB",
]), "S3 match = 6 cells (3 diagonal doors × CA/CB; v3 dropped the dsh GA door)", s3Hits.join(","));
ok(!s1Match({ host: "dsh", s: "S1", door: "PRX", doorShape: "IC", ew: "IC", c: "CB" }), "S1 PRX door excluded (by door id — doorShape is the wire shape)");
ok(!s3Match({ host: "dsh", s: "S3", door: "PRX", doorShape: "IC", ew: "IC", c: "CA" }), "S3 PRX door excluded");
ok(!s1Match({ host: "dsh", s: "S1", door: "IC", doorShape: "IC", ew: "IC", c: "CA" }), "S1 CA config excluded (endpoint is egressPlane-gated)");
ok(!s1Match({ host: "dsh", s: "S0", door: "IC", doorShape: "IC", ew: "IC", c: "CB" }), "S1 does not steal S0 cells");
ok(!s1Match({ host: "dsh", s: "S1", door: "IC", doorShape: "IC", ew: "AM", c: "CB" }), "S1 off-diagonal EW excluded");
ok(!s3Match({ host: "dsh", s: "S1", door: "IC", doorShape: "IC", ew: "IC", c: "CA" }), "S3 does not steal S1 cells");
ok(s3Match({ host: "dsh", s: "S3", door: "IC", doorShape: "IC", ew: "IC", c: "CA" }), "S3 matches CA too (rewind is not egressPlane-gated)");
{
  const r1 = await findDriver(cells.find((x) => x.id === "dsh-IC-IC-S1-CB"));
  ok(r1?.name === "s1-dsh.mjs", "findDriver routes S1 cell → s1-dsh.mjs", r1?.name ?? "null");
  const r3 = await findDriver(cells.find((x) => x.id === "dsh-IC-IC-S3-CA"));
  ok(r3?.name === "s3-dsh.mjs", "findDriver routes S3 cell → s3-dsh.mjs", r3?.name ?? "null");
  const r0 = await findDriver(cells.find((x) => x.id === "dsh-IC-IC-S0-CA"));
  ok(r0?.name === "s0-dsh.mjs", "findDriver still routes S0 → s0-dsh.mjs", r0?.name ?? "null");
}

// ------------------------------------------------- 2/3. synthetic evidence --
const T = (h, min, s) => `2026-12-01T${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(s).padStart(2, "0")}.000Z`;
const usage = (prompt, cached) => JSON.stringify({
  choices: [{ message: { content: "ok" } }],
  usage: { prompt_tokens: prompt, completion_tokens: 5, total_tokens: prompt + 5, prompt_tokens_details: { cached_tokens: cached } },
});
// One egress call: [reqT h,reqT min,reqT s, respT s, ms, prompt, cached]
const call = (h, rm, rs, ps, ms, prompt, cached) => ({
  req: { seq: 0, tag: "req", t: T(h, rm, rs), method: "POST", path: "/v1/chat/completions", headers: {}, body: { model: "test", messages: [{ role: "user", content: "x".repeat(100) }], tools: [{ type: "function", function: { name: "read" } }] } },
  resp: { seq: 0, tag: "resp", t: T(h, rm, ps), status: 200, ms, bytes: 100, tail: usage(prompt, cached) },
});
// S1 call stream (hours 10): cold start, t1 reads, t2 fold turn, t2b, child
// (fork) turns with prefix-cache content hits, t4/t5 recall.
const S1_CALLS = [
  call(10, 0, 20, 25, 1000, 100, 0),       // c1 cold (B8)
  call(10, 1, 30, 35, 1200, 1500, 1200),   // c2 t1 read
  call(10, 2, 30, 35, 1300, 2800, 2500),   // c3 t1 read
  call(10, 4, 0, 5, 1400, 4000, 3700),     // c4 t1 final
  call(10, 6, 30, 40, 14000, 18000, 17000),// c5 t2 (fold turn)
  call(10, 8, 10, 15, 1100, 7000, 6700),   // c6 t2 post-fold warm-up (fold turn)
  call(10, 9, 30, 35, 1100, 7100, 6900),   // c7 t2b
  call(10, 11, 20, 25, 1100, 8000, 7000),  // c8 child first (prefix cache content hit)
  call(10, 12, 10, 15, 1200, 10000, 9300), // c9 t3 read
  call(10, 13, 30, 35, 1300, 15000, 14500),// c10 t3 (fold turn)
  call(10, 14, 30, 35, 1100, 6000, 5700),  // c11 t3 post-fold (fold turn)
  call(10, 15, 30, 35, 1100, 6100, 5800),  // c12 t4 recall
  call(10, 18, 30, 35, 1100, 6200, 6000),  // c13 t5
].map((c, i) => ({ req: { ...c.req, seq: i + 1 }, resp: { ...c.resp, seq: i + 1 } }));
// S3 call stream (hours 9): same mechanics, no fork, ends at the rewind step.
const S3_CALLS = [
  call(9, 0, 20, 25, 1000, 100, 0),        // cold (B8)
  call(9, 1, 30, 35, 1200, 1500, 1200),
  call(9, 2, 30, 35, 1300, 2800, 2500),
  call(9, 4, 0, 5, 1400, 4000, 3700),
  call(9, 6, 30, 40, 14000, 18000, 17000), // t2 (fold turn)
  call(9, 8, 10, 15, 1100, 7000, 6700),    // t2 post-fold (fold turn)
  call(9, 9, 30, 35, 1100, 7100, 6900),    // t3 (fold turn)
  call(9, 11, 0, 5, 1200, 10000, 9300),
  call(9, 12, 0, 5, 1300, 15000, 14500),
].map((c, i) => ({ req: { ...c.req, seq: i + 1 }, resp: { ...c.resp, seq: i + 1 } }));

const S1_BILILOG = [
  `${T(10, 0, 25)} [info] [sess=sess-parent] [v=0.0.0-test] cache hit 0% (0/100 tok)`,
  `${T(10, 6, 35)} [info] [sess=sess-parent] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
  `${T(10, 6, 40)} [info] [sess=sess-parent] [v=0.0.0-test] preflight compressing (2 active blocks, sys excluded)`,
  `${T(10, 7, 30)} [info] [sess=sess-parent] [v=0.0.0-test] [acp-compress-obs] shrink 45% this-fold (~4000/9000 tok) · cumulative 45% (~4000/9000 tok) foldPoint=2 blocks=2 anchor≈200 tok (2 active blocks, sys excluded) postCtx≈5000 → next-request cache ceiling ≥85%`,
  `${T(10, 8, 15)} [info] [sess=sess-parent] [v=0.0.0-test] cache hit 95% (6700/7000 tok)`,
  `${T(10, 9, 35)} [info] [sess=sess-parent] [v=0.0.0-test] cache hit 97% (6900/7100 tok)`,
  `${T(10, 10, 5)} [info] [sess=child-aaaa] [v=0.0.0-test] lineage=forked of pfa-deadbeef12345678 — egress point fork (label s1-fork)`,
  `${T(10, 10, 6)} [info] [sess=child-aaaa] [v=0.0.0-test] [fork-adoption] fork of sess-parent: parent has 1 adoptable block(s) covering ~4000 tokens; adopting active block`,
  `${T(10, 11, 25)} [info] [sess=child-aaaa] [v=0.0.0-test] cache hit 87% (7000/8000 tok)`,
  `${T(10, 12, 55)} [info] [sess=child-aaaa] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
  `${T(10, 13, 0)} [info] [sess=child-aaaa] [v=0.0.0-test] [acp-compress-obs] shrink 38% this-fold (~3000/8000 tok) · cumulative 38% (~3000/8000 tok) foldPoint=1 blocks=1 anchor≈150 tok (1 active block, sys excluded) postCtx≈5000 → next-request cache ceiling ≥85%`,
  `${T(10, 14, 35)} [info] [sess=child-aaaa] [v=0.0.0-test] cache hit 95% (5700/6000 tok)`,
  `${T(10, 15, 35)} [info] [sess=child-aaaa] [v=0.0.0-test] cache hit 95% (5800/6100 tok)`,
].join("\n") + "\n";
const S3_BILILOG = [
  `${T(9, 0, 25)} [info] [sess=sess-parent] [v=0.0.0-test] cache hit 0% (0/100 tok)`,
  `${T(9, 6, 35)} [info] [sess=sess-parent] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
  `${T(9, 6, 40)} [info] [sess=sess-parent] [v=0.0.0-test] preflight compressing (2 active blocks, sys excluded)`,
  `${T(9, 7, 30)} [info] [sess=sess-parent] [v=0.0.0-test] [acp-compress-obs] shrink 45% this-fold (~4000/9000 tok) · cumulative 45% (~4000/9000 tok) foldPoint=2 blocks=2 anchor≈200 tok (2 active blocks, sys excluded) postCtx≈5000 → next-request cache ceiling ≥85%`,
  `${T(9, 8, 15)} [info] [sess=sess-parent] [v=0.0.0-test] cache hit 95% (6700/7000 tok)`,
  `${T(9, 10, 30)} [info] [sess=sess-parent] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
  `${T(9, 11, 5)} [info] [sess=sess-parent] [v=0.0.0-test] [acp-compress-obs] shrink 38% this-fold (~3000/8000 tok) · cumulative 38% (~3000/8000 tok) foldPoint=1 blocks=1 anchor≈150 tok (1 active block, sys excluded) postCtx≈5000 → next-request cache ceiling ≥85%`,
].join("\n") + "\n";

const S1_SCEN = [
  { t: T(10, 0, 0), kind: "run-start", cell: "dsh-IC-IC-S1-CB", config: { egressPlane: true }, model: "test", version: "0.0.0-test" },
  { t: T(10, 0, 0.5), kind: "install-check", realCopy: true, version: "0.0.0-test" },
  { t: T(10, 0, 10), kind: "turn-start", label: "t1", turn: 1, expectNoFold: true },
  { t: T(10, 4, 30), kind: "final", label: "t1", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
  { t: T(10, 5, 30), kind: "proxy-restart", from: 262144, to: 16384 },
  { t: T(10, 6, 0), kind: "turn-start", label: "t2", turn: 2, expectFold: true },
  { t: T(10, 8, 30), kind: "final", label: "t2", text: "TITLE: GATE-MARK-S07-QUIMERA", expected: ["QUIMERA"], recalled: true },
  { t: T(10, 9, 0), kind: "turn-start", label: "t2b", turn: "2b", expectFold: false },
  { t: T(10, 9, 50), kind: "final", label: "t2b", text: "DONE" },
  { t: T(10, 10, 5), kind: "fork", ok: true, status: 201, pointFork: true, label: "s1-fork", parentSession: "sess-parent", childSession: "child-aaaa", opSeq: 42, restoredFrom: "sess-parent" },
  { t: T(10, 10, 6), kind: "fork-probe", opSeq: 0, status: 400, note: "earlier-watermark point fork unsupported in this build — recorded" },
  { t: T(10, 11, 0), kind: "turn-start", label: "t3", turn: 3, expectFold: true },
  { t: T(10, 14, 0), kind: "final", label: "t3", text: "DONE", expected: ["DONE"], recalled: true },
  { t: T(10, 15, 0), kind: "turn-start", label: "t4", turn: 4, expectFold: false },
  { t: T(10, 16, 0), kind: "final", label: "t4", text: "TITLE: GATE-MARK-S07-QUIMERA\nTITLE: GATE-MARK-S40-KYRATHE", expected: ["QUIMERA", "KYRATHE"], recalled: true },
  { t: T(10, 18, 0), kind: "turn-start", label: "t5", turn: 5, expectFold: false },
  { t: T(10, 18, 40), kind: "final", label: "t5", text: "OK", expected: ["OK"], recalled: true },
  { t: T(10, 19, 0), kind: "run-end" },
];
const S3_SCEN = [
  { t: T(9, 0, 0), kind: "run-start", cell: "dsh-IC-IC-S3-CA", config: { egressPlane: false }, model: "test", version: "0.0.0-test" },
  { t: T(9, 0, 0.5), kind: "install-check", realCopy: true, version: "0.0.0-test" },
  { t: T(9, 0, 10), kind: "turn-start", label: "t1", turn: 1, expectNoFold: true },
  { t: T(9, 4, 30), kind: "final", label: "t1", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
  { t: T(9, 5, 30), kind: "proxy-restart", from: 262144, to: 16384 },
  { t: T(9, 6, 0), kind: "turn-start", label: "t2", turn: 2, expectFold: true },
  { t: T(9, 8, 30), kind: "final", label: "t2", text: "TITLE: GATE-MARK-S07-QUIMERA", expected: ["QUIMERA"], recalled: true },
  { t: T(9, 9, 0), kind: "turn-start", label: "t3", turn: 3, expectFold: true },
  { t: T(9, 12, 30), kind: "final", label: "t3", text: "DONE", expected: ["DONE"], recalled: true },
  { t: T(9, 13, 0), kind: "rewind", available: false, why: "no user-callable rewind/undo endpoint in this build (admin route table verified; only the internal client-driven abort→rewind cache seam, tests/abort-rewind-cache-seam.test.ts)" },
  { t: T(9, 14, 0), kind: "run-end" },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-ledger-selftest-s1s3-"));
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
  return { ledger, verdict: evaluate({ ledger, cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] }, baseline, storageDir: files.storageDir, scenario }) };
};
const check = (g, cellId, expect, label) => {
  console.log(`${label} (${cellId}):`);
  for (const [layer, asserts] of Object.entries(expect))
    for (const [id, status] of Object.entries(asserts))
      ok(g.layers[layer]?.[id]?.status === status, `${id} = ${status}`, `got ${g.layers[layer]?.[id]?.status ?? "absent"} ${g.layers[layer]?.[id]?.detail ?? ""}`);
};

// ---- case 1: S1 green (fork + inheritance recall) ---------------------------
console.log("case 1: S1 green fork run → expect overall pass:");
const s1f = mkFiles("s1", S1_CALLS, S1_BILILOG, S1_SCEN);
const s1 = run(S1_SCEN, "dsh-IC-IC-S1-CB", s1f);
check(s1.verdict, "dsh-IC-IC-S1-CB", {
  D: { D1: "pass", D2: "pass", D3: "pass", D4: "collect", D5: "pass", D6: "pass", D7: "pass" },
  A: { A1: "pass", A2: "pass", A3: "pass", A7: "collect", A9: "collect", A4: "skip", A5: "skip", A6: "skip", A8: "skip" },
  B: { B1: "pass", B2: "pass", B3: "pass", B4: "skip", B5: "skip", B6: "skip", B7: "skip", B8: "pass" },
  G: { G1: "collect", G2: "collect" },
  H: { H1: "pass", H2: "collect", H3: "pass", H4: "collect", H5: "skip", H6: "collect", H7: "collect", H8: "collect", H9: "collect" },
}, "case 1");
ok(s1.verdict.overall === "pass", "S1 overall = pass (green by design)", s1.verdict.overall);
// The scenario event also uses kind "fork" (per the brief); the bili.log
// line is the one carrying the parentPfa FIELD. Pinning current behavior:
// ledger.mjs coerces every captured field with Number(), so the pfa-hex
// capture lands as NaN (shared-code bug — flagged in the report). The
// "in" check stays green once that coercion is fixed.
const forkRec = s1.ledger.find((r) => r.kind === "fork" && "parentPfa" in r);
ok(!!forkRec, "ledger recognizes the bili.log fork line (kind fork, parentPfa field present)", JSON.stringify(forkRec ?? {}));
ok(s1.ledger.some((r) => r.kind === "fork" && r.childSession === "child-aaaa"), "scenario fork event survives into the ledger");
ok(!!s1.ledger.find((r) => r.kind === "adoption"), "ledger recognizes the [fork-adoption] line");
ok(S1_SCEN.some((s) => s.kind === "fork" && s.childSession) && s1.verdict.layers.D.D6.status === "pass",
  "scenario fork event present + D6 codeword recall green (inheritance surface)");

// ---- case 2: S3 red by design (rewind feature missing) ----------------------
console.log("case 2: S3 rewind cell → expect B7 fail by design, overall fail:");
const s3f = mkFiles("s3", S3_CALLS, S3_BILILOG, S3_SCEN);
const s3 = run(S3_SCEN, "dsh-IC-IC-S3-CA", s3f);
check(s3.verdict, "dsh-IC-IC-S3-CA", {
  D: { D1: "pass", D2: "pass", D3: "pass", D4: "collect", D5: "pass", D6: "pass", D7: "pass" },
  A: { A1: "pass", A2: "pass", A3: "pass", A7: "collect", A9: "collect", A4: "skip", A5: "skip", A6: "skip", A8: "skip" },
  B: { B1: "pass", B2: "pass", B3: "pass", B4: "skip", B5: "skip", B6: "skip", B7: "fail", B8: "pass" },
  G: { G1: "collect", G2: "collect" },
  H: { H1: "pass", H2: "collect", H3: "pass", H4: "collect", H5: "skip", H6: "collect", H7: "skip", H8: "collect", H9: "skip" },
}, "case 2");
ok(s3.verdict.layers.B.B7.status === "fail", "B7 = fail (撤回功能缺失，按设计红)", s3.verdict.layers.B.B7?.status);
ok(s3.verdict.overall === "fail", "S3 overall = fail (red by design until the endpoint ships)", s3.verdict.overall);
const nonB7 = Object.entries({ ...s3.verdict.layers.A, ...s3.verdict.layers.B, ...s3.verdict.layers.D, ...s3.verdict.layers.H })
  .filter(([id, v]) => v.status === "fail" && id !== "B7");
ok(nonB7.length === 0, "only B7 is red (fold mechanics itself is healthy)", nonB7.map(([id, v]) => `${id}:${v.detail ?? ""}`).join(" "));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\nselftest-s1s3: ${failures} FAILURE(S)` : "\nselftest-s1s3: all green");
process.exitCode = failures ? 1 : 0;
