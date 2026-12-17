// cell-core.mjs — shared machinery for regression-matrix cell drivers.
//
// A cell = (host, inWire, egressWire, scenario, config). The dispatcher
// (cell-runner.mjs) finds a driver in drivers/ that matches the cell, builds
// the shared context here, lets the driver run its turn sequence, then runs
// the P0 metric chain on the raw evidence:
//
//   upstream-recorder JSONL + bili.log + scenario events
//     → ledger.mjs → run.jsonl → assert.mjs → verdicts.json → report.mjs
//
// Host-specific mechanics (profile materialization, provider config, the
// host CLI turn driver) live in hosts/<host>.mjs; scenario turn sequences
// live in drivers/<scenario>-<host>.mjs. Files in hosts/ and drivers/ are
// the extension points — adding a cell NEVER edits this file.

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expandCells, layersForCell, REPORTS_DIR } from "./matrix.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const NODE = process.execPath;

// ---------------------------------------------------------------- helpers ---
export const log = (...a) => process.stdout.write(a.join(" ") + "\n");
export const warn = (...a) => process.stderr.write("  ⚠ " + a.join(" ") + "\n");
export const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); if (i === -1) return dflt; const v = process.argv[i + 1]; return v && !v.startsWith("--") ? v : true; };
export const env = (k, d) => (process.env[k] && process.env[k].length ? process.env[k] : d);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const has = (hay, needle) => String(hay).toLowerCase().includes(String(needle).toLowerCase());

export function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: opts.timeout ?? 120_000, cwd: opts.cwd, env: opts.env });
  if (opts.check !== false && r.status !== 0)
    throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}\nstdout:${(r.stdout || "").slice(-800)}\nstderr:${(r.stderr || "").slice(-800)}`);
  return r;
}

export function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function waitPort(port, ms = 30_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const ok = await new Promise((res) => {
      const s = net.connect(port, "127.0.0.1");
      s.once("connect", () => { s.destroy(); res(true); });
      s.once("error", () => res(false));
      setTimeout(() => { s.destroy(); res(false); }, 1000);
    });
    if (ok) return true;
    await sleep(500);
  }
  return false;
}
export async function httpOk(url, ms = 5000) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    const res = await fetch(url, { signal: ac.signal });
    clearTimeout(t);
    return res.ok;
  } catch { return false; }
}

// 40 marker codewords — same canaries the battle-tested lanes use
// (release-gate-local.mjs); the model echoes them from memory, so they double
// as fold-continuity probes.
export const CODEWORDS = [
  "KOAPEL", "TRIVANE", "MURENOK", "SALDIRA", "VEKTRUM", "OLPHANE", "QUIMERA", "ZANDREL",
  "FEROVIK", "LUMETRA", "GHORVAL", "NEXAPIL", "TAVRUON", "SILMADE", "PROVANE", "WEXILOR",
  "ANDRIKE", "MOLVANE", "KESTRIUM", "ULFARON", "BRAVINEK", "TORSELI", "IMMERAL", "DAXUVEN",
  "ROPHELI", "SULMAVR", "KETRIOL", "VANDOME", "PERLUX", "MIRETHAL", "OSTRIVAN", "CALTHOR",
  "ELUVIAN", "DRAMSEK", "FLOVANE", "GRIMETOK", "HELVARIS", "IVONDEL", "JUXAMAR", "KYRATHE",
];
export const S = (i) => `S${String(i + 1).padStart(2, "0")}`;
export const sectionTitle = (i) => `TITLE: GATE-MARK-${S(i)}-${CODEWORDS[i]}`;

/** Deterministic corpus: 40 sections of ambient-but-distinct filler prose. */
export function buildCorpus(targetTokens) {
  const wordsPerSection = Math.max(150, Math.round((targetTokens * 0.72) / 40));
  const out = ["# GATE CORPUS — release-gate-local fixture (deterministic)", ""];
  for (let s = 0; s < 40; s++) {
    out.push(`## Section ${S(s)}`, "", sectionTitle(s), "");
    for (let l = 0; l < 6; l++) {
      const bits = [];
      for (let w = 0; w < Math.round(wordsPerSection / 6); w++) {
        const n = (s * 613 + l * 97 + w * 31) % 37;
        bits.push(`metric${n}`, `signal-${(n * 7) % 23}`, `lane${(n * 5) % 19}`, `holder${(w + s) % 13}`);
      }
      out.push(
        `Study row ${l + 1} records ${bits.slice(0, 8).join(", ")} and settles that the ` +
          `${S(s)} ledger keeps its rank under drift. The marked title above stays the canonical ` +
          `handle for this section; downstream notes must quote it verbatim. ` +
          `${bits.slice(8, 14).join(", ")} confirm the pattern without changing the order.`,
      );
    }
    out.push("");
  }
  return out.join("\n");
}

