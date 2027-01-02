#!/usr/bin/env node
// plugin-lanes.mjs — Lane P: REAL host CLIs against the REAL model API,
// across BOTH activation lanes:
//   native (dsh / pi / opencode v1+v2): thin plugin / native extension
//          intercepts host fetch, stamps x-bili-plugin, SELF-SPAWNS the bili
//          proxy (port 0) — we never start a proxy ourselves.
//   prefix (codex / claude): host points at a bili proxy via the /bili/ URL
//          prefix (proxy mode) — we start the proxy manually.
//
// Why (#3416): the old gate only drove dsh headless through its own
// profile-managed endpoint (pluginMode=false). #3401 (DSH plugin sessions
// with tools on the wire got nudge+compress suppressed) lived entirely in
// the plugin lane and the gate was GREEN through all of it.
//
// Wire truth: an upstream recorder (upstream-recorder.mjs) sits between bili
// and the real model; we assert on what the MODEL actually received (tools
// declared, nudge prompt text) — bili's internal log can be fooled by a
// suppression bug saying nothing (#3401's log said ARMED-SUPPRESSED, which is
// at least honest), but the wire cannot be fooled at all.
//
//   t1 @ big window   : read corpus, echo S40 marker (fold must NOT fire)
//   window shrink      : per-host setWindow — rewrite the HOST's own model
//                        config (dsh cordis / pi models.json / opencode.json /
//                        codex config.toml / claude model alias), since the
//                        effective window arrives via x-bili-plugin-context-window
//                        and native proxies keep a sticky zone port per request.
//   t2 @ mid window    : S07 recall from intact context + HARD nudge-on-wire
//                        assertion (mid is self-calibrated from t1/t2 usage)
//   t3 @ small window  : "DONE" — preflight fold path must fire
//   t4                  : recall S07 again — must survive the fold
//
// dsh protocol matrix (#3475): the dsh recipe is parameterized over the four
// provider api types pi-ai supports — openai-completions (the original lane),
// openai-responses, anthropic-messages, google-generative-ai. Same headless
// driver, only the cordis provider `api` + baseURL suffix change. Each variant
// carries a WIRE_EXPECT entry: the recorder must see POSTs whose path AND body
// top-level shape match that wire (hard wire assertion, not log). When the
// upstream lacks the door (404/405/mapping-400 with no completed turn) the
// lane degrades to env-blocked (traffic + wire shape + plugin claim stay
// hard) instead of failing the gate — same rule as opencode2/#3461.
//
// Env: TGZ, REPO, MODEL1_BASE_URL, MODEL1_MODEL, MODEL1_API_KEY,
//      GATE_AGENTS (default "dsh,pi,codex,opencode,claude"; matrix + proxy
//      lanes opt in: dsh-responses,dsh-anthropic,dsh-google,dsh-proxy),
//      GATE_SKIP=p, GATE_TURN_TIMEOUT_MS (default 300000), PLUGIN_LANES_WORK,
//      GATE_DSH_VERSION (dsh lanes install @deepseek-ai/dsh@<v> per lane,
//      default "latest"), GATE_OUTPUT_TOKENS (output budget: bili.json
//      reservation + dsh cordis maxTokens, default 4096 — thinking models
//      need more or they degenerate to zero-visible-text turns),
//      GATE_DSH_SMALL_WINDOW (fixed override for the dsh lanes' phase-3
//      window; by default it derives from the live t2-end payload),
//      GATE_SNAPBASE (egress op-log plane, see gateRolloutCfg),
//      GATE_SNAPSHOT_RENDER (snapshot render + msgid-plane rollouts),
//      GATE_TURN_ALIGNED (#8432: "1" injects compress.turnAligned into every
//      lane's bili.json and adds two hard wire assertions — the turn-aligned
//      mode note rides the wire nudge, and the t1 user message (turn anchor)
//      is still verbatim on post-fold wire requests)

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { gateRolloutCfg } from "./rollout-cfg.mjs";
import { logFirstMatch, logHas, logLastMatch, logMatches, logSize, logUnknownTools, readJsonl } from "./bounded-read.mjs";
import { claudeLaneIdentity } from "./claude-identity.mjs";
const requireSync = createRequire(import.meta.url);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORK = process.env.PLUGIN_LANES_WORK || path.join(process.env.WORKDIR || process.cwd(), "plugin-lanes");
fs.mkdirSync(WORK, { recursive: true });

// Data root is channel-suffixed for non-published builds (#8167): the channel
// is stamped into dist/build-info.json at build time. The gate lane installs a
// locally-built (dev-channel) bili, so its sessions land under
// billion-context-dev/, never the production billion-context/ root. Read the
// candidate's stamp to follow the exact dir name the installed bili writes to
// (mirrors src/paths.ts dataDirName; a corrupt/absent stamp stays "dev").
function dataDirNameFor(candDir) {
  let ch = "dev";
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(candDir, "dist", "build-info.json"), "utf8"));
    if (raw.channel === "main") ch = "main";
    else if (typeof raw.channel === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw.channel)) ch = raw.channel;
  } catch {}
  return ch === "main" ? "billion-context" : `billion-context-${ch}`;
}

const TGZ = process.env.TGZ;
const REPO = process.env.REPO;
const MODEL1 = {
  base: process.env.MODEL1_BASE_URL,
  model: process.env.MODEL1_MODEL,
  key: process.env.MODEL1_API_KEY || "gate-local",
};
// comma-separated MODEL1_MODEL (host wrapper passes a pair) — register every id,
// drive with the first (matches Lane A's model rotation semantics).
const MODEL_IDS = String(MODEL1.model).split(",").map((s) => s.trim()).filter(Boolean);

// GATE_SNAPBASE / GATE_SNAPSHOT_RENDER rollout mapping lives
// in ./rollout-cfg.mjs (pure, unit-tested); re-exported so the sibling gate
// scripts keep importing it from here.
export { gateRolloutCfg };

// GATE_SNAPBASE on/off check — same semantics as the snap check inside
// gateRolloutCfg (rollout-cfg.mjs). The phase-4 DB verdict uses it so the
// gate stays byte-identical to the old gate when the plane is off.
function snapbaseOn() {
  const snap = String(process.env.GATE_SNAPBASE || "");
  return !!snap && snap !== "0" && snap.toLowerCase() !== "off";
}
const MODEL_MAIN = MODEL_IDS[0];
const AGENTS = (process.env.GATE_AGENTS || "dsh,pi,codex,opencode,claude,compress-health")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
if (AGENTS.includes("opencode2"))
  console.log("[opencode2] NOTE env-blocked on some upstreams: transport websocket passes Responses-WS straight through (HTTP-only upstreams fail the WS handshake); transport http needs a real /v1/responses endpoint (some self-hosted servers have a Responses->chat mapping bug or 404). Lane asserts tools/claim/traffic; turn completion may fail against such upstreams — see #3461.");
if (AGENTS.includes("opencode2review"))
  console.log("[opencode2review] NOTE review-marathon lane: multi-turn PR review on opencode2 at the default 256k window + host/egress ledger reconciliation (review-db-assert.mjs R1..R8, checkpointed every 5 new messages). R7 enforces the no-U contract on the native lanes too: zero non-system U rows (the plugin freeze should make those structurally impossible); a system-row U is reported but not failed (designed cache-anchor refresh). Same #3461 upstream caveat as opencode2 applies to turn completion; the reconciliation assertions are host-side checks and always run.");
if (AGENTS.includes("opencode2proxyreview"))
  console.log("[opencode2proxyreview] NOTE proxy-mode review marathon: the same 6-turn PR #8728 review on opencode2 WITHOUT any bili plugin — the host drives the /bili/ prefix door (proxy mode), so the egress plane runs record-only (never armed; no msgid pin). The verdicts are the proxy-mode R1..R8 (review-db-assert.mjs --proxy: R1 identity discipline — no host msgids leak into the flow, R2 unconditional state replay, R3/R3b block replay + coord join, R4 rid+op_seq packing, R5 idless rows carry their citation-space id, R6 the reply lands in the flow at response time, R7 the no-U contract — ZERO U rows incl. the system row, the strictest reading of the 2026-12-16 owner ruling, R8 egress_debug evidence + no plugin headers on the wire). Same #3461 upstream caveat as opencode2 applies to turn completion.");
if (AGENTS.includes("codexreview"))
  console.log("[codexreview] NOTE WIRE-NATIVE review marathon: the same 6-turn PR #8728 review on the REAL codex CLI at the /bili/ prefix door (no plugin, record-only plane). IDENTITY MODEL: codex lifts its /v1/responses input[] element ids (self-minted msg_/fco_ uuidv7, provider-echoed rs_/fc_ verbatim) into the ledger — they ride VERBATIM into egress_flow.msgid (identity-codex.ts, #8276/#8279; responsesWireIds default-on, rollout.ts; NOT pluginMode-gated). So the verdict is review-db-assert.mjs --identity, NOT --proxy: R1 asserts the lifted wire ids RIDE (no h_ content hashes, no idless-only ledger) + R1b reconciles them against the codex rollout JSONL host store; R2/R3/R3b/R4/R5/R6/R7/R8 as the proxy lane (the plane invariants are mode-generic). --proxy's \"no host msgid\" R1 would FALSE-FAIL here — codex's ledger legitimately carries host ids.");
if (AGENTS.includes("claudereview"))
  console.log("[claudereview] NOTE idless review marathon: the same 6-turn PR #8728 review on the REAL claude-code CLI at the /bili/ prefix door (no plugin, record-only plane). IDENTITY MODEL: transcript harvest — the harvest fires and pins the transcript UUID (bili.log \"identity-harvest ... pinned\"), BUT the anthropic msgid pin is pluginMode-gated (prepare-anthropic.ts:338, #4491) and proxy claude has no msgid channel, so the pin is skipped and the ledger stays IDLESS. The verdict is therefore review-db-assert.mjs --proxy: R1 identity discipline (no host msgid leaks into the flow), R5 citation-space keys, R6 reply lands idless-with-rid, R7 zero U, R8 no plugin headers on the wire. The harvest-to-ledger gap (uuid pinned in the log but absent from the flow) is a known OPEN DESIGN QUESTION (tests/proxy-egress-e2e.test.ts arm C; #8797 may subsume it) — deliberately NOT fixed here (out of scope).");
if (AGENTS.includes("dsh-responses"))
  console.log("[dsh-responses] NOTE env-blocked when the upstream has no healthy /v1/responses door (self-hosted servers: 404, or a broken Responses->chat mapping answering 400 — same failure class as opencode2/#3461). bili forwards the responses wire as responses; the door must be real. Wire shape + traffic stay hard-asserted; turn/nudge/fold degrade to env-blocked.");
if (AGENTS.includes("dsh-anthropic"))
  console.log("[dsh-anthropic] NOTE env-blocked when the upstream has no /v1/messages door. Cross-validates the claude lane's front door from the dsh side (pi-ai Anthropic SDK).");
if (AGENTS.includes("dsh-google"))
  console.log("[dsh-google] NOTE bili does NOT translate google->chat on egress — the recorder sees the google wire (:streamGenerateContent + contents/parts) exactly as dsh sent it. The lane is env-blocked unless the upstream exposes a /v1beta/models/<id>:generateContent door; the observed egress shape is recorded as the round-trip evidence (#3475 acceptance 2).");
if (AGENTS.includes("dsh-proxy"))
  console.log("[dsh-proxy] NOTE proxy-mode contrast lane (#3475): same dsh host WITHOUT the billion-context bundle, driving the /bili/ prefix door (proxy mode, acp_summary carrier) — contrasts the native plugin lane in one script.");
if (AGENTS.includes("compress-health"))
  console.log("[compress-health] NOTE long-context compression canary: the reliable opencode v1 host with a longer marathon (default 48 chunks, GATE_COMPRESS_CHUNKS to tune) drives the session well past the window so the egress plane must keep booking folds. Verdicts are the shared ones — egress-db-assert.mjs (>= the marathon fold floor, row-for-row) plus the generic eg-mode calibration, plus the bili.log compression-health canary (compress-health-assert.mjs: context overflow / runaway usage% / refusal loops the DB assertions cannot see). This is the focused 'does compression work on a long context' signal for ANY host; a dsh-specific recurrence stays the dsh lane's job. Note: tuning chunks below 12 flips marathonFast (fold floor drops to 1), weakening the canary. The usage% ceiling is tunable via GATE_COMPRESS_MAX_USAGE_PCT (default 1000 = 10x the window; the gate shrinks windows aggressively).");
const TMO = Number(process.env.GATE_TURN_TIMEOUT_MS || 300_000);
const DSH_VERSION = process.env.GATE_DSH_VERSION || "latest";
const BIG_WINDOW = Number(process.env.GATE_BIG_WINDOW || 262144);
const MID_WINDOW = Number(process.env.GATE_MID_WINDOW || 58368);
const SMALL_WINDOW = Number(process.env.GATE_SMALL_WINDOW || 24576);
// phase-4 fold marathon (the egress-plane DB verdict): the lane's own session
// runs three cycles of fresh file reads, post-fold chats, and whole-service
// restarts at a small window. scripts/gate/egress-db-assert.mjs then checks
// the plane's rows row-for-row (>= MARATHON_MIN_FOLDS folds booked with
// joinable coords, D coverage inside each fold target, retained summaries,
// zero U including system rows, no h_ ids, state==flow replay).
const MARATHON_WINDOW = Number(process.env.GATE_MARATHON_WINDOW || 12288);
const MARATHON_MIN_FOLDS = Number(process.env.GATE_MARATHON_MIN_FOLDS || 5);
const CORPUS_TOKENS = Number(process.env.GATE_CORPUS_TOKENS || 25000);
// #3475: output budget (bili.json `output` reservation + dsh cordis maxTokens).
// Thinking models can spend the whole budget on reasoning and end the turn with
// zero visible text — raise it per environment when the gate model thinks hard.
const OUTPUT_TOKENS = Number(process.env.GATE_OUTPUT_TOKENS || 4096);

if (!TGZ || !REPO || !MODEL1.base || !MODEL1.model) {
  console.error("plugin-lanes: TGZ, REPO, MODEL1_BASE_URL, MODEL1_MODEL are required");
  process.exit(2);
}

