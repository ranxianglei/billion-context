// tests/egress-restart-e2e.test.ts — #8312 model-based restart-survival e2e.
//
// Reproduces the user's flow (m02087) against a REAL model through the envelope
// wire: chat → grow the context with a corpus → shrink the window + restart so
// a FOLD fires (the corpus is now old enough to fold, the gate Lane-A trick) →
// assert the fold landed in the egress tables (blocks + D ops + summary,
// block/D aligned) → kill/restart → chat again → assert the fold artifacts
// SURVIVE the restart (the #8319 ratchet / B2 verbatim-restart the hide-consumed
// broad fix and the verbatim-block carry-forward address).
//
// WHY the window is shrunk mid-run: pushing a corpus does NOT fold on its own —
// the corpus mass sits in the protected recent zone (#2847 fail-fast). The fold
// only fires once the window shrinks under an already-aged corpus and the next
// turn's input exceeds the new (smaller) window. That is exactly what the gate
// Lane A does (scripts/release-gate-local.mjs ~:599-663).
//
// Drives a real model (default sglang :8499) against a TEMPORARY database. It
// SKIPS entirely when the model is unreachable, so it is CI-safe. Run manually:
//
//   node --import tsx --test tests/egress-restart-e2e.test.ts
//
// Env knobs:
//   EGRESS_E2E_MODEL_URL    default http://127.0.0.1:8499
//   EGRESS_E2E_MODEL_ID     default qwen4-35b-a3b
//   EGRESS_E2E_PROXY_PORT   default 19942 (avoid the gate's 19932)
//   EGRESS_E2E_WINDOW_BIG   default 65536 (initial window — corpus does not fold)
//   EGRESS_E2E_WINDOW_SMALL default 8192  (shrunk window — fold fires against it)
//   EGRESS_E2E_SECTIONS     default 150   (corpus size; ~100 tok/section)
//   EGRESS_E2E_KEEP=1       keep the scratch dir for post-mortem

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const REPO = path.resolve(import.meta.dirname, "..");
const MODEL_URL = process.env.EGRESS_E2E_MODEL_URL ?? "http://127.0.0.1:8499";
const MODEL_ID = process.env.EGRESS_E2E_MODEL_ID ?? "qwen4-35b-a3b";
const PROXY_PORT = Number(process.env.EGRESS_E2E_PROXY_PORT ?? 19942);
const WINDOW_BIG = Number(process.env.EGRESS_E2E_WINDOW_BIG ?? 65536);
const WINDOW_SMALL = Number(process.env.EGRESS_E2E_WINDOW_SMALL ?? 8192);
const SECTIONS = Number(process.env.EGRESS_E2E_SECTIONS ?? 150);
const KEEP = process.env.EGRESS_E2E_KEEP === "1";
const API_URL = `http://127.0.0.1:${PROXY_PORT}/bili/${MODEL_URL}/v1/chat/completions`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function modelReachable(): Promise<boolean> {
  try {
    const r = await fetch(`${MODEL_URL}/v1/models`, { signal: AbortSignal.timeout(4000) });
    return r.ok;
  } catch {
    return false;
  }
}

// A structured corpus with unique per-section markers (S01…) so a fold's covered
// range can be traced back to the content it retired.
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

function makeCtx(tag: string): Ctx {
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
    BILI_UPSTREAM_FIRST_BYTE_MS: "120000",
  };
  const writeConfig = (window: number) =>
    fs.writeFileSync(
      path.join(scratch, "bili.json"),
      JSON.stringify(
        {
          providers: { [MODEL_URL]: { models: { [MODEL_ID]: { context: window, output: 2048 } } } },
          rollout: { features: { egressPlane: true, pluginEnvelope: true } },
          modelContextWindow: { [MODEL_ID]: { context: window, output: 2048 } },
        },
        null,
        2,
      ),
    );
  const sqlRO = (stmt: string) => execFileSync("sqlite3", [`file:${dbPath}?mode=ro`, "-cmd", ".timeout 8000", stmt], { encoding: "utf8", timeout: 15000 }).trim();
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