/** One tiny REAL completion — proves inference capability, not liveness
 *  (#5904 forensics: /v1/models stays green while the scheduler drowns). */
export async function inferenceProbe(baseUrl, model, budgetMs) {
  const single = String(model).split(",")[0].trim();
  const t = Date.now();
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), budgetMs);
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: single, messages: [{ role: "user", content: "Reply with the single word OK." }], max_tokens: 8, temperature: 0 }),
      signal: ac.signal,
    });
    clearTimeout(timer);
    if (!res.ok) { warn(`inference probe: HTTP ${res.status} after ${Date.now() - t}ms`); return false; }
    log(`inference probe ok: model=${single} ${Date.now() - t}ms`);
    return true;
  } catch (e) { warn(`inference probe FAILED: ${e?.message ?? e}`); return false; }
}

/** Best-effort prefix-cache flush before a cell so B8 (cold-start first call
 *  is actually cold) has a real precondition. sglang exposes POST /flush_cache;
 *  builds without it answer 4xx — that is recorded (flush.ok=false) and B8
 *  degrades to collect instead of judging on a warm cache. */
export async function flushModelCache(baseUrl, budgetMs = 20000) {
  const t = Date.now();
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), budgetMs);
    const res = await fetch(`${baseUrl}/flush_cache`, { method: "POST", signal: ac.signal });
    clearTimeout(timer);
    const body = (await res.text().catch(() => "")).slice(0, 300);
    const ok = res.ok && /succeeded|flushed|success/i.test(body);
    if (!ok) warn(`model-cache flush not confirmed (HTTP ${res.status}, ${Date.now() - t}ms): ${body.replace(/\s+/g, " ").slice(0, 120)}`);
    return { ok, detail: `HTTP ${res.status} in ${Date.now() - t}ms: ${body.replace(/\s+/g, " ").slice(0, 160)}` };
  } catch (e) {
    return { ok: false, detail: `flush request failed: ${e?.message ?? e}` };
  }
}

/** Upstream cannot serve this cell's egress wire (ENV gap, not a product bug):
 *  the cell is recorded ⛔ blocked, never a red verdict. */
export class EnvBlocked extends Error {
  constructor(why) { super(`ENV-BLOCKED: ${why}`); this.name = "EnvBlocked"; }
}

// ------------------------------------------------------------------- context ---

/** Build the shared context. Host modules fill in ctx.profileEntry /
 *  ctx.turnFn etc.; drivers consume the finished ctx. */
