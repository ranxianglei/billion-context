#!/usr/bin/env node
// assert.mjs — evaluate the D/A/B/G/H assertion layers of one cell run.
//
// Input: the canonical ledger (run.jsonl from ledger.mjs), the cell ID,
// baseline.json, and optional side inputs (storage dir for H, scenario
// finals for D6). Output: verdicts.json — per-assertion status:
//   pass | fail | collect | skip | blocked | n/a
// "collect" = value recorded, not yet red-able (baseline pending) — the
// pending-threshold assertions (A7/A9/G1/G2/H4) run as collect first and
// flip to enforced once baseline.json carries a calibrated value.
//
// Usage:
//   node assert.mjs --ledger run.jsonl --cell <cellId> --baseline \
//       gate-reports/baseline.json [--storage <dir>] [--scenario scenario.jsonl]
//       [--stub]
//   --stub: Tier-1 model-free run — model-behavior bits (D3/D6/G1/G2) are
//   excluded instead of enforced (see STUB_EXCLUDED).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { loadMatrix, layersForCell } from "./matrix.mjs";

// H6 (msgid identity plane) needs a synchronous sqlite reader. node:sqlite is
// available on node ≥22.5 (flag-gated on some 22.x minors → import throws);
// fall back to the sqlite3 CLI; with neither, H6 degrades to collect (never a
// false red).
let h6DbSync = null;
try { h6DbSync = (await import("node:sqlite")).DatabaseSync ?? null; } catch { /* no node:sqlite */ }

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d; };

