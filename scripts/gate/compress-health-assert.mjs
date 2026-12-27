#!/usr/bin/env node
// ---------------------------------------------------------------------------
// compress-health-assert.mjs — compression health canary for gate lanes.
//
// The egress DB assertions (egress-db-assert.mjs / eg-mode-assert.mjs) verify
// that folds were RECORDED correctly. They do not see whether compression is
// actually KEEPING UP under load. This check reads a lane's bili.log and flags
// the failure signatures seen in the 2026-12-26/27 gate runs:
//
//   1. Context overflow — an upstream rejected a request as too long. bili logs
//      these as a 4xx/5xx upstream response carrying a provider-specific marker;
//      the host-side CONTEXT_WINDOW_EXCEEDED code never lands in bili.log, so we
//      mirror the English subset of the kernel's CONTEXT_OVERFLOW_PATTERNS
//      (src/util.ts) — deliberately specific markers that do not false-positive on
//      normal content (the CJK relay-gateway family stays a kernel self-heal concern).
//      Caveat: relay.ts logs only the first 600 chars of an upstream body, so a marker
//      beyond char 600 never reaches bili.log (the kernel sees the full body) — an
//      inherent limit of any log-based check, not specific to this one.
//
//   2. Context runaway — peak nudge usage% (tokenCount / window) far above the
//      window. Observed band (2026-12-27 gate): healthy lanes peak <=800% (pi),
//      broken lanes start at 1478% (opencode); dsh hit 35898% (2.94M tokens
//      against an 8192 window, estimate-grade, EMERGENCY nudge suppressed).
//      Default --max-usage-pct is 1000 (10x the window). NOTE: usage% is
//      window-relative and the gate shrinks windows aggressively, so a healthy
//      lane under a tiny window can spike — tune via GATE_COMPRESS_MAX_USAGE_PCT
//      (the gate wiring passes it through). A trend-relative check (does usage%
//      fall back after a fold?) is the ideal long-term fix; this absolute bound
//      is a catastrophic-runaway backstop, not a precise one.
//
//   3. Compression refusal loop — many "compress REFUSED" events: the model keeps
//      proposing summaries that are not smaller than the range they replace, gets
//      refused, and retries. No circuit breaker exists on this path (the dsh lane
//      recorded 92). The refusal COUNT scales with workload (attempts), so the
//      gate wiring passes --max-rejects scaled by the lane's marathon chunk count;
//      the standalone default is a starting point. Three refusal reasons share
//      this prefix (no-net-shrink / no-visible-context #3918 / coverage-regression
//      #3322) — the count is reason-agnostic by design.
//
// Usage: node compress-health-assert.mjs <bili.log> [--json]
//        [--max-usage-pct N] [--max-rejects N]
//        (flags accept both "--flag N" and "--flag=N" forms)
// Exit: 0 = all checks pass, 1 = a FAIL, 2 = SKIP (no log / empty log / bad arg).
// ---------------------------------------------------------------------------
import { logMatches, logSize } from "./bounded-read.mjs";
import fs from "node:fs";

const args = process.argv.slice(2);
const VALUE_FLAGS = ["--max-usage-pct", "--max-rejects"];
function valueOf(flag) {
  const eq = flag + "=";
  for (const a of args) if (a.startsWith(eq)) return a.slice(eq.length);
  const i = args.indexOf(flag);
  if (i >= 0) {
    if (i + 1 >= args.length) {
      console.error("compress-health-assert.mjs: " + flag + " requires a value");
      process.exit(2);
    }
    return args[i + 1];
  }
  return undefined;
}
const JSON_OUT = args.includes("--json");
// logFile = first bare arg that is not the value of a value-flag (so
// "--max-usage-pct 500 /path/log" does not mistake "500" for the path).
const flagValues = new Set(VALUE_FLAGS.map(valueOf).filter((v) => v !== undefined));
const logFile = args.find((a) => !a.startsWith("--") && !flagValues.has(a));

function numOpt(flag, dflt) {
  const raw = valueOf(flag);
  if (raw === undefined) return dflt;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n) || n < 0) {
    console.error("usage: compress-health-assert.mjs <bili.log> [--json] [--max-usage-pct N] [--max-rejects N]");
    console.error(flag + " must be a non-negative number, got: " + raw);
    process.exit(2);
  }
  return n;
}
const MAX_USAGE_PCT = numOpt("--max-usage-pct", 1000);
const MAX_REJECTS = numOpt("--max-rejects", 50);

if (!logFile || !fs.existsSync(logFile)) {
  const reason = "bili.log not found - nothing to assess";
  if (JSON_OUT) console.log(JSON.stringify({ verdict: "SKIP", reason }));
  else console.log("compress-health: SKIP (" + reason + ")");
  process.exit(2);
}
if (logSize(logFile) === 0) {
  const reason = "bili.log is empty - lane produced no log to assess";
  if (JSON_OUT) console.log(JSON.stringify({ verdict: "SKIP", reason }));
  else console.log("compress-health: SKIP (" + reason + ")");
  process.exit(2);
}

// Overflow markers are the ENGLISH SUBSET of the kernel's CONTEXT_OVERFLOW_PATTERNS
// (src/util.ts carries 27 patterns; the remainder are CJK relay-gateway markers —
// a kernel self-heal concern, not a gate-canary one, since gate upstreams are
// sglang and emit the English markers below). Deliberately specific so they cannot
// match ordinary log content.
const OVERFLOW_MARKER_RE =
  /context_length_exceeded|context_window_exceeded|context length exceeded|maximum context length|max context length|maximum context size|context_limit|longer than the model'?s context length|exceeds the context window|out of room in the model|exceeded model token limit|prompt is too long|prompt_too_long|prompt_is_too_long|request_too_large|token limit exceeded|exceeds the maximum number of tokens|exceed[_ ]?context[_ ]?size/gi;
let overflow = 0;
for (const _m of logMatches(logFile, OVERFLOW_MARKER_RE)) overflow++;
let refusals = 0;
for (const _m of logMatches(logFile, /compress REFUSED/g)) refusals++;
let maxUsage = 0;
for (const m of logMatches(logFile, /usage=([0-9]+)%/g)) {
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
    ? "0 upstream context-overflow rejections"
    : overflow + " upstream context-overflow rejections (upstream 4xx/5xx carrying an overflow marker) - the context exceeded the model hard limit (requests failed)",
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
    : refusals + " compress REFUSED events >= " + MAX_REJECTS + " - the model is spinning on refused folds instead of converging",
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
