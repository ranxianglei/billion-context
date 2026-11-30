#!/usr/bin/env node
// perf-baseline.mjs — build/update the per-cell performance baseline
// (gate-reports/baseline.json `perf` section) from finished cell runs.
//
// Usage:
//   node perf-baseline.mjs --runs <dir> [<dir> ...] [--update] [--cell <id>]
//
// Each <dir> is a cell scratch/run dir containing run.jsonl (the ledger)
// and verdicts.json (which carries the cell id). For every cell seen, the
// tool keeps the MEDIAN across runs of p50/p95/max (all model-call ms) and
// of each prompt-bucket p50 — median, not mean, so one slow day does not
// move the gate.
//
// Without --update it prints the computed table (dry run). With --update it
// merges into baseline.json: existing entries for the same cell are
// replaced (measured_at + sourceRuns recorded); other cells untouched.
//
// The gate (assert.mjs evalG) ENFORCES G1/G2 against this section with
// margin b.thresholds.G1.margin / G2.margin (default 1.2) once a cell has
// an entry; cells without an entry stay in collect mode.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const BASELINE = path.join(REPO, "gate-reports", "baseline.json");

const flag = (name) => process.argv.includes(`--${name}`);
const runArgs = [];
{
  const i = process.argv.indexOf("--runs");
  if (i > -1) {
    for (let j = i + 1; j < process.argv.length; j++) {
      if (process.argv[j].startsWith("--")) break;
      runArgs.push(process.argv[j]);
    }
  }
}
if (!runArgs.length) {
  console.error("usage: node perf-baseline.mjs --runs <dir> ... [--update]");
  process.exit(2);
}

function p50(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}
function median(a) {
  return p50(a.filter((x) => x != null));
}
function bucketOf(pt) {
  return pt <= 8192 ? "<=8k" : pt <= 16384 ? "8-16k" : pt <= 32768 ? "16-32k" : pt <= 65536 ? "32-64k" : ">64k";
}

const byCell = new Map(); // id -> { p50:[], p95:[], max:[], n:[], buckets: {bk: []} }
for (const dir of runArgs) {
  const rl = path.join(dir, "run.jsonl");
  const vj = path.join(dir, "verdicts.json");
  if (!fs.existsSync(rl) || !fs.existsSync(vj)) {
    console.error(`skip ${dir}: missing run.jsonl/verdicts.json`);
    continue;
  }
  const v = JSON.parse(fs.readFileSync(vj, "utf8"));
  const id = v.cell;
  const rec = fs.readFileSync(rl, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const ms = rec.filter((r) => r.kind === "call" && r.ms != null).map((r) => r.ms);
  if (!ms.length) {
    console.error(`skip ${id} (${dir}): no call timings in ledger`);
    continue;
  }
  const s = [...ms].sort((a, b) => a - b);
  const entry = byCell.get(id) ?? { p50: [], p95: [], max: [], n: [], buckets: {} };
  entry.p50.push(p50(ms));
  entry.p95.push(s[Math.floor(s.length * 0.95)]);
  entry.max.push(Math.max(...ms));
  entry.n.push(ms.length);
  for (const r of rec) {
    if (r.kind !== "call" || r.ms == null) continue;
    const pt = r.usage?.promptTokens ?? Math.round((r.promptChars ?? 0) / 4);
    const bk = bucketOf(pt);
    (entry.buckets[bk] ??= []).push(r.ms);
  }
  byCell.set(id, entry);
}

const result = {};
for (const [id, e] of byCell) {
  result[id] = {
    p50_ms: median(e.p50),
    p95_ms: median(e.p95),
    max_ms: median(e.max),
    n_calls: median(e.n),
    buckets: Object.fromEntries(Object.entries(e.buckets).map(([k, v]) => [k, median(v)])),
    runs: e.p50.length,
    measured_at: new Date().toISOString().slice(0, 10),
    source_runs: runArgs.map((d) => path.basename(d)),
  };
}

console.log(`cells: ${Object.keys(result).length}`);
for (const [id, p] of Object.entries(result)) {
  console.log(`${id}\t p50=${p.p50_ms}ms p95=${p.p95_ms}ms max=${p.max_ms}ms n=${p.n_calls} runs=${p.runs} buckets=${JSON.stringify(p.buckets)}`);
}

if (flag("update")) {
  const b = JSON.parse(fs.readFileSync(BASELINE, "utf8"));
  b.perf ??= {};
  for (const [id, p] of Object.entries(result)) b.perf[id] = p;
  b.provenance = { ...(b.provenance ?? {}), perf: "perf-baseline.mjs — median across the runs passed via --runs; G1/G2 enforce with margin thresholds.G*.margin once a cell has an entry (2026-12-01, #8046)" };
  fs.writeFileSync(BASELINE, JSON.stringify(b, null, 2) + "\n");
  console.log(`baseline.json perf section updated (${Object.keys(result).length} cells)`);
}