function readJsonl(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

// ---------------------------------------------------------------- helpers ---

const calls = (ledger) => ledger.filter((r) => r.kind === "call");
const folds = (ledger) => ledger.filter((r) => r.kind === "fold");
const p50 = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** The turn a timestamp belongs to (its turn-start ts, or "pre"). */
function turnStartOf(t, ledger) {
  let best = null;
  for (const r of ledger) if (r.kind === "turn-start" && r.t && t && r.t <= t) best = r.t;
  return best ?? "pre";
}

/** Steady-state calls: everything except (a) the cold start (B8's domain),
 *  (b) the fold turns themselves — a fold turn's cache dynamics (cold
 *  post-fold round, partial growth hits) belong to the A layer's fold
 *  mechanics, not steady state — (c) the first two calls after a
 *  model-switch / restart / wire-switch (those rounds hit a cold prefix on
 *  the NEW side; B4/B5/B6 own those windows explicitly) and (d) the first
 *  two calls after a fold: the post-fold prefix was rewritten by the
 *  summary, so upstream radix matching is SHAPE-DEPENDENT — measured
 *  98–99% in S0 (immediate re-read of identical corpus content) but
 *  0% → 53% in S5 (new small turns on the rewritten prefix). Neither limit
 *  is a steady-state property; the window belongs to fold mechanics. */
function steadyCalls(ledger, b, cs) {
  cs = cs ?? calls(ledger).filter((c) => c.usage);
  if (!cs.length) return [];
  const foldTurns = new Set(folds(ledger).filter((f) => f.t).map((f) => turnStartOf(f.t, ledger)));
  const warmup = new Set();
  for (const e of ledger) {
    // Every scenario boundary that (re)establishes a conversation hits a
    // cold prefix on its first rounds: model/wire switches change the
    // request shape, restarts pair with fresh sessions in S5, folds
    // rewrite the prefix. The first two calls after each belong to the
    // scenario's own assertions (B4/B5/B6), not to steady state.
    if ((e.kind !== "model-switch" && e.kind !== "restart" && e.kind !== "wire-switch" && e.kind !== "proxy-restart" && e.kind !== "fold") || !e.t) continue;
    let n = 0;
    for (const c of cs) if (c.t && c.t > e.t) { if (n < 2) warmup.add(c); n++; }
  }
  return cs.filter((c) => c !== cs[0] && !warmup.has(c) && !(c.t && foldTurns.has(turnStartOf(c.t, ledger))));
}

// ---------------------------------------------------------------- layers ---

function evalB(ledger, b, cell) {
  const out = {};
  let cs = calls(ledger).filter((c) => c.usage);
  let hitSource = "upstream-usage";
  if (!cs.length) {
    // Fallback: bili.log "cache hit N%" reports — same signal, coarser
    // (percentage only, no token weights). Keeps the B layer judgeable when
    // the upstream does not surface usage in the recorded tail. Carry the
    // prompt size from the nearest preceding wire call so B2's growth
    // exemption can still fire.
    const allCalls = calls(ledger);
    const rep = ledger.filter((r) => r.kind === "cacheReport").map((r, i) => {
      let pc = null;
      for (const c of allCalls) if (c.t && r.t && c.t <= r.t) pc = c.promptChars ?? null;
      return {
        i: i, t: r.t, ms: null, promptChars: pc,
        usage: { promptTokens: null, cachedTokens: null, hitPct: r.hitPct },
      };
    });
    if (!rep.length) {
      for (const id of ["B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8"])
        out[id] = { status: "blocked", detail: "no usage reports in ledger (recorder tail nor bili.log cache hit lines)" };
      return out;
    }
    cs = rep;
    hitSource = "bililog-cacheReport";
  }
  const first = cs[0];
  // B8's precondition is a COLD model server. Consecutive cells on a shared
  // upstream legitimately share the boilerplate prefix (server radix cache),
  // so a warm first call is environment contamination, not a bili defect —
  // unless the gate flushed the model cache first (cache-flush scenario
  // event). When the flush failed, B8 records the measurement and degrades
  // to collect instead of faking a red.
  const flush = ledger.find((r) => r.kind === "cache-flush");
  if (flush && !flush.ok) {
    out.B8 = {
      status: "collect",
      value: { hitSource, hitPct: first.usage.hitPct, flushFailed: flush.detail },
      detail: "cold-start precondition not met (model cache flush failed) — cross-cell prefix sharing is not a bili verdict",
    };
  } else {
    out.B8 = {
      status: (first.usage.hitPct ?? 0) <= (b.thresholds.B8.maxColdCachedPct ?? 5)
        ? "pass" : "fail",
      value: { hitSource, hitPct: first.usage.hitPct },
      detail: "new-session first call should be cold",
    };
  }
  const steady = steadyCalls(ledger, b, cs);
  if (steady.length >= 2) {
    const hits = steady.map((c) => c.usage.hitPct ?? 0);
    const hit = hits.reduce((a, x) => a + x, 0) / hits.length;
    out.B1 = { status: hit >= b.thresholds.B1.minHitPct ? "pass" : "fail", value: { hitSource, hitPct: round(hit), steadyCalls: steady.length } };
    // B2: a low hit is only a genuine cache break when the prompt did NOT
    // grow — a call that ingests new content (corpus reads, tool results)
    // legitimately extends the prefix and dilutes the hit ratio.
    const growthExempt = b.thresholds.B2?.growthExemptPct ?? 25;
    const low = steady.filter((c, i) => {
      if ((c.usage.hitPct ?? 0) >= b.thresholds.B2.minHitPct) return false;
      const prev = steady[i - 1] ?? cs[0]; // first steady call compares against the cold start
      const cur = c.promptChars ?? c.usage?.promptTokens;
      const pv = prev?.promptChars ?? prev?.usage?.promptTokens;
      if (cur != null && pv != null && pv > 0 && cur > pv * (1 + growthExempt / 100)) return false; // growth
      return true;
    });
    out.B2 = { status: low.length ? "fail" : "pass", value: { hitSource, lowCalls: low.length, of: steady.length, minHitPct: Math.round(Math.min(...hits)), growthExemptPct: growthExempt } };
  } else {
    out.B1 = { status: "collect", value: { hitSource, steadyCalls: steady.length }, detail: "too few steady-state calls to judge" };
    out.B2 = { status: "collect", value: { hitSource, steadyCalls: steady.length } };
  }
  // B3: after each fold, N consecutive low-hit calls = "one fold, many misses".
  const N = b.thresholds.B3.N, lo = b.thresholds.B3.minHitPct;
  let b3bad = null;
  for (const f of folds(ledger)) {
    const after = cs.filter((c) => c.t && f.t && c.t > f.t).slice(0, N);
    if (after.length < N) continue;
    if (after.every((c) => (c.usage.hitPct ?? 0) < lo)) { b3bad = { afterFoldAt: f.t, run: N }; break; }
  }
  out.B3 = b3bad ? { status: "fail", value: b3bad } : { status: "pass", value: { foldsChecked: folds(ledger).length } };
  // Scenario-bound B-layers only judge when their scenario events exist.
  const has = (k) => ledger.some((r) => r.kind === k);
  out.B4 = has("restart") ? scenarioCache(ledger, b, "restart") : { status: "skip", detail: "S4 not in this cell" };
  out.B5 = has("model-switch") ? scenarioCache(ledger, b, "model-switch") : { status: "skip", detail: "S2 not in this cell" };
  out.B6 = has("wire-switch") ? scenarioCache(ledger, b, "wire-switch") : { status: "skip", detail: "S6 not in this cell" };
  out.B7 = has("rewind") ? { status: cell.s === "S3" ? "fail" : "skip", detail: "rewind feature missing — red by design (regression-first)" } : { status: "skip", detail: "S3 not in this cell" };
  return out;
}

const EVT2ASSERT = { restart: "B4", "model-switch": "B5", "wire-switch": "B6" };
function scenarioCache(ledger, b, evt) {
  const evs = ledger.filter((r) => r.kind === evt);
  const last = evs[evs.length - 1];
  const after = calls(ledger).filter((c) => c.usage && last.t && c.t > last.t);
  const steady = after.slice(Math.min(2, after.length)); // drop warm-up rounds
  if (steady.length < 2) return { status: "collect", value: { after: after.length }, detail: "not enough post-event calls" };
  const hit = (steady.reduce((n, c) => n + c.usage.cachedTokens, 0) / Math.max(1, steady.reduce((n, c) => n + c.usage.promptTokens, 0))) * 100;
  const th = b.thresholds[EVT2ASSERT[evt]];
  return { status: hit >= (th?.minHitPct ?? 50) ? "pass" : "fail", value: { hitPct: round(hit), calls: steady.length } };
}

function evalA(ledger, b, cell) {
  const out = {};
  const fs_ = folds(ledger);
  const turns = ledger.filter((r) => r.kind === "turn-start");
  const A = (id, pass, value, collectOnly) => {
    out[id] = collectOnly
      ? { status: "collect", value }
      : { status: pass ? "pass" : "fail", value };
  };
  // A1: no fold while everything is fresh — judge from scenario's "expect-no-fold"
  // turns: no fold event may land inside that turn's window.
  const noFoldTurns = ledger.filter((r) => r.kind === "turn-start" && r.expectNoFold);
  if (noFoldTurns.length) {
    const foldedDuring = noFoldTurns.some((t) => foldInTurn(t, ledger, fs_));
    A("A1", !foldedDuring, { noFoldTurns: noFoldTurns.length, foldedDuring });
  } else out.A1 = { status: "skip", detail: "no expect-no-fold turn in this run" };
  const expectFoldTurns = ledger.filter((r) => r.kind === "turn-start" && r.expectFold);
  A("A2", fs_.length >= 1 && (expectFoldTurns.length === 0 || expectFoldTurns.every((t) => foldInTurn(t, ledger, fs_))),
    { folds: fs_.length, expectFoldTurns: expectFoldTurns.length }, false);
  A("A3", expectFoldTurns.length >= 2 ? expectFoldTurns.every((t) => foldInTurn(t, ledger, fs_)) : fs_.length >= 2,
    { folds: fs_.length, multiFoldExpected: expectFoldTurns.length >= 2 }, false);
  if (fs_.length) {
    const shrinks = fs_.map((f) => f.shrinkPct).filter((x) => x != null);
    const { shrinkPctMin, shrinkPctMax } = b.thresholds.A7;
    const bad = shrinks.filter((x) => x < shrinkPctMin || x > shrinkPctMax);
    A("A7", true, { shrinks, bad }, true); // collect until calibrated
    // A9: fragmentation — folds packed inside one turn.
    const perTurn = {};
    for (const f of fs_) {
      const t0 = lastTurnStartBefore(f.t, ledger);
      perTurn[t0] = (perTurn[t0] ?? 0) + 1;
    }
    const maxPerTurn = Math.max(...Object.values(perTurn));
    A("A9", true, { maxFoldsPerTurn: maxPerTurn, limit: b.thresholds.A9.maxFoldsPerTurn }, true);
  } else {
    out.A7 = { status: "skip", detail: "no folds" };
    out.A9 = { status: "skip", detail: "no folds" };
  }
  // A4/A5/A6/A8 — the S5 compression-injection scenario bits. Attribution is
  // by the driver's `phase` field on turn-start events (burst / overload /
  // fault / lowctx); a run without the matching phase events (a non-S5 cell)
  // skips. See drivers/s5-dsh.mjs and gate-reports/matrix/layers.json.
  const phaseTurns = (ph) => turns.filter((t) => t.phase === ph);
  const foldsInPhase = (ph) => {
    const ts = new Set(phaseTurns(ph).map((t) => t.t).filter(Boolean));
    return fs_.filter((f) => ts.has(lastTurnStartBefore(f.t, ledger)));
  };
  // A4: high-frequency short turns (burst) must NOT fold — no compression
  // jitter on small increments.
  const burstTurns = phaseTurns("burst");
  if (burstTurns.length) {
    const bf = foldsInPhase("burst");
    A("A4", bf.length === 0, { burstTurns: burstTurns.length, foldsInBurst: bf.length, at: bf.map((f) => f.t) }, false);
  } else out.A4 = { status: "skip", detail: "no burst phase in this run" };
  // A5: the first expectFold turn of the overload phase must fold (该压要压).
  const overloadEF = phaseTurns("overload").filter((t) => t.expectFold);
  if (overloadEF.length) {
    const foldedFirst = foldInTurn(overloadEF[0], ledger, fs_);
    A("A5", foldedFirst, { overloadExpectFoldTurns: overloadEF.length, foldedFirst }, false);
  } else out.A5 = { status: "skip", detail: "no expectFold turn in overload phase" };
  // A6: fault injection — a recoverable fault (available) is judged on the
  // post-injection turns; no clean injection point (available:false) records
  // collect, never a fabricated fail.
  const faultTurns = phaseTurns("fault");
  const fi = ledger.filter((r) => r.kind === "fault-injection").pop() ?? null;
  if (!faultTurns.length && !fi) out.A6 = { status: "skip", detail: "no fault phase in this run" };
  else if (fi && fi.available === false) out.A6 = { status: "collect", value: { available: false }, detail: fi.why ?? "" };
  else if (fi && fi.available === true) {
    const lastFault = faultTurns[faultTurns.length - 1];
    const fin = lastFault ? ledger.find((r) => r.kind === "final" && r.label === lastFault.label) : null;
    const ok = fin && fin.ok !== false;
    const badAfter = ledger.filter((r) => (r.kind === "unknownTool" || r.kind === "crash") && r.t && fi.t && r.t >= fi.t);
    A("A6", ok && badAfter.length === 0, { lastFaultTurn: lastFault?.label ?? null, ok, badAfter: badAfter.length }, false);
  } else out.A6 = { status: "skip", detail: "fault phase present but no usable fault-injection event" };
  // A8: low-context, big-window turns must NOT fold (no self-initiated
  // compression — issue5683).
  const lowctxTurns = phaseTurns("lowctx");
  if (lowctxTurns.length) {
    const lf = foldsInPhase("lowctx");
    A("A8", lf.length === 0, { lowctxTurns: lowctxTurns.length, foldsInLowctx: lf.length, at: lf.map((f) => f.t) }, false);
  } else out.A8 = { status: "skip", detail: "no lowctx phase in this run" };
  // A11: degenerate-terminal retry (#7666). A request carrying the
  // continuation nudge is, by definition, a retry re-issued after a turn that
  // ended without a tool call and without visible content. The retry must be
  // ANSWERED: a non-2xx means bili passed the empty turn through to the host
  // — exactly the failure #7666 exists to prevent. No retry in the batch =
  // collect (the model never produced a degenerate terminal).
  out.A11 = a11Eval(calls(ledger));
  return out;
}
function a11Eval(cs) {
  const retries = cs.filter((c) => c.degenerateRetry);
  if (!retries.length) return { status: "collect", value: { egressCalls: cs.length }, detail: "degenerate retry not triggered in this batch (no nudge-continuation request observed)" };
  const bad = retries.filter((c) => c.status != null && c.status >= 400);
  if (bad.length) return { status: "fail", value: { retries: retries.length, rejected: bad.length, statuses: bad.map((c) => c.status) }, detail: `degenerate retry rejected upstream (HTTP ${bad[0].status}) — empty turn passed through to host (#7666 recovery failed)` };
  return { status: "pass", value: { retries: retries.length, statuses: retries.map((c) => c.status) }, detail: "degenerate retries answered (recovery worked)" };
}
function foldInTurn(t, ledger, fs_) {
  const next = ledger.find((r) => r.kind === "turn-start" && r.t && t.t && r.t > t.t) || { t: "9999" };
  return fs_.some((f) => f.t && f.t >= t.t && f.t <= next.t);
}
function lastTurnStartBefore(t, ledger) {
  let best = null;
  for (const r of ledger) if (r.kind === "turn-start" && r.t && t && r.t <= t) best = r.t;
  return best ?? "pre";
}

function evalG(ledger, b, cell) {
  const out = {};
  const base = b.perf?.[cell.id];
  const ms = calls(ledger).map((c) => c.ms).filter((x) => x != null);
  const meas = ms.length ? { p50: p50(ms), p95: [...ms].sort((a, x) => a - x)[Math.floor(ms.length * 0.95)], max: Math.max(...ms), n: ms.length } : null;
  // G1: overall latency vs the per-cell baseline (perf section of
  // baseline.json, built by perf-baseline.mjs). No baseline yet -> collect
  // (regression-first: measure before gating).
  const m1 = b.thresholds.G1.margin ?? 1.2;
  if (base && meas) {
    const over = [["p50", base.p50_ms], ["p95", base.p95_ms], ["max", base.max_ms]].filter(([, lim]) => lim != null);
    const bad = over.filter(([k, lim]) => meas[k] > lim * m1);
    out.G1 = { status: bad.length ? "fail" : "pass", value: { ...meas, margin: m1, baseline: { p50_ms: base.p50_ms, p95_ms: base.p95_ms, max_ms: base.max_ms, measured_at: base.measured_at }, exceeded: bad.map(([k, lim]) => `${k}=${meas[k]} > ${Math.round(lim * m1)}`) }, detail: bad.length ? "performance regression vs baseline" : "within baseline*margin" };
  } else out.G1 = { status: "collect", value: meas };
  const buckets = b.thresholds.G2.buckets;
  const per = Object.fromEntries(buckets.map((bk) => [bk, []]));
  for (const c of calls(ledger)) {
    if (c.ms == null) continue;
    const pt = c.usage?.promptTokens ?? Math.round((c.promptChars ?? 0) / 4);
    const bk = pt <= 8192 ? "<=8k" : pt <= 16384 ? "8-16k" : pt <= 32768 ? "16-32k" : pt <= 65536 ? "32-64k" : ">64k";
    per[bk].push(c.ms);
  }
  const g2meas = Object.fromEntries(Object.entries(per).filter(([, v]) => v.length).map(([k, v]) => [k, { p50: p50(v), n: v.length }]));
  // G2: latency shape as the session grows (per prompt-size bucket) vs
  // baseline. Buckets present in neither run are ignored.
  const m2 = b.thresholds.G2.margin ?? 1.2;
  if (base?.buckets) {
    const bad = Object.entries(g2meas).filter(([k, v]) => base.buckets[k] != null && v.p50 > base.buckets[k] * m2);
    out.G2 = { status: bad.length ? "fail" : "pass", value: { ...g2meas, margin: m2, baselineBuckets: base.buckets, measuredAt: base.measured_at, exceeded: bad.map(([k, v]) => `${k} p50=${v.p50} > ${Math.round(base.buckets[k] * m2)}`) }, detail: bad.length ? "bucket latency regression vs baseline" : "within baseline*margin" };
  } else out.G2 = { status: "collect", value: g2meas };
  return out;
}

// ------------------------------------------------- H6: msgid identity plane ---
// msgid-pin.ts (#4491): plugin-lane clients (dsh/pi/opencode) mint a stable id
// per message and bili pins canonical rows on those ids. When the client id
// never reaches the DB, rows fall back to RAW content-derived ids: `h_` + 16
// sha256 hex (fastpath.ts:458). Gate owner ruling (2026-12-01,
// regression-first): in a lane whose client is EXPECTED to deliver msgids, any
// self-generated h_ row in the identity tables = FAIL — the regression forces
// the lane to be fixed.
// Channel tables (storage-side truth for "did the HTTP request bring a msgid"):
//   egress-on cells (C-B) → egress_flow.msgid/part_id + egress_state.msgid
//   legacy cells    (C-A) → messages.msg_id (+ egress_state, which bili also
//                           books while the plane is off)
// eg_debug.ids is DIAGNOSTIC ONLY — its collection is known to be incomplete
// and it is never the basis of the verdict.
// The GA wire stays content-derived by owner ruling (#6525 v1) → skip there.
const H6_MINT_HOSTS = new Set(["dsh", "pi", "opencode", "opencode2"]);
const H6_RAW_ID = /^h_[0-9a-f]{16}$/;
const h6KernelId = (id) => id === "egress-system" || (typeof id === "string" && id.startsWith("acp_summary_"));

function h6CellInfo(cell) {
  if (cell.host && cell.ew && cell.c) return { host: cell.host, ew: cell.ew, c: cell.c };
  const m = /^([a-z0-9]+)-([A-Z0-9]+)-([A-Z0-9]+)-(S\d)-(C[A-Z])$/.exec(String(cell.id ?? ""));
  if (!m) return { host: cell.host, ew: cell.ew, c: cell.c };
  return { host: m[1], ew: m[3], c: m[5] };
}

// Cell-id wires. Format: host-<door>-<ew>-S?-C? — m[2] is the wire the host
// declares it speaks at session start (the "door"/ingress wire); m[3] is the
// egress wire the gate wants rendered. For every runnable steady-state cell
// door===ew (off-diagonal is only reachable mid-session via the S6 switch).
function cellWires(cell) {
  const m = /^([a-z0-9]+)-([A-Z0-9]+)-([A-Z0-9]+)-(S\d)-(C[A-Z])$/.exec(String(cell.id ?? ""));
  if (!m) return { iw: null, ew: null };
  return { iw: m[2], ew: m[3] };
}

// Collapse a sequence to its run-length segments ([IC,IC,IR,IR,IC] -> [IC,IR,IC]).
function collapseSeq(a) { return a.filter((v, i) => i === 0 || v !== a[i - 1]); }

/**
 * P1 — protocol-conversion gate: egress wire fidelity (owner decision 2026-12-02,
 * 协议转换门禁). The egress wire bili actually renders (recorder truth, per call)
 * must follow the session's DECLARED wire sequence: the door wire (cell.iw) at
 * start, then each mid-session wire-switch's `to`. A divergence means the
 * outbound stopped rendering the wire the session declared — the exact failure
 * the gate exists to force closed (出站必须渲染为会话声明的目标协议).
 * Diagonal cells have no switches, so this reduces to "every egress call rides
 * the declared wire" (a cheap, always-on regression guard). S6 cells get the
 * real cross-wire test (door → ew → door).
 */
function p1Eval(calls, scenario, cell) {
  const { iw } = cellWires(cell);
  if (!iw) return { status: "collect", detail: "no door wire in cell id" };
  const obs = calls.map((c) => c.wire).filter(Boolean);
  if (!obs.length) return { status: "collect", detail: "no egress calls observed" };
  const switches = (scenario ?? []).filter((e) => e.kind === "wire-switch").map((e) => e.to).filter(Boolean);
  const expected = collapseSeq([iw, ...switches]);
  const observed = collapseSeq(obs);
  if (JSON.stringify(expected) === JSON.stringify(observed)) {
    return { status: "pass", value: { expected, observed, egressCalls: obs.length },
      detail: "egress wire follows the declared session wire sequence" };
  }
  return { status: "fail", value: { expected, observed, egressCalls: obs.length },
    detail: `egress wire diverged from the declared session wire — expected ${expected.join("→")} but observed ${observed.join("→")} (protocol-conversion gate)` };
}

// ------------------------------------- P2: egress storage is wire-agnostic
// 协议转换门禁 — "eg 模式数据库必须无协议" (owner decision 2026-12-02): the
// egress-plane tables (egress_flow / egress_state) must store the CORE shape,
// never a wire-protocol body. Source of truth: egress-record.ts:561,613 —
// `bytes` is "the FINAL core JSON of the message" (JSON.stringify of the core
// msg, ledgerSeq stamp stripped); egress-state.ts:559 — flow `payload` is core
// metadata {after,tokens,type,role,ts,sysIn}. Core messages carry `role` and
// NEVER the wire-protocol top-level keys below.
// Denylist (unambiguous wire-only top-level keys; core never has these):
const P2_WIRE_KEYS = new Set([
  // OpenAI chat/completions + responses
  "choices", "completions",
  // Anthropic messages
  "stop_reason", "stop_sequence",
  // Google generative
  "contents", "candidates", "usageMetadata", "promptTokenCount", "modelVersion", "safetyRatings",
]);
function p2HasWireKey(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  for (const k of Object.keys(o)) if (P2_WIRE_KEYS.has(k)) return k;
  return null;
}
/**
 * P2 — protocol-conversion gate: the egress-mode database stores CORE, not a
 * wire protocol. Scans egress_flow.payload/bytes + egress_state.bytes for any
 * stored object carrying a wire-protocol top-level key (a leak of the outbound
 * wire shape into storage). C-A (legacy) cells are skip by design — the egress
 * plane is not their storage. Empty/lazy egress tables → collect (nothing to
 * inspect is not a leak).
 */
function p2Eval(roots, cell) {
  const { c } = h6CellInfo(cell);
  if (c === "CA") return { status: "skip", detail: "C-A cell — legacy storage plane, egress tables out of scope" };
  const dbPath = h6FindDb(roots);
  if (!dbPath) return { status: "collect", detail: "no index.db under storage roots — egress plane unreadable" };
  const trows = h6Query(dbPath, "SELECT name FROM sqlite_master WHERE type='table'");
  if (trows == null) return { status: "collect", detail: "sqlite unreadable (no reader available)" };
  const tables = new Set(trows.map((t) => t.name));
  const value = { db: `${path.basename(path.dirname(dbPath))}/${path.basename(dbPath)}` };
  // (table, columns-to-scan) — payload = core metadata JSON, bytes = core msg JSON.
  const scan = [];
  if (tables.has("egress_flow")) scan.push(["egress_flow", ["payload", "bytes"]]);
  if (tables.has("egress_state")) scan.push(["egress_state", ["bytes"]]);
  if (!scan.length) return { status: "collect", value, detail: "no egress_flow/egress_state tables present" };
  let inspected = 0, rowsTotal = 0;
  const leaks = [];
  for (const [t, cols] of scan) {
    const sel = cols.map((x) => `"${x}"`).join(", ") + ", op_seq";
    const rows = h6Query(dbPath, `SELECT ${sel} FROM ${t}`);
    if (rows == null) { value[t] = "unreadable"; continue; }
    rowsTotal += rows.length;
    value[t] = rows.length;
    for (const r of rows) {
      for (const col of cols) {
        const v = r[col];
        if (typeof v !== "string" || !v.length) continue;
        inspected++;
        let o = null;
        try { o = JSON.parse(v); } catch { continue; } // system rows = raw text, not JSON
        const k = p2HasWireKey(o);
        if (k) leaks.push({ table: t, col, op_seq: r.op_seq, key: k });
      }
    }
  }
  value.inspected = inspected;
  value.rowsTotal = rowsTotal;
  if (rowsTotal === 0) return { status: "collect", value, detail: "egress tables present but empty (lazy) — nothing to inspect" };
  if (leaks.length) {
    value.leaks = leaks.slice(0, 5);
    return { status: "fail", value,
      detail: `${leaks.length} egress storage row(s) carry a wire-protocol top-level key (storage must be wire-agnostic / 无协议) — e.g. ${leaks[0].table}.${leaks[0].col}@op_seq=${leaks[0].op_seq} has '${leaks[0].key}'` };
  }
  return { status: "pass", value, detail: `${inspected} stored egress value(s) across ${rowsTotal} row(s) — all core-shaped, no wire-protocol keys` };
}

/** Read-only SELECT against a sqlite file; rows as objects, null = unreadable. */
function h6Query(dbPath, sql) {
  if (h6DbSync) {
    try {
      const db = new h6DbSync(dbPath, { readOnly: true });
      try {
        const rows = [];
        for (const r of db.prepare(sql).iterate()) rows.push(r);
        return rows;
      } finally { db.close(); }
    } catch { /* fall through to the CLI */ }
  }
  const r = spawnSync("sqlite3", ["-batch", dbPath, sql], { encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0 || r.error) return null;
  const lines = r.stdout.split("\n").filter(Boolean);
  if (!lines.length) return [];
  const cols = lines[0].split("|").map((s) => s.trim());
  return lines.slice(1).map((l) => {
    const cells = l.split("|");
    const o = {};
    cols.forEach((c, i) => { o[c] = cells[i] !== undefined ? cells[i].trim() : null; });
    return o;
  });
}

/** First index.db under the storage roots (≤ depth 3, skipping installs). */
function h6FindDb(roots) {
  const found = [];
  const st = (d, depth) => {
    if (depth > 3) return;
    let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (["node_modules", ".git", "npm-cache", "pnpm"].includes(e.name)) continue;
        st(p, depth + 1);
      } else if (e.name === "index.db") found.push(p);
    }
  };
  for (const r of roots) st(r, 0);
  return found[0] ?? null;
}

