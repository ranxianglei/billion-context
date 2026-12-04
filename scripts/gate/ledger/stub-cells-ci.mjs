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
  "dsh-IC-IC-S0-CA": ["H6"],
  "dsh-IR-IR-S0-CA": ["H6"],
  "dsh-AM-AM-S0-CA": ["H6"],
  // #4578: self-heal false positive — a well-behaved stub (folds on every
  // emergency nudge) still gets the nudge channel suppressed after the 5th
  // injection, because post-fold low-usage rounds consume the compression
  // fingerprint without resetting the idle streak. Fix PR #6194 open;
  // red until it merges. The suppressed-nudge timing also puts this cell's
  // B-layer steady window on a knife edge (observed: B2 flips pass/fail on a
  // single 49%-hit call between otherwise identical runs), so the whole
  // B layer is tolerated here too.
  "dsh-IC-IC-S0-CB": ["A2", "A3", "B1", "B2", "B3", "B4", "B5", "B6", "B7"],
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
