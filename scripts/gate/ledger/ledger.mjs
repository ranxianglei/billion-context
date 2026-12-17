#!/usr/bin/env node
// ledger.mjs — the unified metric ledger.
//
// Merges the three raw evidence channels of one cell run into a single
// canonical JSONL ledger (run.jsonl):
//   1. upstream recorder JSONL (scripts/gate/upstream-recorder.mjs): one
//      {tag:"req"} + {tag:"resp"} line pair per egress call — request shape
//      (wire truth: which outbound wire bili actually used), usage /
//      cached_tokens extracted from the recorded response body tail, latency ms.
//   2. bili.log: fold / nudge / preflight / cache-report / fork events.
//   3. scenario events (written by the cell runner): turn boundaries, window
//      shrinks, restarts, model switches, expected recall markers + finals.
//
// Every record carries `t` (ISO) so assertions can reason in time order.
// No metric is computed here — ledger.mjs only normalizes. assert.mjs
// computes, report.mjs renders.
//
// Usage:
//   node ledger.mjs --recorder upstream.jsonl --bililog bili.log \
//       --scenario scenario.jsonl --out run.jsonl --cell <cellId>

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------- helpers ---

const iso = (d) => new Date(d).toISOString();

function parseTime(line) {
  // bili.log lines start with an ISO timestamp when the logger formats them;
  // fall back to null (callers keep file order for untimestamped lines).
  const m = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/.exec(line);
  return m ? iso(m[0].replace(" ", "T")) : null;
}

function readJsonl(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

/**
 * Extract usage from a recorder response body tail. The four egress wires
 * report it in four shapes (all observed on the 8299 sglang build):
 *   IC (openai chat)   usage.prompt_tokens / prompt_tokens_details.cached_tokens
 *   IR (responses)     usage.input_tokens / input_tokens_details.cached_tokens
 *   AM (anthropic SSE) input in message_start (message.usage.input_tokens,
 *                      cache_read_input_tokens), output in message_delta
 *   GA (google)        usageMetadata.prompt_token_count / cached_content_token_count
 * SSE streams may split usage across chunks (AM) → collect every usage object
 * in the tail and merge. Returns null when no prompt size is recoverable
 * (legal — assertions then fall back to bili.log cache reports).
 */
function extractUsage(tail) {
  if (!tail) return null;
  const s = String(tail);
  const found = [];
  try {
    const o = JSON.parse(s);
    const u = o?.usage ?? o?.message?.usage ?? (o?.usageMetadata ? o : null);
    if (u) found.push(u);
  } catch {}
  if (!found.length) {
    for (const l of s.split("\n")) {
      if (!l.startsWith("data:")) continue;
      try {
        const o = JSON.parse(l.slice(5).trim());
        const u = o?.usage ?? o?.message?.usage;
        if (u) found.push(u);
      } catch {}
    }
  }
  let prompt = null, completion = null, total = null, cached = null;
  for (const u of found) {
    if (u.cache_read_input_tokens != null) {
      // Anthropic wire: input_tokens EXCLUDES the cached read — the prompt
      // total is the sum of the parts (verified against bili's own
      // [acp-usage] lines: input=39677 = 28605 + 11072). OpenAI-style wires
      // count the cached tokens INSIDE prompt_tokens/input_tokens.
      if (prompt == null)
        prompt = (u.input_tokens ?? 0) + u.cache_read_input_tokens + (u.cache_creation_input_tokens ?? 0);
      cached ??= u.cache_read_input_tokens;
    } else {
      prompt ??= u.prompt_tokens ?? u.input_tokens ?? u.prompt_token_count ?? null;
      cached ??= u.prompt_tokens_details?.cached_tokens
        ?? u.input_tokens_details?.cached_tokens
        ?? u.cached_content_token_count
        ?? u.cached_tokens
        ?? null;
    }
    completion ??= u.completion_tokens ?? u.output_tokens ?? null;
    total ??= u.total_tokens ?? null;
  }
  if (prompt === null) return null;
  cached = cached ?? 0;
  return {
    promptTokens: prompt,
    completionTokens: completion ?? 0,
    totalTokens: total ?? 0,
    cachedTokens: cached,
    hitPct: prompt > 0 ? (cached / prompt) * 100 : null,
  };
}

// Outbound wire from the egress request shape (the recorder sees what bili
// actually sent upstream — wire truth, not intent).
export function wireOf(path, body) {
  const p = String(path);
  if (p.includes("/v1/messages")) return "AM";
  if (p.includes("/v1beta/") || p.includes(":generateContent") || p.includes(":streamGenerateContent")) return "GA";
  if (p.includes("/v1/responses")) return "IR";
  return "IC";
}

// The output-budget fields actually stamped on an egress body (the same field
// set as src/server/budget.ts OutputBudgetField). Returns { field: value } for
// every recognized field present, or undefined when the host/bili stamped none
// (e.g. Codex native Responses, opencode v2 title-gen). D10 judges canonicity
// per wire against this map — a cap carried ONLY on a non-canonical field for
// the wire is silently ignored upstream (silent output-cap loss).
const BUDGET_FIELD_KEYS = ["max_tokens", "max_completion_tokens", "max_output_tokens"];
function budgetOf(body) {
  if (!body || typeof body !== "object") return undefined;
  const out = {};
  for (const f of BUDGET_FIELD_KEYS) {
    if (typeof body[f] === "number") out[f] = body[f];
  }
  const gen = body.generationConfig;
  if (gen && typeof gen === "object" && typeof gen.maxOutputTokens === "number") {
    out["generationConfig.maxOutputTokens"] = gen.maxOutputTokens;
  }
  return Object.keys(out).length ? out : undefined;
}

// A degenerate-retry request carries bili's continuation nudge as a trailing
// user turn (src/degenerate-retry.ts injectContinuationNudge). The nudge text
// is NEVER persisted into session state, so a later client request cannot echo
// it — a request body containing this marker is BY DEFINITION a #7666 retry.
// The gate runs defaults, so the attempt-0 sentence is the marker (default
// maxAttempts=1 only ever issues it).
export const DEGENERATE_RETRY_MARKER =
  "[billion-context] Your previous response ended without a tool call";
function isDegenerateRetry(body) {
  if (!body) return false;
  let s;
  try { s = typeof body === "string" ? body : JSON.stringify(body); } catch { return false; }
  return s.includes(DEGENERATE_RETRY_MARKER);
}

// bili.log event extractors — the exact patterns the battle-tested gate
// lanes assert on (release-gate-local.mjs / restart-lanes.mjs), turned into
// typed events.
const BILILOG_PATTERNS = [
  { kind: "fold", re: /acp-compress-obs\] shrink (\d+)%/, field: "shrinkPct" },
  { kind: "nudge", re: /nudge INJECT/ },
  { kind: "preflight", re: /preflight compressing/ },
  { kind: "blocks", re: /\((\d+) active blocks, sys excluded\)/, field: "activeBlocks" },
  { kind: "cacheReport", re: /cache hit (\d+)%/, field: "hitPct" },
  { kind: "fork", re: /lineage=forked of (pfa-[0-9a-f]+)/, field: "parentPfa" },
  { kind: "adoption", re: /\[fork-adoption\]/ },
  { kind: "demote", re: /demoting to untrusted/ },
  { kind: "unknownTool", re: /unknown tool/i },
];

