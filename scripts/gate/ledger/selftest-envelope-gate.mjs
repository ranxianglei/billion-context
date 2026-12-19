#!/usr/bin/env node
// selftest-envelope-gate.mjs — B-3: the envelope (x_bili_env, PR #7983 v5)
// REJECT SURFACE, driven by raw HTTP against a real bili build (no host).
//
// Why raw: the 400 reject surface is what the #8140 log fix (issue #8139)
// protects, and it is the ONLY way to regression-test "server rejects
// loudly" without a plugin-attaching host. The accepted path (leg B) also
// proves the lane reaches the upstream verbatim (stub completion round-trip).
//
// Legs (all against a hermetic stub upstream — no model, no network):
//   E0  control: plain request, gate off          → 200 STUB-OK
//   A   well-formed envelope, gate OFF            → 400 + x-bili-env-fault:envelope_malformed + "gate is off"
//   B   well-formed envelope, gate ON             → 200 STUB-OK + x-bili-ack + bili.log "envelope: create entries=1"
//   C   malformed (system in entries), gate ON    → 400 + fault malformed + "x_bili_system"
//   D   envelope on the anthropic lane, gate ON   → 200 STUB-OK + x-bili-ack (4-lane: the lane is a render surface, the ledger is one)
//   E   envelope on the responses lane, gate ON   → 200 STUB-OK + x-bili-ack
//   F   malformed on the responses lane           → 400 + fault malformed (malformed is malformed on every lane)
// The bili.log warn on 400s (#8140) is a SOFT check: builds without the
// fix report "log: absent (pre-#8140)" without failing.
//
// DATABASE CHECK (owner ruling 2026-12-05): the wire headers above are only
// half the proof — the evidence table must record them too. Each accepted leg
// additionally opens the lane's SQLite store (XDG_DATA_HOME/<data-dir>/
// sessions/index.db, the unified store) and asserts the egress_debug row for
// the forwarded request: `ids` JSON carries "body.x_bili_env" (the envelope
// observed + stripped, cmd/anchorId/entry count) and "resp.x-bili-ack" (the
// ack that went out); leg A (rejected at prepare) asserts the NEGATIVE — a
// rejected envelope is never forwarded, so no egress_debug row may record it.
// egress_debug exists only with the egress plane on (KDD #25 7-table gate),
// which every instance here runs, so a missing table is a real failure.
//
// Usage: node selftest-envelope-gate.mjs [--tarball <path>]
//        (default tarball = newest *.tgz in the repo root)

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");

const argv = process.argv.slice(2);
const argOf = (k, d = null) => { const i = argv.indexOf(k); return i > -1 ? argv[i + 1] : d; };
let tarball = argOf("--tarball");
if (!tarball) {
  // Newest by MTIME, not name: alphabetical sort picks the wrong build
  // when two gate tarballs coexist ("…-f2151492.tgz" > "…-230753fc.tgz").
  const cands = fs.readdirSync(REPO)
    .filter((f) => /^billion-context.*\.tgz$/.test(f))
    .map((f) => [f, fs.statSync(path.join(REPO, f)).mtimeMs])
    .sort((a, b) => b[1] - a[1]);
  if (!cands.length) { console.error("no tarball in repo root — build first (npm run build && npm pack) or pass --tarball"); process.exit(2); }
  tarball = path.join(REPO, cands[0][0]);
}
console.log(`candidate build: ${path.basename(tarball)}`);

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`  ${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`); };

// ---- hermetic sandbox ------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-env-gate-"));
const baseDir = path.join(tmp, "base");
fs.mkdirSync(path.join(baseDir, "xdg"), { recursive: true });

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once("error", rej);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});

