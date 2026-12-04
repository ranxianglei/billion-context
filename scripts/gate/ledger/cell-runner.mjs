#!/usr/bin/env node
// cell-runner.mjs — thin dispatcher for regression-matrix cell runs.
//
// A run = ONE matrix cell: a driver from drivers/ (matched by host + scenario
// + door) drives the turn sequence with the shared context from cell-core.mjs,
// then the P0 metric chain runs on the raw evidence:
//
//   upstream-recorder JSONL + bili.log + scenario events
//     → ledger.mjs → run.jsonl → assert.mjs → verdicts.json → report.mjs
//
// Adding a cell NEVER edits this file or cell-core.mjs — it adds a driver
// (and, for a new host, a hosts/<host>.mjs).
//
// Usage:
//   node scripts/gate/ledger/cell-runner.mjs --cell dsh-IC-IC-S0-CA \
//       [--tarball x.tgz] [--keep] [--commit-report [tag]] [--scratch DIR]
//
// Exit codes:
//   0 pass · 1 verdict red · 2 driver not built yet · 3 unknown/N/A cell
//   4 env preflight failed · 5 crash
//
// Env (defaults): GATE_SGLANG_URL http://127.0.0.1:8299 (operator's gate
// model; 8299 = qwen3.8-27b-w8a16 deployment) · GATE_SGLANG_MODEL
// "qwen3.8-27b-w8a16" · GATE_DSH_BIN dsh · GATE_PNPM_BIN pnpm ·
// GATE_TURN_TIMEOUT_MS 300000 · GATE_SMALL_WINDOW 16384 · GATE_BIG_WINDOW
// 262144 · GATE_CORPUS_TOKENS 9000 · GATE_PREFLIGHT_BUDGET_MS 30000

import { readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { log, warn, arg, env, inferenceProbe, flushModelCache, EnvBlocked, createCtx, loadCell, findDriver } from "./cell-core.mjs";

async function main() {
  const cellId = String(arg("cell", ""));
  if (!cellId) {
    console.error("usage: cell-runner.mjs --cell <id> [--tarball p] [--keep] [--commit-report [tag]] [--scratch DIR]");
    process.exit(3);
  }
  let cell;
  try {
    cell = loadCell(cellId);
  } catch (e) {
    console.error(String(e.message || e));
    process.exit(3);
  }
  const drv = await findDriver(cell);
  if (!drv) {
    log(`driver not built yet for cell ${cell.id} (${cell.host} · ${cell.doorShape} → ${cell.ew} · ${cell.s} · ${cell.c}) — nothing recorded`);
    process.exit(2);
  }

  const G = {
    dshBin: env("GATE_DSH_BIN", "dsh"),
    pnpmBin: env("GATE_PNPM_BIN", "pnpm"),
    sglangUrl: env("GATE_SGLANG_URL", "http://127.0.0.1:8299"),
    sglangModel: env("GATE_SGLANG_MODEL", "qwen3.8-27b-w8a16"),
    turnTimeout: Number(env("GATE_TURN_TIMEOUT_MS", 300_000)),
    smallWindow: Number(env("GATE_SMALL_WINDOW", 16384)),
    bigWindow: Number(env("GATE_BIG_WINDOW", 262144)),
    corpusTokens: Number(env("GATE_CORPUS_TOKENS", 9000)),
    tarball: String(arg("tarball", "")),
    keep: !!arg("keep"),
    // Model-switch cells (S2): extra env for the recorder hop, e.g.
    // GATE_RECORDER_ROUTE='glm-5.2=http://127.0.0.1:18081' routes the second
    // upstream's model through the same recorder.
    recorderEnv: env("GATE_RECORDER_ROUTE", "").length ? { RECORDER_ROUTE: env("GATE_RECORDER_ROUTE", "") } : undefined,
  };

  log(`== cell-runner: ${cell.id} (config ${cell.c}${cell.c === "CB" ? " egressPlane=on" : " baseline"} · driver ${drv.name} · model via ${G.sglangUrl}) ==`);

  // Preflight: the model must actually infer before we spend ~10 minutes on
  // a cell (#5904 forensics: /v1/models stays green while the scheduler
  // drowns). A failed preflight records nothing — it is an env problem.
  const probeOk = await inferenceProbe(G.sglangUrl, G.sglangModel, Number(env("GATE_PREFLIGHT_BUDGET_MS", 30_000)) || 30_000);
  if (!probeOk) {
    console.error("ENV preflight: model inference probe failed — no cell run recorded. Start the upstream (GATE_SGLANG_URL / GATE_SGLANG_MODEL) first.");
    process.exit(4);
  }

  const baseDir = String(arg("scratch", "")) || path.join(os.tmpdir(), `bili-cell-${Date.now()}`);
  const ctx = await createCtx({ cell, G, baseDir });

  // Cold-start precondition for B8: flush the upstream prefix cache so the
  // first call of a NEW session is genuinely cold. Servers without the
  // endpoint report ok=false → B8 degrades to collect (no fake red).
  const flush = await flushModelCache(G.sglangUrl);
  ctx.scen({ kind: "cache-flush", ...flush });

  let red = false;
  try {
    await drv.mod.run(ctx);
    red = ctx.chain({
      commitReport: arg("commit-report") !== undefined,
      commitTag: typeof arg("commit-report") === "string" ? arg("commit-report") : undefined,
    });
  } catch (e) {
    if (e instanceof EnvBlocked) {
      ctx.markBlocked(e.message);
    } else {
      warn(`cell run crashed: ${e?.stack || e}`);
      process.exitCode = 5;
    }
  }

  // Verdict tail (the full report lives in verdicts.json / summary.md /
  // gate-reports/cov.json).
  try {
    const v = JSON.parse(readFileSync(path.join(baseDir, "verdicts.json"), "utf8"));
    log(`verdict ${cell.id}: overall=${v.overall} · ${v.summary ? `calls=${v.summary.calls} folds=${v.summary.folds} steadyHit=${v.summary.steadyHitPct}% p50Ms=${v.summary.p50Ms}` : ""}`);
    for (const [layer, items] of Object.entries(v.layers || {}))
      for (const [a, r] of Object.entries(items))
        if (r && r.status === "fail") log(`  ❌ ${layer}/${a}: ${String(r.detail ?? "").slice(0, 240)}`);
  } catch {}

  await ctx.cleanup();
  if (G.keep) log(`scratch kept: ${baseDir}`);
  else rmSync(baseDir, { recursive: true, force: true });
  process.exitCode = red ? 1 : process.exitCode || 0;
}

main().catch((e) => {
  console.error(e?.stack || e);
  process.exit(5);
});
