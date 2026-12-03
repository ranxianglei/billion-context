#!/usr/bin/env node
// upstream.mjs — the shared STUB UPSTREAM for model-free gate runs (Tier 1).
//
// One HTTP server, four egress lanes, canned deterministic responses:
//   IC  POST /v1/chat/completions                JSON (+SSE when body.stream)
//   IR  POST /v1/responses                       JSON
//   AM  POST /v1/messages                        SSE (message_start..message_stop)
//   GA  POST /v1beta/models/<m>:generateContent  JSON | :streamGenerateContent SSE
//
// Why a stub: everything the MECHANISM bits assert on (egress wire shape,
// budget field, pck, storage, msgid plane, envelope, fold/retry mechanics)
// is readable from the bili<->upstream traffic and the storage — the model's
// *mind* is not involved. A canned upstream makes those gates deterministic
// and CI-runnable (no 8299, no model quota, no flaky recall).
//
// Features:
//   • state.reqs.<lane>  — every request recorded (path, body, headers) for
//     assertions (e.g. W5/W6 signature round-trip, D8 pck, D10 budget field)
//   • per-lane canned text via opts.texts
//   • thinking generation (AM thinking+signature / GA thought+thoughtSignature)
//     via opts.thinking = { am: "SIG-AM-…", ga: "SIG-GA-…" } — the FIRST
//     response of a lane carries the thinking block; replayed blocks in later
//     requests are recorded so byte-fidelity can be asserted
//   • prefix-cache simulation (opts.prefixCache) — when a request's message
//     sequence repeats a previous prefix, usage reports cached_tokens for it
//     (B-layer ACCOUNTING checks, not real model caching)
//   • fault script (opts.fault = [{ lane?, match?(body,seq), status, body?,
//     delayMs?, once? }]) — deterministic upstream failures for the fault
//     family (400 ladders, empty completions, first-byte hangs, 5xx)
//
// CLI: node upstream.mjs [--port N] [--prefix-cache] [--fault file.json]
//      [--thinking am=SIG…,ga=SIG…]  → prints "LISTENING <url>"
//
import http from "node:http";
import net from "node:net";
import { readFileSync } from "node:fs";

const LANE_RE = {
  ic: (p) => p === "/v1/chat/completions",
  ir: (p) => p === "/v1/responses",
  am: (p) => p === "/v1/messages",
  ga: (p) => /\/v1beta\/models\/.+:(generateContent|streamGenerateContent)$/.test(p),
};
const laneOf = (p) => (LANE_RE.ic(p) ? "ic" : LANE_RE.ir(p) ? "ir" : LANE_RE.am(p) ? "am" : LANE_RE.ga(p) ? "ga" : null);

/** Canned response bodies per lane. `model` is echoed from the request. */
function icBody(model, text, usage) {
  return JSON.stringify({
    id: `stub_ic_${Math.random().toString(36).slice(2, 8)}`,
    object: "chat.completion",
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage,
  });
}
function icSse(model, text, usage) {
  const chunk = (delta, finish) => `data: ${JSON.stringify({ id: "stub_ic_sse", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`;
  return (
    chunk({ role: "assistant", content: "" }) +
    chunk({ content: text }) +
    chunk({}, "stop") +
    `data: [DONE]\n\n` +
    // usage-arrives-along chunk (sglang-style; bili reads it when present)
    `data: ${JSON.stringify({ id: "stub_ic_sse", object: "chat.completion.chunk", model, choices: [], usage })}\n\n`
  );
}
function irBody(model, text, usage) {
  return JSON.stringify({
    id: `resp_stub_${Math.random().toString(36).slice(2, 8)}`,
    object: "response",
    model,
    status: "completed",
    output: [{ type: "message", id: `msg_stub_${Math.random().toString(36).slice(2, 8)}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }],
    usage,
  });
}
/** AM SSE. When sig is given, the stream carries a thinking block
 *  {type:"thinking", thinking, signature} BEFORE the text block — the shape
 *  bili's egress must later replay byte-identically (#1320/#2432/#5998). */
function amSse(text, usage, sig, thinkText, thinkingOnly) {
  const out = [];
  out.push(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: `msg_stub_${Math.random().toString(36).slice(2, 8)}`, role: "assistant", model: "stub", content: [], usage: { input_tokens: usage.input_tokens, output_tokens: 0, ...(usage.cache_read_input_tokens ? { cache_read_input_tokens: usage.cache_read_input_tokens } : {}) } } })}\n\n`);
  let idx = 0;
  // thinkingOnly needs a signed block: an unsigned thinking block is dropped
  // before egress rendering, so the host would see a bare empty turn.
  const blockSig = sig ?? (thinkingOnly ? "stub_think_sig" : null);
  if (blockSig) {
    out.push(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "thinking" } })}\n\n`);
    out.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "thinking_delta", thinking: thinkText ?? "stub deep thought" } })}\n\n`);
    out.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "signature_delta", signature: blockSig } })}\n\n`);
    out.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`);
    idx++;
  }
  // thinkingOnly = the #732/#821 degenerate shape: a completed turn whose ONLY
  // block is thinking (zero visible text, zero tool calls).
  if (!thinkingOnly) {
    out.push(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "text", text: "" } })}\n\n`);
    out.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "text_delta", text } })}\n\n`);
    out.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`);
  }
  out.push(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens } })}\n\n`);
  out.push(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
  return out.join("");
}
function gaBody(text, usage, sig) {
  const parts = [];
  if (sig) parts.push({ text: "stub ga thought", thought: true, thoughtSignature: sig });
  parts.push({ text });
  return JSON.stringify({
    candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
    usageMetadata: usage,
  });
}
function gaSse(text, usage) {
  return (
    `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }] })}\n\n` +
    `data: ${JSON.stringify({ usageMetadata: usage })}\n\n`
  );
}