function h6Classify(ids) {
  let raw = 0, kernel = 0, client = 0;
  const rawSample = [];
  for (const id of ids) {
    const s = String(id);
    if (H6_RAW_ID.test(s)) { raw++; if (rawSample.length < 3) rawSample.push(s); }
    else if (h6KernelId(id)) kernel++;
    else client++;
  }
  return { total: ids.length, raw, kernel, client, rawSample };
}

function h6Eval(roots, cell) {
  const { host, ew, c } = h6CellInfo(cell);
  const lane = c === "CB" ? "egress" : "legacy";
  const value = { lane };
  if (!host || !H6_MINT_HOSTS.has(host))
    return { status: "skip", value, detail: host ? `host ${host} has no client msgid channel in this lane` : "cell id does not parse to a host" };
  if (ew === "GA")
    return { status: "skip", value, detail: "GA wire stays content-derived by owner ruling (#6525 v1)" };
  const dbPath = h6FindDb(roots);
  if (!dbPath)
    return { status: "collect", value, detail: "no index.db under storage roots — identity plane unreadable" };
  value.db = `${path.basename(path.dirname(dbPath))}/${path.basename(dbPath)}`;
  const trows = h6Query(dbPath, "SELECT name FROM sqlite_master WHERE type='table'");
  if (trows == null)
    return { status: "collect", value, detail: "sqlite unreadable by node:sqlite or sqlite3 CLI (no reader available)" };
  const tables = new Set(trows.map((t) => t.name));
  // Per-channel identity tables (union — a self-generated id in ANY of them
  // is a lane failure; the per-table breakdown shows where it came from).
  const plan = lane === "egress"
    ? [["egress_flow", ["msgid", "part_id"]], ["egress_state", ["msgid", "part_id"]]]
    : [["messages", ["msg_id"]], ["egress_state", ["msgid", "part_id"]]];
  const allIds = [];
  value.tables = {};
  for (const [t, cols] of plan) {
    if (!tables.has(t)) continue;
    const rows = h6Query(dbPath, `SELECT ${cols.join(", ")} FROM ${t}`);
    if (rows == null) { value.tables[t] = "unreadable"; continue; }
    const ids = [];
    for (const r of rows) for (const col of cols) { const v = r[col]; if (v != null && v !== "") ids.push(v); }
    allIds.push(...ids);
    value.tables[t] = { rows: rows.length, ids: ids.length };
  }
  // eg_debug channel observability — DIAGNOSTIC ONLY (collection may be
  // incomplete; never drives the verdict).
  if (tables.has("eg_debug")) {
    const ed = h6Query(dbPath, "SELECT ids FROM eg_debug");
    if (ed) {
      const diag = { reqs: ed.length, bodyIds: 0, pfTail: 0, branch: 0, maxBodyIds: 0 };
      for (const r of ed) {
        let o; try { o = JSON.parse(r.ids ?? "{}"); } catch { continue; }
        for (const [k, v] of Object.entries(o ?? {})) {
          if (k === "body.x-bili-msg-ids") { diag.bodyIds++; if (typeof v === "number") diag.maxBodyIds = Math.max(diag.maxBodyIds, v); }
          else if (k.includes("pf-tail")) diag.pfTail++;
          else if (k.includes("branch")) diag.branch++;
        }
      }
      value.egDebug = diag;
    }
  }
  const cls = h6Classify(allIds);
  value.identity = cls;
  if (cls.total === 0)
    return { status: "collect", value, detail: "no identity rows in the channel tables" };
  if (cls.raw > 0)
    return {
      status: "fail", value,
      detail: `${lane} lane (host ${host}) expected client msgids but ${cls.raw}/${cls.total} identity rows carry self-generated h_ RAW content-hash ids — client ids are not reaching storage (eg_debug diagnostic: ${JSON.stringify(value.egDebug ?? "absent")})`,
    };
  return { status: "pass", value, detail: `all identity rows carry client/kernel ids (client=${cls.client}, kernel=${cls.kernel})` };
}

