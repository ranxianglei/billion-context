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
// Env (GATE_SGLANG_URL + GATE_SGLANG_MODEL are REQUIRED outside stub mode —
// no defaults: a retired endpoint would env-block every cell silently) ·
// GATE_DSH_BIN dsh · GATE_PNPM_BIN pnpm ·
// GATE_TURN_TIMEOUT_MS 300000 · GATE_SMALL_WINDOW 16384 · GATE_BIG_WINDOW
// 262144 · GATE_CORPUS_TOKENS 9000 · GATE_PREFLIGHT_BUDGET_MS 30000 ·
// GATE_STUB 1 = Tier-1 model-free mode (shared stub upstream; model-behavior
// bits excluded) · GATE_STUB_FILLER_TOKENS 128 (canned response size) ·
// GATE_STUB_FOLD_EVERY 24 (stub fold cadence: fold after this many reads in
// one turn — deterministic, nudge-independent; see stubs/upstream.mjs) ·
// GATE_STUB_SMALL_WINDOW 65536 (stub-mode shrink window; see the in-code
// note on why 16K storms)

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

  // No dead defaults for the model endpoint: a retired port/model would
  // env-block every cell while the nightly report reads like a normal red
  // day. Require explicit configuration outside stub mode — fail loudly.
  if (env("GATE_STUB", "") !== "1" && (!env("GATE_SGLANG_URL") || !env("GATE_SGLANG_MODEL"))) {
    console.error("cell-runner: GATE_SGLANG_URL and GATE_SGLANG_MODEL are required outside stub mode (no defaults — retired endpoints env-block every cell silently)");
    process.exit(4);
  }

  const G = {
    dshBin: env("GATE_DSH_BIN", "dsh"),
    pnpmBin: env("GATE_PNPM_BIN", "pnpm"),
    sglangUrl: env("GATE_SGLANG_URL", ""),
    sglangModel: env("GATE_SGLANG_MODEL", ""),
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
    // Tier-1 model-free mode: GATE_STUB=1 swaps the upstream for the shared
    // stub (stubs/upstream.mjs). Mechanism bits run unchanged; model-behavior
    // bits (D3/D6/G1/G2) are excluded via assert --stub.
    stub: env("GATE_STUB", "") === "1",
    // Canned prose size. Keep it SMALL (128 ≈ a real model's answer): a large
    // filler re-arms the flat-50K growth nudge on every response, which turns
    // one fold into a nudge→fold→nudge storm (observed: 13 folds + 40 nudges
    // in a single t2). Fold pressure comes from the driver's read plans, not
    // from the canned replies.
    stubFillerTokens: Number(env("GATE_STUB_FILLER_TOKENS", 128)) || 0,
  };

  const baseDir = String(arg("scratch", "")) || path.join(os.tmpdir(), `bili-cell-${Date.now()}`);
  // The stub runs as a CHILD process, not in-process: dsh turns execute via
  // spawnSync (turnDsh), which FREEZES this event loop for the whole turn —
  // an in-process stub could never answer while its own parent is blocked on
  // it (deadlock: dsh waits for the stub, the stub waits for the loop).
  let stub = null;
  if (G.stub) {
    const { spawn } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const stubPath = fileURLToPath(new URL("./stubs/upstream.mjs", import.meta.url));
    const stubFoldEvery = Number(env("GATE_STUB_FOLD_EVERY", 24)) || 24;
    const stubArgs = [stubPath, "--port", "0", "--prefix-cache",
      "--fold-every", String(stubFoldEvery)];
    stubArgs.push("--trace", path.join(baseDir, "stub-trace.jsonl"));
    if (G.stubFillerTokens > 0) stubArgs.push("--filler-tokens", String(G.stubFillerTokens));
    const child = spawn(process.execPath, stubArgs, { stdio: ["ignore", "pipe", "inherit"] });
    const url = await new Promise((resolve, reject) => {
      let buf = "";
      const t = setTimeout(() => reject(new Error("stub upstream: no LISTENING within 10s")), 10_000);
      child.stdout.on("data", (d) => {
        buf += d.toString();
        const m = buf.match(/LISTENING (\S+)/);
        if (m) { clearTimeout(t); resolve(m[1]); }
      });
      child.on("exit", (code) => { clearTimeout(t); reject(new Error(`stub upstream exited early (code ${code})`)); });
    });
    stub = {
      url,
      close: () => new Promise((r) => { child.once("exit", () => r()); child.kill("SIGTERM"); }),
    };
    // Safety net for every exit path after spawn (preflight exit(4), crash
    // exit(5), main().catch): without it a leaked stub child keeps holding
    // its port for the rest of the batch. No-op after the normal close().
    process.on("exit", () => child.kill("SIGTERM"));
    G.sglangUrl = url;
    // The 16K small window overflows on the post-t1 context even with zero
    // new growth — the product's preflight overflow-compress then fires in
    // t2 BEFORE any driver-planned fold, and the fold rewrites the prefix
    // that the next (still-growing) request overflows again: a t2 fold storm.
    // Stub mode uses a window above the flat-50K nudge floor instead: t2's
    // own growth (~12K) never nudges, and the driver's t5a growth file
    // (~35K) crosses the 50K step on its own.
    G.smallWindow = Number(env("GATE_STUB_SMALL_WINDOW", 65536)) || 65536;
    log(`stub mode (Tier-1 model-free): upstream = ${url} (child pid ${child.pid}) · filler ~${G.stubFillerTokens} tok/turn · small window ${G.smallWindow}`);
  }

  log(`== cell-runner: ${cell.id} (config ${cell.c}${cell.c === "CB" ? " egressPlane=on" : " baseline"} · driver ${drv.name} · model via ${G.sglangUrl}) ==`);

  // Preflight: the model must actually infer before we spend ~10 minutes on
  // a cell (#5904 forensics: /v1/models stays green while the scheduler
  // drowns). A failed preflight records nothing — it is an env problem.
  // (In stub mode the probe hits the stub — it also validates the stub lane.)
  const probeOk = await inferenceProbe(G.sglangUrl, G.sglangModel, Number(env("GATE_PREFLIGHT_BUDGET_MS", 30_000)) || 30_000);
  if (!probeOk) {
    if (stub) await stub.close();
    console.error("ENV preflight: model inference probe failed — no cell run recorded. Start the upstream (GATE_SGLANG_URL / GATE_SGLANG_MODEL) first.");
    process.exit(4);
  }

  const ctx = await createCtx({ cell, G, baseDir });
  if (stub) ctx.scen({ kind: "stub-upstream", url: stub.url, fillerTokens: G.stubFillerTokens });

  // Cold-start precondition for B8: flush the upstream prefix cache so the
  // first call of a NEW session is genuinely cold. Servers without the
  // endpoint report ok=false → B8 degrades to collect (no fake red).
  // The stub implements /flush_cache (resets its cache bookkeeping).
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
  if (stub) await stub.close();
  if (G.keep) log(`scratch kept: ${baseDir}`);
  else rmSync(baseDir, { recursive: true, force: true });
  process.exitCode = red ? 1 : process.exitCode || 0;
}

main().catch((e) => {
  console.error(e?.stack || e);
  process.exit(5);
});