// Lane-E-style scripted envelope client (discussions/7978 v5), real model. The
// same client instance spans proxy restarts: ackedId persists, so every turn
// after the first is an APPEND (anchorId = the acked element; create is the
// FIRST-MESSAGE bootstrap only — a create on a live ledger dies with 400
// envelope_create_not_first, owner ruling 2026-12-15, so a 400 fault here
// surfaces instead of silently re-seeding).
function envClient(sid: string) {
  const entries: Array<{ id: string; msg: { role: string; content: string } }> = [];
  let n = 0;
  let ackedId: string | null = null;
  let faultStreak = 0;
  const shape = () => {
    const at = ackedId === null ? -1 : entries.findIndex((e) => e.id === ackedId);
    if (ackedId !== null && at >= 0 && at < entries.length - 1) return { v: 1, cmd: "append", anchorId: ackedId, entries: entries.slice(at + 1) };
    return { v: 1, cmd: "create", entries: entries.slice() };
  };
  const post = async (label: string) => {
    const env = shape();
    const sentIds = entries.map((e) => e.id);
    const lastId = sentIds[sentIds.length - 1];
    const resp = await fetch(API_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": sid },
      body: JSON.stringify({ model: MODEL_ID, stream: false, x_bili_env: env }),
      signal: AbortSignal.timeout(180000),
    });
    const text = await resp.text();
    if (resp.status === 400 && resp.headers.get("x-bili-env-fault")) {
      if (++faultStreak > 3) throw new Error(`envelope fault 400 x${faultStreak}: ${text.slice(0, 300)}`);
      ackedId = null;
      return post(label);
    }
    faultStreak = 0;
    if (resp.status !== 200) throw new Error(`[${label}] envelope HTTP ${resp.status}: ${text.slice(0, 300)}`);
    const j = JSON.parse(text);
    const out = j.choices?.[0]?.message?.content ?? "";
    const ack = resp.headers.get("x-bili-ack") ?? "";
    if (/^\d+,\d+$/.test(ack) && Number(ack.split(",")[0]) > 0) ackedId = lastId;
    return { content: out, env, sentIds, ack };
  };
  const push = (msg: { role: string; content: string }) => {
    const id = `${msg.role[0]}${++n}`;
    entries.push({ id, msg });
    return id;
  };
  return {
    entries,
    user: async (text: string, label: string) => {
      push({ role: "user", content: text });
      return post(label);
    },
    assistant: (text: string) => push({ role: "assistant", content: text || "(no text)" }),
    post,
  };
}

