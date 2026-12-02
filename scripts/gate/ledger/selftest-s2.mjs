#!/usr/bin/env node
// selftest-s2.mjs — OFFLINE self-check for the S2 (model-switch) driver's
// assertion surface. No model, no network: a synthetic S2 run — recorder
// JSONL interleaving two upstreams (routedTo 127.0.0.1:8299 /
// 127.0.0.1:18081), bili.log with the post-switch fork/lineage events and
// cache reports, scenario.jsonl with the "model-switch" event — is pushed
// through ledger.mjs → assert.mjs exactly like a real cell run.
//
// Locks (per the S2 brief):
//   1. B5 PASS path — steady cache ≥75% after the model-switch event.
//   2. B5 FAIL path — post-switch calls stay cold on the new upstream.
//   3. driver match set = the 8 dsh diagonal S2 cells, with negative rows
//      (PRX door, off-diagonal, other scenario, other host).
//   4. ledger capture of the fork/lineage evidence: "lineage=forked of
//      pfa-…", "[fork-adoption]", "demoting to untrusted" become typed
//      events.
//
// Also pins two CURRENT shared-code gap semantics so a mainline fix to
// assert.mjs forces a deliberate re-bless of this file (see the S2 report):
//   • A3 = fail — the A layer is not scenario-gated, so a single-fold S2
//     run (by design: the fold happens on upstream 1) trips "folds ≥ 2".
//   • B2 = fail — B2's steady window has no post-switch warm-up exclusion,
//     so the first two (legitimately cold) calls on the new upstream count
//     as low hits.
//
// Usage: node scripts/gate/ledger/selftest-s2.mjs
// Exit 0 = all green.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildLedger } from "./ledger.mjs";
import { evaluate } from "./assert.mjs";
import { loadMatrix, expandCells } from "./matrix.mjs";
import { match as s2Match, meta } from "./drivers/s2-dsh.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const baseline = JSON.parse(fs.readFileSync(path.join(REPO, "gate-reports", "baseline.json"), "utf8"));

let failures = 0;
const ok = (cond, name, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { failures++; console.error(`  ❌ ${name}${extra ? ` — ${extra}` : ""}`); }
};

// ------------------------------------------------------------- driver meta --
console.log("driver meta + match set:");
ok(meta.id === "s2-dsh" && meta.host === "dsh" && meta.scenario === "S2" && meta.foldExpectation === "fold",
  "meta = s2-dsh / dsh / S2 / fold", JSON.stringify(meta));

const m = loadMatrix();
const cells = expandCells(m);
const hit = cells.filter((x) => s2Match(x)).map((x) => x.id).sort();
const want = [
  "dsh-AM-AM-S2-CB", "dsh-AM-AM-S2-CA",
  "dsh-GA-GA-S2-CB", "dsh-GA-GA-S2-CA",
  "dsh-IC-IC-S2-CB", "dsh-IC-IC-S2-CA",
  "dsh-IR-IR-S2-CB", "dsh-IR-IR-S2-CA",
].sort();
ok(JSON.stringify(hit) === JSON.stringify(want), "match hits exactly the 8 dsh diagonal S2 cells (4 doors × 2C)", hit.join(","));
for (const id of ["dsh-PRX-IC-S2-CA", "dsh-IC-IR-S2-CA", "dsh-IC-IC-S0-CA", "pi-IC-IC-S2-CA"]) {
  const cell = cells.find((x) => x.id === id);
  ok(!!cell, `cell ${id} exists in the matrix (negative row not vacuous)`);
  ok(cell && !s2Match(cell), `match rejects ${id}`, "unexpectedly matched");
}

