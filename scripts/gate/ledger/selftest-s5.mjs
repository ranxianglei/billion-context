#!/usr/bin/env node
// selftest-s5.mjs — OFFLINE self-check of the S5 compression-injection bits
// (A4/A5/A6/A8 in assert.mjs): synthetic scenario/bili.log evidence with the
// driver's `phase` tags is pushed through ledger.mjs → assert.mjs. No model,
// no network, no real cell run.
//
// Green:   burst 0 folds / overload fold+recall / fault collect / lowctx 0 folds
//          → A4 pass, A5 pass, A6 collect, A8 pass
// Red A4:  a fold inside the burst phase   → A4 fail (compression jitter)
// Red A5:  no fold in the expectFold turn  → A5 fail (该压不压)
// Red A8:  a fold inside the lowctx phase  → A8 fail (self-initiated fold)
// Non-S5:  scenario without phase events   → A4-A8 all skip
//
// Usage: node scripts/gate/ledger/selftest-s5.mjs
// Exit 0 = all green.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLedger } from "./ledger.mjs";
import { evaluate } from "./assert.mjs";
import { loadMatrix, expandCells, layersForCell, counts } from "./matrix.mjs";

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
ok(c.main.total === 840 && c.main.na === 672, "main v4: 840 raw / 672 N-A (Interactions IX egress lane; #8401)", JSON.stringify(c.main));
ok(c.ext1.total === 90, "ext1: 90", JSON.stringify(c.ext1));
ok(c.ext2.total === 60, "ext2: 60 (C-A only)", JSON.stringify(c.ext2));
ok(c.ext3.total === 110, "ext3: 110 (C-A only)", JSON.stringify(c.ext3));
const valid = expandCells(m).filter((x) => !x.na).length;
ok(valid === 220, "total valid cells = 220 (4x4 line-holding; v4 adds the Interactions IX lane; #8401)", `got ${valid}`);
const s5layers = layersForCell(expandCells(m).find((x) => x.id === "dsh-IC-IC-S5-CA"), m);
ok(s5layers.includes("A4") && s5layers.includes("A5") && s5layers.includes("A6") && s5layers.includes("A8") &&
   !s5layers.includes("A2") && !s5layers.includes("A7") && !s5layers.includes("A9"),
  "S5 cell carries A4/A5/A6/A8 only (not the S0 bits)", s5layers.join(","));
ok(expandCells(m).every((x) => /^(dsh|pi|codex|opencode2?|claude|[a-z]+)-[A-Z0-9]+-[A-Z]{2}-S\d-C[A-Z]$/.test(x.id)),
  "cell IDs match the host-door-ew-scenario-config grammar");

