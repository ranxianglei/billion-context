import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "gate", "compress-health-assert.mjs");
const NL = String.fromCharCode(10);

function run(lines: string[] | string, extraArgs: string[] = []): { status: number | null; json: any } {
  const dir = mkdtempSync(path.join(tmpdir(), "ch-test-"));
  const log = path.join(dir, "bili.log");
  writeFileSync(log, Array.isArray(lines) ? lines.join(NL) : lines);
  const r = spawnSync(process.execPath, [SCRIPT, log, "--json"].concat(extraArgs || []), { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  let json: any = null;
  try { json = JSON.parse(r.stdout); } catch {}
  return { status: r.status, json: json };
}

test("healthy log passes all checks", () => {
  const out = run(["nudge: usage=150% (13824/9216)", "nudge: usage=300% (27648/9216)", "fold booked"]);
  assert.equal(out.status, 0);
  assert.equal(out.json.verdict, "PASS");
  assert.equal(out.json.peakUsagePct, 300);
  assert.equal(out.json.overflow, 0);
});

test("context overflow marker fails the overflow check", () => {
  const out = run(["nudge: usage=100%", "[warn] upstream 400: maximum context length exceeded"]);
  assert.equal(out.status, 1);
  assert.equal(out.json.overflow, 1);
  const c = out.json.checks.find((x: any) => x.name.indexOf("overflow") >= 0);
  assert.equal(c.pass, false);
});

test("the real sglang overflow message fails the overflow check", () => {
  // The actual dsh pathology line — guards the `longer than the model's context length`
  // alternative specifically (deleting it must turn this red, not just the generic marker test).
  const out = run(["← upstream 400: {\"object\":\"error\",\"message\":\"The input (1000039 tokens) is longer than the model's context length (1000000 tokens)\"}"]);
  assert.equal(out.status, 1);
  assert.equal(out.json.overflow, 1);
});

test("runaway usage% fails the bounded check", () => {
  const out = run(["nudge: usage=2000% (184320/9216)"]);
  assert.equal(out.status, 1);
  assert.equal(out.json.peakUsagePct, 2000);
  const c = out.json.checks.find((x: any) => x.name.indexOf("bounded") >= 0);
  assert.equal(c.pass, false);
});

test("refusal loop fails when over the (scaled) cap", () => {
  const lines = [];
  for (let i = 0; i < 60; i++) lines.push("compress REFUSED no net shrink");
  const out = run(lines, ["--max-rejects", "10"]);
  assert.equal(out.status, 1);
  assert.equal(out.json.compressRefusals, 60);
  const c = out.json.checks.find((x: any) => x.name.indexOf("refusal") >= 0);
  assert.equal(c.pass, false);
});

test("empty log skips (exit 2)", () => {
  const out = run("");
  assert.equal(out.status, 2);
  assert.equal(out.json.verdict, "SKIP");
});

test("missing log skips (exit 2, verdict SKIP)", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "/nonexistent/no-such-bili.log", "--json"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.stdout).verdict, "SKIP");
});

test("non-numeric flag exits 2", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ch-test-"));
  const log = path.join(dir, "bili.log");
  writeFileSync(log, "nudge: usage=100%" + NL);
  const r = spawnSync(process.execPath, [SCRIPT, log, "--max-usage-pct=abc"], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 2);
});

test("space-form --max-usage-pct is honored", () => {
  const out = run(["nudge: usage=800% (73728/9216)"], ["--max-usage-pct", "500"]);
  assert.equal(out.status, 1);
  assert.equal(out.json.maxUsagePctLimit, 500);
});

test("peak usage is the max, not the last match", () => {
  // A last-wins implementation would report 100 here; the canary must peak at 2000.
  const out = run(["nudge: usage=2000% (184320/9216)", "nudge: usage=100% (9216/9216)", "fold booked"]);
  assert.equal(out.json.peakUsagePct, 2000);
  assert.equal(out.status, 1);
});

test("a value-flag's value is not mistaken for the log path (dangerous order)", () => {
  // Original round-1 bug: `--max-usage-pct 500 <log>` read 500 as the logFile.
  const dir = mkdtempSync(path.join(tmpdir(), "ch-test-"));
  const log = path.join(dir, "bili.log");
  writeFileSync(log, "nudge: usage=800% (73728/9216)" + NL);
  const r = spawnSync(process.execPath, [SCRIPT, "--max-usage-pct", "500", log, "--json"], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  const j = JSON.parse(r.stdout);
  assert.equal(j.maxUsagePctLimit, 500);
  assert.equal(j.peakUsagePct, 800);
  assert.equal(r.status, 1);
});

test("max-rejects flag is reflected in the verdict fields", () => {
  const refusals = Array.from({ length: 10 }, () => "compress REFUSED m00001 - no net shrink");
  const out = run(refusals, ["--max-rejects", "5"]);
  assert.equal(out.json.maxRejects, 5);
  assert.equal(out.json.compressRefusals, 10);
  assert.equal(out.status, 1);
});

test("the gate wiring forwards the usage% knob end-to-end (env -> docker -> child arg)", () => {
  // MAJOR-1 / MINOR-2 both lived in this wiring layer; pin it so a future edit
  // cannot silently drop the knob (source-grep test pattern, cf. gate-claude-identity).
  const pl = readFileSync(new URL("../scripts/gate/plugin-lanes.mjs", import.meta.url), "utf8");
  assert.ok(pl.includes("GATE_COMPRESS_MAX_USAGE_PCT"), "plugin-lanes.mjs must read GATE_COMPRESS_MAX_USAGE_PCT");
  assert.ok(pl.includes('chArgs.push("--max-usage-pct", chMaxUsage)'), "plugin-lanes.mjs must pass --max-usage-pct to the canary child");
  // bili-gate.sh must forward the env into the container, else a host-set knob is a silent no-op.
  const gate = readFileSync(new URL("../scripts/gate/bili-gate.sh", import.meta.url), "utf8");
  assert.ok(gate.includes("GATE_COMPRESS_MAX_USAGE_PCT"), "bili-gate.sh must forward GATE_COMPRESS_MAX_USAGE_PCT into docker run");
});

test("the container gate ships the canary (Dockerfile COPY + LIVE_FILES)", () => {
  // plugin-lanes.mjs spawns ./compress-health-assert.mjs; the container gate runs
  // from /gate-tools (COPY'd, not cloned), so a missing COPY line breaks the spawn
  // inside the image (gate-claude-identity-9353.test.ts precedent, #9422 lesson).
  const dockerfile = readFileSync(new URL("../scripts/gate/Dockerfile", import.meta.url), "utf8");
  const copyLine = dockerfile.split(NL).find((l) => l.startsWith("COPY ") && l.includes("plugin-lanes.mjs"));
  assert.ok(copyLine && copyLine.split(/\s+/).includes("compress-health-assert.mjs"),
    "Dockerfile COPY must include compress-health-assert.mjs - the container spawn would fail otherwise");
  const gate = readFileSync(new URL("../scripts/gate/bili-gate.sh", import.meta.url), "utf8");
  const live = /LIVE_FILES="([^"]+)"/.exec(gate);
  assert.ok(live && live[1].split(/\s+/).includes("compress-health-assert.mjs"),
    "LIVE_FILES must include compress-health-assert.mjs (stale-image guard)");
});
