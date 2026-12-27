// ---------------------------------------------------------------------------
// compress-health-assert.mjs — compression health canary for gate lanes.
//
// The egress DB assertions (egress-db-assert.mjs / eg-mode-assert.mjs) verify
// that folds were RECORDED correctly. They do not see whether compression is
// actually KEEPING UP under load. This check reads a lane's bili.log and flags
// the failure signatures seen in the 2026-12-26/27 gate runs:
//
//   1. Context overflow — "CONTEXT_WINDOW_EXCEEDED": a request exceeded the
//      model's hard limit. Unambiguous failure: the request 400'd.
//
//   2. Context runaway — peak nudge usage% (tokenCount / window) far above the
//      window. The dsh lane hit usage=35898% (2.94M tokens against an 8192
//      window, estimate-grade) and its EMERGENCY nudge was even suppressed
//      ("max pending 4087 < min benefit 5000"); opencode hit 1478%. A peak
//      usage beyond --max-usage-pct (default 1000 = 10x the window) means the
//      context ran away because compression could not keep up. NOTE: usage% is
//      window-relative and the gate shrinks the window, so tune this to your
//      gate's window policy.
//
//   3. Compression refusal loop — many "compress REFUSED ... no net shrink"
//      events: the model keeps proposing summaries that are not smaller than
//      the range they replace, gets refused, and retries. No circuit breaker
//      exists on this path (the dsh lane recorded 92).
//
// Usage: node compress-health-assert.mjs <bili.log> [--json]
//        [--max-usage-pct N] [--max-rejects N]
// Exit: 0 = all checks pass, 1 = a FAIL, 2 = SKIP (no log).
// ---------------------------------------------------------------------------
import { logMatches } from "./bounded-read.mjs";
import fs from "node:fs";

const args = process.argv.slice(2);
const logFile = args.find((a) => !a.startsWith("--"));
const JSON_OUT = args.indexOf("--json") >= 0;
function opt(name, dflt) {
  const pre = "--" + name + "=";
  for (const a of args) if (a.startsWith(pre)) return Number(a.slice(pre.length));
  return dflt;
}
const MAX_USAGE_PCT = opt("max-usage-pct", 1000);
const MAX_REJECTS = opt("max-rejects", 50);

if (!logFile || !fs.existsSync(logFile)) {
  const reason = "bili.log not found - nothing to assess";
  if (JSON_OUT) console.log(JSON.stringify({ verdict: "SKIP", reason }));
  else console.log("compress-health: SKIP (" + reason + ")");
  process.exit(2);
}

let overflow = 0;
for (const _m of logMatches(logFile, /CONTEXT_WINDOW_EXCEEDED/g)) overflow++;
let refusals = 0;
for (const _m of logMatches(logFile, /compress REFUSED/g)) refusals++;
let maxUsage = 0;
for (const m of logMatches(logFile, /usage=(\d+)%/g)) {
  const v = Number(m[1]);
  if (v > maxUsage) maxUsage = v;
}

const checks = [];
function record(name, pass, detail) {
  checks.push({ name, pass, detail });
}

record(
  "no context overflow",
  overflow === 0,
  overflow === 0
    ? "0 CONTEXT_WINDOW_EXCEEDED events"
    : overflow + " CONTEXT_WINDOW_EXCEEDED events - the context exceeded the model hard limit (requests failed)",
);
record(
  "context stayed bounded (peak nudge usage < " + MAX_USAGE_PCT + "% of window)",
  maxUsage < MAX_USAGE_PCT,
  maxUsage < MAX_USAGE_PCT
    ? "peak usage=" + maxUsage + "% (< " + MAX_USAGE_PCT + "%)"
    : "peak usage=" + maxUsage + "% >= " + MAX_USAGE_PCT + "% of the window - the context ran away; compression could not keep up",
);
record(
  "no compression refusal loop",
  refusals < MAX_REJECTS,
  refusals < MAX_REJECTS
    ? "compress REFUSED=" + refusals + " (< " + MAX_REJECTS + ")"
    : refusals + " compress REFUSED (no-net-shrink) events >= " + MAX_REJECTS + " - the model is spinning on refused folds instead of converging",
);

const failed = checks.filter((c) => !c.pass);
const verdict = failed.length === 0 ? "PASS" : "FAIL";
if (JSON_OUT) {
  console.log(
    JSON.stringify(
      {
        verdict,
        peakUsagePct: maxUsage,
        compressRefusals: refusals,
        overflow,
        maxUsagePctLimit: MAX_USAGE_PCT,
        maxRejects: MAX_REJECTS,
        checks,
      },
      null,
      2,
    ),
  );
} else {
  console.log(
    "compress-health: " + verdict + " (peakUsage=" + maxUsage + "%, compressRefusals=" + refusals + ", overflow=" + overflow + ")",
  );
  for (const c of checks) console.log("  " + (c.pass ? "PASS" : "FAIL") + " " + c.name + " - " + c.detail);
}
process.exit(failed.length === 0 ? 0 : 1);