// ------------------------------------- H7: NEW plugin envelope (x_bili_env)
// issue #8117 — the NEW Envelope (PR #7983 / discussions #7978 v5): a single
// body field `x_bili_env` {v:1, cmd: create|append, anchorId?, entries:[{id,
// msg: <OpenAI wire msg>}]}. The client only COLLECTS ids; bili ALIGNS-AND-
// AUTHORIZES. v5: no h_ fallback — malformed → 400 envelope_malformed (client
// permanently bails to the legacy lane, an explicit one-way degrade).
// The field is DELETED from the body unconditionally before the model (the
// recorder never sees it), so — like H8 — evidence is server-side only:
//   accepted (info, prepare-openai.ts):
//     "envelope: create entries=N element(s)"
//     "envelope: append anchor=<id> tail=N element(s)"
//     "envelope: minimal body spliced"
//   rejected (400, envelope.ts / prepare-openai.ts):
//     "envelope_malformed"  — version skew / wrong shape / system-in-entries
//     "envelope_reanchor"   — anchor not in the live ledger, or whole-append
//                             replay (DESIGNED recovery: the client re-creates)
//     "x_bili_env present while the egress envelope gate is off" — rollout drift
//     "x_bili_env is only accepted on the OpenAI lane (v1)"       — wrong wire
// Scope (v1): the envelope rides ONLY the OpenAI (IC) lane and needs the
// egress plane on (egressPlane + pluginEnvelope rollout). Non-IC cells and
// CA (egress-off) cells are skip by design.
// Ladder: gate-off drift → fail; wrong-lane → fail; malformed (other) → fail
// (wiring/version wrong); accepted>0 → pass (reanchor alongside accepted =
// normal fold recovery, counted in value); reanchor/replay only, no accepted
// → fail (stuck re-looping); nothing observed → collect (host does not
// attach the new envelope in this build — the "which clients lack it" answer).
const H7_ENV_SIGNALS = [
  ["envCreate", /envelope: create entries=/],
  ["envAppend", /envelope: append anchor=/],
  ["envSpliced", /envelope: minimal body spliced/],
  ["envMalformed", /envelope_malformed/],
  ["envReanchor", /envelope_reanchor|not in the live ledger|replay: all \d+ append id/],
  ["envGateOff", /x_bili_env present while the egress envelope gate is off/],
  ["envWrongLane", /x_bili_env is only accepted on the OpenAI lane/],
];

function h7EnvScanLog(roots) {
  const sig = { envCreate: 0, envAppend: 0, envSpliced: 0, envMalformed: 0, envReanchor: 0, envGateOff: 0, envWrongLane: 0 };
  let log = null;
  for (const r of roots) {
    const p = path.join(r, "bili.log");
    if (!fs.existsSync(p)) continue;
    log = p;
    for (const line of fs.readFileSync(p, "utf8").split("\n"))
      for (const [k, re] of H7_ENV_SIGNALS) if (re.test(line)) sig[k]++;
  }
  return { sig, log };
}

