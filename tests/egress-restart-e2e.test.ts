// tests/egress-restart-e2e.test.ts — #9103 egress-skip + restart-survival e2e (hermetic stub).
//
// Reproduces the user's flow (m02087) against a hermetic upstream stub through
// the [anchor+delta] incremental wire: chat → grow the context with a corpus →
// shrink the window + restart so the payload goes OVER the window (the gate
// Lane-A trick) → assert the #9103 skip holds: preflight does NOT run its fold
// gate on an egress-ledger session (skip log present, BLIND fold log absent),
// while the over-window ledger trigger folds via the flow table (blocks + D rows
// appear) → kill/restart → chat
// again → assert the skip fires again (the session latch survives the restart)
// and the flow ledger (egress_flow rows + integrity) SURVIVES.
//
// WHY this test used to assert a fold landing: before #9103 the egress session
// still ran preflight, whose blind-view fold "landed" blocks the flow table
// never knew about — the exact divergence #9103 removes (preflight never reads
// the op log; the outbound of an armed turn is the TABLE view, ~3.7× apart in
// tokens). Egress folding now belongs to the ledger: the model-driven compress
// path (#8887) books D+I into the flow table in one transaction — covered by
// tests/egress-record.test.ts ("fold shape = -D range + +I summary") and
// tests/c6-egress-seq-authority.test.ts, not here. The eg-mode over-window fold
// trigger (#9103 follow-up, egressLedgerOverwindowFold) folds the flow-table view
// when the ledger goes over the window and books D+I via bookEgressFoldToLedger —
// so blocks and D rows appear; the blind preflight fold loop still never runs.
//
// WHY the window is shrunk mid-run: the skip must be exercised under the
// conditions where preflight WOULD have folded — corpus mass over a shrunk
// window. Pushing a corpus does NOT fold on its own (recent-zone protection,
// #2847); the shrink is what makes the payload over-window, which is exactly
// what the gate Lane A does (scripts/release-gate-local.mjs ~:599-663).
//
// Drives a deterministic in-process upstream stub against a TEMPORARY database
// (the #9044 fork-e2e pattern). Hermetic = no live model, so it never skips and
// is CI-safe. The skip logic under test is corpus-mass + window-shrink driven,
// NOT reply-content driven; a real model's nondeterministic replies made this
// e2e flaky, so the stub replaces it. Run manually:
//
//   node --import tsx --test tests/egress-restart-e2e.test.ts
//
// Env knobs:
//   EGRESS_E2E_MODEL_ID     default stub-model (label only — the stub ignores it)
//   EGRESS_E2E_PROXY_PORT   default 19942 (avoid the gate's 19932)
//   EGRESS_E2E_WINDOW_BIG   default 65536 (initial window — corpus does not fold)
//   EGRESS_E2E_WINDOW_SMALL default 8192  (shrunk window — payload goes over it)
//   EGRESS_E2E_SECTIONS     default 150   (corpus size; ~100 tok/section)
//   EGRESS_E2E_KEEP=1       keep the scratch dir for post-mortem

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import http from "node:http";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pickCutIndex } from "../src/agent/envelope-client.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const MODEL_ID = process.env.EGRESS_E2E_MODEL_ID ?? "stub-model";
const PROXY_PORT = Number(process.env.EGRESS_E2E_PROXY_PORT ?? 19942);
const WINDOW_BIG = Number(process.env.EGRESS_E2E_WINDOW_BIG ?? 65536);
const WINDOW_SMALL = Number(process.env.EGRESS_E2E_WINDOW_SMALL ?? 8192);
const SECTIONS = Number(process.env.EGRESS_E2E_SECTIONS ?? 150);
const KEEP = process.env.EGRESS_E2E_KEEP === "1";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Hermetic upstream stub (#9044 fork-e2e pattern): a local HTTP server returning
// a deterministic, UNIQUE chat-completion per call. Uniqueness matters — egress
// capture rows dedup on content hash, so byte-identical replies would make the
// echoed reply reconcile against a DIFFERENT capture than the turn produced.
// The skip logic under test is corpus-mass + window-shrink driven, not
// reply-content driven, so a stub is fully sufficient (and stable). It also
// records the largest inbound body it sees: the forwarded outbound of an armed
// turn is the flow-table view (full history), NOT the client's delta cut — the
// size proves the table view was served and forwarded as-is.
async function startStubUpstream() {
  let replyN = 0;
  let maxBodyBytes = 0;
  const SUMMARY_BODY =
    "the corpus documents the egress plane: every inbound message is recorded as an immutable row in the flow table, the live view is materialized in the state table, and covered ranges fold into summary blocks that keep the compressed text reachable for the model and for decompress.";
  const upstream = http.createServer((req, res) => {
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
    });
    req.on("end", () => {
      maxBodyBytes = Math.max(maxBodyBytes, bytes);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chat_test",
        object: "chat.completion",
        model: MODEL_ID,
        choices: [{ index: 0, message: { role: "assistant", content: `answer-${++replyN}: ${SUMMARY_BODY}` }, finish_reason: "stop" }],
        // Decorative usage numbers — the fold decision is driven by the real
        // corpus mass + window-shrink, not by these fields.
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }));
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const addr = upstream.address();
  assert(addr && typeof addr === "object");
  const upstreamUrl = `http://127.0.0.1:${addr.port}`;
  return {
    upstreamUrl,
    maxBodyBytes: () => maxBodyBytes,
    close: async () => {
      upstream.close();
      upstream.closeIdleConnections?.();
      await once(upstream, "close");
    },
  };
}

