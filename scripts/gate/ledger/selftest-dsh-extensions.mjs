#!/usr/bin/env node
// selftest-dsh-extensions.mjs — audit B-6: the DSH client-extension intercept
// (#7168/#7439) against a real bili build (no host, no model).
//
// Contract under test (src/server/handle.ts, withoutDshClientExtensions):
//   - default (passDshExtensions OFF): every TOP-LEVEL `dsh_*` key is stripped
//     before the request reaches the upstream (the 8 MiB `dsh_session_log`
//     must never leave the box); other fields untouched.
//   - nested `dsh_*` (inside messages etc.) is NOT stripped.
//   - passDshExtensions ON: top-level `dsh_*` pass through verbatim.
//
// Evidence: the hermetic stub upstream records the exact body bili forwards,
// so the assertion is on what actually left the box — not on logs.
//
// Usage: node selftest-dsh-extensions.mjs [--tarball <path>]
//        (default tarball = newest *.tgz in the repo root, by mtime)

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");

function argOf(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

let tarball = argOf("--tarball");
if (!tarball) {
  // Newest by MTIME, not name (alphabetical picks the wrong build when two
  // gate tarballs coexist).
  const cands = fs.readdirSync(REPO)
    .filter((f) => /^billion-context.*\.tgz$/.test(f))
    .map((f) => [f, fs.statSync(path.join(REPO, f)).mtimeMs])
    .sort((a, b) => b[1] - a[1]);
  if (!cands.length) { console.error("no tarball in repo root — build first (npm run build && npm pack) or pass --tarball"); process.exit(2); }
  tarball = path.join(REPO, cands[0][0]);
}
console.log(`candidate build: ${path.basename(tarball)}`);

// ---------------- hermetic stub upstream ----------------
let stubState = { lastBody: null, count: 0 };
function makeStub(port) {
  const srv = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      stubState.count += 1;
      let body = null;
      try { body = JSON.parse(data); } catch { body = null; }
      stubState.lastBody = body;
      const out = JSON.stringify({ id: "stub", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "STUB-OK" }, finish_reason: "stop" }] });
      if ((req.headers["accept"] || "").includes("text/event-stream")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${out}\n\ndata: [DONE]\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(out);
      }
    });
  });
  return new Promise((resolve, reject) => {
    srv.on("error", reject);
    srv.listen(port, "127.0.0.1", () => resolve(srv));
  });
}

// ---------------- bili instance ----------------
let biliProc = null;
async function startBili({ port, upPort, envOn }) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-ext-"));
  const instDir = path.join(baseDir, "install");
  fs.mkdirSync(instDir, { recursive: true });
  spawnSync("tar", ["xzf", tarball, "-C", instDir], { stdio: "ignore" });
  const pkg = JSON.parse(fs.readFileSync(path.join(instDir, "package", "package.json"), "utf8"));
  const entry = path.join(instDir, "package", "dist", "index.js");
  if (!fs.existsSync(entry)) { console.error(`dist entry missing: ${entry}`); process.exit(2); }

  const xdg = path.join(baseDir, "xdg");
  for (const d of ["config", "state", "data", "cache"]) fs.mkdirSync(path.join(xdg, d), { recursive: true });
  const cfgFile = path.join(baseDir, "bili.json");
  const upUrl = `http://127.0.0.1:${upPort}`;
  const config = {
    providers: {
      [upUrl]: { models: { probe: { context: 32768, output: 4096 } } },
    },
  };
  if (envOn) config.rollout = { features: { passDshExtensions: true } };
  fs.writeFileSync(cfgFile, JSON.stringify(config, null, 2));

  const env = {
    PATH: process.env.PATH,
    HOME: baseDir,
    TMPDIR: baseDir,
    XDG_CONFIG_HOME: path.join(xdg, "config"),
    XDG_STATE_HOME: path.join(xdg, "state"),
    XDG_DATA_HOME: path.join(xdg, "data"),
    XDG_CACHE_HOME: path.join(xdg, "cache"),
    BILI_CONFIG_FILE: cfgFile,
    BILI_ROLLOUT_EGRESS_PLANE: "0",
    BILI_ROLLOUT_PASS_DSH_EXTENSIONS: envOn ? "1" : "0",
    NO_COLOR: "1",
  };
  const logFile = path.join(baseDir, "bili-console.log");
  biliProc = spawn(process.execPath, [entry, "start", "--host", "127.0.0.1", "--port", String(port)], {
    env, cwd: baseDir, stdio: ["ignore", "ignore", "ignore"], detached: true,
  });
  biliProc.unref();
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/__bili/status`, { signal: AbortSignal.timeout(500) });
      if (r.ok) return { baseDir, port };
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  console.error("bili did not come up; console tail:");
  try { console.error(fs.readFileSync(logFile, "utf8").slice(-2000)); } catch { }
  process.exit(2);
}
function killBili() {
  if (!biliProc?.pid) return;
  try { process.kill(-biliProc.pid, "SIGTERM"); } catch { }
  biliProc = null;
}
function post(port, upPort, body) {
  return fetch(`http://127.0.0.1:${port}/bili/http://127.0.0.1:${upPort}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  }).then(async (r) => ({ status: r.status, text: await r.text().catch(() => "") }));
}

