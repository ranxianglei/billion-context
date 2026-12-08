#!/usr/bin/env node
// Interactions E2E release lane (bili gate).
//
// The one wire check that exercises bili's Google Interactions support
// END TO END against a real local model: a synthetic Interactions client
// speaks to bili's Interactions lane (the SSE-egressPlane lane, PR #8401),
// bili serves it from its op-log (egress authority), and a small bridge
// translates Interactions -> OpenAI for an OpenAI-compatible model
// (sglang/vLLM). It is the "client -> bili" hop in:
//
//   interactions client --Interactions--> bili (Interactions lane)
//        --Interactions--> bridge --OpenAI--> recorder --> model
//
// What it proves (this is the review finding #7 coverage):
//   1. the Interactions LANE fires — a bare /v1beta/interactions request is
//      routed to prepareInteractions (egress-authority in bili.log), NOT
//      relayed verbatim as an "unrecognized path";
//   2. an end-to-end turn COMPLETES and the model answers (chain works);
//   3. bili's op-log records + serves the conversation (egress authority),
//      and kernel-side compression fires on a long session;
//   4. the model actually received the conversation as OpenAI wire (the
//      recorder sees the corpus), and no kernel transform failed.
//
// NOTE (current lane state, PR #8401): the wire-side reforge/fold is a
// rollout-gated follow-up, so bili forwards the client's original body and
// the model sees the full history via the bridge's chain. bili's OWN
// compression + op-log record/serve are still asserted (the egress-authority
// bootstrap and served-from-op-log lines). The t2 recall probe exercises the
// bridge chain end-to-end; it IS a hard gate (a red run blocks the release).
//
// Why a shim is needed: the protocol-detection gap (review finding #7 —
// /v1beta/interactions matches no protocol suffix) means a bare Interactions
// request is relayed verbatim. Until detection learns the wire, the client
// uses the `/bili/openai/<upstream>` prefix (declares the protocol + the
// upstream) plus an inert `messages: []` field to pass bili's #1284
// vendor-field gate.
//
// Not in the "P" host-CLI set — this lane drives a synthetic client, not a
// real host CLI, so it runs by default with no config beyond the model.
//
// Run standalone against a built checkout:
//   MODEL1_BASE_URL=http://127.0.0.1:8399 MODEL1_MODEL=qwen4-35b-a3b \
//   GATE_IT_CAND_DIR=/path/to/bili-official \
//   node scripts/gate/interactions-lanes.mjs
//
// Tunables (env): GATE_IT_CORPUS_TOKENS (20000), GATE_IT_WINDOW (16000, below
// the corpus so kernel-side compression fires), GATE_IT_TURN_TIMEOUT_MS,
// GATE_IT_TSX (tsx binary; default <repo>/node_modules/.bin/tsx),
// GATE_IT_BRIDGE (bridge script; default <repo>/scripts/interactions-bridge.ts).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  InteractionsClient,
  InteractionStatus,
  userStep,
} from "./interactions-client.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// The bridge + tsx live in the repo (src/ + node_modules), NOT next to this
// script when it runs from /gate-tools in the container. GATE_REPO (set by the
// gate entrypoint) points at the cloned+built repo; fall back to the relative
// location so the lane also works from a checkout's own scripts/gate/.
const REPO = process.env.GATE_REPO || resolve(HERE, "..", "..");

const TGZ = process.env.TGZ || "";
const WORKDIR = process.env.WORKDIR || process.env.GATE_IT_WORKDIR || mkdtempSync(join(tmpdir(), "bili-gate-it-"));
const MODEL_BASE = process.env.MODEL1_BASE_URL || process.env.GATE_IT_MODEL_BASE || "http://127.0.0.1:8399";
const MODEL = process.env.MODEL1_MODEL || "qwen4-35b-a3b";
const TURN_TIMEOUT_MS = Number(process.env.GATE_IT_TURN_TIMEOUT_MS || process.env.GATE_TURN_TIMEOUT_MS || 300000);
const CORPUS_TOKENS = Number(process.env.GATE_IT_CORPUS_TOKENS || 20000);
const WINDOW = Number(process.env.GATE_IT_WINDOW || 16000);
const TSX = process.env.GATE_IT_TSX || join(REPO, "node_modules", ".bin", "tsx");
const BRIDGE_SCRIPT = process.env.GATE_IT_BRIDGE || join(REPO, "scripts", "interactions-bridge.ts");
// Candidate = the built repo tree (needs dist/ + node_modules/.bin/tsx for the
// bridge). Lane E therefore exercises the repo tree, NOT the packed TGZ; TGZ
// packaging is covered by the P/R/W/C lanes, which install from the tarball.
const CAND_DIR = process.env.GATE_IT_CAND_DIR || "";