// A structured corpus with unique per-section markers (S01…) so the forwarded
// table view can be traced back to the content it carries.
function makeCorpus(sections: number): string {
  const out: string[] = [];
  for (let i = 1; i <= sections; i++) {
    const s = String(i).padStart(3, "0");
    out.push(
      `SECTION S${s}. The egress plane records every inbound message as an immutable row in the flow ` +
        `table, materializes the live view in the state table, and folds covered ranges into summary ` +
        `blocks. Section S${s} documents how a fold's D operations retire the covered originals while the ` +
        `summary carrier keeps the compressed text reachable for the model and for decompress. The block ` +
        `plane mirrors the message plane so a restart can rebuild the kernel view from durable rows alone.`,
    );
  }
  return out.join("\n");
}

interface Ctx {
  scratch: string;
  dbPath: string;
  biliLog: string;
  childEnv: NodeJS.ProcessEnv;
  sqlRO: (stmt: string) => string;
  count: (table: string, where?: string) => number;
  integrity: () => boolean;
  writeConfig: (window: number) => void;
  startProxy: (logName: string) => void;
  stopProxy: () => Promise<void>;
}

function makeCtx(tag: string, upstreamUrl: string): Ctx {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `egress-e2e-${tag}-`));
  for (const d of ["xdg/state", "xdg/cache", "xdg/data", "sessions"]) fs.mkdirSync(path.join(scratch, d), { recursive: true });
  const dbPath = path.join(scratch, "sessions", "index.db");
  const biliLog = path.join(scratch, "xdg/state/billion-context/bili.log");
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    BILI_CONFIG_FILE: path.join(scratch, "bili.json"),
    BILI_SESSIONS_DIR: path.join(scratch, "sessions"),
    XDG_STATE_HOME: path.join(scratch, "xdg/state"),
    XDG_CACHE_HOME: path.join(scratch, "xdg/cache"),
    XDG_DATA_HOME: path.join(scratch, "xdg/data"),
    ACP_LOG_FILE: "",
    BILI_PROVIDER_REWRITES: "",
    PI_PROVIDER: "",
    BILI_GATE_KEY: "gate-local",
    BILI_PERSIST_ZSTD: "0",
    // egress op-log (egress_flow/egress_block_state) rides the unified
    // index.db sidecar; default "legacy" mode never opens it, so the flow
    // assertions would read a missing DB. Full mode = index.db is the load
    // path (legacy JSON still written). See config.ts storage.unified.
    BILI_STORAGE_UNIFIED: "full",
    BILI_UPSTREAM_FIRST_BYTE_MS: "120000",
  };
  const writeConfig = (window: number) =>
    fs.writeFileSync(
      path.join(scratch, "bili.json"),
      JSON.stringify(
        {
          providers: { [upstreamUrl]: { models: { [MODEL_ID]: { context: window, output: 2048 } } } },
          rollout: { features: { egressPlane: true } },
          modelContextWindow: { [MODEL_ID]: { context: window, output: 2048 } },
        },
        null,
        2,
      ),
    );
  // Read the egress tables straight off index.db with node:sqlite (the repo
  // convention — tests/egress-fork-host-e2e.test.ts uses the same seam). The
  // sqlite3 CLI is NOT guaranteed present on the CI runners (notably the
  // windows-latest legs), so shelling out to it would make every count() return
  // -1 there. busy_timeout mirrors the old CLI's ".timeout 8000" so a transient
  // write lock from the still-running proxy waits instead of failing.
  const sqlRO = (stmt: string): string => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 8000");
      const rows = db.prepare(stmt).all() as Record<string, unknown>[];
      return rows.map((row) => Object.values(row).map((v) => (v === null ? "" : String(v))).join("|")).join("\n");
    } finally {
      db.close();
    }
  };
  const count = (table: string, where = "") => {
    try {
      return Number(sqlRO(`SELECT COUNT(*) FROM ${table}${where ? ` WHERE ${where}` : ""}`));
    } catch {
      return -1;
    }
  };
  const integrity = () => {
    try {
      return sqlRO("PRAGMA integrity_check;").split("\n")[0] === "ok";
    } catch {
      return false;
    }
  };
  let proxy: ChildProcess | null = null;
  const procAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const portBusy = async () => {
    try {
      await fetch(`http://127.0.0.1:${PROXY_PORT}/__bili/status`, { signal: AbortSignal.timeout(700) });
      return true;
    } catch {
      return false;
    }
  };
  const waitPortFree = async (secs = 15) => {
    for (let i = 0; i < secs * 2; i++) {
      if (!(await portBusy())) return true;
      await sleep(500);
    }
    return false;
  };
  const stopProxy = async () => {
    if (!proxy) return;
    const pid = proxy.pid!;
    try {
      proxy.kill("SIGTERM");
    } catch {}
    for (let i = 0; i < 12 && procAlive(pid); i++) await sleep(250);
    if (procAlive(pid)) {
      // Process-group kill is POSIX-only; on Windows
      // process.kill(-pid) throws and the proxy.kill() fallback terminates the
      // (single) proxy process via TerminateProcess. The detached spawn is what
      // makes the group-kill work on POSIX; the ladder degrades on Windows.
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          proxy.kill("SIGKILL");
        } catch {}
      }
    }
    for (let i = 0; i < 20 && procAlive(pid); i++) await sleep(250);
    proxy = null;
    await waitPortFree();
  };
  const startProxy = (logName: string) => {
    const out = fs.openSync(path.join(scratch, logName), "a");
    proxy = spawn(process.execPath, [path.join(REPO, "dist/index.js"), "start", "--host", "127.0.0.1", "--port", String(PROXY_PORT)], {
      detached: true,
      stdio: ["ignore", out, out],
      env: childEnv,
      cwd: scratch,
    });
    fs.closeSync(out);
    proxy.unref();
  };
  return { scratch, dbPath, biliLog, childEnv, sqlRO, count, integrity, writeConfig, startProxy, stopProxy };
}