export async function createCtx({ cell, G, baseDir }) {
  fs.mkdirSync(baseDir, { recursive: true });
  log(`scratch: ${baseDir}`);

  // ---- prerequisites: candidate tarball ------------------------------------
  let tarballPath = String(G.tarball || "");
  if (!tarballPath) {
    const r = sh("npm", ["pack", "--pack-destination", baseDir], { check: false, timeout: 300_000, cwd: REPO });
    const m = /billion-context-[\d.]+\.tgz/.exec((r.stdout || "") + (r.stderr || ""));
    if (!m) throw new Error("npm pack produced no tarball — run `npm run build` first, or pass --tarball");
    tarballPath = path.join(baseDir, m[0]);
  }
  tarballPath = path.resolve(tarballPath);
  if (!fs.existsSync(tarballPath)) throw new Error(`tarball not found: ${tarballPath}`);
  const version = /billion-context-(.+)\.tgz$/.exec(path.basename(tarballPath))?.[1] ?? "?";
  log(`candidate: billion-context@${version}`);

  // ---- hermetic environment (same shape as release-gate-local.mjs) ---------
  for (const d of ["dsh-home/profiles", "work", "sessions", "xdg/state", "xdg/cache", "xdg/data"])
    fs.mkdirSync(path.join(baseDir, d), { recursive: true });
  const biliPort = await freePort();
  const recPort = await freePort();
  const REC_URL = `http://127.0.0.1:${recPort}`;
  const proxyLog = path.join(baseDir, "proxy.log");
  const biliLog = path.join(baseDir, "xdg", "state", "billion-context", "bili.log");
  const biliConfig = path.join(baseDir, "bili.json");
  const scenarioPath = path.join(baseDir, "scenario.jsonl");
  const scen = (obj) => fs.appendFileSync(scenarioPath, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n");

  const childEnv = {
    ...process.env,
    DSH_HOME: path.join(baseDir, "dsh-home"),
    BILI_CONFIG_FILE: biliConfig,
    BILI_SESSIONS_DIR: path.join(baseDir, "sessions"),
    XDG_STATE_HOME: path.join(baseDir, "xdg/state"),
    XDG_CACHE_HOME: path.join(baseDir, "xdg/cache"),
    XDG_DATA_HOME: path.join(baseDir, "xdg/data"),
    // Shared, pre-warmed npm cache across cells (GATE_NPM_CACHE): a per-scratch
    // cold cache re-downloads the full dep tree from registry.npmjs.org on every
    // cell - 5-55min npm failures on this box, 6s from a warm cache. The cache
    // dir sits outside the H-layer storage roots (scanned roots SKIP it anyway).
    NPM_CONFIG_CACHE: process.env.GATE_NPM_CACHE || "/home/dog/tmp/biligate-gate-npm-cache",
    ACP_LOG_FILE: "",
    BILI_PROVIDER_REWRITES: "",
    PI_PROVIDER: "",
    BILI_GATE_KEY: "gate-cell",
    BILI_UPSTREAM_FIRST_BYTE_MS: "120000",
  };

  // ---- recorder: bili → recorder → real model ------------------------------
  log(`starting upstream recorder on 127.0.0.1:${recPort} (target ${G.sglangUrl}) …`);
  let recorderChild = null;
  let proxyChild = null;
  const killChild = async (child, signal = "SIGTERM") => {
    if (!child) return;
    const pid = child.pid;
    try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch {} }
    if (signal !== "SIGTERM") return; // SIGKILL / SIGSTOP etc.: no escalation, caller decides
    await sleep(1500);
    try { process.kill(-pid, "SIGKILL"); } catch {}
  };
  const recOut = fs.openSync(path.join(baseDir, "upstream.jsonl"), "a");
  recorderChild = spawn(NODE, [path.join(REPO, "scripts", "gate", "upstream-recorder.mjs")], {
    detached: true, stdio: ["ignore", recOut, recOut],
    env: { ...process.env, RECORDER_PORT: String(recPort), RECORDER_TARGET: G.sglangUrl, RECORDER_OUT: path.join(baseDir, "upstream.jsonl"), ...(G.recorderEnv || {}) },
  });
  fs.closeSync(recOut);
  recorderChild.unref();
  if (!(await waitPort(recPort))) throw new Error("recorder did not come up");

  const asyncStartProxy = async () => {
    const out = fs.openSync(proxyLog, "a");
    const child = spawn(NODE, [ctx.profileEntry, "start", "--host", "127.0.0.1", "--port", String(biliPort)], {
      detached: true, stdio: ["ignore", out, out], env: childEnv,
    });
    fs.closeSync(out);
    child.unref();
    proxyChild = child;
    for (let i = 0; i < 60; i++) {
      if (child.exitCode !== null) return false;
      if (await httpOk(`http://127.0.0.1:${biliPort}/__bili/status`, 2000)) return true;
      await sleep(1000);
    }
    return false;
  };

  const ctx = {
    cell, G, REPO, NODE,
    baseDir, egressPlane: cell.c === "CB",
    childEnv, biliConfig, biliLog, scenarioPath, proxyLog,
    workDir: path.join(baseDir, "work"),
    port: biliPort, recPort, REC_URL,
    profileDir: path.join(baseDir, "dsh-home", "profiles", "gate"),
    profileEntry: null, // host module sets this
    sessionId: null,
    version, tarballPath,
    scen, log, warn, sh, sleep, has, env,
    turnFn: null, // host module sets this: (ctx, label, prompt) → {ok, why, final, sessionId}
    storageRoots: [
      // H-layer storage roots = bili's durable storage only (never the whole
      // scratch — that would scan the pnpm package store / dsh home;
      // xdg/cache is transient catalog cache, not storage).
      path.join(baseDir, "sessions"),
      path.join(baseDir, "xdg", "state", "billion-context"),
      path.join(baseDir, "xdg", "data", "billion-context"),
    ].join(","),
  };

  // G0 (feature audit 2026-12-02): build provenance — pin the exact bili build
  // (tarball name + version + sha256) and the gate commit that produced this
  // cell, so a verdict can never be re-interpreted against a different build.
  let tarballSha = null;
  try { tarballSha = crypto.createHash("sha256").update(fs.readFileSync(tarballPath)).digest("hex"); } catch {}
  let gateCommit = null;
  try {
    const rc = sh("git", ["-C", REPO, "rev-parse", "--short", "HEAD"], { timeout: 5000, check: false });
    gateCommit = (rc.stdout || "").trim().split("\n")[0] || null;
  } catch {}
  let packedAt = null;
  try { packedAt = fs.statSync(tarballPath).mtime.toISOString(); } catch {}
  const buildMeta = { tarball: path.basename(tarballPath), version, sha256: tarballSha, packedAt, gateCommit };
  ctx.buildMeta = buildMeta;
  scen({ kind: "build", ...buildMeta });

  ctx.startProxy = async () => {
    if (!ctx.profileEntry) throw new Error("startProxy before profile materialization");
    return asyncStartProxy();
  };
  ctx.killProxy = async (signal = "SIGTERM") => { await killChild(proxyChild, signal); proxyChild = null; };
  ctx.proxyPid = () => proxyChild?.pid ?? null;
  ctx.killRecorder = async () => { await killChild(recorderChild); recorderChild = null; };
  ctx.cleanup = async () => { await ctx.killProxy(); await ctx.killRecorder(); };

  /** P0 metric chain on the raw evidence. Returns true when the verdicts
   *  came back red (a normal, recorded gate failure — not a tooling crash). */
  ctx.chain = (chainOpts = {}) => {
    const failed = [];
    const chain = [
      ["ledger.mjs", ["--recorder", path.join(baseDir, "upstream.jsonl"), "--bililog", biliLog, "--scenario", scenarioPath, "--out", path.join(baseDir, "run.jsonl"), "--cell", cell.id]],
      ["assert.mjs", ["--ledger", path.join(baseDir, "run.jsonl"), "--cell", cell.id, "--baseline", path.join(REPO, "gate-reports", "baseline.json"), "--storage", ctx.storageRoots, "--scenario", scenarioPath, "--out", path.join(baseDir, "verdicts.json"), ...(G.stub ? ["--stub"] : [])]],
      ["report.mjs", ["--verdicts", path.join(baseDir, "verdicts.json"), "--run-dir", baseDir, ...(chainOpts.commitReport ? ["--commit-report", ...(chainOpts.commitTag ? [chainOpts.commitTag] : [])] : [])]],
    ];
    for (const [script, a] of chain) {
      log(`chain: ${script} …`);
      const r = sh(NODE, [path.join(HERE, script), ...a], { timeout: 300_000, check: false });
      process.stdout.write(r.stdout || "");
      if (r.stderr) process.stderr.write(r.stderr || "");
      if (r.status === 1 && (script === "assert.mjs" || script === "report.mjs")) failed.push(script);
      else if (r.status !== 0) throw new Error(`${script} exited ${r.status}`);
    }
    return failed.length > 0;
  };

  /** Record an ENV-BLOCKED cell: every applicable assertion bit is ⛔, no red. */
  ctx.markBlocked = (why) => {
    scen({ kind: "run-start", cell: cell.id, model: G.sglangModel, blocked: why });
    const layers = {};
    for (const id of layersForCell(cell))
      (layers[id[0]] ??= {})[id] = { status: "blocked", detail: why };
    const verdicts = { cell: cell.id, ts: new Date().toISOString(), overall: "blocked", layers, summary: { calls: 0, folds: 0 } };
    fs.writeFileSync(path.join(baseDir, "verdicts.json"), JSON.stringify(verdicts, null, 2));
    const r = sh(NODE, [path.join(HERE, "report.mjs"), "--verdicts", path.join(baseDir, "verdicts.json"), "--run-dir", baseDir], { timeout: 120_000, check: false });
    process.stdout.write(r.stdout || "");
    log(`⛔ cell ${cell.id} recorded ENV-BLOCKED (${why})`);
    process.exitCode = 0;
  };

  return ctx;
}

// ----------------------------------------------------------------- dispatch ---

export function loadCell(cellId) {
  const cells = expandCells();
  const cell = cells.find((c) => c.id === cellId);
  if (!cell) throw new Error(`unknown cell ${cellId} (see: node matrix.mjs expand)`);
  if (cell.na) throw new Error(`cell ${cellId} is N/A (${cell.na})`);
  return cell;
}

/** Find the first driver whose match(cell) holds. Drivers are the extension
 *  point — new cells add files here, they never edit the dispatcher. */
export async function findDriver(cell) {
  const dir = path.join(HERE, "drivers");
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort() : [];
  for (const f of names) {
    const mod = await import(path.join(dir, f));
    if (typeof mod.match === "function" && mod.match(cell)) return { name: f, mod };
  }
  return null;
}
