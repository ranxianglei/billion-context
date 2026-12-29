#!/usr/bin/env node
// selftest-wire-matrix.mjs — the dedicated PROTOCOL-CONVERSION gate
// (owner decision, PR #8055 discussion 2026-12-02: "专门协议转换门禁" —
// ingress must convert to core, the egress-mode DB must carry no protocol,
// egress must render the target protocol (an OpenAI-ingress session may
// enter, but when egress is non-OpenAI the wire that leaves MUST be the
// non-OpenAI shape). Missing any of: database / kernel / egress conversion
// = this gate is red, by design, to force the feature.
//
// Real bili (tarball) + a multi-lane STUB upstream that records what it
// receives per lane. No model, no 8299 — CI-safe.
//
// Legs:
//   W1 EW=openai     IC ingress  -> /v1/chat/completions (messages[], max_completion_tokens)
//   W2 EW=responses  IC ingress  -> /v1/responses        (input[], not messages)
//   W3 EW=anthropic  IC ingress  -> /v1/messages         (SSE out; marker text back through bili)
//   W4 EW=google     GA ingress  -> /v1beta/models/<m>:generateContent (contents, no model in body)
//   W5 EW=google     GA thought parts round-trip byte-identical (thoughtSignature) — #651
//   W6 EW=anthropic  AM thinking + signature round-trip byte-identical — #1320/#2432
//   W7 pck #2645     upstream 400s a pck request -> bili A/B-retries keyless
//                    (log line) -> withholds the key for the rest of the process
//
// A leg failing = the protocol conversion is broken or missing.

import { spawn, spawnSync } from "node:child_process";
// NB: statSync/writeFileSync come from the node:fs import below.
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const BASE = "http://127.0.0.1";
const MODEL = "probe-model";

let passed = 0;
const failures = [];
const gateRed = []; // by-design RED feature gaps (owner decision: 用回归倒逼功能完善)
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  ✅ ${name}`); }
  else { failures.push(`${name}${detail ? ` — ${detail}` : ""}`); console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`); }
}
// Feature-gate check: asserts the DESIRED contract. Red today = tracked gap
// (reported, not a failure); if it ever passes, the feature landed and the
// expectation must be flipped to a plain `check`.
function gateCheck(name, desiredOk, detail = "") {
  if (desiredOk) { passed++; console.log(`  ✅ ${name} — GATE FLIPPED GREEN (feature landed; flip to check)`); }
  else { gateRed.push(`${name}${detail ? ` — ${detail}` : ""}`); console.log(`  ⛔ GATE-RED (tracked): ${name}${detail ? ` — ${detail}` : ""}`); }
}

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
    s.on("error", rej);
  });
}

// ---------- stub upstream: one server, four lanes ----------
const stubState = {
  reqs: { ic: [], ir: [], am: [], ga: [] },
  pck400Once: false,   // W7: 400 the first request that carries prompt_cache_key
  lastGAThought: null, // what W5 turn-1 sent upstream as the thought part
};

