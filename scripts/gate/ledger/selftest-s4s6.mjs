#!/usr/bin/env node
// selftest-s4s6.mjs — OFFLINE self-check of the S4 (repeated-restart) and S6
// (mid-session wire-switch) dsh drivers' ASSERTION surface (no model, no
// network): synthetic recorder/bili.log/scenario evidence shaped exactly like
// the two drivers emit it is pushed through ledger.mjs → assert.mjs and the
// scenario-bound bits are checked — B4 (restart → cache recovery), B6
// (wire-switch → cache recovery), H5 (restart byte-stability: the live
// block-shaped storage files must carry identical sha256 in every
// storage-snapshot — pass on stable, fail on drift), plus the match sets
// (which cells each driver claims). Also unit-checks the driver-side
// storageDigest helper (the H5 data prep).
//
// Usage: node scripts/gate/ledger/selftest-s4s6.mjs   (Exit 0 = all green.)

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLedger } from "./ledger.mjs";
import { evaluate } from "./assert.mjs";
import { expandCells } from "./matrix.mjs";
import * as s4 from "./drivers/s4-dsh.mjs";
import * as s6 from "./drivers/s6-dsh.mjs";
import * as s4pi from "./drivers/s4-pi.mjs";
import * as s4omp from "./drivers/s4-omp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const baseline = JSON.parse(fs.readFileSync(path.join(REPO, "gate-reports", "baseline.json"), "utf8"));

let failures = 0;
const ok = (cond, name, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { failures++; console.error(`  ❌ ${name}${extra ? ` — ${extra}` : ""}`); }
};

// ------------------------------------------------------------ synthetic ev --
const pad = (n) => String(n).padStart(2, "0");
const T = (min, s) => `2026-12-01T09:${pad(min)}:${pad(s)}.000Z`;
const usage = (prompt, cached) => JSON.stringify({
  choices: [{ message: { content: "ok" } }],
  usage: { prompt_tokens: prompt, completion_tokens: 5, total_tokens: prompt + 5, prompt_tokens_details: { cached_tokens: cached } },
});
// One egress call = req/resp pair. The call's ledger timestamp is req.t; the
// recorder sees the outbound wire (path) so S6 can reflect the switched wire.
const call = (seq, tMin, tSec, prompt, cached, { tools = true, ms = 1000, path: p = "/v1/chat/completions" } = {}) => ({
  req: { seq, tag: "req", t: T(tMin, tSec), method: "POST", path: p, headers: {}, body: { model: "test", messages: [{ role: "user", content: "x".repeat(Math.min(prompt, 300) * 3) }], ...(tools ? { tools: [{ type: "function", function: { name: "read" } }] } : {}) } },
  resp: { seq, tag: "resp", t: T(tMin, tSec), status: 200, ms, bytes: 100, tail: usage(prompt, cached) },
});

const AM = "/v1/messages"; // target wire for the S6 cell (dsh-IC-AM-S6-CB)

// H5 storage fixture: one block-shaped file inside the "sessions" storage
// root — mirrors the S4 driver's storageDigest over ctx.storageRoots
// (r = root basename, p = relpath, h = sha256).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-s4s6-selftest-"));
const storageDir = path.join(tmp, "storage", "sessions");
fs.mkdirSync(storageDir, { recursive: true });
fs.writeFileSync(path.join(storageDir, "blk.json"), JSON.stringify({ blockId: "b1", summary: "acp-compress block: folded t1 reads" }) + "\n");
const blkH = crypto.createHash("sha256").update(fs.readFileSync(path.join(storageDir, "blk.json"))).digest("hex");
const snapFiles = (h = blkH) => [{ r: "sessions", p: "blk.json", s: 100, m: 1, h }];

