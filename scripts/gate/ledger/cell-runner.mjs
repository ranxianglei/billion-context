#!/usr/bin/env node
// cell-runner.mjs — 样板间 driver: run ONE regression-matrix cell end-to-end
// against a REAL model, then drive the P0 metric chain on the raw evidence:
//
//   dsh headless turns (hermetic env, lane-A shape)
//     ├─ upstream-recorder.mjs between bili and the model  → upstream.jsonl
//     ├─ bili.log (fold / nudge / preflight / cache hits)  → bili.log
//     └─ scenario events (turns, window shrink, restarts,
//        expected recall markers + finals)                 → scenario.jsonl
//   → ledger.mjs  → run.jsonl
//   → assert.mjs  → verdicts.json (D/A/B/G/H layers vs baseline.json)
//   → report.mjs  → summary.md + cov.json 位图 + coverage.md
//
// Currently the S0 基线对话 driver is built (the 样板间 cell is
// dsh-IC-IC-S0-CA). Other cells exit 2 with "driver not built yet" — the
// matrix stays the source of truth; drivers land by category (P1..P5).
//
// Usage:
//   node scripts/gate/ledger/cell-runner.mjs --cell dsh-IC-IC-S0-CA \
//       [--tarball <path>] [--keep] [--commit-report [tag]] [--out <runDir>]
//
// Env knobs (same names as scripts/release-gate-local.mjs):
//   GATE_DSH_BIN / GATE_PNPM_BIN / GATE_TURN_TIMEOUT_MS /
//   GATE_SMALL_WINDOW (16384) / GATE_BIG_WINDOW (262144) / GATE_CORPUS_TOKENS (9000)
//   GATE_SGLANG_URL    default http://127.0.0.1:8299   (operator choice for the gate)
//   GATE_SGLANG_MODEL  default "qwen3.8-27b-w8a16"
//   GATE_PREFLIGHT_BUDGET_MS (30000)

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expandCells } from "./matrix.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const NODE = process.execPath;