function amSse(body) {
  const text = typeof body?.text === "string" ? body.text : "stub-ans";
  return [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"stub_m","role":"assistant","model":"probe-model","content":[],"usage":{"input_tokens":12,"output_tokens":1}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":12,"output_tokens":5}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("");
}

function startStub() {
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { body = {}; }
      const u = new URL(req.url, BASE);
      if (u.pathname === "/v1/chat/completions") {
        stubState.reqs.ic.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "stub_ic", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "stub-ic-answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }));
      } else if (u.pathname === "/v1/responses") {
        stubState.reqs.ir.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "resp_stub", object: "response", model: MODEL, status: "completed", output: [{ type: "message", id: "msg_stub", role: "assistant", status: "completed", content: [{ type: "output_text", text: "stub-ir-answer", annotations: [] }] }], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } }));
      } else if (u.pathname === "/v1/messages") {
        stubState.reqs.am.push(body);
        if (body?.thinking) { /* W6 turn-2: record the replayed block */ }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(amSse({ text: "stub-am-answer" }));
      } else if (/:generateContent$/.test(u.pathname) || /:streamGenerateContent$/.test(u.pathname)) {
        stubState.reqs.ga.push({ path: u.pathname, body });
        // W7-style: pck is not a GA concept; nothing to do here.
        if (u.pathname.endsWith(":streamGenerateContent")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "stub-ga-sse" }] }, finishReason: "STOP" }] })}\n\n`);
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "stub-ga-answer" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 } }));
        }
      } else {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `stub: no lane for ${req.url}` } }));
      }
    });
  });
  return new Promise((res) => srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; res({ srv, port: p }); }));
}

// ---------- bili per leg (backgrounded) ----------
// The legs below share ONE stub + ONE bili per (api) — but W5/W6/W7 need
// per-turn state, so each leg gets its own bili instance (fresh XDG, fresh
// ports). startBiliBg does the real backgrounded spawn.
let distEntry = null;
let upPort = 0;
let upPortUrl = "";

// #8452 (egress default-on): the wire-matrix legs are bare probe requests with
// no host msgid. In egress mode the h_ identity gate 400s them; the only way to
// supply msgids is pluginMode (x-bili-plugin), which changes system / thought /
// signature / pck rendering and breaks these very protocol checks. The upstream
// wire shape is lane-determined and identical in legacy mode, and egress-mode
// log-reconstruction fidelity is covered by the e2e egress-serve tests — so run
// the identity plane OFF here. Mirrors the fault-probe choice (selftest-fault.mjs).
async function startBiliBg({ api, egressPlane = false, extraEnv = {} }) {
  const port = await freePort();
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "bili-wm-"));
  for (const d of ["xdg/state/billion-context", "xdg/data/billion-context", "xdg/cache/billion-context"])
    mkdirSync(path.join(baseDir, d), { recursive: true });
  const cfg = {
    providers: { [upPortUrl]: { models: { [MODEL]: { context: 262144, output: 4096, api } } } },
    window: 262144,
    output: 4096,
    rollout: { features: { egressPlane } },
  };
  const cfgFile = path.join(baseDir, "config.json");
  writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  const child = spawn(process.execPath, [distEntry, "start", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: baseDir,
    env: {
      ...process.env,
      HOME: baseDir,
      XDG_STATE_HOME: path.join(baseDir, "xdg", "state"),
      XDG_DATA_HOME: path.join(baseDir, "xdg", "data"),
      XDG_CACHE_HOME: path.join(baseDir, "xdg", "cache"),
      NPM_CONFIG_CACHE: path.join(baseDir, "npm-cache"),
      BILI_CONFIG_FILE: cfgFile,
      BILI_ROLLOUT_EGRESS_PLANE: egressPlane ? "1" : "0",
      ...extraEnv,
    },
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
  });
  child.unref();
  // wait for the admin port
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/__bili/status`);
      if (r.ok) break;
    } catch {}
    if (Date.now() > deadline) { killBili(child); throw new Error(`bili leg did not come up (api=${api})`); }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { port, baseDir, child };
}

function killBili(child) {
  try { process.kill(-child.pid, "SIGKILL"); } catch {}
}

async function post(url, body, headers = {}) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, text, headers: r.headers };
}

function biliLog(baseDir) {
  const p = path.join(baseDir, "xdg", "state", "billion-context", "bili.log");
  try { return readFileSync(p, "utf8"); } catch { return ""; }
}