// ---------------- legs ----------------
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
}
const BIG_LOG = `gate-dsh-log-${crypto.randomBytes(64).toString("hex")}`.repeat(4000); // ~256 KB
const BASE_BODY = {
  model: "probe",
  messages: [{ role: "user", content: "probe the dsh strip" }],
  dsh_session_log: BIG_LOG,
  dsh_plugin_packages: { pkg: "v1" },
  gate_marker: "keepme",
};
const NESTED_BODY = {
  model: "probe",
  messages: [{ role: "user", content: "nested probe", dsh_nested_marker: "keepme-nested" }],
};

let up, upPort;
const main = async () => {
  stubState = { lastBody: null, count: 0 };
  upPort = await freePort();
  up = await makeStub(upPort);

  // Leg S1: default (flag OFF) — top-level dsh_* stripped before upstream.
  console.log("== leg S1: default — top-level dsh_* stripped ==");
  let inst = await startBili({ port: await freePort(), upPort, envOn: false });
  stubState = { lastBody: null, count: 0 };
  let r = await post(inst.port, upPort, BASE_BODY);
  check("S1 status 200", r.status === 200, `status=${r.status}`);
  check("S1 upstream saw no top-level dsh_*", stubState.lastBody && !Object.keys(stubState.lastBody).some((k) => k.startsWith("dsh_")),
    `upstream keys=${stubState.lastBody ? Object.keys(stubState.lastBody).join(",") : "(none)"}`);
  check("S1 other fields intact", !!stubState.lastBody?.gate_marker && !!stubState.lastBody?.messages, `marker=${stubState.lastBody?.gate_marker}`);
  killBili();

  // Leg S2: nested dsh_* (inside a message) must NOT leak upstream either.
  // The intercept only strips top-level keys; nested keys die in the wire
  // prepare (message objects are rebuilt from known fields). Either way the
  // security property is: no dsh_* content leaves the box.
  console.log("== leg S2: nested dsh_* must not leak ==");
  inst = await startBili({ port: await freePort(), upPort, envOn: false });
  stubState = { lastBody: null, count: 0 };
  r = await post(inst.port, upPort, NESTED_BODY);
  check("S2 status 200", r.status === 200, `status=${r.status}`);
  check("S2 no nested dsh_* content leaked upstream", !JSON.stringify(stubState.lastBody).includes("keepme-nested"),
    `upstream messages=${stubState.lastBody ? JSON.stringify(stubState.lastBody.messages?.map((m) => m.role)) : "(none)"}`);
  killBili();

  // Leg S3: passDshExtensions ON — top-level dsh_* pass through verbatim.
  console.log("== leg S3: passDshExtensions=1 — passthrough ==");
  inst = await startBili({ port: await freePort(), upPort, envOn: true });
  stubState = { lastBody: null, count: 0 };
  r = await post(inst.port, upPort, BASE_BODY);
  check("S3 status 200", r.status === 200, `status=${r.status}`);
  check("S3 dsh_session_log passed through (byte-identical)", stubState.lastBody?.dsh_session_log === BIG_LOG,
    `len=${String(stubState.lastBody?.dsh_session_log?.length ?? "(absent)")}`);
  check("S3 dsh_plugin_packages passed through", JSON.stringify(stubState.lastBody?.dsh_plugin_packages) === JSON.stringify({ pkg: "v1" }));
  killBili();

  up.close();
  const failed = results.filter((x) => !x.ok);
  console.log(`\nselftest-dsh-extensions: ${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
};
main().catch((e) => { console.error("probe crashed:", e); killBili(); try { up?.close(); } catch { } process.exit(1); });
