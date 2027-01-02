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
//   • prefix-cache simulation (opts.prefixCache) — usage reports cached_tokens
//     for the message sequence shared with the previous request's prefix
//     (B-layer ACCOUNTING checks, not real model caching)
//   • fault script (opts.fault = [{ lane?, match?(body,seq), status, body?,
//     delayMs?, once? }]) — deterministic upstream failures for the fault
//     family (400 ladders, empty completions, first-byte hangs, 5xx)
//   • cell-mode context growth (opts.fillerTokens) — responses default to a
//     deterministic filler of ~fillerTokens tokens so the window fills
//     without a real model; "GATE-STUB-SHORT" in the request yields "OK"
//   • read plans — prompt lines `read /path (offset N, limit M)` are answered
//     as the NEXT chunk's `read` tool call (arg names from the host's own tool
//     declaration, incl. IR top-level `parameters`). Issuance is globally
//     IDEMPOTENT per path:offset (a per-request history count restarts after
//     a fold prunes the read calls → the same chunks get re-read forever →
//     nudge→fold storm, observed runs 5-7). Drives the S0 growth sequence on
//     every egress wire.
//   • DETERMINISTIC FOLD CADENCE (cell-mode folds, priority: summary >
//     fold-cadence > read > text) — the stub is a well-behaved model that
//     folds once its turn has grown a lot: read tool calls issued in the
//     CURRENT turn (user-prompt fingerprint boundary) ≥ foldEvery (default
//     24, opts.foldEvery / --fold-every) → answer with the compress tool
//     call, then the counter resets. The read plan is a byte-sequence in the
//     prompt and dsh issues exactly one read per plan line (idempotent below),
//     so the fold fires at a FIXED plan position on any machine: t1 (13
//     reads) never folds (A1), t2/t5a fold exactly once each at read #foldEvery
//     (A2/A3), short turns do no reads (A1). Deliberately NOT nudge-gated:
//     whether the product's nudge reaches the wire depends on the self-heal
//     latch (#4578, fix #6194 open), which fires non-deterministically with
//     round interleaving — a nudge-gated trigger made the t5a fold a
//     per-machine coin flip (first CI run: all six cells folds=1, A2/A3 red).
//     The nudge itself stays measured product-side (bit D5, log-based).
//     Guards: hasCompressInHistory TAIL-SCOPED (a compress tool call within
//     the last 2 messages = the ACP-loop re-request right after a fold →
//     never double fold; older compress calls in re-sent history are the
//     normal plugin-lane wire carrier, KDD #7); ≥2 ACP-tagged refs visible
//     (AM tool messages carry no tag — an untagged-mass estEnd fallback
//     extends the span to ≥4). Range = first visible ref .. the
//     second-to-last (live tail excluded; overlap with an already-folded head
//     is safe — KDD #12 shared unit projection re-screens). The dsh host
//     executes it server-side (plugin lane, KDD #7) → a real fold, model-free.
//   • summary guard — a request whose first system-ish content starts with
//     "Compression Philosophy" (the kernel defaultPrompts marker, golden
//     pinned) is a POST-FOLD summary turn: the stub answers plain short text
//     and NEVER issues a tool call (summarizing content quotes prompt lines;
//     matching them would fabricate reads/compresses out of a summary).
//   • POST/GET /flush_cache — resets the prefix-cache bookkeeping (B8 cold
//     start) — sglang-shaped {status:"success"}
//
// CLI: node upstream.mjs [--port N] [--prefix-cache] [--fault file.json]
//      [--thinking am=SIG…,ga=SIG…] [--filler-tokens N] [--trace FILE]
//      → prints "LISTENING <url>" (--trace: per-request decision log, cell mode)
//
import http from "node:http";
import { readFileSync, appendFileSync } from "node:fs";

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
/** IR SSE — OpenAI Responses streaming events (dsh's responses client always
 *  sends stream:true; a JSON 200 makes the SDK see "no response"). The
 *  x-stainless SDK keys off the `event:` names; the final response.completed
 *  carries the full object incl. usage. */