function h7Eval(roots, cell) {
  const { host, ew, c } = h6CellInfo(cell);
  if (!host) return { status: "collect", value: {}, detail: "cell id does not parse to a host" };
  const value = { host, ew, c };
  const { sig, log } = h7EnvScanLog(roots);
  value.signals = sig;
  if (log) value.log = path.basename(path.dirname(log));
  const accepted = sig.envCreate + sig.envAppend + sig.envSpliced;
  // Miswiring is detectable on ANY wire/config — a client that sends the
  // envelope where the server rejects it (wrong wire, gate off, skew) is
  // exactly the "has it but wired wrong" case. Judge these first.
  if (sig.envGateOff > 0)
    return { status: "fail", value, detail: `client sends x_bili_env but the pluginEnvelope/egress gate is off in this install (×${sig.envGateOff}) — 400 config-drift, client bails to the legacy lane (host ${host})` };
  if (sig.envWrongLane > 0)
    return { status: "fail", value, detail: `client sends x_bili_env on a non-OpenAI lane (×${sig.envWrongLane}) — v1 accepts the envelope on the IC wire only (host ${host})` };
  if (sig.envMalformed > 0)
    return { status: "fail", value, detail: `client sends x_bili_env but bili rejected it as malformed (×${sig.envMalformed}) — version skew / bad shape, 400 envelope_malformed (host ${host})` };
  if (accepted > 0)
    return { status: "pass", value, detail: `new envelope accepted (create=${sig.envCreate}, append=${sig.envAppend}, spliced=${sig.envSpliced})${sig.envReanchor ? `, ${sig.envReanchor} reanchor/replay recovery turn(s)` : ""} (host ${host})` };
  if (sig.envReanchor > 0)
    return { status: "fail", value, detail: `client sends x_bili_env but every turn 400s reanchor/replay with no accepted create (×${sig.envReanchor}) — stuck re-looping, wiring broken (host ${host})` };
  // No envelope traffic at all. Only an in-scope cell (IC wire + egress on)
  // can "lack" the envelope; out-of-scope cells simply don't use it.
  if (ew !== "IC" || c === "CA")
    return { status: "skip", value, detail: `envelope out of scope for this cell (v1: OpenAI/IC lane + egress plane on; got wire=${ew}, config=${c}) — no envelope traffic observed` };
  return { status: "collect", value, detail: `no x_bili_env observed — host ${host} does not attach the new envelope in this build (coverage gap, #8117)` };
}