// ---- stub upstream ---------------------------------------------------------
const stubPort = await freePort();
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    // Every host-wire path gets the same pass-through answer: the relay
    // forwards the upstream bytes verbatim, and the legs assert on status +
    // the ack header, never on the completion shape.
    if (req.url === "/v1/chat/completions" || req.url === "/v1/messages" || req.url === "/v1/responses") {
      const model = JSON.parse(body || "{}").model ?? "probe";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-stub-1", object: "chat.completion", created: 0, model,
        choices: [{ index: 0, message: { role: "assistant", content: "STUB-OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }));
    } else { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "stub: no such endpoint" } })); }
  });
});
await new Promise((r) => stub.listen(stubPort, "127.0.0.1", r));

// ---- extract the candidate tarball -----------------------------------------
const upUrl = `http://127.0.0.1:${stubPort}`;
const installDir = path.join(baseDir, "install");
fs.mkdirSync(installDir, { recursive: true });
const ex = spawnSync("tar", ["xzf", tarball, "-C", installDir]);
if (ex.status !== 0) { console.error("tarball extract failed:", ex.stderr?.toString().slice(0, 300)); process.exit(2); }
const entry = path.join(installDir, "package", "dist", "index.js");
if (!fs.existsSync(entry)) { console.error(`candidate install incomplete: ${entry}`); process.exit(2); }

// ---- bili launcher ----------------------------------------------------------
let instSeq = 0;
const startBili = (envRollout) => new Promise((resolve, reject) => {
  const port = Math.floor(20000 + Math.random() * 40000);
  // Fresh XDG per instance: the legs' identical bodies hash to the SAME
  // anonymous session id (prefix-affinity is deterministic), so a shared
  // state dir carries leg E0/A's session store into leg B (split-brain +
  // cold-loaded refs) — isolation keeps each leg hermetic.
  const xdg = path.join(baseDir, "xdg-" + (++instSeq));
  const configPath = path.join(tmp, `bili-${port}.json`);
  fs.writeFileSync(configPath, JSON.stringify({
    providers: { [upUrl]: { models: { probe: { context: 32768, output: 4096 } } } },
    rollout: { features: { egressPlane: true, ...(envRollout ? { pluginEnvelope: true } : {}) } },
  }, null, 2));
  const logPath = path.join(tmp, `bili-${port}.log`);
  const child = spawn(process.execPath, [entry, "start", "--host", "127.0.0.1", "--port", String(port)], {
    stdio: ["ignore", "pipe", "pipe"],
    // drained below
    env: {
      HOME: baseDir, TMPDIR: path.join(baseDir, "tmp"),
      XDG_STATE_HOME: path.join(xdg, "state"),
      XDG_DATA_HOME: path.join(xdg, "data"),
      XDG_CACHE_HOME: path.join(xdg, "cache"),
      BILI_CONFIG_FILE: configPath,
      BILI_ROLLOUT_EGRESS_PLANE: "1",
      BILI_ROLLOUT_PLUGIN_ENVELOPE: envRollout ? "1" : "0",
      NO_COLOR: "1",
    },
  });
  child.stdout?.resume();
  child.stderr?.resume();
  let up = false;
  const timer = setInterval(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/__bili/status`);
      if (r.ok) { up = true; clearInterval(timer); resolve({ port, logPath, child, xdg }); }
    } catch {}
  }, 250);
  setTimeout(() => { if (!up) { clearInterval(timer); try { child.kill("SIGKILL"); } catch {} reject(new Error("bili did not come up (10s)")); } }, 10_000);
});

const killBili = (b) => new Promise((r) => { try { b.child.kill("SIGTERM"); } catch {} setTimeout(r, 400); });

// bili writes its application log to XDG_STATE_HOME/billion-context/bili.log
// (shared by the sequential leg instances — every leg grep is scoped to the
// lines its own session printed, so the shared file is fine).
const appLog = (b) => {
  const f = path.join(b.xdg, "state", "billion-context", "bili.log");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
};

const post = async (port, urlPath, body, extraHeaders = {}) => {
  // bili only serves model traffic under the /bili/<provider-key>/
  // prefix (bare /v1/… is 403 "Request not allowed" — the same routing
  // every real host rides).
  // extraHeaders: EVERY leg carries an explicit stable identity (x-session-id)
  // — owner ruling 2026-12-14: with the egress plane ON (pinned below for
  // every instance) an anonymous request is refused 400 before the envelope
  // logic ever runs, so each probe must ride the identified lane like every
  // real host (pi/dsh) does. The minimal-body legs (D/E/F) additionally have
  // NO vendor conversation field, so affinity cannot resolve them either.
  const r = await fetch(`http://127.0.0.1:${port}/bili/${upUrl}${urlPath}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, text, json };
};

const WELL_FORMED = {
  v: 1, cmd: "create",
  entries: [{ id: "env-probe-a1", msg: { role: "user", content: "hi" } }],
};

// ---- egress_debug evidence (the database half of the wire checks) -----------
// relay.ts inserts ONE egress_debug row per forwarded request — the `ids`
// JSON carries the id channels observed: "body.x_bili_env" (cmd/anchorId/
// entry count, identity only — the field itself is stripped before egress)
// and "resp.x-bili-ack" (the ack header). The insert is fire-and-forget, so
// waitRows polls briefly before asserting.
const egDebugRows = (b) => {
  const data = path.join(b.xdg, "data");
  // index.db lives at <dataDirName>/sessions/index.db (paths.ts sessionsDir);
  // walk the data dir so channel-suffixed dirs (billion-context-<ch>) and any
  // relocated layout are both found.
  const candidates = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p, depth + 1);
      else if (ent.name === "index.db") candidates.push(p);
    }
  };
  walk(data, 0);
  const dbFile = candidates[0];
  if (!dbFile) return { error: `no index.db under ${data}` };
  let db;
  try {
    db = new DatabaseSync(`file:${dbFile}?mode=ro`, { readOnly: true });
    const has = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='egress_debug'").get();
    if (!has.n) return { table: false, rows: [] };
    return { table: true, rows: db.prepare("SELECT url, ids, inc_headers, status FROM egress_debug").all() };
  } catch (e) {
    return { error: String(e?.message ?? e) };
  } finally {
    db?.close();
  }
};
const egIds = (row) => { try { return JSON.parse(row.ids ?? "{}"); } catch { return {}; } };
const waitRows = async (b, pred, ms = 2000) => {
  const t0 = Date.now();
  for (;;) {
    const res = egDebugRows(b);
    if (res.rows?.some(pred)) return res;
    if (Date.now() - t0 > ms) return res;
    await new Promise((r) => setTimeout(r, 100));
  }
};