function irSseText(model, text, usage) {
  const id = `resp_stub_${Math.random().toString(36).slice(2, 8)}`;
  const mid = `msg_stub_${Math.random().toString(36).slice(2, 8)}`;
  const e = (t, d) => `event: ${t}\ndata: ${JSON.stringify(d)}\n\n`;
  const base = { id, object: "response", model, status: "in_progress", output: [] };
  const item = { type: "message", id: mid, role: "assistant", status: "in_progress", content: [] };
  return (
    e("response.created", { type: "response.created", response: base }) +
    e("response.output_item.added", { type: "response.output_item.added", output_index: 0, item }) +
    e("response.content_part.added", { type: "response.content_part.added", item_id: mid, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }) +
    e("response.output_text.delta", { type: "response.output_text.delta", item_id: mid, output_index: 0, content_index: 0, delta: text }) +
    e("response.output_text.done", { type: "response.output_text.done", item_id: mid, output_index: 0, content_index: 0, text }) +
    e("response.content_part.done", { type: "response.content_part.done", item_id: mid, output_index: 0, content_index: 0, part: { type: "output_text", text, annotations: [] } }) +
    e("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { ...item, status: "completed", content: [{ type: "output_text", text, annotations: [] }] } }) +
    e("response.completed", { type: "response.completed", response: { id, object: "response", model, status: "completed", output: [{ ...item, status: "completed", content: [{ type: "output_text", text, annotations: [] }] }], usage } })
  );
}
/** IR SSE for a tool call (compress/read): one function_call output item. */
function irSseTool(model, usage, name, callId, argsJson) {
  const id = `resp_stub_${Math.random().toString(36).slice(2, 8)}`;
  const iid = `fc_stub_${callId}`;
  const e = (t, d) => `event: ${t}\ndata: ${JSON.stringify(d)}\n\n`;
  const base = { id, object: "response", model, status: "in_progress", output: [] };
  const item = { type: "function_call", id: iid, call_id: callId, name, arguments: "" };
  return (
    e("response.created", { type: "response.created", response: base }) +
    e("response.output_item.added", { type: "response.output_item.added", output_index: 0, item }) +
    e("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", item_id: iid, output_index: 0, delta: argsJson }) +
    e("response.function_call_arguments.done", { type: "response.function_call_arguments.done", item_id: iid, output_index: 0, arguments: argsJson }) +
    e("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: argsJson, status: "completed" } }) +
    e("response.completed", { type: "response.completed", response: { id, object: "response", model, status: "completed", output: [{ ...item, arguments: argsJson, status: "completed" }], usage } })
  );
}

/** Extract {id, output} from an IR response payload — the JSON body or the
 *  terminal response.completed SSE event (both shapes carry the full object
 *  incl. the output items). Used by the #9882 delta-chain store: the stored
 *  conversation must carry the assistant items the response produced, so a
 *  later delta request rebuilds the same view a store=true upstream has. */
function irResponseMeta(s) {
  for (const line of String(s).split("\n")) {
    if (!line.startsWith("data: ")) continue;
    try {
      const d = JSON.parse(line.slice(6));
      if (d?.type === "response.completed" && d.response && typeof d.response.id === "string") {
        return { id: d.response.id, output: Array.isArray(d.response.output) ? d.response.output : [] };
      }
    } catch {}
  }
  try {
    const d = JSON.parse(s);
    if (d?.object === "response" && typeof d.id === "string") return { id: d.id, output: Array.isArray(d.output) ? d.output : [] };
  } catch {}
  return null;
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
  out.push(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, ...(usage.cache_read_input_tokens ? { cache_read_input_tokens: usage.cache_read_input_tokens } : {}) } })}\n\n`);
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

// ---------------------------------------------------------------- cell mode --
// Deterministic filler (~4 chars/token), stable across turns and runs so fold
// decisions and prefix-cache hashes are reproducible.
function fillerText(lane, tokens) {
  const target = Math.max(0, Math.round(tokens * 4));
  const out = [];
  let i = 0;
  let len = 0;
  while (len < target) {
    const line = `FILLER-${lane}-${String(i).padStart(4, "0")}: gate filler line for deterministic context growth (word-${(i * 7) % 97}, word-${(i * 13) % 89}).\n`;
    out.push(line);
    len += line.length;
    i++;
  }
  return out.join("");
}

// Kernel nudge markers (kernel/src/nudge-text.ts — golden-pinned wording):
// gentle voice = "This is an efficiency nudge to compress early …",
// emergency voice = "⚠️ Context limit reached — compress now."
const NUDGE_EMERGENCY = "Context limit reached"; // the only voice that makes folding expected (see the emergency-only gate below; the gentle "efficiency nudge to compress early" is advisory and models ignore it freely)

/** Kernel-internal summary calls (preflight/auto compression): the model is
 *  asked to WRITE a block summary, not to act. Distinguished by the kernel's
 *  compression system prompt (defaultPrompts — golden-pinned wording); the
 *  stub must answer those with plain summary text, NEVER a tool call. */
function hasCompressionSystem(lane, body) {
  const head = (s) => String(s ?? "").slice(0, 40).startsWith("Compression Philosophy");
  if (lane === "ga") return head(body?.systemInstruction);
  const msgs = lane === "ir" ? (body?.input ?? []) : (body?.messages ?? []);
  return msgs.some((m) => m && m.role === "system" && head(typeof m.content === "string" ? m.content : (m.content?.[0]?.text ?? "")));
}

/** One ref per MESSAGE: the FIRST ACP-tagged ref in each message, in order —
 *  the message's own id. acpRefsInRaw over the whole raw is unsafe: kernel
 *  prompt PROSE embeds example tags (the ACP-TAGS doc cites <acp …>m00175</acp>)
 *  and rendered fold sections quote refs, so a max-over-raw endpoint can point
 *  past the session's live ref space and the apply gets clamped/rejected. */
function headRefsOf(lane, body) {
  const first = (c) => {
    const s = typeof c === "string" ? c : JSON.stringify(c ?? "");
    const m = s.match(/m(\d{5})(?:\\u003c|<)\/acp>/);
    return m ? Number(m[1]) : null;
  };
  const msgs = lane === "ir" ? (body?.input ?? []) : (lane === "ga" ? (body?.contents ?? []) : (body?.messages ?? []));
  const nums = [];
  for (const m of msgs) {
    if (lane === "ir") {
      // responses wire: tool results are function_call_output items whose
      // tagged bytes live in `output`, NOT in a content field — scanning
      // content alone misses the whole read-result ref space (IR-CB folds=0:
      // the stub saw only 3 message tags, picked a 14-ref range under the
      // 5000-char floor, and the fold was rejected; the output-field refs
      // 5..754 were the real compressible head all along).
      const n = first(m?.content) ?? first(m?.output);
      if (n != null) nums.push(n);
      continue;
    }
    const n = first(lane === "ga" ? m?.parts : m?.content);
    if (n != null) nums.push(n);
  }
  return nums;
}

/** Kernel nudge injections arrive as role:"user" TEXT messages appended
 *  AFTER the turn's prompt (fix1 AM-CA forensics: the 9.1K "This is an
 *  efficiency nudge…" message sat at the tail of the AM history, and its
 *  rendered bytes changed between requests — token attrs / tag re-render —
 *  so a last-user-text boundary chased it and reset the cadence counter
 *  every round). They are not turn boundaries: skip them. */
function isNudgeText(s) {
  return s.startsWith("This is an efficiency nudge") || s.includes("Context limit reached");
}

/** Fingerprint of the LAST USER prompt (content len + tail 200 chars) — the
 *  turn boundary for the read-cadence fold counter: a new prompt resets the
 *  counter, so folds can only happen INSIDE the turn that did the reading. */
function lastUserFingerprint(lane, body) {
  let content = null;
  if (lane === "ir") {
    // The IR (responses) lane appends the kernel's efficiency-nudge as a
    // role:"user" TEXT message at the tail of input, and its rendered bytes
    // churn between requests (token attrs / tag re-render). Chasing it as the
    // turn boundary reset the read-cadence counter every round, so the stub
    // never reached foldEvery inside t2 — the product's OWN overflow fold then
    // covered the head, and the stub's t5a fold was refold-blocked (folds=1 on
    // slow machines). Empty user items (tool_result carriers) are not boundary
    // material either. Skip both — the same rule AM/GA already apply.
    for (let i = (body?.input ?? []).length - 1; i >= 0; i--) {
      const it = body.input[i];
      if (it?.role !== "user") continue;
      const c = it?.input_content ?? it?.content;
      const s = typeof c === "string" ? c : JSON.stringify(c ?? "");
      if (!s.length) continue;
      if (isNudgeText(s)) continue;
      content = c;
      break;
    }
  } else if (lane === "ga") {
    // GA: tool results arrive as role:"user" contents with functionResponse
    // parts (no text) — same skip rule as AM tool_result.
    for (let i = (body?.contents ?? []).length - 1; i >= 0; i--) {
      const c = body.contents[i];
      if (c?.role !== "user") continue;
      if (!(c?.parts ?? []).some((p) => typeof p?.text === "string" && p.text.length > 0)) continue;
      const ptexts = (c.parts ?? []).filter((p) => typeof p?.text === "string").map((p) => p.text).join("");
      if (!ptexts.length) continue;
      if (isNudgeText(ptexts)) continue;
      content = ptexts;
      break;
    }
  } else {
    // AM: tool results arrive as role:"user" messages whose content is an
    // array of tool_result blocks — they are NOT turn boundaries. Skip
    // them; the boundary is the last user message carrying real text.
    for (let i = (body?.messages ?? []).length - 1; i >= 0; i--) {
      const m = body.messages[i];
      if (m?.role !== "user") continue;
      const texts = typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content.filter((b) => (typeof b === "string" ? b.length > 0 : b?.type === "text")).map((b) => (typeof b === "string" ? b : b?.text ?? "")).join("") : "");
      if (!texts.length) continue;
      if (isNudgeText(texts)) continue;
      content = texts;
      break;
    }
  }
  if (content == null) return null;
  const s = typeof content === "string" ? content : JSON.stringify(content);
  return s.length + ":" + s.slice(-200);
}

/** m-refs inside ACP tags only (prose examples carry bare refs — never trust
 *  those; a range endpoint that is not a live ref fails the apply). */
function acpRefsInRaw(raw) {
  const refs = [];
  const re = /m(\d{5})(?:\\u003c|<)\/acp>/g;
  let m;
  while ((m = re.exec(raw))) refs.push("m" + m[1]);
  return refs;
}

// Re-request guard, TAIL-SCOPED. The plugin lane keeps the compress
// tool call+result in the client's re-sent history for the WHOLE session
// (KDD #7: the wire carrier is the tool call). A whole-history scan therefore
// stays true after the first fold and kills every later nudge→compress round
// (am9: 5 idle nudge rounds → self-heal latched → t5a never folded). Only the
// immediate ACP-loop re-request (fold just executed: the compress call is the
// newest assistant action, ≤2 messages from the end) must be blocked.
function hasCompressInHistory(lane, body) {
  const recent = (arr, idx) => idx >= 0 && arr.length - 1 - idx <= 2;
  if (lane === "ic") {
    const msgs = body?.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.some((tc) => tc.function?.name === "compress")) return recent(msgs, i);
    }
    return false;
  }
  if (lane === "am") {
    const msgs = body?.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const c = msgs[i]?.content;
      if (Array.isArray(c) && c.some((b) => b && b.type === "tool_use" && b.name === "compress")) return recent(msgs, i);
    }
    return false;
  }
  if (lane === "ga") {
    const cs = body?.contents ?? [];
    for (let i = cs.length - 1; i >= 0; i--) {
      if ((cs[i]?.parts ?? []).some((p) => p && p.functionCall?.name === "compress")) return recent(cs, i);
    }
    return false;
  }
  if (lane === "ir") {
    const inp = body?.input ?? [];
    for (let i = inp.length - 1; i >= 0; i--) {
      if (inp[i] && inp[i].type === "function_call" && inp[i].name === "compress") return recent(inp, i);
    }
    return false;
  }
  return false;
}

/** Read plans out of the prompt: the S0 drivers phrase chunked reads as
 *  `read /path (offset N, limit M)` lines. Deduped, order-preserving. */
function readPlanFromRaw(raw) {
  const plan = [];
  const seen = new Set();
  const re = /read (\S+) \(offset (\d+), limit (\d+)\)/g;
  let m;
  while ((m = re.exec(raw))) {
    const key = `${m[1]}:${m[2]}`;
    if (!seen.has(key)) { seen.add(key); plan.push({ path: m[1], offset: Number(m[2]), limit: Number(m[3]) }); }
  }
  return plan;
}

/** Read-tool ARGUMENT NAMES from the host's own tool declaration — they are
 *  host-owned; fall back to the common {path, offset, limit}. */
function readToolArgNames(body) {
  for (const t of body?.tools ?? []) {
    const name = t?.function?.name ?? t?.name;
    if (name !== "read") continue;
    const props = t?.function?.parameters?.properties ?? t?.parameters?.properties ?? t?.input_schema?.properties ?? t?.function?.declaration?.parameters?.properties ?? null;
    if (!props) continue;
    const keys = Object.keys(props);
    const pathKey = keys.find((k) => /path/i.test(k)) ?? "path";
    const offsetKey = keys.find((k) => /offset|start|begin/i.test(k)) ?? "offset";
    const limitKey = keys.find((k) => k !== pathKey && /limit|count|max|size|end/i.test(k)) ?? "limit";
    return { path: pathKey, offset: offsetKey, limit: limitKey };
  }
  return { path: "path", offset: "offset", limit: "limit" };
}

/** Lane-correct `read` tool-call responses (same shape discipline as the
 *  compress responses: IC JSON/SSE tool_calls, AM tool_use + input_json_delta,
 *  GA functionCall, IR function_call). */
function readResponse(lane, n, usage, model, arg, stream) {
  const a = JSON.stringify(arg);
  const id = `call_stub_r${n}`;
  if (lane === "ic" && !stream) {
    return JSON.stringify({
      id: `stub_ic_${n}`,
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read", arguments: a } }] }, finish_reason: "tool_calls" }],
      usage,
    });
  }
  if (lane === "ic") {
    const chunk = (delta, finish) => `data: ${JSON.stringify({ id: "stub_ic_sse", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`;
    return (
      chunk({ role: "assistant", content: "" }) +
      chunk({ tool_calls: [{ index: 0, id, type: "function", function: { name: "read", arguments: "" } }] }) +
      chunk({ tool_calls: [{ index: 0, function: { arguments: a } }] }) +
      chunk({}, "tool_calls") +
      `data: [DONE]\n\n` +
      `data: ${JSON.stringify({ id: "stub_ic_sse", object: "chat.completion.chunk", model, choices: [], usage })}\n\n`
    );
  }
  if (lane === "am") {
    const out = [];
    out.push(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: `msg_stub_r${n}`, role: "assistant", model: "stub", content: [], usage: { input_tokens: usage.input_tokens, output_tokens: 0, ...(usage.cache_read_input_tokens ? { cache_read_input_tokens: usage.cache_read_input_tokens } : {}) } } })}\n\n`);
    out.push(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_stub_r${n}`, name: "read", input: {} } })}\n\n`);
    out.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: a } })}\n\n`);
    out.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
    out.push(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, ...(usage.cache_read_input_tokens ? { cache_read_input_tokens: usage.cache_read_input_tokens } : {}) } })}\n\n`);
    out.push(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
    return out.join("");
  }
  if (lane === "ga") {
    const part = { functionCall: { name: "read", args: arg } };
    if (stream) {
      return (
        `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }] })}\n\n` +
        `data: ${JSON.stringify({ usageMetadata: usage })}\n\n`
      );
    }
    return JSON.stringify({
      candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }],
      usageMetadata: usage,
    });
  }
  // IR
  if (stream) return irSseTool(model, usage, "read", id, a);
  return JSON.stringify({
    id: `resp_stub_r${n}`,
    object: "response",
    model,
    status: "completed",
    output: [{ type: "function_call", call_id: id, name: "read", arguments: a }],
    usage,
  });
}

