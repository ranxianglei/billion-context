#!/usr/bin/env node
// perf-baseline.mjs — build/update the per-cell performance baseline
// (gate-reports/baseline.json `perf` section) from finished cell runs.
//
// Usage:
//   node perf-baseline.mjs --runs <dir> [<dir> ...] [--update] [--cell <id>]
//   node perf-baseline.mjs --auto --manifest <tsv> [<tsv> ...] [--update]
//
// Each <dir> is a cell scratch/run dir containing run.jsonl (the ledger)
// and verdicts.json (which carries the cell id). For every cell seen, the
// tool keeps the MEDIAN across runs of p50/p95/max (all model-call ms) and
// of each prompt-bucket p50 — median, not mean, so one slow day does not
// move the gate.
//
// --auto (gate B-10): instead of taking dirs, scan the manifest TSVs
// (last-wins per cell; a row is <cell> … <scratch> — the cell field matches
// the matrix id shape, the scratch field starts with "/") and promote a
// baseline ONLY for cells that (a) have no perf entry yet (G1/G2 still in
// collect mode), (b) ended overall pass/warn, and (c) show no fail bit in
// the D/A/B layers — perf numbers from a functionally red run must not
// become the bar. nightly-gate.sh invokes this after each nightly batch so
// baseline coverage converges without manual work.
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
const collectFlag = (name) => {
  // the flag may repeat (--manifest a.tsv --manifest b.tsv): collect values
  // after every occurrence
  const out = [];
  let j = 1;
  while (j < process.argv.length) {
    if (process.argv[j] === `--${name}`) {
      j++;
      while (j < process.argv.length && !process.argv[j].startsWith("--")) out.push(process.argv[j++]);
    } else j++;
  }
  return out;
};
const runArgs = collectFlag("runs");
const manifestArgs = collectFlag("manifest");
const AUTO = flag("auto");
if (AUTO ? !manifestArgs.length : !runArgs.length) {
  console.error("usage: node perf-baseline.mjs --runs <dir> ... [--update]");
  console.error("       node perf-baseline.mjs --auto --manifest <tsv> ... [--update]");
  process.exit(2);
}

// B-10 auto-promotion: last-wins cell→scratch map from the manifest TSVs.
// Row shapes tolerated: the batch manifest (cell rc verdict secs scratch)
// and the nightly TSV (ts cell overall rc=.. secs scratch); the cell field
// is located by the matrix id shape and the scratch is the field starting
// with "/". Rows without a scratch (e.g. env-blocked) are skipped.
function autoSelect() {
  const base = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, "utf8")) : {};
  const byId = new Map();
  for (const f of manifestArgs) {
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, "utf8").trim().split("\n")) {
      const p = line.split("\t").filter(Boolean);
      const ci = p.findIndex((x) => /^[a-z0-9]+-[A-Z]{2}-[A-Z]{2}-S[0-6]-C[A-B]$/.test(x));
      const si = p.findIndex((x) => x.startsWith("/"));
      if (ci < 0 || si < 0) continue;
      byId.set(p[ci], p[si]);
    }
  }
  const sel = [];
  for (const [id, scratch] of byId) {
    if (base.perf?.[id]) continue; // already baselined — G1/G2 enforced there
    const vj = path.join(scratch, "verdicts.json");
    const rl = path.join(scratch, "run.jsonl");
    if (!fs.existsSync(vj) || !fs.existsSync(rl)) continue;
    let v; try { v = JSON.parse(fs.readFileSync(vj, "utf8")); } catch { continue; }
    // the scratch must actually belong to this manifest row — a stale scratch
    // from an earlier cell must not baseline the wrong row
    if (v.cell && v.cell !== id) continue;
    if (v.overall !== "pass" && v.overall !== "warn") continue;
    const red = ["D", "A", "B"].some((L) =>
      Object.values(v.layers?.[L] ?? {}).some((b) => b.status === "fail"));
    if (red) continue;
    sel.push({ id, scratch });
  }
  console.log(`--auto: ${byId.size} cells in manifest(s), ${sel.length} promotable (no perf entry + overall pass/warn + D/A/B no-fail)`);
  return sel.map((s) => s.scratch);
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

const runDirs = AUTO ? autoSelect() : runArgs;
if (!runDirs.length) {
  console.log("nothing to do");
  process.exit(0);
}
const byCell = new Map(); // id -> { p50:[], p95:[], max:[], n:[], buckets: {bk: []} }
for (const dir of runDirs) {
  const rl = path.join(dir, "run.jsonl");
  const vj = path.join(dir, "verdicts.json");
  if (!fs.existsSync(rl) || !fs.existsSync(vj)) {
    console.error(`skip ${dir}: missing run.jsonl/verdicts.json`);
    continue;
  }
  const v = JSON.parse(fs.readFileSync(vj, "utf8"));
  const id = v.cell;
  if (!id) {
    console.error(`skip ${dir}: verdicts.json has no cell field (not an assert.mjs verdict?)`);
    continue;
  }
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
    source_runs: runDirs.map((d) => path.basename(d)),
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
  // provenance may pre-date this script as a plain string — spreading a
  // string shatters it into char-index keys (that is how baseline.json's
  // original note was destroyed; guard before merging).
  const prov = typeof b.provenance === "string" ? { initial: b.provenance } : { ...(b.provenance ?? {}) };
  prov.perf = "perf-baseline.mjs — median across the runs passed via --runs; G1/G2 enforce with G*.margin once a cell has an entry (2026-12-01, #8046)";
  b.provenance = prov;
  fs.writeFileSync(BASELINE, JSON.stringify(b, null, 2) + "\n");
  console.log(`baseline.json perf section updated (${Object.keys(result).length} cells)`);
}