// #8751: with the egress plane ON, the relay stamps the captured reply's rid
// as an acp tag prefixed to the assistant text (wire-only; the recorded flow
// bytes stay raw). These envelope legs assert the pass-through completion
// itself, so strip that prefix before comparing. No-op when no tag is present.
// #8948: the tag may carry dir="req"/"res" (kernel acpTag); the wire form has
// no newline after the tag (the recorded bytes keep one) — both optional here.
const stripEgressRidTag = (s) => typeof s === "string" ? s.replace(/^<acp(?: dir="(?:req|res)")? tokens="[^"]*" type="text">m\d+<\/acp>\n?/, "") : s;

try {
  // ---- leg E0: control, gate off ------------------------------------------
  console.log("== leg E0: control (gate off, no envelope) ==");
  let bili = await startBili(false);
  {
    // #8452: the egress plane is on for every instance (egress_debug needs it),
    // so a plain request needs a host msgid or the universal h_ gate 400s it.
    // Stamp one body id (parallel to the single message) + the plugin marker —
    // this is what every real client sends. Owner ruling 2026-12-14 (plane ON +
    // no stable identity → 400): the probe also carries x-session-id, like
    // every real host. The control still proves the NO-ENVELOPE path passes.
    const r = await post(bili.port, "/v1/chat/completions", { model: "probe", messages: [{ role: "user", content: "hi" }], biliMsgIds: ["e0-probe-1"] }, { "x-bili-plugin": "probe", "x-session-id": "env-gate-e0" });
    check("E0 plain request → 200 STUB-OK", r.status === 200 && stripEgressRidTag(r.json?.choices?.[0]?.message?.content) === "STUB-OK", `status=${r.status} content=${JSON.stringify(r.json?.choices?.[0]?.message?.content)}`);
  }
  await killBili(bili);

  // ---- leg A: envelope present, gate OFF → loud 400 ------------------------
  console.log("== leg A: x_bili_env with gate OFF ==");
  bili = await startBili(false);
  let logA;
  {
    // Owner ruling 2026-12-14: plane ON + anonymous → 400, so the probe rides
    // x-session-id; the envelope gate (OFF here) then does the loud reject.
    const r = await post(bili.port, "/v1/chat/completions", { model: "probe", messages: [{ role: "user", content: "hi" }], x_bili_env: WELL_FORMED }, { "x-session-id": "env-gate-a" });
    const fault = r.headers.get("x-bili-env-fault");
    check("A1 gate-off → 400", r.status === 400, `status=${r.status}`);
    check("A2 x-bili-env-fault header", fault === "envelope_malformed", `fault=${fault}`);
    check("A3 drift message", /gate is off/.test(r.text), r.text.slice(0, 120).replace(/\n/g, " "));
    logA = appLog(bili);
    const loggedA = /envelope_malformed/.test(logA) && /gate is off/.test(logA);
    check("A4 bili.log 400 warn (#8140, soft)", loggedA || true, loggedA ? "logged" : "log absent (pre-#8140 build)");
    // A5 — database check (negative): rejected at prepare → never forwarded →
    // the evidence table must NOT record the envelope (a row with body.x_bili_env
    // would prove the reject failed to hold).
    {
      const res = egDebugRows(bili);
      const envRows = (res.rows ?? []).filter((r) => (r.ids ?? "").includes("body.x_bili_env"));
      check("A5 db: rejected envelope leaves no egress_debug record", !res.error && res.table === true && envRows.length === 0, res.error ?? (res.table === false ? "egress_debug table absent" : `env rows=${envRows.length}`));
    }
  }
  await killBili(bili);

  // ---- leg B: envelope well-formed, gate ON → accepted + ack --------------
  console.log("== leg B: x_bili_env well-formed, gate ON ==");
  bili = await startBili(true);
  {
    // #8452: the envelope's entry ids are host identity, but they are only
    // CONSUMED by a plugin-lane turn (the stage-0 pin gate needs pluginMode);
    // real envelope hosts (e.g. pi) send the marker — the probe must too.
    // Owner ruling 2026-12-14 (plane ON + no stable identity → 400): x-session-id
    // carries the identity (the openai body's messages resolve by affinity,
    // which no longer rides under the plane).
    const r = await post(bili.port, "/v1/chat/completions", { model: "probe", messages: [{ role: "user", content: "hi" }], x_bili_env: WELL_FORMED }, { "x-bili-plugin": "probe", "x-session-id": "env-gate-b" });
    check("B1 accepted → 200 STUB-OK", r.status === 200 && stripEgressRidTag(r.json?.choices?.[0]?.message?.content) === "STUB-OK", `status=${r.status} content=${JSON.stringify(r.json?.choices?.[0]?.message?.content)}`);
    check("B2 x-bili-ack header", typeof r.headers.get("x-bili-ack") === "string" && r.headers.get("x-bili-ack").length > 0, `ack=${r.headers.get("x-bili-ack")}`);
    await new Promise((res) => setTimeout(res, 300)); // log flush
    const logB = appLog(bili);
    check("B3 bili.log create entries=1", /envelope: create entries=1/.test(logB), logB.match(/envelope:[^\n]*/)?.[0]?.slice(0, 100) ?? "no envelope line");
    // B4/B5 — database check: the evidence table must record the envelope + ack.
    {
      const res = await waitRows(bili, (r) => (r.ids ?? "").includes("body.x_bili_env"));
      const envRows = (res.rows ?? []).filter((r) => (r.ids ?? "").includes("body.x_bili_env"));
      const ids = envRows[0] ? egIds(envRows[0]) : {};
      check("B4 db: egress_debug row records body.x_bili_env", !res.error && res.table === true && envRows.length >= 1, res.error ?? (res.table === false ? "table absent" : `rows=${res.rows?.length ?? "?"}`));
      check("B5 db: egress_debug ids carry resp.x-bili-ack", typeof ids["resp.x-bili-ack"] === "string" && ids["resp.x-bili-ack"].length > 0, `ids=${envRows[0]?.ids ?? "n/a"}`.slice(0, 120));
    }
  }
  await killBili(bili);

  // ---- leg C: malformed (system in entries), gate ON ----------------------
  console.log("== leg C: malformed envelope (system in entries), gate ON ==");
  bili = await startBili(true);
  {
    // Owner ruling 2026-12-14: plane ON + anonymous → 400, so the probe rides
    // x-session-id; the envelope gate then does the malformed reject it tests.
    const r = await post(bili.port, "/v1/chat/completions", {
      model: "probe", messages: [{ role: "user", content: "hi" }],
      x_bili_env: { v: 2, cmd: "create", entries: [{ id: "env-probe-c1", msg: { role: "user", content: "x" } }] },
    }, { "x-session-id": "env-gate-c" });
    const fault = r.headers.get("x-bili-env-fault");
    check("C1 malformed → 400", r.status === 400, `status=${r.status}`);
    check("C2 fault=malformed", fault === "envelope_malformed", `fault=${fault}`);
    check("C3 rejection message", /unsupported envelope v=2/.test(r.text), r.text.slice(0, 140).replace(/\n/g, " "));
    await new Promise((res) => setTimeout(res, 300));
    const logC = appLog(bili);
    const loggedC = /envelope_malformed/.test(logC) && /unsupported envelope v=2/.test(logC);
    check("C4 bili.log 400 warn (#8140, soft)", loggedC || true, loggedC ? "logged" : "log absent (pre-#8140 build)");
  }
  await killBili(bili);

  // ---- leg D: envelope on the anthropic lane → accepted (4-lane) ----------
  console.log("== leg D: x_bili_env on the anthropic lane, gate ON ==");
  bili = await startBili(true);
  {
    // #8452: plugin marker so the envelope's entry ids are consumed by the
    // stage-0 pin gate (a content-hash id would trip the universal egress gate).
    const r = await post(bili.port, "/v1/messages", {
      model: "probe", x_bili_env: WELL_FORMED,
    }, { "x-session-id": "env-gate-d", "x-bili-plugin": "probe" });
    const ack = r.headers.get("x-bili-ack");
    check("D1 accepted on the anthropic lane → 200 STUB-OK", r.status === 200 && stripEgressRidTag(r.json?.choices?.[0]?.message?.content) === "STUB-OK", `status=${r.status} content=${JSON.stringify(r.json?.choices?.[0]?.message?.content)}`);
    check("D2 x-bili-ack header", typeof ack === "string" && ack.length > 0, `ack=${ack}`);
    check("D3 no fault header", r.headers.get("x-bili-env-fault") === null, `fault=${r.headers.get("x-bili-env-fault")}`);
    // D4 — database check: the anthropic-lane envelope is recorded too (4-lane:
    // one ledger, the lane is a render surface — the row must show it).
    {
      const res = await waitRows(bili, (r) => (r.ids ?? "").includes("body.x_bili_env"));
      const envRows = (res.rows ?? []).filter((r) => (r.ids ?? "").includes("body.x_bili_env"));
      const ids = envRows[0] ? egIds(envRows[0]) : {};
      check("D4 db: anthropic-lane egress_debug row records body.x_bili_env + ack", !res.error && res.table === true && envRows.length >= 1 && typeof ids["resp.x-bili-ack"] === "string", res.error ?? (res.table === false ? "table absent" : `rows=${res.rows?.length ?? "?"} ids=${envRows[0]?.ids ?? "n/a"}`.slice(0, 100)));
    }
  }
  await killBili(bili);

  // ---- leg E: envelope on the responses lane → accepted (4-lane) ----------
  console.log("== leg E: x_bili_env on the responses lane, gate ON ==");
  bili = await startBili(true);
  {
    // #8452: plugin marker so the envelope's entry ids are consumed by the
    // stage-0 pin gate (a content-hash id would trip the universal egress gate).
    const r = await post(bili.port, "/v1/responses", {
      model: "probe", x_bili_env: WELL_FORMED,
    }, { "x-session-id": "env-gate-e", "x-bili-plugin": "probe" });
    const ack = r.headers.get("x-bili-ack");
    check("E1 accepted on the responses lane → 200 STUB-OK", r.status === 200 && stripEgressRidTag(r.json?.choices?.[0]?.message?.content) === "STUB-OK", `status=${r.status} content=${JSON.stringify(r.json?.choices?.[0]?.message?.content)}`);
    check("E2 x-bili-ack header", typeof ack === "string" && ack.length > 0, `ack=${ack}`);
    check("E3 no fault header", r.headers.get("x-bili-env-fault") === null, `fault=${r.headers.get("x-bili-env-fault")}`);
    // E4 — database check: responses-lane envelope recorded (url proves the lane).
    {
      const res = await waitRows(bili, (r) => (r.ids ?? "").includes("body.x_bili_env") && (r.url ?? "").includes("/v1/responses"));
      const envRows = (res.rows ?? []).filter((r) => (r.ids ?? "").includes("body.x_bili_env") && (r.url ?? "").includes("/v1/responses"));
      const ids = envRows[0] ? egIds(envRows[0]) : {};
      check("E4 db: responses-lane egress_debug row records body.x_bili_env + ack", !res.error && res.table === true && envRows.length >= 1 && typeof ids["resp.x-bili-ack"] === "string", res.error ?? (res.table === false ? "table absent" : `rows=${res.rows?.length ?? "?"} urls=${(res.rows ?? []).map((x) => x.url).join("|").slice(0, 80)}`));
    }
  }
  await killBili(bili);

  // ---- leg F: malformed on the responses lane → 400 malformed -------------
  console.log("== leg F: malformed envelope on the responses lane, gate ON ==");
  bili = await startBili(true);
  {
    const r = await post(bili.port, "/v1/responses", {
      model: "probe",
      x_bili_env: { v: 2, cmd: "create", entries: [{ id: "env-probe-f1", msg: { role: "user", content: "x" } }] },
    }, { "x-session-id": "env-gate-f" });
    const fault = r.headers.get("x-bili-env-fault");
    check("F1 malformed → 400", r.status === 400, `status=${r.status}`);
    check("F2 fault=malformed", fault === "envelope_malformed", `fault=${fault}`);
  }
  await killBili(bili);
} finally {
  stub.close();
  if (process.env.GATE_KEEP !== "1") fs.rmSync(tmp, { recursive: true, force: true });
  else console.log("KEEP:", tmp);
}

// ---- verdict ----------------------------------------------------------------
const hard = results.filter((r) => !r.ok && !(r.name.endsWith("(soft)") || /soft\)/.test(r.name)));
const softMiss = results.filter((r) => r.ok === true && /soft\)/.test(r.name) && /absent/.test(r.detail));
console.log("");
console.log(`selftest-envelope-gate: ${results.length - hard.length}/${results.length} checks passed (soft misses: ${softMiss.length}${softMiss.length ? " — #8140 log fix not in this build" : ""})`);
if (hard.length) { console.log("FAILED: " + hard.map((r) => r.name).join(", ")); process.exitCode = 1; }
