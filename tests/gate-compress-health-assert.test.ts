import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "gate", "compress-health-assert.mjs");
const NL = String.fromCharCode(10);

function run(lines, extraArgs) {
  const dir = mkdtempSync(path.join(tmpdir(), "ch-test-"));
  const log = path.join(dir, "bili.log");
  writeFileSync(log, Array.isArray(lines) ? lines.join(NL) : lines);
  const r = spawnSync(process.execPath, [SCRIPT, log, "--json"].concat(extraArgs || []), { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  let json = null;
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
  const c = out.json.checks.find((x) => x.name.indexOf("overflow") >= 0);
  assert.equal(c.pass, false);
});

test("runaway usage% fails the bounded check", () => {
  const out = run(["nudge: usage=2000% (184320/9216)"]);
  assert.equal(out.status, 1);
  assert.equal(out.json.peakUsagePct, 2000);
  const c = out.json.checks.find((x) => x.name.indexOf("bounded") >= 0);
  assert.equal(c.pass, false);
});

test("refusal loop fails when over the (scaled) cap", () => {
  const lines = [];
  for (let i = 0; i < 60; i++) lines.push("compress REFUSED no net shrink");
  const out = run(lines, ["--max-rejects", "10"]);
  assert.equal(out.status, 1);
  assert.equal(out.json.compressRefusals, 60);
  const c = out.json.checks.find((x) => x.name.indexOf("refusal") >= 0);
  assert.equal(c.pass, false);
});

test("empty log skips (exit 2)", () => {
  const out = run("");
  assert.equal(out.status, 2);
  assert.equal(out.json.verdict, "SKIP");
});

test("missing log skips (exit 2)", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "/nonexistent/no-such-bili.log", "--json"], { encoding: "utf8" });
  assert.equal(r.status, 2);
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