// ------------------------------------- H8: LEGACY msgid channel (#5874/5825)
// issue #8117 (legacy half) — the OLD msgid channels the pre-envelope plugins
// stamp: body `biliMsgIds` / header `x-bili-msg-ids` / loopback harvest. Same
// server-side-only evidence model: client-minted ids in the identity tables =
// accepted; bili.log [msgid]/[2x2] diagnostics (stage0.ts) catch sent-but-
// rejected wiring ("R3 identity fault" / "rollout is off" / "pin rejected" /
// "stage-0 failed" / "stage-0 anchor" / "tail form on an empty ledger").
// Unlike H6 there is NO host expectation: a collect "no envelope" is exactly
// the "which clients lack it" detection on plugin hosts, and the expected
// state on non-plugin hosts (codex/claude/ext).
const H8_SIGNALS = [
  ["r3Fault", /R3 identity fault/],
  ["rolloutOff", /rollout is off/],
  ["pinRejected", /pin rejected \(/],
  ["stage0Failed", /stage-0 failed/],
  ["stage0Anchor", /stage-0 anchor/],
  ["tailEmpty", /tail form on an empty ledger/],
];

function h8ScanLog(roots) {
  const sig = { r3Fault: 0, rolloutOff: 0, pinRejected: 0, stage0Failed: 0, stage0Anchor: 0, tailEmpty: 0 };
  let log = null;
  for (const r of roots) {
    const p = path.join(r, "bili.log");
    if (!fs.existsSync(p)) continue;
    log = p;
    for (const line of fs.readFileSync(p, "utf8").split("\n"))
      for (const [k, re] of H8_SIGNALS) if (re.test(line)) sig[k]++;
  }
  return { sig, log };
}

function h8Eval(roots, cell) {
  const { host, ew } = h6CellInfo(cell);
  if (!host) return { status: "collect", value: {}, detail: "cell id does not parse to a host" };
  if (ew === "GA")
    return { status: "skip", value: {}, detail: "GA wire stays content-derived by owner ruling (#6525 v1)" };
  const value = { host };
  const { sig, log } = h8ScanLog(roots);
  value.signals = sig;
  if (log) value.log = path.basename(path.dirname(log));
  // Accepted-Envelope evidence #1: client-minted ids in the identity tables
  // (union across both lanes — a pinned id is proof regardless of lane).
  let clientIds = 0;
  const dbPath = h6FindDb(roots);
  if (dbPath) {
    const trows = h6Query(dbPath, "SELECT name FROM sqlite_master WHERE type='table'");
    if (trows != null) {
      const tables = new Set(trows.map((t) => t.name));
      const plan = [
        ["egress_flow", ["msgid", "part_id"]],
        ["egress_state", ["msgid", "part_id"]],
        ["messages", ["msg_id"]],
      ];
      const ids = [];
      for (const [t, cols] of plan) {
        if (!tables.has(t)) continue;
        const rows = h6Query(dbPath, `SELECT ${cols.join(", ")} FROM ${t}`);
        if (rows == null) continue;
        for (const r of rows) for (const col of cols) { const v = r[col]; if (v != null && v !== "") ids.push(String(v)); }
      }
      clientIds = ids.filter((s) => !H6_RAW_ID.test(s) && !h6KernelId(s)).length;
    }
  }
  value.clientIds = clientIds;
  // Evidence #2: positive pin log lines (stage-0 anchor) — decisive even
  // when the db is missing/unreadable.
  const accepted = clientIds > 0 || sig.stage0Anchor > 0;
  if (sig.r3Fault > 0)
    return { status: "fail", value, detail: `client declared the dual-channel but bili logged R3 identity fault ×${sig.r3Fault} — Envelope wiring broken (host ${host})` };
  if (sig.rolloutOff > 0)
    return { status: "fail", value, detail: `client sends the Envelope but pluginLaneServerHistory rollout is off in this install (×${sig.rolloutOff}) — field stamped, never pinned (host ${host})` };
  if (accepted)
    return { status: "pass", value, detail: `Envelope accepted: ${clientIds} client-minted id(s) pinned${sig.stage0Anchor ? ` (+${sig.stage0Anchor} stage-0 anchor log(s))` : ""}${sig.pinRejected ? `, ${sig.pinRejected} degraded turn(s)` : ""}` };
  if (sig.pinRejected > 0 || sig.stage0Failed > 0)
    return { status: "fail", value, detail: `client sends the Envelope but nothing was pinned (rejected=${sig.pinRejected}, stage0Failed=${sig.stage0Failed}, tailEmpty=${sig.tailEmpty}) — wiring wrong (host ${host})` };
  if (sig.tailEmpty > 0)
    return { status: "collect", value, detail: `envelope observed (tail form ×${sig.tailEmpty}) but never pinned — fresh-ledger first turn(s) or an unpinned lane (host ${host}); not a fault on its own (#7574)` };
  return { status: "collect", value, detail: `no Envelope observed — no client msgid in storage, no [msgid]/[2x2] server signals (host ${host} does not send the msgid envelope in this cell)` };
}

// ------------------------------------- H9: block coord immutability (#8242)
// 坐标结转门禁 — a block's coords (startMsgid/startSeq/endMsgid/endSeq) are a
// BIRTH fact: resolved once at the I row, then carried forward from storage on
// every later turn (#8242 owner ruling). In egress_block_flow that contract is
// directly observable: ANY U (or terminal D) whose coord fields differ from the
// block's I row means the derivation ran AGAIN against the (shrinking) view —
// the covered rids are one-shot, so a re-derivation after a fold collapses the
// coords (0/0, or a regression when the pinned head survives), emits a spurious
// U per turn, and clobbers the stored birth value. C-A (legacy) cells: the
// egress block ledger is not their storage → skip. Plane not armed (no
// egress_block_flow table) → skip. Block table present but empty (lazy) →
// collect. Unreadable → collect (never a false red).
function h9Eval(roots, cell) {
  const { c } = h6CellInfo(cell);
  const value = { lane: c === "CB" ? "egress" : "legacy" };
  if (c === "CA") return { status: "skip", value, detail: "C-A cell — legacy storage plane, egress block ledger out of scope" };
  const dbPath = h6FindDb(roots);
  if (!dbPath) return { status: "collect", value, detail: "no index.db under storage roots — block ledger unreadable" };
  value.db = `${path.basename(path.dirname(dbPath))}/${path.basename(dbPath)}`;
  const trows = h6Query(dbPath, "SELECT name FROM sqlite_master WHERE type='table'");
  if (trows == null) return { status: "collect", value, detail: "sqlite unreadable by node:sqlite or sqlite3 CLI (no reader available)" };
  if (!trows.some((t) => t.name === "egress_block_flow"))
    return { status: "skip", value, detail: "no egress_block_flow table — the egress block plane is not armed in this run" };
  let rows = h6Query(dbPath,
    "SELECT session_id, block_id, row_type, op_seq, flow_op_seq, payload FROM egress_block_flow ORDER BY session_id, block_id, op_seq");
  // Older stores/fixtures without the watermark column: degrade to coord-only
  // (never a false red — the watermark join simply cannot run).
  let hasWm = true;
  if (rows == null) {
    rows = h6Query(dbPath,
      "SELECT session_id, block_id, row_type, op_seq, payload FROM egress_block_flow ORDER BY session_id, block_id, op_seq");
    hasWm = false;
  }
  if (rows == null) return { status: "collect", value, detail: "egress_block_flow unreadable" };
  value.rows = rows.length;
  const byBlock = new Map();
  for (const r of rows) {
    if (!r.block_id) continue; // schema allows NULL block_id; coord verdicts need a block
    const k = `${r.session_id}\u0000${r.block_id}`;
    let g = byBlock.get(k);
    if (!g) { g = { session: r.session_id, block: r.block_id, birth: null, later: [] }; byBlock.set(k, g); }
    if (r.row_type === "I") { if (!g.birth) g.birth = r; }
    else g.later.push(r);
  }
  value.blocks = byBlock.size;
  // ---- state<->flow reconciliation (#8312) -----------------------------------
  // The materialized state must mirror the flow replay: per session, state row
  // count == live blocks (last row per block is not D), every state row has flow
  // rows, pos is dense 0..n-1 (a D delete packs the rows below it up), and every
  // block watermark resolves to a real egress_flow row (cross-plane join — the
  // fold wrote BOTH planes in ONE transaction, so a watermark pointing nowhere
  // means the two planes were written apart: the exact split #8312 forbids).
  const recon = [];
  const hasState = trows.some((t) => t.name === "egress_block_state");
  let srows = null;
  if (hasState) {
    srows = h6Query(dbPath, "SELECT session_id, block_id, pos FROM egress_block_state ORDER BY session_id, pos");
    if (srows == null) recon.push("egress_block_state unreadable while egress_block_flow is readable — corruption");
  }
  const liveBySession = new Map();
  let liveTotal = 0;
  for (const [, g] of byBlock) {
    const last = g.later.length ? g.later[g.later.length - 1] : g.birth;
    if (last && last.row_type !== "D") {
      liveTotal++;
      liveBySession.set(g.session, (liveBySession.get(g.session) ?? 0) + 1);
    }
  }
  if (!byBlock.size) {
    if (srows && srows.length) {
      recon.push(`egress_block_flow has no block rows but egress_block_state holds ${srows.length} row(s) — state without flow = orphaned corruption`);
      return { status: "fail", value: { ...value, recon: recon.slice(0, 5) }, detail: `${recon.length} state<->flow reconciliation violation(s) (#8312): ${recon[0]}` };
    }
    return { status: "collect", value, detail: "egress_block_flow present but no block rows yet — nothing to judge (lazy plane)" };
  }
  if (srows) {
    const stateBySession = new Map();
    const posBySession = new Map();
    for (const s of srows) {
      stateBySession.set(s.session_id, (stateBySession.get(s.session_id) ?? 0) + 1);
      const poss = posBySession.get(s.session_id) ?? [];
      poss.push(Number(s.pos));
      posBySession.set(s.session_id, poss);
      if (!byBlock.has(`${s.session_id}\u0000${s.block_id}`))
        recon.push(`state row (${s.session_id}, ${s.block_id}) has no rows in egress_block_flow — orphaned`);
    }
    for (const sess of new Set([...stateBySession.keys(), ...liveBySession.keys()])) {
      const n = stateBySession.get(sess) ?? 0;
      const live = liveBySession.get(sess) ?? 0;
      if (n !== live)
        recon.push(`state<->flow twin mismatch: session ${sess}: ${n} state row(s) vs ${live} live block(s) in the flow replay`);
    }
    for (const [sess, poss] of posBySession) {
      const sorted = [...poss].sort((a, b) => a - b);
      if (!sorted.every((p, i) => p === i))
        recon.push(`pos not dense in session ${sess}: [${sorted.join(", ")}] — expected 0..${sorted.length - 1} (a D delete must pack the rows below it up)`);
    }
    value.stateRows = srows.length;
    value.liveBlocks = liveTotal;
  }
  if (hasWm && trows.some((t) => t.name === "egress_flow")) {
    const orphans = h6Query(dbPath,
      "SELECT COUNT(*) AS n FROM egress_block_flow b WHERE b.flow_op_seq IS NOT NULL AND NOT EXISTS (SELECT 1 FROM egress_flow f WHERE f.session_id = b.session_id AND f.op_seq = b.flow_op_seq)");
    if (orphans != null && Number(orphans[0]?.n ?? 0) > 0)
      recon.push(`${orphans[0].n} egress_block_flow row(s) point at a flow_op_seq that does not exist in egress_flow — cross-plane watermark broken`);
  }
  const coordsOf = (row) => {
    let o = null;
    try { o = JSON.parse(row.payload); } catch { return null; }
    return o && typeof o === "object"
      ? { startMsgid: o.startMsgid ?? null, startSeq: o.startSeq ?? null, endMsgid: o.endMsgid ?? null, endSeq: o.endSeq ?? null }
      : null;
  };
  const same = (a, b) => a.startMsgid === b.startMsgid && a.startSeq === b.startSeq
    && a.endMsgid === b.endMsgid && a.endSeq === b.endSeq;
  const violations = [];
  let uRows = 0, dRows = 0;
  for (const g of byBlock.values()) {
    if (!g.birth) continue; // an I-less group cannot exist (append validates) — defensive
    const birth = coordsOf(g.birth);
    for (const r of g.later) {
      if (r.row_type === "U") uRows++;
      if (r.row_type === "D") dRows++;
      const now = coordsOf(r);
      if (!birth || !now) continue; // unparseable payload — not a coord verdict
      if (!same(birth, now))
        violations.push({ session: g.session, block: g.block, op: r.row_type, op_seq: r.op_seq, birth, moved: now });
    }
  }
  value.uRows = uRows;
  value.dRows = dRows;
  if (violations.length || recon.length) {
    const parts = [];
    if (violations.length)
      parts.push(`${violations.length} egress_block_flow row(s) moved a block's coords after the I row — coords are computed ONCE at birth and carried forward (#8242); a moved coord = per-turn re-derivation against the shrinking view (spurious-U shape, birth coords lost) — e.g. block ${violations[0].block}@op_seq=${violations[0].op_seq}: ${JSON.stringify(violations[0].birth)} → ${JSON.stringify(violations[0].moved)}`);
    if (recon.length)
      parts.push(`${recon.length} state<->flow reconciliation violation(s) (#8312): ${recon.slice(0, 3).join(" | ")}`);
    return { status: "fail", value: { ...value, violations: violations.slice(0, 5), recon: recon.slice(0, 5) }, detail: parts.join(" — ") };
  }
  const reconNote = hasState
    ? `state<->flow twin ok (${value.stateRows} state rows == ${value.liveBlocks} live blocks${hasWm ? ", watermarks join" : ""})`
    : "state<->flow reconciliation skipped (no egress_block_state table)";
  return { status: "pass", value, detail: `${value.blocks} block(s), ${uRows} U + ${dRows} D row(s) — every row carries its I-row coords unchanged (birth coords immutable); ${reconNote}` };
}

function evalH(ledger, b, cell, storageDir) {
  const out = {};
  // storageDir is a comma-separated list of bili's storage roots (sessions,
  // xdg state/data/cache) — the driver must NOT point this at the whole
  // scratch: that would scan the pnpm package store and dsh's own home.
  const roots = String(storageDir ?? "").split(",").map((s) => s.trim()).filter(Boolean)
    .filter((d) => fs.existsSync(d));
  if (!roots.length) {
    for (const id of ["H1", "H2", "H3", "H4", "H5", "H6", "H7", "H8", "H9"]) out[id] = { status: "blocked", detail: "no storage dir supplied" };
    return out;
  }
  // H3: oversize field scan — every JSON line in storage files, and every
  // top-level value size; the explosion mode we guard against is one field
  // (a tool result / fold block) ballooning.
  let maxField = 0, maxWhere = null, totalBytes = 0, files = 0, dbBytes = 0;
  // node_modules / pnpm store / npm-cache are the install, not bili's storage.
  const SKIP = new Set(["node_modules", "npm-cache", ".git", "pnpm"]);
  // Binary DB + rotating log files are not "fields": their size is volume
  // (reported under H4), not a single ballooning value. Field explosion in
  // them can only be judged by the storage reader (H category build).
  // sqlite family: index.db / index.db-wal / index.db-shm / index.db.chk …
  const BULK = /\.(db|sqlite|sqlite3|log|wal|shm|chk)(-[a-z0-9]+)?(\.[a-z0-9]+)?$/i;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (SKIP.has(e.name)) continue; walk(p); continue; }
      files++;
      const size = fs.statSync(p).size;
      totalBytes += size;
      if (BULK.test(e.name)) { dbBytes += size; continue; }
      const buf = size <= 50 * 1024 * 1024 ? fs.readFileSync(p) : Buffer.alloc(0);
      if (buf.length > maxField) { maxField = buf.length; maxWhere = p; }
      if (/\.(json|jsonl|ndjson)$/i.test(e.name)) {
        for (const line of buf.toString("utf8").split("\n")) {
          if (line.length > maxField) { maxField = line.length; maxWhere = `${p}:line`; }
          try {
            const o = JSON.parse(line);
            for (const v of Object.values(o ?? {})) {
              const s = JSON.stringify(v)?.length ?? 0;
              if (s > maxField) { maxField = s; maxWhere = `${p}:field`; }
            }
          } catch {}
        }
      }
    }
  };
  for (const d of roots) walk(d);
  const { maxFieldBytesWarn, maxFieldBytesFail } = b.thresholds.H3;
  out.H3 = {
    status: maxField > maxFieldBytesFail ? "fail" : maxField > maxFieldBytesWarn ? "warn" : "pass",
    value: { maxFieldBytes: maxField, maxWhere: maxWhere ?? "", dbBytes, roots: roots.length },
  };
  out.H4 = { status: "collect", value: { totalBytes, files, dbBytes } };
  // H6: msgid identity plane (independent of the H1/H5 block logic — run
  // before H5's early return so it is always judged).
  out.H6 = h6Eval(roots, cell);
  // H7 (new x_bili_env envelope) + H8 (legacy msgid channel) — both always
  // judged, storage + bili.log evidence (#8117, two generations).
  out.H7 = h7Eval(roots, cell);
  out.H8 = h8Eval(roots, cell);
  // H9 (block coord immutability, #8242) — always judged, storage evidence;
  // runs before H5's early return like H6/H7/H8.
  out.H9 = h9Eval(roots, cell);
  // H1/H2: fold blocks present + decompressable. In plugin mode (CA) the
  // storage seam is the sessions dir; judge "fold blocks exist in storage"
  // via block markers when the run folded. H5 (restart consistency) is S4-only.
  const folded = folds(ledger).length > 0;
  const blob = scanForBlocks(storageDir);
  out.H1 = folded
    ? { status: blob ? "pass" : "fail", value: { blocksInStorage: blob } }
    : { status: "skip", detail: "no folds this run" };
  out.H2 = blob ? { status: "collect", value: { note: "decompress byte-stability needs the storage reader API — wired in the H category build" } } : { status: "skip" };
  // H5: repeated restart ⇒ fold blocks byte-stable (resume from disk, zero
  // U-op). The S4 driver emits one storage-snapshot per kill round with a
  // per-file sha256 ({r: root basename, p: relpath, s, m, h}). A file counts
  // as "block-shaped" when its LIVE content carries fold markers (same test
  // as H1); session logs may legitimately grow across resume rounds
  // (append-only), so only block-shaped files are locked.
  // BULK (sqlite family) is excluded from the pin: in this build fold blocks
  // persist INSIDE the live session index (sessions/index.db + -wal/-shm),
  // and a live database legitimately changes across kill rounds (turn rows,
  // checkpoints) — hash-pinning the container is a false red. Per-block
  // content stability needs the storage reader API (H category build, same
  // seam as H2).
  const snaps = ledger.filter((r) => r.kind === "storage-snapshot")
    .sort((a, b) => (a.n ?? 0) - (b.n ?? 0));
  if (ledger.some((r) => r.kind === "restart") && snaps.length >= 2 && storageDir) {
    const blockPaths = new Map(); // `${root}/${rel}` -> live sha256
    const walkBlocks = (root) => {
      const st = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) { st(p); continue; }
          if (BULK.test(e.name)) continue; // live mutable store, not a block artifact
          let stat; try { stat = fs.statSync(p); } catch { return; }
          if (stat.size > 20 * 1024 * 1024) return;
          let s; try { s = fs.readFileSync(p, "utf8"); } catch { return; }
          if (/acp-compress|blockId|"b\d{1,4}"/.test(s))
            blockPaths.set(`${path.basename(root)}/${path.relative(root, p)}`,
              crypto.createHash("sha256").update(s).digest("hex"));
        }
      };
      st(root);
    };
    for (const d of String(storageDir).split(",").map((x) => x.trim()).filter(Boolean))
      if (fs.existsSync(d)) try { walkBlocks(d); } catch {}
    if (blockPaths.size === 0) {
      out.H5 = { status: "collect", value: { snapshots: snaps.length,
        note: "no standalone block artifacts — fold blocks persist inside the live sqlite session index (BULK excluded from hash-pinning); per-block content stability awaits the storage reader API" } };
      return out;
    }
    const drift = [];
    for (const key of blockPaths.keys()) {
      const hs = snaps.map((sn) => (sn.files ?? []).find((f) => `${f.r}/${f.p}` === key)?.h ?? null);
      if (hs.some((h) => h == null)) drift.push({ key, why: "missing from a snapshot" });
      else if (new Set(hs).size > 1) drift.push({ key, why: "sha differs across restart rounds", hs });
    }
    out.H5 = drift.length
      ? { status: "fail", value: { snapshots: snaps.length, blockFiles: blockPaths.size, drift } }
      : { status: "pass", value: { snapshots: snaps.length, blockFiles: blockPaths.size } };
  } else {
    out.H5 = { status: "skip", detail: ledger.some((r) => r.kind === "restart")
      ? (storageDir ? `fewer than 2 storage snapshots (${snaps.length})` : "no storage roots given")
      : "S4-only" };
  }
  return out;
}
function scanForBlocks(storageDir) {
  // Count storage files containing fold-block markers. Marker shape is
  // storage-format dependent; the H category build replaces this with the
  // real storage reader (decompress byte-stability = H2).
  const roots = String(storageDir ?? "").split(",").map((s) => s.trim()).filter(Boolean)
    .filter((d) => fs.existsSync(d));
  let n = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (fs.statSync(p).size > 20 * 1024 * 1024) continue;
      const s = fs.readFileSync(p, "utf8");
      if (/acp-compress|blockId|"b\d{1,4}"/.test(s)) n++;
    }
  };
  for (const d of roots) { try { walk(d); } catch {} }
  return n;
}