/**
 * Start the stub upstream.
 * opts: { port?, texts?, thinking?: {am?, ga?}, prefixCache?, fault?, log? }
 * → Promise<{ srv, port, url, state, close() }>
 * state: { reqs: {ic,ir,am,ga}, amThinkingReplayed: [], gaThoughtReplayed: [], faults: [] }
 */
export function startStubUpstream(opts = {}) {
  const base = opts.baseUrl ?? "http://127.0.0.1";
  const texts = opts.texts ?? {};
  const state = {
    reqs: { ic: [], ir: [], am: [], ga: [] },
    amThinkingReplayed: [], // thinking blocks seen INSIDE incoming AM requests (replay evidence)
    gaThoughtReplayed: [],  // thought parts seen INSIDE incoming GA requests (replay evidence)
    faults: [],             // {lane, seq, matched, status, rule}
  };
  const seq = { ic: 0, ir: 0, am: 0, ga: 0 };
  // prefix-cache simulation bookkeeping
  const prevHash = { ic: null, ir: null, am: null };

  const hashPrefix = (lane, body) => {
    // stable identity of the leading message sequence (the cacheable prefix)
    const msgs = lane === "ir" ? body?.input : body?.messages;
    if (!Array.isArray(msgs)) return null;
    return JSON.stringify(msgs).slice(0, 200_000);
  };

  const usageFor = (lane, body, promptTok) => {
    let cached = 0;
    if (opts.prefixCache) {
      const h = hashPrefix(lane, body);
      if (h && prevHash[lane] === h) cached = Math.max(0, promptTok - 4); // repeated prefix ⇒ (nearly) all cached
      prevHash[lane] = h;
    }
    const out = {
      ic: { prompt_tokens: promptTok, prompt_tokens_details: { cached_tokens: cached }, completion_tokens: 8, total_tokens: promptTok + 8 },
      ir: { input_tokens: promptTok, input_tokens_details: { cached_tokens: cached, cache_write_tokens: 0 }, output_tokens: 8, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: promptTok + 8 },
      am: { input_tokens: promptTok, cache_read_input_tokens: cached, output_tokens: 8 },
    }[lane];
    const g = { promptTokenCount: promptTok, cachedContentTokenCount: cached, candidatesTokenCount: 8, totalTokenCount: promptTok + 8 };
    return lane === "ga" ? g : out;
  };

  // replay evidence: scan incoming requests for thinking blocks / thought parts
  const recordReplays = (lane, body) => {
    if (lane === "am") {
      for (const m of Array.isArray(body?.messages) ? body.messages : []) {
        const blocks = Array.isArray(m?.content) ? m.content : [];
        for (const b of blocks) if (b && b.type === "thinking" && typeof b.signature === "string") state.amThinkingReplayed.push({ thinking: b.thinking ?? "", signature: b.signature });
      }
    } else if (lane === "ga") {
      const walk = (arr) => {
        for (const c of arr ?? []) for (const p of c?.parts ?? []) if (p && p.thought && typeof p.thoughtSignature === "string") state.gaThoughtReplayed.push({ text: p.text ?? "", thoughtSignature: p.thoughtSignature });
      };
      walk(body?.contents);
    }
  };

  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {}
      const u = new URL(req.url, base);
      const lane = laneOf(u.pathname);
      if (!lane) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `stub: no lane for ${req.url}` } }));
        return;
      }
      const n = seq[lane]++;
      state.reqs[lane].push({ seq: n, path: u.pathname, body, headers: req.headers });
      recordReplays(lane, body);

      const model = body?.model ?? "stub-model";
      const promptTok = estimateTokens(body);
      const text = texts[lane] ?? `stub-${lane}-answer`;
      const sigAm = opts.thinking?.am && n === 0;
      const sigGa = opts.thinking?.ga && n === 0;
      const usage = usageFor(lane, body, promptTok);

      // fault script: first matching unused rule wins. delayMs>0 without a
      // status/body = latency injection (normal response after the delay).
      let fault = null;
      if (Array.isArray(opts.fault)) {
        for (const rule of opts.fault) {
          if (rule.once && rule._used) continue;
          if (rule.lane && rule.lane !== lane) continue;
          if (rule.match && !rule.match(body, n)) continue;
          rule._used = true;
          fault = rule;
          break;
        }
      }
      if (fault) {
        const delayOnly = fault.status === undefined && !fault.body && (fault.delayMs ?? 0) > 0;
        state.faults.push({ lane, seq: n, status: delayOnly ? "latency" : (fault.status ?? 500), rule: { match: rule_match_desc(fault), delayMs: fault.delayMs } });
        const doRes = () => {
          if (fault.delayMs === 0 && fault.status === undefined && !fault.body) { /* pure hang: never respond */ return; }
          if (delayOnly) { respondNormal(); return; }
          const status = fault.status ?? 500;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(fault.body ? (typeof fault.body === "string" ? fault.body : JSON.stringify(fault.body)) : JSON.stringify({ error: { message: `stub fault ${status}` } }));
        };
        if (fault.delayMs) setTimeout(doRes, fault.delayMs); else doRes();
        return;
      }

      function respondNormal() {
      if (lane === "ic") {
        if (body?.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(icSse(model, text, usage));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(icBody(model, text, usage));
        }
      } else if (lane === "ir") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(irBody(model, text, usage));
      } else if (lane === "am") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(amSse(text, usage, sigAm ? opts.thinking.am : null, undefined, opts.thinkingOnly?.am === true));
      } else {
        if (u.pathname.endsWith(":streamGenerateContent")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(gaSse(text, usage));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(gaBody(text, usage, sigGa ? opts.thinking.ga : null));
        }
      }
      }
      respondNormal();
    });
  });
  return new Promise((resolve, reject) => {
    srv.listen(opts.port ?? 0, "127.0.0.1", () => {
      const port = srv.address().port;
      resolve({
        srv,
        port,
        url: `http://127.0.0.1:${port}`,
        state,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
    srv.on("error", reject);
  });
}
function rule_match_desc(fault) {
  return fault.match ? "predicate" : "always";
}

/** crude token estimate: ~4 chars/token over the serialized body */
export function estimateTokens(body) {
  return Math.max(8, Math.round(JSON.stringify(body).length / 4));
}

// ---------- CLI ----------
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop());
if (isMain) {
  const arg = (k, d = false) => {
    const i = process.argv.indexOf(k);
    return i > -1 ? process.argv[i + 1] : d;
  };
  const opts = {};
  const port = arg("--port");
  if (port && /^\d+$/.test(port)) opts.port = Number(port);
  if (process.argv.includes("--prefix-cache")) opts.prefixCache = true;
  const faultFile = arg("--fault");
  if (faultFile) opts.fault = JSON.parse(readFileSync(faultFile, "utf8"));
  const think = arg("--thinking");
  if (think) {
    opts.thinking = {};
    for (const kv of think.split(",")) {
      const [k, v] = kv.split("=");
      if (v) opts.thinking[k.trim()] = v.trim();
    }
  }
  startStubUpstream(opts).then((s) => {
    console.log(`LISTENING ${s.url}`);
    // keep alive until signalled
    process.on("SIGTERM", () => { s.close().then(() => process.exit(0)); });
    process.on("SIGINT", () => { s.close().then(() => process.exit(0)); });
  }).catch((e) => { console.error(e); process.exit(1); });
}
export function stubFreePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
    s.on("error", rej);
  });
}
