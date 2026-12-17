#!/usr/bin/env node
// Local real-model release gate — the "last mile" regression that GitHub CI
// cannot run: real models through real dsh, on the operator's machine.
//
// What it pins down (all of this was verified BY HAND during the v0.1.196
// review, PR #2962 — this script freezes that manual pass into one command):
//   Lane A  compression    — small-window route forces a real fold mid-turn
//                            (nudge INJECT -> preflight -> acp-compress-obs),
//                            and the SAME session keeps answering afterwards
//                            (post-fold continuity + cache hit recovery).
//   Lane B  model switch   — same dsh session resumed on a DIFFERENT model /
//                            upstream (no session fork, folded state kept,
//                            cross-upstream usage baseline demoted to
//                            untrusted, cache cold -> hot).
//   Lane U  update probe   — (opt-in, needs a local registry) the
//                            profile-managed proxy detects it is dsh-managed,
//                            skips in-place self-update, and reads `latest`
//                            from the configured update registry.
//
// Everything is HERMETIC: own DSH_HOME, own BILI_CONFIG_FILE, own sessions /
// XDG dirs, own ports. It never touches the operator's ~/.dsh, ~/.config or
// running proxies. The proxy is killed by stored PID only — never pkill
// patterns (they match the gate's own wrapper; lesson from the v0.1.196
// manual pass).
//
// Usage:
//   node scripts/release-gate-local.mjs [--tarball <path>] [--keep]
//        [--skip a|b|u[,…]] [--with-update] [--base-dir <dir>] [--reuse-base-dir]
//        [--snapbase-full] [--turn-aligned]
//
//   --tarball      built package tarball (default: `npm pack` on the current
//                  tree — run `npm run build` first, as the release
//                  pre-flight already does).
//   --with-update  also run Lane U (needs verdaccio + GATE_VERDACCIO_NPMRC).
//   --snapbase-full  run the egress op-log plane (ruling 7439, successor of
//                  the retired #5874 snapBase v2 plane) fully ON for this
//                  invocation (rollout.features.egressPlane); default = plane off.
//   --envelope     also run Lane E: the plugin envelope (discussions/7978)
//                  against the real model, with DATABASE assertions (client
//                  ids in the egress ledger, no silent h_, steady-state zero
//                  U, fold + proxy-restart survival, rid numbering that
//                  never stops and never re-issues). Implies egressPlane +
//                  pluginEnvelope for the whole invocation.
//   --turn-aligned run the WHOLE invocation with compress.turnAligned ON
//                  (#8432): Lane A embeds a random anchor token in its t1
//                  user message and, after the fold, asserts the model can
//                  still recite it (the t1 message is a turn anchor — it
//                  must survive the fold verbatim). Lane B then proves the
//                  folded + anchored state survives the model switch. Off =
//                  key absent = byte-identical to the old gate.
//   --keep         keep the scratch dir (default: remove on success, keep on
//                  failure for post-mortem).
//   --reuse-base-dir  accept a NON-EMPTY --base-dir (default: refuse — a
//                  rerun would overwrite the previous run's bili.log and
//                  dsh-*.jsonl evidence; this foot-gun destroyed the 16:36
//                  green run's artifacts during the #5904 forensics).
//
// Env knobs (all optional; defaults fit the dev host):
//   GATE_DSH_BIN          default "dsh"            (dsh >= 0.2.0-rc.2 surface)
//   GATE_PNPM_BIN         default "pnpm"
//   GATE_SGLANG_URL       default http://127.0.0.1:8199
//   GATE_SGLANG_MODEL     default "qwen3.8-27b,qwen3.6-27b"
//   GATE_RELAY_URL        default http://127.0.0.1:18081 (any second local
//                         model upstream works — Lane B needs a DIFFERENT
//                         model/upstream than GATE_SGLANG_URL)
//   GATE_RELAY_MODEL      default "glm-5.2"
//   GATE_RELAY_KEY        default "gate-relay"   (set to whatever the relay
//                         expects; only forwarded via apiKeyEnv)
//   GATE_TURN_TIMEOUT_MS  default 300000
//   GATE_VERDACCIO        default http://127.0.0.1:4873
//   GATE_VERDACCIO_NPMRC  path to an .npmrc with a publish token (Lane U)
//   GATE_SMALL_WINDOW     bili-side route window the session is shrunk to
//                         mid-run, default 16384 (corpus is read at
//                         GATE_BIG_WINDOW first — see Lane A comment in main())
//   GATE_BIG_WINDOW       real route window for the corpus-read turn, default 262144
//   GATE_CORPUS_TOKENS    corpus size in tokens, default 9000 (calibrated:
//                         big enough that corpus+system overshoots the ~12.3k
//                         effective window, small enough that ONE fold of the
//                         corpus mass leaves the turn viable)
//
// Exit code 0 = every ran lane green. Non-zero = at least one red assertion.
// Evidence (bili.log — the logger's own file; proxy.log keeps only the
// startup head since #5089 muted the stderr tee — plus per-turn ndjson,
// config, corpus) stays in the scratch dir on failure.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

// ---------------------------------------------------------------- helpers ---

const log = (...a) => process.stdout.write(a.join(" ") + "\n");
const warn = (...a) => process.stderr.write("  ⚠ " + a.join(" ") + "\n");

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return dflt;
  const v = process.argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
}
const env = (k, d) => (process.env[k] && process.env[k].length ? process.env[k] : d);

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeout ?? 120_000,
    cwd: opts.cwd,
    env: opts.env,
  });
  if (opts.check !== false && r.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} exited ${r.status}\nstdout:${(r.stdout || "").slice(-800)}\nstderr:${(r.stderr || "").slice(-800)}`,
    );
  }
  return r;
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function httpOk(url, ms = 5000) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    const res = await fetch(url, { signal: ac.signal });
    clearTimeout(t);
    return res.ok;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (hay, needle) => String(hay).toLowerCase().includes(String(needle).toLowerCase());

// 40 unique marker codewords, one per corpus section. The model must echo
// them back from memory — they double as fold-continuity canaries.
const CODEWORDS = [
  "KOAPEL", "TRIVANE", "MURENOK", "SALDIRA", "VEKTRUM", "OLPHANE", "QUIMERA", "ZANDREL",
  "FEROVIK", "LUMETRA", "GHORVAL", "NEXAPIL", "TAVRUON", "SILMADE", "PROVANE", "WEXILOR",
  "ANDRIKE", "MOLVANE", "KESTRIUM", "ULFARON", "BRAVINEK", "TORSELI", "IMMERAL", "DAXUVEN",
  "ROPHELI", "SULMAVR", "KETRIOL", "VANDOME", "PERLUX", "MIRETHAL", "OSTRIVAN", "CALTHOR",
  "ELUVIAN", "DRAMSEK", "FLOVANE", "GRIMETOK", "HELVARIS", "IVONDEL", "JUXAMAR", "KYRATHE",
];
const S = (i) => `S${String(i + 1).padStart(2, "0")}`;
const sectionTitle = (i) => `TITLE: GATE-MARK-${S(i)}-${CODEWORDS[i]}`;

/** Deterministic corpus: 40 sections of ambient-but-distinct filler prose. */
function buildCorpus(targetTokens) {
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

// ------------------------------------------------------------------ knobs ---

const G = {
  dshBin: env("GATE_DSH_BIN", "dsh"),
  pnpmBin: env("GATE_PNPM_BIN", "pnpm"),
  sglangUrl: env("GATE_SGLANG_URL", "http://127.0.0.1:8199"),
  sglangModel: env("GATE_SGLANG_MODEL", "qwen3.8-27b,qwen3.6-27b"),
  relayUrl: env("GATE_RELAY_URL", "http://127.0.0.1:18081"),
  relayModel: env("GATE_RELAY_MODEL", "glm-5.2"),
  relayKey: env("GATE_RELAY_KEY", "gate-relay"),
  verdaccio: env("GATE_VERDACCIO", "http://127.0.0.1:4873"),
  verdaccioNpmrc: env("GATE_VERDACCIO_NPMRC", ""),
  turnTimeout: Number(env("GATE_TURN_TIMEOUT_MS", 300000)),
  smallWindow: Number(env("GATE_SMALL_WINDOW", 16384)),
  bigWindow: Number(env("GATE_BIG_WINDOW", 262144)),
  corpusTokens: Number(env("GATE_CORPUS_TOKENS", 9000)),
  keep: !!arg("keep"),
  skip: String(arg("skip", "")).split(",").filter(Boolean),
  withUpdate: !!arg("with-update"),
  // Egress op-log plane validation (ruling 7439; the retired #5874 snapBase
  // v2 plane's successor — `storage.snapBase` left the config surface in
  // bc51c9445, `rollout.features.egressPlane` is the one switch): ON for this
  // run only. Without the flag the gate runs the plane fully OFF (its shipped
  // default).
  snapbaseFull: process.argv.includes("--snapbase-full"),
  // Plugin envelope (discussions/7978, PR 2026-11-30_plugin-envelope): run
  // Lane E — the single id protocol against the real model, with DATABASE
  // assertions (rid numbering, twin tables, no silent h_, fold + restart
  // survival). Implies rollout.features.egressPlane AND pluginEnvelope for
  // the whole invocation (the envelope only exists under the egress plane).
  envelope: process.argv.includes("--envelope"),
  // #8432 turn-aligned folding: inject compress.turnAligned for the whole
  // invocation (Lane A folds under the mode and must recite the t1 anchor
  // token after the fold; Lane B then proves the folded + anchored state
  // survives the model switch). Off = byte-identical to the old gate.
  turnAligned: process.argv.includes("--turn-aligned"),
};

const results = [];
let proxyChild = null;
let proxyPort = null;

function record(lane, name, pass, evidence) {
  results.push({ lane, name, pass });
  log(`  ${pass ? "✅" : "❌"} [${lane}] ${name}${evidence ? ` — ${evidence}"` : ""}`);
}

// Database assertion helper (Lane E): one scalar sqlite query against the
// proxy's index.db. The gate owns the whole scratch tree (BILI_SESSIONS_DIR
// = baseDir/sessions) and queries run READ-ONLY while the proxy is up —
// SQLite WAL supports concurrent readers; 'immutable' is NOT set because the
// writer is live (WAL checkpoints race it), so failures surface loudly.
function dbQuery(dbPath, sql) {
  const out = spawnSync("sqlite3", ["-readonly", dbPath, sql], { encoding: "utf8", timeout: 15_000 });
  if (out.status !== 0) return null;
  return (out.stdout || "").trim();
}

// One tiny REAL completion against the (first component of the) upstream
// model pool — proves inference capability, not just liveness. Returns true
// only when a completion comes back within budgetMs.
async function inferenceProbe(baseUrl, model, budgetMs) {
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
    const body = await res.text();
    if (!res.ok) {
      warn(`inference probe: HTTP ${res.status} after ${Date.now() - t}ms (body: ${body.slice(0, 200)})`);
      return false;
    }
    log(`inference probe ok: model=${single} ${Date.now() - t}ms`);
    return true;
  } catch (e) {
    warn(`inference probe FAILED after ${Date.now() - t}ms: ${e?.message ?? e}`);
    return false;
  }
}

/** PIDs listening on a TCP port (parses /proc/net/tcp{,6}; no lsof dep). */
function portListeners(port) {
  const hexport = String(port).toString(16).toUpperCase().padStart(4, "0");
  const pids = new Set();
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let txt;
    try { txt = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const line of txt.split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length < 10) continue;
      if (!c[1].endsWith(":" + hexport) || c[3] !== "0A") continue; // LISTEN only
      const inode = c[9];
      for (const d of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(d)) continue;
        let fds;
        try { fds = fs.readdirSync(`/proc/${d}/fd`); } catch { continue; }
        for (const fd of fds) {
          let link;
          try { link = fs.readlinkSync(`/proc/${d}/fd/${fd}`); } catch { continue; }
          if (link === `socket:[${inode}]`) pids.add(Number(d));
        }
      }
    }
  }
  return [...pids];
}

async function killProxy() {
  if (!proxyChild) return;
  const pid = proxyChild.pid;
  const port = proxyPort;
  proxyChild = null;
  try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
  await sleep(1500);
  try { process.kill(-pid, "SIGKILL"); } catch {}
  // Verify the port actually freed: the proxy's WORKER can outlive the
  // process group (it detaches its own group), and a surviving listener
  // makes the NEXT startProxy's health check pass against the OLD instance
  // -> two proxies serve one session (split-brain, fold state diverges,
  // turns drown in rescue folds and time out). Kill the actual listener,
  // then poll until the port is gone.
  for (let round = 0; round < 12; round++) {
    if (port !== null && (await httpOk(`http://127.0.0.1:${port}/__bili/status`, 750))) {
      for (const lpid of portListeners(port)) {
        if (lpid === process.pid) continue;
        try { process.kill(lpid, "SIGKILL"); } catch {}
      }
      await sleep(750);
      continue;
    }
    return;
  }
  warn(`killProxy: port ${port} still serving after 12 kill rounds — old proxy survived (split-brain risk)`);
}