test("egress restart-survival e2e (real model): fold lands after window-shrink, survives kill/restart", async (t) => {
  if (!(await modelReachable())) {
    t.skip(`model ${MODEL_URL} unreachable — e2e needs a live model`);
    return;
  }
  const SUFFIX = Date.now().toString(36);
  const SESSION = `e2e-survival-${SUFFIX}`;
  const ctx = makeCtx(SUFFIX);
  const client = envClient(SESSION);
  const corpus = makeCorpus(SECTIONS); // ~SECTIONS*100 tok
  const half = Math.ceil(corpus.length / 2);
  const flowI = () => ctx.count("egress_flow", `session_id='${SESSION}' AND row_type='I'`);
  const flowD = () => ctx.count("egress_flow", `session_id='${SESSION}' AND row_type='D'`);
  const blocks = () => ctx.count("egress_block_state", `session_id='${SESSION}'`);
  const summaryBlocks = () =>
    ctx.count("egress_block_state", `session_id='${SESSION}' AND (payload LIKE '%summary%' OR payload LIKE '%Compressed%' OR payload LIKE '%"text"%')`);
  const compressCall = () => ctx.count("egress_flow", `session_id='${SESSION}' AND bytes LIKE '%"toolName":"compress"%'`);
  // A block is ACTIVE when its payload carries "active":true. An active block is
  // the reachable summary — the #8319 bug deactivated it (orphaned compress
  // carrier → fold exempt lost → summary stranded). Asserting one stays active
  // across the restart is the direct regression guard for that.
  const activeBlocks = () => ctx.count("egress_block_state", `session_id='${SESSION}' AND payload LIKE '%"active":true%'`);
  const dump = (tag: string) => {
    try {
      t.diagnostic(`[${tag}] flowI=${flowI()} flowD=${flowD()} blocks=${blocks()} active=${activeBlocks()} blockFlow=${ctx.count("egress_block_flow", `session_id='${SESSION}'`)} compressCall=${compressCall()} summary=${summaryBlocks()}`);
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
    assert.equal(flowD(), 0, "phase 0 (pre-fold) must have ZERO D ops — only I rows");
    assert.ok(flowI() >= 4, `phase 0 should have I rows, got ${flowI()}`);
    assert.equal(blocks(), 0, "phase 0 (pre-fold) must have NO blocks yet");
    assert.ok(ctx.integrity(), "integrity ok after phase 0");

    // ---- Phase 1: grow the context with a corpus (big window — no fold yet) --
    const c1 = await client.user(`Read and remember this corpus (do not summarize yet), part 1:\n\n${corpus.slice(0, half)}`, "c1");
    client.assistant(c1.content);
    const c2 = await client.user(`Read and remember this corpus (do not summarize yet), part 2:\n\n${corpus.slice(half)}`, "c2");
    client.assistant(c2.content);
    // Age the corpus off the recent zone so the later shrink can fold it.
    for (let i = 1; i <= 2; i++) {
      const a = await client.user(`Acknowledge briefly (one word), age turn ${i}.`, `age${i}`);
      client.assistant(a.content);
    }
    await sleep(500);
    dump("phase1-corpus-bigwindow");
    assert.equal(blocks(), 0, `corpus under the BIG window must NOT fold yet (recent zone), got ${blocks()} blocks`);
    assert.ok(flowI() >= 8, `phase 1 should have accumulated I rows, got ${flowI()}`);

    // ---- Phase 2: shrink the window + restart → the aged corpus now folds ----
    ctx.writeConfig(WINDOW_SMALL);
    await ctx.stopProxy();
    ctx.startProxy("proxy2.log");
    assert.ok(await waitHealth(), "proxy (small window) never became healthy");

    const foldTurn = await client.user("Without reading anything new or calling tools, reply with exactly: OK-FOLDED", "fold");
    client.assistant(foldTurn.content);
    await sleep(1500);
    dump("phase2-post-fold");

    const blocksAfterFold = blocks();
    const dAfterFold = flowD();
    assert.ok(blocksAfterFold > 0, `fold must create blocks after the window-shrink, got ${blocksAfterFold} (corpus too small for WINDOW_SMALL=${WINDOW_SMALL}? raise EGRESS_E2E_SECTIONS or lower WINDOW_SMALL)`);
    assert.ok(dAfterFold >= 1, `fold must retire covered originals as D ops, got ${dAfterFold}`);
    assert.ok(summaryBlocks() > 0, "fold summary must be present in the block payload");
    // NOTE: a preflight fold emits NO compress tool call, so freshFold=false and
    // the fold's own turn retires the covered originals (D) — the blocks are
    // transiently inactive here (sync.ts:221 !stillPresent && !freshFold). The
    // restart rebuild re-derives presence and re-activates them; the ACTIVE
    // guard therefore lives in phase 3. (Model-driven compress — the actual
    // #8319 path with a visible compress carrier — is covered by the
    // hide-consumed unit tests, which keep freshFold true so blocks stay active.)
    t.diagnostic(`phase2 active blocks (transient for a preflight fold): ${activeBlocks()} of ${blocksAfterFold}`);
    assert.ok(ctx.integrity(), "integrity ok after fold");

    // ---- Phase 3: kill/restart, then chat — fold artifacts must SURVIVE -----
    await ctx.stopProxy();
    ctx.startProxy("proxy3.log");
    assert.ok(await waitHealth(), "proxy (post-restart) never became healthy");
    const r3 = await client.user("Reply with exactly: OK3", "r3");
    client.assistant(r3.content);
    await sleep(1500);
    dump("phase3-post-restart");

    assert.ok(blocks() >= blocksAfterFold, `blocks must survive the restart (was ${blocksAfterFold}, now ${blocks()})`);
    assert.ok(summaryBlocks() > 0, "fold summary must survive the restart");
    assert.ok(activeBlocks() > 0, `the active summary block must survive the restart (the #8319 guard), got ${activeBlocks()} active of ${blocks()}`);
    t.diagnostic(`compress-carrier rows in flow after fold: ${compressCall()} (preflight folds emit none; model-driven compress carriers are covered by the hide-consumed unit tests)`);
    assert.ok(ctx.integrity(), "integrity ok after restart + chat");

    // ---- Diagnostic dump (always, for post-mortem) -------------------------
    try {
      t.diagnostic(`D ops:\n${ctx.sqlRO(`SELECT op_seq, row_type, substr(payload,1,60) FROM egress_flow WHERE session_id='${SESSION}' AND row_type='D' ORDER BY op_seq;`)}`);
      t.diagnostic(`blocks:\n${ctx.sqlRO(`SELECT block_id, pos, op_seq, flow_op_seq, payload LIKE '%"active":true%' AS active, length(payload) FROM egress_block_state WHERE session_id='${SESSION}' ORDER BY pos;`)}`);
      const logTail = fs.existsSync(ctx.biliLog)
        ? fs.readFileSync(ctx.biliLog, "utf8").split("\n").filter((l) => l.includes("acp-compress-obs") || l.includes("preflight") || l.includes("nudge")).slice(-10).join("\n")
        : "(no log)";
      t.diagnostic(`fold log:\n${logTail}`);
    } catch {}
  } finally {
    await ctx.stopProxy();
    if (KEEP) {
      t.diagnostic(`scratch kept at ${ctx.scratch}`);
    } else {
      try {
        fs.rmSync(ctx.scratch, { recursive: true, force: true });
      } catch {}
    }
  }
});