#!/usr/bin/env node
// ledger.mjs — the unified metric ledger.
//
// Merges the three raw evidence channels of one cell run into a single
// canonical JSONL ledger (run.jsonl):
//   1. upstream recorder JSONL (scripts/gate/upstream-recorder.mjs): one
//      {tag:"req"} + {tag:"resp"} line pair per egress call — request shape
//      (wire truth: which outbound wire bili actually used), usage /
//      cached_tokens extracted from the recorded response tail, latency ms.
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
 * Extract usage from a recorder response tail. SGLang/OpenAI non-stream:
 * JSON body with `usage`; SSE stream: usage arrives in the final
 * `data:` chunk when stream_options.request_usage is set. cached_tokens
 * lives in usage.prompt_tokens_details.cached_tokens (OpenAI shape) or
 * usage.cached_tokens (SGLang /v1 shape). Returns null when the tail has
 * no usage (legal — some calls report none; assertions skip them).
 */
export function extractUsage(tail) {
  if (!tail) return null;
  const s = String(tail);
  let usage = null;
  try { usage = JSON.parse(s).usage ?? null; } catch {}
  if (!usage) {
    // SSE tail: scan the last data: chunk that carries usage.
    const lines = s.split("\n").filter((l) => l.startsWith("data:"));
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const o = JSON.parse(lines[i].slice(5).trim());
        if (o?.usage) { usage = o.usage; break; }
      } catch {}
    }
  }
  if (!usage || typeof usage.prompt_tokens !== "number") return null;
  const cached =
    usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0;
  return {
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens ?? 0,
    totalTokens: usage.total_tokens ?? 0,
    cachedTokens: cached,
    hitPct: usage.prompt_tokens > 0 ? (cached / usage.prompt_tokens) * 100 : null,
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
          usage: extractUsage(r.tail),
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
        if (p.field) ev[p.field] = Number(m[1]);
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
