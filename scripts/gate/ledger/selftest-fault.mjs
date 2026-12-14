#!/usr/bin/env node
// selftest-fault.mjs — fault-tolerance probe (CI-safe: stub upstream, no model,
// no 8299). Drives a REAL built bili against a scriptable stub upstream and
// pins the 400/500 recovery ladders that only surface under upstream failure:
//
//   F1  upstream 500 → verbatim passthrough (no retry — documented behavior)
//   F2  AM thinking-only completed turn → loop degenerate auto-retry
//       (#732/#821): the loop re-fetches ONCE with the continuation nudge;
//       the nudge rides the egress body (A11's detection plane).
//   F3  first-byte latency injection (delayMs) → passthrough, elapsed >= delay
//   F4  400 that names a context-overflow wall + prompt_cache_key → #4124
//       exoneration: the #2645 A/B probe is SKIPPED (the key is not the fault)
//   F5  AM 400 "signature ... required" on unsigned thinking blocks → #5998
//       strip-and-retry, accept, LEARN strict posture for the session, then
//       proactively strip on the next turn (no second 400).
//
// Exit 0 = all green; non-zero = failures listed.

import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, readdirSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { startStubUpstream } from "./stubs/upstream.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO = path.resolve(HERE, "..", "..", "..");
const MODEL = "probe-model";

let failures = [];
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "✅" : "❌"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
  if (!ok) failures.push({ name, detail });
}

function freePortPromise() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

// ---------- bili per leg ----------
// egressPlane defaults OFF: this probe exercises the UPSTREAM fault ladder
// (500 passthrough, degenerate-turn auto-retry, delay, #4124 exoneration,
// #5998 strip-retry) — none of which involve the egress plane, and no leg
// asserts on egress recording. Since #8452 the egress plane defaults ON and
// its identity gate 400s these bare (msgid-less) probe requests before they
// reach the fault logic, so isolate it OFF here. The #8452 identity gate is
// exercised by the dedicated egress selftests, not this fault ladder.
async function startBili({ stubUrl, egressPlane = false, extraEnv = {} }) {
  const baseDir = path.join(tmpdir(), `gate-fault-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(baseDir, { recursive: true });
  const cfgPath = path.join(baseDir, "bili.json");
  const cfg = {
    providers: {
      [stubUrl]: { models: { [MODEL]: { context: 262144, output: 4096 } } },
    },
  };
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const port = await freePortPromise();
  const childEnv = {
    ...process.env,
    HOME: baseDir,
    XDG_STATE_HOME: path.join(baseDir, "xdg", "state"),
    XDG_CACHE_HOME: path.join(baseDir, "xdg", "cache"),
    XDG_DATA_HOME: path.join(baseDir, "xdg", "data"),
    BILI_CONFIG_FILE: cfgPath,
    BILI_ROLLOUT_EGRESS_PLANE: egressPlane ? "1" : "0",
    ...extraEnv,
  };
  const proc = spawn(process.execPath, [distEntry, "start", "--host", "127.0.0.1", "--port", String(port)], {
    env: childEnv, stdio: "ignore", detached: true,
  });
  proc.unref();
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/__bili/status`);
      if (r.ok) return { port, baseDir, pid: proc.pid };
    } catch {}
    if (Date.now() > deadline) { killBili(proc.pid); throw new Error(`bili did not come up on :${port}`); }
    await new Promise((r) => setTimeout(r, 200));
  }
}
function killBili(pid) {
  try { process.kill(-pid, "SIGKILL"); } catch {}
}
function biliLog(baseDir) {
  const p = path.join(baseDir, "xdg", "state", "billion-context", "bili.log");
  try { return readFileSync(p, "utf8"); } catch { return ""; }
}
async function post(url, body, headers = {}) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, text };
}

const NUDGE_MARKER = "[billion-context] Your previous response ended without a tool call";

function amMessagesWithUnsignedThinking() {
  return [
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "hello" }] },
    { role: "user", content: "go on" },
  ];
}
function bodyHasUnsignedThinking(body) {
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    for (const b of Array.isArray(m?.content) ? m.content : []) {
      if (b && b.type === "thinking" && typeof b.signature !== "string") return true;
    }
  }
  return false;
}

