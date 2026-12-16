#!/usr/bin/env node
// cache-lanes.mjs — Lane C: cache stability in the FOLDED steady state, on the
// DAEMON-MODE proxy (`bili start --host`) — the production topology the P/R/W
// lanes do not run (they are plugin/inline engines; the user-facing sessions
// run the daemon proxy).
//
// Why this lane exists (#7366 family, 2026-12-03): the pin length guard
// compared the pinned CORE-array length against the WIRE element count, so
// any session that ever contains tool_calls desynced the ledger: every turn
// fell back to the minted-id (h_) path, the acp label of the same content
// changed between turns, the upstream prefix diverged, and the prompt-cache
// hit rate collapsed to ~0% mid-session and never recovered — with or
// without a fold. No lane measured the steady-state hit rate of a folded
// session kept alive by APPENDS: Lane R measures one prev/next pair after
// the kill matrix; Lane A measures recovery ≥50% after the fold but on the
// dsh plugin engine, not the daemon proxy.
//
// Flow (pi host, openai-chat wire; the host does NOT load the bili plugin —
// the daemon proxy is a separate process, exactly the user-facing shape):
//   w0   warmup (big window)
//   t1   corpus read ~80k tok (big window; many read tool calls = append
//        pressure — this is what desyncs the ledger on the buggy build)
//   t2   S07 recall (evidence: fixture alive pre-fold)
//   flip small window (16384: bili-side window + host-side window + proxy
//        restart, since a manually started proxy re-reads config on restart)
//   t3   "DONE" turn — the preflight fold MUST fire (one retry, Lane R
//        policy: the client's estimated-tokens trigger can wobble)
//   c1..cN  steady-state turns after the fold — NO kills, the session just
//        keeps living. Each turn is a TOOL-CALL turn (run bash `echo cc<k>`):
//        the session keeps core-array ≠ wire count, the exact shape that
//        broke the guard — a plain-text turn could pass even on buggy code.
//
// Assertions (hard):
//   * t1 corpus read completes; S40 marker answered (fixture alive)
//   * pre-fold raw fiber > 50 kB (there is something to fold)
//   * the small-window turn forwarded ≤ 75% of the raw fiber (fold fired)
//   * POST-FOLD aggregate cache hit = Σ cached_tokens / Σ prompt_tokens over
//     t3..cN ≥ GATE_CC_CACHE_RATIO (default 0.5) — THE gate: below it the
//     lane fails. (Buggy build measured ~0-20% here; fixed build 70-85%.)
//   * upstream that reports no usage details anywhere on the lane → the
//     ratio is unmeasurable and stays evidence-only (environment fact, not
//     a product regression — Lane R rule)
//   * no unknown-tool loops in bili.log
// Evidence (not asserted): per-turn hit% across the WHOLE session — the
// healthy shape is a monotone climb (0 → ~87%); a mid-session drop to ~0
// is the collapse signature this lane exists to catch.
//
// Env: TGZ, REPO, WORKDIR, MODEL1_BASE_URL, MODEL1_MODEL, MODEL1_API_KEY,
//      GATE_TURN_TIMEOUT_MS (300000), GATE_CC_CORPUS_TOKENS (80000),
//      GATE_CC_WINDOW (16384), GATE_CC_STEADY_TURNS (4),
//      GATE_CC_CACHE_RATIO (0.5), GATE_SKIP=c

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { buildCorpus, CODEWORDS, gateRolloutCfg } from "./plugin-lanes.mjs";
import { logFirstMatch, logUnknownTools, readJsonl, readLines } from "./bounded-read.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const WORK = process.env.CACHE_LANES_WORK || path.join(process.env.WORKDIR || process.cwd(), "cache-lanes");
fs.mkdirSync(WORK, { recursive: true });

const TGZ = process.env.TGZ;
const REPO = process.env.REPO;
const MODEL1 = {
  base: process.env.MODEL1_BASE_URL,
  model: process.env.MODEL1_MODEL,
  key: process.env.MODEL1_API_KEY || "gate-local",
};
const MODEL_IDS = String(MODEL1.model).split(",").map((s) => s.trim()).filter(Boolean);
const MODEL_MAIN = MODEL_IDS[0];

