#!/usr/bin/env node
// upstream-recorder.mjs — logging reverse proxy between bili and the real
// model API. Every request is appended (JSONL) to RECORDER_OUT before being
// forwarded verbatim to RECORDER_TARGET. This gives the plugin lanes
// wire-level truth: which tools were declared, whether the nudge/compress
// system prompt actually reached the model (#3401 broke exactly this and no
// internal log caught it), and how context size evolves across turns.
//
//   node upstream-recorder.mjs &
//   env RECORDER_PORT=18099 RECORDER_TARGET=http://127.0.0.1:8199 \
//       RECORDER_OUT=/work/plugin-lanes/upstream.jsonl
//
// Records one line per request:
//   {t, method, path, headers, body}   // body parsed when JSON, else string
// Response timing/size is recorded as {t, status, ms, bytes} lines with
// tag:"resp" and the matching request seq.

import http from "node:http";
import { appendFileSync } from "node:fs";

const PORT = Number(process.env.RECORDER_PORT || 18099);
const TARGET = process.env.RECORDER_TARGET || "http://127.0.0.1:8199";
const OUT = process.env.RECORDER_OUT || "/dev/stdout";
const target = new URL(TARGET);
// Optional model-based routing for model-switch cells (S2): "m1=url1;m2=url2"
// — requests whose body `model` field matches a key go to that target,
// everything else falls through to the default. Unmatched = default, never
// a hard error (a mistyped switch must look like a switch, not a crash).
// A route value may carry a TRAILING PATH ("m2=http://… /chat/completions")
// that REWRITES the forwarded request path — needed for relays that serve
// the egress endpoints without the /v1 prefix the egress SDKs dial.
const routes = new Map();
for (const part of String(process.env.RECORDER_ROUTE || "").split(";")) {
  const i = part.indexOf("=");
  if (i > 0) {
    const m = part.slice(0, i).trim();
    const spec = part.slice(i + 1).trim();
    const sp = spec.lastIndexOf(" ");
    const u = sp > 0 ? spec.slice(0, sp) : spec;
    const p = sp > 0 ? spec.slice(sp + 1).trim() : null;
    if (m && /^https?:\/\//.test(u)) {
      const url = new URL(u);
      routes.set(m, { url, path: p && p.startsWith("/") ? p : null });
    }
  }
}

let seq = 0;
// auth headers must never reach the JSONL artifact — bili forwards the model
// API key into this hop on every request.
const SENSITIVE_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "x-api-key", "api-key"]);
let writeWarned = false;
function recordLine(obj) {
  try { appendFileSync(OUT, JSON.stringify(obj) + "\n"); }
  catch (err) {
    if (!writeWarned) { writeWarned = true; process.stderr.write(`upstream-recorder: cannot write ${OUT}: ${String(err)}\n`); }
  }
}
function maskHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h)) out[k] = SENSITIVE_HEADERS.has(k.toLowerCase()) ? "***" : v;
  return out;
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const my = ++seq;
    const myStart = Date.now();
    const body = Buffer.concat(chunks);
    let parsed = null;
    try { parsed = JSON.parse(body.toString("utf8")); } catch { parsed = null; }
    const model = typeof parsed?.model === "string" ? parsed.model : undefined;
    const route = (model && routes.get(model)) || null;
    const upTarget = route ? route.url : target;
    const qIdx = req.url.indexOf("?");
    const upPath = route?.path
      ? route.path + (qIdx > -1 ? req.url.slice(qIdx) : "")
      : (upTarget.pathname === "/" ? "" : upTarget.pathname.replace(/\/$/, "")) + req.url;
    const rec = {
      seq: my,
      tag: "req",
      t: new Date().toISOString(),
      method: req.method,
      path: req.url,
      headers: maskHeaders(req.headers),
      body: parsed !== null ? parsed : body.toString("utf8").slice(0, 4000),
      routedTo: `${upTarget.hostname}:${upTarget.port || 80}`,
    };
    recordLine(rec);

    const upstreamHeaders = { ...req.headers };
    delete upstreamHeaders.host;
    delete upstreamHeaders["content-length"];
    const upReq = http.request(
      {
        hostname: upTarget.hostname,
        port: upTarget.port || 80,
        method: req.method,
        path: upPath,
        headers: { ...upstreamHeaders, host: upTarget.host },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode, upRes.headers);
        let bytes = 0;
        // Keep a capped 16KiB HEAD + 256KiB rolling TAIL of the response
        // body. TAIL: usage / cached_tokens live in the FINAL chunk for JSON
        // and Anthropic message_delta SSE events. HEAD: Anthropic
        // message_start (the INPUT usage) lives in the FIRST event of an SSE
        // stream — a pure tail dropped it for long generations (>256KiB
        // streams, e.g. a 309s verbose reply) and the ledger recorded
        // usage=null for those calls (batch D dsh-AM-AM-S0-CA t5). Both
        // halves stay parseable by the line scanners; the truncation marker
        // is not an SSE data line.
        const head = [];
        let headLen = 0;
        const tail = [];
        let tailLen = 0;
        const push = (c) => {
          if (headLen < 16384) {
            head.push(c.slice(0, 16384 - headLen));
            headLen += Math.min(c.length, 16384 - headLen);
          }
          tail.push(c);
          tailLen += c.length;
          while (tailLen > 262144 && tail[0]) {
            tailLen -= tail[0].length;
            if (tailLen <= 0) tail.shift();
          }
        };
        upRes.on("data", (c) => { bytes += c.length; push(c); res.write(c); });
        upRes.on("end", () => {
          res.end();
          recordLine({
            seq: my, tag: "resp", t: new Date().toISOString(), status: upRes.statusCode,
            ms: Date.now() - myStart, bytes,
            body: (() => {
              const h = Buffer.concat(head).toString("utf8");
              const t = Buffer.concat(tail).toString("utf8").slice(-262144);
              return bytes > 262144 ? h + "\n<<<recorder: middle truncated >>>\n" + t : t;
            })(),
          });
        });
      },
    );
    upReq.on("error", (err) => {
      recordLine({ seq: my, tag: "error", err: String(err) });
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("recorder upstream error: " + String(err));
    });
    upReq.end(body);
  });
});

server.listen(PORT, "127.0.0.1", () => {
  // stderr: cell-core pipes the recorder's stdout straight into OUT, so a
  // stdout banner would land inside the JSONL artifact (ledger tolerates it,
  // but the file must stay pure).
  process.stderr.write(`upstream-recorder listening on 127.0.0.1:${PORT} -> ${TARGET} (log ${OUT})\n`);
});