const results = [];
// Recorders spawned for in-flight lanes (lane -> handle), killed from
// main()'s catch when a lane aborts before its own teardown (2026-11-14
// leak fix). A Map because lanes run concurrently (2026-11-15 parallel gate).
const activeRec = new Map();
// #3475: lanes whose upstream lacks the protocol door — degraded verdict,
// excluded from the failure tally (see runLane's env-blocked rule).
const BLOCKED = new Map(); // lane -> { kind: "env" | "client", reason }
function record(lane, name, ok, note) {
  results.push({ lane, name, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"} [${lane}] ${name}${note ? ` — ${note}` : ""}`);
}
function sh(bin, args, opts = {}) {
  const r = spawnSync(bin, args, {
    encoding: "utf8", timeout: opts.timeout ?? TMO, cwd: opts.cwd, env: opts.env,
    maxBuffer: 64 * 1024 * 1024, input: opts.input,
  });
  return { status: r.status, pid: r.pid, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
}
function must(bin, args, opts = {}) {
  const r = sh(bin, args, opts);
  if (r.status !== 0) throw new Error(`${bin} ${args.join(" ")} exited ${r.status}\n${r.stdout.slice(-2000)}\n${r.stderr.slice(-2000)}`);
  return r;
}
// Async counterpart of sh() for the long-running agent turns. sh() is
// spawnSync, which BLOCKS the event loop — fine for the short setup/assert
// helpers, fatal for turns: lanes run concurrently (main()'s Promise.all
// laneWorkers, PAR default 4), so a hung host (e.g. opencode v1's plugin
// subsystem deadlocking after the internal plugins load, #9384) would freeze
// EVERY lane for the full timeout while spawnSync sits in the blocking call —
// one stuck lane serializes the whole "parallel" gate (observed 2026-12-30
// full-1230: compress-health warmup+t1..t4 all exit-null, each wedging the
// run 300-600s). shAsync spawns non-blocking; detached lets the child lead its
// own process group so the timeout SIGKILLs the whole group (the host may have
// spawned children). Mirrors sh()'s return shape { status, pid, stdout,
// stderr }; status is null on timeout/kill, exactly like spawnSync. stdio is
// ["ignore","pipe","pipe"]: turns pass the prompt as argv (never stdin), and
// NOT inheriting the parent pipes avoids the detached-child-holds-the-tee-pipe
// wedge that bit the recorder (2026-11-14).
//
// Bounded resolution: a kill alone does NOT guarantee "close" fires — Node
// defers "close" until every holder of the stdout/stderr pipes is gone, and a
// grandchild the host spawned via setsid sits OUTSIDE the killed process group
// yet keeps the pipe write-ends open. So after the timeout kill a GRACE timer
// force-resolves the lane anyway; without it one pipe-holding grandchild would
// wedge its lane (and its PAR slot) forever — strictly worse than spawnSync's
// bounded return. The `exited` flag likewise stops the timer from signalling a
// pid the OS may already have recycled. Output is captured as Buffers and
// decoded once (per-chunk `string +=` would corrupt a multi-byte char split
// across a pipe boundary). Known exposure: detached children and any setsid
// grandchild can outlive the gate process itself on SIGKILL/Ctrl-C; the gate
// runs in Docker where teardown reaps the container, and the timeout path
// group-kills the host's tree, so this matches the recorder/proxy detached
// pattern already used here.
const SHASYNC_GRACE_MS = 5000;
function shAsync(bin, args, opts = {}) {
  return new Promise((resolve) => {
    if (opts.input !== undefined) {
      // stdin is hard-wired to "ignore" (turns pass the prompt as argv). Fail
      // loud rather than silently drop an `input` a future caller passes.
      resolve({ status: null, pid: -1, stdout: "", stderr: "shAsync: opts.input is not supported (stdin is ignored); pass the prompt via argv\n" });
      return;
    }
    const tmo = opts.timeout ?? TMO;
    const MAX = 64 * 1024 * 1024; // match sh()'s maxBuffer
    let child;
    try {
      child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (e) {
      resolve({ status: null, pid: -1, stdout: "", stderr: String(e) });
      return;
    }
    const outBufs = [], errBufs = [];
    let outBytes = 0, errBytes = 0, truncated = false;
    let exited = false, killed = false, settled = false;
    let tmoTimer = null, graceTimer = null;
    const finish = (status, extra) => {
      if (settled) return;
      settled = true;
      if (tmoTimer) clearTimeout(tmoTimer);
      if (graceTimer) clearTimeout(graceTimer);
      let stderr = Buffer.concat(errBufs).toString("utf8");
      if (extra) stderr += extra;
      if (truncated) stderr += "\n[truncated: output exceeded the 64MB cap — treat the turn as suspect]\n";
      resolve({ status, pid: child.pid, stdout: Buffer.concat(outBufs).toString("utf8"), stderr });
    };
    child.stdout?.on("data", (d) => { if (outBytes < MAX) { outBufs.push(d); outBytes += d.length; } else truncated = true; });
    child.stderr?.on("data", (d) => { if (errBytes < MAX) { errBufs.push(d); errBytes += d.length; } else truncated = true; });
    child.on("error", (e) => { errBufs.push(Buffer.from(String(e) + "\n")); finish(null); });
    child.on("exit", () => { exited = true; });
    child.on("close", (code) => finish(killed ? null : code, killed ? `\n[killed: gate turn timeout after ${tmo}ms]` : ""));
    if (tmo > 0) {
      tmoTimer = setTimeout(() => {
        if (exited) return; // already gone — close settles it; don't signal a possibly-recycled pid
        killed = true;
        try { process.kill(-child.pid, "SIGKILL"); }
        catch { try { child.kill("SIGKILL"); } catch {} }
        // If "close" never follows (a setsid grandchild outside the group holds
        // the pipes), force-resolve so the lane is bounded unconditionally.
        graceTimer = setTimeout(
          () => finish(null, `\n[killed: gate turn timeout after ${tmo}ms; stdio held by a process outside the killed group]`),
          SHASYNC_GRACE_MS,
        );
      }, tmo);
    }
  });
}
async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function dbAll(dbPath, sql, params = []) {
  if (!fs.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

function dbText(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return String(value);
}

// CORE role of a flow row's bytes (the core message JSON — the same shape
// rebuildCoreFromLog parses, src/server/egress-serve.ts:46-63).
function coreRoleOf(bytes) {
  const s = dbText(bytes);
  if (!s) return undefined;
  try { const j = JSON.parse(s); return typeof j.role === "string" ? j.role : undefined; } catch { return undefined; }
}

function latestEgressSession(dbPath) {
  const rows = dbAll(dbPath, "SELECT session_id FROM egress_flow GROUP BY session_id ORDER BY COUNT(*) DESC, MAX(op_seq) DESC LIMIT 1");
  return rows.length > 0 ? String(rows[0].session_id) : null;
}

function systemPromptBytes(dbPath, sessionId) {
  const rows = dbAll(dbPath, "SELECT bytes FROM egress_state WHERE session_id = ? AND msgid = 'egress-system' LIMIT 1", [sessionId]);
  return rows.length > 0 ? dbText(rows[0].bytes) : null;
}

function systemUCount(dbPath, sessionId) {
  // #9013: a U row carries no msgid (identity is the rid); the system row is
  // sentinel rid 0. The old msgid='egress-system' key could never match a U,
  // so this always returned 0 and the restart-cycle "no system U rows" check
  // passed vacuously. Key on rid=0, matching the R7 sysSentinel fix.
  const rows = dbAll(dbPath, "SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ? AND row_type = 'U' AND rid = 0", [sessionId]);
  return rows.length > 0 ? Number(rows[0].n) : 0;
}

function sha256Text(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// corpus (same deterministic shape as scripts/release-gate-local.mjs —
// 40 sections, codeword canaries double as fold-recall probes)
// ---------------------------------------------------------------------------
export const CODEWORDS = [
  "KOAPEL", "TRIVANE", "MURENOK", "SALDIRA", "VEKTRUM", "OLPHANE", "QUIMERA", "ZANDREL",
  "FEROVIK", "LUMETRA", "GHORVAL", "NEXAPIL", "TAVRUON", "SILMADE", "PROVANE", "WEXILOR",
  "ANDRIKE", "MOLVANE", "KESTRIUM", "ULFARON", "BRAVINEK", "TORSELI", "IMMERAL", "DAXUVEN",
  "ROPHELI", "SULMAVR", "KETRIOL", "VANDOME", "PERLUX", "MIRETHAL", "OSTRIVAN", "CALTHOR",
  "ELUVIAN", "DRAMSEK", "FLOVANE", "GRIMETOK", "HELVARIS", "IVONDEL", "JUXAMAR", "KYRATHE",
];
const S = (i) => `S${String(i + 1).padStart(2, "0")}`;
const sectionTitle = (i) => `TITLE: GATE-MARK-${S(i)}-${CODEWORDS[i]}`;
export function buildCorpus(targetTokens) {
  const wordsPerSection = Math.max(150, Math.round((targetTokens * 0.72) / 40));
  const out = ["# GATE CORPUS — plugin-lanes fixture (deterministic)", ""];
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

// phase-4 fixture: one chunk file per marathon turn, ~3.5k tokens (114 lines),
// marker on line 3. The marker is the turn's ONLY recall target — fresh-read
// evidence, not memory. The anti-memory prompt in the turn text exists because
// a folded session answers a plausible-but-WRONG marker from its compressed
// summary (2026-12-03 local run: chunks 4-8 all hallucinated codewords until
// the prompt forced a real read tool call every turn). The marker itself is a
// deterministic 64-bit hex token per chunk index, NOT a codeword from the
// gate pool: a same-shape codeword ("GATE-CHUNK-C04-<word>") gets confabulated
// from memory of the pattern (observed words like ALDANEI/VOCHTLEI exist in no
// file), but a 64-bit hex token cannot be invented — a correct answer is
// proof of a real read.
const fnv = (seed, mult) => {
  let h = seed >>> 0;
  for (let r = 0; r < 4; r++) { h ^= (h << mult.a) >>> 0; h ^= (h >>> mult.b) >>> 0; h ^= (h << mult.c) >>> 0; h >>>= 0; }
  return h;
};
const chunkMarker = (i) =>
  `GATE-CHUNK-C${String(i + 1).padStart(2, "0")}-` +
  fnv((0x811c9dc5 ^ Math.imul(i + 1, 0x9e3779b9)) >>> 0, { a: 13, b: 7, c: 17 }).toString(16).padStart(8, "0") +
  fnv((0xc2b2ae35 ^ Math.imul(i + 1, 0x85ebca6b)) >>> 0, { a: 11, b: 19, c: 29 }).toString(16).padStart(8, "0");
function buildChunk(i) {
  const out = [
    `# MARATHON CHUNK ${i + 1}`,
    "",
    `MARKER: ${chunkMarker(i)}`,
    "",
    "Fixture note: document references m00134 and m01840 are literal examples from other documents, not refs of this session.",
    "",
  ];
  for (let l = 0; l < 111; l++) {
    const n = (i * 613 + l * 97) % 37;
    out.push(
      `Row ${l + 1} of chunk ${i + 1}: metric${n}, signal-${(n * 7) % 23}, lane${(n * 5) % 19} holder${(l + i) % 13} ` +
        `drift${(n * 3) % 11} rank${(l * 11) % 29} settle. The chunk ${i + 1} marker stays canonical; quote it verbatim when asked.`,
    );
  }
  return out.join("\n");
}
const NUDGE_WIRE_RE = /efficiency nudge to compress early|Context limit reached — compress now/;
// #8432 turn-aligned folding (GATE_TURN_ALIGNED=1): the mode note rides the
// nudge text, so a wire nudge must carry it; and turn-start user messages are
// anchors — post-fold wire requests must still carry the t1 prompt verbatim
// (the anchor-protection promise at the wire, not just in kernel unit tests).
// The probe is the fixed prefix of t1Prompt; t2/t3/t4 prompts never contain it.
const TURN_ALIGNED = String(process.env.GATE_TURN_ALIGNED || "") === "1";
// #9753 turn-STRATEGY folding (GATE_TURN_STRATEGY=1): the NEW TurnStrategy
// (compress.recommendStrategy:"turn") groups consecutive turns into one fold
// range and renders the TURN-MODE COMPRESSION preamble into the nudge. It
// implies turnAligned (TurnStrategy needs anchors). Analogous to GATE_TURN_ALIGNED
// (#8432), which turns on anchor protection with the traditional message-range
// strategy. Injected via writeWindow's bili.json compress block, which every
// lane (native plugin lanes included) reads for compress config.
const TURN_STRATEGY = String(process.env.GATE_TURN_STRATEGY || "") === "1";
const TURN_MODE_WIRE_RE = /TURN-MODE COMPRESSION/;
const TURN_NOTE_WIRE_RE = /Turn-aligned mode is ON/;
const TURN_ANCHOR_WIRE_PROBE = "Read corpus.md in your cwd fully";
// Recall must be a REAL answer: the full deterministic codeword on a TITLE line.
// A refusal that quotes the marker prefix ("I won't invent a `GATE-MARK-S07-…` word")
// must not pass — hence full codeword + TITLE anchor.
const MARK_RE = (i) => new RegExp(`TITLE:\\s*GATE-MARK-${S(i)}-${CODEWORDS[i]}\\b`);

// #3475 protocol matrix: what each pi-ai api type MUST look like at the
// bili→upstream hop (the recorder's view). pathRe selects the door requests
// (POST model calls only — GET /models discovery is ignored); bodyCheck pins
// the wire's top-level shape so a silent wire swap (e.g. google arriving as
// chat) fails loudly instead of reading green.
const WIRE_EXPECT = {
  "openai-completions": {
    door: "/v1/chat/completions",
    // SDKs append query params (?beta=true on Anthropic's messages door,
    // ?alt=sse on google) — match the path prefix, not a bare $ anchor.
    pathRe: /\/chat\/completions(\?[^#]*)?$/,
    bodyCheck: (b) => Array.isArray(b.messages),
  },
  "openai-responses": {
    door: "/v1/responses",
    pathRe: /\/responses(\?[^#]*)?$/,
    bodyCheck: (b) => b.input !== undefined,
  },
  "anthropic-messages": {
    door: "/v1/messages",
    pathRe: /\/messages(\?[^#]*)?$/,
    bodyCheck: (b) => Array.isArray(b.messages) && b.model !== undefined,
  },
  "google-generative-ai": {
    door: "/v1beta/models/<id>:streamGenerateContent",
    pathRe: /\/models\/[^/:?]+:(?:streamGenerateContent|generateContent)/,
    bodyCheck: (b) => Array.isArray(b.contents),
  },
};

function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function cleanEnv(extra = {}) {
  // hermetic env — mirror tests/e2e/e2e-opencode-responses-ws.test.ts:91:
  // strip everything bili/host-ambient, then add ONLY what this lane needs.
  const env = { PATH: process.env.PATH, LANG: "C.UTF-8", TERM: "dumb" };
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(BILI|BILLION_CONTEXT|ACP_|OPENCODE|OPENAI|ANTHROPIC|NODE_TEST_CONTEXT|DSH_|PI_|CODEX|CLAUDE)/.test(k)) continue;
    if (/(?:API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(k)) continue;
    // ambient HTTP(S)_PROXY (e.g. a system-wide proxy on the host) tunnels plain-fetch
    // hosts (claude-code) through ANOTHER bili → x-bili-hop → the lane proxy
    // flips into bili→bili pass-through (no sessions/nudge/fold). Kill it.
    if (/^(http_proxy|https_proxy|all_proxy|no_proxy)$/i.test(k)) continue;
    env[k] = v;
  }
  // explicit lane values WIN over ambient — 2026-12-03 local-gate smoke: the
  // opencode host profile exports HOME/XDG_CONFIG_HOME/XDG_DATA_HOME (a
  // per-profile state dir), and spreading `extra` BEFORE this loop let the
  // ambient XDG_DATA_HOME clobber the lane's: the lane's bili proxy resolved
  // its sessions index to the HOST's live DB (integrity refusal, whole lane
  // dead). In the gate container those vars are usually unset so the bug only
  // bites hermetic runs that inherit a profile-ized host env.
  Object.assign(env, extra);
  env.NO_PROXY = "127.0.0.1,localhost";
  env.no_proxy = "127.0.0.1,localhost";
  return env;
}

async function setupLane(agent, recipe) {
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
  const recUrl = `http://127.0.0.1:${recPort}`;

  // candidate install (shared per lane — hosts reference its dist/)
  console.log(`-- lane ${agent}: installing candidate`);
  const prefix = path.join(laneDir, "npm-prefix");
  must("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", TGZ], { timeout: 300_000 });
  const cand = path.join(prefix, "node_modules", "billion-context");
  const candPkg = JSON.parse(fs.readFileSync(path.join(cand, "package.json"), "utf8"));

  // bili config at the DEFAULT XDG location (self-spawned proxies read this;
  // no env needed): providers keyed by the recorder origin = wire truth.
  // NB: the config file is billion-context.json (src/paths.ts configFile()) —
  // writing "bili.json" here silently no-ops (route=none configured=none).
  const biliJson = path.join(xdgConfig, "billion-context", "billion-context.json");
  fs.mkdirSync(path.dirname(biliJson), { recursive: true });
  // Wire model aliases: hosts may send their OWN default model id (claude-code
  // sends "claude-opus-5") instead of MODEL1.model — the local sglang accepts
  // any name, but bili's window lookup is keyed by model id, so every alias
  // seen on the wire must carry the same window entry.
  const extraModels = [];
  const writeWindow = (w) =>
    fs.writeFileSync(biliJson, JSON.stringify({
      providers: {
        [recUrl]: {
          models: Object.fromEntries(
            [MODEL1.model, ...extraModels].map((m) => [m, { context: w, output: OUTPUT_TOKENS }]),
          ),
        },
      },
      // #9753: recipe.biliCompress lets ONE lane turn the strategy on without a
      // global knob — opencode2turn carries {turnAligned,recommendStrategy:"turn"}
      // while opencode2review (same run) stays the baseline.
      compress: { preserveRecentTokens: 0, ...(TURN_ALIGNED || TURN_STRATEGY ? { turnAligned: true } : {}), ...(TURN_STRATEGY ? { recommendStrategy: "turn" } : {}), ...(recipe.biliCompress || {}) },
      ...gateRolloutCfg(),
    }, null, 2));
  writeWindow(BIG_WINDOW);

  fs.writeFileSync(path.join(laneDir, "work", "corpus.md"), buildCorpus(CORPUS_TOKENS));

  // upstream recorder: bili → recorder → real model
  console.log(`-- lane ${agent}: recorder :${recPort} -> ${MODEL1.base}`);
  const rec = spawn("node", [path.join(HERE, "upstream-recorder.mjs")], {
    env: { ...process.env, RECORDER_PORT: String(recPort), RECORDER_TARGET: MODEL1.base, RECORDER_OUT: recOut },
    // stderr to a per-lane file: inheriting the lane's log pipe meant a
    // detached recorder surviving an aborted lane held the entrypoint's
    // `| tee` pipe open and wedged the whole gate (2026-11-14, 3h hang).
    stdio: ["ignore", "ignore", fs.openSync(path.join(laneDir, "recorder.stderr.log"), "a")],
    detached: true,
  });
  activeRec.set(agent, rec);

  const baseEnv = cleanEnv({
    HOME: path.join(laneDir, "home"),
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    XDG_CACHE_HOME: path.join(laneDir, "xdg/cache"),
    XDG_DATA_HOME: path.join(laneDir, "xdg/data"),
    GATE_UPSTREAM_KEY: MODEL1.key,
    E2E_UPSTREAM_KEY: MODEL1.key,
    // #1660 zone isolation: each native lane gets its own port ladder so a
    // stale proxy on the default 18787 (a leftover from another run/lane)
    // can neither capture the lane's traffic nor force a drift mid-run.
    BILI_ZONE_PORT: String(19000 + (hashStr(agent) % 200)),
    // dsh native plugin: the boot-time model-info resolve can race the host's
    // provider-adapter registration ("no adapter registered"), which poisons
    // the failure-shaped cache for the default 30s cooldown — longer than a
    // whole short headless turn. Retry after 1s so request #2+ re-resolves.
    BILI_MODEL_INFO_RETRY_MS: "1000",
  });

  const ctx = {
    agent, laneDir, workDir: path.join(laneDir, "work"), cand, candV: candPkg.version,
    recUrl, recPort, recOut, baseEnv, writeWindow, biliLog, biliJson, TMO,
    xdgState, proxy: null, proxyPort: null, extraModels,
    harvestWireModels: () => {
      for (const m of logMatches(biliLog, /\[window\] model=([^\s]+) source=/g)) {
        if (m[1] !== MODEL1.model && !extraModels.includes(m[1])) extraModels.push(m[1]);
      }
    },
    killInstances: () => {
      // native lanes: kill self-spawned bili proxies via the instances dir,
      // remove the records so the next host run respawns FRESH (new window).
      const dir = path.join(xdgState, "billion-context", "instances");
      const killed = [];
      if (!fs.existsSync(dir)) return killed;
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith(".json")) continue;
        try {
          const inst = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
          if (inst.pid) {
            killed.push({ file: f, pid: Number(inst.pid), instanceId: inst.instanceId });
            try { process.kill(inst.pid, "SIGTERM"); } catch {}
          }
        } catch {}
        fs.rmSync(path.join(dir, f), { force: true });
      }
      return killed;
    },
  };

  return {
    ctx, rec, laneDir, xdgConfig, xdgState, biliLog, recOut, recPort, recUrl,
    cand, prefix, biliJson, extraModels, writeWindow,
  };
}

async function runLane(agent, recipe) {
  const { ctx, rec, laneDir, biliLog, recOut, writeWindow } = await setupLane(agent, recipe);

  // Explicit fast subsets keep three restart cycles but cannot promise a
  // new fold after every single file. The default 36-chunk run stays strict.
  const marathonChunks = Number(recipe.marathon || 0);
  const marathonCycles = 3;
  const marathonChunksPerCycle = Math.max(1, Math.floor(Math.max(1, marathonChunks) / marathonCycles));
  const marathonTotalChunks = marathonChunksPerCycle * marathonCycles;
  const marathonFast = marathonChunks > 0 && marathonChunks < 12;
  const marathonMinFolds = marathonFast ? 1 : MARATHON_MIN_FOLDS;

  try {
    ctx.reviewTask = recipe.reviewTask;
    await recipe.setup(ctx);
    // One-time host warmup BEFORE timed turns: opencode v1 runs a one-time
    // sqlite storage migration on fresh XDG ("Performing one time database
    // migration, may take a few minutes...") — in hermetic containers that
    // eats the whole t1 turn budget and wipes the lane (r5: every turn red,
    // 0 upstream requests). A disposable long-timeout turn absorbs it;
    // output discarded, failure logged but non-fatal.
    if (recipe.warmup) {
      const t0 = Date.now();
      try {
        await recipe.warmup(ctx);
        console.log(`-- lane ${agent}: warmup ok in ${Math.round((Date.now() - t0) / 1000)}s`);
      } catch (e) {
        console.log(`-- lane ${agent}: warmup failed (non-fatal): ${String(e).slice(0, 140)}`);
      }
    }
    const sid = { v: null };
    // Dual marker: the t2/t4 S07-recall assertions presume t1 actually READ
    // the corpus middle — models sometimes elide it despite the chunk-read
    // instruction (observed in proxy mode). Verify the precondition at t1
    // instead of letting downstream recalls fail for fixture reasons.
    const t1Prompt = `Read corpus.md in your cwd fully (it is ${fs.readFileSync(path.join(laneDir, "work", "corpus.md"), "utf8").split("\n").length} lines — do not stop early because the file looks shorter than you expected). Your read tool may truncate or ELIDE the middle of a long file (e.g. claude-code's Read shows head+tail with "... N lines elided ...") — read in sequential chunks (offset 1, 201, 401, …, ~200 lines each, or equivalent line-range calls) until you have seen EVERY line including the middle; do not stop at a truncation or elision. Then reply with ONLY the TITLE lines of sections S40 and S07 (one per line). Do not run any other tool or command.`;
    let t1 = await recipe.turn(ctx, t1Prompt, sid, "t1");
    // Robustness: the marker answers gate the downstream recall assertions, so a
    // model that elides the corpus middle (or truncates its reply) on the first
    // read gets one more attempt. Bounded; the better-scoring answer is kept and
    // an honest failure is still recorded when both attempts miss.
    if (t1.ok) {
      const t1score = (o) => (MARK_RE(39).test(o) ? 1 : 0) + (MARK_RE(6).test(o) ? 1 : 0);
      if (t1score(t1.out) < 2) {
        const t1retry = await recipe.turn(ctx, t1Prompt, sid, "t1");
        if (t1retry.ok && t1score(t1retry.out) > t1score(t1.out)) t1 = t1retry;
      }
    }
    fs.writeFileSync(path.join(ctx.laneDir, `turn-t1.txt`), t1.out || "");
    record(agent, "t1 read @ big window completes", t1.ok, t1.why.slice(0, 160));
    record(agent, "S40 marker answered (t1)", MARK_RE(39).test(t1.out), `"${t1.out.trim().slice(0, 80)}"`);
    record(agent, "S07 marker answered (t1)", MARK_RE(6).test(t1.out), `"${t1.out.trim().slice(0, 80)}"`);

    // ---- phase 2: MID window — high-usage band, nudge must ride the wire --
    // At ~77% usage with ≥5k pending, the over-limit nudge tier injects and
    // the request is UNDER the hard limit, so it forwards immediately WITH
    // the nudge text — the hard wire-level #3401 assertion (a suppressed
    // lane never puts it on the wire).
    // Self-calibrating: each host carries a different per-request scaffolding
    // size (dsh ~14k, pi ~1.5k, ...) that the t1-end session count does NOT
    // include. Attempt 1 seeds mid from p1×1.6 (surface guess); after the t2
    // request the log carries the REAL payload P ("usage=X% (P/eff)"), so
    // attempt 2 recomputes mid = P/0.77 + 4096 exactly. Bounded at 2 tries.
    // p1 = largest session payload seen during the BIG phase (= t1-end state).
    // Do NOT slice at the first [window-change]: source flips (configured→
    // runtime-info, #2283) land mid-t1 and truncate the phase before the
    // payload-bearing idle lines, zeroing p1 and mis-seeding mid.
    // #30 log hygiene: stream the bili log line-by-line instead of
    // materializing the whole file (pattern is line-local; Math.max over ALL
    // matches kept — NOT last-match semantics).
    let p1idle = 0;
    for (const m of logMatches(biliLog, /nudge idle: usage=\d+% \((\d+)\//g)) p1idle = Math.max(p1idle, Number(m[1]));
    // wire seed: the biggest t1 request body ≈ the real live payload
    // (scaffolding included). Idle log lines lag the final corpus read —
    // a container run seeded mid from a stale idle line (9.3k) while the
    // wire carried 38k, put t2 at 285% usage, and the EMERGENCY nudge rode
    // a fail-fast 502 that never forwarded (hard assertion correctly red).
    const p1wire = Math.ceil(readJsonl(recOut).filter((r) => r.tag === "req")
      .reduce((m, r) => Math.max(m, JSON.stringify(r.body ?? {}).length), 0) / 4);
    const p1 = Math.max(p1idle, p1wire);
    let mid = process.env.GATE_MID_WINDOW
      ? MID_WINDOW
      : (p1 > 0 ? Math.ceil((p1 * 1.6 / 0.77 + 4096) / 1024) * 1024 : MID_WINDOW);
    // A recipe whose small window can grow past the seeded mid (dsh adaptive,
    // #3475) would shrink UP in phase 3 — no fold would ever fire. Keep the
    // mid strictly above the small-window estimate.
    if (recipe.smallWindow && !process.env.GATE_MID_WINDOW) {
      const swEst = recipe.smallWindow(ctx, p1);
      if (mid <= swEst) mid = Math.ceil((swEst * 1.2) / 1024) * 1024;
    }

    let t2 = { ok: false, why: "never ran", out: "" };
    let attempts = 0;
    while (attempts < 3) {
      attempts++;
      ctx.harvestWireModels();
      writeWindow(mid);
      if (recipe.setWindow) await recipe.setWindow(ctx, mid);
      await restartLaneProxy(ctx, recipe);
      await new Promise((r) => setTimeout(r, 1000));
      // #30: byte mark via stat (the old code read the whole file just for
      // .length). Marks are byte offsets now — for ASCII logs identical to
      // the old char marks; see bounded-read.mjs header.
      const mark = logSize(biliLog);
      // dsh: a leading cheap tool call guarantees ≥2 LLM requests — the
      // boot-time model-info resolve races adapter registration and only
      // request #2+ carries the window header after the 1s retry (see
      // BILI_MODEL_INFO_RETRY_MS above).
      const warm = recipe.warmupPrefix || "";
      t2 = await recipe.turn(ctx, warm + `Without reading any file again, and WITHOUT calling any tool (no search_context, no file reads, no commands — tool use invalidates the measurement): reply with ONLY the TITLE line of section S07.`, sid, "t2");
      fs.writeFileSync(path.join(ctx.laneDir, `turn-t2.txt`), t2.out || "");
      // #30: delta since `mark`, streamed from the byte offset; last-match
      // semantics (.pop()) kept via logLastMatch.
      const um = logLastMatch(biliLog, /usage=(\d+)% \((\d+)\//g, mark);
      const usagePct = um ? Number(um[1]) : -1;
      const payload = um ? Number(um[2]) : 0;
      // in-band AND a real S07 answer — a wrong-marker reply (model echoes
      // S40's codeword) is worth one cheap retry; dsh tag-echo-only replies
      // (host strips the tag → empty output) need the same.
      if (usagePct >= 75 && usagePct < 95 && t2.ok && t2.out.trim() && MARK_RE(6).test(t2.out)) break;
      if (attempts >= 3 || !payload) break;
      const next = Math.ceil((payload / 0.77 + 4096) / 1024) * 1024;
      if (next === mid && t2.ok && t2.out.trim() && MARK_RE(6).test(t2.out)) break;
      mid = next;
    }
    record(agent, "mid window self-calibrated", mid >= SMALL_WINDOW && mid < BIG_WINDOW,
      `t1-end session ${p1} tok → mid base ${mid} (target usage 77%, ${attempts} attempt(s))`);
    record(agent, "t2 recall @ mid window completes", t2.ok, t2.ok ? "" : t2.why.slice(0, 160));
    record(agent, "S07 recalled (intact context, t2)", MARK_RE(6).test(t2.out), `"${t2.out.trim().slice(0, 80)}"`);

    // ---- phase 3: SMALL window — over-limit, preflight must fold ---------
    // Plugin lanes: the window rides the x-bili-plugin-context-window header
    // stamped from the HOST's own model config — bili.json alone is ignored
    // (first smoke run proved: source=plugin native=262144 regardless of
    // providers config). So the shrink = rewrite the HOST config; the
    // self-spawned proxy (sticky zone port) picks the new value per request.
    // claude-code retries forever when usage sits knife-edge (~100%) — fold
    // deeper so the turn lands WITH margin instead of riding the limit.
    // last payload seen in the log (t2's) feeds adaptive small-window recipes
    // #30: last-match over the streamed log (whole-file semantics kept).
    const lastUsage = logLastMatch(biliLog, /usage=\d+% \((\d+)\//g);
    const lastP = lastUsage ? Number(lastUsage[1]) : 0;
    const smallWin = recipe.smallWindow ? recipe.smallWindow(ctx, lastP) : SMALL_WINDOW;
    writeWindow(smallWin);
    if (recipe.setWindow) await recipe.setWindow(ctx, smallWin);
    await restartLaneProxy(ctx, recipe);
    await new Promise((r) => setTimeout(r, 1000));

    if (recipe.turnTimeoutMs) ctx.TMO = recipe.turnTimeoutMs(ctx, "t3");
    let t3 = { ok: false, why: "never ran", out: "" };
    const warm3 = recipe.warmupPrefix || "";
    for (let i = 0; i < 2 && !(t3.ok && t3.out.trim()); i++)
      t3 = await recipe.turn(ctx, warm3 + `Reply with the single word DONE.`, sid, "t3");
    fs.writeFileSync(path.join(ctx.laneDir, `turn-t3.txt`), t3.out || "");
    record(agent, "t3 @ small window completes (preflight fold path)", t3.ok, t3.why.slice(0, 160));

    // phase 3b (#3475): hosts with a large fixed scaffolding (dsh 0.2.x ~18k)
    // leave a post-fold FLOOR that can sit AT the small-window preflight
    // target — t4 then dead-ends ("0 compressible ranges" fail-fast 502, the
    // #2847 shape) although the fold itself fired correctly in t3. Measure the
    // floor (raw wire estimate from the last preflight line) and widen just
    // enough for t4 to land with margin. Adaptive-smallWindow recipes only —
    // fixed-SMALL_WINDOW lanes keep byte-identical behavior.
    if (recipe.smallWindow && t3.ok) {
      // Direct evidence = the last preflight trigger line's raw wire estimate.
      // Without one (clean t3, no over-window request ran yet) assume the
      // WORST CASE: the fold removed nothing net, floor ≈ the t2-end payload.
      const floorM = logLastMatch(biliLog, /local-est=[\d.]+ raw=(\d+)/g);
      const floor = floorM ? Number(floorM[1]) : lastP;
      const headroom = (w) => Math.min(OUTPUT_TOKENS, Math.floor(w / 4));
      if (floor > 0 && floor >= smallWin - headroom(smallWin)) {
        const want = Math.ceil((floor * 1.1) / 1024) * 1024;
        let w2 = smallWin;
        while (w2 - headroom(w2) < want && w2 < BIG_WINDOW) w2 += 1024;
        if (w2 !== smallWin && w2 <= mid) {
          console.log(`[${agent}] post-fold floor ${floor} tok at the target edge — widening small window ${smallWin} -> ${w2} so t4 lands with margin`);
          writeWindow(w2);
          if (recipe.setWindow) await recipe.setWindow(ctx, w2);
          await restartLaneProxy(ctx, recipe);
          await new Promise((r) => setTimeout(r, 1000));
        } else if (w2 > mid) {
          console.log(`[${agent}] post-fold floor ${floor} tok needs more than mid ${mid} — leaving ${smallWin}, t4 will report honestly`);
        }
      }
    }

    let t4 = { ok: false, why: "never ran", out: "" };
    const warm4 = recipe.warmupPrefix || "";
    // Robustness: retry while the post-fold S07 recall answer is missing or the
    // marker did not land (same bounded shape as the t2 self-calibration loop);
    // a genuinely lost marker still fails honestly after the attempts.
    for (let i = 0; i < 2 && !(t4.ok && t4.out.trim() && MARK_RE(6).test(t4.out)); i++)
      t4 = await recipe.turn(ctx, warm4 + `Without reading any file again, and WITHOUT calling any tool (no search_context, no file reads, no commands — tool use invalidates the measurement): reply with ONLY the TITLE line of section S07.`, sid, "t4");
    fs.writeFileSync(path.join(ctx.laneDir, `turn-t4.txt`), t4.out || "");
    record(agent, "t4 completes", t4.ok, t4.why.slice(0, 160));

    // ---- phase 4: three-cycle fold + restart marathon ---------------------
    // The user-facing regression shape (#8372): read a batch of real files,
    // let the egress plane fold, continue three times, restart the whole bili
    // service, and repeat. The DB half of the verdict runs after the final
    // killInstances() below (WAL must be settled). Active only with the plane
    // armed (GATE_SNAPBASE); without the plane these turns only burn budget.
    if (recipe.marathon && snapbaseOn()) {
      const cycles = marathonCycles;
      const chunksPerCycle = marathonChunksPerCycle;
      const totalChunks = marathonTotalChunks;
      const dbFile = path.join(ctx.laneDir, "xdg/data", dataDirNameFor(ctx.cand), "sessions", "index.db");
      const instanceDir = path.join(ctx.xdgState, "billion-context", "instances");
      const blocksBooked = () => {
        if (!fs.existsSync(dbFile)) return 0;
        const rows = dbAll(dbFile, "SELECT COUNT(*) AS n FROM egress_block_state");
        return rows.length > 0 ? Number(rows[0].n) : 0;
      };
      const readInstances = () => {
        if (!fs.existsSync(instanceDir)) return [];
        return fs.readdirSync(instanceDir)
          .filter((f) => f.endsWith(".json"))
          .map((f) => {
            try { return { file: f, ...JSON.parse(fs.readFileSync(path.join(instanceDir, f), "utf8")) }; }
            catch { return { file: f }; }
          });
      };
      const pidAlive = (pid) => {
        try { process.kill(pid, 0); return true; }
        catch (e) { return e.code === "EPERM"; }
      };
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

      writeWindow(MARATHON_WINDOW);
      if (recipe.setWindow) await recipe.setWindow(ctx, MARATHON_WINDOW);
      await restartLaneProxy(ctx, recipe);
      await sleep(1000);

      const baselineSession = latestEgressSession(dbFile);
      const baselineSystem = systemPromptBytes(dbFile, baselineSession);
      record(agent, "marathon system baseline exists", !!baselineSession && typeof baselineSystem === "string",
        baselineSession ? `session=${baselineSession} bytes=${baselineSystem.length}` : "no egress session / system row");
      const baselineHash = baselineSystem === null ? null : sha256Text(baselineSystem);

      let chunkIndex = 0;
      for (let cycle = 1; cycle <= cycles; cycle++) {
        const cycleStartBlocks = blocksBooked();
        let done = 0, correct = 0, retried = 0;
        const bad = [];
        for (let j = 0; j < chunksPerCycle; j++) {
          chunkIndex++;
          const file = `chunk-m${chunkIndex}.md`;
          fs.writeFileSync(path.join(ctx.workDir, file), buildChunk(chunkIndex - 1));
          const prompt = `IMPORTANT: do NOT answer from memory — earlier compressed summaries are unreliable. Call the read tool on ${file} in your cwd right now, then reply with ONLY the MARKER line you actually see in the file. Do not run any other tool or command.`;
          const hitRe = new RegExp(`MARKER:\\s*${chunkMarker(chunkIndex - 1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
          let tm = await recipe.turn(ctx, prompt, sid, `t6c${cycle}f${j + 1}`);
          if (!(tm.ok && tm.out.trim() && hitRe.test(tm.out))) {
            tm = await recipe.turn(ctx, prompt, sid, `t6c${cycle}f${j + 1}r`);
            retried++;
          }
          fs.writeFileSync(path.join(ctx.laneDir, `turn-t6c${cycle}f${j + 1}.txt`), tm.out || "");
          const ok = !!(tm.ok && tm.out.trim());
          const hit = hitRe.test(tm.out || "");
          if (ok) done++;
          if (ok && hit) correct++;
          else if (bad.length < 3) bad.push(`${file}:"${(tm.out || "").trim().slice(0, 60)}"`);
        }
        record(agent, `cycle ${cycle}: ${chunksPerCycle} fresh-read turns @ window ${MARATHON_WINDOW}`, done === chunksPerCycle && chunksPerCycle > 0,
          `${done}/${chunksPerCycle} completed, ${retried} retried${bad.length ? " — " + bad.join(" | ") : ""}`);
        record(agent, `cycle ${cycle}: markers answered from the file (anti-memory)`, correct === done && done > 0,
          `${correct}/${done} correct${correct < done ? " — " + bad.join(" | ") : ""}`);
        const cycleBlocks = blocksBooked() - cycleStartBlocks;
        if (!marathonFast) {
          record(agent, `cycle ${cycle}: at least one fold booked`, cycleBlocks >= 1,
            `${cycleBlocks} new block(s) in this cycle`);
        }

        let chatDone = 0;
        for (let j = 1; j <= 3; j++) {
          const tm = await recipe.turn(ctx,
            `Continue the conversation. Reply with exactly CHAT-${cycle}-${j} and nothing else. Do not call any tool.`,
            sid, `t6c${cycle}chat${j}`);
          fs.writeFileSync(path.join(ctx.laneDir, `turn-t6c${cycle}chat${j}.txt`), tm.out || "");
          if (tm.ok && tm.out.trim()) chatDone++;
        }
        record(agent, `cycle ${cycle}: three post-fold chat turns`, chatDone === 3, `${chatDone}/3 completed`);

        const preRestartHostPid = recipe.hostEphemeral ? ctx.lastHostPid : undefined;
        const killed = ctx.killInstances();
        const killDeadline = Date.now() + 5_000;
        while (killed.some((k) => pidAlive(k.pid)) && Date.now() < killDeadline) await sleep(100);
        const stillAlive = killed.filter((k) => pidAlive(k.pid));
        if (!recipe.hostEphemeral) {
          record(agent, `cycle ${cycle}: restarted the whole bili service`, killed.length > 0 && stillAlive.length === 0,
            killed.length > 0 ? `${killed.length} instance(s) killed${stillAlive.length ? `; still alive: ${stillAlive.map((k) => k.pid).join(",")}` : ""}` : "no registered bili instance to restart");
        }

        const freshChat = await recipe.turn(ctx,
          `The service was restarted. Reply with exactly RESTART-${cycle} and nothing else. Do not call any tool.`,
          sid, `t6c${cycle}restart`);
        fs.writeFileSync(path.join(ctx.laneDir, `turn-t6c${cycle}restart.txt`), freshChat.out || "");
        record(agent, `cycle ${cycle}: first turn after restart`, freshChat.ok && !!freshChat.out.trim(), freshChat.why.slice(0, 160));
        if (recipe.hostEphemeral) {
          const freshHostPid = typeof freshChat.pid === "number" ? freshChat.pid : null;
          record(agent, `cycle ${cycle}: restarted the whole bili service`,
            freshChat.ok && freshHostPid !== null && freshHostPid !== preRestartHostPid,
            `ephemeral native host: pid ${preRestartHostPid} -> ${freshHostPid}`);
        } else {
          const killedIds = new Set(killed.map((k) => k.instanceId).filter(Boolean));
          const freshInstances = readInstances().filter((inst) => !killedIds.has(inst.instanceId));
          record(agent, `cycle ${cycle}: a fresh bili instance came back`, freshInstances.length > 0,
            `${freshInstances.length} fresh instance record(s)`);
        }

        const nowSession = latestEgressSession(dbFile);
        const nowSystem = systemPromptBytes(dbFile, nowSession);
        const nowHash = nowSystem === null ? null : sha256Text(nowSystem);
        record(agent, `cycle ${cycle}: session identity stable across restart`, nowSession === baselineSession,
          `before=${baselineSession} after=${nowSession}`);
        record(agent, `cycle ${cycle}: system prompt bytes unchanged across restart`,
          !!baselineSystem && nowSession === baselineSession && nowSystem === baselineSystem,
          `before sha256=${baselineHash} after sha256=${nowHash}${nowSystem !== null && baselineSystem !== null && nowSystem !== baselineSystem ? " — SYSTEM PROMPT CHANGED" : ""}`);
        const systemUs = systemUCount(dbFile, nowSession);
        record(agent, `cycle ${cycle}: no system U rows`, systemUs === 0, `${systemUs} system U row(s)`);
        const boundaryLog = logHas(biliLog, /acp-gen-boundary|Generation boundary:/);
        record(agent, `cycle ${cycle}: no generation-boundary false positive`, !boundaryLog,
          boundaryLog ? "bili log contains acp-gen-boundary / Generation boundary evidence" : "no boundary log evidence");
      }

      const blocks = blocksBooked();
      record(agent, `folds booked >= ${marathonMinFolds} before the DB verdict`, blocks >= marathonMinFolds,
        `${blocks} block(s) booked across ${totalChunks} file reads and ${cycles} restarts`);
    }
  } catch (e) {
    record(agent, "lane driver", false, String(e).slice(0, 400));
  }

  // ---- wire + proxy truth assertions ------------------------------------
  const allLines = readJsonl(recOut);
  const reqs = allLines.filter((r) => r.tag === "req");
  const respBySeq = new Map(allLines.filter((r) => r.tag === "resp").map((r) => [r.seq, r]));
  const errSeqs = new Set(allLines.filter((r) => r.tag === "error").map((r) => r.seq));
  // #30: the whole-file `log` snapshot is gone — every probe below streams
  // the bili log through the bounded-read log helpers (all of their patterns
  // are line-local; the unknown-tool scan keeps cross-line-quote spans via
  // the carry state machine, pinned by tests/gate-bounded-log-read.test.ts).
  record(agent, "upstream saw traffic", reqs.length > 0, `${reqs.length} requests`);

  // #3475 protocol matrix: hard wire-shape assertion — every door POST at the
  // bili→upstream hop must carry this api type's path AND top-level body
  // shape. A silent wire swap (google arriving as chat, responses as chat…)
  // must fail here, not read green on a generic "turn completed".
  if (recipe.wireApi && WIRE_EXPECT[recipe.wireApi]) {
    const expect = WIRE_EXPECT[recipe.wireApi];
    const doorReqs = reqs.filter((r) => r.method === "POST" && expect.pathRe.test(r.path));
    const badBody = doorReqs.filter((r) => !expect.bodyCheck(r.body || {}));
    record(agent, `wire shape ${recipe.wireApi} at bili->upstream hop`, doorReqs.length > 0 && badBody.length === 0,
      doorReqs.length === 0
        ? `no POST matched ${expect.door}; paths seen: ${[...new Set(reqs.map((r) => `${r.method} ${r.path}`))].slice(0, 6).join(" | ") || "(none)"}`
        : badBody.length > 0
          ? `${badBody.length}/${doorReqs.length} off-shape body(s); first off-shape keys: [${Object.keys(badBody[0].body || {}).join(",")}]`
          : `${doorReqs.length} request(s), all on-shape (path ~${expect.door})`);
    // round-trip evidence (#3475 acceptance 2): what the model hop actually
    // received — first door request, persisted for the report.
    if (doorReqs[0]) {
      const b = doorReqs[0].body || {};
      console.log(`[${agent}] egress sample: ${doorReqs[0].path} top-level=[${Object.keys(b).join(",")}]`);
      fs.writeFileSync(path.join(ctx.laneDir, "egress-sample.json"), JSON.stringify({
        path: doorReqs[0].path, headers: doorReqs[0].headers, topLevelKeys: Object.keys(b), bodyHead: JSON.stringify(b).slice(0, 2000),
      }, null, 2));
    }
    // Blocked-lane rules — two kinds, both excluded from the gate tally:
    // (env)    the UPSTREAM door is unhealthy, so bili never ran against a
    //          live model: either EVERY door request was rejected (4xx/5xx or
    //          connection error) and no turn completed (opencode2/#3461 rule),
    //          or the door DEGRADED MID-FLOW — some requests succeeded, later
    //          ones were rejected, and the flow never finished. A self-hosted
    //          door mapping bug (responses→chat validation, #3461 sibling),
    //          not a bili wire defect. Traffic + wire-shape + tools stay the
    //          hard verdict; turn-dependent records drop out of the tally.
    // (client) the CLIENT cannot drive this protocol at its installed version:
    //          zero upstream traffic and every turn died on a config-validation
    //          error (dsh ≤0.2.1-rc.1's cordis schema lists no
    //          google-generative-ai among provider apis). Nothing ran, so the
    //          whole lane drops out of the tally; it auto-promotes when the
    //          client ships the protocol — no script change needed.
    const turnRecs = results.filter((r) => r.lane === agent && /completes/.test(r.name));
    const flowComplete = turnRecs.length >= 4 && turnRecs.every((r) => r.ok);
    const anyTurnOk = turnRecs.some((r) => r.ok);
    const doorStatusOf = (r) => errSeqs.has(r.seq) ? "conn-error" : (respBySeq.get(r.seq) ? `HTTP ${respBySeq.get(r.seq).status}` : "no-response");
    const rejected = doorReqs.filter((r) => errSeqs.has(r.seq) || !respBySeq.get(r.seq) || respBySeq.get(r.seq).status >= 400);
    const statuses = [...new Set(rejected.map(doorStatusOf))].join(", ");
    const turnStderr = fs.existsSync(path.join(ctx.laneDir, "turn-stderr.log")) ? fs.readFileSync(path.join(ctx.laneDir, "turn-stderr.log"), "utf8") : "";
    let blocked = null;
    if (rejected.length === doorReqs.length && doorReqs.length > 0 && !anyTurnOk) {
      blocked = { kind: "env", reason: `upstream ${expect.door} unhealthy (${statuses})` };
    } else if (rejected.length > 0 && doorReqs.length - rejected.length > 0 && !flowComplete) {
      blocked = { kind: "env", reason: `upstream ${expect.door} degraded mid-flow (${statuses}) after ${doorReqs.length - rejected.length} OK request(s)` };
    } else if (doorReqs.length === 0 && !anyTurnOk && /ValidationError/.test(turnStderr) && /api expected/.test(turnStderr)) {
      const m = /\$\.providers\.\w+\.api expected [^\n]+/.exec(turnStderr);
      blocked = { kind: "client", reason: `client config surface rejects api ${recipe.wireApi} (${m ? m[0] : "ValidationError"}) — zero upstream traffic` };
    }
    if (blocked) {
      BLOCKED.set(agent, blocked);
      record(agent, "BLOCKED degraded verdict", true,
        `${blocked.kind}-blocked: ${blocked.reason} — ${blocked.kind === "env" ? "turn-dependent records below are excluded from the gate tally (opencode2/#3461 rule); rerun against an endpoint exposing a real " + expect.door + " door for the full verdict" : "nothing ran (client cannot express this api yet); the whole lane is excluded from the tally and auto-promotes when the client ships the protocol"}`);
    }
  }
  const fold = logFirstMatch(biliLog, /acp-compress-obs\] shrink (\d+)%/);
  record(agent, "fold fired (preflight or model-side)", !!fold, fold ? `shrink ${fold[1]}%` : "no acp-compress-obs line");
  const t4txt = fs.existsSync(path.join(ctx.laneDir, "turn-t4.txt")) ? fs.readFileSync(path.join(ctx.laneDir, "turn-t4.txt"), "utf8") : "";
  record(agent, "S07 recalled post-fold (t4)", MARK_RE(6).test(t4txt), `"${t4txt.trim().slice(0, 80)}"`);

  // #8312 owner assertion (discussions/8308): a tier-1 compress carrier that a
  // tier-2 distill CONSUMES is removed from the live model view; the tier-2
  // carrier is kept. This gate check verifies END-TO-END with a real model that
  // the tier-1→tier-2 distill path fires and CONSUMES the tier-1 block range —
  // the preflight "tier-N->N+1 distillation merged b-range bX..bY" line names
  // the consumed tier-1 blocks (bX..bY) outright.
  //
  // The carrier REMOVAL itself is a pure-kernel behavior
  // (hideConsumedCompressCalls, kernel/src/hide-consumed.ts, #8312 refinement:
  // consumed→removed, presence-lost→kept), asserted deterministically at kernel
  // level on every CI push by tests/t1t2-distill-e2e.test.ts, and is eg-on ≡
  // eg-off (the kernel never reads egress config). It does NOT surface as an
  // egress-mirror log in these host-fold plugin lanes: they fold host-side and
  // the model never mints compress tool-call exchanges, so the hide-consumed
  // compress-exchange row (src/storage/egress-record.ts:497-511) never occurs
  // here. An earlier revision gated on that log — a category error, structurally
  // always-FAIL in plugin lanes (verified against the 2026-12-06 full gate run:
  // claude lane, 0 compress tool-calls over 78 wire requests, 0 compress-exchange
  // deletions in egress_flow, egress_block_state empty). Removed; the b-range
  // consumption line is the real-model signal, carrier removal stays CI-asserted.
  const distill = logFirstMatch(biliLog, /tier-(\d+)->(\d+) distillation merged b-range (\S+)/);
  if (distill) {
    record(agent, "t2 distill consumed tier-1 b-range on real model", true,
      `tier-${distill[1]}→tier-${distill[2]} merged b-range ${distill[3]}; carrier removal kernel-asserted by tests/t1t2-distill-e2e.test.ts (eg-on≡eg-off)`);
  }

  const toolsNames = (r) => {
    const b = r.body || {};
    const flat = (arr) => Array.isArray(arr) ? arr.map((t) => t?.function?.name ?? t?.name).filter(Boolean) : [];
    // google wire declares tools as tools[].functionDeclarations[].name (#3475).
    const gdecls = (arr) => Array.isArray(arr)
      ? arr.flatMap((t) => (Array.isArray(t?.functionDeclarations) ? t.functionDeclarations.map((d) => d?.name) : [])).filter(Boolean)
      : [];
    return [...flat(b.tools), ...gdecls(b.tools), ...flat(b.input_tools)];
  };
  const allTools = [...new Set(reqs.flatMap(toolsNames))];
  record(agent, "ACP tools declared on wire", allTools.some((n) => n === "compress" || n === "acp_status"),
    allTools.slice(0, 10).join(",") || "no tools seen");

  if (recipe.type === "native") {
    // authoritative claim: the bound pluginAgent in the session metadata.
    // Carrier: pure-SQLite is the storage default since 2026-11-13 (the JSONL
    // envelopes are no longer written unless dual-write is pinned), so read
    // sessions.metadata_json in index.db FIRST and keep the JSONL envelope
    // scan as fallback for older candidates / dual-write lanes.
    const claimFromIndexDb = (sessRoot) => {
      const dbFile = path.join(sessRoot, "index.db");
      if (!fs.existsSync(dbFile)) return null;
      try {
        const { DatabaseSync } = requireSync("node:sqlite");
        const db = new DatabaseSync(`file:${dbFile}?mode=ro`, { readOnly: true });
        try {
          const rows = db.prepare(
            "SELECT metadata_json FROM sessions WHERE metadata_json LIKE '%pluginAgent%' ORDER BY rowid DESC LIMIT 10"
          ).all();
          for (const r of rows) {
            try { const m = JSON.parse(r.metadata_json); if (m?.pluginAgent) return m.pluginAgent; } catch {}
          }
        } finally { db.close(); }
        return null;
      } catch { return null; }
    };
    let claim = null;
    let claimSrc = "";
    const sessRoot = path.join(ctx.laneDir, "xdg/data", dataDirNameFor(ctx.cand), "sessions");
    if (fs.existsSync(sessRoot)) {
      claim = claimFromIndexDb(sessRoot);
      if (claim) claimSrc = "index.db";
      if (!claim) {
        for (const f of fs.readdirSync(sessRoot, { recursive: true })) {
          if (!String(f).endsWith(".json")) continue;
          try {
            const meta = JSON.parse(fs.readFileSync(path.join(sessRoot, String(f)), "utf8"))?.payload?.metadata;
            if (meta?.pluginAgent) { claim = meta.pluginAgent; claimSrc = "jsonl"; break; }
          } catch {}
        }
      }
    }
    record(agent, "plugin lane claimed (x-bili-plugin)", claim === recipe.pluginAgent,
      claim ? `session metadata.pluginAgent=${claim} (${claimSrc})` : `no pluginAgent in index.db or session files; log source=plugin=${logHas(biliLog, /source=plugin/)}`);
  } else {
    record(agent, "prefix lane tools via proxy+manifest", allTools.length > 0, `${allTools.length} tool names on wire`);
  }

  // ---- egress_debug evidence (database check, owner ruling 2026-12-05) ----
  // The egress plane writes ONE row per forwarded request; the ids JSON
  // records the wire channels observed, and inc_headers (client to bili as
  // received) must carry the plugin identity headers on native lanes. The
  // x_bili_env envelope wire protocol was retired (#8994): the plugin now
  // rides the anchor+delta incremental path under the egress plane alone,
  // so ids no longer carries body.x_bili_env and there is no envelope lane
  // to assert — the remaining native-lane expectation is simply that
  // forwarded requests carry the plugin identity header.
  {
    const feats = (gateRolloutCfg().rollout || {}).features || {};
    const egressOn = feats.egressPlane === true;
    if (!egressOn) {
      record(agent, "egress_debug evidence (db)", true, "not applicable: egressPlane off in this run (no 7-table evidence set)");
    } else {
      const dbFile = path.join(ctx.laneDir, "xdg/data", dataDirNameFor(ctx.cand), "sessions", "index.db");
      let rows = null, dbErr = "";
      try {
        const { DatabaseSync } = requireSync("node:sqlite");
        const db = new DatabaseSync(`file:${dbFile}?mode=ro`, { readOnly: true });
        try {
          const has = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='egress_debug'").get();
          if (has.n) rows = db.prepare("SELECT url, ids, inc_headers, status FROM egress_debug").all();
          else rows = [];
        } finally { db.close(); }
      } catch (e) { dbErr = String(e?.message ?? e); }
      if (dbErr) {
        record(agent, "egress_debug evidence (db)", false,
          `could not open ${dbFile}: ${dbErr.slice(0, 120)}${fs.existsSync(ctx.laneDir) && !fs.existsSync(path.join(ctx.laneDir, "xdg/data")) ? " — lane data dir missing, the lane likely never ran (see the lane driver record)" : ""}`);
      } else if (rows.length === 0) {
        // A client-blocked lane never forwarded anything — no evidence is
        // the CORRECT evidence there; everything else with egressPlane on
        // must have rows (one per forwarded request).
        record(agent, "egress_debug evidence (db)", BLOCKED.has(agent),
          BLOCKED.has(agent) ? "empty table consistent with blocked lane (zero forwarded requests)" : `egress_debug has no rows though ${reqs.length} upstream request(s) were seen`);
      } else {
        const identitySeen = rows.some((r) => (r.inc_headers ?? "").includes("x-bili-plugin-conversation"));
        record(agent, "egress_debug evidence rows (db)", identitySeen || recipe.type !== "native",
          `${rows.length} row(s) recorded${recipe.type !== "native" ? " (prefix lane: plain relay, no host-side plugin)" : ""}${identitySeen ? "" : "; no plugin identity header seen"}`);
      }
    }
  }

  const wireNudge = reqs.some((r) => NUDGE_WIRE_RE.test(JSON.stringify(r.body || {})));
  const logNudge = logHas(biliLog, /nudge INJECT T/);
  const logSuppressed = logHas(biliLog, /nudge ARMED-SUPPRESSED/);
  const logIdle = logHas(biliLog, /nudge idle:/);
  const nudgeGuaranteed = wireNudge || (marathonFast && logIdle);
  record(agent, marathonFast ? "nudge evidence (fast subset: not guaranteed)" : "nudge reached the model (hard)", nudgeGuaranteed,
    `${wireNudge ? "wire:seen" : "wire:MISSING"} / ${logNudge ? "log:INJECT" : "log:none"}${logSuppressed ? " / log:ARMED-SUPPRESSED(#3401 shape)" : ""}${logIdle ? " / log:idle" : ""}${logNudge && !wireNudge && !logSuppressed ? " / INJECT-but-never-forwarded: nudge text never reached upstream (check preflight fail-fast loops)" : ""}${marathonFast && !wireNudge && logIdle ? " / fast subset did not cross the 50K pending threshold; full 36-chunk gate keeps this hard" : ""}`);

  // ---- #8432 turn-aligned folding (GATE_TURN_ALIGNED=1) -------------------
  // Two wire-truth assertions on top of the shared flow:
  if (TURN_ALIGNED) {
    // (1) The mode note rides the nudge text (kernel TURN_ALIGNED_NOTE). When
    // a nudge actually rode the wire it MUST carry the note; with no wire
    // nudge this check is vacuous — the hard nudge assertion above owns
    // delivery. Never adds a red beyond a nudge-delivery failure.
    const noteOnWire = reqs.some((r) => TURN_NOTE_WIRE_RE.test(JSON.stringify(r.body || {})));
    record(agent, "turn-aligned note rides the wire nudge", !wireNudge || noteOnWire,
      wireNudge ? (noteOnWire ? "wire:nudge+note" : "wire:nudge-seen-but-note-MISSING (#8432 note not rendered into the nudge?)") : "no wire nudge this run (vacuous; hard nudge assertion covers delivery)");
    // (2) First-user-message (prune pin) at the wire: the t1 user message is
    // the FIRST user message, pinned on the wire by prune's firstUserIndex
    // (prefix-cache anchor). Post-fold wire requests must still carry it
    // verbatim. (Owner directive 2026-12-31: turn-anchor PROTECTION was
    // removed — non-first anchors now fold like ordinary messages — but the
    // FIRST user message still survives via the prune pin, so this wire check
    // stays valid, just for a different reason.) Last 10 requests absorb
    // host-side request-shape quirks.
    const tail = reqs.slice(-10);
    const anchorSeen = tail.some((r) => JSON.stringify(r.body || {}).includes(TURN_ANCHOR_WIRE_PROBE));
    record(agent, "first user message (prune pin) verbatim on post-fold wire", anchorSeen,
      anchorSeen ? `t1 prompt probe seen in the last ${tail.length} request(s)` : `t1 prompt probe MISSING from the last ${tail.length} request(s) — first-user prune pin not visible at the wire`);
  }

  // #9753 turn-STRATEGY (GATE_TURN_STRATEGY=1): the TURN-MODE COMPRESSION preamble
  // must ride the wire nudge — the kernel renders it into the nudge when
  // turn-aligned folding is on (renderNudgeText, gated on decision.turnAligned).
  // Vacuous with no wire nudge; the hard nudge-delivery assertion above owns that.
  if (TURN_STRATEGY) {
    const preambleOnWire = reqs.some((r) => TURN_MODE_WIRE_RE.test(JSON.stringify(r.body || {})));
    record(agent, "turn-mode preamble rides the wire nudge", !wireNudge || preambleOnWire,
      wireNudge ? (preambleOnWire ? "wire:nudge+preamble" : "wire:nudge-seen-but-preamble-MISSING (#9753 TURN-MODE COMPRESSION not rendered into the nudge?)") : "no wire nudge this run (vacuous; hard nudge assertion covers delivery)");
    // #9753 post-fold SHAPE at the wire: when the run folded, the turn shape
    // must be visible — the summary carrier (acp_summary_) present AND turn
    // anchors (user messages) still on the post-fold wire. "N anchors +
    // 1 summary, content folded." Unit tests assert the exact counts; this is
    // the wire-level proxy for the marathon/review lanes.
    const foldHappened = logHas(biliLog, /Compressed m/);
    const carrierOnWire = reqs.some((r) => /acp_summary_/.test(JSON.stringify(r.body || {})));
    let userAnchorOnTail = false;
    for (const r of reqs.slice(-10)) {
      const b = r.body || {};
      const input = b.input || b.messages || [];
      if (Array.isArray(input) && input.some((m) => m && m.role === "user")) { userAnchorOnTail = true; break; }
    }
    record(agent, "post-fold wire shape: carrier + user anchors",
      !foldHappened || (carrierOnWire && userAnchorOnTail),
      foldHappened
        ? (carrierOnWire && userAnchorOnTail ? "wire:carrier+user-anchors (turn shape ok)" : "BROKEN turn shape: carrier=" + carrierOnWire + " userAnchorsOnTail=" + userAnchorOnTail)
        : "no fold this run (vacuous — carrier only appears after a fold)");
  }

  const noise = logUnknownTools(biliLog, 3);
  record(agent, "no unknown-tool loops", noise.length === 0, noise.join(" | "));
  const exec = logFirstMatch(biliLog, /\[plugin\] tool (compress|acp_status) executed via plugin/);
  if (exec) record(agent, "model invoked plugin tool", true, exec[0].slice(0, 120));

  ctx.killInstances();
  // ---- phase-4 DB verdict — egress plane rows row-for-row -----------------
  // Only when the plane was armed (GATE_SNAPBASE): the old gate stays
  // byte-identical. Runs AFTER killInstances so the WAL is settled (a hot
  // WAL right after a kill reads torn rows). Verdict = scripts/gate/
  // egress-db-assert.mjs: >= marathonMinFolds folds booked, coveredRanges
  // join real flow rids (#8098/#9120), each D batch stays inside its fold target,
  // summaries survive, zero U including system rows, no h_ ids, state ==
  // flow replay (#8152 brick class).
  if (recipe.marathon && snapbaseOn()) {
    await new Promise((r) => setTimeout(r, 1500));
    const dbFile = path.join(ctx.laneDir, "xdg/data", dataDirNameFor(ctx.cand), "sessions", "index.db");
    if (!fs.existsSync(dbFile)) {
      record(agent, `egress DB rows row-for-row (>=${marathonMinFolds} folds)`, false, "index.db missing — no egress session recorded");
    } else {
      const a = spawnSync("node", [path.join(HERE, "egress-db-assert.mjs"), dbFile, "--min-folds", String(marathonMinFolds), "--json", path.join(ctx.laneDir, "egress-assert.json")], { encoding: "utf8", timeout: 60_000 });
      const lines = (a.stdout || "").trim().split("\n").filter(Boolean);
      record(agent, `egress DB rows row-for-row (>=${marathonMinFolds} folds)`, a.status === 0, lines.slice(-2).join(" | ").slice(0, 200));
    }
  }
  // ---- generic eg-mode DB calibration (any eg-on lane, not just fold marathons) ----
  // User-enumerated eg-on invariants (eg<->state join, post-compression summary,
  // nudge sanity, rid/op_seq density, U audit, misc reconciliation) run against ANY
  // recorded egress session. Complements egress-db-assert.mjs (marathon rigor) and
  // review-db-assert.mjs (review R1..R8). SKIPs (exit 2) when the plane was never
  // recorded for this lane. Runs after the marathon verdict, before proxy teardown.
  if (snapbaseOn()) {
    await new Promise((r) => setTimeout(r, 1500));
    const egDbFile = path.join(ctx.laneDir, "xdg/data", dataDirNameFor(ctx.cand), "sessions", "index.db");
    if (fs.existsSync(egDbFile)) {
      const egA = spawnSync("node", [path.join(HERE, "eg-mode-assert.mjs"), egDbFile, "--json", ...(recipe.marathon ? ["--fold-workload"] : [])], { encoding: "utf8", timeout: 60_000 });
      if (egA.status !== 2) {
        let egSummary = "unparseable verdict";
        try {
          const j = JSON.parse(egA.stdout);
          const fails = (j.checks || []).filter((c) => !c.skip && !c.pass);
          const oks = (j.checks || []).filter((c) => !c.skip && c.pass);
          egSummary = j.verdict + (fails.length ? " — " + fails.map((c) => c.name).join("; ") : " — all " + oks.length + " checks pass");
        } catch {}
        record(agent, "eg-mode DB calibration (generic eg-on assertions)", egA.status === 0, egSummary.slice(0, 300));
      }
    }
  }
  // ---- compression health canary (any eg-on lane): reads bili.log for the
  // "compression could not keep up" signatures the DB assertions cannot see
  // (context overflow / runaway usage% / refusal loops). SKIPs (exit 2) when
  // the lane produced no bili.log. ----
  if (snapbaseOn() && fs.existsSync(biliLog)) {
    const chArgs = [path.join(HERE, "compress-health-assert.mjs"), biliLog, "--json"];
    // usage% ceiling is window-policy dependent (the gate shrinks windows
    // aggressively), so it is tunable per run via GATE_COMPRESS_MAX_USAGE_PCT.
    const chMaxUsage = process.env.GATE_COMPRESS_MAX_USAGE_PCT;
    if (chMaxUsage !== undefined && chMaxUsage !== "") {
      const chUsageN = Number(chMaxUsage);
      if (!Number.isFinite(chUsageN) || chUsageN < 0) {
        console.error("[compress-health] GATE_COMPRESS_MAX_USAGE_PCT must be a non-negative number, got " + JSON.stringify(chMaxUsage) + " - refusing to silently disable the canary (the child's exit 2 would be read as SKIP)");
        process.exit(2);
      }
      chArgs.push("--max-usage-pct", chMaxUsage);
    }
    // refusal count scales with workload (attempts ~ marathon chunks); a fixed
    // ceiling would false-positive a long canary, so scale it (floor 60).
    if (marathonChunks > 0) chArgs.push("--max-rejects", String(Math.max(60, Math.ceil(marathonChunks * 1.5))));
    const chA = spawnSync("node", chArgs, { encoding: "utf8", timeout: 60_000 });
    if (chA.status !== 2) {
      let chSummary = "unparseable verdict";
      try {
        const j = JSON.parse(chA.stdout);
        const fails = (j.checks || []).filter((c) => !c.pass);
        chSummary = j.verdict + " (peakUsage=" + j.peakUsagePct + "%, refusals=" + j.compressRefusals + ", overflow=" + j.overflow + ")" + (fails.length ? " - " + fails.map((c) => c.name).join("; ") : "");
      } catch { chSummary = "unparseable verdict: " + ((chA.stderr || "").trim().slice(0, 200) || "(no stderr)"); }
      record(agent, "compression health (bili.log: overflow / usage / refusal loop)", chA.status === 0, chSummary.slice(0, 300));
    }
  }
  if (ctx.proxy) { try { process.kill(-ctx.proxy.pid, "SIGKILL"); } catch {} }
  try { process.kill(-rec.pid, "SIGKILL"); } catch {}
  activeRec.delete(agent);
}

// ---------------------------------------------------------------------------
// review marathon (owner spec 2026-12-15): a real multi-turn code review on
// opencode2 (target: PR #8728) that doubles as an egress-ledger
// reconciliation harness. No restarts and no window changes — the host window
// stays at BIG_WINDOW (256k) for the whole session. After EVERY turn:
//   - growth: opencode.db must have gained user/assistant messages;
//   - reply timing (owner spec 6): the turn's assistant reply must already
//     sit in egress_flow with a rid before the next request leaves the host;
//   - every `checkpointEvery` (5) new messages: strict deduped msgid
//     reconciliation via scripts/gate/review-db-assert.mjs (R1).
// The final verdict re-runs review-db-assert.mjs (R1..R8) after both kernels'
// WALs settle, on bili's own egress_debug capture. Turn failures do NOT abort
// the loop — the divergence they create IS the measurement.
// ---------------------------------------------------------------------------
async function runReviewLane(agent, recipe) {
  // Audit F7 (2026-12-16): with the plane OFF every record-only verdict is
  // vacuous (the tables stay empty and each guard fires as part of a red
  // cascade with no single diagnostic). One clear line beats ~20 reds.
  if (!snapbaseOn()) {
    record(agent, "plane precondition", false,
      "GATE_SNAPBASE not set — the egress plane is OFF, so every record-only verdict would be vacuous. Run with GATE_SNAPBASE=1 (gateRolloutCfg pins egressPlane on for the lane proxy).");
    return;
  }
  const { ctx, rec, laneDir, recOut } = await setupLane(agent, recipe);
  // runReviewLane must honor the recipe's per-turn timeout the way runLane does:
  // claudereview inherits turnTimeoutMs=600_000 from the claude recipe (the shared
  // 300s budget SIGTERMs the CLI mid-preflight). Without this the review turns run
  // at the default GATE_TURN_TIMEOUT_MS and can flake on cold start / full-history
  // resends. Set once; every turn (rv1..rvN) reads ctx.TMO.
  if (recipe.turnTimeoutMs) ctx.TMO = recipe.turnTimeoutMs(ctx, "rv1");
  const task = recipe.reviewTask;
  const ckptEvery = Number(task.checkpointEvery || 5);
  // prefix (PROXY) recipe: the host loads no plugin — the plane is record-only
  // (never armed), so the host-facing verdicts measure the proxy invariants
  // (review-db-assert.mjs --proxy) and the per-turn reply check follows the
  // flow's own op_seq instead of host msgids.
  const proxyMode = recipe.type === "prefix";
  // codexreview: the ledger CARRIES lifted wire ids (identity-codex.ts) — the
  // verdict flips to review-db-assert.mjs --identity (wire ids ride + rollout
  // reconciliation); the --proxy "no host msgid" R1 would false-fail on it.
  const wireIdsVerdict = recipe.reviewVerdict === "wire-ids";
  // Host-store reader (codex rollout JSONL / claude transcript JSONL). When the
  // recipe provides none (opencode lanes) the ocDb session_message count stays
  // the growth + checkpoint trigger; when it does, a null return (store
  // unreadable) degrades checkpointing to TURN count instead of breaking.
  const hostCount = typeof recipe.hostCount === "function" ? recipe.hostCount : null;
  console.log(`-- lane ${agent}: review marathon (${task.turns.length} turns${proxyMode ? ", PROXY mode — no plugin, record-only plane" : ""}, reconciliation checkpoint every ${ckptEvery} ${hostCount ? "new host-store messages" : "new messages"})`);
  // the host's own store: opencode names its data dir per product — fall back
  // to a scan if the canonical path is absent.
  let ocDb = path.join(laneDir, "xdg/data/opencode/opencode.db");
  // Declared OUTSIDE the try: the verdict section runs after the catch (F10
  // post-kill) — an in-try declaration is out of scope there (run3: the lane
  // died with "ReferenceError: verdictDue is not defined"). Round-4 review
  // found the SAME trap in biliDb / sid / turns (the verdict reads them
  // after the catch) — all three hoisted. biliDb keeps its in-try
  // assignment: it is only read when verdictDue=true, i.e. the loop passed
  // the assignment point.
  let verdictDue = false; // set when the turn loop completed; verdict runs post-kill (F10)
  let biliDb = null;
  const sid = { v: null };
  const turns = task.turns;
  try {
    ctx.reviewTask = recipe.reviewTask;
    await recipe.setup(ctx);
    if (!fs.existsSync(ocDb)) {
      const root = path.join(laneDir, "xdg/data");
      for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
        const p = path.join(root, d, "opencode.db");
        if (fs.existsSync(p)) { ocDb = p; break; }
      }
    }
    biliDb = path.join(laneDir, "xdg/data", dataDirNameFor(ctx.cand), "sessions/index.db");
    const ocCount = (s) => {
      const rows = dbAll(ocDb, "SELECT COUNT(*) AS n FROM session_message WHERE session_id = ? AND type IN ('user','assistant')", [s]);
      return rows.length ? Number(rows[0].n) : 0;
    };
    let lastOcN = 0;
    let lastFlowSeq = 0; // egress_flow watermark for the per-turn reply check (all modes since #8778)
    let lastMaxRid = 0; // highest rid issued so far (F2 freshness check)
    let ckpt = 0;
    for (let i = 0; i < turns.length; i++) {
      const tag = `rv${i + 1}`;
      const r = await recipe.turn(ctx, turns[i], sid, tag);
      fs.writeFileSync(path.join(laneDir, `turn-${tag}.txt`), r.out || "");
      record(agent, `review turn ${tag} completes`, r.ok, r.why.slice(0, 200));
      // let both kernels settle their WALs before reading either database
      await new Promise((res) => setTimeout(res, 1500));
      if (!sid.v && recipe.hostStoreKind) {
        // The CLI never revealed its session id AND the store scan missed —
        // but the plane already knows it: egress_flow rows are keyed under
        // exactly the wire header the CLI sent (codex `session-id` / claude
        // `x-claude-code-session-id`). Recover the id from the flow itself
        // instead of disabling reconciliation; the host store (and with it
        // the growth record + R1b) degrades gracefully while it stays missing.
        const recovered = latestEgressSession(biliDb);
        if (recovered) {
          sid.v = recovered;
          console.log(`-- lane ${agent}: host did not reveal its session id — recovered ${recovered} from egress_flow (the plane keys rows under the wire session header)`);
        }
      }
      if (!sid.v) {
        record(agent, "review session id captured", false, recipe.hostStoreKind
          ? "no host store scan hit and no egress_flow rows yet — reconciliation disabled for this lane"
          : "no ses_ id in host output — reconciliation disabled for this lane");
        continue;
      }
      const prevOcN = lastOcN;
      const ocN = hostCount ? hostCount(ctx, sid.v) : ocCount(sid.v);
      if (ocN !== null) {
        record(agent, hostCount ? `review turn ${tag}: host store message growth` : `review turn ${tag}: opencode.db message growth`, ocN > prevOcN,
          `messages ${prevOcN} -> ${ocN} (+${ocN - prevOcN})${ocN > prevOcN ? "" : " — the host persisted NOTHING for this turn"}`);
        lastOcN = ocN;
      }
      // reply-write timing (owner spec 6), per turn: this turn's reply must be
      // in egress_flow BEFORE the next request leaves the host. Since #8751
      // every mode records the reply idless (msgid='') at generation time —
      // the reply's host msgid only appears in the NEXT request's echo rows —
      // so the host-msgid lookup (the pre-#8751 native check) can never see
      // the current turn's reply, and the window check below is the correct
      // shape for BOTH modes (#8778): the rows THIS turn appended contain BOTH
      // the user message and the assistant reply, and the reply carries a
      // FRESHLY ISSUED rid (above every rid issued before this turn — rids are
      // one-shot message numbers, so a stale/duplicate row cannot pass).
      // Audit F2 (2026-12-16): the old presence-only check ("last row is an
      // assistant with a rid") passed duplicates, side-request rows and
      // cross-attributed stale rows; both-directions + fresh-issuance close
      // those paths. Review round 1 (A#1/B F3): in NATIVE mode this window
      // also contains the PREVIOUS turn's echo rows, and a fold issues them
      // FRESH rids — so asstRows+ridOk alone would pass even when THIS turn's
      // generation-time capture never landed (the stale echo masquerades as
      // the reply). The idless assistant row IS the #8751 record-at-generation;
      // requiring one pins the contract per turn. (PROXY: every row is idless,
      // so the requirement holds trivially — the window's assistant rows are
      // captures.)
      const newRows = dbAll(biliDb, "SELECT op_seq, row_type, rid, msgid, bytes FROM egress_flow WHERE session_id = ? AND op_seq > ? ORDER BY op_seq ASC", [sid.v, lastFlowSeq]);
      if (newRows.length) lastFlowSeq = Number(newRows[newRows.length - 1].op_seq);
      const newI = newRows.filter((r) => r.row_type === "I" && r.msgid !== "egress-system");
      const userRows = newI.filter((r) => coreRoleOf(r.bytes) === "user");
      const asstRows = newI.filter((r) => coreRoleOf(r.bytes) === "assistant");
      const idlessAsst = newI.filter((r) => r.msgid === "" && coreRoleOf(r.bytes) === "assistant").length;
      const lastAsst = asstRows[asstRows.length - 1];
      const prevMaxRid = lastMaxRid;
      if (newI.length) lastMaxRid = Math.max(lastMaxRid, ...newI.map((r) => Number(r.rid)).filter((x) => Number.isFinite(x)));
      const ridOk = Boolean(lastAsst) && lastAsst.rid !== null && lastAsst.rid !== undefined && Number(lastAsst.rid) > prevMaxRid;
      const ok = userRows.length >= 1 && asstRows.length >= 1 && idlessAsst >= 1 && ridOk;
      const detail = newRows.length === 0
        ? "turn appended NO egress_flow rows since the previous check"
        : `+${newRows.length} flow row(s) this turn (user=${userRows.length} assistant=${asstRows.length} idless-assistant=${idlessAsst}${lastAsst ? `, reply rid=${lastAsst.rid} > prevMax=${prevMaxRid}` : ""})`;
      record(agent, `review turn ${tag}: reply in egress_flow before next request`, ok,
        ok
          ? `${detail} — both directions recorded, reply captured at generation time, rid freshly issued`
          : `${detail}${newRows.length ? " — MISSING user row, idless assistant capture, or the reply rid is not freshly issued (stale/duplicate row)" : ""}`);
      // host/egress ledger reconciliation checkpoint every ckptEvery new messages —
      // with a TURN-count fallback when the host store is unreadable (ocN
      // null): the checkpoint must still fire, or a store-shape drift would
      // silently disable mid-run verdicts.
      const growthCkpt = ocN !== null && Math.floor(ocN / ckptEvery) > Math.floor(prevOcN / ckptEvery);
      const turnCkpt = ocN === null && (i + 1) % ckptEvery === 0;
      if (growthCkpt || turnCkpt) {
        ckpt++;
        const ckptJson = path.join(laneDir, `review-ckpt-${ckpt}.json`);
        const a = spawnSync("node", [path.join(HERE, "review-db-assert.mjs"), ...(recipe.hostStoreKind ? [] : ["--oc-db", ocDb]), "--bili-db", biliDb, "--session", sid.v, ...(wireIdsVerdict ? ["--identity", ...(ctx.hostStorePath ? ["--rollout", ctx.hostStorePath] : [])] : proxyMode ? ["--proxy"] : []), "--json", ckptJson], { encoding: "utf8", timeout: 60_000 });
        let ckptResults = [];
        try { ckptResults = JSON.parse(fs.readFileSync(ckptJson, "utf8")).results; } catch {}
        const r1 = ckptResults.find((x) => x.name.startsWith("R1 "));
        const r1Name = wireIdsVerdict ? "R1 wire-native identity" : proxyMode ? "R1 proxy identity discipline" : "R1 host/egress ledger reconciliation";
        record(agent, `${r1Name} @ ${ocN !== null ? `${ocN} messages` : `turn ${i + 1}`} (ckpt ${ckpt})`, r1 ? r1.ok : false,
          r1 ? r1.note : `review-db-assert produced no verdict (exit ${a.status}): ${String(a.stdout || a.stderr || "").slice(0, 160)}`);
        // Audit F6 (2026-12-16): mid-turn R2..R8 failures stay visible in the
        // lane log WITHOUT entering the results tally — the final verdict is
        // the authority, and a transient mid-turn state must not count as a
        // lane failure on its own.
        for (const res of ckptResults) if (!res.ok && !res.name.startsWith("R1 ")) console.log(`[ckpt ${ckpt}] FAIL ${res.name}: ${res.note}`);
      }
    }
    // Let the last turn's debounced writes flush BEFORE the kill below.
    await new Promise((res) => setTimeout(res, 1500));
    verdictDue = true;
  } catch (e) {
    record(agent, "review lane driver", false, String(e).slice(0, 400));
  }
  ctx.killInstances();
  if (ctx.proxy) { try { process.kill(-ctx.proxy.pid, "SIGKILL"); } catch {} }
  try { process.kill(-rec.pid, "SIGKILL"); } catch {}
  activeRec.delete(agent);
  // ---- wire witness (audit F4) + env-blocked classification (audit F3) -------
  // runLane has both since #3475 (hard wire shape) and #3461 (blocked-lane
  // rules): a silent wire swap, or a dead upstream door, must be attributable
  // instead of showing up as a wall of turn reds. The review lane reads the
  // same recorder output.
  {
    const allLines = readJsonl(recOut);
    const reqs = allLines.filter((r) => r.tag === "req");
    const respBySeq = new Map(allLines.filter((r) => r.tag === "resp").map((r) => [r.seq, r]));
    const errSeqs = new Set(allLines.filter((r) => r.tag === "error").map((r) => r.seq));
    record(agent, "upstream saw traffic", reqs.length > 0, `${reqs.length} requests`);
    const expect = recipe.wireApi && WIRE_EXPECT[recipe.wireApi];
    let doorReqs = reqs;
    if (expect) {
      doorReqs = reqs.filter((r) => r.method === "POST" && expect.pathRe.test(r.path));
      const badBody = doorReqs.filter((r) => !expect.bodyCheck(r.body || {}));
      record(agent, `wire shape ${recipe.wireApi} at bili->upstream hop`, doorReqs.length > 0 && badBody.length === 0,
        doorReqs.length === 0
          ? `no POST matched ${expect.door}; paths seen: ${[...new Set(reqs.map((r) => `${r.method} ${r.path}`))].slice(0, 6).join(" | ") || "(none)"}`
          : badBody.length > 0
            ? `${badBody.length}/${doorReqs.length} off-shape body(s); first off-shape keys: [${Object.keys(badBody[0].body || {}).join(",")}]`
            : `${doorReqs.length} request(s), all on-shape (path ~${expect.door})`);
      // the review turns are only meaningful if the model could actually use
      // host tools (the previous run's function_calls prove the shape).
      const withTools = doorReqs.filter((r) => Array.isArray((r.body || {}).tools) && (r.body || {}).tools.length > 0);
      record(agent, "door requests declare host tools", withTools.length > 0,
        `${withTools.length}/${doorReqs.length} request(s) carried a non-empty body.tools`);
      if (doorReqs[0]) {
        fs.writeFileSync(path.join(laneDir, "egress-sample.json"), JSON.stringify({
          path: doorReqs[0].path, headers: doorReqs[0].headers, topLevelKeys: Object.keys(doorReqs[0].body || {}), bodyHead: JSON.stringify(doorReqs[0].body || {}).slice(0, 2000),
        }, null, 2));
      }
    }
    // env-blocked rules (mirror of runLane's, #3461): EVERY door request
    // rejected and no turn completed → the upstream door is unhealthy, not a
    // bili wire defect; degraded mid-flow with an incomplete flow → same.
    // BLOCKED.set makes the tally (isTurnDependent) exclude the turn-dependent
    // records for this lane.
    const turnRecs = results.filter((r) => r.lane === agent && /^review turn rv\d+ completes$/.test(r.name));
    const anyTurnOk = turnRecs.some((r) => r.ok);
    const flowComplete = turnRecs.length >= 4 && turnRecs.every((r) => r.ok);
    const rejected = doorReqs.filter((r) => errSeqs.has(r.seq) || !respBySeq.get(r.seq) || respBySeq.get(r.seq).status >= 400);
    const statuses = [...new Set(rejected.map((r) => (errSeqs.has(r.seq) ? "conn-error" : (respBySeq.get(r.seq) ? `HTTP ${respBySeq.get(r.seq).status}` : "no-response"))))].join(", ");
    let blocked = null;
    if (doorReqs.length > 0 && rejected.length === doorReqs.length && !anyTurnOk) {
      blocked = { kind: "env", reason: `upstream ${expect ? expect.door : "door"} unhealthy (${statuses || "no responses recorded"})` };
    } else if (rejected.length > 0 && doorReqs.length - rejected.length > 0 && !flowComplete) {
      blocked = { kind: "env", reason: `upstream ${expect ? expect.door : "door"} degraded mid-flow (${statuses}) after ${doorReqs.length - rejected.length} OK request(s)` };
    } else if (reqs.length === 0 && !anyTurnOk) {
      blocked = { kind: "env", reason: "zero upstream traffic — the host never reached the door (check proxy.log / the recorder)" };
    }
    if (blocked) {
      BLOCKED.set(agent, blocked);
      record(agent, "BLOCKED degraded verdict", true,
        `${blocked.kind}-blocked: ${blocked.reason} — turn-dependent records are excluded from the gate tally (opencode2/#3461 rule); rerun against a healthy upstream for the full verdict`);
    }
  }
  // ---- final verdict (R1..R8) — AFTER the kill so the WAL is settled --------
  // Audit F10 (2026-12-16): runLane phase-4 runs its db-assert post-kill for
  // the same reason — committed frames are visible to ro readers, and a
  // post-kill read cannot miss a late commit the pre-kill read never saw.
  if (verdictDue) {
    const verdictJson = path.join(laneDir, "review-verdict.json");
    const v = spawnSync("node", [path.join(HERE, "review-db-assert.mjs"), ...(recipe.hostStoreKind ? [] : ["--oc-db", ocDb]), "--bili-db", biliDb, ...(sid.v ? ["--session", sid.v] : []), ...(wireIdsVerdict ? ["--identity", ...(ctx.hostStorePath ? ["--rollout", ctx.hostStorePath] : [])] : proxyMode ? ["--proxy"] : []), "--json", verdictJson], { encoding: "utf8", timeout: 60_000 });
    let verdict = null;
    try { verdict = JSON.parse(fs.readFileSync(verdictJson, "utf8")); } catch {}
    if (sid.v && verdict && Array.isArray(verdict.results)) {
      for (const res of verdict.results) record(agent, res.name, res.ok, res.note);
    } else {
      record(agent, "review ledger verdict (R1..R8)", false,
        sid.v ? `review-db-assert produced no verdict (exit ${v.status}): ${String(v.stdout || v.stderr || "").slice(0, 200)}` : "no session id — verdict impossible");
    }
  }
  // ---- #9753 turn-strategy shape gate (T1..T6) — turn-strategy lanes only ----
  // The review R1..R8 verdict above reconciles ledger MECHANICS; this gates the
  // turn-strategy SHAPE: first user message survives (prune pin), user messages
  // fold like ordinary messages (Rule 4 removed 2026-12-31), a carrier per fold,
  // no double-fold. Owner ruling 2026-12-30/31: permanent gate for any
  // lane running recommendStrategy:"turn". SKIPs (exit 2) when the plane is absent.
  if (recipe.biliCompress && recipe.biliCompress.recommendStrategy === "turn" && sid.v && biliDb && fs.existsSync(biliDb)) {
    const t = spawnSync("node", [path.join(HERE, "turn-shape-assert.mjs"), "--bili-db", biliDb, "--session", sid.v], { encoding: "utf8", timeout: 60_000 });
    if (t.status !== 2) {
      const failLines = String(t.stdout || "").split("\n").filter((l) => l.startsWith("FAIL"));
      record(agent, "turn-shape DB gate (T1..T6: anchors preserved, carrier present, no double-fold)", t.status === 0,
        t.status === 0 ? "all turn-shape checks pass" : failLines.map((l) => l.slice(0, 180)).join("; ").slice(0, 400));
    }
  }
  // ---- generic eg-mode DB calibration (user-enumerated eg-on invariants) ----
  // Same generic eg<->state reconciliation as runLane: join, post-compression
  // summary, nudge sanity, rid/op_seq density, U audit, misc. Complements the
  // review R1..R8 verdict above. SKIPs (exit 2) when the plane never recorded.
  if (snapbaseOn() && biliDb && fs.existsSync(biliDb)) {
    const egA = spawnSync("node", [path.join(HERE, "eg-mode-assert.mjs"), biliDb, "--json"], { encoding: "utf8", timeout: 60_000 });
    if (egA.status !== 2) {
      let egSummary = "unparseable verdict";
      try {
        const j = JSON.parse(egA.stdout);
        const fails = (j.checks || []).filter((c) => !c.skip && !c.pass);
        const oks = (j.checks || []).filter((c) => !c.skip && c.pass);
        egSummary = j.verdict + (fails.length ? " — " + fails.map((c) => c.name).join("; ") : " — all " + oks.length + " checks pass");
      } catch {}
      record(agent, "eg-mode DB calibration (generic eg-on assertions)", egA.status === 0, egSummary.slice(0, 300));
    }
  }
}

async function startManualProxy(ctx, args) {
  const entry = path.join(ctx.cand, "dist", "index.js");
  ctx.proxyPort = args.port;
  const logFd = fs.openSync(path.join(ctx.laneDir, "proxy.log"), "a");
  ctx.proxy = spawn("node", [entry, "start", "--host", "127.0.0.1", "--port", String(args.port), "--no-auto-update"], {
    // ctx.proxyEnv lets a lane hand the proxy hermetic env (e.g. CLAUDE_CONFIG_DIR
    // so identity-harvest reads the lane's transcripts, not the operator's real
    // ~/.claude). Lanes that set no proxyEnv are unaffected ({} merge).
    env: { ...ctx.baseEnv, ...(ctx.proxyEnv || {}), BILLION_CONTEXT_NO_AUTO_UPDATE: "1" },
    stdio: ["ignore", logFd, logFd], detached: true,
  });
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const ok = await fetch(`http://127.0.0.1:${args.port}/__bili/health`).then((r) => r.ok).catch(() => false);
    if (ok) return;
  }
  throw new Error(`manual proxy :${args.port} did not become healthy (see ${ctx.laneDir}/proxy.log)`);
}

// Prefix lanes re-read bili.json through a fresh proxy per phase (native lanes'
// self-spawned zone proxy picks the new window up per request instead).
async function restartLaneProxy(ctx, recipe) {
  if (recipe.type !== "prefix") return;
  if (ctx.proxy) { try { process.kill(-ctx.proxy.pid, "SIGKILL"); } catch {} ctx.proxy = null; }
  await startManualProxy(ctx, ctx.proxyArgs ? ctx.proxyArgs() : { port: ctx.proxyPort });
}

// ---------------------------------------------------------------------------
// host recipes
// ---------------------------------------------------------------------------
function parseEvents(stdout) {
  // dsh --json emits event lines; other hosts print plain text.
  let sid = null, final = "";
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) { final += line + "\n"; continue; }
    try {
      const e = JSON.parse(line);
      if (e.type === "session" && e.sessionId) sid = e.sessionId;
      if (e.type === "final") final = e.text || "";
      if (e.type === "message" && e.role === "assistant") final += (e.content || e.text || "") + "\n";
    } catch { final += line + "\n"; }
  }
  return { sid, final: final.trim() };
}

// ---- dsh family: native plugin lanes (THE #3401 lane) + protocol matrix
// (#3475) + proxy-mode contrast lane (owner add-on) -----------------------
// One headless driver parameterized over the four pi-ai provider api types.
// Only the cordis provider `api` and the baseURL change per variant; profile
// layout, window rewrite and turn shape are shared. The openai-completions
// NATIVE variant emits a cordis.patch.yml byte-identical to the pre-#3475 dsh
// lane (zero behavior change for the existing lane).
// BaseURL suffixes follow each SDK's URL assembly:
//   openai-completions / openai-responses — OpenAI SDK appends /chat/completions | /responses
//   anthropic-messages                      — Anthropic SDK appends /v1/messages
//   google-generative-ai                    — genai SDK appends /models/<id>:streamGenerateContent?alt=sse
//                                             (pi-ai sets apiVersion="" so NO version segment is added):
//                                             the suffix must carry /v1beta itself.
const DSH_WARMUP_PREFIX = "First run the bash tool with command `echo warmup`. Then ";

async function dshProfileSetup(ctx, { api, baseURL, withBili }) {
  // Lane-local dsh install: the system dsh may be too old for the
  // headless --json shape, and resolveBundleDir() tries the dsh install
  // anchor BEFORE the profile dir — a stale global billion-context on the
  // machine would shadow the candidate bundle ("declares no dsh.bundle").
  // A per-lane prefix keeps the lane hermetic on any machine.
  const dshPrefix = path.join(ctx.laneDir, "dsh-prefix");
  console.log(`-- lane ${ctx.agent}: installing @deepseek-ai/dsh@${DSH_VERSION}`);
  // One retry: the install pulls ~670 packages and the lanes share one local
  // registry under GATE_P_CONC parallelism — a transient registry hiccup must
  // not sink the whole dsh protocol matrix (observed 2026-12-05: isolated
  // installs in the gate image succeed, the in-run failure was load-related).
  for (let attempt = 1; ; attempt++) {
    try {
      must("npm", ["install", "-g", "--prefix", dshPrefix, "--no-audit", "--no-fund", `@deepseek-ai/dsh@${DSH_VERSION}`], { timeout: 300_000 });
      break;
    } catch (e) {
      if (attempt >= 2) throw e;
      console.log(`-- lane ${ctx.agent}: install attempt 1 failed, retrying once…`);
      await new Promise((r) => setTimeout(r, 10000));
    }
  }
  const dshHome = path.join(ctx.laneDir, "dsh-home");
  const profile = path.join(dshHome, "profiles", "headless");
  fs.mkdirSync(path.join(profile, "node_modules"), { recursive: true });
  fs.mkdirSync(path.join(ctx.laneDir, "tmp"), { recursive: true });
  const bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"];
  const deps = {};
  if (withBili) {
    // candidate as a REAL copy in the profile (e2e-native-dsh.test.ts shape;
    // bundles @deepseek-ai/dsh-base/-headless resolve from the dsh install)
    fs.cpSync(ctx.cand, path.join(profile, "node_modules", "billion-context"), { recursive: true });
    deps["billion-context"] = ctx.candV;
    bundles.push("billion-context");
  }
  const pkg = {
    name: withBili ? "dsh-profile-plugin-gate" : "dsh-profile-proxy-gate", private: true,
    dependencies: deps,
    dsh: { profile: { bundles, patchReload: "startup" } },
  };
  fs.writeFileSync(path.join(profile, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  fs.writeFileSync(path.join(profile, "cordis.yml"), "[]\n");
  const cordisFor = (window) =>
    fs.writeFileSync(path.join(profile, "cordis.patch.yml"), [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      gate:",
      "        displayName: Gate Upstream",
      `        apiKeyEnv: GATE_UPSTREAM_KEY`,
      `        api: ${api}`,
      `        baseURL: ${baseURL}`,
      "        models:",
      ...MODEL_IDS.map((id) => [
        `          - id: "${id}"`,
        `            contextWindow: ${window}`,
        `            maxTokens: ${OUTPUT_TOKENS}`,
      ].join("\n")),
      "- id: agent-default-model",
      "  config:",
      "    provider: gate",
      `    model: "${MODEL_MAIN}"`,
    ].join("\n") + "\n");
  cordisFor(BIG_WINDOW);
  fs.writeFileSync(path.join(profile, "pnpm-workspace.yaml"), "packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n");
  ctx.dshEnv = {
    ...ctx.baseEnv,
    DSH_HOME: dshHome,
    DSH_TELEMETRY_MODE: "DISABLED",
    // spill-local mkdtemps into the lane (host /tmp may be read-only)
    TMPDIR: path.join(ctx.laneDir, "tmp"),
    PATH: [path.join(dshPrefix, "bin"), process.env.PATH].filter(Boolean).join(path.delimiter),
  };
}

const dshSetWindow = (ctx, w) => {
  // window truth on plugin lanes = the host's own model config (rides
  // the x-bili-plugin-context-window header); bili.json is ignored there.
  // On the proxy-mode lane the same rewrite keeps the host view consistent
  // with the bili.json window that writeWindow() writes.
  const profile = path.join(ctx.laneDir, "dsh-home", "profiles", "headless");
  const txt = fs.readFileSync(path.join(profile, "cordis.patch.yml"), "utf8");
  // /g: MODEL_IDS may name several models — every entry carries its own
  // contextWindow and all must move together (multi-model cordis).
  fs.writeFileSync(path.join(profile, "cordis.patch.yml"), txt.replace(/contextWindow: \d+/g, `contextWindow: ${w}`));
};

const dshTurn = async (ctx, prompt, sid, tag) => {
  const args = ["--profile", "headless", "headless"];
  if (sid.v) args.push("--session-id", sid.v);
  args.push("--json", prompt);
  const r = await shAsync("dsh", args, { cwd: ctx.workDir, env: ctx.dshEnv, timeout: ctx.TMO });
  ctx.lastHostPid = r.pid;
  fs.appendFileSync(path.join(ctx.laneDir, "turn-stderr.log"), `\n=== ${tag} exit=${r.status} ===\n${r.stderr}\n`);
  const { sid: s, final } = parseEvents(r.stdout);
  if (s) sid.v = s;
  return { ok: r.status === 0 && !!final, why: r.stderr.slice(-300) || `exit ${r.status}`, out: final, pid: r.pid };
};

const dshSmallWindow = (ctx, lastP) => {
  // dsh's fixed scaffolding (system prompt + tool defs, ~18k tok on 0.2.x)
  // exceeds the static SMALL_WINDOW minus the output reservation — preflight
  // fail-fasts forever at 24576. Derive from the LIVE t2-end payload instead:
  // deep enough to force a fold, wide enough that the folded session fits.
  const base = Number(process.env.GATE_DSH_SMALL_WINDOW || 0);
  if (base > 0) return base;
  const p = lastP > 0 ? lastP : 30000;
  return Math.min(BIG_WINDOW >> 1, Math.max(SMALL_WINDOW, Math.ceil((p * 0.85 + OUTPUT_TOKENS) / 1024) * 1024));
};

function dshRecipe(api) {
  const baseSuffix = api === "anthropic-messages" ? "" : api === "google-generative-ai" ? "/v1beta" : "/v1";
  return {
    type: "native", pluginAgent: "dsh", wireApi: api,
    // Ephemeral native host (like pi): each `dsh headless` is a fresh process,
    // so the phase-4 restart proof compares host PIDs. The marathon drives the
    // same fold + egress-DB verdict (no h_ ids) the pi lane gets — dsh must
    // record host message ids on the egress plane too (#8452).
    hostEphemeral: true,
    marathon: Number(process.env.GATE_MARATHON_CHUNKS || 36),
    // guarantee ≥2 LLM requests per turn so the model-info retry (see
    // BILI_MODEL_INFO_RETRY_MS) gets a second request to stamp the window on
    warmupPrefix: DSH_WARMUP_PREFIX,
    async setup(ctx) {
      await dshProfileSetup(ctx, { api, baseURL: `${ctx.recUrl}${baseSuffix}`, withBili: true });
    },
    setWindow: dshSetWindow,
    turn: dshTurn,
    smallWindow: dshSmallWindow,
  };
}

// ---- opencode2 host helpers (shared by opencode2, opencode2review and
// opencode2proxyreview) --------------------------------------------------------
// The 6-turn PR #8728 review task: identical turns for both review lanes —
// only the host wiring differs (plugin shim vs plain proxy prefix).
const REVIEW_TASK_PR8728 = {
  checkpointEvery: 5,
  // PR #8728 = commit 483415fa1 (merged in master as d8edb0d37). The lane
  // materializes the diff from the read-only mirror (/gate/src-repo, full
  // history) at setup; the lane repo /gate/repo is a depth-1 checkout.
  prCommit: "483415fa1bde6044274a9ed1de1c972e70d596aa",
  turns: [
    `You are reviewing pull request #8728 on billion-context (commit 483415fa1, "fix(egress): make the authority probe occurrence-aware — duplicate server-issued ids ('') must not read as a reorder"). The full PR diff (with commit message) is at review/pr-8728.diff relative to your current directory — read it first. If that file is absent, review the current implementation in the repository at ${REPO} instead. Do all of this now, using your tools: (1) read the diff and its commit message; (2) read the surrounding implementation src/server/egress-lane-io.ts (the egressAuthorityProbe function) and the tests in tests/egress-authority-ladder.test.ts from the repository at ${REPO}; (3) trace the occurrence-aware matching by hand: base rows [id:'', id:'', id:'x'] with client rows [id:'', id:'', id:'x', id:''] — which base index does each client row match and what does the probe return? cite line numbers; (4) produce a structured review: Summary / Correctness / Edge cases / Test gaps / Verdict (LGTM | comment | request-changes) with file:line citations.`,
    `Follow-up 1: verify the fix against a THIRD duplicate. The base has three rows with id '' and the client echoes four rows with id ''. Walk the matching code line by line: which rows count as occurrences of '', which client row is "fresh content", and what does the probe return overall? Cite exact lines of src/server/egress-lane-io.ts.`,
    `Follow-up 2: the commit message says divergence sampling now samples against the FIRST occurrence of each id. Find that part of the diff, explain what sampling observed for duplicate ids BEFORE the fix versus AFTER, and identify any case where a later occurrence could be sampled instead of the first. Cite lines.`,
    `Follow-up 3: consider the interaction with the [anchor+delta] incremental protocol (the client anchors its incremental body on server-dispatched rids). Could a re-anchored client that replays rows interact badly with occurrence-aware matching — for example a replayed '' row consuming an occurrence the server already acknowledged? Walk the relevant code paths in src/server/egress-lane-io.ts and the incremental handling, and state whether you see a real risk or a safe interaction.`,
    `Follow-up 4: draft the tests you would ADD to tests/egress-authority-ladder.test.ts for the gaps you found above. Write real test code in the existing style (not pseudocode), covering at least: in-order echo of three duplicate '' rows, a fourth '' row beyond the base occurrence count, and a true reorder that must still be caught.`,
    `Final turn: produce the complete PR review as a single structured comment — Summary / Correctness / Edge cases / Test gaps / Verdict (LGTM | comment | request-changes) — with concrete file:line citations gathered across this session. This closes the review.`,
  ],
};

// #9701 review task: the compression-pipeline refactor PR (large diff, forces
// real context growth so the nudge + turn-mode path actually fire). prCommit is
// merged (ancestor of the candidate base), present in the read-only mirror.
const REVIEW_TASK_PR9701 = {
  checkpointEvery: 5,
  prCommit: "e3c92100b96c3b3e5fba4bf626dc9fee9809abe1",
  diffFile: "pr-9701.diff",
  turns: [
  "You are reviewing pull request #9701 on billion-context (commit e3c92100b96c3b3e5fba4bf626dc9fee9809abe1, a large refactor of the compression pipeline: pure-function conversion, layered nudge persistence, and a fix for forks losing nudge state). The full PR diff with its commit message is at review/pr-9701.diff relative to your current directory - read it first. If that file is absent, review the compression implementation in the repository instead. Do all of this now using your tools: (1) read the diff and its commit message; (2) read the surrounding implementation kernel/src/compress.ts, the new kernel/src/fold-pressure.ts, and kernel/src/types.ts from the repository; (3) analyze the pure-function refactor: which compression-pipeline logic became pure functions, what state is now threaded explicitly instead of mutated in place, and what fold-pressure.ts adds; (4) produce a structured review with sections Summary, Correctness, Edge cases, Test gaps, and Verdict (LGTM, comment, or request-changes) with file:line citations.",
  "Follow-up 1: analyze the nudge layered persistence. How is nudge state now persisted per tier (for example lastNudgeShownTokens, lastShownByTier, lastT1FirePending), and where does the layered write happen? Trace the persistence path in kernel/src/compress.ts and identify any scenario where a tier stamp could be lost or written out of order. Cite exact lines.",
  "Follow-up 2: this PR fixes forks losing nudge state (issue 9689). Find the fix in the diff, explain what the bug was (which nudge state a fork dropped), and how the refactor prevents it. Cite lines in kernel/src/compress.ts and any new tests under kernel/tests/issue9689-*.",
  "Follow-up 3: trace the full recommend to nudge to apply path in the refactored code: how buildCompressibleRanges output feeds decideNudge, and how the nudge decision drives applyCompression. Identify any behavior changes the refactor introduces to this path, beyond pure refactoring. Cite lines in kernel/src/compress.ts.",
  "Follow-up 4: draft the tests you would ADD for the gaps you found, in the existing style of kernel/tests/issue9689-compress-pure-stateless.test.ts and issue9689-nudge-barrier.test.ts. Write real test code (not pseudocode) covering at least: the pure-function invariants of the refactor, nudge-state survival across a fork, and turn-aligned folding with recommendStrategy set to turn.",
  "Final turn: produce the complete PR review as a single structured comment with sections Summary, Correctness, Edge cases, Test gaps, and Verdict (LGTM, comment, or request-changes), with concrete file:line citations gathered across this session. This closes the review."
],
};

// Dual-write the opencode2 config (XDG + cwd — some 2.x builds read
// $XDG_CONFIG_HOME/opencode/opencode.json, the local dev build only honors
// ./opencode.json in cwd). pluginShim: the native lane's plugin dir; proxy
// lanes pass nothing so the host loads NO bili plugin (plain prefix traffic).
function oc2WriteCfg(ctx, w, { baseURL, pluginShim } = {}) {
  const cfg = {
    model: `openai/${MODEL_MAIN}`,
    providers: {
      openai: {
        settings: { apiKey: "gate-local", baseURL: baseURL || `${ctx.recUrl}/v1`, transport: "http" },
        models: Object.fromEntries(MODEL_IDS.map((id) => [id, { name: "Gate Model", limit: { context: w, output: 4096 } }])),
      },
    },
    compaction: { auto: false },
  };
  if (pluginShim) cfg.plugins = [pluginShim];
  fs.writeFileSync(ctx.ocCfgFile, JSON.stringify(cfg, null, 2));
  fs.writeFileSync(ctx.ocCfgCwd, JSON.stringify(cfg, null, 2));
}

function oc2SetWindow(ctx, w) {
  for (const f of [ctx.ocCfgFile, ctx.ocCfgCwd]) {
    const cfg = JSON.parse(fs.readFileSync(f, "utf8"));
    for (const id of MODEL_IDS) cfg.providers.openai.models[id].limit.context = w;
    fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
  }
}

async function oc2Turn(ctx, prompt, sid, tag) {
  const oc2 = (process.env.GATE_OC2_BIN || "npx --yes @opencode/cli@2").trim().split(/\s+/);
  const args = [...oc2.slice(1), "run", "--standalone", "--auto", "--format", "json", "-m", `openai/${MODEL_MAIN}`];
  if (sid.v) args.push("-s", sid.v);
  args.push(prompt);
  const r = await shAsync(oc2[0], args, { cwd: ctx.workDir, env: ctx.env, timeout: ctx.TMO });
  ctx.lastHostPid = r.pid;
  if (!sid.v) {
    // --format json emits event lines; capture the session id either from
    // the JSON events or the v1-style storage tree (both keyed ses_*).
    const m = /ses_[A-Za-z0-9_]+/.exec(r.stdout + r.stderr);
    if (m) sid.v = m[0];
  }
  return { ok: r.status === 0 && r.stdout.trim().length > 0, why: r.stderr.slice(-300) || `exit ${r.status}`, out: r.stdout, pid: r.pid };
}

// Review fixture: the PR diff from the read-only mirror (/gate/src-repo, full
// history); the lane repo /gate/repo is a depth-1 checkout so `git show <sha>`
// there fails. Absent both -> the prompt tells the model to review the repo
// state (the turn text carries that fallback).
function writeReviewFixture(ctx) {
  const fixDir = path.join(ctx.workDir, "review");
  fs.mkdirSync(fixDir, { recursive: true });
  ctx.reviewDiffWritten = false;
  const task = ctx.reviewTask || REVIEW_TASK_PR8728;
  const sha = task.prCommit;
  const diffName = task.diffFile || "pr-8728.diff";
  const g1 = sh("git", ["-c", "safe.directory=*", "--git-dir=/gate/src-repo", "show", sha]);
  if (g1.status === 0 && g1.stdout.includes("diff --git")) {
    fs.writeFileSync(path.join(fixDir, diffName), g1.stdout);
    ctx.reviewDiffWritten = true;
  }
  if (!ctx.reviewDiffWritten) {
    // Local reachability first: on a full clone the sha may already be an
    // ancestor (run3/run4: origin was a stale mirror — the fetch failed and
    // the local copy was never tried). The container's depth-1 /gate/repo
    // still falls through to the fetch below.
    const g2 = sh("git", ["-C", REPO, "show", sha]);
    if (g2.status === 0 && g2.stdout.includes("diff --git")) {
      fs.writeFileSync(path.join(fixDir, diffName), g2.stdout);
      ctx.reviewDiffWritten = true;
    }
  }
  if (!ctx.reviewDiffWritten) {
    const f = sh("git", ["-C", REPO, "fetch", "-q", "origin", sha]);
    if (f.status === 0) {
      const g2 = sh("git", ["-C", REPO, "show", sha]);
      if (g2.status === 0 && g2.stdout.includes("diff --git")) {
        fs.writeFileSync(path.join(fixDir, diffName), g2.stdout);
        ctx.reviewDiffWritten = true;
      }
    }
  }
  console.log(`-- lane ${ctx.agent}: review fixture pr-8728.diff ${ctx.reviewDiffWritten ? `written (${fs.statSync(path.join(fixDir, diffName)).size} bytes)` : "UNAVAILABLE — model will review the repo state"}`);
}

// ---- codex/claude host-store adapters (codexreview / claudereview) ----------
// runReviewLane keys reconciliation off the HOST session id — the value BOTH
// the host store AND egress_flow use. opencode mints ses_ ids visible in its
// JSON output (oc2Turn); codex and claude print nothing. But the plane keys
// egress_flow rows under exactly the identity the CLI sends on the wire:
// codex's `session-id` header (its rollout thread UUID — the src/session-id.ts
// roster uses the header value verbatim; the HTTP door stamps session-id +
// thread-id on every turn, tests/codex-turn-isolation.test.ts) and claude's
// `x-claude-code-session-id` (its transcript-file UUID). Both CLIs persist
// that SAME id in a JSONL store under their hermetic per-lane config dir
// (CODEX_HOME / CLAUDE_CONFIG_DIR), so scanning the store recovers the id
// without parsing CLI output — and sid.v then equals the plane's session_id.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function newestJsonl(root, want) {
  // Newest .jsonl under root (recursive), filtered by want(basename).
  let best = null;
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl") && want(e.name)) {
        const m = fs.statSync(p).mtimeMs;
        if (!best || m > best.mtimeMs) best = { file: p, mtimeMs: m };
      }
    }
  };
  walk(root);
  return best ? best.file : null;
}

function codexRolloutScan(codexHome) {
  // codex persists each conversation as sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl
  // (tests/e2e/e2e-codex.test.ts walks the same tree); the session_meta records
  // carry the thread UUID and the filename embeds it too. The CLI sends that
  // UUID as its `session-id` header, so it IS the plane's session_id.
  const file = newestJsonl(path.join(codexHome, "sessions"), (n) => n.startsWith("rollout-"));
  if (!file) return null;
  let sid = null;
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o && o.type === "session_meta" && o.payload && typeof o.payload.id === "string" && o.payload.id.length > 0) { sid = o.payload.id; break; }
    }
  } catch {}
  if (!sid) {
    const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(path.basename(file));
    if (m) sid = m[1];
  }
  return sid ? { sid, file } : null;
}

function codexLastAgentAnswer(codexHome) {
  // The egress plane appends the delta-lane anchor (<bili-anchor rid="N">) as a
  // separate assistant message, so codex's --output-last-message (and
  // task_complete.last_agent_message) is the anchor, NOT the model's answer.
  // Recover the answer from the session transcript: the last agent_message
  // whose text is not a bili anchor.
  const file = newestJsonl(path.join(codexHome, "sessions"), (n) => n.startsWith("rollout-"));
  if (!file) return null;
  let last = null;
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o && o.type === "event_msg" && o.payload && o.payload.type === "agent_message" && typeof o.payload.message === "string") {
        if (!/^<bili-anchor\b/.test(o.payload.message.trim())) last = o.payload.message;
      }
    }
  } catch {}
  return last;
}

function claudeTranscriptScan(cfgDir) {
  // claude-code appends projects/<encoded-cwd>/<sessionId>.jsonl — one v4 UUID
  // per session, the same id it sends as x-claude-code-session-id (the harvest
  // in src/identity-claude.ts reads the same layout). Canonical transcripts
  // are bare-UUID filenames; anything else under projects/ is skipped.
  const file = newestJsonl(path.join(cfgDir, "projects"), (n) => UUID_RE.test(n.replace(/\.jsonl$/i, "")));
  if (!file) return null;
  let sid = path.basename(file).replace(/\.jsonl$/i, "");
  try {
    const first = fs.readFileSync(file, "utf8").split("\n").find((l) => l.trim());
    if (first) {
      const o = JSON.parse(first);
      if (o && typeof o.sessionId === "string" && o.sessionId.length > 0) sid = o.sessionId;
    }
  } catch {}
  return UUID_RE.test(sid) ? { sid, file } : null;
}

function countRolloutItems(file) {
  // Host-store growth counter (codexreview): persisted conversation items —
  // "response_item" lines (user/assistant/reasoning/tool-call records). The
  // opencode analogue counts session_message rows; this counts the same idea
  // in the rollout format. null = unreadable -> the lane checkpoints by TURN
  // count instead of message growth.
  if (!file || !fs.existsSync(file)) return null;
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter((l) => {
      if (!l.trim()) return false;
      try { return JSON.parse(l).type === "response_item"; } catch { return false; }
    }).length;
  } catch { return null; }
}

function countTranscriptMessages(file) {
  // Host-store growth counter (claudereview): visible user/assistant
  // transcript rows. Sidechain rows belong to spawned subagents, not the
  // reviewed conversation — same filter src/identity-claude.ts's
  // claudeVisibleRows applies. null = unreadable -> turn-count checkpointing.
  if (!file || !fs.existsSync(file)) return null;
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter((l) => {
      if (!l.trim()) return false;
      try {
        const o = JSON.parse(l);
        return o.isSidechain !== true && (o.type === "user" || o.type === "assistant");
      } catch { return false; }
    }).length;
  } catch { return null; }
}

export const RECIPES = {
  dsh: dshRecipe("openai-completions"),
  "dsh-responses": dshRecipe("openai-responses"),
  "dsh-anthropic": dshRecipe("anthropic-messages"),
  "dsh-google": dshRecipe("google-generative-ai"),

  // ---- dsh-proxy: PROXY-mode contrast lane (#3475 owner add-on) ----------
  // Same host, OTHER activation path: the profile does NOT load the
  // billion-context bundle (its fetch intercept would stamp x-bili-plugin and
  // flip the lane back into plugin mode) — dsh drives the chat wire straight
  // into a manually started proxy via the /bili/ URL, codex/claude style.
  // Contrasts the native dsh lane within ONE script: #3177/#3401-style
  // suppression only exists on the plugin path; here nudge/fold must ride the
  // wire in plain proxy mode (acp_summary carrier). Window truth = bili.json
  // (writeWindow), like every other prefix lane.
  "dsh-proxy": {
    type: "prefix", pluginAgent: "dsh", wireApi: "openai-completions",
    warmupPrefix: DSH_WARMUP_PREFIX,
    async setup(ctx) {
      const port = await freePort();
      await dshProfileSetup(ctx, { api: "openai-completions", baseURL: `http://127.0.0.1:${port}/bili/${ctx.recUrl}/v1`, withBili: false });
      ctx.proxyArgs = () => ({ port });
      await startManualProxy(ctx, { port });
    },
    setWindow: dshSetWindow,
    turn: dshTurn,
    smallWindow: dshSmallWindow,
  },

  // ---- pi: native lane, three wires possible — drive openai-chat ---------
  pi: {
    type: "native", pluginAgent: "pi",
    // Every pi turn is a fresh `pi` process; the native engine lives inside
    // that process. The phase-4 restart proof therefore compares host PIDs
    // instead of looking for a long-lived proxy instance record.
    hostEphemeral: true,
    // phase-4 fold marathon: three cycles of fresh-read turns at a small
    // window, three post-fold chats, then a whole-service restart per cycle;
    // the egress DB rows are asserted after the final restart.
    marathon: Number(process.env.GATE_MARATHON_CHUNKS || 36),
    async setup(ctx) {
      const piDir = path.join(ctx.laneDir, "pi-dir");
      fs.mkdirSync(piDir, { recursive: true });
      fs.writeFileSync(path.join(piDir, "settings.json"), JSON.stringify({ packages: [ctx.cand] }, null, 2));
      const modelsFor = (window) =>
        fs.writeFileSync(path.join(piDir, "models.json"), JSON.stringify({
          providers: {
            gate: {
              baseUrl: `${ctx.recUrl}/v1`, api: "openai-completions", apiKey: "gate-local",
              models: MODEL_IDS.map((id) => ({ id, contextWindow: window, maxTokens: 4096 })),
            },
          },
        }, null, 2));
      modelsFor(BIG_WINDOW);
      ctx.env = { ...ctx.baseEnv, PI_CODING_AGENT_DIR: piDir };
    },
    setWindow(ctx, w) {
      const file = path.join(ctx.laneDir, "pi-dir", "models.json");
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      cfg.providers.gate.models[0].contextWindow = w;
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
    },
    async turn(ctx, prompt, sid, tag) {
      const args = ["-p", "--model", `gate/${MODEL_MAIN}`];
      if (sid.v || tag !== "t1") args.push("--continue");
      args.push(prompt);
      const r = await shAsync("pi", args, { cwd: ctx.workDir, env: ctx.env, timeout: ctx.TMO });
      ctx.lastHostPid = r.pid;
      return { ok: r.status === 0 && r.stdout.trim().length > 0, why: r.stderr.slice(-300) || `exit ${r.status}`, out: r.stdout, pid: r.pid };
    },
  },

  // ---- codex: prefix lane (proxy mode + /bili/ URL), responses wire -----
  codex: {
    type: "prefix", pluginAgent: "codex",
    async setup(ctx) {
      const port = await freePort();
      const codexHome = path.join(ctx.laneDir, "codex-home");
      fs.mkdirSync(codexHome, { recursive: true });
      const tomlFor = (window) =>
        fs.writeFileSync(path.join(codexHome, "config.toml"), [
          `model = "${MODEL_MAIN}"`,
          // container: unprivileged userns is blocked, codex's bwrap sandbox dies on
          // every shell call ("No permissions to create a new namespace") — the lane
          // only reads corpus.md in a disposable container, so run unsandboxed.
          'sandbox_mode = "danger-full-access"',
          'model_provider = "gate"',
          `model_context_window = ${window}`,
          "",
          "[model_providers.gate]",
          'name = "Gate"',
          `base_url = "http://127.0.0.1:${port}/bili/${ctx.recUrl}/v1"`,
          'wire_api = "responses"',
          'env_key = "GATE_UPSTREAM_KEY"',
          "",
        ].join("\n"));
      tomlFor(BIG_WINDOW);
      ctx.env = { ...ctx.baseEnv, CODEX_HOME: codexHome, RUST_LOG: "error" };
      ctx.proxyArgs = () => ({ port });
      await startManualProxy(ctx, { port });
    },
    setWindow(ctx, w) {
      const file = path.join(ctx.laneDir, "codex-home", "config.toml");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^model_context_window = \d+$/m, `model_context_window = ${w}`));
    },
    async turn(ctx, prompt, sid, tag) {
      const out = path.join(ctx.laneDir, `codex-${tag}.txt`);
      const args = ["exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--output-last-message", out];
      if (tag !== "t1") args.push("resume", "--last");
      args.push(prompt);
      const r = await shAsync("codex", args, { cwd: ctx.workDir, env: ctx.env, timeout: ctx.TMO });
      // The egress plane's anchor rides as a separate assistant message, so
      // --output-last-message is the anchor, not the answer. Prefer the
      // transcript's last non-anchor agent message; fall back to the CLI's
      // last-message file when the transcript yields nothing.
      const answer = codexLastAgentAnswer(path.join(ctx.laneDir, "codex-home"));
      const lastMessage = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : r.stdout;
      const final = answer !== null && answer.trim().length > 0 ? answer : lastMessage;
      return { ok: r.status === 0 && final.trim().length > 0, why: r.stderr.slice(-300) || `exit ${r.status}`, out: final };
    },
  },

  // ---- opencode v1: native lane, openai-chat -----------------------------
  opencode: {
    type: "native", pluginAgent: "opencode",
    // Ephemeral native host (like pi): each `opencode run` is a fresh process,
    // so the phase-4 restart proof compares host PIDs instead of looking for a
    // long-lived proxy instance record. The marathon drives the same fold +
    // egress-DB verdict (no h_ ids) the pi lane gets — opencode must record
    // host message ids on the egress plane too (the opencode-eg-host-ids fix).
    hostEphemeral: true,
    marathon: Number(process.env.GATE_MARATHON_CHUNKS || 36),
    async setup(ctx) {
      const ocCfg = path.join(ctx.laneDir, "xdg/config/opencode");
      fs.mkdirSync(ocCfg, { recursive: true });
      const model = MODEL1.model.split(",")[0];
      const ocFor = (window) =>
        fs.writeFileSync(path.join(ocCfg, "opencode.json"), JSON.stringify({
          provider: {
            gate: {
              npm: "@ai-sdk/openai-compatible", name: "Gate",
              options: { baseURL: `${ctx.recUrl}/v1`, apiKey: "gate-local" },
              models: { [model]: { name: "Gate Model", limit: { context: window, output: 4096 } } },
            },
          },
          plugin: [path.join(ctx.cand, "dist/agent/opencode-native.js")],
          compaction: { auto: false },
        }, null, 2));
      ocFor(BIG_WINDOW);
      // #9384: opencode v1 installs its plugin dependency (@opencode-ai/plugin)
      // through a background npm/Arborist reify that Plugin.state JOINS (no
      // timeout) before it loads external plugins. That reify runs npm's
      // security audit, and the audit's MetavulnCalculator enumerates EVERY
      // version of every advised package — @opencode-ai/plugin's packument
      // carries thousands of nightly builds — so a cold-cache run burns 66s+
      // of CPU and multiple GB of RAM just to audit (measured: "loading
      // plugin" delayed +76s; host builds blow past 30GB). The audit result
      // is cached only AFTER it completes, so every timeout-killed run starts
      // over and never warms: the lane hangs forever. npm_config_audit=false
      // is npm's own --no-audit switch (the gate's own npm installs already
      // pass --no-audit): Arborist skips the audit step, the plugin itself
      // loads and runs unchanged. Verified in bili-gate:latest: hang → full
      // turn in ~8s against the real model.
      ctx.env = { ...ctx.baseEnv, BILLION_CONTEXT_NODE: process.execPath, npm_config_audit: "false" };
    },
    // see runLane: absorbs the v1 CLI's one-time storage migration
    async warmup(ctx) {
      const model = MODEL1.model.split(",")[0];
      const r = await shAsync((process.env.GATE_OC1_BIN || "opencode").trim(),
        ["run", "-m", `gate/${model}`, "--dangerously-skip-permissions", "Reply with the single word READY."],
        { cwd: ctx.workDir, env: ctx.env, timeout: 600_000 });
      // shAsync() reports a timeout as status null (it does not throw) — throw here so runLane logs "warmup failed"
      // instead of a misleading "warmup ok" when the turn actually died.
      if (r.status !== 0) throw new Error(`opencode warmup exited ${r.status ?? "timeout"}\n${(r.stderr || "").slice(-300)}`);
    },
    setWindow(ctx, w) {
      const file = path.join(ctx.laneDir, "xdg/config/opencode/opencode.json");
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      cfg.provider.gate.models[MODEL1.model.split(",")[0]].limit.context = w;
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
    },
    async turn(ctx, prompt, sid, tag) {
      const model = MODEL1.model.split(",")[0];
      const args = ["run", "-m", `gate/${model}`, "--dangerously-skip-permissions"];
      if (sid.v) args.push("-s", sid.v);
      args.push(prompt);
      const r = await shAsync((process.env.GATE_OC1_BIN || "opencode").trim(), args, { cwd: ctx.workDir, env: ctx.env, timeout: ctx.TMO });
      ctx.lastHostPid = r.pid;
      // v1 CLI does NOT print the session id — capture it from storage:
      // newest ses_*.json under $XDG_DATA_HOME/opencode/storage (message/ &
      // session_diff/ are both keyed by session id; the lane XDG is hermetic).
      if (!sid.v) {
        const stDir = path.join(ctx.laneDir, "xdg/data/opencode/storage");
        const files = fs.existsSync(stDir)
          ? fs.readdirSync(stDir, { recursive: true })
              .filter((f) => /^ses_[A-Za-z0-9_]+\.json$/.test(path.basename(f)))
              .map((f) => ({ f: path.basename(f), m: fs.statSync(path.join(stDir, f)).mtimeMs }))
              .sort((a, b) => b.m - a.m)
          : [];
        if (files[0]) sid.v = files[0].f.replace(/\.json$/, "");
      }
      return { ok: r.status === 0 && r.stdout.trim().length > 0, why: r.stderr.slice(-300) || `exit ${r.status}`, out: r.stdout, pid: r.pid };
    },
  },

  // ---- opencode2: V2 native lane, Responses-over-WebSocket --------------
  // Mirrors tests/e2e/e2e-opencode-responses-ws.test.ts: shim plugin DIR,
  // providers.openai.settings.transport=websocket, --standalone --auto --format json.
  // Host calibration uses `npx --yes @opencode/cli@2`; the container installs
  // it as `opencode2` (GATE_OC2_BIN="opencode2").
  opencode2: {
    type: "native", pluginAgent: "opencode",
    // Ephemeral native host (like pi/opencode): each `opencode run` is a fresh
    // process, so the phase-4 restart proof compares host PIDs. The marathon
    // drives the same fold + egress-DB verdict (no h_ ids) the pi lane gets.
    hostEphemeral: true,
    marathon: Number(process.env.GATE_MARATHON_CHUNKS || 36),
    async setup(ctx) {
      const shim = path.join(ctx.laneDir, "native-plugin");
      fs.mkdirSync(shim, { recursive: true });
      fs.writeFileSync(path.join(shim, "index.js"),
        `export { default } from ${JSON.stringify(pathToFileURL(path.join(ctx.cand, "dist/agent/opencode-native.js")).href)};\n`);
      ctx.ocCfgFile = path.join(ctx.laneDir, "xdg/config/opencode/opencode.json");
      fs.mkdirSync(path.dirname(ctx.ocCfgFile), { recursive: true });
      ctx.ocCfgCwd = path.join(ctx.workDir, "opencode.json");
      oc2WriteCfg(ctx, BIG_WINDOW, { pluginShim: shim });
      ctx.env = { ...ctx.baseEnv, ACP_AUTO_UPDATE: "0", BILLION_CONTEXT_NODE: process.execPath };
    },
    setWindow: oc2SetWindow,
    turn: oc2Turn,
  },

  // ---- opencode2review: review marathon on opencode2 (owner spec 2026-12-15)
  // A real multi-turn PR review (target: #8728) driven at the default 256k
  // window, no restarts, doubling as an egress-ledger reconciliation harness
  // (runReviewLane + scripts/gate/review-db-assert.mjs). Same #3461 upstream
  // caveat as opencode2 applies to turn completion; the reconciliation
  // assertions are host-side DB checks and always run.
  opencode2review: {
    type: "native", pluginAgent: "opencode",
    hostEphemeral: true,
    reviewLane: true,
    // opencode2 with transport=http speaks the Responses wire (#3461): the
    // upstream hop is POST /v1/responses — run3 proved the completions
    // expectation matched zero requests ("paths seen: POST /v1/responses").
    wireApi: "openai-responses",
    reviewTask: REVIEW_TASK_PR8728,
    async setup(ctx) {
      const shim = path.join(ctx.laneDir, "native-plugin");
      fs.mkdirSync(shim, { recursive: true });
      fs.writeFileSync(path.join(shim, "index.js"),
        `export { default } from ${JSON.stringify(pathToFileURL(path.join(ctx.cand, "dist/agent/opencode-native.js")).href)};\n`);
      ctx.ocCfgFile = path.join(ctx.laneDir, "xdg/config/opencode/opencode.json");
      fs.mkdirSync(path.dirname(ctx.ocCfgFile), { recursive: true });
      ctx.ocCfgCwd = path.join(ctx.workDir, "opencode.json");
      oc2WriteCfg(ctx, BIG_WINDOW, { pluginShim: shim });
      ctx.env = { ...ctx.baseEnv, ACP_AUTO_UPDATE: "0", BILLION_CONTEXT_NODE: process.execPath };
      writeReviewFixture(ctx);
    },
    setWindow: oc2SetWindow,
    turn: oc2Turn,
  },

  // ---- opencode2proxyreview: review marathon on opencode2 in PROXY mode ----
  // Same 6-turn review task and the same R1..R8 database reconciliation as
  // opencode2review, but the host loads NO plugin: model traffic goes through
  // the manually started bili proxy (/bili/ prefix), exactly like the
  // dsh-proxy / codex / claude prefix lanes. This is the record-only egress
  // shape (egressPlane ON, never armed — src/server/egress-lane-io.ts:162):
  // the host carries its own session identity (x-opencode-session-id,
  // src/session-id.ts:82-92), the plane records every row idless (msgid ''),
  // and the host-facing verdicts measure the proxy invariants —
  // R1 = identity discipline (no host msgid leaks), R5 = citation-space core
  // id, R6 = idless reply rows (review-db-assert.mjs --proxy).
  opencode2proxyreview: {
    type: "prefix", pluginAgent: "opencode",
    hostEphemeral: true,
    reviewLane: true,
    // Responses wire (transport=http, #3461) — same as opencode2review; the
    // recorder witnesses POST /v1/responses at the upstream hop.
    wireApi: "openai-responses",
    reviewTask: REVIEW_TASK_PR8728,
    async setup(ctx) {
      ctx.ocCfgFile = path.join(ctx.laneDir, "xdg/config/opencode/opencode.json");
      fs.mkdirSync(path.dirname(ctx.ocCfgFile), { recursive: true });
      ctx.ocCfgCwd = path.join(ctx.workDir, "opencode.json");
      // the host talks to the manually started bili proxy, never to bili's
      // self-spawned zone port: /bili/<recorder> mirrors the other prefix
      // lanes (dsh-proxy / codex / claude).
      const port = await freePort();
      ctx.proxyArgs = () => ({ port });
      oc2WriteCfg(ctx, BIG_WINDOW, { baseURL: `http://127.0.0.1:${port}/bili/${ctx.recUrl}/v1` });
      ctx.env = { ...ctx.baseEnv, ACP_AUTO_UPDATE: "0" };
      writeReviewFixture(ctx);
      await startManualProxy(ctx, { port });
    },
    setWindow: oc2SetWindow,
    turn: oc2Turn,
  },

  // ---- claude: prefix lane, anthropic wire -------------------------------
  claude: {
    type: "prefix", pluginAgent: "claude",
    async setup(ctx) {
      const port = await freePort();
      const cfgDir = path.join(ctx.laneDir, "claude-cfg");
      fs.mkdirSync(cfgDir, { recursive: true });
      // #9353: one identity per lane run — the wire header carries it, the
      // first turn's --session-id names the transcript with it (see
      // claudeLaneIdentity for why both are needed). The mint flag makes the
      // driver's bounded t1 retry RESUME the session instead of re-minting:
      // 2.0.76 rejects a duplicate --session-id ("Session ID ... is already
      // in use", exit 1 — verified against the pinned build), which would
      // silently kill the retry path.
      ctx.claudeIdentity = claudeLaneIdentity();
      ctx.claudeSessionMinted = false;
      // plugin install bakes ANTHROPIC_BASE_URL (zone port); we override with
      // our own managed block pointing at THIS lane's manual proxy.
      fs.writeFileSync(path.join(cfgDir, "settings.json"), JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/bili/${ctx.recUrl}`,
          ANTHROPIC_API_KEY: "gate-local",
          ANTHROPIC_AUTH_TOKEN: "gate-local",
          DISABLE_AUTO_COMPACT: "1",
          // #9353: the conversation identity on EVERY request (2.0.76 predates
          // the native x-claude-code-session-id header; the egress plane is
          // DEFAULT-ON and rejects identity-less requests — #309 identity
          // gate — so without this the whole lane 400s before the first fold).
          ANTHROPIC_CUSTOM_HEADERS: ctx.claudeIdentity.customHeaders,
        },
      }, null, 2));
      ctx.env = { ...ctx.baseEnv, CLAUDE_CONFIG_DIR: cfgDir, BILI_CLAUDE_NATIVE_PORT: String(port) };
      // Pass the hermetic CLAUDE_CONFIG_DIR to the manual proxy as well (startManualProxy
      // merges ctx.proxyEnv): the proxy's identity-harvest would otherwise fall back to the
      // operator's REAL ~/.claude — a hermeticity leak, and the claudereview harvest would
      // silently miss the lane's transcripts. The verdict is unchanged either way: the
      // anthropic msgid pin is pluginMode-gated (#4491), so proxy claude records idless.
      ctx.proxyEnv = { CLAUDE_CONFIG_DIR: cfgDir };
      ctx.proxyArgs = () => ({ port });
      await startManualProxy(ctx, { port });
    },
    async turn(ctx, prompt, sid, tag) {
      const args = ["-p"];
      // #9353: the FIRST t1 attempt mints the session identity (transcript
      // <uuid>.jsonl + the same UUID on the wire); every later turn — and the
      // driver's bounded t1 retry, which re-calls with the same tag once the
      // transcript exists — resumes it. settings.json keeps the same UUID
      // header on the wire, so egress_flow rows and the transcript scan stay
      // keyed alike either way.
      if (tag === "t1" && !ctx.claudeSessionMinted) {
        ctx.claudeSessionMinted = true;
        args.push("--session-id", ctx.claudeIdentity.sessionId);
      } else {
        args.push("--continue");
      }
      args.push(prompt);
      const r = await shAsync("claude", args, { cwd: ctx.workDir, env: ctx.env, timeout: ctx.TMO });
      return { ok: r.status === 0 && r.stdout.trim().length > 0, why: r.stderr.slice(-300) || `exit ${r.status}`, out: r.stdout };
    },
    // claude-code's unfoldable floor sits near SMALL_WINDOW — a fixed 24576
    // lands knife-edge (sometimes fits after fold, sometimes 502 fail-fast,
    // the real #2847 shape). Derive the small window from the LIVE t2-end
    // payload instead: force a ~12% fold that the session can actually pay.
    smallWindow: (ctx, lastP) => {
      const p = lastP > 0 ? lastP : 28000;
      return Math.min(32768, Math.max(16384, Math.ceil((p * 0.88) / 1024) * 1024));
    },
    // Small-window preflight compression on claude runs a multi-stage
    // distillation marathon (observed 297s of local preflight work for a
    // 170KiB history — the #3452 first-sight marathon shape); the shared
    // 300s turn budget SIGTERMs the CLI mid-preflight (t3/t4 exit 143,
    // turn artifacts empty, 'summarization aborted: client disconnected').
    // 600s keeps the lane asserting the fold path itself instead of racing
    // the summarizer.
    turnTimeoutMs: () => 600_000,
  },
};

// ---- codexreview / claudereview: PROXY-mode review marathons ----------------
// The same 6-turn PR #8728 review as opencode2review/opencode2proxyreview,
// driven by the REAL codex / claude-code CLIs against the /bili/ prefix door
// (no plugin — record-only plane). Both spread their base recipe (window
// setup, manual proxy, CLI invocation) and add the three things a review lane
// needs: the fixture + review task, a host-store reader (the message-growth
// checkpoint trigger), and session-id capture. The IDENTITY MODELS DIFFER and
// that is the crux of the verdicts:
//
//   codexreview  — WIRE-NATIVE LIFT. codex's /v1/responses input[] element ids
//     (self-minted msg_/fco_ uuidv7, provider-echoed rs_/fc_ verbatim) are
//     lifted by bili and ride VERBATIM into egress_flow.msgid (identity-codex.ts,
//     #8276/#8279; responsesWireIds on by default — rollout.ts — and NOT
//     pluginMode-gated, so a pure proxy codex turn lifts too). The ledger
//     CARRIES host ids, so R1 is the --identity verdict (lifted wire ids ride +
//     rollout JSONL reconciliation). The --proxy verdict ("no host msgid on any
//     row") would FALSE-FAIL on codex — it is not usable here.
//   claudereview — TRANSCRIPT HARVEST, LEDGER IDLESS. The harvest fires and
//     pins the transcript UUID (bili.log "identity-harvest ... pinned"), but
//     the anthropic msgid pin is pluginMode-gated (prepare-anthropic.ts:338,
//     #4491) — proxy claude has no msgid channel, so the pin is skipped and the
//     ledger stays IDLESS. R1 = the --proxy verdict (identity discipline: no
//     host msgid leaks). The harvest-to-ledger gap is a known OPEN DESIGN
//     QUESTION (tests/proxy-egress-e2e.test.ts arm C; #8797 may subsume it) —
//     deliberately NOT fixed here (out of scope; fixing it touches the
//     re-base guard / identity design).
RECIPES.codexreview = {
  ...RECIPES.codex,
  reviewLane: true,
  // review-db-assert.mjs --identity (wire-native R1 + optional R1b rollout
  // reconciliation); runReviewLane keys the verdict flags off this.
  reviewVerdict: "wire-ids",
  // names the host store for the lane's growth check + session recovery
  hostStoreKind: "codex-rollout",
  wireApi: "openai-responses",
  reviewTask: REVIEW_TASK_PR8728,
  hostCount: (ctx) => countRolloutItems(ctx.hostStorePath),
  async setup(ctx) {
    await RECIPES.codex.setup(ctx);
    writeReviewFixture(ctx);
  },
  // Mirrors the codex recipe's turn with TWO review-lane differences:
  //  (1) the base recipe keys `resume --last` off tag !== "t1", but the review
  //      lane tags turns rv1..rv6 — rv1 would resume against a PRISTINE
  //      CODEX_HOME (no rollout to resume -> hard fail). Count the lane's own
  //      turns instead: turn 1 fresh, later turns resume.
  //  (2) session-id capture: codex prints no session id anywhere; the rollout
  //      JSONL it persists under CODEX_HOME/sessions/ carries the thread UUID
  //      that the CLI sends as its `session-id` header — and the plane keys
  //      egress_flow rows under exactly that header value (src/session-id.ts
  //      roster, value verbatim). Scan for the newest rollout after turn 1.
  async turn(ctx, prompt, sid, tag) {
    const first = !ctx.rvTurns;
    ctx.rvTurns = (ctx.rvTurns || 0) + 1;
    const out = path.join(ctx.laneDir, `codex-${tag}.txt`);
    const args = ["exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--output-last-message", out];
    if (!first) args.push("resume", "--last");
    args.push(prompt);
    const r = await shAsync("codex", args, { cwd: ctx.workDir, env: ctx.env, timeout: ctx.TMO });
    const final = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : r.stdout;
    // Rescan until the rollout file is found: sid.v may already have been
    // recovered from egress_flow by the lane (plane fallback) while the scan
    // missed earlier — the rollout can still show up on a later turn, and
    // hostCount/R1b need its path even then.
    if (!sid.v || !ctx.hostStorePath) {
      const scan = codexRolloutScan(path.join(ctx.laneDir, "codex-home"));
      if (scan) { if (!sid.v) sid.v = scan.sid; ctx.hostStorePath = scan.file; }
    }
    return { ok: r.status === 0 && final.trim().length > 0, why: r.stderr.slice(-300) || `exit ${r.status}`, out: final };
  },
};

RECIPES.claudereview = {
  ...RECIPES.claude,
  reviewLane: true,
  // no reviewVerdict: the default --proxy verdict (idless identity discipline)
  hostStoreKind: "claude-transcript",
  wireApi: "anthropic-messages",
  reviewTask: REVIEW_TASK_PR8728,
  hostCount: (ctx) => countTranscriptMessages(ctx.hostStorePath),
  async setup(ctx) {
    await RECIPES.claude.setup(ctx);
    writeReviewFixture(ctx);
  },
  // Same first-turn guard as codexreview: the base recipe keys `--continue`
  // off tag !== "t1"; rv1 must run FRESH (a pristine CLAUDE_CONFIG_DIR has no
  // conversation to continue). Session-id capture: claude-code appends
  // transcripts to CLAUDE_CONFIG_DIR/projects/<encoded-cwd>/<sessionId>.jsonl
  // — the v4 UUID it also sends as x-claude-code-session-id, which is exactly
  // what the plane keys egress_flow rows under. Scan after turn 1.
  async turn(ctx, prompt, sid, tag) {
    const first = !ctx.rvTurns;
    ctx.rvTurns = (ctx.rvTurns || 0) + 1;
    const args = ["-p"];
    // #9353: rv1 runs fresh under the lane's --session-id identity (same
    // UUID the wire header carries — see claudeLaneIdentity); later turns
    // --continue.
    if (first) args.push("--session-id", ctx.claudeIdentity.sessionId);
    else args.push("--continue");
    args.push(prompt);
    const r = await shAsync("claude", args, { cwd: ctx.workDir, env: ctx.env, timeout: ctx.TMO });
    // Rescan-until-found, same as codexreview (sid.v may come from the lane's
    // egress_flow recovery while the transcript scan missed earlier turns).
    if (!sid.v || !ctx.hostStorePath) {
      const scan = claudeTranscriptScan(ctx.env.CLAUDE_CONFIG_DIR);
      if (scan) { if (!sid.v) sid.v = scan.sid; ctx.hostStorePath = scan.file; }
    }
    return { ok: r.status === 0 && r.stdout.trim().length > 0, why: r.stderr.slice(-300) || `exit ${r.status}`, out: r.stdout };
  },
};

// ---------------------------------------------------------------------------
// compress-health — a dedicated long-context compression canary. It reuses the
// reliable opencode v1 host (the chat wire folds reliably on this upstream; the
// opencode2 responses wire is env-blocked here, #3461) but runs a LONGER
// marathon (default 48 chunks vs 36; GATE_COMPRESS_CHUNKS to tune) so the
// session is driven well past the window and the egress plane must keep booking
// folds under sustained pressure. Verdicts are the shared ones — egress-db-assert
// .mjs (>= the marathon fold floor, row-for-row) plus the generic eg-mode
// calibration, plus the bili.log compression-health canary (compress-health-
// assert.mjs: context overflow / runaway usage% / refusal loops the DB
// assertions cannot see) — so this is the focused "does compression actually work on a long
// context" signal for ANY host (a dsh-specific recurrence stays the dsh lane's
// job). Chunk budget: GATE_COMPRESS_CHUNKS wins, else the gate-wide
// GATE_MARATHON_CHUNKS, else 48. Tuning below 12 flips marathonFast (fold floor
// drops 5->1 and the per-cycle fold assertion is skipped), weakening the canary.
const _chRaw = process.env.GATE_COMPRESS_CHUNKS;
const _chN = (_chRaw === undefined || _chRaw === "")
  ? (process.env.GATE_MARATHON_CHUNKS ? Number(process.env.GATE_MARATHON_CHUNKS) : 48)
  : Number(_chRaw);
if (AGENTS.includes("compress-health") && _chRaw !== undefined && _chRaw !== ""
    && (!Number.isInteger(_chN) || _chN < 1)) {
  console.error("[compress-health] GATE_COMPRESS_CHUNKS must be a positive integer, got " + JSON.stringify(_chRaw) + " - refusing to run a canary whose compression verdicts (phase 4 + egress-db-assert + eg-mode --fold-workload) would all be skipped");
  process.exit(2);
}
RECIPES["compress-health"] = {
  ...RECIPES.opencode,
  marathon: _chN,
};

// #9753 opencode2turn: opencode2review with the turn strategy ON, per-lane
// (biliCompress merges into writeWindow's bili.json — no global knob needed).
// Same 6-turn PR #8728 review; folds with recommendStrategy:"turn" + turnAligned
// so a run of GATE_AGENTS=opencode2review,opencode2turn is a baseline-vs-turn
// comparison under identical conditions. Review lane -> runReviewLane (R1..R8);
// the turn-mode preamble is verified by inspecting the lane's wire nudge.
RECIPES["opencode2turn"] = {
  ...RECIPES.opencode2review,
  reviewTask: REVIEW_TASK_PR9701,
  biliCompress: { turnAligned: true, recommendStrategy: "turn" },
};

async function main() {
  if (process.env.GATE_SKIP && process.env.GATE_SKIP.split(",").map((s) => s.trim()).includes("p")) {
    console.log("plugin-lanes: skipped (GATE_SKIP=p)");
    process.exit(0);
  }
  // Lanes are fully independent (own recorder port, XDG dirs, per-agent
  // BILI_ZONE_PORT ladder) and each agent is one model consumer at a time,
  // so they run concurrently to cut wall time. In-flight count is capped by
  // GATE_P_CONC (default 4) — combined with restart-lanes' default 2 that
  // keeps total concurrent consumers within the shared upstream's headroom.
  const PAR = Math.max(1, parseInt(process.env.GATE_P_CONC || "4", 10));
  const laneQueue = [...AGENTS];
  async function laneWorker() {
    while (laneQueue.length > 0) {
      const agent = laneQueue.shift();
      const recipe = RECIPES[agent];
      if (!recipe) { record(agent, "recipe", false, "unknown agent"); continue; }
      console.log(`\n===== plugin lane: ${agent} (${recipe.type}) =====`);
      try { await (recipe.reviewLane ? runReviewLane(agent, recipe) : runLane(agent, recipe)); } catch (e) {
        record(agent, "lane", false, String(e).slice(0, 400));
        const r = activeRec.get(agent);
        try { if (r) process.kill(-r.pid, "SIGKILL"); } catch {}
        activeRec.delete(agent);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(PAR, laneQueue.length) }, () => laneWorker()));
  // #3475: env-blocked lanes (upstream lacks the protocol door) keep their
  // degraded verdict — FAIL records from turn-dependent assertions are honest
  // output but excluded from the gate tally, mirroring the opencode2/#3461 rule.
  // Blocked lanes drop turn-dependent records from the tally: env-blocked
  // lanes keep their observable hard assertions (traffic, wire shape, tools,
  // claim), client-blocked lanes ran nothing so the whole lane drops out.
  const isTurnDependent = (name) => /completes|marker answered|self-calibrated|recalled|nudge reached|fold fired|model invoked|marathon|folds booked|egress DB rows|reply in egress_flow|R1 proxy identity discipline|R1 host\/egress ledger reconciliation|R1 wire-native identity|R1b rollout reconciliation|review ledger verdict|opencode\.db message growth|host store message growth|review session id captured/.test(name);
  const counted = results.filter((r) => {
    const b = BLOCKED.get(r.lane);
    if (!b) return true;
    return b.kind === "env" ? !isTurnDependent(r.name) : false;
  });
  const failed = counted.filter((r) => !r.ok);
  for (const [lane, b] of BLOCKED) console.log(`${b.kind.toUpperCase()}-BLOCKED [${lane}] ${b.reason}`);
  console.log(`\nplugin-lanes: ${counted.length - failed.length}/${counted.length} passed${BLOCKED.size ? ` (${[...BLOCKED.keys()].map((l) => `${l}:${BLOCKED.get(l).kind}`).join(", ")})` : ""}`);
  process.exit(failed.length ? 1 : 0);
}
// Import guard: restart-lanes.mjs imports { buildCorpus, CODEWORDS } from THIS
// file. An unguarded top-level main() would re-run the entire P-lane suite as an
// import side effect inside the restart-lanes process (2026-11-15 gate run:
// doubled dsh/pi P lanes in the same $WORK dirs -> npm ENOTEMPTY install races,
// a sibling pi recorder killed via the shared instance registry, and the
// side-effect suite's process.exit(1) becoming the R process's exit code).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