// D10 (gate B-9): per-wire output-budget write-out fidelity. For every egress
// call that stamps an output-budget field, the wire's canonical field must
// carry a positive-integer value within the native window. A cap that rides
// ONLY on a non-canonical field for the wire is silently ignored by the
// upstream (silent output-cap loss) — that is the regression this bit guards.
// Canonical field sets mirror what each upstream wire actually reads
// (src/server/prepare-*.ts clamp call sites): IC {max_tokens,
// max_completion_tokens}, IR {max_output_tokens, max_completion_tokens},
// AM {max_tokens}, GA {generationConfig.maxOutputTokens}.
const D10_CANON = {
  IC: new Set(["max_tokens", "max_completion_tokens"]),
  IR: new Set(["max_output_tokens", "max_completion_tokens"]),
  AM: new Set(["max_tokens"]),
  GA: new Set(["generationConfig.maxOutputTokens"]),
};
function d10Eval(cs, scenario) {
  const windows = (scenario ?? [])
    .filter((s) => s.kind === "config" && Number.isFinite(s.window))
    .map((s) => s.window);
  // The native (pre-shrink) window — bili clamps output against the model's
  // true window, never against the gate's logical shrink window, so the
  // overflow bound is the largest configured window.
  const nativeWindow = windows.length ? Math.max(...windows) : null;
  let checked = 0;
  const bad = [];
  const fieldCounts = {};
  for (const c of cs) {
    const budget = c.budget;
    if (!budget) continue; // no output cap requested on this call
    checked++;
    const canon = D10_CANON[c.wire] ?? new Set();
    for (const f of Object.keys(budget)) fieldCounts[f] = (fieldCounts[f] ?? 0) + 1;
    const canonFields = Object.keys(budget).filter((f) => canon.has(f));
    if (!canonFields.length) {
      bad.push({ seq: c.seq, wire: c.wire, issue: "non-canonical-only", fields: budget });
      continue;
    }
    for (const f of canonFields) {
      const v = budget[f];
      if (!Number.isInteger(v) || v <= 0) bad.push({ seq: c.seq, wire: c.wire, issue: "bad-value", field: f, value: v });
      else if (nativeWindow && v > nativeWindow) bad.push({ seq: c.seq, wire: c.wire, issue: "over-window", field: f, value: v, nativeWindow });
    }
  }
  if (checked === 0) return { status: "collect", value: { note: "no output-budget field on any egress call" } };
  if (bad.length) return { status: "fail", value: { checked, fieldCounts, violations: bad.slice(0, 8) }, detail: "output-budget field not canonical for the wire / invalid / over native window" };
  return { status: "pass", value: { checked, fieldCounts } };
}