// ------------------------------------------------------------------ merge ---

export function buildLedger({ recorder, bililog, scenario, cell }) {
  const recs = [];
  const put = (r) => recs.push(r);

  // 1. recorder: pair req/resp by seq; one "call" record per pair.
  if (recorder?.length) {
    const bySeq = new Map();
    for (const r of recorder) {
      if (r.tag === "req") bySeq.set(r.seq, r);
      else if (r.tag === "resp") {
        const req = bySeq.get(r.seq);
        if (!req) continue;
        bySeq.delete(r.seq);
        put({
          t: iso(req.t), kind: "call", seq: r.seq,
          path: req.path, wire: wireOf(req.path, req.body),
          ms: r.ms, respBytes: r.bytes, status: r.status,
          hasTools: Array.isArray(req.body?.tools) && req.body.tools.length > 0,
          promptChars: estimatePromptChars(req.body),
          // Output-budget fields stamped on the egress body (same field set as
          // src/server/budget.ts). D10 judges per-wire canonicity against this.
          budget: budgetOf(req.body),
          // prompt_cache_key as forwarded to the upstream (the #5079 pck plane).
          // D8 judges whose key it is (client-forwarded vs bili-minted) per
          // wire: IC/IR may carry the client's own key, AM must not (the proxy
          // consumes it), GA has no such field.
          pck: typeof req.body?.prompt_cache_key === "string" && req.body.prompt_cache_key ? req.body.prompt_cache_key : undefined,
          // True when this request is a #7666 degenerate-terminal retry
          // (carries the continuation nudge). A11 judges its recovery.
          degenerateRetry: isDegenerateRetry(req.body),
          // The recorder stores the 256KiB rolling body tail under `body`
          // (older synthetic fixtures may use `tail` — accept both).
          usage: extractUsage(r.body ?? r.tail),
        });
      }
    }
  }

  // 2. bili.log: typed events, file order.
  if (bililog && fs.existsSync(bililog)) {
    const lines = fs.readFileSync(bililog, "utf8").split("\n");
    for (const line of lines) {
      for (const p of BILILOG_PATTERNS) {
        const m = p.re.exec(line);
        if (!m) continue;
        const ev = { t: parseTime(line), kind: p.kind };
        // Numeric fields (shrinkPct/activeBlocks/hitPct) become numbers;
        // parentPfa is an identity string — Number() would destroy it to
        // NaN (null in JSON) and break the lineage evidence chain.
        if (p.field) ev[p.field] = p.kind === "fork" ? m[1] : Number(m[1]);
        put(ev);
        break; // one event kind per line
      }
    }
  }

  // 3. scenario events from the runner (turns, shrinks, restarts, finals).
  if (scenario?.length) for (const s of scenario) put({ t: s.t ?? null, kind: s.kind, ...s });

  recs.sort((a, b) => (a.t || "").localeCompare(b.t || "") || (a.seq ?? 0) - (b.seq ?? 0));
  return recs.map((r, i) => ({ i, cell, ...r }));
}

function estimatePromptChars(body) {
  if (!body || typeof body !== "object") return 0;
  const msgs = body.messages ?? body.input ?? [];
  if (Array.isArray(msgs))
    return msgs.reduce((n, m) => n + JSON.stringify(m.content ?? m).length, 0);
  return JSON.stringify(body).length;
}

// -------------------------------------------------------------------- CLI ---

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : null; };
  const ledger = buildLedger({
    recorder: readJsonl(arg("recorder")),
    bililog: arg("bililog"),
    scenario: readJsonl(arg("scenario")),
    cell: arg("cell") ?? "unknown",
  });
  const out = arg("out");
  if (!out) { console.error("--out required"); process.exit(2); }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, ledger.map((r) => JSON.stringify(r)).join("\n") + "\n");
  console.log(`ledger: ${ledger.length} records -> ${out}`);
}