async function waitHealth(secs = 90): Promise<boolean> {
  for (let i = 0; i < secs; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PROXY_PORT}/__bili/status`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch {}
    await sleep(1000);
  }
  return false;
}

// Lane-E-style scripted client on the [anchor+delta] incremental wire
// (#8994/#9041), against the hermetic stub upstream. The client sends an
// ORDINARY openai-wire body and truncates the conversation to the [anchor+delta]
// window the server's incremental probe expects. The cut is the production
// pickCutIndex — the later of the last #9041 wire anchor (the
// `<bili-anchor rid="N">` the server appends to every booked reply) and the
// last dir="res" reply tag — the exact choice the server's fork point makes
// (probeFromScan), so the client's cut and the server's fork never disagree.
// No anchor yet (the first turn of a conversation) = ship the FULL body, which
// the server full-parses. The same client instance spans the proxy restarts:
// the cut re-derives from the conversation the client already holds each turn
// (idless — no ack, no on-disk boundary), so it survives kill/restart between
// the test phases untouched. What this file actually asserts is that the #9103
// skip holds across the restarts and the flow LEDGER survives the kill/restart;
// whether the server still accepts the re-derived cut after a cold rebuild is
// pinned at the unit level by tests/incremental-lane.test.ts (cold-rebuild /
// divergent-resync), which this e2e complements rather than re-proves.
function envClient(sid: string, upstreamUrl: string) {
  const conv: Array<{ role: string; content: string }> = [];
  const post = async (label: string) => {
    const cut = pickCutIndex(conv, "openai");
    const messages = cut >= 0 ? conv.slice(cut) : conv.slice();
    const apiUrl = `http://127.0.0.1:${PROXY_PORT}/bili/${upstreamUrl}/v1/chat/completions`;
    const resp = await fetch(apiUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": sid },
      body: JSON.stringify({ model: MODEL_ID, stream: false, messages }),
      signal: AbortSignal.timeout(600000),
    });
    const text = await resp.text();
    if (resp.status !== 200) throw new Error(`[${label}] HTTP ${resp.status}: ${text.slice(0, 300)}`);
    const j = JSON.parse(text);
    return { content: j.choices?.[0]?.message?.content ?? "" };
  };
  return {
    conv,
    user: async (text: string, label: string) => {
      conv.push({ role: "user", content: text });
      return post(label);
    },
    assistant: (text: string) => conv.push({ role: "assistant", content: text || "(no text)" }),
    post,
  };
}