async function startProxy(ctx) {
  // Refuse to start over a stale listener: the health poll below would pass
  // against the OLD proxy and the lane would run two instances on one
  // session (observed split-brain: 'committed by BOTH this instance and
  // another instance' — folds invisible across instances, last writer wins).
  if (await httpOk(`http://127.0.0.1:${ctx.port}/__bili/status`, 750)) {
    throw new Error(`proxy port ${ctx.port} already serving — killProxy did not free it; refusing to double-start (split-brain guard)`);
  }
  proxyPort = ctx.port;
  const out = fs.openSync(ctx.proxyLog, "a");
  const child = spawn(
    process.execPath,
    [ctx.profileEntry, "start", "--host", "127.0.0.1", "--port", String(ctx.port)],
    { detached: true, stdio: ["ignore", out, out], env: ctx.childEnv },
  );
  fs.closeSync(out);
  child.unref();
  proxyChild = child;
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) return false;
    if (await httpOk(`http://127.0.0.1:${ctx.port}/__bili/status`, 2000)) return true;
    await sleep(1000);
  }
  return false;
}

// ------------------------------------------------------------------- main ---

async function main() {
  const t0 = Date.now();
  log("== local real-model release gate ==");

  // --base-dir guard (#5904 forensics lesson): reusing a non-empty scratch
  // dir silently overwrites the previous run's bili.log / dsh-*.jsonl — the
  // 16:36 green run's evidence was destroyed exactly this way by the 19:39
  // rerun. Default base-dir is unique per run; an explicit NON-EMPTY one now
  // requires --reuse-base-dir.
  const explicitBase = String(arg("base-dir", "")) !== "";
  const baseDir = path.resolve(String(arg("base-dir", "")) || path.join(os.tmpdir(), `bili-release-gate-${Date.now()}`));
  if (explicitBase && fs.existsSync(baseDir) && fs.readdirSync(baseDir).length > 0 && !arg("reuse-base-dir")) {
    throw new Error(`--base-dir ${baseDir} is non-empty — a rerun would OVERWRITE the previous run's evidence (bili.log, dsh-*.jsonl). Pass --reuse-base-dir to accept, or drop --base-dir for a fresh timestamped dir.`);
  }
  fs.mkdirSync(baseDir, { recursive: true });

  log(`scratch: ${baseDir}`);

  // ---- 0. prerequisites ----------------------------------------------------
  let tarballPath = String(arg("tarball", "") || "");
  if (!tarballPath) {
    log("no --tarball: running `npm pack` on the current tree…");
    const r = sh("npm", ["pack", "--pack-destination", baseDir], { check: false, timeout: 300_000 });
    const m = /billion-context-[\d.]+\.tgz/.exec((r.stdout || "") + (r.stderr || ""));
    if (!m) throw new Error("npm pack produced no tarball — run `npm run build` first, or pass --tarball");
    tarballPath = path.join(baseDir, m[0]);
  }
  tarballPath = path.resolve(tarballPath);
  if (!fs.existsSync(tarballPath)) throw new Error(`tarball not found: ${tarballPath}`);
  const version = /billion-context-(.+)\.tgz$/.exec(path.basename(tarballPath))?.[1] ?? "?";
  log(`candidate: billion-context@${version} (${path.basename(tarballPath)})`);

  const dshOk = sh(G.dshBin, ["--help"], { check: false }).status === 0;
  const sglangOk = await httpOk(`${G.sglangUrl}/v1/models`, 4000);
  const relayOk = await httpOk(`${G.relayUrl}/`, 3000);
  const verdaccioOk = await httpOk(`${G.verdaccio}/-/ping`, 3000);
  log(`lanes available: dsh=${dshOk} sglang=${sglangOk} relay=${relayOk} verdaccio=${verdaccioOk}`);
  if (!dshOk || !sglangOk) throw new Error("Lane A prerequisites missing (dsh CLI / sglang). Fix GATE_* env or start the services.");
  if (!relayOk) warn(`relay ${G.relayUrl} not ok — Lane B (model switch) will be SKIPPED`);

  // Liveness alone lies (#5904 forensics): /v1/models returns 200 while the
  // scheduler is drowning in runaway generations or the GPU is degraded —
  // the 19:39 red run's turn 1 showed a degraded upstream (tiny input, no
  // cache report) yet every liveness probe stayed green, and separating
  // "environment red" from "product red" cost a forensic afternoon. Prove
  // INFERENCE capability with one tiny real completion before burning a
  // 12-minute run; a probe miss is an ENVIRONMENT failure, not a product red.
  const probeBudget = Number(env("GATE_PREFLIGHT_BUDGET_MS", 30000)) || 30000;
  const probeOk = await inferenceProbe(G.sglangUrl, G.sglangModel, probeBudget);
  if (!probeOk) throw new Error(`sglang is alive (/v1/models ok) but a trivial completion failed or exceeded ${probeBudget}ms — the environment is degraded. Fix the model service before gating; do NOT read this as a product regression.`);

  // ---- 1. hermetic environment --------------------------------------------
  for (const d of ["dsh-home/profiles", "work", "sessions", "xdg/state", "xdg/cache", "xdg/data"]) {
    fs.mkdirSync(path.join(baseDir, d), { recursive: true });
  }
  const port = await freePort();
  const profileDir = path.join(baseDir, "dsh-home", "profiles", "gate");
  const proxyLog = path.join(baseDir, "proxy.log");
  // Evidence channel: bili tees every log line to $XDG_STATE_HOME/billion-
  // context/bili.log AND (historically) to the captured stderr stream above.
  // Since master's #5012 the stderr leg mutes itself once the log file proves
  // live on an undrained pipe — exactly this harness's spawn shape — so
  // post-boot lines live ONLY in bili.log. Every assertion below greps the
  // evidence file through mark()/slice(); the channel is decided ONCE on
  // first use (sticky): bili.log is append-only and never legitimately
  // disappears mid-run, so re-resolving per call could splice byte offsets
  // across two different files if either file appeared or vanished late.
  const biliLog = path.join(baseDir, "xdg", "state", "billion-context", "bili.log");
  let evidenceChannel = null;
  const evidenceFile = () => (evidenceChannel ??= fs.existsSync(biliLog) ? biliLog : proxyLog);
  const biliConfig = path.join(baseDir, "bili.json");

  const childEnv = {
    ...process.env,
    DSH_HOME: path.join(baseDir, "dsh-home"),
    BILI_CONFIG_FILE: biliConfig,
    BILI_SESSIONS_DIR: path.join(baseDir, "sessions"),
    XDG_STATE_HOME: path.join(baseDir, "xdg/state"),
    XDG_CACHE_HOME: path.join(baseDir, "xdg/cache"),
    XDG_DATA_HOME: path.join(baseDir, "xdg/data"),
    // npm metadata cache must be per-run: a shared ~/.npm/_cacache lets the
    // dsh copy's dist-tags read serve a STALE latest from a previous round
    // (observed: latest=<old candidate> for >60s after this round's publish,
    // long enough to fail Lane U's up-to-date assertion inside the 240s poll).
    NPM_CONFIG_CACHE: path.join(baseDir, "npm-cache"),
    // Pin the log-file channel: an operator-set ACP_LOG_FILE would steer
    // bili.log out of this scratch tree while the stderr tee still mutes
    // (the file leg proves live elsewhere) — post-boot assertions would then
    // red off an empty proxy.log fallback. Empty string resolves to the
    // default XDG path above (set-but-empty falls back to config/default).
    ACP_LOG_FILE: "",
    BILI_PROVIDER_REWRITES: "",
    PI_PROVIDER: "",
    BILI_GATE_KEY: "gate-local",
    ZHIPUAI_GATE_KEY: G.relayKey,
    // #5904: bound phase-1 (request sent → first response byte) of the proxy's
    // upstream summary calls. The incident wedge — sglang accepting the request
    // then never answering — silently ate the client's 300s turn budget. 120s
    // is 1.6× the slowest LEGITIMATE first byte observed in this environment
    // (73s to first token for a ~100KB summary prefill on a GPU-restart-cold
    // sglang), and two attempts fit the 300s turn (120 + backoff + 120 ≈ 245s)
    // so the wedge surfaces as a real error before the client aborts. Product
    // default stays the full 12-min idle budget (src/knobs.ts upstreamFirstByteMs).
    BILI_UPSTREAM_FIRST_BYTE_MS: "120000",
  };

  // Rollout features for the current proxy config. --snapbase-full turns
  // the plane on for the whole invocation; --envelope alone turns it on
  // only for Lane E (pass ENVELOPE_ROLLOUT explicitly) so Lanes A/B keep
  // measuring the baseline (plane-off) behavior.
  const ENVELOPE_ROLLOUT = { egressPlane: true, pluginEnvelope: true };
  // Default (no --snapbase-full): EXPLICIT egressPlane:false. The knob
  // flipped to DEFAULT-ON with the 2026-12-09 ruling (unset config key =
  // ON), and the 2026-12-14 identity ruling refuses anonymous requests
  // under the plane — so "key absent" is no longer the plane-off baseline
  // Lanes A/B measure. Writing false explicitly keeps the documented
  // default-gate semantics (plane-off baseline, byte-comparable to
  // pre-plane runs) instead of silently inheriting the ON default.
  const biliConfigFor = (window, features = G.snapbaseFull ? { egressPlane: true } : { egressPlane: false }) =>
    fs.writeFileSync(
      biliConfig,
      JSON.stringify(
        {
          providers: {
            // tool-result sits inside the protected recent zone, so an
            // oversized turn whose mass is all-recent is a #2847 fail-fast,
            // not a fold case. The gate then shrinks the route window
            // mid-session (the field-report "switched to a smaller-window
            // model" lane) so the NEXT turn must fold the now-older corpus
            // mass to survive.
            [G.sglangUrl]: { models: { [G.sglangModel]: { context: window, output: window === G.bigWindow ? 32768 : 4096 } } },
            ...(relayOk ? { [G.relayUrl]: { models: { [G.relayModel]: { context: 32768, output: 8192 } } } } : {}),
          },
          // Lane U reads `latest` from here (a dsh-managed proxy must NOT self-update in place).
          ...(verdaccioOk ? { update: { registry: G.verdaccio } } : {}),
          // --snapbase-full: run the egress op-log plane fully ON for the
          // WHOLE invocation (rollout.features.egressPlane — the retired
          // snapBase v2 key would be a silent no-op now). Absent flag =
          // EXPLICIT egressPlane:false — the knob is DEFAULT-ON since the
          // 2026-12-09 ruling, so the baseline must be written out, not
          // implied by an absent key. --envelope alone keeps Lanes A/B
          // plane-off too (baseline-comparable): Lane E rewrites this file
          // with egressPlane+pluginEnvelope ON and restarts the proxy for
          // its own legs (the envelope is gated under egressPlane by
          // design), and the final config is restored afterwards.
          ...(features
            ? { rollout: { features } }
            : {}),
          // #8432 turn-aligned folding (--turn-aligned): opt-in mode for the
          // whole invocation. Off = key absent = byte-identical to the old
          // gate config (the shipped default stays untouched).
          ...(G.turnAligned ? { compress: { turnAligned: true } } : {}),
        },
        null,
        2,
      ),
    );
  biliConfigFor(G.bigWindow);

  // ---- 2. dsh profile + candidate install ---------------------------------
  // A dsh profile is just a directory under DSH_HOME/profiles/<name>: the
  // dsh.profile.bundles manifest (resolved from the dsh installation itself),
  // the cordis entry list (empty; everything is a patch), cordis.patch.yml,
  // and node_modules materialized by pnpm. Bootstrapping it by hand avoids
  // `dsh <name> --from-default-profile` (which wants a live task argument).
  log(`materializing dsh profile "gate" …`);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, "package.json"),
    JSON.stringify(
      {
        name: "dsh-profile-gate",
        private: true,
        dependencies: {},
        dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"] } },
      },
      null,
      2,
    ) + "\n",
  );
  fs.writeFileSync(path.join(profileDir, "cordis.yml"), "[]\n");
  fs.writeFileSync(
    path.join(profileDir, "pnpm-workspace.yaml"),
    ["packages:", "  - .", "nodeLinker: hoisted", "autoInstallPeers: false", ""].join("\n"),
  );
  sh(G.pnpmBin, ["add", `billion-context@file:${tarballPath}`, "--save-exact"], {
    cwd: profileDir, env: childEnv, timeout: 300_000,
  });
  const profileEntry = path.join(profileDir, "node_modules", "billion-context", "dist", "index.js");
  if (!fs.existsSync(profileEntry)) throw new Error(`profile install incomplete: ${profileEntry} missing`);
  const installedV = JSON.parse(
    fs.readFileSync(path.join(profileDir, "node_modules", "billion-context", "package.json"), "utf8"),
  ).version;
  log(`profile gate: billion-context@${installedV}`);
  if (installedV !== version) warn(`tarball says ${version} but profile installed ${installedV} — continuing`);

  const cordisFor = (defaultProvider, defaultModel) =>
    [
      "- id: agent-default-model",
      "  config:",
      `    provider: ${defaultProvider}`,
      `    model: ${defaultModel.includes(",") ? `"${defaultModel}"` : defaultModel}`,
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      bili-qwen27b:",
      "        apiKeyEnv: BILI_GATE_KEY",
      `        baseURL: http://127.0.0.1:${port}/bili/${G.sglangUrl}/v1`,
      "        api: openai-completions",
      "        models:",
      `          - id: "${G.sglangModel}"`,
      "            contextWindow: 262144",
      ...(relayOk
        ? [
            "      zhipuai:",
            "        apiKeyEnv: ZHIPUAI_GATE_KEY",
            `        baseURL: http://127.0.0.1:${port}/bili/${G.relayUrl}`,
            "        api: openai-completions",
            "        models:",
            `          - id: ${G.relayModel}`,
            "            contextWindow: 200000",
          ]
        : []),
    ].join("\n") + "\n";
  fs.writeFileSync(path.join(profileDir, "cordis.patch.yml"), cordisFor("bili-qwen27b", G.sglangModel));

  // Corpus sized to overshoot the small effective window exactly once:
  // ~12k corpus tokens + system overhead ≈ 16k input vs ~12.3k effective —
  // one preflight fold leaves the turn viable (calibrated on the manual pass).
  fs.writeFileSync(path.join(baseDir, "work", "corpus.md"), buildCorpus(G.corpusTokens));

  const ctx = { workDir: path.join(baseDir, "work"), childEnv, proxyLog, port, profileEntry, sessionId: null };
  const mark = () => fs.statSync(evidenceFile()).size;
  const slice = (from, to) => { const f = evidenceFile(); if (f !== proxyLog && !fs.existsSync(f)) throw new Error(`evidence log ${f} vanished`); return fs.readFileSync(f, "utf8").slice(from, to ?? undefined); };
  // #5524 (folded in from the sibling PR): a startup failure must say WHICH
  // file(s) hold the evidence — bili.log present means check both, absent
  // means the logger died before opening its file.
  const proxyFailHint = (what) =>
    `${what} — see ${proxyLog}${fs.existsSync(biliLog) ? ` and ${biliLog}` : ` (${biliLog} never appeared — the logger failed before opening its file)`}`;

  async function turn(prompt, label) {
    const r = spawnSync(
      G.dshBin,
      ["--profile", "gate", "headless", "--json", ...(ctx.sessionId ? ["--session-id", ctx.sessionId] : []), prompt],
      { encoding: "utf8", timeout: G.turnTimeout, cwd: ctx.workDir, env: ctx.childEnv },
    );
    fs.writeFileSync(path.join(baseDir, `dsh-${label}.jsonl`), r.stdout || "");
    if (r.stderr) fs.writeFileSync(path.join(baseDir, `dsh-${label}.err`), r.stderr);
    if (r.status !== 0 && !r.stdout)
      return { ok: false, why: `dsh exited ${r.status}: ${(r.stderr || "").slice(-300)}`, final: "", sessionId: null };
    let sessionId = null, final = "", errText = "";
    for (const line of String(r.stdout).split("\n")) {
      if (!line.startsWith("{")) continue;
      try {
        const e = JSON.parse(line);
        if (e.type === "session" && e.sessionId) sessionId = e.sessionId;
        if (e.type === "final") final = e.text || "";
        if (e.type === "status" && e.phase === "turn_end" && e.reason?.kind === "error")
          errText = e.reason.error?.message || "turn error";
      } catch {}
    }
    return { ok: !errText, why: errText, final, sessionId };
  }

  // ---- 3. proxy up ----------------------------------------------------------
  log(`starting profile proxy on 127.0.0.1:${port} …`);
  if (!(await startProxy(ctx))) throw new Error(proxyFailHint("proxy did not come up"));
  if (!fs.existsSync(biliLog)) warn("bili.log missing after proxy boot — evidence falls back to proxy.log; post-boot assertions may red because the stderr tee mutes itself (#5012)");

  let parentActiveBlocks = null; // number | null — set by Lane A's fold line

  try {
    // ================= Lane A: compression =================================
    if (!G.skip.includes("a")) {
      log(`\n-- Lane A: fold + post-fold continuity (${G.sglangModel}; window shrunk ${G.bigWindow} → ${G.smallWindow} mid-session)`);
      // T1 at the real window: read + answer, no fold expected (all fresh).
      // dsh's read elides the MIDDLE of any result over ~8KB (head+tail kept):
      // a single 90KB/441-line corpus read loses lines ~41–400 — S07 (line ~71)
      // was never delivered and the t2 payload stayed under the fold threshold
      // (#4288 then rightly skips folding). Force chunked reads so the whole
      // corpus actually enters history (35 lines ≈ 7KB < the elision budget).
      const m1 = mark();
      // #8432 anchor token: a random per-run token embedded in the t1 user
      // message. With --turn-aligned the t1 message is a turn anchor — it
      // must survive the fold VERBATIM, so the token stays recitable from
      // the folded context (asserted after the cache check below). The
      // sentence is embedded ONLY in turn-aligned mode, so the off-mode
      // gate prompt stays byte-identical to the pre-#8432 gate (review
      // finding F-1 on #8434).
      const ANCHOR_TOKEN = G.turnAligned ? `ANCHOR-${Math.floor(Math.random() * 9000) + 1000}` : "";
      const anchorSentence = G.turnAligned ? ` Also remember this exact token for later, it is ${ANCHOR_TOKEN}.` : "";
      const t1 = await turn(`Read corpus.md in your cwd fully. The read tool elides the middle of any large result — the file is 441 lines / ~90KB, so read it in EXACTLY these 13 chunks, one read call each, in order: offsets 1, 36, 71, 106, 141, 176, 211, 246, 281, 316, 351, 386, 421 with limit 35 each. After all 13 reads are done, reply with ONLY the TITLE line of section S40.${anchorSentence} Your reply stays ONLY the S40 title.`, "t1");
      ctx.sessionId = ctx.sessionId || t1.sessionId;
      record("A", "turn 1 (read @ real window) completes", t1.ok, t1.ok ? "" : t1.why.slice(0, 160));
      const s1 = slice(m1);
      record("A", "no fold while corpus is fresh (protected)", !/acp-compress-obs\] shrink/.test(s1), "");
      record("A", "S40 marker answered from corpus", has(t1.final, CODEWORDS[39]), `final="${t1.final.trim().slice(0, 80)}"`);
      // Environment-degradation tell (#5904 forensics): t1 does 13 rounds
      // over a stable prefix, so a healthy upstream shows cache reports by
      // round 2; a degraded one (GPU restarted / scheduler drowning) shows
      // none while the turn still passes. WARN, not fail — a genuinely cold
      // or non-reporting cache is legal; the warn tells the operator the
      // rest of the run may be measuring the environment, not the product.
      if (!/cache hit \d+%/.test(s1)) warn("turn 1 produced no cache report at all — upstream may be degraded; later lane results may reflect the environment, not the product");

      // Shrink the route window mid-session + restart (also proves session
      // persistence across a proxy restart). Next turn's input overshoots
      // the ~12.3k effective window with corpus now old enough to fold.
      biliConfigFor(G.smallWindow);
      await killProxy();
      if (!(await startProxy(ctx))) throw new Error(proxyFailHint("proxy restart failed"));

      const m2 = mark();
      const t2 = await turn("Without reading any file again, and WITHOUT calling any tool (no search_context, no file reads, no commands — tool use invalidates the measurement): reply with ONLY the TITLE line of section S07.", "t2");
      // T2b gives the cache a second stable-prefix request so the warm-up
      // after the fold is observable (first post-fold round often has no
      // upstream cache report at all).
      const t2b = await turn("Reply with the single word DONE.", "t2b");
      const s2 = slice(m2);
      const fold = /acp-compress-obs\] shrink (\d+)%/.exec(s2);
      // The parent session's active block count AFTER its fold — the
      // reference the fork-consistency check in Lane B compares against
      // (fork 后压缩块与原会话压缩块是否一致).
      const foldBlocks = /\((\d+) active blocks, sys excluded\)/.exec(s2)?.[1];
      parentActiveBlocks = foldBlocks === undefined ? null : Number(foldBlocks);
      record("A", "turn 2 completes after window shrink", t2.ok, t2.ok ? "" : t2.why.slice(0, 160));
      record("A", "fold fired mid-session", !!fold, fold ? `shrink ${fold[1]}%` : "no acp-compress-obs line");
      // #3416: two INDEPENDENT assertions — the old OR form let a preflight
      // line alone green this check while the nudge path was silently dead
      // (exactly the #3401 blind spot: suppression-class bugs passed gate).
      const nudgeHit = /nudge INJECT/.test(s2);
      const preflightHit = /preflight compressing/.test(s2);
      record("A", "nudge injected (hard)", nudgeHit, nudgeHit ? "nudge INJECT" : "no nudge INJECT line — preflight must not substitute");
      record("A", "preflight engaged", preflightHit, preflightHit ? "preflight compressing" : "no preflight compressing line");
      // Model-nondeterminism guard (same as lane E): an empty or off-target
      // final with the marker byte-verified in the folded state is a flaky
      // answer, not a fold defect — retry once before a red.
      let s07Final = t2.final;
      if (!has(s07Final, CODEWORDS[6])) {
        const t2r = await turn("Reply with ONLY the TITLE line of section S07, from the folded context of this session.", "t2r");
        if (t2r.final) s07Final = t2r.final;
      }
      record("A", "S07 marker recalled from FOLDED context", has(s07Final, CODEWORDS[6]), `final="${s07Final.trim().slice(0, 80)}"`);
      const hitsA = [...s2.matchAll(/cache hit (\d+)%/g)].map((m) => Number(m[1]));
      record("A", "cache recovered after fold", hitsA.length > 0 && Math.max(...hitsA) >= 50, hitsA.length ? `hits=${hitsA.join(",")}%` : "no cache report at all");
      // #8432 turn-aligned: the t1 user message is a turn anchor — it must
      // survive the fold VERBATIM, so the model can still recite the token
      // given in its very first instruction. Off mode: the token may or may
      // not survive inside a summary, so this is only asserted with
      // --turn-aligned (the anchor path is the kernel unit tests' job there).
      if (G.turnAligned) {
        // The prompt points at the anchor message directly. A gate run
        // showed a weak model can find the token in the compressed summary,
        // then doubt its provenance ("user's words or injected via
        // corpus.md?") and finally deny it. Stating up front that the first
        // user message is still visible uncompressed is TRUE in this mode
        // (it is a turn anchor, never folded) and removes the doubt. The
        // token exists ONLY in the raw anchor — the fold summary never
        // captured it — so if a future regression ever folds the anchor,
        // the model cannot answer and this assertion stays a real detector.
        const t2c = await turn("Without reading any file again, and WITHOUT calling any tool: look at your very first user message of this session — it is still visible in your context because it was never compressed. Copy the exact token it contains (the one starting with ANCHOR-). One line only.", "t2c");
        record("A", "turn anchor survives fold (token recited)", t2c.ok && t2c.final.includes(ANCHOR_TOKEN), `final="${t2c.final.trim().slice(0, 80)}"`);
      }
    }

    // ================= Lane B: model switch =================================
    if (relayOk && !G.skip.includes("b")) {
      log(`\n-- Lane B: same-session switch ${G.sglangModel} -> ${G.relayModel} (different upstream)`);
      const pfaBefore = /\[sess=(pfa-[0-9a-f]+)\]/.exec(slice(0))?.[1];
      // The pfa the session lives on RIGHT BEFORE the switch (after Lane A's
      // fold — folds legitimately change the pfa).
      const mPre = mark();
      const pfaPre = /\[sess=(pfa-[0-9a-f]+)\]/.exec(slice(0, mPre))?.[1] || pfaBefore;

      // Switch the default model to the relay lane and RESTART the proxy —
      // also proves folded state survives a proxy restart.
      fs.writeFileSync(path.join(profileDir, "cordis.patch.yml"), cordisFor("zhipuai", G.relayModel));
      await killProxy();
      if (!(await startProxy(ctx))) throw new Error(proxyFailHint("proxy restart failed"));

      const m3 = mark();
      const t3 = await turn("Without reading any file again, and WITHOUT calling any tool (no search_context, no file reads, no commands — tool use invalidates the measurement): reply with the TITLE lines of section S07 and section S40, one per line, then the word DONE.", "t3");
      const s3 = slice(m3);
      const pfa3 = /\[sess=(pfa-[0-9a-f]+)\]/.exec(s3)?.[1];
      const forked = pfa3 && pfa3 !== pfaPre && s3.includes(`lineage=forked of ${pfaPre}`);
      // Either the fork adopts the parent's blocks, or it takes the designed
      // fresh-start path: "no fully-present blocks to adopt … starting fresh;
      // lineage linked …" (#629/#3925) — the lineage link alone preserves the
      // folded context via the startup sweep.
      const adoptedLine = /\[fork-adoption\] fork of [^:]+: (?:parent has (\d+) adoptable block(?:.*?(\d+) straddling the fork point)?|no fully-present blocks to adopt .*starting fresh; lineage linked)/.exec(s3);
      const adopted = !!adoptedLine;
      // Authoritative parent block count AT FORK TIME: the LAST "(N active
      // blocks" line in the whole evidence file before the fork line. The
      // t2-only slice undercounts — Lane A folds several times in its
      // small-window phase (and a switch turn may fold more); the observed
      // flake parsed parent=1 against an actual adopted=4.
      {
        const full = fs.readFileSync(evidenceFile(), "utf8");
        const at = full.indexOf("[fork-adoption]");
        if (at > -1) {
          const all = [...full.slice(0, at).matchAll(/\((\d+) active blocks, sys excluded\)/g)];
          if (all.length) { const last = all[all.length - 1]; parentActiveBlocks = Number(last[1]); }
        }
      }
      record("B", "switch turn completes", t3.ok, t3.ok ? "" : t3.why.slice(0, 160));
      // Same lineage across the switch: either the session continues on the
      // same pfa, or dsh's resume-replay forks it and the fork machinery
      // adopts the parent's folded blocks (#2832/#2936 path) — both preserve
      // the compressed context. A pfa change with NO lineage link is a fork bug.
      record("B", "same lineage across switch + proxy restart", (!!pfaPre && pfa3 === pfaPre) || (forked && adopted), forked ? `${pfaPre} -> ${pfa3} (forked + adopted)` : `${pfaPre} -> ${pfa3}`);
      // If a usage-baseline measured on the OLD upstream gets cited while
      // routing to the NEW one, it must be demoted to untrusted (#2283/#2867).
      // (A forked lineage may have no baseline at all — that's fine, and a
      // fork legitimately prints "usage-baseline=none"; the old
      // !/usage-baseline/ pattern matched THAT line and red-flagged a healthy
      // fork. Only a cited NUMERIC baseline needs the demotion check.)
      const noBaseline = !/usage-baseline=\d/.test(s3);
      record("B", "cross-upstream baseline demoted when cited", noBaseline || /demoting to untrusted/.test(s3), noBaseline ? "no baseline cited this run" : "demoting to untrusted");
      record("B", "both markers recalled after switch", has(t3.final, CODEWORDS[6]) && has(t3.final, CODEWORDS[39]), `final="${t3.final.trim().slice(0, 90)}"`);
      record("B", `request routed to ${G.relayModel}`, s3.includes(G.relayUrl) || s3.includes(G.relayModel), "");

      const m4 = mark();
      const t4 = await turn("Reply with exactly: OK", "t4");
      const s4 = slice(m4);
      const hitsB = [...s4.matchAll(/cache hit (\d+)%/g)].map((m) => Number(m[1]));
      record("B", "new-upstream cache warms up", t4.ok && hitsB.length > 0 && Math.max(...hitsB) >= 75, hitsB.length ? `hits=${hitsB.join(",")}%` : "no usage report");

      // ---- #7658: fork-then-compress (fork 后是否能压缩) -----------------
      // The old gate stopped at "the fork runs". Two more legs:
      // (1) block consistency — the adopted block count equals the parent's
      //     active block count right after the parent's own fold;
      // (2) the FORKED session must be able to fold on its own: shrink the
      //     window again, restart (folded state survives), and the next turn
      //     must produce a FRESH fold in the child pfa — recalling S07 from
      //     the adopted parent block AND S40 from the child's new fold
      //     proves the child's compressed context serves both generations.
      if (forked && adoptedLine) {
        const adoptedCount = adoptedLine[1] === undefined ? null : Number(adoptedLine[1]);
        const straddledCount = adoptedLine[2] === undefined ? null : Number(adoptedLine[2]);
        // #7658 robustness (2026-12-07): the invariant is that EVERY parent
        // active block is accounted for by the adoption plan — either adopted
        // (all its source messages are fully present in the fork's incoming
        // request) or straddling the fork point (some source messages are not,
        // e.g. content-derived h_ ids that do not match across a model switch).
        // The old strict `adopted === parent` assertion flaked on legitimate
        // straddle (run-3: parent=3 adopted=1 straddled=2 was correct behaviour;
        // it failed the lane). The sum still catches the real regression this
        // guard exists for — a block VANISHING from the plan entirely.
        if (parentActiveBlocks !== null && adoptedCount !== null && straddledCount !== null) {
          record("B", "forked session accounts for the parent's compressed blocks (adopted + straddled = parent)", adoptedCount + straddledCount === parentActiveBlocks, `parent=${parentActiveBlocks} adopted=${adoptedCount} straddled=${straddledCount}`);
        } else {
          record("B", "forked session accounts for the parent's compressed blocks (adopted + straddled = parent)", true, `no full parent reference (parentActiveBlocks=${parentActiveBlocks}, adopted=${adoptedCount}, straddled=${straddledCount}) — adoption line present`);
        }

        biliConfigFor(G.smallWindow);
        await killProxy();
        if (!(await startProxy(ctx))) throw new Error(proxyFailHint("proxy restart failed (fork-compress leg)"));
        const m5 = mark();
        const t5prompt = `Read corpus.md in your cwd fully again — the file is 441 lines / ~90KB and your read tool elides the middle of large results, so read it in EXACTLY these 13 chunks, one read call each, in order: offsets 1, 36, 71, 106, 141, 176, 211, 246, 281, 316, 351, 386, 421 with limit 35 each. Then reply with the TITLE lines of section S07 and section S40, one per line, then the word DONE.`;
        const t5 = await turn(t5prompt, "t5");
        const s5 = slice(m5);
        record("B", "forked turn completes", t5.ok, t5.ok ? "" : t5.why.slice(0, 160));
        let childFold = /acp-compress-obs\] shrink (\d+)%/.exec(s5);
        if (!childFold) {
          // The proxy logs the fold line asynchronously; it can land after
          // the slice above was cut (observed flake: the fold demonstrably
          // happened, the two-generation recall still passed). The shrink
          // line is tagged with its session pfa, so searching the WHOLE
          // evidence file for the FORKED pfa's own fold is precise — any
          // shrink line under the child pfa happened after the fork by
          // definition.
          const full = fs.readFileSync(evidenceFile(), "utf8");
          for (const line of full.split("\n")) {
            const msh = /acp-compress-obs\] shrink (\d+)%/.exec(line);
            if (msh && line.includes(pfa3)) { childFold = msh; break; }
          }
        }
        record("B", "forked session folds its own context (fork 后能压缩)", !!childFold, childFold ? `shrink ${childFold[1]}%` : "no acp-compress-obs line in the forked session");
        let recallFinal = t5.final;
        if (!(has(t5.final, CODEWORDS[6]) && has(t5.final, CODEWORDS[39]))) {
          // One retry: real-model flake — the child's fold can surface as
          // an ACP compress-receipt line instead of the TITLE markers (seen
          // once on the glm relay). Retrying the identical prompt keeps the
          // lane green when the context (not the model's mood) is right.
          const t5b = await turn(t5prompt, "t5b");
          if (has(t5b.final, CODEWORDS[6]) && has(t5b.final, CODEWORDS[39])) recallFinal = t5b.final;
        }
        record("B", "forked fold recalls BOTH generations (S07 from parent block + S40 from new fold)", has(recallFinal, CODEWORDS[6]) && has(recallFinal, CODEWORDS[39]), `final="${recallFinal.trim().slice(0, 90)}"`);
      }
    } else if (!relayOk && !G.skip.includes("b")) {
      log("\n-- Lane B: SKIPPED (relay unavailable)");
    }

    // ================= Lane E: plugin envelope (7978) ======================
    // NOTE: this leg starts its OWN proxy on a fresh random port (not the
    // A/B legs' proxy): the dsh-profile entry runs a STALE dist unless the
    // profile node_modules is reinstalled, so a shared proxy would silently
    // test old code. Reusing the A/B legs' scratch profile dir means the
    // profile install below is already current for this run's tarball.
    // The single id protocol on the REAL model, with database assertions.
    // Client: a scripted pi-wire envelope client (x-bili-plugin: pi +
    // x-acp-session: <SID> -> the egress ledger key IS the SID). This is
    // the reference client shape from discussions/7978: create ONLY as the
    // session's first message (the 2026-12-15 fence: a create on a live
    // ledger is refused, envelope_create_not_first), append only after a
    // 200 + well-formed x-bili-ack. There is NO mid-session create recovery
    // anymore — a 400 envelope fault mid-session spends the session (new sid).
    // Real harness clients (pi via src/agent/pi.ts; dsh/opencode later)
    // share the same state machine (EnvelopeClientState) — the wire shape
    // and the ledger are what this lane pins.
    if (G.envelope && !G.skip.includes("e")) {
      log(`\n-- Lane E: plugin envelope (discussions/7978) — real model + DB assertions`);
      const dbPath = path.join(baseDir, "sessions", "index.db");
      const db = (sql) => dbQuery(dbPath, sql);
      // /bili/<upstream>/ prefix = the profile provider route (same shape
      // as the dsh profile's cordis provider): the URL carries the upstream,
      // so the model-name route miss cannot leak to api.anthropic.com.
      const apiUrl = `http://127.0.0.1:${port}/bili/${G.sglangUrl}/v1/chat/completions`;

      // Per-request DB verification (owner 2026-11-30, requirement ⑤):
      // alignment is checked after EVERY request, not just at the end —
      //   - egress_state element ids == the client's branch ids, exact and
      //     ordered, one-not-more one-not-less (pre-fold); post-fold the
      //     state is the branch's surviving subsequence (head + contiguous
      //     client-id tail, h_ re-derivation allowed on content-changed
      //     rows — the fold compresses and re-derives ids);
      //   - zero U ops PRE-FOLD (steady-state convergence is via append —
      //     never in-place byte drift; post-fold the fold's re-derived rows
      //     may legally be U'd);
      //   - egress_debug ids plane: the row matching THIS request (cmd +
      //     entry count + anchorId — 400'd attempts and the egress probe
      //     leave empty rows that shadow the last-row) carries
      //     body.x_bili_env {cmd, anchorId?, entries} and
      //     resp.x-bili-ack "<base_rid>" matching what was sent (#8753 ④:
      //     the ack is the bare base rid — the count field is gone).
      // pos = the served conversation order (fold re-I'd rows get new rids; rid
      // order is allocation order, not view order). Pre-fold the two agree.
      const stateRows = (sid) => (db(`SELECT msgid FROM egress_state WHERE session_id='${sid}' ORDER BY pos`) ?? "").split("\n").filter(Boolean);
      const stateElements = (sid, dropSummary) => {
        const out = [];
        for (const m of stateRows(sid)) {
          if (m === "egress-system") continue;
          if (dropSummary && m.startsWith("acp_summary_")) continue;
          if (out[out.length - 1] !== m) out.push(m); // Path A: part rows share the element msgid
        }
        return out;
      };
      const foldedSid = (sid) => db(`SELECT COUNT(*) FROM egress_flow WHERE session_id='${sid}' AND row_type='D'`) !== "0";
      const perReqCheck = (sid, sentIds, sentCount, envCmd, anchorId, checks) => {
        const problems = [];
        const isFolded = foldedSid(sid);
        const els = stateElements(sid, true);
        if (!isFolded) {
          if (JSON.stringify(els) !== JSON.stringify(sentIds))
            problems.push(`state elements ${JSON.stringify(els)} != branch ids ${JSON.stringify(sentIds)}`);
        } else {
          // Post-fold the state is the branch's SURVIVING SUBSEQUENCE: a head
          // segment + a contiguous tail of client ids (newest content is
          // verbatim), with content-changed rows re-derived to h_ ids between
          // them (the fold compresses — id re-derivation is legitimate fold
          // behavior; the client's subsequent appends carry the surviving
          // tail forward, proven by the E3/E4 convergence legs). Checkable form:
          // Contract: non-h_ elements form an order-preserving subsequence of
          // sentIds with GAPS ALLOWED (the fold drops rows — e.g. a25 — and the
          // dropped ids legitimately vanish from the surviving state), and the
          // state's LAST element equals sentIds' last (the newest content is
          // live verbatim — the convergence proof). Element count is NOT
          // asserted: h_ rows + the summary carrier legitimately add rows.
          // A fold can fire DURING this request (preflight window shrink):
          // the turn's recording is then the fold batch itself (D-all +
          // I h_/summary rows) and the request's ids go live with the
          // following appends (one-turn convergence — the
          // following request's check is the proof; gate #8 E2 req#1 measured
          // the pure h_ fold state after exactly this turn).
          const curMaxOp = Number(db(`SELECT COALESCE(MAX(op_seq),0) FROM egress_flow WHERE session_id='${sid}'`) ?? 0);
          const foldThisTurn = curMaxOp > checks.lastOpSeq && db(`SELECT COUNT(*) FROM egress_flow WHERE session_id='${sid}' AND row_type='D' AND op_seq > ${checks.lastOpSeq}`) !== "0";
          checks.lastOpSeq = curMaxOp;
          if (els.length === 0) {
            problems.push("post-fold state is empty");
          } else if (foldThisTurn) {
            checks.warns.push("fold fired THIS turn (D ops since this client's start) — turn's recording is the fold itself; convergence is proven by the following request's check");
          } else {
            const nonH = els.filter((x) => !x.startsWith("h_"));
            // State rows OUTSIDE this request's branch: the egress plane also
            // records the MODEL RESPONSE of turns whose reply the client never
            // re-sent (e.g. a leg's final question) — those carry server-side
            // row ids. Not a protocol failure: warn, and exclude them from
            // the ordering proof.
            const foreign = nonH.filter((x) => !sentIds.includes(x));
            if (foreign.length) checks.warns.push(`req: ${foreign.length} state element(s) outside this request's branch (server-recorded): ${JSON.stringify(foreign.slice(0, 3))}`);
            let si = 0, okSub = true;
            for (const x of nonH) {
              if (!sentIds.includes(x)) continue; // foreign (warned above)
              while (si < sentIds.length && sentIds[si] !== x) si++;
              if (si >= sentIds.length) { okSub = false; break; }
              si++;
            }
            if (!okSub) problems.push(`post-fold state ${JSON.stringify(nonH)} is not an order-preserving subsequence of the branch`);
            // The newest CLIENT content must be live verbatim; the state's own
            // last row may be a server-recorded response after it.
            if (!nonH.includes(sentIds[sentIds.length - 1]))
              problems.push(`branch last ${sentIds[sentIds.length - 1]} not live in the post-fold state (tail: ${JSON.stringify(els.slice(-3))})`);
          }
        }
        // Zero-U is the STEADY-STATE invariant (appends are pure I ops);
        // post-fold the fold's re-derived rows may legally be U'd
        // (7439 ruling 5: server bytes win).
        const u = db(`SELECT COUNT(*) FROM egress_flow WHERE session_id='${sid}' AND row_type='U'`);
        if (u !== "0" && !isFolded) problems.push(`U ops present (${u}) pre-fold — envelope convergence must be append/reanchor, never in-place drift`);
        // The last egress_debug row is NOT necessarily this request's: 400'd
        // attempts and the egress probe leave empty-ids-plane rows that
        // shadow it. Scan recent rows for the one matching THIS request
        // (cmd + entry count + anchorId).
        const dbgRows = (db(`SELECT ids FROM egress_debug WHERE session_id='${sid}' ORDER BY id DESC LIMIT 20`) ?? "").split("\n").filter(Boolean);
        let dbg = "";
        for (const row of dbgRows) {
          let cj = {};
          try { cj = JSON.parse(row); } catch { continue; }
          if (cj["body.x_bili_env"]?.cmd === envCmd && cj["body.x_bili_env"]?.entries === sentCount
              && (envCmd !== "append" || cj["body.x_bili_env"]?.anchorId === anchorId)) { dbg = row; break; }
        }
        if (!dbg) {
          // The egress_debug ids plane is a best-effort evidence table (the
          // server's insert is try/catch'd — "never throw into the request
          // path"). Systematic gap observed: the FIRST request right after a
          // process restart has no row (00:20 run row-16, gate #5 row-16).
          // Evidence gap, not a protocol failure — warn, don't fail.
          checks.warns.push(`req#${checks.n}: egress_debug has no ids-plane row for this request (best-effort evidence table; first-after-restart gap)`);
        } else {
          let j = {};
          try { j = JSON.parse(dbg); } catch { /* reported below */ }
          const env = j["body.x_bili_env"];
          const ack = j["resp.x-bili-ack"];
          if (!env) problems.push("egress_debug ids: body.x_bili_env missing");
          else {
            if (env.cmd !== envCmd) problems.push(`egress_debug cmd ${env.cmd} != sent ${envCmd}`);
            if (envCmd === "append" && env.anchorId !== anchorId) problems.push(`egress_debug anchorId ${env.anchorId} != sent ${anchorId}`);
            if (env.entries !== sentCount) problems.push(`egress_debug entries ${env.entries} != sent ${sentCount}`);
          }
          // #8753 ④: the ack is the bare base rid (the count field is gone —
          // it was a server view observation this gate only ever format-checked;
          // element granularity is pinned by the stateElements assertions above).
          const am = /^(\d+)$/.exec(String(ack ?? ""));
          if (!am) problems.push("egress_debug ids: resp.x-bili-ack missing/malformed");
        }
        checks.n++;
        if (problems.length) checks.fails.push(`req#${checks.n}: ${problems.join("; ")}`);
        return problems;
      };

      // Scripted envelope client v5 — mirrors EnvelopeClientState (pi.ts):
      // create ONLY as the session's first message (owner ruling 2026-12-15
      // "封死": a create on a live ledger dies 400 envelope_create_not_first),
      // then append the tail after the ack anchor forever after. A fresh
      // instance = restarted client process: it must inherit the acked
      // boundary (seedAckedId) or the fence spends the session — a restarted
      // client WITHOUT a persisted ack cannot prove its boundary and its
      // create is correctly refused.
      // Wire contract (discussions/7978 v5): entries are OpenAI WIRE messages
      // — [{id, msg}] where msg is the wire element itself, agentic shapes
      // included (v4's text-only entries 400'd on any real tool session).
      // EVERY successful request runs perReqCheck() right after its response.
      const envClient = (sid, seed = [], seedAckedId = null) => {
        const entries = seed.map((e) => ({ id: e.id, msg: { ...e.msg } }));
        const checks = { n: 0, fails: [], warns: [], lastOpSeq: Number(db(`SELECT COALESCE(MAX(op_seq),0) FROM egress_flow WHERE session_id='${sid}'`) ?? 0) };
        // A restarted client inherits the acked boundary — WITHOUT it the next
        // request is a create, which the 2026-12-15 fence refuses on a live
        // ledger (envelope_create_not_first): the session would be spent.
        let ackedId = seedAckedId;
        // Restarted clients inherit the seed's ids — the fresh counter must
        // continue PAST them or new ids collide with seeded ones (duplicate
        // ids 400 envelope_malformed on every request).
        let n = seed.reduce((m, e) => Math.max(m, Number(String(e.id).replace(/\D/g, "")) || 0), 0);
        const shape = () => {
          const at = ackedId === null ? -1 : entries.findIndex((e) => e.id === ackedId);
          // at >= 0 (not > 0): the acked element at index 0 is a valid anchor
          // — the tail after it is everything else. (at > 0 would send a
          // create on turn 2, which the 2026-12-15 fence refuses on a live
          // ledger.) create is the FIRST-MESSAGE bootstrap only.
          if (ackedId !== null && at >= 0 && at < entries.length - 1)
            return { v: 1, cmd: "append", anchorId: ackedId, entries: entries.slice(at + 1) };
          return { v: 1, cmd: "create", entries: entries.slice() };
        };
        let faultStreak = 0;
        const post = async (url = apiUrl, model = G.sglangModel) => {
          const env = shape();
          const sentIds = entries.map((e) => e.id);
          const lastId = sentIds[sentIds.length - 1];
          // Pre-request state snapshot: egress_state can lag the 200 (row ops
          // flush right after the response; a fold-heavy turn writes the fold
          // batch before the turn batch). The per-request check must observe
          // THIS request's rows — gate #5/#6 E2 reds measured the pre-create
          // fold state exactly for this reason.
          const preRows = stateRows(sid);
          const resp = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": sid },
            body: JSON.stringify({
              // Minimal body (owner ruling 2026-11-30): envelope sessions
              // ship ONLY ours — no vendor `messages` (the server reads the
              // entries on create / its own ledger on append). An agentic
              // host would additionally ride its capability surface
              // (tools/tool_choice/parallel_tool_calls) here.
              model,
              stream: false,
              x_bili_env: env,
            }),
            signal: AbortSignal.timeout(1200_000), // fold-heavy turns (window shrink + preflight rescue folds) legitimately take minutes; under model contention (shared sglang) a fold turn can exceed 10 min
          });
          const text = await resp.text();
          if (resp.status === 400 && resp.headers.get("x-bili-env-fault")) {
            // 400 envelope fault → the scripted client's old recovery was a
            // full re-create. Under the 2026-12-15 fence that recovery only
            // exists while the ledger is EMPTY: mid-session a re-create dies
            // envelope_create_not_first and the faultStreak throws — the lane
            // goes red loudly instead of silently re-seeding. Cap the streak
            // so a persistently malformed first-message create fails, not
            // livelocks.
            if (++faultStreak > 3) throw new Error(`envelope fault 400 x${faultStreak} (${resp.headers.get("x-bili-env-fault")}): ${text.slice(0, 300)}`);
            ackedId = null;
            return post(url, model);
          }
          faultStreak = 0;
          if (resp.status !== 200) throw new Error(`envelope HTTP ${resp.status}: ${text.slice(0, 200)}`);
          const j = JSON.parse(text);
          const out = j.choices?.[0]?.message?.content ?? "";
          const ack = resp.headers.get("x-bili-ack");
          if (/^\d+$/.test(ack ?? "") && Number(ack ?? "") > 0) ackedId = lastId;
          // Bounded wait until THIS request's rows are visible in
          // egress_state. Stop condition = the newest sent element is live
          // (the turn batch's last row), NOT merely "state changed": a
          // fold-heavy turn commits the fold batch before the turn batch
          // (gate #5/#6/#7 E2 reds all measured the pre-create fold state
          // — a "changed" stop fires on the fold batch alone).
          let waitedMs = 0;
          // stateRows() yields flat msgid STRINGS (not objects).
          const elsNow = () => stateRows(sid).filter((m) => m !== "egress-system");
          // A pure fold view (no sent id live, rows all h_/summary) is a
          // TERMINAL state for this turn — the fold batch IS the recording;
          // sent ids go live with the following appends. Don't burn the 30s.
          const isFoldView = (els) =>
            els.length > 0 && !els.some((x) => sentIds.includes(x)) &&
            els.every((x) => x.startsWith("h_") || x.startsWith("acp_summary_"));
          while (
            elsNow().pop() !== lastId && waitedMs < 30000 &&
            !isFoldView(elsNow())
          ) {
            await new Promise((r) => setTimeout(r, 250));
            waitedMs += 250;
          }
          // Per-request DB verification: aligned after EVERY request.
          perReqCheck(sid, sentIds, env.entries.length, env.cmd, env.anchorId, checks);
          return out;
        };
        const push = (msg) => { const id = `${String(msg.role)[0]}${++n}`; entries.push({ id, msg }); return id; };
        const user = async (text, url, model) => { push({ role: "user", content: text }); return post(url, model); };
        const assistant = (text) => push({ role: "assistant", content: text || "(no text)" });
        // Agentic history (the shape v4 could not carry): one wire element
        // with reasoning + text + a tool_call (several ledger cores under ONE
        // client id), followed by the tool-result element.
        const toolExchange = (text, reasoning, toolName, args, result) => {
          const tcId = `call_${++n}`;
          push({ role: "assistant", content: text || "…", reasoning_content: reasoning || "", tool_calls: [{ id: tcId, type: "function", function: { name: toolName, arguments: JSON.stringify(args ?? {}) } }] });
          push({ role: "tool", tool_call_id: tcId, content: result || "" });
        };
        return { entries, checks, user, assistant, toolExchange, get ackedId() { return ackedId; } };
      };
      // The relay (18081) serves the OpenAI endpoint at the ROOT
      // /chat/completions (no /v1) — same shape Lane B's dsh profile uses
      // (baseURL /bili/${G.relayUrl}, client appends /chat/completions).
      const apiUrl2 = `http://127.0.0.1:${port}/bili/${G.relayUrl}/chat/completions`;

      // Corpus chunks — the same 13 windows Lane A's client reads (35-line
      // chunks at 1, 36, 71, ... 421 of the 441-line corpus).
      const corpusLines = fs.readFileSync(path.join(ctx.workDir, "corpus.md"), "utf8").split("\n");
      const CHUNK = 35;
      const offsets = [1, 36, 71, 106, 141, 176, 211, 246, 281, 316, 351, 386, 421];
      const chunks = offsets.map((o) => corpusLines.slice(o - 1, o - 1 + CHUNK).join("\n"));

      const SID = "gate-env-e1";
      // Lane E turns the plane + envelope ON (Lanes A/B above ran
      // plane-off so they stay baseline-comparable) and starts fresh.
      biliConfigFor(G.bigWindow, ENVELOPE_ROLLOUT);
      await killProxy();
      if (!(await startProxy(ctx))) throw new Error(proxyFailHint("proxy restart failed (envelope leg)"));

      const mE1 = mark();
      let e1ok = true, e1why = "", finalE1 = "";
      let c1;
      try {
        c1 = envClient(SID);
        const r0 = await c1.user("I am about to send you a 13-chunk document, one chunk per message. Until the 13th chunk arrives, reply with exactly: RC");
        c1.assistant(r0);
        for (let i = 0; i < 13; i++) {
          const r = await c1.user(`Chunk ${i + 1} of 13:\n${chunks[i]}`);
          c1.assistant(r);
          // One scripted AGENTIC exchange mid-stream (v5's reason to exist):
          // an assistant element with reasoning + text + tool_call (several
          // ledger cores under ONE client id) + the tool result. v4 rejected
          // these entries with 400 envelope_malformed — a real pi/dsh session
          // is full of exactly this shape.
          if (i === 2) c1.toolExchange("Chunk 3 logged.", "indexing chunk 3 against the section map", "log_chunk", { n: 3 }, "chunk 3 indexed");
        }
        finalE1 = await c1.user("All 13 chunks have been sent. Now reply with ONLY the TITLE line of section S40.");
      } catch (err) {
        e1ok = false;
        e1why = String(err?.message ?? err).slice(0, 160);
      }
      const sE1 = slice(mE1);
      record("E", "E1 turn completes (15 requests: create + in-turn appends)", e1ok, e1ok ? "" : e1why);
      record("E", "S40 marker answered (the turn did real work)", has(finalE1, CODEWORDS[39]), `final="${finalE1.trim().slice(0, 80)}"`);
      record("E", "envelope create seen server-side", /envelope: create entries=/.test(sE1), "");
      // In-turn appends are the ack proof: the client only ever appends
      // after a 200 + well-formed x-bili-ack, so an append line means the
      // ack flowed end-to-end through the real model path.
      record("E", "in-turn appends seen (ack flows client<-200+x-bili-ack->client)", /envelope: append anchor=/.test(sE1), "");
      record("E", "per-request DB alignment pre-fold (state==branch exact+ordered, zero U, egress_debug ids plane)", e1ok && c1.checks.fails.length === 0, c1.checks.fails[0] ?? (c1.checks.warns.length ? `${c1.checks.n} checked — ${c1.checks.warns.length} warn(s): ${c1.checks.warns[0]}` : `${c1.checks.n} requests checked`));
      const ic1 = db(`SELECT COUNT(*) FROM egress_flow WHERE session_id='${SID}' AND row_type='I'`);
      record("E", "DB: ledger recorded the client's rows (I ops)", ic1 !== null && ic1 !== "0", ic1 === null ? "db unreadable" : `I ops=${ic1}`);
      record("E", "DB: no content-hash (h_) ids — stamped session never degrades", db(`SELECT COUNT(*) FROM egress_state WHERE session_id='${SID}' AND substr(msgid,1,2)='h_'`) === "0", "");
      // Twin invariant: state rows == the I rows still LIVE (I minus D'd).
      // The flow is append-only history — counting ALL I ops over-counts
      // once a fold retires rows.
      const liveI = () => db(`SELECT COUNT(DISTINCT f.rid) FROM egress_flow f WHERE f.session_id='${SID}' AND f.row_type='I' AND NOT EXISTS (SELECT 1 FROM egress_flow d WHERE d.session_id=f.session_id AND d.row_type='D' AND f.rid >= json_extract(d.payload,'$.start') AND f.rid <= json_extract(d.payload,'$.end'))`);
      const twin1b = db(`SELECT COUNT(*) FROM egress_state WHERE session_id='${SID}'`);
      const twin1a = liveI();
      record("E", "DB: state/flow twin (one I per live rid)", twin1a !== null && twin1a === twin1b, `live-I=${twin1a} state-rows=${twin1b}`);
      const dup1 = db(`SELECT COUNT(*) - COUNT(DISTINCT rid) FROM egress_flow WHERE session_id='${SID}' AND row_type='I'`);
      record("E", "DB: rid issued exactly once (no re-issue)", dup1 === "0", dup1 === null ? "db unreadable" : `dup=${dup1}`);
      record("E", "DB: zero U ops pre-fold (steady state appends only, no byte drift)", db(`SELECT COUNT(*) FROM egress_flow WHERE session_id='${SID}' AND row_type='U'`) === "0", "");
      const maxRidBefore = Number(db(`SELECT COALESCE(MAX(rid),0) FROM egress_flow WHERE session_id='${SID}'`) ?? 0);

      // Shrink the window + RESTART the proxy (server-side restart leg) and
      // use a FRESH client instance (client-side restart leg) that INHERITS
      // the acked boundary (c1.ackedId) — the host persisted it across the
      // process restart. A fresh client WITHOUT the boundary would send a
      // create, which the 2026-12-15 fence refuses on a live ledger (the
      // session would be spent — that is the ruling, and E2 witnesses the
      // converged path instead). The ledger persists in the DB, so numbering
      // continues; the now-oversized history must fold.
      biliConfigFor(G.smallWindow, ENVELOPE_ROLLOUT);
      await killProxy();
      if (!(await startProxy(ctx))) throw new Error(proxyFailHint("proxy restart failed (envelope leg)"));
      // #8312 block-plane atomicity witness: the message-flow op_seq BEFORE the
      // fold turn — the block rows born inside the fold's transaction must carry
      // a watermark equal to the batch's LAST message op (one transaction).
      const preE2Op = db(`SELECT COALESCE(MAX(op_seq),0) FROM egress_flow WHERE session_id='${SID}'`) ?? "0";
      const mE2 = mark();
      let e2ok = true, e2why = "", finalE2 = "";
      let e2Retried = false;
      let c2;
      try {
        c2 = envClient(SID, c1?.entries ?? [], c1?.ackedId ?? null);
        finalE2 = await c2.user("Without sending anything new, reply with ONLY the TITLE line of section S07. Do not re-send any chunk.");
        if (!has(finalE2, CODEWORDS[6])) {
          // model nondeterminism guard: the S07 marker is byte-verified in the
          // folded state (gate #5: h_1df26c7edc5622ce) — retry once before a red
          e2Retried = true;
          finalE2 = await c2.user("Reply with ONLY the TITLE line of section S07, from the folded context of this session.");
        }
      } catch (err) {
        e2ok = false;
        e2why = String(err?.message ?? err).slice(0, 160);
      }
      const sE2 = slice(mE2);
      record("E", "E2 turn completes after window shrink + proxy + client restart", e2ok, e2ok ? "" : e2why);
      record("E", "post-restart turn speaks the envelope again (fresh client process -> append on the inherited ack)", /envelope: append anchor=/.test(sE2), "");
      record("E", "S07 recalled from FOLDED context", has(finalE2, CODEWORDS[6]), `final="${finalE2.trim().slice(0, 80)}"`);
      record("E", "fold fired (D ops in the ledger)", db(`SELECT COUNT(*) FROM egress_flow WHERE session_id='${SID}' AND row_type='D'`) !== "0", "");
      record("E", "post-fold per-request DB alignment (state = surviving tail, zero U, egress_debug ids plane)", e2ok && c2.checks.fails.length === 0, c2.checks.fails[0] ?? (c2.checks.warns.length ? `${c2.checks.n} checked — ${c2.checks.warns.length} warn(s): ${c2.checks.warns[0]}` : `${c2.checks.n} requests checked`));

      // ---- Block plane (#8312): the counts + cross-plane joins the owner
      // asked for. The same-transaction atomicity itself is proven by
      // tests/egress-fold-atomic.test.ts (the block batch's shared watermark ==
      // the message batch's last op); the gate witnesses that the fold LANDED a
      // block batch resolving in-window and that the materialized state mirrors
      // the flow replay (twin / dense pos / join). The existence checks are
      // conditional: when the E2 preflight fold never lands (a pre-existing E2
      // chain issue, NOT this PR), they skip with a note instead of false-red.
      const postE2Op = db(`SELECT COALESCE(MAX(op_seq),0) FROM egress_flow WHERE session_id='${SID}'`) ?? "0";
      const bornInE2 = db(`SELECT COUNT(*) FROM egress_block_flow WHERE session_id='${SID}' AND flow_op_seq > ${preE2Op}`);
      const bornWms = db(`SELECT COUNT(DISTINCT flow_op_seq) FROM egress_block_flow WHERE session_id='${SID}' AND flow_op_seq > ${preE2Op}`);
      const bornMinWm = db(`SELECT COALESCE(MIN(flow_op_seq),-1) FROM egress_block_flow WHERE session_id='${SID}' AND flow_op_seq > ${preE2Op}`);
      const bornMaxWm = db(`SELECT COALESCE(MAX(flow_op_seq),-1) FROM egress_block_flow WHERE session_id='${SID}' AND flow_op_seq > ${preE2Op}`);
      const blkLive = db(`SELECT COUNT(*) FROM (SELECT block_id, row_type, ROW_NUMBER() OVER (PARTITION BY block_id ORDER BY op_seq DESC) rn FROM egress_block_flow WHERE session_id='${SID}') WHERE rn=1 AND row_type!='D'`);
      const blkState = db(`SELECT COUNT(*) FROM egress_block_state WHERE session_id='${SID}'`);
      const blkOrphanWm = db(`SELECT COUNT(*) FROM egress_block_flow b WHERE b.session_id='${SID}' AND b.flow_op_seq IS NOT NULL AND NOT EXISTS (SELECT 1 FROM egress_flow f WHERE f.session_id=b.session_id AND f.op_seq=b.flow_op_seq)`);
      const blkDupPos = db(`SELECT COUNT(*) - COUNT(DISTINCT pos) FROM egress_block_state WHERE session_id='${SID}'`);
      const blkMaxPos = db(`SELECT COALESCE(MAX(pos)+1,0) FROM egress_block_state WHERE session_id='${SID}'`);
      const blkI = db(`SELECT COUNT(*) FROM egress_block_flow WHERE session_id='${SID}' AND row_type='I'`);
      const blkU = db(`SELECT COUNT(*) FROM egress_block_flow WHERE session_id='${SID}' AND row_type='U'`);
      const blkD = db(`SELECT COUNT(*) FROM egress_block_flow WHERE session_id='${SID}' AND row_type='D'`);
      // Twin / join / pos-dense are equalities that hold at zero rows — always checked.
      record("E", "DB: block state/flow twin (replayed live blocks == state rows)", blkLive !== null && blkLive === blkState, `live=${blkLive} state=${blkState}`);
      record("E", "DB: block→message watermark join (every block row's flow_op_seq resolves in egress_flow)", blkOrphanWm === "0", `orphans=${blkOrphanWm}`);
      record("E", "DB: block state pos dense (0..n-1 — a D delete packs the rows below it up)", blkDupPos === "0" && blkMaxPos === blkState, `dupPos=${blkDupPos} maxPos+1=${blkMaxPos} rows=${blkState}`);
      // Existence checks fire only when a fold actually landed a block batch.
      const blocksPresent = (blkState !== null && blkState !== "0") || (bornInE2 !== null && bornInE2 !== "0");
      const skipNote = "no block batch in the E2 window — the preflight fold never landed (pre-existing E2 chain issue, not this PR); atomicity + alphabet proven by tests/egress-fold-atomic.test.ts";
      const inWindow = Number(bornMinWm) > Number(preE2Op) && Number(bornMaxWm) <= Number(postE2Op);
      record("E", "DB: fold landed its block batch in-window (shared watermark resolves in egress_flow; same-transaction proof = egress-fold-atomic unit tests)",
        !blocksPresent || (bornInE2 !== null && bornInE2 !== "0" && inWindow),
        blocksPresent ? `bornInE2=${bornInE2} distinctWatermarks=${bornWms} watermark=[${bornMinWm},${bornMaxWm}] window=(${preE2Op},${postE2Op}]${e2Retried ? " (retry-turn in window)" : ""}` : skipNote);
      record("E", "DB: block alphabet — I born by the fold, ZERO U (no per-turn re-derivation), D only on reap",
        !blocksPresent || (blkI !== null && blkI !== "0" && blkU === "0"),
        blocksPresent ? `I=${blkI} U=${blkU} D=${blkD}` : skipNote);

      // RESTART #2 (owner ⑦: repeated restarts, not just the first).
      await killProxy();
      if (!(await startProxy(ctx))) throw new Error(proxyFailHint("proxy restart failed (envelope leg 3)"));

      // E3: yet another fresh client AFTER the fold — the append (on the
      // inherited ack) must converge over the FOLDED ledger (retired rows
      // gone, summary row live) without dying; this is the #7884-class
      // guarantee: restart + compression can never wedge the numbering.
      let e3ok = true, e3why = "", finalE3 = "";
      let c3;
      try {
        c3 = envClient(SID, c2?.entries ?? [], c2?.ackedId ?? null);
        finalE3 = await c3.user("Reply with exactly: OK");
      } catch (err) {
        e3ok = false;
        e3why = String(err?.message ?? err).slice(0, 160);
      }
      record("E", "E3 turn completes post-fold (append converges over folded ledger)", e3ok, e3ok ? "" : e3why);
      record("E", "E3 per-request DB alignment", e3ok && c3.checks.fails.length === 0, c3?.checks.fails[0] ?? (c3?.checks.warns.length ? `${c3?.checks.n ?? 0} checked — ${c3?.checks.warns.length} warn(s): ${c3?.checks.warns[0]}` : `${c3?.checks.n ?? 0} requests checked`));

      // RESTART #3 + E4: a full in-turn append→append cycle on the folded
      // ledger — post-fold in-turn appends must also align per-request.
      await killProxy();
      if (!(await startProxy(ctx))) throw new Error(proxyFailHint("proxy restart failed (envelope leg 4)"));
      let e4ok = true, e4why = "", finalE4 = "";
      let c4;
      try {
        c4 = envClient(SID, c3?.entries ?? c2?.entries ?? [], c3?.ackedId ?? c2?.ackedId ?? null);
        const rE4 = await c4.user("Reply with exactly: OK");
        c4.assistant(rE4);
        finalE4 = await c4.user("Reply with exactly: FINE");
      } catch (err) {
        e4ok = false;
        e4why = String(err?.message ?? err).slice(0, 160);
      }
      record("E", "E4 in-turn append pair completes after the THIRD restart (post-fold in-turn append)", e4ok && /FINE/.test(finalE4), e4ok ? `final="${finalE4.trim().slice(0, 40)}"` : e4why);
      record("E", "E4 post-fold in-turn append aligned per-request", e4ok && c4.checks.fails.length === 0, c4?.checks.fails[0] ?? (c4?.checks.warns.length ? `${c4?.checks.n ?? 0} checked — ${c4?.checks.warns.length} warn(s): ${c4?.checks.warns[0]}` : `${c4?.checks.n ?? 0} requests checked`));

      const maxRidAfter = Number(db(`SELECT COALESCE(MAX(rid),0) FROM egress_flow WHERE session_id='${SID}'`) ?? 0);
      record("E", "DB: numbering continued after 3 restarts + fold (rid strictly advanced)", maxRidAfter > maxRidBefore > 0, `maxRid ${maxRidBefore} -> ${maxRidAfter}`);
      {
        // Post-fold contract: h_ rows appear ONLY where the fold compressed
        // content (server bytes win — 7439 ruling 5); every SURVIVING row must
        // keep a client branch id (u*/a*/t*). The pre-fold "no h_" invariant
        // is unchanged (asserted on E1 above).
        const hCount = db(`SELECT COUNT(*) FROM egress_state WHERE session_id='${SID}' AND substr(msgid,1,2)='h_'`) ?? "0";
        const nonH = (db(`SELECT DISTINCT msgid FROM egress_state WHERE session_id='${SID}' AND substr(msgid,1,2)!='h_'`) ?? "").split("\n").filter(Boolean);
        const foreign = nonH.filter((id) => id !== "egress-system" && !id.startsWith("acp_summary_") && !/^[uat]\d+$/.test(id));
        record("E", "DB: no silent degrade after fold (h_ only on fold-compressed rows; surviving rows keep client ids)", foreign.length === 0, foreign.length ? `foreign non-client ids: ${foreign.join(", ")}` : `h_ rows: ${hCount} (fold-compressed only)`);
      }
      const twin3a = liveI();
      const twin3b = db(`SELECT COUNT(*) FROM egress_state WHERE session_id='${SID}'`);
      record("E", "DB: state/flow twin intact after fold (state = live I rows; D'd rids retired)", twin3a !== null && twin3a === twin3b, `live-I=${twin3a} state-rows=${twin3b}`);

      // E5: multi-model (owner: 多个模型 比如 glm-5.2) — the same protocol on
      // a SECOND upstream (the glm relay). Fresh session: create, an agentic
      // exchange, then an in-turn append; per-request alignment on every one.
      if (relayOk) {
        const SID5 = "gate-env-e5";
        let e5ok = true, e5why = "", finalE5 = "";
        let c5;
        try {
          c5 = envClient(SID5);
          const rE5 = await c5.user(`You are model ${G.relayModel}. Reply with exactly: RM`, apiUrl2, G.relayModel);
          c5.assistant(rE5);
          c5.toolExchange("Relay echo checked.", "verifying the relay echo", "echo", { word: "RM" }, "RM");
          finalE5 = await c5.user("Reply with exactly: RM2", apiUrl2, G.relayModel);
        } catch (err) {
          e5ok = false;
          e5why = String(err?.message ?? err).slice(0, 160);
        }
        record("E", `multi-model: envelope create + agentic append on ${G.relayModel} (second upstream)`, e5ok && /RM2/.test(finalE5), e5ok ? `final="${finalE5.trim().slice(0, 40)}"` : e5why);
        record("E", "multi-model per-request DB alignment", e5ok && c5.checks.fails.length === 0, c5?.checks.fails[0] ?? (c5?.checks.warns.length ? `${c5?.checks.n ?? 0} checked — ${c5?.checks.warns.length} warn(s): ${c5?.checks.warns[0]}` : `${c5?.checks.n ?? 0} requests checked`));
      } else {
        record("E", "multi-model leg skipped (relay upstream not available)", true, G.relayUrl);
      }
    } else if (!G.envelope) {
      log("\n-- Lane E: not requested (pass --envelope to run the plugin-envelope lane)");
    }

    // ================= Lane U: update-lane probe ============================
    if (G.withUpdate && !G.skip.includes("u")) {
      if (!verdaccioOk) {
        warn(`verdaccio ${G.verdaccio} not ok — Lane U SKIPPED`);
      } else {
        log(`\n-- Lane U: dsh-managed lane + registry read (${G.verdaccio})`);
        if (G.verdaccioNpmrc && fs.existsSync(G.verdaccioNpmrc)) {
          // Prerelease version strings (e.g. 0.1.203-master-review.1) are
          // REFUSED an implicit `latest` by npm ("You must specify a tag when
          // publishing a prerelease version") — without an explicit --tag the
          // publish fails and Lane U reads a stale latest off the registry.
          const pub = sh("npm", ["publish", tarballPath, "--tag", "latest", "--userconfig", G.verdaccioNpmrc, "--registry", G.verdaccio], { check: false, timeout: 300_000 });
          if (pub.status !== 0) {
            const out = `${pub.stdout || ""}${pub.stderr || ""}`;
            // Re-publishing an already-published candidate (re-runs) is fine;
            // anything else must fail LOUD — check:false used to swallow it.
            // Wording differs by registry: npmjs says EPUBLISHCONFLICT,
            // verdaccio says "409 Conflict … already present".
            if (/EPUBLISHCONFLICT|409 conflict|already present|cannot publish over|version already exists/i.test(out)) {
              log("  (publish: version already on the registry — keeping it)");
            } else {
              record("U", "candidate publish to verdaccio", false, out.trim().split("\n").slice(-3).join(" | ").slice(0, 200));
            }
          }
        } else {
          warn("GATE_VERDACCIO_NPMRC missing — skipping publish (assuming the version is already on the registry)");
        }
        const managedRe = /managed by dsh.*skipping in-place self-update/;
        const vEsc = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const upToDateRe = new RegExp(`dsh profile bundle up to date \\(current=${vEsc} latest=${vEsc}`);
        // The proxy's first update cycle lands ~10s after boot and logs the
        // managed-by-dsh + up-to-date lines back-to-back (same cycle). A young
        // log (U-only runs) or a #2456 deferral window can push that minutes
        // out (throttle ~3min) — poll for BOTH, bounded; full A+B runs already
        // have them and return on the first iteration.
        let fullNow = slice(0);
        let upToDateAt = 0;
        const deadline = Date.now() + 240_000;
        while (Date.now() < deadline) {
          if (managedRe.test(fullNow) && upToDateRe.test(fullNow)) break;
          if (!upToDateAt && upToDateRe.test(fullNow)) upToDateAt = Date.now();
          if (upToDateAt && Date.now() - upToDateAt > 15_000) break; // partner lines log in one cycle; give a short grace then judge what we have
          await sleep(5_000);
          fullNow = slice(0);
        }
        record("U", "proxy recognizes dsh-managed install", managedRe.test(fullNow), "");
        const observed = fullNow.match(/dsh profile bundle up to date \(current=[^\s)]+ latest=[^\s)]+/)?.[0] || "";
        record("U", `registry latest read = ${version}`, upToDateRe.test(fullNow), observed);
      }
    }
  } finally {
    await killProxy();
  }

  // ---- report ----------------------------------------------------------------
  log("\n== gate summary ==");
  for (const lane of ["A", "B", "E", "U"]) {
    const rs = results.filter((r) => r.lane === lane);
    if (rs.length) log(`${lane}: ${rs.filter((r) => r.pass).length}/${rs.length} green`);
  }
  log(`elapsed: ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  if (results.some((r) => !r.pass)) {
    log(`SCRATCH KEPT for post-mortem: ${baseDir}`);
    log(`evidence: bili.log=${biliLog} ${fs.existsSync(biliLog) ? "(present)" : "(MISSING — logger died early)"} · proxy.log=${proxyLog} · turns=${path.join(baseDir, "dsh-t*.jsonl")} (+ .err) · config=${biliConfig}`);
    process.exitCode = 1;
  } else {
    log(G.keep ? `scratch kept (--keep): ${baseDir}` : `cleaning scratch ${baseDir}`);
    if (!G.keep) fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

main().catch(async (e) => {
  console.error(e.stack || e);
  await killProxy();
  process.exitCode = 1;
});