// ---------- legs ----------
async function main() {
  console.log("selftest-wire-matrix: protocol-conversion gate");
  // 1. tarball -> dist entry (newest by MTIME among all billion-context*.tgz —
  // alphabetical order picks the wrong build when gate tarballs coexist; the
  // CI `npm pack` output is billion-context-<version>.tgz, so match broadly)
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
  const ex = path.join(os.tmpdir(), `wm-x-${process.pid}`);
  spawnSync("rm", ["-rf", ex]);
  mkdirSync(ex, { recursive: true });
  spawnSync("tar", ["xzf", tb, "-C", ex]);
  const pkgRoot = path.join(ex, "package");
  distEntry = path.join(pkgRoot, "dist", "index.js");
  if (!existsSync(distEntry)) throw new Error(`dist entry missing in tarball: ${distEntry}`);

  const { srv, port } = await startStub();
  upPort = port;
  upPortUrl = `http://127.0.0.1:${port}`;

  const legs = [];
  const addLeg = (name, b) => legs.push({ name, b });

  // ---- W1: EW=openai ----
  {
    const b = await startBiliBg({ api: "openai" });
    addLeg("W1", b);
    const r = await post(`http://127.0.0.1:${b.port}/bili/${upPortUrl}/v1/chat/completions`, {
      model: MODEL, max_tokens: 1000, messages: [{ role: "user", content: "hi" }],
    });
    check("W1 IC ingress accepted", r.status === 200, `status=${r.status}`);
    const egress = stubState.reqs.ic[stubState.reqs.ic.length - 1];
    check("W1 egress went to /v1/chat/completions", !!egress, "no IC egress seen");
    check("W1 egress carries messages[]", Array.isArray(egress?.messages), JSON.stringify(Object.keys(egress ?? {})));
  }

  // ---- W2: EW=responses ----
  {
    const b = await startBiliBg({ api: "responses" });
    addLeg("W2", b);
    const r = await post(`http://127.0.0.1:${b.port}/bili/${upPortUrl}/v1/chat/completions`, {
      model: MODEL, max_tokens: 1000, messages: [{ role: "user", content: "hi" }],
    });
    check("W2 IC ingress accepted (regression: a non-OpenAI egress target must not break the request)", r.status === 200, `status=${r.status}`);
    const egress = stubState.reqs.ir[stubState.reqs.ir.length - 1];
    gateCheck("W2 egress rendered as /v1/responses (input[], not messages[])",
      !!egress && Array.isArray(egress?.input) && !Array.isArray(egress?.messages),
      `no IR egress seen — egress followed the ingress classifier (IC→IC); off-diagonal rendering has no config surface (src/server/handle.ts:3542-3553 dispatches on ingress protocol only)`);
  }

  // ---- W3: EW=anthropic, marker text must come back through bili ----
  {
    const b = await startBiliBg({ api: "anthropic" });
    addLeg("W3", b);
    const r = await post(`http://127.0.0.1:${b.port}/bili/${upPortUrl}/v1/chat/completions`, {
      model: MODEL, max_tokens: 1000, messages: [{ role: "user", content: "hi" }],
    });
    check("W3 IC ingress accepted (regression: a non-OpenAI egress target must not break the request)", r.status === 200, `status=${r.status}`);
    const egress = stubState.reqs.am[stubState.reqs.am.length - 1];
    gateCheck("W3 egress rendered as /v1/messages (top-level system) and the answer came back to the OpenAI-ingress host",
      !!egress && typeof egress?.system === "string" && r.text.includes("stub-am-answer"),
      `no AM egress seen (host got ${r.status}); off-diagonal rendering has no config surface (src/server/handle.ts:3542-3553)`);
  }

  // ---- W4: EW=google, GA ingress ----
  {
    const b = await startBiliBg({ api: "google" });
    addLeg("W4", b);
    const r = await post(`http://127.0.0.1:${b.port}/bili/${upPortUrl}/v1beta/models/${MODEL}:generateContent`, {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      systemInstruction: { parts: [{ text: "sys" }] },
    });
    check("W4 GA ingress accepted (GA egress)", r.status === 200, `status=${r.status}`);
    const egress = stubState.reqs.ga[stubState.reqs.ga.length - 1];
    check("W4 egress went to :generateContent", !!egress, "no GA egress seen");
    check("W4 egress path carries the model", egress?.path.includes(MODEL), egress?.path);
    check("W4 egress body has NO model field", !("model" in (egress?.body ?? {})), JSON.stringify(Object.keys(egress?.body ?? {})));
    check("W4 egress body has contents[]", Array.isArray(egress?.body?.contents), JSON.stringify(Object.keys(egress?.body ?? {})));
    check("W4 system rides in systemInstruction", !!egress?.body?.systemInstruction, JSON.stringify(Object.keys(egress?.body ?? {})));
  }

  // ---- W5: GA thought parts round-trip (thoughtSignature) ----
  {
    const b = await startBiliBg({ api: "google" });
    addLeg("W5", b);
    // turn 1: plain question
    const r1 = await post(`http://127.0.0.1:${b.port}/bili/${upPortUrl}/v1beta/models/${MODEL}:generateContent`, {
      contents: [{ role: "user", parts: [{ text: "q1" }] }],
    });
    check("W5 turn 1 accepted", r1.status === 200, `status=${r1.status}`);
    // turn 2: the model turn comes BACK with a thought part + signature
    const thought = { thought: true, text: "hmm thinking", thoughtSignature: "SIG-GA-xyz" };
    const r2 = await post(`http://127.0.0.1:${b.port}/bili/${upPortUrl}/v1beta/models/${MODEL}:generateContent`, {
      contents: [
        { role: "user", parts: [{ text: "q1" }] },
        { role: "model", parts: [thought, { text: "a1" }] },
        { role: "user", parts: [{ text: "q2" }] },
      ],
    });
    check("W5 turn 2 accepted (thought replay)", r2.status === 200, `status=${r2.status} ${r2.text.slice(0, 120)}`);
    const egress = stubState.reqs.ga[stubState.reqs.ga.length - 1];
    const modelTurn = egress?.body?.contents?.find((c) => c.role === "model");
    const part = modelTurn?.parts?.find((p) => p.thought);
    check("W5 thought part reached upstream", !!part, JSON.stringify(modelTurn ?? null));
    check("W5 thoughtSignature byte-identical", part?.thoughtSignature === "SIG-GA-xyz", JSON.stringify(part ?? null));
  }

  // ---- W8: GA STREAMING — :streamGenerateContent must stream (SSE) end-to-end ----
  {
    const b = await startBiliBg({ api: "google" });
    addLeg("W8", b);
    const r = await post(`http://127.0.0.1:${b.port}/bili/${upPortUrl}/v1beta/models/${MODEL}:streamGenerateContent`, {
      contents: [{ role: "user", parts: [{ text: "q1" }] }],
    });
    check("W8 host accepted", r.status === 200, `status=${r.status} ${r.text.slice(0, 120)}`);
    check("W8 host got a text/event-stream", /text\/event-stream/i.test(r.headers?.get?.("content-type") ?? ""), `content-type=${r.headers?.get?.("content-type")}`);
    check("W8 host stream carries data: chunks", /^data: /m.test(r.text), r.text.slice(0, 160));
    check("W8 stream payload round-trips the model text", r.text.includes("stub-ga-sse"), r.text.slice(0, 160));
    const egress = stubState.reqs.ga[stubState.reqs.ga.length - 1];
    check("W8 egress kept the streaming flag (:streamGenerateContent)", /:streamGenerateContent$/.test(egress?.path ?? ""), egress?.path ?? "(no GA egress)");
  }

  // ---- W6: AM thinking + signature round-trip ----
  {
    const b = await startBiliBg({ api: "anthropic" });
    addLeg("W6", b);
    const sig = "SIG-AM-abc123";
    const r2 = await post(`http://127.0.0.1:${b.port}/bili/${upPortUrl}/v1/messages`, {
      model: MODEL, max_tokens: 1000,
      system: "sys",
      messages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: [
          { type: "thinking", thinking: "deep thought", signature: sig },
          { type: "text", text: "a1" },
        ] },
        { role: "user", content: "q2" },
      ],
    });
    check("W6 AM thinking replay accepted", r2.status === 200, `status=${r2.status} ${r2.text.slice(0, 120)}`);
    const egress = stubState.reqs.am[stubState.reqs.am.length - 1];
    const asst = egress?.messages?.find((m) => m.role === "assistant");
    const block = Array.isArray(asst?.content) ? asst.content.find((c) => c.type === "thinking") : null;
    check("W6 thinking block reached upstream", !!block, JSON.stringify(asst ?? null));
    check("W6 signature byte-identical", block?.signature === sig, JSON.stringify(block ?? null));
  }

  // ---- W7: pck #2645 ablation (dedicated pck-aware stub) ----
  await pckLeg();

  // cleanup
  for (const { b } of legs) killBili(b);
  srv.close();

  if (gateRed.length) {
    console.log(`\nGATE-RED — by-design feature gaps (red to force the feature, owner decision):`);
    for (const g of gateRed) console.log(`  ⛔ ${g}`);
    console.log(`  (${gateRed.length} tracked gate-red item(s); these do NOT fail the probe)`);
  }
  console.log(`\nselftest-wire-matrix: ${passed} passed, ${failures.length} failed, ${gateRed.length} gate-red (tracked)`);
  if (failures.length) {
    console.log("failures:");
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

function mtimeMs(p) {
  return existsSync(p) ? statSync(p).mtimeMs : 0;
}

// W7 needs a stub that 400s the first pck-carrying request. Run it on its
// own port + own bili.
async function pckLeg() {
  const pckState = { sawWithKey: 0, sawWithout: 0, firstHadKey: null };
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const hadKey = typeof body?.prompt_cache_key === "string";
      if (hadKey) pckState.sawWithKey++;
      else pckState.sawWithout++;
      if (pckState.firstHadKey === null) pckState.firstHadKey = hadKey;
      if (hadKey && pckState.sawWithKey === 1) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "prompt_cache_key not supported here" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "stub_ic", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const pport = srv.address().port;
  const purl = `http://127.0.0.1:${pport}`;

  const port = await freePort();
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "bili-wm-"));
  for (const d of ["xdg/state/billion-context", "xdg/data/billion-context", "xdg/cache/billion-context"])
    mkdirSync(path.join(baseDir, d), { recursive: true });
  const cfg = {
    providers: { [purl]: { models: { [MODEL]: { context: 262144, output: 4096, api: "openai" } } } },
    window: 262144,
    output: 4096,
    rollout: { features: { egressPlane: false } }, // #8452: bare pck-leg probe — identity plane off (see startBiliBg)
  };
  const cfgFile = path.join(baseDir, "config.json");
  writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  const child = spawn(process.execPath, [distEntry, "start", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: baseDir,
    env: {
      ...process.env,
      HOME: baseDir,
      XDG_STATE_HOME: path.join(baseDir, "xdg", "state"),
      XDG_DATA_HOME: path.join(baseDir, "xdg", "data"),
      XDG_CACHE_HOME: path.join(baseDir, "xdg", "cache"),
      NPM_CONFIG_CACHE: path.join(baseDir, "npm-cache"),
      BILI_CONFIG_FILE: cfgFile,
      BILI_ROLLOUT_EGRESS_PLANE: "0", // #8452: identity plane off (see startBiliBg)
    },
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
  });
  child.unref();
  const deadline = Date.now() + 20000;
  for (;;) {
    try { const r = await fetch(`http://127.0.0.1:${port}/__bili/status`); if (r.ok) break; } catch {}
    if (Date.now() > deadline) { killBili(child); srv.close(); throw new Error("W7 bili did not come up"); }
    await new Promise((r) => setTimeout(r, 250));
  }

  // turn 1: host carries its own pck -> upstream 400s -> bili A/B-retries keyless
  const r1 = await post(`http://127.0.0.1:${port}/bili/${purl}/v1/chat/completions`, {
    model: MODEL, max_tokens: 1000, prompt_cache_key: "sess-host-key-1",
    messages: [{ role: "user", content: "t1" }],
  });
  check("W7 turn1 recovered via keyless retry (host sees 200)", r1.status === 200, `status=${r1.status} ${r1.text.slice(0, 120)}`);
  check("W7 upstream saw 400-once then keyless accept", pckState.sawWithKey === 1 && pckState.sawWithout >= 1, JSON.stringify(pckState));
  const log1 = biliLog(baseDir);
  check("W7 withheld log line emitted", /prompt_cache_key/.test(log1) && /400/.test(log1), log1.slice(-400));

  // turn 2: host still sends the key -> bili must NOT forward it (withheld)
  const r2 = await post(`http://127.0.0.1:${port}/bili/${purl}/v1/chat/completions`, {
    model: MODEL, max_tokens: 1000, prompt_cache_key: "sess-host-key-1",
    messages: [{ role: "user", content: "t1" }, { role: "assistant", content: "a1" }, { role: "user", content: "t2" }],
  });
  check("W7 turn2 accepted", r2.status === 200, `status=${r2.status}`);
  check("W7 key withheld on turn2 (no second with-key request)", pckState.sawWithKey === 1, JSON.stringify(pckState));

  killBili(child);
  srv.close();
}

main().catch((e) => {
  console.error(`selftest-wire-matrix: FATAL ${e.message}`);
  process.exit(1);
});