// ---------------------------------------------------------- synthetic run ---
// S2-shaped run of dsh-IC-IC-S2-CA: big window → shrink → fold on upstream 1
// (127.0.0.1:8299, model test-model-1) → model-switch → t3/t4 on upstream 2
// (127.0.0.1:18081, model test-model-2). Call times sit inside their turns:
//   t1 10:00:02–10:00:50 (no fold)   c1 cold, c2 corpus-heavy
//   t2 10:00:50–10:01:48 (the fold)  c3; fold event 10:01:25
//   t3 10:01:48–10:02:25             c4+c5 (warm-up rounds on the new upstream)
//   t4 10:02:25–run-end              c6+c7 (steady)
const T = (min, s) => `2026-12-01T10:${String(min).padStart(2, "0")}:${String(s).padStart(2, "0")}.000Z`;
const usage = (prompt, cached) => JSON.stringify({
  choices: [{ message: { content: "ok" } }],
  usage: { prompt_tokens: prompt, completion_tokens: 5, total_tokens: prompt + 5, prompt_tokens_details: { cached_tokens: cached } },
});
const U1 = { url: "127.0.0.1:8299", model: "test-model-1" };
const U2 = { url: "127.0.0.1:18081", model: "test-model-2" };
const mkCall = (seq, u, reqT, respT, ms, prompt, cached) => ({
  req: {
    seq, tag: "req", t: reqT, method: "POST", path: "/v1/chat/completions", headers: {},
    routedTo: u.url,
    body: { model: u.model, messages: [{ role: "user", content: "x".repeat(prompt * 3) }], tools: [{ type: "function", function: { name: "read" } }] },
  },
  resp: { seq, tag: "resp", t: respT, status: 200, ms, bytes: 100, tail: usage(prompt, cached) },
});
const CALLS = [
  mkCall(1, U1, T(0, 5), T(0, 6), 1000, 100, 0),        // cold start (B8)
  mkCall(2, U1, T(0, 40), T(0, 45), 2000, 12000, 11400),// corpus reads in, hot
  mkCall(3, U1, T(1, 10), T(1, 20), 14000, 12500, 12100),// fold turn t2
  mkCall(4, U2, T(1, 50), T(1, 55), 1200, 3000, 500),   // post-switch warm-up 1
  mkCall(5, U2, T(2, 10), T(2, 15), 1100, 3100, 400),   // post-switch warm-up 2
  mkCall(6, U2, T(2, 30), T(2, 35), 1000, 3200, 2500),  // steady (78.1%)
  mkCall(7, U2, T(2, 50), T(2, 55), 1000, 3210, 2500),  // steady (77.9%)
];
// Case-2 variant: the new upstream's cache never warms — steady stays cold.
const CALLS_COLD = CALLS.map((c, i) =>
  i >= 5 ? mkCall(6 + (i - 5), U2, c.req.t, c.resp.t, c.resp.ms, JSON.parse(c.resp.tail).usage.prompt_tokens, 200) : c);

const BILILOG = [
  `${T(0, 6)} [info] [sess=pfa-0a1b2c3d] [v=0.0.0-test] cache hit 0% (0/100 tok)`,
  `${T(0, 45)} [info] [sess=pfa-0a1b2c3d] [v=0.0.0-test] cache hit 95% (11400/12000 tok)`,
  `${T(1, 20)} [info] [sess=pfa-0a1b2c3d] [v=0.0.0-test] cache hit 97% (12100/12500 tok)`,
  `${T(1, 21)} [info] [sess=pfa-0a1b2c3d] [v=0.0.0-test] nudge INJECT (hard) — fold pressure`,
  `${T(1, 22)} [info] [sess=pfa-0a1b2c3d] [v=0.0.0-test] preflight compressing (4 active blocks, sys excluded)`,
  `${T(1, 25)} [info] [sess=pfa-0a1b2c3d] [v=0.0.0-test] [acp-compress-obs] shrink 42% this-fold (~5000/12000 tok) · cumulative 42% (~5000/12000 tok) foldPoint=3 blocks=4 anchor≈300 tok (4 active blocks, sys excluded) postCtx≈7000 → next-request cache ceiling ≥80%`,
  `${T(1, 45)} [info] [sess=pfa-4e5f6a7b] [v=0.0.0-test] lineage=forked of pfa-0a1b2c3d (model switched to test-model-2)`,
  `${T(1, 46)} [info] [sess=pfa-4e5f6a7b] [v=0.0.0-test] [fork-adoption] fork of pfa-0a1b2c3d: parent has 2 adoptable blocks; adopted 2`,
  `${T(1, 47)} [info] [sess=pfa-4e5f6a7b] [v=0.0.0-test] demoting to untrusted usage baseline (upstream changed, cited numbers not comparable)`,
  `${T(1, 55)} [info] [sess=pfa-4e5f6a7b] [v=0.0.0-test] cache hit 17% (500/3000 tok)`,
  `${T(2, 15)} [info] [sess=pfa-4e5f6a7b] [v=0.0.0-test] cache hit 13% (400/3100 tok)`,
  `${T(2, 35)} [info] [sess=pfa-4e5f6a7b] [v=0.0.0-test] cache hit 78% (2500/3200 tok)`,
  `${T(2, 55)} [info] [sess=pfa-4e5f6a7b] [v=0.0.0-test] cache hit 78% (2500/3210 tok)`,
].join("\n") + "\n";

