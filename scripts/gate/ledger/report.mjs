#!/usr/bin/env node
// report.mjs — render a cell run's report and update the coverage bitmap.
//
// Inputs: verdicts.json (from assert.mjs), the run dir (which holds the raw
// evidence: upstream.jsonl, bili.log, scenario.jsonl, run.jsonl, dsh-*.jsonl),
// and the repo's gate-reports/. Outputs:
//   <runDir>/summary.md          — human-readable run report
//   gate-reports/cov.json        — the 格×断言 位图 (updated in place)
//   gate-reports/coverage.md     — regenerated from cov.json
// Run reports land in gate-reports/runs/<ts>-<cellId>/ — committed for the
// baseline report, gitignored for routine runs (see gate-reports/.gitignore).
//
// Usage:
//   node report.mjs --verdicts <runDir>/verdicts.json --run-dir <runDir> \
//       [--commit-report]   # commit-report copies the run dir into gate-reports/runs/

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPORTS_DIR, renderCoverage, loadMatrix } from "./matrix.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d; };
const MARK = { pass: "✅", fail: "❌", warn: "⚠️", collect: "🔵", skip: "—", blocked: "⛔", "n/a": "N/A" };

export function renderSummary(v) {
  const L = [];
  L.push(`# gate run — ${v.cell}`);
  L.push("");
  L.push(`- time: ${v.ts}`);
  L.push(`- overall: **${v.overall}**`);
  L.push(`- summary: calls=${v.summary.calls} folds=${v.summary.folds} steadyHitPct=${v.summary.steadyHitPct} p50Ms=${v.summary.p50Ms} maxFieldBytes=${v.summary.maxFieldBytes}`);
  L.push("");
  for (const [layer, asserts] of Object.entries(v.layers)) {
    L.push(`## 层 ${layer}`);
    L.push("");
    L.push("| 断言 | 状态 | 值 |");
    L.push("|---|---|---|");
    for (const [id, r] of Object.entries(asserts)) {
      const val = typeof r.value === "object" && r.value !== null ? JSON.stringify(r.value) : "";
      L.push(`| ${id} | ${MARK[r.status] ?? "?"} ${r.status} | ${val}${r.detail ? ` · ${r.detail}` : ""} |`);
    }
    L.push("");
  }
  return L.join("\n") + "\n";
}

function updateCov(verdicts) {
  const covPath = path.join(REPORTS_DIR, "cov.json");
  const cov = fs.existsSync(covPath) ? JSON.parse(fs.readFileSync(covPath, "utf8")) : {};
  const prev = cov[verdicts.cell] ?? { layers: {} };
  for (const [layer, asserts] of Object.entries(verdicts.layers)) {
    prev.layers[layer] = prev.layers[layer] ?? {};
    for (const [id, r] of Object.entries(asserts)) {
      // A pass only ever comes from real evidence; keep a prior pass when
      // this run skipped the assertion (e.g. optional scenario leg).
      if (r.status === "skip" && prev.layers[layer][id] === "pass") continue;
      prev.layers[layer][id] = r.status;
    }
  }
  prev.lastRun = verdicts.ts;
  prev.lastOverall = verdicts.overall;
  // Stub (Tier-1 model-free) verdicts stay distinguishable from real-model
  // ones in the coverage bitmap — the stub's mind is canned, so only
  // mechanism bits are lit.
  prev.lastMode = verdicts.stub ? "stub" : "model";
  cov[verdicts.cell] = prev;
  fs.writeFileSync(covPath, JSON.stringify(cov, null, 2) + "\n");
  return cov;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runDir = path.resolve(arg("run-dir", "."));
  const verdicts = JSON.parse(fs.readFileSync(arg("verdicts", path.join(runDir, "verdicts.json")), "utf8"));
  fs.writeFileSync(path.join(runDir, "summary.md"), renderSummary(verdicts));
  const cov = updateCov(verdicts);
  const coverage = renderCoverage(loadMatrix(), cov);
  fs.writeFileSync(path.join(REPORTS_DIR, "coverage.md"), coverage);
  const ci = process.argv.indexOf("--commit-report");
  if (ci > -1) {
    const tag = process.argv[ci + 1] && !String(process.argv[ci + 1]).startsWith("--") ? process.argv[ci + 1] : "";
    const dest = path.join(REPORTS_DIR, "runs", `${tag ? `${tag}-` : ""}${new Date().toISOString().replace(/[:.]/g, "-")}-${verdicts.cell}`);
    // Prune host/install bulk (pnpm store, dsh-home, npm cache, transient
    // caches) from the committed copy: regenerable, would bloat the repo.
    // Evidence (recorder/scenario/ledger/verdicts/turn captures) and bili's
    // own durable storage stay.
    // Also prune the hermetic MITM CA private key: throwaway per run, and a
    // private key must never be committed (the public certs stay).
    const JUNK = /^(dsh-home|profiles|npm-cache)(\/|$)|^xdg[\/](state|data|cache)[\/]pnpm([\/]|$)|root-ca-key\.pem$/;
    fs.cpSync(runDir, dest, { recursive: true, filter: (src) => !JUNK.test(path.relative(runDir, src)) });
    console.log(`report committed: ${dest}`);
  }
  const flat = Object.values(cov[verdicts.cell].layers).flatMap((l) => Object.values(l));
  console.log(`summary: ${path.join(runDir, "summary.md")}`);
  console.log(`coverage: ${path.join(REPORTS_DIR, "coverage.md")} (${flat.filter((s) => s === "pass").length}/${flat.length} lit for ${verdicts.cell})`);
  process.exitCode = verdicts.overall === "fail" ? 1 : 0;
}