const SKIP = new Set((process.env.GATE_SKIP || process.env.GATE_SKIP_LANES || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean));
const laneWanted = !SKIP.has("e") && !SKIP.has("interactions");

// The whole point of the lane is that kernel-side compression FIRES, which
// requires the corpus to exceed the window; a mis-set pair would make the
// compression check fail with no explanation, so fail loudly instead (#7).
if (laneWanted && CORPUS_TOKENS <= WINDOW && !process.argv.includes("--selftest")) {
  console.error(`[interactions] GATE_IT_CORPUS_TOKENS (${CORPUS_TOKENS}) must exceed GATE_IT_WINDOW (${WINDOW}) or kernel-side compression can never fire — fix the config`);
  process.exit(2);
}

const LANE_DIR = join(WORKDIR, "interactions-lanes");
const XDG = join(LANE_DIR, "xdg");
const biliLog = join(XDG, "state", "billion-context", "bili.log");
const upstreamLog = join(LANE_DIR, "upstream.jsonl");

const results = [];
function record(name, pass, evidence) {
  results.push({ name, pass, evidence: String(evidence).slice(0, 2000) });
  const tag = pass ? "PASS" : "FAIL";
  console.log(`[${tag}] ${name}: ${String(evidence).slice(0, 300)}`);
}