// ------------------------------------------------------------------ D8: pck --
//
// #5079 pck plane, judged at the egress (the recorder only sees bili→model
// traffic). The gate runs the DEFAULT config — promptCache.routing disabled —
// so bili must NEVER mint its own key. Everything observable is:
//   R1  AM/GA egress must not carry prompt_cache_key at all (the proxy
//       consumes it on Anthropic — prepare-anthropic strips it; the Google
//       wire has no such field). Present = leak = fail.
//   R2  On IC/IR the key is the client's own stable per-conversation id.
//       Churn (value A, then B, then A again across main calls) means the
//       per-conversation id is not stable — a bili re-stamp or a client
//       regression. Monotonic value changes ARE legal: a proxy restart
//       mints a fresh session (S5 restart phases produce 4 distinct values).
//   R3  Clients that send a key send it from their FIRST turn. If a lane
//       segment (maximal run of same-wire main calls) starts WITHOUT pck and
//       gains it mid-segment, the late appearance can only be a bili
//       injection — fail. (Side calls — title/nudge/summary — are
//       bili-synthesized, carry no key, and are excluded via hasTools.)
//   R4  Positive forwarding: for host×lane pairs empirically known to send a
//       key (dsh/pi/codex on the responses lane), the key must reach the
//       egress at least once when that lane is exercised — "disabled never
//       emits a bili-owned key but still forwards genuine client keys
//       verbatim" (prepare-openai.ts #5079 comment). Expected-but-absent =
//       the verbatim-forward contract broke.
function d8Eval(cs, cell) {
  const { host } = h6CellInfo(cell);
  const main = cs.filter((c) => c.hasTools);
  const bad = [];
  // R1: AM/GA leak
  for (const c of main) {
    if (c.pck && (c.wire === "AM" || c.wire === "GA")) {
      bad.push({ seq: c.seq, wire: c.wire, issue: "pck-on-AM-GA", detail: "prompt_cache_key leaked into the " + c.wire + " egress — the proxy must consume (AM) / the wire has no such field (GA)" });
    }
  }
  // R2: churn across main calls (value sequence, consecutive-run compression)
  const seq = main.map((c) => c.pck).filter((v) => v);
  const runs = [];
  for (const v of seq) {
    if (runs[runs.length - 1] === v) continue;
    runs.push(v);
  }
  for (let i = 2; i < runs.length; i++) {
    if (runs[i] === runs[i - 2]) {
      bad.push({ issue: "pck-churn", detail: "pck value sequence is not run-stable (…A,B,A…): " + runs.slice(0, 6).map((r) => r.slice(0, 12)).join(" → ") });
      break;
    }
  }
  // R3: mid-lane-segment first appearance
  let segStart = 0;
  for (let i = 1; i <= main.length; i++) {
    const sameLane = i < main.length && main[i].wire === main[segStart].wire;
    if (sameLane) continue;
    const seg = main.slice(segStart, i);
    const firstIdx = seg.findIndex((c) => c.pck);
    if (firstIdx > 0) {
      bad.push({ seq: seg[firstIdx].seq, wire: seg[firstIdx].wire, issue: "pck-mid-lane", detail: "pck first appears at call #" + seg[firstIdx].seq + " inside the " + seg[firstIdx].wire + " lane segment starting at #" + seg[0].seq + " — clients send their key from turn 1; a late appearance is a bili injection (#5079 default-disabled never emits)" });
    }
    segStart = i;
  }
  // R4: expected forwarding for known host×lane pairs
  const EXPECTED = new Set(["dsh:IR", "pi:IR", "codex:IR"]);
  let expectedApplied = false;
  for (const [h, w] of [...EXPECTED].map((k) => k.split(":"))) {
    if (h !== host) continue;
    const laneCalls = main.filter((c) => c.wire === w);
    if (!laneCalls.length) continue;
    expectedApplied = true;
    if (!laneCalls.some((c) => c.pck)) {
      bad.push({ issue: "pck-not-forwarded", detail: host + " sends a prompt_cache_key on the " + w + " lane (its own per-conversation id) but none reached the egress — the verbatim-forward contract (#5079 keep-client) is broken" });
    }
  }
  const distinct = [...new Set(seq)];
  if (bad.length) return { status: "fail", value: { pckCalls: seq.length, distinct: distinct.length, violations: bad.slice(0, 8) } };
  if (seq.length || expectedApplied) {
    return { status: "pass", value: { pckCalls: seq.length, distinct: distinct.length, sample: distinct[0]?.slice(0, 24) }, detail: seq.length ? "client key present, stable, from first turn of each lane" : "expected key confirmed forwarded on a prior check" };
  }
  return { status: "collect", value: { note: "no prompt_cache_key observed or expected for " + host + " — nothing to assert" } };
}

function evalD(ledger, cell, scenario) {
  const out = {};
  const cs = calls(ledger);
  out.D2 = { status: cs.length > 0 ? "pass" : "fail", value: { egressCalls: cs.length } };
  out.D3 = cs.length ? { status: cs.some((c) => c.hasTools) ? "pass" : "fail", value: { toolCallsOnWire: cs.filter((c) => c.hasTools).length } }
    : { status: "fail", value: {} };
  out.D4 = { status: "collect", value: { note: "pluginAgent claim parsed from bili.log in the D category build" } };
  const nudge = ledger.some((r) => r.kind === "nudge");
  const preflight = ledger.some((r) => r.kind === "preflight");
  out.D5 = { status: nudge ? "pass" : preflight ? "warn" : "skip", value: { nudge, preflight }, detail: "hard nudge expected when a fold was forced" };
  // D6: marker recall — the runner records expected codewords + finals.
  const finals = (scenario ?? []).filter((s) => s.kind === "final");
  if (finals.length) {
    const bad = finals.filter((f) => f.expected?.length && !f.expected.every((w) => String(f.text ?? "").includes(w)));
    out.D6 = { status: bad.length ? "fail" : "pass", value: { finals: finals.length, missed: bad.map((f) => ({ label: f.label, expected: f.expected })) } };
  } else out.D6 = { status: "skip", detail: "no recall finals recorded" };
  out.D7 = { status: ledger.some((r) => r.kind === "unknownTool") ? "fail" : "pass", value: {} };
  out.D8 = d8Eval(cs, cell);
  out.D10 = d10Eval(cs, scenario);
  const inst = (scenario ?? []).find((s) => s.kind === "install-check");
  out.D1 = inst
    ? { status: inst.realCopy ? "pass" : "fail", value: { realCopy: inst.realCopy, version: inst.version } }
    : { status: "collect", value: { note: "no install-check event (driver did not run a hermetic install)" } };
  return out;
}

const round = (x) => Math.round(x * 10) / 10;

// -------------------------------------------------------------------- main ---

// Tier-1 stub upstream (GATE_STUB=1): the model's MIND is canned. Bits that
// assert on model BEHAVIOR — not mechanism — are excluded: they would measure
// the stub, not the product. Mechanism bits (egress wire shape, storage,
// fold/nudge/retry mechanics, budget, pck, msgid plane, envelope) stay owned
// and enforce exactly as on a real-model run.
const STUB_EXCLUDED = {
  D3: "stub upstream — host tool-usage is model behavior, excluded from this run",
  D6: "stub upstream — codeword recall is model behavior, excluded from this run",
  G1: "stub upstream — latency not comparable to the real-model baseline, excluded from this run",
  G2: "stub upstream — latency not comparable to the real-model baseline, excluded from this run",
};

export function evaluate({ ledger, cell, baseline, storageDir, scenario, stub = false }) {
  const b = baseline;
  let owned = null;
  try { owned = new Set(layersForCell(cell, loadMatrix())); } catch { owned = null; }
  // P2 storage roots — same parse as evalH (comma-separated, existing only).
  const p2Roots = String(storageDir ?? "").split(",").map((s) => s.trim()).filter(Boolean)
    .filter((d) => fs.existsSync(d));
  const layers = {
    D: evalD(ledger, cell, scenario),
    A: evalA(ledger, b, cell),
    B: evalB(ledger, b, cell),
    G: evalG(ledger, b, cell),
    H: evalH(ledger, b, cell, storageDir),
    // P — protocol-conversion gate (协议转换门禁): egress must render the wire
    // the session declared (P1), and the egress-mode DB must stay wire-agnostic
    // (P2). Both perCell.
    P: {
      P1: p1Eval(calls(ledger), scenario, cell),
      P2: p2Eval(p2Roots, cell),
    },
  };
  if (stub) {
    for (const [id, why] of Object.entries(STUB_EXCLUDED)) {
      const bits = layers[id[0]];
      if (bits?.[id]) bits[id] = { status: "skip", detail: why };
    }
  }
  const all = Object.entries(layers).flatMap(([ln, bits]) => Object.entries(bits))
    // Overall = aggregation over the bits this cell OWNS (layers.json
    // assignment). Bits from non-applicable scenarios are computed as
    // diagnostics only — e.g. A3 demands two folds and a single-fold S2 cell
    // must not turn red on it. Red must mean "this cell regressed".
    .filter(([id]) => !owned || owned.has(id))
    .map(([, v]) => v.status);
  const overall = all.includes("fail") ? "fail" : all.includes("warn") ? "warn" : "pass";
  return {
    cell: cell.id,
    ts: new Date().toISOString(),
    overall,
    stub,
    enforcedBits: owned?.size ?? null,
    layers,
    summary: {
      calls: calls(ledger).length,
      folds: folds(ledger).length,
      steadyHitPct: layers.B.B1?.value?.hitPct ?? null,
      p50Ms: layers.G.G1?.value?.p50 ?? null,
      maxFieldBytes: layers.H.H3?.value?.maxFieldBytes ?? null,
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const m = /^([a-z0-9]+-[A-Z0-9]+-[A-Z0-9]+)-(S\d)-(C[A-Z])$/.exec(arg("cell", ""));
  // groups: 1 = host-door-ew, 2 = scenario, 3 = config
  const cell = m ? { id: arg("cell"), s: m[2], c: m[3] } : { id: arg("cell"), s: "S0", c: "CA" };
  const scenarioEvents = readJsonl(arg("scenario", ""));
  const verdicts = evaluate({
    ledger: readJsonl(arg("ledger", "")),
    cell,
    baseline: JSON.parse(fs.readFileSync(arg("baseline", ""), "utf8")),
    storageDir: arg("storage", null),
    scenario: scenarioEvents,
    stub: process.argv.includes("--stub"),
  });
  // G0: carry the build provenance (tarball sha256 + version + gate commit)
  // into the verdict so reports can pin every run to its exact bili build.
  const buildEvt = scenarioEvents.find((s) => s.kind === "build");
  if (buildEvt)
    verdicts.build = { tarball: buildEvt.tarball, version: buildEvt.version, sha256: buildEvt.sha256, gateCommit: buildEvt.gateCommit };
  const out = arg("out", "verdicts.json");
  fs.writeFileSync(out, JSON.stringify(verdicts, null, 2) + "\n");
  console.log(`verdicts: ${verdicts.overall} -> ${out}`);
  process.exitCode = verdicts.overall === "fail" ? 1 : 0;
}