// ---------------------------------------------------------------- helpers ---
const log = (...a) => process.stdout.write(a.join(" ") + "\n");
const warn = (...a) => process.stderr.write("  ⚠ " + a.join(" ") + "\n");
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); if (i === -1) return dflt; const v = process.argv[i + 1]; return v && !v.startsWith("--") ? v : true; };
const env = (k, d) => (process.env[k] && process.env[k].length ? process.env[k] : d);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (hay, needle) => String(hay).toLowerCase().includes(String(needle).toLowerCase());

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: opts.timeout ?? 120_000, cwd: opts.cwd, env: opts.env });
  if (opts.check !== false && r.status !== 0)
    throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}\nstdout:${(r.stdout || "").slice(-800)}\nstderr:${(r.stderr || "").slice(-800)}`);
  return r;
}

function freePort() {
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
async function httpOk(url, ms = 5000) {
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

/** One tiny REAL completion — proves inference capability, not liveness
 *  (#5904 forensics: /v1/models stays green while the scheduler drowns). */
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
    if (!res.ok) { warn(`inference probe: HTTP ${res.status} after ${Date.now() - t}ms`); return false; }
    log(`inference probe ok: model=${single} ${Date.now() - t}ms`);
    return true;
  } catch (e) { warn(`inference probe FAILED: ${e?.message ?? e}`); return false; }
}

// -------------------------------------------------------------------- main ---

let proxyChild = null;
let recorderChild = null;
async function killChild(child) {
  if (!child) return;
  const pid = child.pid;
  try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
  await sleep(1500);
  try { process.kill(-pid, "SIGKILL"); } catch {}
}
const killProxy = () => killChild(proxyChild).then(() => (proxyChild = null));
const killRecorder = () => killChild(recorderChild).then(() => (recorderChild = null));

async function startProxy(ctx) {
  const out = fs.openSync(ctx.proxyLog, "a");
  const child = spawn(NODE, [ctx.profileEntry, "start", "--host", "127.0.0.1", "--port", String(ctx.port)], {
    detached: true, stdio: ["ignore", out, out], env: ctx.childEnv,
  });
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

async function main() {
  const t0 = Date.now();
  // ---- cell ---------------------------------------------------------------
  const cellId = String(arg("cell", ""));
  const cells = expandCells();
  const cell = cells.find((c) => c.id === cellId);
  if (!cell) throw new Error(`unknown cell ${cellId} (see: node matrix.mjs expand)`);
  if (cell.na) throw new Error(`cell ${cellId} is N/A (${cell.na})`);
  if (!(cell.host === "dsh" && cell.doorShape === "IC" && cell.ew === "IC" && cell.s === "S0")) {
    throw new Error(`cell-runner: driver not built yet for ${cellId} (only dsh-IC-IC-S0-CA is 样板间; drivers land by category P1..P5)`);
  }
  log(`== cell-runner: ${cellId} (config ${cell.c}${cell.c === "CB" ? " egressPlane=on" : " baseline"} · model via ${env("GATE_SGLANG_URL", "http://127.0.0.1:8299")}) ==`);

  const G = {
    dshBin: env("GATE_DSH_BIN", "dsh"),
    pnpmBin: env("GATE_PNPM_BIN", "pnpm"),
    sglangUrl: env("GATE_SGLANG_URL", "http://127.0.0.1:8299"),
    sglangModel: env("GATE_SGLANG_MODEL", "qwen3.8-27b-w8a16"),
    turnTimeout: Number(env("GATE_TURN_TIMEOUT_MS", 300_000)),
    smallWindow: Number(env("GATE_SMALL_WINDOW", 16384)),
    bigWindow: Number(env("GATE_BIG_WINDOW", 262144)),
    corpusTokens: Number(env("GATE_CORPUS_TOKENS", 9000)),
    keep: !!arg("keep"),
    out: String(arg("out", "")),
  };
  const commitReportIdx = process.argv.indexOf("--commit-report");
  const commitTag = commitReportIdx > -1 && process.argv[commitReportIdx + 1] && !String(process.argv[commitReportIdx + 1]).startsWith("--")
    ? process.argv[commitReportIdx + 1] : "";

  // ---- scratch ------------------------------------------------------------
  const explicitOut = G.out !== "";
  const baseDir = path.resolve(G.out || path.join(os.tmpdir(), `bili-cell-${Date.now()}`));
  if (explicitOut && fs.existsSync(baseDir) && fs.readdirSync(baseDir).length > 0)
    throw new Error(`--out ${baseDir} is non-empty (a rerun would overwrite its evidence) — use a fresh dir or clean it`);
  fs.mkdirSync(baseDir, { recursive: true });
  log(`scratch: ${baseDir}`);

  // ---- prerequisites -------------------------------------------------------
  let tarballPath = String(arg("tarball", "") || "");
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

  const dshOk = sh(G.dshBin, ["--help"], { check: false }).status === 0;
  const probeOk = await inferenceProbe(G.sglangUrl, G.sglangModel, Number(env("GATE_PREFLIGHT_BUDGET_MS", 30_000)) || 30_000);
  log(`prerequisites: dsh=${dshOk} model=${probeOk}`);
  if (!dshOk || !probeOk) throw new Error("prerequisites missing (dsh CLI / model inference). Fix GATE_* env or start the services.");

  // ---- hermetic environment (same shape as release-gate-local.mjs) ---------
  for (const d of ["dsh-home/profiles", "work", "sessions", "xdg/state", "xdg/cache", "xdg/data"])
    fs.mkdirSync(path.join(baseDir, d), { recursive: true });
  const biliPort = await freePort();
  const recPort = await freePort();
  const REC_URL = `http://127.0.0.1:${recPort}`;
  const profileDir = path.join(baseDir, "dsh-home", "profiles", "gate");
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
    NPM_CONFIG_CACHE: path.join(baseDir, "npm-cache"),
    ACP_LOG_FILE: "",
    BILI_PROVIDER_REWRITES: "",
    PI_PROVIDER: "",
    BILI_GATE_KEY: "gate-cell",
    BILI_UPSTREAM_FIRST_BYTE_MS: "120000",
  };

  // bili routes /bili/<upstreamUrl>/... to the provider keyed by that URL —
  // the key is the RECORDER here, so every egress call passes through the
  // wire-level recorder before reaching the real model.
  const egressPlane = cell.c === "CB";
  const biliConfigFor = (window) =>
    fs.writeFileSync(biliConfig, JSON.stringify({
      providers: { [REC_URL]: { models: { [G.sglangModel]: { context: window, output: window === G.bigWindow ? 32768 : 4096 } } } },
      ...(egressPlane ? { rollout: { features: { egressPlane: true } } } : {}),
    }, null, 2));

  // ---- recorder: bili → recorder → real model ------------------------------
  log(`starting upstream recorder on 127.0.0.1:${recPort} (target ${G.sglangUrl}) …`);
  const recOut = fs.openSync(path.join(baseDir, "upstream.jsonl"), "a");
  recorderChild = spawn(NODE, [path.join(REPO, "scripts", "gate", "upstream-recorder.mjs")], {
    detached: true, stdio: ["ignore", recOut, recOut],
    env: { ...process.env, RECORDER_PORT: String(recPort), RECORDER_TARGET: G.sglangUrl, RECORDER_OUT: path.join(baseDir, "upstream.jsonl") },
  });
  fs.closeSync(recOut);
  recorderChild.unref();
  if (!(await waitPort(recPort))) throw new Error("recorder did not come up");

  // ---- dsh profile + candidate install -------------------------------------
  log(`materializing dsh profile "gate" …`);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, "package.json"), JSON.stringify({
    name: "dsh-profile-gate", private: true, dependencies: {},
    dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"] } },
  }, null, 2) + "\n");
  fs.writeFileSync(path.join(profileDir, "cordis.yml"), "[]\n");
  fs.writeFileSync(path.join(profileDir, "pnpm-workspace.yaml"), ["packages:", "  - .", "nodeLinker: hoisted", "autoInstallPeers: false", ""].join("\n"));
  sh(G.pnpmBin, ["add", `billion-context@file:${tarballPath}`, "--save-exact"], { cwd: profileDir, env: childEnv, timeout: 300_000 });
  const profileEntry = path.join(profileDir, "node_modules", "billion-context", "dist", "index.js");
  if (!fs.existsSync(profileEntry)) throw new Error(`profile install incomplete: ${profileEntry} missing`);
  const installedV = JSON.parse(fs.readFileSync(path.join(profileDir, "node_modules", "billion-context", "package.json"), "utf8")).version;
  // D1 (plugin install is a real copy, not a link) — judged from the install
  // itself, recorded as a scenario event.
  let realCopy = false;
  try {
    const st = fs.lstatSync(profileEntry);
    realCopy = st.isFile() && !st.isSymbolicLink();
  } catch {}
  scen({ kind: "install-check", realCopy, version: installedV });
  log(`profile gate: billion-context@${installedV} (realCopy=${realCopy})`);

  fs.writeFileSync(path.join(profileDir, "cordis.patch.yml"), [
    "- id: agent-default-model",
    "  config:",
    "    provider: bili-gate",
    `    model: "${G.sglangModel}"`,
    "- id: llm-pi-ai",
    "  config:",
    "    providers:",
    "      bili-gate:",
    "        apiKeyEnv: BILI_GATE_KEY",
    `        baseURL: http://127.0.0.1:${biliPort}/bili/${REC_URL}/v1`,
    "        api: openai-completions",
    "        models:",
    `          - id: "${G.sglangModel}"`,
    "            contextWindow: 262144",
  ].join("\n") + "\n");

  fs.writeFileSync(path.join(baseDir, "work", "corpus.md"), buildCorpus(G.corpusTokens));
  biliConfigFor(G.bigWindow);

  const ctx = { workDir: path.join(baseDir, "work"), childEnv, proxyLog, port: biliPort, profileEntry, sessionId: null };
  async function turn(prompt, label) {
    const r = spawnSync(G.dshBin, ["--profile", "gate", "headless", "--json", ...(ctx.sessionId ? ["--session-id", ctx.sessionId] : []), prompt], {
      encoding: "utf8", timeout: G.turnTimeout, cwd: ctx.workDir, env: ctx.childEnv,
    });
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

  // ---- S0 基线对话 (lane-A shape: big-window read → shrink → fold → recall) --
  const READ_PROMPT = "Read corpus.md in your cwd fully. The read tool elides the middle of any large result — the file is 441 lines / ~90KB, so read it in EXACTLY these 13 chunks, one read call each, in order: offsets 1, 36, 71, 106, 141, 176, 211, 246, 281, 316, 351, 386, 421 with limit 35 each. ";

  const steps = [
    { label: "t1", prompt: READ_PROMPT + "After all 13 reads are done, reply with ONLY the TITLE line of section S40.",
      start: { expectNoFold: true }, expected: [CODEWORDS[39]] },
    { label: "shrink", shape: true },
    { label: "t2", prompt: "Without reading any file again, and WITHOUT calling any tool (no search_context, no file reads, no commands — tool use invalidates the measurement): reply with ONLY the TITLE line of section S07.",
      start: { expectFold: true }, expected: [CODEWORDS[6]] },
    { label: "t2b", prompt: "Reply with the single word DONE." },
    // t5a: re-read the corpus — the context swells past the small window
    // again, so a SECOND fold is expected here. Kept separate from the recall
    // (t5b) because a mid-turn fold interrupts the tool loop and the turn's
    // final output becomes the compress marker, not an answer.
    { label: "t5a", prompt: READ_PROMPT + "After all 13 reads are done, reply with the single word DONE.",
      start: { expectFold: true } },
    { label: "t5b", prompt: "Without calling any tool (no reads, no search — tool use invalidates the measurement): reply with the TITLE lines of section S07 and section S40, one per line, then the word DONE.",
      start: { expectNoFold: true }, expected: [CODEWORDS[6], CODEWORDS[39]] },
    { label: "t6", prompt: "Reply with exactly: OK" },
  ];

  scen({ kind: "run-start", cell: cell.id, config: { egressPlane }, model: G.sglangModel, bigWindow: G.bigWindow, smallWindow: G.smallWindow, version });
  log(`starting profile proxy on 127.0.0.1:${biliPort} …`);
  if (!(await startProxy(ctx))) throw new Error(`proxy did not come up — see ${proxyLog}`);
  let failed = false;

  try {
    for (const st of steps) {
      if (st.shape) {
        // Mid-session window shrink + proxy restart (the "switched to a
        // smaller-window model" shape; the restart also proves session
        // persistence). Kind is proxy-restart, NOT restart — S0's mechanic
        // must not light the S4-only assertions (B4/H5).
        biliConfigFor(G.smallWindow);
        await killProxy();
        if (!(await startProxy(ctx))) throw new Error("proxy restart failed");
        scen({ kind: "proxy-restart", from: G.bigWindow, to: G.smallWindow });
        log(`window shrunk ${G.bigWindow} → ${G.smallWindow} + proxy restart`);
        continue;
      }
      scen({ kind: "turn-start", label: st.label, ...st.start });
      const t = await turn(st.prompt, st.label);
      ctx.sessionId = ctx.sessionId || t.sessionId;
      if (!t.ok) {
        log(`  ❌ [${st.label}] turn error: ${t.why.slice(0, 200)}`);
        scen({ kind: "final", label: st.label, text: "", ok: false, why: t.why.slice(0, 500) });
        failed = true;
        break;
      }
      const recalled = !st.expected || st.expected.every((w) => has(t.final, w));
      log(`  ${recalled ? "✅" : "❌"} [${st.label}] ${recalled ? "recall ok" : `MISSING ${st.expected.filter((w) => !has(t.final, w)).join(",")}`} final="${t.final.trim().slice(0, 70)}"`);
      scen({ kind: "final", label: st.label, text: t.final.slice(0, 4000), expected: st.expected, recalled });
    }

    // ---- metric chain -------------------------------------------------------
    if (!failed) {
      // H-layer storage roots = bili's durable storage only (never the
      // whole scratch — that would scan the pnpm package store / dsh home;
      // xdg/cache is transient catalog cache, not storage).
      const storageRoots = [
        path.join(baseDir, "sessions"),
        path.join(baseDir, "xdg", "state", "billion-context"),
        path.join(baseDir, "xdg", "data", "billion-context"),
      ].join(",");
      const chain = [
        ["ledger.mjs", ["--recorder", path.join(baseDir, "upstream.jsonl"), "--bililog", biliLog, "--scenario", scenarioPath, "--out", path.join(baseDir, "run.jsonl"), "--cell", cell.id]],
        ["assert.mjs", ["--ledger", path.join(baseDir, "run.jsonl"), "--cell", cell.id, "--baseline", path.join(REPO, "gate-reports", "baseline.json"), "--storage", storageRoots, "--scenario", scenarioPath, "--out", path.join(baseDir, "verdicts.json")]],
        ["report.mjs", ["--verdicts", path.join(baseDir, "verdicts.json"), "--run-dir", baseDir, ...(commitReportIdx > -1 ? ["--commit-report", ...(commitTag ? [commitTag] : [])] : [])]],
      ];
      for (const [script, a] of chain) {
        log(`chain: ${script} …`);
        const r = sh(NODE, [path.join(HERE, script), ...a], { timeout: 300_000, check: false });
        process.stdout.write(r.stdout || "");
        if (r.stderr) process.stderr.write(r.stderr || "");
        // assert.mjs / report.mjs exit 1 MEANS "verdicts red" — a normal,
        // recorded gate failure, not a tooling crash.
        if (r.status === 1 && (script === "assert.mjs" || script === "report.mjs")) failed = true;
        else if (r.status !== 0) throw new Error(`${script} exited ${r.status}`);
      }
    }
  } finally {
    await killProxy();
    await killRecorder();
  }

  const verdicts = fs.existsSync(path.join(baseDir, "verdicts.json"))
    ? JSON.parse(fs.readFileSync(path.join(baseDir, "verdicts.json"), "utf8")) : null;
  log(`\n== cell ${cell.id}: ${verdicts ? verdicts.overall.toUpperCase() : "ERROR"} (${((Date.now() - t0) / 1000).toFixed(0)}s) ==`);
  if (verdicts) for (const [layer, asserts] of Object.entries(verdicts.layers))
    log(`  ${layer}: ` + Object.entries(asserts).map(([id, r]) => `${id}=${r.status}`).join(" "));
  log(failed ? `SCRATCH KEPT: ${baseDir}` : G.keep ? `scratch kept (--keep): ${baseDir}` : `cleaning scratch ${baseDir}`);
  if (!failed && !G.keep) fs.rmSync(baseDir, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
}

main().catch(async (e) => {
  console.error(e.stack || e);
  await killProxy();
  await killRecorder();
  process.exitCode = 1;
});