function must(cmd, args, env = {}) {
  const r = spawnSync(cmd, args, { cwd: REPO, encoding: "utf8", timeout: 120000, env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}: ${(r.stderr || r.stdout || "").slice(-400)}`);
  return (r.stdout || "").trim();
}

function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => res(p)); });
  });
}

function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("BILI_") || k.startsWith("BILLION_CONTEXT_") || k.startsWith("ACP_") || k.startsWith("OPENCODE") || k.startsWith("ANTIGRAVITY") || k.startsWith("AGY_") || k.startsWith("GOOGLE") || k.startsWith("GEMINI") || k === "API_KEY" || k.endsWith("_API_KEY") || k === "TOKEN" || k.endsWith("_TOKEN") || k === "SECRET" || k.endsWith("_SECRET")) continue;
    env[k] = v;
  }
  env.NO_PROXY = "127.0.0.1,localhost";
  env.no_proxy = "127.0.0.1,localhost";
  return { ...env, ...extra };
}

function readLog() {
  try { return readFileSync(biliLog, "utf8"); } catch { return ""; }
}

// 12 unique markers spread through a ~CORPUS_TOKENS document, split into
// several history turns so preflight has multiple compressible ranges to fold
// (a single message cannot be folded down meaningfully — it IS the whole
// context). Markers stay in the text; the model sees them via the bridge.
function buildCorpus(tokens, turns = 6) {
  const markers = [];
  for (let i = 1; i <= 12; i++) markers.push(`GATE-MARK-S${String(i).padStart(2, "0")}`);
  const filler = "The relay ledger reconciles the cache span against the served window and records the egress authority for every turn. ";
  const targetChars = Math.max(2000, tokens * 4);
  let body = "";
  let mi = 0;
  while (body.length < targetChars) {
    body += filler;
    if (mi < markers.length && body.length > (mi + 1) * (targetChars / markers.length)) {
      body += `[${markers[mi]}] `;
      mi++;
    }
  }
  const chunkSize = Math.ceil(body.length / turns);
  const turnTexts = [];
  for (let i = 0, p = 0; i < body.length; i += chunkSize, p++) turnTexts.push(`[reference part ${p + 1}]\n${body.slice(i, i + chunkSize)}`);
  return { turns: turnTexts, markers };
}

function markerHits(text, markers) {
  return markers.filter((m) => text.includes(m));
}

async function waitForUrl(url, timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const r = await fetch(url); if (r.ok || r.status < 500) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function main() {
  if (!laneWanted) { console.log("[interactions] skipped (GATE_SKIP)"); return 0; }
  console.log(`[interactions] lane start: model=${MODEL} base=${MODEL_BASE} corpus=${CORPUS_TOKENS} window=${WINDOW}`);
  if (!existsSync(BRIDGE_SCRIPT)) throw new Error(`bridge script not found: ${BRIDGE_SCRIPT}`);

  mkdirSync(join(XDG, "config", "billion-context"), { recursive: true });
  mkdirSync(join(XDG, "state"), { recursive: true });
  mkdirSync(join(XDG, "cache"), { recursive: true });

  // ---- candidate: bili under test ----------------------------------------
  let biliDir;
  if (CAND_DIR) {
    biliDir = CAND_DIR;
    if (!existsSync(join(biliDir, "dist", "index.js"))) throw new Error(`GATE_IT_CAND_DIR has no dist/index.js: ${biliDir}`);
  } else if (TGZ && existsSync(TGZ)) {
    const prefix = join(LANE_DIR, "candidate");
    mkdirSync(prefix, { recursive: true });
    must("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--loglevel=error", TGZ]);
    biliDir = join(prefix, "node_modules", "billion-context");
    if (!existsSync(join(biliDir, "dist", "index.js"))) throw new Error(`installed package has no dist/index.js`);
  } else {
    throw new Error("no candidate: set TGZ=<tarball> or GATE_IT_CAND_DIR=<built dir>");
  }
  const biliEntry = join(biliDir, "dist", "index.js");

  const recPort = await freePort();
  const bridgePort = await freePort();
  const proxyPort = await freePort();
  const recUrl = `http://127.0.0.1:${recPort}`;
  const bridgeUrl = `http://127.0.0.1:${bridgePort}`;
  const biliBase = `http://127.0.0.1:${proxyPort}`;

  // ---- recorder (bridge <-> model) --------------------------------------
  const rec = spawn(process.execPath, [join(REPO, "scripts", "gate", "upstream-recorder.mjs")], {
    cwd: REPO,
    detached: true,
    stdio: "ignore",
    env: cleanEnv({ RECORDER_PORT: String(recPort), RECORDER_TARGET: MODEL_BASE, RECORDER_OUT: upstreamLog }),
  });
  rec.unref();

  // ---- bridge (Interactions <-> OpenAI), run from the repo via tsx --------
  const bridge = spawn(TSX, [BRIDGE_SCRIPT], {
    cwd: REPO,
    detached: true,
    stdio: "ignore",
    env: cleanEnv({
      BRIDGE_PORT: String(bridgePort),
      BRIDGE_UPSTREAM: recUrl,
      BRIDGE_MODEL: MODEL,
      BRIDGE_API_KEY: process.env.MODEL1_API_KEY || "",
      BRIDGE_SYSTEM: "You are a precise assistant. Answer using only the provided context.",
    }),
  });
  bridge.unref();

  // ---- bili proxy (Interactions lane) ------------------------------------
  // Mirror the verified synth-run config: the model's real window is large,
  // but preflight compression targets GATE_IT_WINDOW (below the corpus so the
  // fold fires), and an external summary provider (same local model) does the
  // fold. Without the summary provider the fold fails ("no usable summary").
  const biliCfg = {
    upstream: bridgeUrl,
    providers: {
      [bridgeUrl]: {
        models: { [MODEL]: { contextWindow: 262144, outputTokens: 4096 } },
        compress: { modelContextLimit: WINDOW, nudgeGrowthTokens: 2000 },
      },
      "summary-local": {
        baseUrl: MODEL_BASE,
        api: "openai",
        apiKeyEnv: "GATE_IT_SUMMARY_KEY",
        models: { [MODEL]: { contextWindow: 65536 } },
      },
    },
    compress: {
      preserveRecentTokens: 0,
      externalSummary: {
        enabled: true,
        targets: [`summary-local/${MODEL}`],
        budget: { totalTimeoutMs: 180000, targetTimeoutMs: 90000, maxSummaryBytes: 32768 },
      },
    },
    rollout: { features: { egressPlane: true } },
  };
  const cfgPath = join(XDG, "config", "billion-context", "billion-context.json");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(cfgPath, JSON.stringify(biliCfg, null, 2));

  const bili = spawn(process.execPath, [biliEntry, "start", "--host", "127.0.0.1", "--port", String(proxyPort), "--no-auto-update"], {
    cwd: LANE_DIR,
    detached: true,
    stdio: "ignore",
    env: cleanEnv({
      HOME: join(XDG, "home"),
      XDG_CONFIG_HOME: join(XDG, "config"),
      XDG_STATE_HOME: join(XDG, "state"),
      XDG_CACHE_HOME: join(XDG, "cache"),
      XDG_DATA_HOME: join(XDG, "data"),
      BILI_CONFIG_FILE: cfgPath,
      BILI_ROLLOUT_EGRESS_PLANE: "1",
      GATE_IT_SUMMARY_KEY: process.env.GATE_IT_SUMMARY_KEY || process.env.MODEL1_API_KEY || "gate-it-summary",
    }),
  });
  bili.unref();

  const cleanup = () => { for (const p of [bili, bridge, rec]) { try { if (p && p.pid) process.kill(-p.pid, "SIGTERM"); } catch { /* already gone */ } } };
  process.on("exit", cleanup);
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });

  if (!(await waitForUrl(`${biliBase}/__bili/health`, 40000))) throw new Error("bili proxy did not become healthy");
  if (!(await waitForUrl(`${bridgeUrl}/v1/models`, 20000))) throw new Error("bridge did not become healthy");
  console.log(`[interactions] bili=${biliBase} bridge=${bridgeUrl} recorder=${recUrl} up`);

  const SESSION = `it-lane-${Date.now()}`;
  const client = new InteractionsClient(`${biliBase}/bili/openai/${bridgeUrl}`, { headers: { "x-session-id": SESSION } });
  const shim = { messages: [] }; // inert #1284 vendor-field passthrough (see header)
  const { turns, markers } = buildCorpus(CORPUS_TOKENS);

  try {
    // ---- t1: corpus as prior context (initial_steps = history) + question --
    // The corpus goes in initial_steps so bili's preflight compression has real
    // history to fold (a single current-turn message is a degenerate range).
    // The model still sees the full corpus via the bridge (wire-side reforge is
    // not wired), so markers are echoed from the real text, not a summary.
    const t1 = await client.runTurn(
      {
        model: MODEL,
        initialSteps: turns.map(userStep),
        inputs: [userStep("The reference document parts above are prior context. Which GATE-MARK markers do they contain? List every marker id you can see, then answer in one word what color the sky is.")],
        extraFields: shim,
      },
      { signal: AbortSignal.timeout(TURN_TIMEOUT_MS) },
    );
    const t1Text = t1.reply || "";
    const t1Hits = markerHits(t1Text, markers);
    record("t1 completes + model answers", t1.status === InteractionStatus.COMPLETED && t1Text.length > 0, `status=${t1.status} replyLen=${t1Text.length}`);
    record("t1 markers echoed (>=8/12)", t1Hits.length >= 8, `${t1Hits.length}/12: ${t1Hits.join(",")}`);

    // ---- the lane fired (review finding #7) ------------------------------
    // The health probe (/__bili/health) is a recognized route, so it logs no
    // "unrecognized path" line; what must NOT happen is the interactions
    // request itself being relayed verbatim.
    let log = readLog();
    const laneFired = /egress-authority/i.test(log);
    const forwardedToInteractions = /forward POST[^\n]*interactions/.test(log);
    const interactionsVerbatim = /unrecognized path[^\n]*interactions/.test(log);
    record("Interactions lane fired (egress-authority, not verbatim)", laneFired && forwardedToInteractions && !interactionsVerbatim, `egress-authority=${laneFired} forward→interactions=${forwardedToInteractions} interactions-verbatim=${interactionsVerbatim}`);

    // ---- kernel-side compression fired on the long session ---------------
    const compressed = /preflight compressed|acp_summary|compressed \d+ range/.test(log);
    record("op-log compression fired (long session)", compressed, compressed ? "preflight compressed / acp_summary present" : "no compression line yet");

    // ---- the model really got the conversation (OpenAI wire) -------------
    let upRaw = "";
    try { upRaw = readFileSync(upstreamLog, "utf8"); } catch { /* not written yet */ }
    const upHasPost = /"method"\s*:\s*"POST"|POST \/v1\/chat\/completions/.test(upRaw) || upRaw.includes("chat/completions");
    const upMarkerHits = markerHits(upRaw, markers);
    record("recorder saw the conversation on OpenAI wire", upHasPost && upMarkerHits.length >= 8, `post=${upHasPost} markers=${upMarkerHits.length}/12`);

    // ---- t2: stateful continue (chain), then recall ----------------------
    const q2 = `Recall the reference document from earlier in this conversation. List the GATE-MARK marker ids it contained.`;
    const t2 = await client.runTurn(
      { model: MODEL, previousInteractionId: t1.interactionId, inputs: [userStep(q2)], extraFields: shim },
      { signal: AbortSignal.timeout(TURN_TIMEOUT_MS) },
    );
    const t2Text = t2.reply || "";
    const t2Hits = markerHits(t2Text, markers);
    record("t2 stateful continue completes", t2.status === InteractionStatus.COMPLETED && t2Text.length > 0, `status=${t2.status} replyLen=${t2Text.length}`);
    record("markers recalled on continue (hard gate)", t2Hits.length >= 8, `${t2Hits.length}/12: ${t2Hits.join(",")}`);

    // ---- re-read the log AFTER t2 so the serve/rejection checks below see
    // the continuation-era lines (the t1 read above cannot; review #3). -----
    log = readLog();

    // ---- the op-log actually SERVES the continuation (closes the loop) ----
    // egress-lane-io.ts:369 logs "N existing row(s) served from the op-log"
    // once turn 1 has recorded rows and turn 2 continues the session (#4).
    const served = /served from the op-log/i.test(log);
    record("op-log serves the continuation (served-from line)", served, served ? "served-from-op-log line present" : "no serve line yet");

    // ---- no egress-authority rejection (the reachable bypass canary) ------
    // prepare-interactions.ts is a pure converter with no "kernel transform
    // failed" degradation path, so that string can never appear on this lane
    // (review #3); the reachable failure of the egress-authority seam is a
    // rejection ("refusing to run on client bytes" / EgressAuthorityRejectError).
    const rejected = /refusing to run on client bytes|EgressAuthorityReject/i.test(log);
    record("no egress-authority rejection (op-log healthy)", !rejected, rejected ? "rejection present" : "clean");
  } finally {
    cleanup();
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`[interactions] summary: ${results.length - failed.length}/${results.length} checks passed`);
  for (const r of failed) console.log(`[interactions] FAILED: ${r.name}: ${r.evidence.slice(0, 300)}`);
  // Keep the workdir when the operator/gate gave us one (GATE_IT_WORKDIR /
  // WORKDIR, as the entrypoint does) OR on any failure — a red run of a
  // mandatory release lane must leave bili.log / upstream.jsonl / the generated
  // config behind for debugging, not delete them (review finding #1).
  const keepWorkdir = Boolean(process.env.GATE_IT_WORKDIR || process.env.WORKDIR) || failed.length > 0;
  if (keepWorkdir) console.log(`[interactions] workdir kept: ${LANE_DIR}`);
  else rmSync(LANE_DIR, { recursive: true, force: true });
  return failed.length ? 1 : 0;
}

// Offline selftest: corpus/marker bookkeeping only (no server, no model).
function selftest() {
  const { turns, markers } = buildCorpus(8000);
  const allText = turns.join("\n");
  const hits = markerHits(allText, markers);
  const ok = markers.length === 12 && hits.length === 12 && turns.length === 6 && allText.length > 2000;
  console.log(`[interactions-selftest] markers=${markers.length} embedded=${hits.length} turns=${turns.length} chars=${allText.length} ${ok ? "OK" : "FAIL"}`);
  return ok ? 0 : 1;
}

if (process.argv.includes("--selftest")) {
  process.exit(selftest());
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error("[interactions] lane error:", err && err.stack || err);
  process.exit(1);
});