// ---------- legs ----------
async function main() {
  console.log("selftest-fault: fault-tolerance probe (stub upstream, no model)");

  // tarball -> dist entry (newest by MTIME; CI npm pack output matches too)
  const argvT = process.argv.indexOf("--tarball");
  const tbArg = argvT > -1 ? process.argv[argvT + 1] : null;
  let tb;
  if (tbArg) {
    tb = path.resolve(tbArg);
    if (!existsSync(tb)) throw new Error(`--tarball not found: ${tb}`);
  } else {
    const cands = readdirSync(REPO)
      .filter((f) => /^billion-context.*\.tgz$/.test(f))
      .map((f) => [f, statSync(path.join(REPO, f)).mtimeMs])
      .sort((a, b) => b[1] - a[1]);
    if (!cands.length) throw new Error("no tarball in repo root — build first (npm run build && npm pack) or pass --tarball");
    tb = path.join(REPO, cands[0][0]);
  }
  console.log(`  candidate build: ${path.basename(tb)}`);
  const ex = path.join(tmpdir(), `gate-fault-x-${process.pid}`);
  spawnSync("rm", ["-rf", ex]);
  mkdirSync(ex, { recursive: true });
  spawnSync("tar", ["xzf", tb, "-C", ex]);
  distEntry = path.join(ex, "package", "dist", "index.js");
  if (!existsSync(distEntry)) throw new Error(`dist entry missing in tarball: ${distEntry}`);

  const legs = [];
  const addLeg = (name, leg) => legs.push({ name, ...leg });

  // ---- F1: upstream 500 → verbatim passthrough, no retry ----
  {
    const stub = await startStubUpstream({
      fault: [{ lane: "ic", status: 500, body: { error: { message: "stub boom 500" } }, once: true }],
    });
    const b = await startBili({ stubUrl: stub.url });
    addLeg("F1", { b, stub });
    const r = await post(`http://127.0.0.1:${b.port}/bili/${stub.url}/v1/chat/completions`, {
      model: MODEL, max_tokens: 1000, messages: [{ role: "user", content: "hi" }],
    }, { "x-acp-session": "sess-f1" });
    check("F1 host received 500", r.status === 500, `status=${r.status}`);
    check("F1 upstream body passed through verbatim", r.text.includes("stub boom 500"), r.text.slice(0, 120));
    check("F1 no retry on 500 (documented: only 400 ladders recover)", stub.state.reqs.ic.length === 1, `ic reqs=${stub.state.reqs.ic.length}`);
  }

  // ---- F2: AM thinking-only completed turn → degenerate auto-retry (#732/#821) ----
  {
    const stub = await startStubUpstream({ thinkingOnly: { am: true } });
    const b = await startBili({ stubUrl: stub.url });
    addLeg("F2", { b, stub });
    // pluginMode (x-bili-plugin) AND a streamed turn are BOTH required: the
    // degenerate auto-retry (#732/#821) is wired into the STREAM plugin pipe
    // (pipePluginChatWithStrip + makeContinuationRefetch, src/server/relay.ts:2340),
    // which only engages for plugin clients whose body sets stream:true. A
    // bare x-acp-session request byte-passes the raw relay and never
    // re-fetches; a non-streamed plugin turn takes the JSON path, which has
    // no degenerate wiring either.
    const r = await post(`http://127.0.0.1:${b.port}/bili/${stub.url}/v1/messages`, {
      model: MODEL, max_tokens: 1000, stream: true, messages: [{ role: "user", content: "hi" }],
    }, { "x-acp-session": "sess-f2", "anthropic-version": "2023-06-01", "x-bili-plugin": "gate-fault-probe", "x-bili-plugin-conversation": "conv-f2" });
    check("F2 host got a completed turn (200)", r.status === 200, `status=${r.status} body=${r.text.slice(0, 120)}`);
    check("F2 loop re-fetched once (2 upstream requests)", stub.state.reqs.am.length === 2, `am reqs=${stub.state.reqs.am.length}; host saw: ${r.text.slice(0, 240)}; log: ${biliLog(b.baseDir).split("\n").filter((l) => /degenerate|retry/i.test(l)).join(" | ").slice(0, 240)}`);
    const retry = stub.state.reqs.am[1]?.body;
    // The nudge rides the egress as appended TEXT: a new user message (string
    // content) or an extra text block on the trailing user message (AM block
    // content, cache_control siblings) — both shapes are "the nudge is in the
    // re-issued body", so the assertion is wire-shape-agnostic.
    const msgHasNudge = (m) => {
      if (!m) return false;
      if (typeof m.content === "string") return m.content.includes(NUDGE_MARKER);
      if (Array.isArray(m.content)) return m.content.some((b) => b && typeof b.text === "string" && b.text.includes(NUDGE_MARKER));
      return false;
    };
    const hasNudge = Array.isArray(retry?.messages) && retry.messages.some(msgHasNudge);
    check("F2 retry egress carries the continuation nudge (A11 plane)", hasNudge, JSON.stringify(retry?.messages ?? retry ?? null).slice(0, 200));
    const log = biliLog(b.baseDir);
    check("F2 bili.log: degenerate terminal turn detected", /degenerate (terminal turn|turn auto-retry)/.test(log), log.split("\n").filter((l) => /degenerate/.test(l)).join(" | ").slice(0, 200));
  }

  // ---- F3: first-byte latency injection ----
  {
    const stub = await startStubUpstream({ fault: [{ lane: "ic", delayMs: 1500, once: true }] });
    const b = await startBili({ stubUrl: stub.url });
    addLeg("F3", { b, stub });
    const t0 = Date.now();
    const r = await post(`http://127.0.0.1:${b.port}/bili/${stub.url}/v1/chat/completions`, {
      model: MODEL, max_tokens: 1000, messages: [{ role: "user", content: "hi" }],
    }, { "x-acp-session": "sess-f3" });
    const elapsed = Date.now() - t0;
    check("F3 upstream delay passed through (elapsed >= 1200ms)", elapsed >= 1200 && r.status === 200, `elapsed=${elapsed}ms status=${r.status}`);
  }

  // ---- F4: overflow-worded 400 + prompt_cache_key → #4124 exoneration (A/B skipped) ----
  {
    const stub = await startStubUpstream({
      fault: [{
        lane: "ic",
        match: (b) => typeof b?.prompt_cache_key === "string",
        status: 400,
        body: { error: { message: "prompt is too long: 350000 tokens > 262144 maximum context length" } },
        once: true,
      }],
    });
    const b = await startBili({ stubUrl: stub.url });
    addLeg("F4", { b, stub });
    const r = await post(`http://127.0.0.1:${b.port}/bili/${stub.url}/v1/chat/completions`, {
      model: MODEL, max_tokens: 1000, prompt_cache_key: "sess-f4-key", messages: [{ role: "user", content: "hi" }],
    }, { "x-acp-session": "sess-f4" });
    check("F4 host received the 400", r.status === 400, `status=${r.status}`);
    check("F4 A/B probe skipped (exonerated by overflow inspection) — exactly 1 upstream req", stub.state.reqs.ic.length === 1, `ic reqs=${stub.state.reqs.ic.length}`);
    const log = biliLog(b.baseDir);
    check("F4 bili.log: pck exonerated by inspection", /prompt_cache_key exonerated by inspection/.test(log), log.split("\n").filter((l) => /exonerated|pck/.test(l)).join(" | ").slice(0, 200));
  }

  // ---- F5: AM unsigned-thinking 400 → #5998 strip-retry-accept + learn + proactive drop ----
  {
    const stub = await startStubUpstream({
      fault: [{
        lane: "am",
        match: (b) => bodyHasUnsignedThinking(b),
        status: 400,
        body: { error: { message: "Invalid thinking block: signature field is required for replayed thinking blocks" } },
      }],
    });
    const b = await startBili({ stubUrl: stub.url });
    addLeg("F5", { b, stub });
    // turn 1: unsigned thinking block on the wire → 400 → strip → retry → 200
    const r1 = await post(`http://127.0.0.1:${b.port}/bili/${stub.url}/v1/messages`, {
      model: MODEL, max_tokens: 1000, messages: amMessagesWithUnsignedThinking(),
    }, { "x-acp-session": "sess-f5", "anthropic-version": "2023-06-01" });
    check("F5 turn1 host got 200 (strip-retry recovered)", r1.status === 200, `status=${r1.status} body=${r1.text.slice(0, 120)}`);
    check("F5 two upstream AM requests (original 400 + stripped retry)", stub.state.reqs.am.length === 2, `am reqs=${stub.state.reqs.am.length}`);
    check("F5 retry body carries NO unsigned thinking block", !bodyHasUnsignedThinking(stub.state.reqs.am[1]?.body), JSON.stringify(stub.state.reqs.am[1]?.body ?? {}).slice(0, 200));
    const log1 = biliLog(b.baseDir);
    check("F5 bili.log: strict posture learned (#5998)", /upstream rejected signature-less thinking/.test(log1), log1.split("\n").filter((l) => /thinking-posture/.test(l)).join(" | ").slice(0, 200));
    // turn 2: same session, unsigned thinking again → proactively stripped BEFORE send (no 400)
    const r2 = await post(`http://127.0.0.1:${b.port}/bili/${stub.url}/v1/messages`, {
      model: MODEL, max_tokens: 1000, messages: amMessagesWithUnsignedThinking(),
    }, { "x-acp-session": "sess-f5", "anthropic-version": "2023-06-01" });
    check("F5 turn2 host got 200 without a second 400", r2.status === 200 && stub.state.reqs.am.length === 3, `status=${r2.status} am reqs=${stub.state.reqs.am.length}`);
    check("F5 turn2 egress proactively stripped the unsigned block", !bodyHasUnsignedThinking(stub.state.reqs.am[2]?.body), JSON.stringify(stub.state.reqs.am[2]?.body ?? {}).slice(0, 200));
    const log2 = biliLog(b.baseDir);
    check("F5 bili.log: proactive drop logged (learned strictness)", /signature-less thinking block\(s\) before send/.test(log2), log2.split("\n").filter((l) => /thinking-posture|before send/.test(l)).join(" | ").slice(0, 200));
  }

  // teardown
  for (const { b, stub } of legs) { killBili(b.pid); await stub.close().catch(() => {}); }
  spawnSync("rm", ["-rf", ex]);
  for (const { b } of legs) spawnSync("rm", ["-rf", b.baseDir]);

  console.log(`\nselftest-fault: ${failures.length === 0 ? "all green" : `${failures.length} FAILED`}`);
  for (const f of failures) console.log(`  ❌ ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
  process.exit(failures.length === 0 ? 0 : 1);
}

let distEntry = null;
main().catch((e) => { console.error(`selftest-fault: FATAL ${e?.stack ?? e}`); process.exit(2); });