// ---------------------------------------------------------- synthetic run ---
// One S5-shaped run: 4 phases (burst b1..b8 / overload o1,o2 / fault f1,f2 /
// lowctx l1..l5), the ONLY fold of the run inside the o1 (expectFold) window.
const T = (min, s) => `2026-12-01T09:${String(min).padStart(2, "0")}:${String(s).padStart(2, "0")}.000Z`;
const usage = (prompt, cached) => JSON.stringify({
  choices: [{ message: { content: "ok" } }],
  usage: { prompt_tokens: prompt, completion_tokens: 5, total_tokens: prompt + 5, prompt_tokens_details: { cached_tokens: cached } },
});
const CALLS = [
  { min: 0, s: 2, ms: 1000, prompt: 100, cached: 0 },     // cold start (B8)
  { min: 0, s: 12, ms: 900, prompt: 300, cached: 240 },   // burst steady
  { min: 1, s: 18, ms: 14000, prompt: 6000, cached: 900 },// overload turn o1
  { min: 1, s: 45, ms: 1200, prompt: 8000, cached: 6400 },// post-fold recall o2
  { min: 2, s: 2, ms: 1000, prompt: 1500, cached: 1200 }, // fault f1
  { min: 2, s: 8, ms: 1000, prompt: 1600, cached: 1500 }, // fault recall f2
  { min: 3, s: 2, ms: 1000, prompt: 2000, cached: 1900 }, // lowctx l1
].map((c, i) => ({
  req: { seq: i + 1, tag: "req", t: T(c.min, c.s), method: "POST", path: "/v1/chat/completions", headers: {}, body: { model: "test", messages: [{ role: "user", content: "x".repeat(c.prompt * 3) }], tools: [{ type: "function", function: { name: "read" } }] } },
  resp: { seq: i + 1, tag: "resp", t: T(c.min, c.s + 1), status: 200, ms: c.ms, bytes: 100, tail: usage(c.prompt, c.cached) },
}));
const FOLD_OVERLOAD = `${T(1, 15)} [info] [sess=pfa-s5] [v=0.0.0-test] [acp-compress-obs] shrink 42% this-fold (~5000/12000 tok) · cumulative 42% (~5000/12000 tok) foldPoint=3 blocks=4 anchor≈300 tok (4 active blocks, sys excluded) postCtx≈7000 → next-request cache ceiling ≥80%`;
const FOLD_BURST = `${T(0, 4)} [info] [sess=pfa-s5] [v=0.0.0-test] [acp-compress-obs] shrink 35% this-fold (~2000/6000 tok) · cumulative 35% (~2000/6000 tok) foldPoint=2 blocks=2 anchor≈100 tok (2 active blocks, sys excluded) postCtx≈3500 → next-request cache ceiling ≥80%`;
const FOLD_LOWCTX = `${T(3, 4)} [info] [sess=pfa-s5] [v=0.0.0-test] [acp-compress-obs] shrink 30% this-fold (~1000/4000 tok) · cumulative 30% (~1000/4000 tok) foldPoint=1 blocks=1 anchor≈50 tok (1 active blocks, sys excluded) postCtx≈2500 → next-request cache ceiling ≥80%`;
const BILI_BASE = [
  `${T(0, 1)} [info] [sess=pfa-s5] [v=0.0.0-test] cache hit 0% (0/100 tok)`,
  `${T(0, 13)} [info] [sess=pfa-s5] [v=0.0.0-test] cache hit 80% (240/300 tok)`,
  `${T(1, 10)} [info] [sess=pfa-s5] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
];
const BILI_TAIL = [
  `${T(1, 18)} [info] [sess=pfa-s5] [v=0.0.0-test] cache hit 85% (6800/8000 tok)`,
  `${T(2, 3)} [info] [sess=pfa-s5] [v=0.0.0-test] cache hit 80% (1200/1500 tok)`,
  `${T(3, 3)} [info] [sess=pfa-s5] [v=0.0.0-test] cache hit 95% (1900/2000 tok)`,
];
const biliLog = (foldLines) => [...BILI_BASE, ...foldLines, ...BILI_TAIL].join("\n") + "\n";
const scenS5 = [
  { t: T(0, 0), kind: "run-start", cell: "dsh-IC-IC-S5-CA", model: "test", version: "0.0.0-test" },
  { t: T(0, 0), kind: "install-check", realCopy: true, version: "0.0.0-test" },
  // burst: 8 short high-frequency turns, no folds allowed
  { t: T(0, 0), kind: "phase", phase: "burst" },
  ...[1, 2, 3, 4, 5, 6, 7, 8].flatMap((i) => [
    { t: T(0, 2 + (i - 1) * 2), kind: "turn-start", label: `b${i}`, phase: "burst", turn: i, expectFold: false },
    { t: T(0, 3 + (i - 1) * 2), kind: "final", label: `b${i}`, text: "DONE", expected: ["DONE"], recalled: true },
  ]),
  // overload: one big turn must fold, then a no-tool recall
  { t: T(1, 0), kind: "phase", phase: "overload" },
  { t: T(1, 5), kind: "turn-start", label: "o1", phase: "overload", turn: 9, expectFold: true },
  { t: T(1, 30), kind: "final", label: "o1", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
  { t: T(1, 40), kind: "turn-start", label: "o2", phase: "overload", turn: 10, expectFold: false },
  { t: T(1, 50), kind: "final", label: "o2", text: "TITLE: GATE-MARK-S07-QUIMERA", expected: ["QUIMERA"], recalled: true },
  // fault: injection research record (collect route) + two normal turns
  { t: T(2, 0), kind: "phase", phase: "fault" },
  { t: T(2, 0), kind: "fault-injection", available: false, why: "no isolatable compress-fault surface at gate level (see driver FAULT_WHY)" },
  { t: T(2, 1), kind: "turn-start", label: "f1", phase: "fault", turn: 11, expectFold: false },
  { t: T(2, 3), kind: "final", label: "f1", text: "DONE", expected: ["DONE"], recalled: true },
  { t: T(2, 6), kind: "turn-start", label: "f2", phase: "fault", turn: 12, expectFold: false },
  { t: T(2, 10), kind: "final", label: "f2", text: "TITLE: GATE-MARK-S01-KOAPEL", expected: ["KOAPEL"], recalled: true },
  // lowctx: big window, low context, no self-initiated fold
  { t: T(3, 0), kind: "phase", phase: "lowctx" },
  ...[1, 2, 3, 4, 5].flatMap((i) => [
    { t: T(3, 2 * (i - 1)), kind: "turn-start", label: `l${i}`, phase: "lowctx", turn: 12 + i, expectFold: false },
    { t: T(3, 2 * (i - 1) + 1), kind: "final", label: `l${i}`, text: "OK", expected: ["OK"], recalled: true },
  ]),
  { t: T(3, 12), kind: "run-end" },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-ledger-selftest-s5-"));
const recFile = path.join(tmp, "upstream.jsonl");
fs.writeFileSync(recFile, CALLS.flatMap((c) => [c.req, c.resp]).map((l) => JSON.stringify(l)).join("\n") + "\n");
const biliFile = path.join(tmp, "bili.log");
fs.writeFileSync(biliFile, biliLog([FOLD_OVERLOAD]));
const storageDir = path.join(tmp, "storage", "sessions");
fs.mkdirSync(storageDir, { recursive: true });
fs.writeFileSync(path.join(storageDir, "blk.json"), JSON.stringify({ blockId: "b1", summary: "acp-compress block: folded o1 reads" }) + "\n");

const readScen = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const run = (scenario, cellId, rec = recFile) => {
  const ledger = buildLedger({ recorder: readScen(rec), bililog: biliFile, scenario, cell: cellId });
  return evaluate({ ledger, cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] }, baseline, storageDir: path.join(tmp, "storage"), scenario });
};

// ---- case 1: green S5 -------------------------------------------------------
console.log("case 1: green S5 run → expect A4 pass / A5 pass / A6 collect / A8 pass:");
const g = run(scenS5, "dsh-IC-IC-S5-CA");
ok(g.layers.A.A4.status === "pass", "A4 = pass (burst: 0 folds)", JSON.stringify(g.layers.A.A4 ?? {}));
ok(g.layers.A.A5.status === "pass", "A5 = pass (overload: the expectFold turn folded)", JSON.stringify(g.layers.A.A5 ?? {}));
ok(g.layers.A.A6.status === "collect" && g.layers.A.A6.value?.available === false, "A6 = collect (fault injection unavailable, why recorded)", JSON.stringify(g.layers.A.A6 ?? {}));
ok(g.layers.A.A8.status === "pass", "A8 = pass (lowctx: 0 folds)", JSON.stringify(g.layers.A.A8 ?? {}));

// ---- case 2: red A4 (a fold inside the burst phase) -------------------------
console.log("case 2: burst-phase fold → expect A4 fail (jitter), A5/A8 still pass:");
fs.writeFileSync(biliFile, biliLog([FOLD_BURST, FOLD_OVERLOAD]));
const a4 = run(scenS5, "dsh-IC-IC-S5-CA");
ok(a4.layers.A.A4.status === "fail", "A4 = fail (fold in burst)", JSON.stringify(a4.layers.A.A4 ?? {}));
ok(a4.layers.A.A4.value?.foldsInBurst === 1, "A4 value names the burst fold", JSON.stringify(a4.layers.A.A4.value ?? {}));
ok(a4.layers.A.A5.status === "pass", "A5 = pass (overload fold intact)", a4.layers.A.A5.status);
ok(a4.layers.A.A8.status === "pass", "A8 = pass (lowctx untouched)", a4.layers.A.A8.status);

// ---- case 3: red A5 (overload should have folded, did not) ------------------
console.log("case 3: no overload fold → expect A5 fail, A4/A8 still pass:");
fs.writeFileSync(biliFile, biliLog([]));
const a5 = run(scenS5, "dsh-IC-IC-S5-CA");
ok(a5.layers.A.A5.status === "fail", "A5 = fail (expectFold turn did not fold)", JSON.stringify(a5.layers.A.A5 ?? {}));
ok(a5.layers.A.A4.status === "pass", "A4 = pass (burst untouched)", a5.layers.A.A4.status);
ok(a5.layers.A.A8.status === "pass", "A8 = pass (lowctx untouched)", a5.layers.A.A8.status);

// ---- case 4: red A8 (self-initiated fold in lowctx) --------------------------
console.log("case 4: lowctx-phase fold → expect A8 fail, A4/A5 still pass:");
fs.writeFileSync(biliFile, biliLog([FOLD_OVERLOAD, FOLD_LOWCTX]));
const a8 = run(scenS5, "dsh-IC-IC-S5-CA");
ok(a8.layers.A.A8.status === "fail", "A8 = fail (fold in lowctx)", JSON.stringify(a8.layers.A.A8 ?? {}));
ok(a8.layers.A.A8.value?.foldsInLowctx === 1, "A8 value names the lowctx fold", JSON.stringify(a8.layers.A.A8.value ?? {}));
ok(a8.layers.A.A4.status === "pass", "A4 = pass (burst untouched)", a8.layers.A.A4.status);
ok(a8.layers.A.A5.status === "pass", "A5 = pass (overload fold intact)", a8.layers.A.A5.status);

// ---- case 5: non-S5 scenario (no phase events) → all skip --------------------
console.log("case 5: non-S5 scenario (no phase events) → expect A4-A8 all skip:");
const scenNonS5 = [
  { t: T(0, 0), kind: "run-start", cell: "dsh-IC-IC-S3-CA", model: "test", version: "0.0.0-test" },
  { t: T(0, 5), kind: "turn-start", label: "t1", expectFold: true },
  { t: T(0, 30), kind: "final", label: "t1", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
  { t: T(0, 40), kind: "rewind", message: "user asked to withdraw the last message" },
  { t: T(0, 50), kind: "run-end" },
];
const ns = run(scenNonS5, "dsh-IC-IC-S3-CA");
for (const id of ["A4", "A5", "A6", "A8"])
  ok(ns.layers.A[id]?.status === "skip", `${id} = skip (no matching phase events)`, ns.layers.A[id]?.status);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\nselftest-s5: ${failures} FAILURE(S)` : "\nselftest-s5: all green");
process.exitCode = failures ? 1 : 0;