// -- S4: shape mirrors drivers/s4-dsh.mjs run(). `high` = post-last-restart
//    calls recover the cache (≥50%); false = they stay cold (<50%). --------
const s4Scenario = [
  { t: T(0, 0), kind: "run-start", cell: "dsh-IC-IC-S4-CA", config: { egressPlane: false }, model: "test" },
  { t: T(0, 1), kind: "install-check", realCopy: true, version: "0.0.0-test" },
  { t: T(0, 5), kind: "config", window: 262144, egressWire: "IC", api: "openai-completions", egressPlane: false },
  { t: T(0, 10), kind: "turn-start", label: "t1", turn: 1, expectNoFold: true },
  { t: T(0, 50), kind: "final", label: "t1", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
  { t: T(1, 0), kind: "proxy-restart", window: 16384 },
  { t: T(1, 0), kind: "storage-snapshot", n: 1, note: "baseline", digest: "aaaa", files: snapFiles(), totalBytes: 100 },
  { t: T(1, 5), kind: "turn-start", label: "t2", turn: 2, expectFold: true },
  { t: T(1, 30), kind: "final", label: "t2", text: "TITLE: GATE-MARK-S07-QUIMERA", expected: ["QUIMERA"], recalled: true },
  { t: T(2, 0), kind: "restart", signal: "SIGTERM", n: 1 },
  { t: T(2, 0), kind: "proxy-resumed", n: 1, signal: "SIGTERM", oldPid: 100, newPid: 200 },
  { t: T(2, 0), kind: "storage-snapshot", n: 2, note: "post SIGTERM", digest: "aaaa", files: snapFiles(), totalBytes: 100 },
  { t: T(2, 10), kind: "turn-start", label: "t3", turn: 3, expectFold: false },
  { t: T(2, 30), kind: "final", label: "t3", text: "TITLE: GATE-MARK-S07-QUIMERA\nTITLE: GATE-MARK-S40-KYRATHE", expected: ["QUIMERA", "KYRATHE"], recalled: true },
  { t: T(3, 0), kind: "restart", signal: "SIGKILL", n: 2 },
  { t: T(3, 0), kind: "proxy-resumed", n: 2, signal: "SIGKILL", oldPid: 200, newPid: 300 },
  { t: T(3, 0), kind: "storage-snapshot", n: 3, note: "post SIGKILL", digest: "aaaa", files: snapFiles(), totalBytes: 100 },
  { t: T(3, 10), kind: "turn-start", label: "t4", turn: 4, expectFold: false },
  { t: T(3, 30), kind: "final", label: "t4", text: "TITLE: GATE-MARK-S07-QUIMERA\nTITLE: GATE-MARK-S40-KYRATHE", expected: ["QUIMERA", "KYRATHE"], recalled: true },
  { t: T(4, 0), kind: "clean-round", n: 3, note: "control" },
  { t: T(4, 10), kind: "turn-start", label: "t5", turn: 5, expectFold: false },
  { t: T(4, 30), kind: "final", label: "t5", text: "TITLE: GATE-MARK-S07-QUIMERA\nTITLE: GATE-MARK-S40-KYRATHE", expected: ["QUIMERA", "KYRATHE"], recalled: true },
  { t: T(5, 0), kind: "turn-start", label: "t6", turn: 6, expectFold: false },
  { t: T(5, 20), kind: "final", label: "t6", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
  { t: T(6, 0), kind: "turn-start", label: "t7", turn: 7, expectFold: false },
  { t: T(6, 20), kind: "final", label: "t7", text: "OK", expected: ["OK"], recalled: true },
  { t: T(6, 30), kind: "storage-snapshot", n: 4, note: "post clean", digest: "aaaa", files: snapFiles(), totalBytes: 100 },
  { t: T(6, 40), kind: "run-end" },
];
// The last restart is n:2 (09:03:00). B4's steady window = the calls after it
// minus the first 2 warm-up. Calls 7-10 sit after it; green ≈99%, red = 5%.
const s4Calls = (high) => [
  call(1, 0, 12, 100, 0),
  call(2, 0, 20, 800, 600),
  call(3, 0, 30, 1600, 1200),
  call(4, 0, 40, 2400, 1800),
  call(5, 1, 20, 2000, 1900),
  call(6, 2, 20, 2000, 1950),
  call(7, 3, 20, 2000, high ? 1950 : 100),
  call(8, 4, 20, 2000, high ? 1960 : 100),
  call(9, 5, 10, 2000, high ? 1980 : 100),
  call(10, 6, 10, 2000, high ? 1990 : 100),
];
const s4Bililog = [
  `${T(1, 15)} [info] [sess=pfa-test] nudge INJECT (hard) — fold pressure`,
  `${T(1, 15)} [info] [sess=pfa-test] [acp-compress-obs] shrink 40% this-fold (~4000/10000 tok)`,
  `${T(1, 22)} [info] [sess=pfa-test] cache hit 95% (1900/2000 tok)`,
  `${T(2, 22)} [info] [sess=pfa-test] cache hit 97% (1950/2000 tok)`,
].join("\n") + "\n";

// -- S6: shape mirrors drivers/s6-dsh.mjs run(). door=IC, target=AM. `high` =
//    calls after the LAST wire-switch recover the cache (≥50%); false = cold.
const s6Scenario = [
  { t: T(0, 0), kind: "run-start", cell: "dsh-IC-AM-S6-CB", config: { egressPlane: true }, model: "test" },
  { t: T(0, 1), kind: "install-check", realCopy: true, version: "0.0.0-test" },
  { t: T(0, 5), kind: "config", window: 262144, egressWire: "IC", api: "openai-completions", egressPlane: true },
  { t: T(0, 10), kind: "turn-start", label: "t1", turn: 1, expectNoFold: true },
  { t: T(0, 50), kind: "final", label: "t1", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
  { t: T(1, 0), kind: "proxy-restart", window: 16384 },
  { t: T(1, 5), kind: "turn-start", label: "t2", turn: 2, expectFold: true },
  { t: T(1, 30), kind: "final", label: "t2", text: "TITLE: GATE-MARK-S07-QUIMERA", expected: ["QUIMERA"], recalled: true },
  { t: T(2, 0), kind: "wire-switch", n: 1, from: "IC", to: "AM" },
  { t: T(2, 0), kind: "proxy-resumed", n: 1, to: "AM" },
  { t: T(2, 5), kind: "turn-start", label: "t3", turn: 3, expectFold: false },
  { t: T(2, 30), kind: "final", label: "t3", text: "TITLE: GATE-MARK-S07-QUIMERA\nTITLE: GATE-MARK-S40-KYRATHE", expected: ["QUIMERA", "KYRATHE"], recalled: true },
  { t: T(3, 0), kind: "wire-switch", n: 2, from: "AM", to: "IC" },
  { t: T(3, 0), kind: "proxy-resumed", n: 2, to: "IC" },
  { t: T(3, 10), kind: "turn-start", label: "t4", turn: 4, expectFold: false },
  { t: T(3, 30), kind: "final", label: "t4", text: "TITLE: GATE-MARK-S07-QUIMERA\nTITLE: GATE-MARK-S40-KYRATHE", expected: ["QUIMERA", "KYRATHE"], recalled: true },
  { t: T(4, 10), kind: "turn-start", label: "t5", turn: 5, expectFold: false },
  { t: T(4, 30), kind: "final", label: "t5", text: "TITLE: GATE-MARK-S07-QUIMERA\nTITLE: GATE-MARK-S40-KYRATHE", expected: ["QUIMERA", "KYRATHE"], recalled: true },
  { t: T(5, 0), kind: "turn-start", label: "t6", turn: 6, expectFold: false },
  { t: T(5, 20), kind: "final", label: "t6", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
  { t: T(6, 0), kind: "turn-start", label: "t7", turn: 7, expectFold: false },
  { t: T(6, 20), kind: "final", label: "t7", text: "OK", expected: ["OK"], recalled: true },
  { t: T(6, 30), kind: "run-end" },
];
// Last wire-switch is n:2 (09:03:00). Calls 7-10 sit after it (back on IC).
const s6Calls = (high) => [
  call(1, 0, 12, 100, 0),
  call(2, 0, 20, 800, 600),
  call(3, 0, 30, 1600, 1200),
  call(4, 0, 40, 2400, 1800),
  call(5, 1, 20, 2000, 1900),
  call(6, 2, 20, 2000, 100, { path: AM }), // t3 on the switched AM wire (cold)
  call(7, 3, 20, 2000, high ? 1950 : 100),
  call(8, 4, 20, 2000, high ? 1960 : 100),
  call(9, 5, 10, 2000, high ? 1980 : 100),
  call(10, 6, 10, 2000, high ? 1990 : 100),
];
const s6Bililog = [
  `${T(1, 15)} [info] [sess=pfa-test] nudge INJECT (hard) — fold pressure`,
  `${T(1, 15)} [info] [sess=pfa-test] [acp-compress-obs] shrink 40% this-fold (~4000/10000 tok)`,
].join("\n") + "\n";

const run = (scenario, cellId, recCalls, bililog) => {
  const biliFile = path.join(tmp, "bili.log");
  fs.writeFileSync(biliFile, bililog);
  const ledger = buildLedger({ recorder: recCalls.flatMap((c) => [c.req, c.resp]), bililog: biliFile, scenario, cell: cellId });
  return evaluate({ ledger, cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] }, baseline, storageDir, scenario });
};

// --------------------------------------------------------------- match sets --
console.log("match sets:");
const cells = expandCells();
const s4set = cells.filter((c) => s4.match(c));
const s6set = cells.filter((c) => s6.match(c) && !c.na);
ok(s4set.length === 6, "S4 match = 6 diagonal non-PRX dsh cells (v3 dropped the dsh GA door)", JSON.stringify(s4set.map((c) => c.id)));
ok(s6set.length === 9, "S6 match = 9 valid off-diagonal CB non-PRX dsh cells (S6xIX cells are NA5, #8401)", JSON.stringify(s6set.map((c) => c.id)));
ok(s4set.every((c) => !c.na && c.ew === c.doorShape && c.door !== "PRX"), "S4 cells all diagonal, non-PRX, valid");
const s4piset = cells.filter((c) => s4pi.match(c));
const PI_S4_IDS = ["IC", "IR", "AM"].flatMap((w) => [`pi-${w}-${w}-S4-CA`, `pi-${w}-${w}-S4-CB`]);
ok(s4piset.length === 6, "S4 pi match = 6 diagonal non-PRX pi cells (IC/IR/AM × CA/CB)", JSON.stringify(s4piset.map((c) => c.id)));
ok([...s4piset.map((c) => c.id)].sort().join("|") === [...PI_S4_IDS].sort().join("|"),
  "S4 pi ids exactly pi-{IC,IR,AM}-{IC,IR,AM}-S4-{CA,CB}", JSON.stringify(s4piset.map((c) => c.id)));
ok(s4piset.every((c) => !c.na && c.ew === c.doorShape && c.door !== "PRX"), "S4 pi cells all diagonal, non-PRX, valid");
const s4ompset = cells.filter((c) => s4omp.match(c));
ok(s4ompset.length === 2, "S4 omp match = 2 IC-diagonal cells (CA/CB)", JSON.stringify(s4ompset.map((c) => c.id)));
ok([...s4ompset.map((c) => c.id)].sort().join("|") === "omp-IC-IC-S4-CA|omp-IC-IC-S4-CB",
  "S4 omp ids exactly omp-IC-IC-S4-CA + omp-IC-IC-S4-CB", JSON.stringify(s4ompset.map((c) => c.id)));
ok(!cells.some((c) => s4.match(c) && s4pi.match(c)), "cross-claim: no cell claimed by both s4-dsh and s4-pi");
ok(!cells.some((c) => s4pi.match(c) && s4omp.match(c)), "cross-claim: no cell claimed by both s4-pi and s4-omp");
ok(s6set.every((c) => !c.na && c.ew !== c.doorShape && c.c === "CB" && c.door !== "PRX"), "S6 cells all off-diagonal, CB, non-PRX, valid");

// ----------------------------------------------------------- S4 assertions --
console.log("S4 green (restart SIGTERM/SIGKILL + post-restart recovery ≥50%):");
const s4g = run(s4Scenario, "dsh-IC-IC-S4-CA", s4Calls(true), s4Bililog);
ok(s4g.layers.B.B4.status === "pass", "B4 = pass", `got ${s4g.layers.B.B4.status} ${JSON.stringify(s4g.layers.B.B4.value ?? {})}`);
ok(s4g.layers.H.H5.status === "pass" && s4g.layers.H.H5.value?.blockFiles === 1,
  "H5 = pass (block file byte-stable across 4 storage snapshots)", `got ${s4g.layers.H.H5.status} ${JSON.stringify(s4g.layers.H.H5.value ?? {})}`);
ok(s4g.layers.D.D6.status === "pass", "D6 = pass (dual-codeword recall recorded)", `got ${s4g.layers.D.D6.status} ${JSON.stringify(s4g.layers.D.D6.value ?? {})}`);
ok(s4g.layers.A.A2.status === "pass", "A2 = pass (fold fired in the expectFold turn)", `got ${s4g.layers.A.A2.status}`);

console.log("S4 red (kill -9 then cache stays <50%):");
const s4r = run(s4Scenario, "dsh-IC-IC-S4-CA", s4Calls(false), s4Bililog);
ok(s4r.layers.B.B4.status === "fail", "B4 = fail", `got ${s4r.layers.B.B4.status} ${JSON.stringify(s4r.layers.B.B4.value ?? {})}`);

console.log("S4 drift (block file sha changes between restart rounds):");
const s4d = run(
  s4Scenario.map((e) => (e.kind === "storage-snapshot" && e.n === 2
    ? { ...e, files: snapFiles("f".repeat(64)) } : e)),
  "dsh-IC-IC-S4-CA", s4Calls(true), s4Bililog);
ok(s4d.layers.H.H5.status === "fail" && s4d.layers.H.H5.value?.drift?.[0]?.why === "sha differs across restart rounds",
  "H5 = fail (block file sha drift across restart rounds)", JSON.stringify(s4d.layers.H.H5.value ?? {}));

// S4 scenario shape is host-agnostic: the same evidence evaluates under a pi
// cell id (only the run-start cell id + ledger cell change).
console.log("S4 green under a pi cell id (same scenario shape, pi-IC-IC-S4-CA):");
const s4piScenario = s4Scenario.map((e) => (e.kind === "run-start" ? { ...e, cell: "pi-IC-IC-S4-CA" } : e));
const s4pg = run(s4piScenario, "pi-IC-IC-S4-CA", s4Calls(true), s4Bililog);
ok(s4pg.layers.B.B4.status === "pass", "B4 = pass (pi cell id)", `got ${s4pg.layers.B.B4.status} ${JSON.stringify(s4pg.layers.B.B4.value ?? {})}`);
ok(s4pg.layers.H.H5.status === "pass" && s4pg.layers.H.H5.value?.blockFiles === 1,
  "H5 = pass (pi cell id)", `got ${s4pg.layers.H.H5.status} ${JSON.stringify(s4pg.layers.H.H5.value ?? {})}`);

// ----------------------------------------------------------- S6 assertions --
console.log("S6 green (two wire-switch + post-switch recovery ≥50%):");
const s6g = run(s6Scenario, "dsh-IC-AM-S6-CB", s6Calls(true), s6Bililog);
ok(s6g.layers.B.B6.status === "pass", "B6 = pass", `got ${s6g.layers.B.B6.status} ${JSON.stringify(s6g.layers.B.B6.value ?? {})}`);
ok(s6g.layers.H.H5.status === "skip", "H5 = skip (S4-only assertion)", `got ${s6g.layers.H.H5.status}`);

console.log("S6 red (switch then continuous low hit):");
const s6r = run(s6Scenario, "dsh-IC-AM-S6-CB", s6Calls(false), s6Bililog);
ok(s6r.layers.B.B6.status === "fail", "B6 = fail", `got ${s6r.layers.B.B6.status} ${JSON.stringify(s6r.layers.B.B6.value ?? {})}`);

// ------------------------------------------------------ storageDigest (H5) --
console.log("storageDigest (H5 driver-side data prep):");
const sdDir = path.join(tmp, "sd");
fs.mkdirSync(sdDir, { recursive: true });
fs.writeFileSync(path.join(sdDir, "state.json"), '{"a":1}');
const fakeCtx = { storageRoots: sdDir };
const d1 = s4.storageDigest(fakeCtx);
const d2 = s4.storageDigest(fakeCtx);
ok(d1.digest === d2.digest && d1.files.length === 1 && (d1.files[0].h ?? "").length === 64, "storageDigest is stable and sha256-tagged");
fs.appendFileSync(path.join(sdDir, "state.json"), "X");
const d3 = s4.storageDigest(fakeCtx);
ok(d3.digest !== d1.digest, "storageDigest changes when a storage file changes");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\nselftest-s4s6: ${failures} FAILURE(S)` : "\nselftest-s4s6: all green");
process.exitCode = failures ? 1 : 0;