/** Build the lane-correct `compress` tool-call payload for the given ref
 *  span. content = ONE string JSON-encoding the range array (the advertised
 *  line-form-adjacent shape kernel parseCompressInput accepts, #4252). */
function compressArgs(minRef, maxRef) {
  const summary = `Stub fold (gate Tier-1, model-free): ${minRef}–${maxRef} distilled by the canned upstream. Mechanism-only run — summary content is not model-authored; recall quality bits (D6) are excluded for this run.`;
  const content = JSON.stringify([{ startId: minRef, endId: maxRef, summary, topic: "stub-fold" }]);
  return { content };
}

/** Lane-correct compress responses. `n` is the lane request sequence,
 *  range = { min, max } ref span, stream = SSE shape when the lane streams. */
function compressResponse(lane, n, usage, model, range, stream) {
  const args = JSON.stringify(compressArgs(range.min, range.max));
  const id = `call_stub_c${n}`;
  if (lane === "ic" && !stream) {
    return JSON.stringify({
      id: `stub_ic_${n}`,
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "compress", arguments: args } }] }, finish_reason: "tool_calls" }],
      usage,
    });
  }
  if (lane === "ic") {
    const chunk = (delta, finish) => `data: ${JSON.stringify({ id: "stub_ic_sse", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`;
    return (
      chunk({ role: "assistant", content: "" }) +
      chunk({ tool_calls: [{ index: 0, id, type: "function", function: { name: "compress", arguments: "" } }] }) +
      chunk({ tool_calls: [{ index: 0, function: { arguments: args } }] }) +
      chunk({}, "tool_calls") +
      `data: [DONE]\n\n` +
      `data: ${JSON.stringify({ id: "stub_ic_sse", object: "chat.completion.chunk", model, choices: [], usage })}\n\n`
    );
  }
  if (lane === "am") {
    const out = [];
    out.push(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: `msg_stub_c${n}`, role: "assistant", model: "stub", content: [], usage: { input_tokens: usage.input_tokens, output_tokens: 0, ...(usage.cache_read_input_tokens ? { cache_read_input_tokens: usage.cache_read_input_tokens } : {}) } } })}\n\n`);
    out.push(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_stub_c${n}`, name: "compress", input: {} } })}\n\n`);
    out.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } })}\n\n`);
    out.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
    out.push(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, ...(usage.cache_read_input_tokens ? { cache_read_input_tokens: usage.cache_read_input_tokens } : {}) } })}\n\n`);
    out.push(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
    return out.join("");
  }
  if (lane === "ga") {
    const part = { functionCall: { name: "compress", args: compressArgs(range.min, range.max) } };
    if (stream) {
      return (
        `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }] })}\n\n` +
        `data: ${JSON.stringify({ usageMetadata: usage })}\n\n`
      );
    }
    return JSON.stringify({
      candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }],
      usageMetadata: usage,
    });
  }
  // IR
  if (stream) return irSseTool(model, usage, "compress", id, args);
  return JSON.stringify({
    id: `resp_stub_c${n}`,
    object: "response",
    model,
    status: "completed",
    output: [{ type: "function_call", call_id: id, name: "compress", arguments: args }],
    usage,
  });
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
    stubEvents: [],         // cell-mode decisions: {lane, seq, kind, range?, read?}
    flushes: [],            // /flush_cache hits {at, lane?}
    readIssued: new Set(), // "path:offset" plan items already served (idempotent reads across folds)
    lastTurnFp: null,       // fingerprint of the user prompt the turnReads counter belongs to
    turnReads: 0,           // read tool calls issued since the current turn's prompt (or last fold)
  };
  const seq = { ic: 0, ir: 0, am: 0, ga: 0 };
  // #9882 delta-chain store (IR/responses wire only): response id -> the full
  // conversation items (effective input + this response's output items) known
  // to upstream when that response was produced. With the egress plane on,
  // bili forwards the host's previous_response_id chain upstream and the host
  // sends ONLY the delta items (src/responses-ws.ts deltaLane); a real
  // store=true upstream answers from its stored conversation. Keyed by
  // response id (not one cumulative slot) so parallel mini-conversations —
  // the session-title request, kernel-internal summary calls — each build
  // their own chain without polluting the main session's.
  const irRespStore = new Map();
  // prefix-cache simulation bookkeeping: the cacheable prefix of request N is
  // the leading message sequence shared with request N-1 (a growing
  // conversation shares its whole previous array; a fold rewrites the prefix
  // → short shared run → low cache). Shape-dependent, like the real radix.
  const prevMsgs = { ic: null, ir: null, am: null, ga: null };

  // Anthropic slides its cache_control {"type":"ephemeral"} breakpoint onto
  // the newest message of every request, so the previous last message loses
  // its marker each round. The real cache is a per-breakpoint radix tree:
  // moving a breakpoint only invalidates from the previous breakpoint on, so
  // the marker bytes must be stripped before comparing prefix items.
  const stripCacheControl = (v) => {
    if (Array.isArray(v)) return v.map(stripCacheControl);
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, val] of Object.entries(v)) if (k !== "cache_control") out[k] = stripCacheControl(val);
      return out;
    }
    return v;
  };

  const msgsOf = (lane, body) => {
    const msgs = lane === "ir" ? body?.input : lane === "ga" ? body?.contents : body?.messages;
    if (!Array.isArray(msgs)) return null;
    const norm = stripCacheControl(msgs);
    // AM's system + tools are part of the real prompt prefix (constant per
    // cell) — include them as leading items so their bytes count as cached.
    if (lane === "am") return [stripCacheControl(body?.system ?? null), stripCacheControl(body?.tools ?? null), ...norm];
    return norm;
  };

  const usageFor = (lane, body, promptTok) => {
    let cached = 0;
    if (opts.prefixCache) {
      const cur = msgsOf(lane, body);
      const prev = prevMsgs[lane];
      prevMsgs[lane] = cur;
      if (cur && prev) {
        let shared = 0;
        while (shared < cur.length && shared < prev.length && JSON.stringify(cur[shared]) === JSON.stringify(prev[shared])) shared++;
        if (shared > 0) cached = Math.min(promptTok - 4, Math.max(0, Math.round(JSON.stringify(cur.slice(0, shared)).length / 4)));
      }
    }
    const out = {
      ic: { prompt_tokens: promptTok, prompt_tokens_details: { cached_tokens: cached }, completion_tokens: 8, total_tokens: promptTok + 8 },
      ir: { input_tokens: promptTok, input_tokens_details: { cached_tokens: cached, cache_write_tokens: 0 }, output_tokens: 8, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: promptTok + 8 },
      // Anthropic wire semantics (src/util.ts usageTotals): input_tokens is
      // the NEW (uncached) portion ONLY — bili normalizes total =
      // input + cache_read + cache_creation. Reporting the full context here
      // double-counts the cached half: the meter reads ~2x real usage (the
      // phantom 274% AM emergency band) and the recorder's hitPct =
      // cached/(input+cached) caps at exactly 50% — forever under
      // minHitPct 50 (the battery16 B1/B2/B3 reds at 49.99%).
      am: { input_tokens: Math.max(0, promptTok - cached), cache_read_input_tokens: cached, output_tokens: 8 },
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
      let raw = Buffer.concat(chunks).toString("utf8") || "{}";
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      const u = new URL(req.url, base);
      if (u.pathname === "/flush_cache") {
        for (const k of Object.keys(prevMsgs)) prevMsgs[k] = null;
        state.flushes.push({ at: new Date().toISOString() });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "success" }));
        return;
      }
      const lane = laneOf(u.pathname);
      if (!lane) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `stub: no lane for ${req.url}` } }));
        return;
      }
      const n = seq[lane]++;
      state.reqs[lane].push({ seq: n, path: u.pathname, body, headers: req.headers });
      recordReplays(lane, body);

      // #9882 delta-chain fidelity (IR/responses wire): with the egress plane
      // on, bili forwards the host's previous_response_id chain upstream
      // (src/responses-ws.ts deltaLane) and the host sends ONLY the delta
      // items. A real store=true upstream answers from its stored
      // conversation — without that view the read plan / head refs / turn
      // fingerprint are invisible in delta requests and the S0 read loop
      // stalls after the first full request (IR-CB calls=10 folds=0; healthy
      // full-history baseline calls=69 folds=2). Rebuild the same effective
      // input from the response-id store BEFORE any decision logic. Unknown
      // prev ids fall through as full requests (recovery resends full input
      // without the id — src/storage/egress-state.ts).
      if (lane === "ir" && typeof body.previous_response_id === "string") {
        const stored = irRespStore.get(body.previous_response_id);
        if (stored) {
          const delta = Array.isArray(body.input) ? body.input : [];
          body = { ...body, input: [...stored, ...delta] };
          raw = JSON.stringify(body);
        }
      }
      // Store the conversation each IR response extends: on send, record
      // response id -> effective input + this response's output items, so
      // the NEXT delta chained from it rebuilds byte-faithfully (including
      // the assistant items — the tail-scoped hasCompressInHistory guard
      // must see the compress call the stub itself issued).
      if (lane === "ir") {
        const origEnd = res.end.bind(res);
        res.end = (chunk, ...rest) => {
          try {
            if (typeof chunk === "string" && chunk) {
              const meta = irResponseMeta(chunk);
              if (meta) irRespStore.set(meta.id, [...(Array.isArray(body.input) ? body.input : []), ...(meta.output ?? [])]);
            }
          } catch {}
          return origEnd(chunk, ...rest);
        };
      }

      const model = body?.model ?? "stub-model";
      const promptTok = lane === "am" ? estimateAmTokens(body) : estimateTokens(body);
      const laneMsgsAll = lane === "ir" ? (body?.input ?? []) : lane === "ga" ? (body?.contents ?? []) : (body?.messages ?? []);
      const stream = lane === "ic" || lane === "ir" ? !!body?.stream : lane === "ga" ? u.pathname.endsWith(":streamGenerateContent") : false;
      // cell-mode decision (priority: summary call > emergency fold > read
      // plan > text):
      //   0. kernel-internal summary request (compression system prompt) →
      //      plain summary text. These are the preflight/auto-compress calls
      //      the kernel makes THROUGH the same upstream; answering them with
      //      tool calls poisons the block content (observed: the stub
      //      matched a read plan quoted inside the summarized content and
      //      returned a `read` tool call as the "summary").
      //   1. EMERGENCY nudge in the payload ("Context limit reached"; the
      //      gentle "efficiency nudge" is advisory and real models ignore
      //      it freely — a stub that folds on it poisons the short no-fold
      //      turns) + no compress call at the tail of the history + >=8 NEW
      //      messages since the previous nudge round → answer with the
      //      compress tool call (a real fold once the plugin host executes
      //      it). Range endpoints come from HEAD REFS (first tag per
      //      message) — never max-over-raw, because kernel prompt prose
      //      embeds example tags (the ACP-TAGS doc cites m00175). The END
      //      ref excludes the last tagged message (the live tail —
      //      question/nudge/tool-result — which the kernel will not fold);
      //      on the AM lane (dsh tags only TEXT messages) the fold extends
      //      to an estimated end covering the untagged read mass.
      //   2. a read plan in the prompt with unread chunks left → answer with
      //      the next `read` tool call (drives the S0 growth sequence).
      //   3. otherwise canned text (filler or texts[lane]).
      let mode = "text";
      let range = null;
      let readArg = null;
      let readIdx = null;
      if (hasCompressionSystem(lane, body)) {
        mode = "summary";
      } else {
        // DETERMINISTIC FOLD CADENCE (the gate's core property): the stub is
        // a well-behaved model that folds once the conversation has grown a
        // lot — measured as "read tool calls issued THIS TURN ≥ foldEvery".
        // The read plan is a byte-sequence in the prompt, dsh issues exactly
        // one read per plan line (idempotent below), so the fold fires at a
        // FIXED plan position on any machine: t1 (13 reads) never folds (A1),
        // t2/t5a fold exactly once each at read #foldEvery (A2/A3), the short
        // turns do no reads (A1). Deliberately NOT nudge-gated: whether the
        // product's nudge reaches the wire depends on the self-heal latch
        // (#4578), which fires non-deterministically with round interleaving
        // — a nudge-gated trigger made the t5a fold a per-machine coin flip
        // (CI: all six cells folds=1, A2/A3 red). The nudge itself stays
        // measured product-side (bit D5, log-based, no stub dependency).
        const fp = lastUserFingerprint(lane, body);
        if (fp !== null && fp !== state.lastTurnFp) { state.lastTurnFp = fp; state.turnReads = 0; }
        const foldEvery = opts.foldEvery ?? 24;
        let folded = false;
        if (state.turnReads >= foldEvery && !hasCompressInHistory(lane, body)) {
          // Re-overlapping an already-folded head is safe (KDD #12 re-screens).
          const headNums = [...new Set([...headRefsOf(lane, body)].sort((a, b) => a - b))];
          if (headNums.length >= 2) {
            const endNum = headNums.length >= 3 ? headNums[headNums.length - 2] : headNums[headNums.length - 1];
            const startNum = headNums[0];
            let endFinal = endNum;
            // UNTAGGED-MASS FALLBACK (AM lane): dsh tags only TEXT messages,
            // so a 40-read turn shows ~3 visible refs while spanning ~80
            // kernel refs. Refs are dense (one per message, in order), so
            // the untagged tail between the last tagged message and the live
            // end is estimable; extend the fold to the estimated end (minus
            // one, so the live nudge message stays out — the kernel clamps
            // any overshoot). Re-overlapping an already-folded head is safe:
            // the shared unit projection (KDD #12) re-screens the range and
            // folds only the uncovered cells.
            if (endFinal - startNum + 1 < 4) {
              let lastTaggedIdx = -1;
              for (let i = laneMsgsAll.length - 1; i >= 0; i--) {
                const s = typeof laneMsgsAll[i]?.content === "string" ? laneMsgsAll[i].content : JSON.stringify(laneMsgsAll[i]?.content ?? laneMsgsAll[i]?.parts ?? "");
                if (/m\d{5}(?:\\u003c|<)\/acp>/.test(s)) { lastTaggedIdx = i; break; }
              }
              if (lastTaggedIdx >= 0) {
                const estEnd = headNums[headNums.length - 1] + (laneMsgsAll.length - 1 - lastTaggedIdx) - 2;
                if (estEnd - startNum + 1 >= 4) endFinal = estEnd;
              }
            }
            if (endFinal - startNum + 1 >= 4) {
              range = {
                min: "m" + String(startNum).padStart(5, "0"),
                max: "m" + String(endFinal).padStart(5, "0"),
              };
              mode = "compress";
              folded = true;
              state.turnReads = 0;
            }
          }
        }
        if (!folded) {
        const plan = readPlanFromRaw(raw);
        // Idempotent issuance: the plan text lives in a user prompt that
        // SURVIVES folds, while a fold PRUNES the read calls, so a
        // history-counted plan (readIssuedCount) restarts after every fold
        // and the same chunks are re-read forever (the run5/6/7 storm). The
        // first never-issued plan item is the next read, whatever history
        // shows; once every item was issued the plan is done.
        const nextIdx = plan.findIndex((c) => !state.readIssued.has(c.path + ":" + c.offset));
        if (nextIdx >= 0) {
          const names = readToolArgNames(body);
          const c = plan[nextIdx];
          state.readIssued.add(c.path + ":" + c.offset);
          state.turnReads++;
          readArg = { [names.path]: c.path, [names.offset]: c.offset, [names.limit]: c.limit };
          readIdx = nextIdx;
          mode = "read";
        }
        }
      }
      if (opts.trace) {
        try {
          appendFileSync(opts.trace, JSON.stringify({
            lane, seq: n, mode,
            nudge: raw.includes(NUDGE_EMERGENCY) ? "emergency" : raw.includes("efficiency nudge") ? "gentle" : null,
            fp: (() => { const k = lastUserFingerprint(lane, body); return k ? k.slice(0, 16) : null; })(),
            turnReads: state.turnReads, foldEvery: opts.foldEvery ?? 24,
            compressInHistory: hasCompressInHistory(lane, body),
            msgs: laneMsgsAll.length,
            range: range ? `${range.min}..${range.max}` : undefined,
          }) + "\n");
        } catch {}
      }
      state.stubEvents.push({ lane, seq: n, kind: mode, range: range ?? undefined, read: readIdx ?? undefined });
      const filler = opts.fillerTokens > 0 ? fillerText(lane, opts.fillerTokens) : null;
      const baseText = texts[lane] ?? (raw.includes("GATE-STUB-SHORT") ? "OK" : filler ?? `stub-${lane}-answer`);
      // summary mode: deterministic short block content — the kernel's
      // preflight/auto-compress calls must get TEXT, never a tool call.
      const textOut = mode === "summary"
        ? `stub-summary: ${baseText.slice(0, 80).replace(/\n/g, " ")} … (canned summary, ~${promptTok} prompt tokens; mechanism-only gate run)`
        : baseText;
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
      if (mode === "read") {
        const sse = stream || lane === "am";
        res.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/json" });
        res.end(readResponse(lane, n, usage, model, readArg, sse));
        return;
      }
      if (mode === "compress") {
        const sse = stream || lane === "am";
        res.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/json" });
        res.end(compressResponse(lane, n, usage, model, range, sse));
        return;
      }
      if (lane === "ic") {
        if (stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(icSse(model, textOut, usage));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(icBody(model, textOut, usage));
        }
      } else if (lane === "ir") {
        if (stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(irSseText(model, textOut, usage));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(irBody(model, textOut, usage));
        }
      } else if (lane === "am") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(amSse(textOut, usage, sigAm ? opts.thinking.am : null, undefined, opts.thinkingOnly?.am === true));
      } else {
        if (stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(gaSse(textOut, usage));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(gaBody(textOut, usage, sigGa ? opts.thinking.ga : null));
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
// AM meter honesty: bili's nudge meter on the anthropic lane uses the
// upstream's reported input_tokens as the context size. estimateTokens (raw
// body JSON / 4) counts the JSON envelope + full tool SCHEMAS, so it reads
// ~2x the real context and — decisively — stays above the 70% emergency
// band even after a 100% fold (system + tool schemas alone exceed it):
// permanent emergency → a fold every round → the battery15 AM-CB storm
// (8 folds in t2, then 80%/64% folds in the t2b/t6 noFold turns → A1 red).
// Real Anthropic input_tokens count the visible text: system + tool
// name/description + message content. Mirror that, 4 chars/token.
function estimateAmTokens(body) {
  let chars = 0;
  if (typeof body?.system === "string") chars += body.system.length;
  for (const t of body?.tools ?? []) chars += (t?.name ?? "").length + (t?.description ?? "").length;
  for (const m of body?.messages ?? []) {
    const c = m?.content;
    if (typeof c === "string") chars += c.length;
    else if (Array.isArray(c)) for (const b of c) chars += typeof b?.text === "string" ? b.text.length : typeof b?.content === "string" ? b.content.length : JSON.stringify(b?.input ?? "").length;
  }
  return Math.max(1, Math.round(chars / 4));
}

function estimateTokens(body) {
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
  const fillerArg = arg("--filler-tokens");
  if (fillerArg && /^\d+$/.test(fillerArg)) opts.fillerTokens = Number(fillerArg);
  const faultFile = arg("--fault");
  if (faultFile) opts.fault = JSON.parse(readFileSync(faultFile, "utf8"));
  const foldEveryArg = arg("--fold-every");
  if (foldEveryArg && /^\d+$/.test(foldEveryArg)) opts.foldEvery = Number(foldEveryArg);
  const traceFile = arg("--trace");
  if (traceFile) opts.trace = traceFile;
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