const scenBase = [
  { t: T(0, 0), kind: "run-start", cell: "dsh-IC-IC-S2-CA", config: { egressPlane: false }, model: U1.model, version: "0.0.0-test" },
  { t: T(0, 1), kind: "install-check", realCopy: true, version: "0.0.0-test" },
  { t: T(0, 2), kind: "turn-start", label: "t1", expectNoFold: true },
  { t: T(0, 47), kind: "final", label: "t1", text: "TITLE: GATE-MARK-S40-KYRATHE", expected: ["KYRATHE"], recalled: true },
  { t: T(0, 50), kind: "proxy-restart", from: 262144, to: 16384 },
  { t: T(0, 51), kind: "turn-start", label: "t2", expectFold: true },
  { t: T(1, 28), kind: "final", label: "t2", text: "TITLE: GATE-MARK-S07-QUIMERA", expected: ["QUIMERA"], recalled: true },
  { t: T(1, 30), kind: "model-switch", from: U1.model, to: U2.model },
  { t: T(1, 31), kind: "config", window: 16384, egressWire: "IC", api: "openai-completions", egressPlane: false },
  { t: T(1, 48), kind: "turn-start", label: "t3" },
  { t: T(2, 12), kind: "final", label: "t3", text: "TITLE: GATE-MARK-S07-QUIMERA\nTITLE: GATE-MARK-S40-KYRATHE\nDONE", expected: ["QUIMERA", "KYRATHE"], recalled: true },
  { t: T(2, 25), kind: "turn-start", label: "t4" },
  { t: T(2, 52), kind: "final", label: "t4", text: "OK", expected: ["OK"], recalled: true },
  { t: T(2, 55), kind: "run-end" },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-ledger-selftest-s2-"));
const biliFile = path.join(tmp, "bili.log");
fs.writeFileSync(biliFile, BILILOG);
const storageDir = path.join(tmp, "storage");
fs.mkdirSync(path.join(storageDir, "sessions"), { recursive: true });
fs.writeFileSync(path.join(storageDir, "sessions", "blk.json"), JSON.stringify({ blockId: "b1", summary: "acp-compress block: folded t1 reads (pre-switch)" }) + "\n");

const run = (scenario, callList, cellId = "dsh-IC-IC-S2-CA") => {
  const recorder = callList.flatMap((c) => [c.req, c.resp]);
  const ledger = buildLedger({ recorder, bililog: biliFile, scenario, cell: cellId });
  const verdict = evaluate({
    ledger,
    cell: { id: cellId, s: cellId.split("-")[3], c: cellId.split("-")[4] },
    // Strip the live perf section: synthetic timings must stay independent of
    // which cells carry a perf-baseline entry (selftest.mjs case 1 pattern).
    baseline: { ...baseline, perf: {} },
    storageDir: path.join(storageDir),
    scenario,
  });
  return { ledger, verdict };
};

// ---- case 1: green B5 (steady ≥75% after the switch) ------------------------
console.log("case 1: warm second upstream → expect B5 pass:");
const { ledger: L, verdict: g } = run(scenBase, CALLS);

// Ledger capture of the fork/lineage evidence (regexes must have fired).
// RE-PINNED 2026-12-01: mainline fixed the blind Number() coercion in
// ledger.mjs (fork's parentPfa stays a string), so the pin is now the
// positive identity check.
const fork = L.find((r) => r.kind === "fork");
ok(!!fork && fork.t === T(1, 45), "ledger captures the fork event (lineage=forked of …)", JSON.stringify(fork ?? null));
ok(fork && fork.parentPfa === "pfa-0a1b2c3d",
  "fork.parentPfa preserved as string (ledger.mjs no longer Number()-coerces the fork capture)",
  String(fork?.parentPfa));
ok(L.some((r) => r.kind === "adoption"), "ledger captures [fork-adoption] event");
ok(L.some((r) => r.kind === "demote"), "ledger captures demote-to-untrusted event");
ok(L.filter((r) => r.kind === "call").length === 7, "ledger pairs all 7 recorder req/resp", String(L.filter((r) => r.kind === "call").length));
const routed = L.filter((r) => r.kind === "call").map((c) => c.path).every((p) => p === "/v1/chat/completions");
ok(routed, "all 7 calls are IC-wire (diagonal IC-IC cell)");

ok(g.layers.A.A1.status === "pass", "A1 = pass (no fold in the protected-zone turn)");
ok(g.layers.A.A2.status === "pass", "A2 = pass (fold inside the expectFold turn, on upstream 1)");
ok(g.layers.B.B8.status === "pass", "B8 = pass (first call cold)");
ok(g.layers.D.D6.status === "pass", "D6 = pass (S07+S40 markers recalled across the switch)", JSON.stringify(g.layers.D.D6.value ?? {}));
ok(g.layers.B.B5.status === "pass" && g.layers.B.B5.value?.hitPct >= 75,
  "B5 = pass (post-switch steady cache ≥75%)", `got ${g.layers.B.B5.status} ${JSON.stringify(g.layers.B.B5.value ?? {})}`);

// RE-PINNED 2026-12-01 (mainline fixes landed in 0a4be686):
// - B2's steady window now excludes the two post-switch warm-up calls, so the
//   cold t3 calls no longer count as low hits → B2 = pass.
// - overall aggregates only this cell's owned bits (layersForCell), so the
//   A3 diagnostic fail (A3 is not an S2-owned bit) does not sink overall.
ok(g.layers.B.B2.status === "pass", "B2 = pass (post-switch warm-up excluded from the steady window)", JSON.stringify(g.layers.B.B2.value ?? {}));
ok(g.layers.A.A3.status === "fail", "A3 = fail (diagnostic — single-fold S2 run vs 'folds ≥ 2'; not an S2-owned bit)");
ok(g.overall === "pass", "overall = pass (owned-bits aggregation: A3 diagnostic does not sink overall)", g.overall);

// ---- case 2: cold second upstream → B5 fail ----------------------------------
console.log("case 2: cold second upstream → expect B5 fail, overall fail:");
const r = run(scenBase, CALLS_COLD);
ok(r.verdict.layers.B.B5.status === "fail" && (r.verdict.layers.B.B5.value?.hitPct ?? 100) < 75,
  "B5 = fail (post-switch steady cache <75%)", `got ${r.verdict.layers.B.B5.status} ${JSON.stringify(r.verdict.layers.B.B5.value ?? {})}`);
ok(r.verdict.overall === "fail", "overall = fail");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\nselftest-s2: ${failures} FAILURE(S)` : "\nselftest-s2: all green");
process.exitCode = failures ? 1 : 0;
