#!/usr/bin/env node
// patch-gate.mjs — runtime shims for scripts/release-gate-local.mjs so the gate
// works against KEYED public model APIs, not just keyless local sglang.
//
// Newer upstreams implement keyed-API support NATIVELY (GATE_PRIMARY_KEY fed
// into BILI_GATE_KEY + reachability-based probes: any HTTP response counts —
// 401/404 still proves the endpoint is alive; only network errors mean
// "service down"). When the target already carries that wiring, no shims are
// applied. For older revisions the guarded shims below apply; every patch is
// STRICT — pattern missing AND replacement missing means the target drifted:
// FAIL loudly (exit 1), never silently SKIP, so the container build can never
// run half-shimmed.
import fs from "node:fs";

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.error("patch-gate: no target file: " + file);
  process.exit(2);
}
let src = fs.readFileSync(file, "utf8");
let fail = 0;

// Native keyed-API support (GATE_PRIMARY_KEY credential + reachability
// probes) present → the shims below are unneeded. Partial wiring = drift →
// fail loudly rather than shim a half-native script.
if (src.includes("GATE_PRIMARY_KEY") && src.includes("res.status > 0")) {
  console.log("patch-gate: upstream has native keyed-API support (GATE_PRIMARY_KEY + reachability probes) — no shims needed");
  process.exit(0);
}
if (src.includes("GATE_PRIMARY_KEY") || src.includes("res.status > 0")) {
  console.log("patch-gate: FAIL target has partial keyed-API wiring (drift) — refusing to shim a half-native script");
  process.exit(1);
}

function patchOnce(name, find, replace) {
  if (src.includes(replace)) {
    console.log(`patch-gate: already applied ${name}`);
    return;
  }
  const n = src.split(find).length - 1;
  if (n === 0) {
    console.log(`patch-gate: FAIL ${name} (pattern not present and replacement not found — target drifted; refusing to run half-shimmed)`);
    fail++;
    return;
  }
  if (n > 1) {
    console.log(`patch-gate: FAIL ${name} (pattern found ${n}x, expected 1)`);
    fail++;
    return;
  }
  src = src.replace(find, replace);
  console.log(`patch-gate: applied ${name}`);
}

// 1) Let the primary-lane credential come from the environment instead of the
//    hardcoded "gate-local" bearer (dsh sends it as Authorization; bili
//    forwards client credentials to the upstream).
patchOnce(
  "GATE_PRIMARY_KEY credential",
  'BILI_GATE_KEY: "gate-local",',
  'BILI_GATE_KEY: env("GATE_PRIMARY_KEY", "gate-local"),',
);

// 2) Reachability probes: treat ANY HTTP response as "service up". Keyed APIs
//    answer 401 without a bearer; some gateways 404 on /v1/models — neither
//    means the model lane is unusable, and the old res.ok-only probe would
//    hard-abort Lane A on every keyed public API.
patchOnce(
  "probe helper",
  "async function httpOk(url, ms = 5000) {",
  `async function probeUp(url, ms, key) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms ?? 4000);
    const res = await fetch(url, { signal: ac.signal, headers: key ? { authorization: "Bearer " + key } : {} });
    clearTimeout(t);
    return res.status > 0; // any HTTP response = endpoint alive (401/404 included)
  } catch {
    return false;
  }
}

async function httpOk(url, ms = 5000) {`,
);
patchOnce(
  "sglang probe",
  "const sglangOk = await httpOk(`${G.sglangUrl}/v1/models`, 4000);",
  "const sglangOk = await probeUp(`${G.sglangUrl}/v1/models`, 4000, env(\"GATE_PRIMARY_KEY\", \"gate-local\"));",
);
// Relay lane: try /v1/models first (standard OpenAI-compatible), fall back to /.
patchOnce(
  "relay probe",
  "const relayOk = await httpOk(`${G.relayUrl}/`, 3000);",
  "const relayOk = await probeUp(`${G.relayUrl}/v1/models`, 3000, G.relayKey) || await probeUp(`${G.relayUrl}/`, 3000, G.relayKey);",
);

fs.writeFileSync(file, src);
process.exit(fail ? 1 : 0);