test("egress restart-survival e2e (hermetic stub): #9103 preflight skip holds across window-shrink and kill/restart; flow ledger survives", async (t) => {
  const stub = await startStubUpstream();
  const SUFFIX = Date.now().toString(36);
  const SESSION = `e2e-survival-${SUFFIX}`;
  const ctx = makeCtx(SUFFIX, stub.upstreamUrl);
  const client = envClient(SESSION, stub.upstreamUrl);
  const corpus = makeCorpus(SECTIONS); // ~SECTIONS*100 tok
  const half = Math.ceil(corpus.length / 2);
  const flowI = () => ctx.count("egress_flow", `session_id='${SESSION}' AND row_type='I'`);
  const flowD = () => ctx.count("egress_flow", `session_id='${SESSION}' AND row_type='D'`);
  const blocks = () => ctx.count("egress_block_state", `session_id='${SESSION}'`);
  // The #9103 skip marker and the preflight fold-loop marker, both written to
  // the same bili.log (appended across restarts — the scratch is shared).
  const SKIP_MARKER = "[preflight] skipped";
  const FOLD_MARKER = "preflight compressing before forward";
  const readLog = () => {
    try {
      return fs.existsSync(ctx.biliLog) ? fs.readFileSync(ctx.biliLog, "utf8") : "";
    } catch {
      return "";
    }
  };
  const countLog = (marker: string) => readLog().split(marker).length - 1;
  const waitLog = async (marker: string, secs = 10) => {
    for (let i = 0; i < secs * 4; i++) {
      if (countLog(marker) > 0) return true;
      await sleep(250);
    }
    return false;
  };
  const dump = (tag: string) => {
    try {
      t.diagnostic(`[${tag}] flowI=${flowI()} flowD=${flowD()} blocks=${blocks()} skipLogs=${countLog(SKIP_MARKER)} foldLogs=${countLog(FOLD_MARKER)} maxBody=${stub.maxBodyBytes()}`);
    } catch (e) {
      t.diagnostic(`[${tag}] dump failed: ${String(e).slice(0, 120)}`);
    }
  };

  try {
    // ---- Phase 0: big window, two short chat turns — only I rows, no fold ---
    ctx.writeConfig(WINDOW_BIG);
    ctx.startProxy("proxy.log");
    assert.ok(await waitHealth(), "proxy (big window) never became healthy");

    const r1 = await client.user("Reply with exactly: OK1", "r1");
    client.assistant(r1.content);
    const r2 = await client.user("Reply with exactly: OK2", "r2");
    client.assistant(r2.content);
    await sleep(500);
    dump("phase0-chat");
    assert.ok(flowI() >= 4, `phase 0 should have I rows, got ${flowI()}`);
    assert.equal(blocks(), 0, "phase 0 (pre-fold) must have NO blocks yet");
    assert.ok(ctx.integrity(), "integrity ok after phase 0");

    // ---- Phase 1: grow the context with a corpus (big window — no fold yet) --
    const c1 = await client.user(`Read and remember this corpus (do not summarize yet), part 1:\n\n${corpus.slice(0, half)}`, "c1");
    client.assistant(c1.content);
    const c2 = await client.user(`Read and remember this corpus (do not summarize yet), part 2:\n\n${corpus.slice(half)}`, "c2");
    client.assistant(c2.content);
    // Age the corpus off the recent zone so the later shrink sees real mass.
    for (let i = 1; i <= 2; i++) {
      const a = await client.user(`Acknowledge briefly (one word), age turn ${i}.`, `age${i}`);
      client.assistant(a.content);
    }
    await sleep(500);
    dump("phase1-corpus-bigwindow");
    assert.equal(blocks(), 0, `corpus under the BIG window must NOT fold yet (recent zone), got ${blocks()} blocks`);
    assert.ok(flowI() >= 8, `phase 1 should have accumulated I rows, got ${flowI()}`);
    // The forwarded outbound is the flow-table view (full history), not the
    // client's delta cut — the corpus mass must show up in the stub's inbound.
    assert.ok(stub.maxBodyBytes() > 32768, `the table view must be forwarded whole, saw max ${stub.maxBodyBytes()} body bytes (corpus ${corpus.length} chars)`);

    // ---- Phase 2: shrink the window + restart → the payload goes OVER it ----
    ctx.writeConfig(WINDOW_SMALL);
    await ctx.stopProxy();
    ctx.startProxy("proxy2.log");
    assert.ok(await waitHealth(), "proxy (small window) never became healthy");
    const skipLogsBefore = countLog(SKIP_MARKER);

    const flowIBeforeFold = flowI();
    const blocksBeforeFold = blocks();
    const flowDBeforeFold = flowD();
    const foldTurn = await client.user("Without reading anything new or calling tools, reply with exactly: OK-FOLDED", "fold");
    client.assistant(foldTurn.content);
    await sleep(1500);
    dump("phase2-post-shrink");

    // #9103: the egress-ledger session skips the preflight fold gate — the
    // skip log lands and the BLIND fold loop never runs (FOLD_MARKER absent), but
    // the over-window ledger trigger (#9103 follow-up) folds via the flow table.
    assert.ok(await waitLog(SKIP_MARKER), "the #9103 skip log must land for the over-window egress turn");
    assert.ok(countLog(SKIP_MARKER) > skipLogsBefore, "the skip must fire for THIS turn (post-restart), not only earlier phases");
    assert.equal(countLog(FOLD_MARKER), 0, "preflight must not run its fold loop on an egress session");
    assert.ok(blocks() > blocksBeforeFold, `the over-window ledger trigger must fold (#9103 follow-up): blocks ${blocksBeforeFold} -> ${blocks()}`);
    assert.ok(flowD() > flowDBeforeFold, `the trigger must book D+I into the flow table (#9103): D rows ${flowDBeforeFold} -> ${flowD()}`);
    assert.ok(flowI() > flowIBeforeFold, `the turn must still be recorded in the flow table (${flowIBeforeFold} -> ${flowI()} I rows) — the skip does not stop ledger recording`);
    // NOTE: the over-window ledger trigger (egressLedgerOverwindowFold) folds the
    // flow-table view and books D+I into egress_flow in one transaction
    // (bookEgressFoldToLedger, the #8887 path) — so blocks and D rows DO appear
    // here now. The BLIND preflight fold loop still never runs (FOLD_MARKER above
    // stays 0): eg-mode folding belongs to the ledger, driven by the ledger view,
    // not the blind preflight view. The model-driven compress path (#8887) is
    // covered by tests/egress-record.test.ts and tests/c6-egress-seq-authority.
    t.diagnostic(`phase2: skip fired (logs=${countLog(SKIP_MARKER)}), fold logs=${countLog(FOLD_MARKER)}, blocks=${blocks()}`);
    assert.ok(ctx.integrity(), "integrity ok after the skipped turn");

    // ---- Phase 3: kill/restart, then chat — skip + ledger must SURVIVE -----
    await ctx.stopProxy();
    ctx.startProxy("proxy3.log");
    assert.ok(await waitHealth(), "proxy (post-restart) never became healthy");
    const skipLogsBeforeR3 = countLog(SKIP_MARKER);
    const flowIBeforeR3 = flowI();
    const r3 = await client.user("Reply with exactly: OK3", "r3");
    client.assistant(r3.content);
    await sleep(1500);
    dump("phase3-post-restart");

    assert.ok(await waitLog(SKIP_MARKER, 10), "the skip log must still be reachable after restart");
    assert.ok(countLog(SKIP_MARKER) > skipLogsBeforeR3, "the session latch must survive the restart — the skip must fire again");
    assert.equal(countLog(FOLD_MARKER), 0, "preflight must stay skipped after the restart");
    assert.ok(blocks() > 0, `the fold must survive the restart (blocks=${blocks()})`);
    assert.ok(flowI() > flowIBeforeR3, `the flow ledger must survive and keep growing across the restart (${flowIBeforeR3} -> ${flowI()})`);
    assert.ok(flowD() > 0, `the D rows must survive the restart (D=${flowD()})`);
    t.diagnostic(`phase3: skip fired again (logs=${countLog(SKIP_MARKER)}), fold logs=${countLog(FOLD_MARKER)}, flowI=${flowI()}`);
    assert.ok(ctx.integrity(), "integrity ok after restart + chat");

    // ---- Diagnostic dump (always, for post-mortem) -------------------------
    try {
      const logTail = readLog().split("\n").filter((l) => l.includes("acp-compress-obs") || l.includes("preflight") || l.includes("nudge") || l.includes("egress-authority")).slice(-12).join("\n");
      t.diagnostic(`log tail:\n${logTail}`);
    } catch {}
  } finally {
    await ctx.stopProxy();
    await stub.close();
    if (KEEP) {
      t.diagnostic(`scratch kept at ${ctx.scratch}`);
    } else {
      try {
        fs.rmSync(ctx.scratch, { recursive: true, force: true });
      } catch {}
    }
  }
});
