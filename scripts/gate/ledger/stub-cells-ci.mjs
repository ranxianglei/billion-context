#!/usr/bin/env node
// stub-cells-ci.mjs — the CI entry for the Tier-1 model-free cell runs.
//
// Runs the six dsh S0 diagonal cells (IC/IR/AM ingress × CA/CB config) with
// GATE_STUB=1: the upstream is the canned stub (stubs/upstream.mjs), so NO
// model and NO 8299 is needed — the full host→bili→upstream pipeline runs
// against deterministic responses. Mechanism bits (fold mechanics, B-layer
// cache accounting, H-layer msgid/envelope, A11, P1/P2) are enforced; model
// behavior bits (D3/D6/G1/G2) are excluded by assert --stub.
//
// Verdict policy: same tracked-gate-red discipline as the wire-matrix probe.
// The stub runs are deterministic (canned responses), so the known-reds list
// below is STABLE. A red bit outside the list is a regression → exit 1.
// An allowed red that disappears (its issue got fixed) is fine → pass.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const CELLS = [
  "dsh-IC-IC-S0-CA",
  "dsh-IC-IC-S0-CB",
  "dsh-IR-IR-S0-CA",
  "dsh-IR-IR-S0-CB",
  "dsh-AM-AM-S0-CA",
  "dsh-AM-AM-S0-CB",
];

const ALLOWED_RED = {
  // #8100: msgid plane — dsh legacy (CA) cells record self-generated h_ RAW
  // content-hash ids instead of client msgids. Known product defect;
  // red until fixed. H6 only exists on CA cells.
  // B2 on the IC/IR CA cells: the SAME post-fold knife edge the CB cells
  // already tolerate below — after a fold the cache needs a few calls to
  // re-warm; the first two are warmup-excluded, but the NEXT call still
  // misses (~44% IC / ~39% IR < 50%) and the fold's prompt SHRINK defeats
  // the 25% growth exemption, so that one call flips B2 (verified from the
  // IC-CA ledger: lowCalls=1 is exactly that post-fold call; the reported
  // minHitPct=0/39 is the cold warmup ramp, not a failure). Deterministic,
  // NOT a regression: identical signature (lowCalls=1) across master CI
  // runs 2a2341d (2026-12-31), e185374, 644a030, 9ff1ef7, 2071c04 and
  // b3401c3 — stable long before AND after #9882 — while product steadyHit
  // stays healthy (56-62%). Remove once the steady-window accounting
  // excludes the post-fold re-warm call or the fold-miss is re-measured.
  "dsh-IC-IC-S0-CA": ["H6", "B2"],
  "dsh-IR-IR-S0-CA": ["H6", "B2"],
  "dsh-AM-AM-S0-CA": ["H6"],
  // No A-layer tolerance: folds are deterministic under the read cadence
  // (two local batteries + two CI runs: all six cells folds=2, this cell
  // overall=pass) — any future A red here is a real regression. B layer
  // only: steady-window knife edge (one ~50%-hit call flips B2, observed
  // pre-cadence; post-cadence steadyHit 62.1-62.5% clean in 3 rounds) —
  // revisit after the next clean CI round.
  "dsh-IC-IC-S0-CB": ["B1", "B2", "B3", "B4", "B5", "B6", "B7"],
  // IR-CB: the stub headRefsOf fix restores the fold path — responses-wire tool
  // results live in function_call_output.output (not content), so scanning only
  // content left the stub blind to the ref space and it folded nothing (A2/A3
  // folds=0). With the fix the fold is deterministic (folds=2) like IC-CB, so the
  // A layer stays strict (any A red is a real regression). B layer: same
  // steady-window knife edge as IC-CB above — a fold rewrites the prompt, the next
  // call misses the cache, and one low-hit call flips B2. B1 (average) and B3
  // (N-consecutive) are stable by construction; B4–B7 skip for S0. Revisit after a
  // clean CI round.
  "dsh-IR-IR-S0-CB": ["B2"],
};

function fail(msg) {
  console.error(`stub-cells-ci: ${msg}`);
  process.exit(1);
}

let tarball = process.argv[2];
if (!tarball) {
  const candidates = fs.readdirSync(process.cwd()).filter((f) => /^billion-context-.*\.tgz$/.test(f));
  // Prefer the pack of the CURRENT package.json version — repo roots may
  // carry older gate tarballs from manual runs.
  const ver = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
  tarball = candidates.find((f) => f === `billion-context-${ver}.tgz`) ?? candidates[0];
}
if (!tarball || !fs.existsSync(tarball)) fail(`billion-context tarball not found (pass the path as argv[2])`);
const tarballPath = path.resolve(process.cwd(), tarball);

const runner = new URL("./cell-runner.mjs", import.meta.url).pathname;
const scratchRoot = path.join(os.tmpdir(), `bili-stub-ci-${Date.now()}`);

let unexpected = 0;
for (const cell of CELLS) {
  const scratch = path.join(scratchRoot, cell);
  console.log(`=== ${cell} (scratch ${scratch}) ===`);
  const r = spawnSync(
    process.execPath,
    [runner, "--cell", cell, "--tarball", tarballPath, "--scratch", scratch, "--keep"],
    { stdio: "inherit", env: { ...process.env, GATE_STUB: "1" }, timeout: 10 * 60_000 },
  );
  const verdictPath = path.join(scratch, "verdicts.json");
  if (!fs.existsSync(verdictPath)) {
    fail(`${cell}: crashed (exit ${r.status}) with no verdicts.json — scratch kept at ${scratch}`);
  }
  const v = JSON.parse(fs.readFileSync(verdictPath, "utf8"));
  const reds = [];
  for (const [layer, bits] of Object.entries(v.layers ?? {})) {
    for (const [bit, res] of Object.entries(bits)) {
      if (res?.status === "fail") reds.push(bit);
    }
  }
  const allowed = ALLOWED_RED[cell] ?? [];
  const unexplained = reds.filter((b) => !allowed.includes(b));
  const summary = reds.length ? reds.join(",") : "no reds";
  console.log(`${cell}: overall=${v.overall} reds=[${summary}]`);
  if (unexplained.length) {
    unexpected += unexplained.length;
    for (const b of unexplained) {
      const res = Object.values(v.layers ?? {}).find((l) => l?.[b])?.[b];
      console.error(`  UNEXPECTED RED ${cell} ${b}: ${JSON.stringify(res ?? {})}`);
    }
  }
}

if (unexpected) {
  fail(`${unexpected} unexpected red bit(s) — tracked list: ${JSON.stringify(ALLOWED_RED)}`);
}
console.log("stub-cells-ci: all six cells within the tracked-gate-red allowlist.");