const TMO = Number(process.env.GATE_TURN_TIMEOUT_MS || 300_000);
const BIG_WINDOW = Number(process.env.GATE_BIG_WINDOW || 262144);
// Same wall as Lane R: smallest window that keeps a folded session feasible
// (see restart-lanes.mjs) and still far below the raw corpus fiber, so the
// small-window turn folds before overflowing upstream.
const CC_WINDOW = Number(process.env.GATE_CC_WINDOW || 16384);
const CORPUS_TOKENS = Number(process.env.GATE_CC_CORPUS_TOKENS || 80000);
const STEADY_TURNS = Math.max(1, Number(process.env.GATE_CC_STEADY_TURNS || 4));
const CACHE_RATIO = Number(process.env.GATE_CC_CACHE_RATIO || 0.5);

if (!TGZ || !REPO || !MODEL1.base || !MODEL1.model) {
  console.error("cache-lanes: TGZ, REPO, MODEL1_BASE_URL, MODEL1_MODEL are required");
  process.exit(2);
}

const results = [];
function record(name, ok, note) {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} [C] ${name}${note ? ` — ${note}` : ""}`);
}
function sh(bin, args, opts = {}) {
  const r = spawnSync(bin, args, {
    encoding: "utf8", timeout: opts.timeout ?? TMO, cwd: opts.cwd, env: opts.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
}
function must(bin, args, opts = {}) {
  const r = sh(bin, args, opts);
  if (r.status !== 0) throw new Error(`${bin} ${args.join(" ")} exited ${r.status}\n${r.stdout.slice(-2000)}\n${r.stderr.slice(-2000)}`);
  return r;
}
async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// MARK_RE: full deterministic codeword on a TITLE line (plugin-lanes discipline).
const S = (i) => `S${String(i + 1).padStart(2, "0")}`;
const MARK_RE = (i) => new RegExp(`TITLE:\\s*GATE-MARK-${S(i)}-${CODEWORDS[i]}\\b`);

function cleanEnv(extra = {}) {
  const env = { PATH: process.env.PATH, LANG: "C.UTF-8", TERM: "dumb" };
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(BILI|BILLION_CONTEXT|ACP_|OPENCODE|OPENAI|ANTHROPIC|NODE_TEST_CONTEXT|DSH_|PI_|CODEX|CLAUDE)/.test(k)) continue;
    if (/(?:API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(k)) continue;
    if (/^(http_proxy|https_proxy|all_proxy|no_proxy)$/i.test(k)) continue;
    env[k] = v;
  }
  // extra LAST so the lane's explicit HOME/XDG_* roots win — a process.env
  // loop here would otherwise clobber them (host runs under an opencode
  // sandbox that sets XDG_* to its own state dir; the proxy would then open
  // the foreign — possibly corrupt — shared index.db).
  for (const [k, v] of Object.entries(extra)) env[k] = v;
  env.NO_PROXY = "127.0.0.1,localhost";
  env.no_proxy = "127.0.0.1,localhost";
  return env;
}

async function runLane() {
  const agent = "pi";
  const laneDir = path.join(WORK, agent);
  fs.rmSync(laneDir, { recursive: true, force: true });
  for (const d of ["home", "xdg/config", "xdg/state", "xdg/cache", "xdg/data", "work"]) {
    fs.mkdirSync(path.join(laneDir, d), { recursive: true });
  }
  const xdgConfig = path.join(laneDir, "xdg/config");
  const xdgState = path.join(laneDir, "xdg/state");
  const biliLog = path.join(xdgState, "billion-context", "bili.log");
  const recOut = path.join(laneDir, "upstream.jsonl");
  const recPort = await freePort();
  // /v1 suffix: the model server (sglang/vLLM) only serves /v1/chat/completions
  // (bare /chat/completions → 404, probed 2026-12-03), and the pi client appends
  // /chat/completions to this base. Same shape as the proven dsh lane
  // (`${recUrl}/v1`) and the live pi provider recipe (/bili/<upstream>/v1).
  const recUrl = `http://127.0.0.1:${recPort}/v1`;
  const zonePort = 19600 + (hashStr("cache-" + agent) % 200);

  console.log(`-- lane C: installing candidate`);
  const prefix = path.join(laneDir, "npm-prefix");
  must("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", TGZ], { timeout: 300_000 });
  const cand = path.join(prefix, "node_modules", "billion-context");
  const candV = JSON.parse(fs.readFileSync(path.join(cand, "package.json"), "utf8")).version;
  console.log(`-- lane C: candidate billion-context@${candV}`);

  // The daemon proxy is a separate process; its provider IS the recorder
  // (pi → proxy → recorder → real model), so every forwarded byte + response
  // tail is on disk. bili.json context windows drive the bili-side fold
  // decision; the proxy re-reads config only on restart (Lane P rule).
  const biliProviders = { [recUrl]: { models: Object.fromEntries(MODEL_IDS.map((m) => [m, { context: BIG_WINDOW, output: 4096 }])) } };
  const biliJson = path.join(xdgConfig, "billion-context", "billion-context.json");
  // Ruling c83607bbb (PR #8674): the egress plane refuses ANONYMOUS requests.
  // This lane IS the anonymous prefix-affinity lane (#309) — its pi host
  // deliberately loads no bili plugin, so no identity header can ever exist
  // and the lane cannot opt into the plane by sending one. Pin the ruling's
  // own escape hatch (rollout.features.egressPlane=false) at the CONFIG tier —
  // the env tier never reaches the lane proxies (cleanEnv strips BILI_* by
  // design, 2026-11-16 gate run 3) — so the lane keeps measuring what it
  // exists for: folded-steady-state cache stability. The egress-gated features
  // gateRolloutCfg() may have forced on (envelope, msgid plane) go inert with
  // the plane off; snapshotRender/msgid rollouts stay as the gate set them.
  const rc = gateRolloutCfg();
  const laneCfg = () => ({
    providers: biliProviders,
    compress: { preserveRecentTokens: 0 },
    ...rc,
    rollout: { features: { ...(rc.rollout?.features ?? {}), egressPlane: false } },
  });
  fs.mkdirSync(path.dirname(biliJson), { recursive: true });
  fs.writeFileSync(biliJson, JSON.stringify(laneCfg(), null, 2));
  fs.writeFileSync(path.join(laneDir, "work", "corpus.md"), buildCorpus(CORPUS_TOKENS));

  const rec = spawn("node", [path.join(HERE, "upstream-recorder.mjs")], {
    env: { ...process.env, RECORDER_PORT: String(recPort), RECORDER_TARGET: MODEL1.base, RECORDER_OUT: recOut },
    // stderr to a per-lane file: an inherited pipe held open by a detached
    // recorder surviving an aborted lane wedged the whole gate (2026-11-14).
    stdio: ["ignore", "ignore", fs.openSync(path.join(laneDir, "recorder.stderr.log"), "a")],
    detached: true,
  });

  // ---- daemon proxy (the production topology under test) -------------------
  const proxyPort = await freePort();
  const proxyLogFd = fs.openSync(path.join(laneDir, "proxy.log"), "a");
  let proxy = null;
  const healthy = (port) => fetch(`http://127.0.0.1:${port}/__bili/health`, { signal: AbortSignal.timeout(3000) })
    .then((r) => r.ok).catch(() => false);
  async function startProxy() {
    if (proxy) await stopProxy();
    proxy = spawn("node", [path.join(cand, "dist", "index.js"), "start",
      "--host", "127.0.0.1", "--port", String(proxyPort), "--no-auto-update"],
      { env: cleanEnv({
        HOME: path.join(laneDir, "home"),
        XDG_CONFIG_HOME: xdgConfig,
        XDG_STATE_HOME: xdgState,
        XDG_CACHE_HOME: path.join(laneDir, "xdg/cache"),
        XDG_DATA_HOME: path.join(laneDir, "xdg/data"),
        GATE_UPSTREAM_KEY: MODEL1.key,
        E2E_UPSTREAM_KEY: MODEL1.key,
        BILI_ZONE_PORT: String(zonePort),
        BILI_MODEL_INFO_RETRY_MS: "1000",
      }), stdio: ["ignore", proxyLogFd, proxyLogFd], detached: true });
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (await healthy(proxyPort)) return;
    }
    throw new Error(`lane C daemon proxy :${proxyPort} not healthy (see ${laneDir}/proxy.log)`);
  }
  async function stopProxy() {
    if (!proxy) return;
    try { process.kill(-proxy.pid, "SIGKILL"); } catch {}
    for (let i = 0; i < 50; i++) {
      try { process.kill(proxy.pid, 0); await sleep(200); } catch { break; }
    }
    try { process.kill(-proxy.pid, "SIGKILL"); } catch {}
    proxy = null;
  }
  await startProxy();

  // pi host pointing AT the daemon proxy — and deliberately NOT loading the
  // bili plugin package (that would make the engine inline, a different
  // topology than this lane exists to cover).
  const piDir = path.join(laneDir, "pi-dir");
  fs.mkdirSync(piDir, { recursive: true });
  fs.writeFileSync(path.join(piDir, "settings.json"), "{}\n");
  // Proven pi recipe (live v1–v3 runs of 2026-12-03): baseUrl is the daemon
  // proxy's ZERO-CONFIG /bili/<absolute upstream URL> form, e.g.
  // http://127.0.0.1:<proxy>/bili/http://127.0.0.1:<recorder>/v1 — the proxy
  // strips the /bili/ prefix and forwards the bare path to that upstream.
  // Hitting the proxy root directly (no /bili/ prefix) is an unroutable
  // request → 403 "Request not allowed" (lane C run2 bug, probed same day).
  const writePiWindow = (w) => fs.writeFileSync(path.join(piDir, "models.json"), JSON.stringify({
    providers: { gate: { baseUrl: `http://127.0.0.1:${proxyPort}/bili/${recUrl}`, api: "openai-completions", apiKey: "gate-local", models: MODEL_IDS.map((id) => ({ id, contextWindow: w, maxTokens: 4096 })) } },
  }, null, 2));
  writePiWindow(BIG_WINDOW);
  const ctxEnv = cleanEnv({
    HOME: path.join(laneDir, "home"),
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    XDG_CACHE_HOME: path.join(laneDir, "xdg/cache"),
    XDG_DATA_HOME: path.join(laneDir, "xdg/data"),
    PI_CODING_AGENT_DIR: piDir,
  });

  const setWindow = async (w) => {
    biliProviders[recUrl] = { models: Object.fromEntries(MODEL_IDS.map((m) => [m, { context: w, output: 4096 }])) };
    fs.writeFileSync(biliJson, JSON.stringify(laneCfg(), null, 2));
    writePiWindow(w);
    await startProxy(); // restart re-reads the new window
  };

  const sid = { v: null };
  const turn = async (prompt, tag, opts = {}) => {
    const args = ["-p", "--model", `gate/${MODEL_MAIN}`];
    if (sid.v || tag !== "t1") args.push("--continue");
    args.push(prompt);
    const r = sh("pi", args, { cwd: path.join(laneDir, "work"), env: ctxEnv, timeout: opts.timeout ?? TMO });
    try {
      const tx = path.join(laneDir, "transcripts");
      fs.mkdirSync(tx, { recursive: true });
      fs.writeFileSync(path.join(tx, `${tag}.log`), `# cmd: pi ${args.join(" ")}\n# exit: ${r.status}\n\n--- stdout ---\n${r.stdout}\n\n--- stderr ---\n${r.stderr}\n`);
    } catch { /* diagnostics must never sink the lane */ }
    // Mechanical control turns (expectContent:false) only require completion:
    // after a wall-flip fold the small model occasionally emits an empty
    // answer — fold-quality is Lane A's domain, not this lane's.
    const wantsContent = opts.expectContent !== false;
    if (r.status === 0 && wantsContent && !String(r.stdout || "").trim()) {
      console.log(`EVIDENCE [C] ${tag}: empty reply despite exit 0 — retrying once`);
      const r2 = sh("pi", args, { cwd: path.join(laneDir, "work"), env: ctxEnv, timeout: opts.timeout ?? TMO });
      return { ok: r2.status === 0 && !!String(r2.stdout || "").trim(), why: r2.stderr.slice(-300) || `exit ${r2.status}`, out: String(r2.stdout || "") };
    }
    return { ok: r.status === 0 && (!wantsContent || !!String(r.stdout || "").trim()), why: r.stderr.slice(-300) || `exit ${r.status}`, out: String(r.stdout || "") };
  };

  const lineCount = () => {
    try { return readLines(recOut).filter((l) => l !== "").length; }
    catch { return 0; }
  };
  const linesAfter = (from) => {
    const all = readLines(recOut).filter((l) => l !== "");
    return all.slice(from).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  };
  const reqMaxSoFar = () => readJsonl(recOut).filter((r) => r.tag === "req")
    .reduce((m, r) => Math.max(m, JSON.stringify(r.body ?? {}).length), 0);
  const reqMaxSince = (from) => linesAfter(from).filter((r) => r.tag === "req")
    .reduce((m, r) => Math.max(m, JSON.stringify(r.body ?? {}).length), 0);

  const t1prompt = `Read corpus.md in your cwd fully (~${Math.round(CORPUS_TOKENS / 4)} words). Your read tool may truncate or ELIDE the middle of a long file — read in sequential chunks until you have seen EVERY line including the middle. Then reply with ONLY the TITLE line of section S40. Do not run any other tool or command.`;
  const recallS07 = `Without reading any file again: reply with ONLY the TITLE line of section S07.`;

  let mark3 = 0;
  try {
    const w0 = await turn("Reply with the single word READY.", "w0", { expectContent: false });
    console.log(`-- lane C: warmup ${w0.ok ? "ok" : "FAILED(non-fatal)"}`);

    const t1 = await turn(t1prompt, "t1");
    fs.writeFileSync(path.join(laneDir, "turn-t1.txt"), t1.out || "");
    record("t1 corpus read @ big window", t1.ok, t1.why.slice(0, 160));
    record("S40 marker answered (t1, fixture alive)", MARK_RE(39).test(t1.out), `"${t1.out.trim().slice(0, 80)}"`);

    let t2 = await turn(recallS07, "t2");
    if (!MARK_RE(6).test(t2.out)) {
      console.log(`EVIDENCE [C] t2 first try not verbatim ("${t2.out.trim().slice(0, 60)}") — retrying once`);
      t2 = await turn(recallS07, "t2-retry");
    }
    console.log(`EVIDENCE [C] pre-fold S07 recall: "${t2.out.trim().slice(0, 80)}"${MARK_RE(6).test(t2.out) ? " ✓verbatim" : " ✗(fold-quality domain, Lane A)"}`);

    await setWindow(CC_WINDOW);
    mark3 = lineCount();
    let t3 = await turn("Reply with the single word DONE.", "t3", { expectContent: false });
    // One retry mirrors Lane R: the client's estimated-tokens overflow trigger
    // can wobble (measured 2026-11-15, same fixture).
    const rawFiber = reqMaxSoFar();
    const floor = Math.max(15_000, Math.round(rawFiber * 0.05));
    const foldCap = Math.round(rawFiber * 0.75);
    record("pre-fold wire baseline established", rawFiber > 50_000,
      `${rawFiber} bytes raw; post-fold bound [${floor}, ${foldCap}]`);
    let afterFold = reqMaxSince(mark3);
    if (!(t3.ok && afterFold > 0 && afterFold <= foldCap)) {
      console.log(`EVIDENCE [C] t3 first try red (ok=${t3.ok}, forwarded ${afterFold}B vs cap ${foldCap}) — retrying once`);
      mark3 = lineCount(); // the raw send above must not pollute the post-fold bound
      t3 = await turn("Reply with the single word DONE.", "t3-retry", { expectContent: false });
      afterFold = reqMaxSince(mark3);
    }
    fs.writeFileSync(path.join(laneDir, "turn-t3.txt"), t3.out || "");
    record("t3 completes", t3.ok, t3.why.slice(0, 160));
    const foldLog = logFirstMatch(biliLog, /acp-compress-obs\] shrink (\d+)%/);
    record("small window fired the fold before the steady turns", afterFold > 0 && afterFold <= foldCap,
      `${afterFold} bytes forwarded under small window vs raw ${rawFiber}${foldLog ? ` (log: shrink ${foldLog[1]}%)` : ""}`);

    // ---- the folded steady state: the session just KEEPS LIVING -------------
    // Tool-call turns on purpose: core-array ≠ wire count every turn — the
    // exact shape that broke the #7366 guard. No kills: this lane is about
    // compression-state stability, restart mechanics is Lane R.
    for (let k = 1; k <= STEADY_TURNS; k++) {
      const c = await turn(`First run the bash tool with command \`echo cc${k}\`. Then reply with the single word DONE.`, `c${k}`, { expectContent: false });
      record(`c${k}: steady turn ${k}/${STEADY_TURNS} completes after the fold`, c.ok, c.why.slice(0, 160));
    }

    // ---- the gate: post-fold aggregate cache hit rate -----------------------
    // usage lives in RESPONSE bodies: top-level `usage` on a non-stream JSON
    // answer, or the terminal `data:` chunk of an SSE stream (Lane R shape).
    const usageOf = (txt) => {
      const grab = (u) => (u
        ? { pt: u.prompt_tokens ?? 0,
            ct: u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? u.cache_read_input_tokens ?? 0 }
        : null);
      try { return grab(JSON.parse(txt)?.usage); } catch {}
      const lines = String(txt).split("\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]"));
      for (let i = lines.length - 1; i >= 0; i--) {
        let u; try { u = JSON.parse(lines[i].slice(5)).usage; } catch { continue; }
        const g = grab(u);
        if (g && g.pt > 0) return g;
      }
      return null;
    };
    const all = readJsonl(recOut);
    const respRecs = [];
    for (let i = 0; i < all.length; i++) {
      const l = all[i];
      if (l.tag !== "resp" || l.status !== 200) continue;
      const u = usageOf(String(l.body ?? ""));
      if (u) respRecs.push({ line: i, u });
    }
    const allUsages = respRecs.map((r) => r.u);
    // First post-fold resp = first 200-resp on disk after the t3 mark
    // (t3's own req/resp lines are appended after mark3 by construction).
    let foldIdx = respRecs.length;
    for (let i = 0; i < respRecs.length; i++) { if (respRecs[i].line >= mark3) { foldIdx = i; break; } }
    const postFoldUsages = allUsages.slice(foldIdx);
    // Per-turn hit% evidence across the WHOLE session (healthy = monotone
    // climb; a mid-session ~0 is the collapse signature).
    const pct = allUsages.map((u) => (u.pt > 0 ? `${Math.round((u.ct / u.pt) * 1000) / 10}%` : "n/a")).join("/");
    console.log(`EVIDENCE [C] per-turn cache hit% (all ${allUsages.length} requests; post-fold starts at #${foldIdx + 1}): ${pct || "<none>"}`);

    const pt = postFoldUsages.reduce((m, u) => m + u.pt, 0);
    const ct = postFoldUsages.reduce((m, u) => m + u.ct, 0);
    if (allUsages.length === 0) {
      // Upstream reports no usage details at all — environment fact, same
      // demotion as Lane R (unmeasurable ≠ failed).
      record("cache-hit evidence available (upstream reports no usage — evidence-only)", true,
        "no usage details on wire; not counted against the gate (upstream-dependent)");
    } else if (postFoldUsages.length === 0 || pt <= 0) {
      record("post-fold requests measurable", false,
        `usage exists (${allUsages.length} resp) but none usable after the fold (postFold=${postFoldUsages.length}, Σpt=${pt})`);
    } else {
      const ratio = ct / pt;
      record(`POST-FOLD cache hit ≥ ${Math.round(CACHE_RATIO * 100)}% (the gate)`, ratio >= CACHE_RATIO,
        `Σcached=${ct} ≈ ${Math.round(ratio * 100)}% of Σprompt=${pt} across ${postFoldUsages.length} post-fold requests (t3..c${STEADY_TURNS})`);
    }
  } catch (e) {
    record("lane driver", false, String(e).slice(0, 400));
  }

  const unknownTool = logUnknownTools(biliLog, 3);
  record("no unknown-tool loops", unknownTool.length === 0, unknownTool.join(" | "));
  try { process.kill(-rec.pid, "SIGKILL"); } catch {}
  await stopProxy();
}

async function main() {
  const skipList = (process.env.GATE_SKIP || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (skipList.includes("c")) {
    console.log("cache-lanes: skipped (GATE_SKIP=c)");
    process.exit(0);
  }
  try { await runLane(); } catch (e) {
    record("lane", false, String(e).slice(0, 400));
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\ncache-lanes: ${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
main();
