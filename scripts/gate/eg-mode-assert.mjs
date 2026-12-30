#!/usr/bin/env node
// eg-mode-assert.mjs — generic egress-plane database assertion calibration.
//
// The fold/review marathons carry rigorous, workload-specific verdicts
// (egress-db-assert.mjs, review-db-assert.mjs). This script is the GENERIC
// eg-on calibration: it runs against ANY recorded egress session (no marathon
// / fold requirement) and checks the invariants the user enumerated for
// "eg on" correctness. It is intentionally robust — every check degrades to
// SKIP/vacuous-PASS when the data it needs is absent, so it never false-fails
// a session that simply never folded.
//
//   node eg-mode-assert.mjs <index.db> [--json] [--session <id>] [--max-u N]
//
// Checks (eg on only; exit 2 = no egress plane recorded → SKIP):
//   1  eg tables <-> state tables join (state rows trace to flow ops; state
//      rids backed by flow; block_state <-> block_flow)
//   2  after compression the eg tables carry the summary (acp_summary carrier
//      rows + every fold block retains summaryText / full.text)
//   3  nudge sanity (nudge state persisted in session_ext; eg payload size
//      heuristic — >=4x chars ≈ one nudge — cross-checked against folds)
//   4  egress_flow ids dense autoincrement (I rids dense from 0, no holes /
//      duplicate I rids; op_seq dense from 1)
//   6  U-message audit (U = cache miss; exempt categories only — system
//      sentinel rid 0 / server-id migration / id re-mint / reasoning-blank /
//      kernel truncation; no U when no compression; exempt U must stay scarce)
//   7  other reconciliation (no host h_ msgids; bytes self-contained; D batch
//      payloads well-formed; usage F rows point at real fold blocks)
//   2b compression retires the folded messages (every fold block claimed by a
//      D batch — the shared checkFoldCoverage logic; catches #9414)
//   8  proxy-state metadata persisted in session_ext "bili:state" (#9413: usage
//      anchor / self-heal survive a restart; a malformed row is corruption)
//
// Exit: 0 all PASS, 1 any FAIL, 2 egress plane absent (nothing to assert).

import { DatabaseSync } from "node:sqlite";
import { checkFoldCoverage } from "./eg-fold-coverage.mjs";

const args = process.argv.slice(2);
const argOf = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
const has = (flag) => args.includes(flag);
const dbPath = args.find((a) => !a.startsWith("--") && a !== argOf("--session", ""));
if (!dbPath) { console.error("usage: eg-mode-assert.mjs <index.db> [--json] [--session <id>] [--max-u N]"); process.exit(2); }
const JSON_OUT = has("--json");
const MAX_U_RAW = argOf("--max-u", "8");
const MAX_U = Number(MAX_U_RAW);
if (!Number.isInteger(MAX_U) || MAX_U < 0) { console.error("--max-u must be a non-negative integer, got: " + MAX_U_RAW); process.exit(2); }
const FOLD_WORKLOAD = has("--fold-workload");

const db = new DatabaseSync("file:" + dbPath + "?mode=ro", { readOnly: true });
const TABLES = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
const PLANE = ["egress_flow", "egress_state", "egress_block_flow", "egress_block_state", "egress_usage"];
if (!PLANE.every((t) => TABLES.has(t))) {
  if (JSON_OUT) console.log(JSON.stringify({ verdict: "SKIP", reason: "egress plane tables absent" }));
  else console.log("SKIP — egress plane tables absent (eg not recorded for this DB)");
  process.exit(2);
}
const sessArg = argOf("--session", "");
const sess = sessArg || db.prepare("SELECT session_id, COUNT(*) c FROM egress_flow GROUP BY session_id ORDER BY c DESC LIMIT 1").get()?.session_id;
if (!sess) { if (JSON_OUT) console.log(JSON.stringify({ verdict: "SKIP", reason: "egress_flow empty" })); else console.log("SKIP — egress_flow empty"); process.exit(2); }

const results = [];
const record = (name, pass, detail, { skip = false } = {}) => results.push({ name, pass, detail, skip });
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
// #9368: detail lists capped at DETAIL_CAP entries with a "(+N more)" marker
// instead of silently dropping everything past entry 4 (same discipline as
// egress-db-assert.mjs).
const DETAIL_CAP = 20;
const fmtList = (items, total, sep) => {
  const shown = items.slice(0, DETAIL_CAP).join(sep);
  const rest = total - Math.min(items.length, DETAIL_CAP);
  return rest > 0 ? `${shown} …(+${rest} more)` : shown;
};

const flow = db.prepare("SELECT op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes FROM egress_flow WHERE session_id=? ORDER BY op_seq ASC").all(sess);
const state = db.prepare("SELECT rid, pos, op_seq, type, direction, role, bytes FROM egress_state WHERE session_id=? ORDER BY rid ASC").all(sess);
const blockFlow = db.prepare("SELECT op_seq, flow_op_seq, row_type, block_id, payload, kstate_json FROM egress_block_flow WHERE session_id=? ORDER BY op_seq ASC").all(sess);
const blockState = db.prepare("SELECT block_id, pos, op_seq, flow_op_seq, payload, kstate_json FROM egress_block_state WHERE session_id=? ORDER BY block_id ASC").all(sess);
const usage = db.prepare("SELECT op_seq, row_type, at, payload FROM egress_usage WHERE session_id=? ORDER BY op_seq ASC").all(sess);
const ext = db.prepare("SELECT key, value_json FROM session_ext WHERE session_id=?").all(sess);
const extMap = new Map(ext.map((r) => [r.key, r.value_json]));

// An explicit --session that matches no egress_flow rows is a caller error
// (typo / wrong session id): SKIP with a clear reason rather than false-FAILing
// the density check on an empty "NOTHING RECORDED" projection.
if (sessArg && flow.length === 0) {
  if (JSON_OUT) console.log(JSON.stringify({ verdict: "SKIP", reason: "session " + sessArg + " has no egress_flow rows (wrong --session?)" }));
  else console.log("SKIP — session " + sessArg + " has no egress_flow rows (wrong --session?)");
  db.close();
  process.exit(2);
}

const flowI = flow.filter((r) => r.row_type === "I");
const flowD = flow.filter((r) => r.row_type === "D");
const flowU = flow.filter((r) => r.row_type === "U");
const usageF = usage.filter((r) => r.row_type === "F");
const carriers = flowI.filter((r) => typeof r.msgid === "string" && r.msgid.startsWith("acp_summary_"));
const folds = usageF.length;

// ---- 1. eg tables <-> state tables join ------------------------------------
{
  const flowOps = new Set(flow.map((r) => r.op_seq));
  const orphanState = state.filter((r) => !flowOps.has(r.op_seq));
  const flowIRids = new Set(flowI.map((r) => r.rid).filter((x) => x !== null && x !== undefined));
  const stateOrphanRids = state.filter((r) => !flowIRids.has(r.rid));
  // block_state <-> block_flow: every live block has an I row in block_flow
  const blockFlowI = new Set(blockFlow.filter((r) => r.row_type === "I").map((r) => r.block_id));
  const blockOrphans = blockState.filter((r) => !blockFlowI.has(r.block_id));
  const bad = orphanState.length + stateOrphanRids.length + blockOrphans.length;
  record(
    "eg tables <-> state tables join (state rows + block_state trace to their flow logs)",
    bad === 0,
    bad === 0
      ? "state rows=" + state.length + " (all op_seq trace to egress_flow; all rids backed by a flow I row); block_state=" + blockState.length + " (all have a block_flow I row); flow I=" + flowIRids.size
      : "orphan-state(no flow op)=" + orphanState.length + " state-rid-not-in-flow=" + stateOrphanRids.length + " block-orphan=" + blockOrphans.length +
        (orphanState[0] ? " e.g. state rid=" + orphanState[0].rid + " op_seq=" + orphanState[0].op_seq : "") +
        (blockOrphans[0] ? " block " + blockOrphans[0].block_id + " has no block_flow I row" : ""),
  );
}

// ---- 2. after compression the eg tables carry the summary ------------------
{
  if (folds === 0 && carriers.length === 0 && blockFlow.filter((r) => r.row_type === "I" && r.block_id !== "b0").length === 0) {
    record("post-compression summary present (acp_summary carrier + block summaryText/full)", true, "VACUOUS — no folds this session", { skip: true });
  } else {
    const problems = [];
    // Fold blocks (b1..) are the authoritative summary carriers. Flow-level
    // acp_summary_bN rows are a lane-dependent message-level projection (the
    // review/wire-native lanes fold without emitting them), so their absence is
    // informational — the invariant is that the compressed summary SURVIVES in
    // the eg tables (fold block summaryText/full), not that a specific row type exists.
    const foldBlocks = blockFlow.filter((x) => x.row_type === "I" && x.block_id !== "b0");
    if (foldBlocks.length === 0 && carriers.length === 0) {
      problems.push("folds=" + folds + " but NEITHER fold blocks NOR acp_summary carriers recorded — compression left no summary");
    }
    // every fold block retains non-empty summaryText + full.text
    for (const r of foldBlocks) {
      const p = safeJson(r.payload);
      if (!p) { problems.push(r.block_id + ":payload-not-json"); continue; }
      if (!p.summaryText || String(p.summaryText).trim() === "") problems.push(r.block_id + ":empty-summaryText");
      // full is stored double-encoded (a JSON string); parse it before reading .text
      let full = p.full;
      if (typeof full === "string") { try { full = JSON.parse(full); } catch { full = null; } }
      if (!full || !full.text || String(full.text).trim() === "") problems.push(r.block_id + ":empty-full.text");
    }
    record(
      "post-compression summary present (fold block summaryText/full survives; carriers informational)",
      problems.length === 0,
      problems.length === 0
        ? "folds=" + folds + " fold blocks=" + foldBlocks.length + " (each retains non-empty summaryText/full.text); acp_summary carrier rows=" + carriers.length + (carriers.length === 0 ? " (lane folds without flow carriers — informational)" : "")
        : fmtList(problems, problems.length, " ; "),
    );
  }
}

// ---- 2b. compression retires the folded messages (D batches) --------------
// The companion to check 2: a fold must not only keep its summary, it must also
// retire the messages it summarized — every fold block covered range has to be
// claimed by a D batch in egress_flow (the append-only deletion record). Without
// this, folded messages stay live in egress_state forever (the #9414 failure: a
// burst of fold blocks recorded summaries but issued no D batches). Uses the SAME
// logic as the marathon verdict (egress-db-assert.mjs #6, now the shared
// checkFoldCoverage module) so both agree.
{
  const foldBlocks = blockFlow.filter((r) => r.row_type === "I" && r.block_id !== "b0");
  if (foldBlocks.length === 0) {
    record("compression retires folded messages (every fold block claimed by a D batch)", true, "VACUOUS — no fold blocks this session", { skip: true });
  } else {
    const cov = checkFoldCoverage(flow, blockFlow);
    record(
      "compression retires folded messages (every fold block claimed by a D batch)",
      cov.pass,
      cov.note,
    );
  }
}

// ---- 3. nudge sanity -------------------------------------------------------
{
  const kstate = safeJson(extMap.get("kstate:constants") || "{}") || {};
  const nudge = kstate.nudge || null;
  // eg payload size heuristic: total recorded bytes across flow + block payloads
  const flowBytes = flow.reduce((n, r) => n + (r.bytes ? r.bytes.length : 0), 0);
  const blockBytes = blockFlow.reduce((n, r) => n + (r.payload ? r.payload.length : 0), 0);
  const totalBytes = flowBytes + blockBytes;
  // >=4x chars ≈ one nudge worth of material: a session that recorded this much
  // text without ever folding is suspicious (nudge/compress should have fired).
  // bytes/4 ≈ tokens (4 chars/token) — a rough size yardstick, NOT a nudge count.
  const approxTokens = totalBytes > 0 ? Math.floor(totalBytes / 4) : 0;
  // The compression kernel only folds once the context crosses its token
  // threshold; a short session (or a record-only / never-armed lane) legitimately
  // has 0 folds and no nudge state. The "should have folded but did not" check is
  // a FAILURE only on a FOLD WORKLOAD (marathon / turn-aligned) where folding is
  // expected - the caller passes --fold-workload for those. Record-only / review
  // lanes are not deterministically expected to fold (they CAN fold, e.g. a long
  // review), so for them this stays informational and never false-fails (a
  // record-only lane with 20+ msgs and a large payload but no compression is
  // legitimate). nudge-state presence is always informational.
  const substantial = flowI.length >= 20;
  const problems = [];
  if (FOLD_WORKLOAD && substantial && totalBytes > 16384 && folds === 0) {
    problems.push("substantial session (" + flowI.length + " msgs, ~" + approxTokens + " tokens) but 0 folds — nudge/compress never fired");
  }
  record(
    "nudge sanity (state persisted + size heuristic vs folds)",
    problems.length === 0,
    "eg payload=" + totalBytes + " B (flow " + flowBytes + " + block " + blockBytes + "); ~" + approxTokens + " tokens (size yardstick); folds=" + folds +
      "; msgs=" + flowI.length + (substantial ? " [substantial]" : " [short/record-only — 0 folds expected]") +
      "; nudge state=" + (nudge ? "persisted(lastNudgeShownTokens=" + (nudge.lastNudgeShownTokens ?? "?") + ", absorbCount=" + (nudge.absorbCount ?? "?") + ")" : "ABSENT(no kstate:constants.nudge)") + " (nudge activity itself not asserted — non-deterministic by design)" +
      (problems.length ? " | " + problems.join(" ; ") : ""),
    { skip: totalBytes === 0 },
  );
}

// ---- 4. egress_flow ids dense autoincrement --------------------------------
{
  const nullRidI = flowI.filter((r) => r.rid === null || r.rid === undefined).length;
  const iRids = flowI.map((r) => r.rid).filter((x) => x !== null && x !== undefined);
  const uniq = [...new Set(iRids)].sort((a, b) => a - b);
  const dupRids = iRids.filter((x, i) => iRids.indexOf(x) !== i);
  const dupUniq = [...new Set(dupRids)];
  const holes = [];
  let holesTotal = 0;
  for (let i = 0; i < uniq.length; i++) if (uniq[i] !== i) { holesTotal++; if (holes.length < DETAIL_CAP) holes.push("expected " + i + " got " + uniq[i]); }
  const ridOk = uniq.length > 0 && uniq[0] === 0 && holes.length === 0 && dupRids.length === 0 && nullRidI === 0;
  let opGap = -1;
  flow.forEach((r, i) => { if (i > 0 && r.op_seq !== flow[i - 1].op_seq + 1 && opGap < 0) opGap = r.op_seq; });
  const opOk = flow.length > 0 && flow[0].op_seq === 1 && opGap < 0;
  record(
    "egress_flow ids dense autoincrement (I rids dense from 0, op_seq dense from 1, no holes/dupes)",
    ridOk && opOk,
    "rows=" + flow.length + " I rids=" + uniq.length + " range=[" + (uniq[0] ?? "-") + ".." + (uniq[uniq.length - 1] ?? "-") + "]" +
      (holesTotal ? " HOLES: " + fmtList(holes, holesTotal, ", ") : "") + (dupRids.length ? " DUP I rids: " + fmtList(dupUniq, dupUniq.length, ",") : "") +
      (opGap >= 0 ? " op_seq gap before " + opGap : "") + (nullRidI > 0 ? " NULL-rid I rows=" + nullRidI : "") + (flow.length === 0 ? " NOTHING RECORDED" : ""),
  );
}

// ---- 6. U-message audit (U = cache miss) -----------------------------------
{
  // Classify each U row into an exemption category (a SHAPE approximation of the
  // kernel's exemption predicates — system rid 0 / id-migration / reasoning-blank;
  // kernel-truncation U whose bytes.id lacks an r/h_ prefix lands in `other`, which
  // is reported separately). The kernel fail-closes on non-exempt U, so in a valid
  // DB every U is exempt; this check proves the categories are sane + scarce, and
  // that non-system U does not appear when nothing was ever compressed.
  let sysSentinel = 0, idBearing = 0, reasoningBlank = 0, other = 0;
  const otherSamples = [];
  for (const u of flowU) {
    if (u.rid === 0) { sysSentinel++; continue; }
    const b = safeJson(u.bytes);
    const isReasoning = b && (b.contentType === "reasoning" || b.type === "reasoning") && (!b.text || String(b.text).trim() === "");
    if (isReasoning) { reasoningBlank++; continue; }
    const id = b && typeof b.id === "string" ? b.id : "";
    if (id && (id.startsWith("r") || /^h_/.test(id))) { idBearing++; continue; }
    other++;
    if (otherSamples.length < DETAIL_CAP) otherSamples.push("rid=" + u.rid + " type=" + u.type + " bytes=" + String(u.bytes || "").slice(0, 60));
  }
  const problems = [];
  // The system sentinel (rid 0) is the designed cache-anchor refresh, legitimate
  // regardless of compression (egress-record.ts: "the only legitimate U is the
  // system row (rid 0)"), so it does NOT count toward the "no U without
  // compression" rule — matching review-db-assert R7 (system U reported, not failed).
  const nonSysU = flowU.filter((u) => u.rid !== 0).length;
  if (folds === 0 && nonSysU > 0) problems.push("non-system U rows=" + nonSysU + " but folds=0 (no compression => theoretically no U)");
  if (flowU.length > MAX_U) problems.push("exempt U rows=" + flowU.length + " exceeds --max-u " + MAX_U + " (U = cache miss; should stay scarce)");
  if (other > 0) problems.push("U rows in UNKNOWN exemption category=" + other + " (should be system/id-migration/reasoning-blank/kernel-trunc only)");
  record(
    "U-message audit (U = cache miss; exempt categories only, scarce, none without compression)",
    problems.length === 0,
    "U rows=" + flowU.length + " [system-sentinel(rid0)=" + sysSentinel + " id-bearing=" + idBearing + " reasoning-blank=" + reasoningBlank + " unknown=" + other + "] folds=" + folds +
      (problems.length ? " | " + problems.join(" ; ") + (otherSamples.length ? " e.g. " + fmtList(otherSamples, other, " | ") : "") : ""),
    { skip: flow.length === 0 },
  );
}

// ---- 7. other reconciliation -----------------------------------------------
{
  const problems = [];
  // a) no host h_ msgids leaked into the flow (post-#8098 identity = rid)
  const hMsgids = flow.filter((r) => typeof r.msgid === "string" && r.msgid.startsWith("h_"));
  if (hMsgids.length) problems.push("host h_ msgids in flow=" + hMsgids.length);
  // b) bytes self-contained: every flow I row's bytes parse to JSON with id+role
  let notSelfContained = 0;
  for (const r of flowI) {
    if (r.rid === 0) continue; // system sentinel bytes are bare text, not JSON
    const b = safeJson(r.bytes);
    if (!b || typeof b !== "object" || (!b.id && !b.role)) notSelfContained++;
  }
  if (notSelfContained) problems.push("flow I rows whose bytes are not self-contained JSON(id/role)=" + notSelfContained);
  // c) D batch payloads well-formed (parse; start/end numeric; start>end = valid empty range)
  let badD = 0;
  for (const r of flowD) { const p = safeJson(r.payload); if (!p || typeof p.start !== "number" || typeof p.end !== "number") badD++; }
  if (badD) problems.push("malformed D batch payloads=" + badD);
  // d) usage F rows point at real fold blocks. The writer always records a
  // non-empty block id (`bid`, src/cache-ledger.ts UsageForkRow), so an F row with a
  // missing/blank bid is malformed, not "nothing to verify" — fail on BOTH missing-bid
  // and dangling-bid (a vacuous pass would silently swallow the corruption this
  // reconciliation exists to catch).
  const realBlocks = new Set(blockFlow.filter((r) => r.row_type === "I").map((r) => r.block_id));
  let danglingF = 0, missingBidF = 0;
  for (const r of usageF) {
    const p = safeJson(r.payload);
    const bid = p && typeof p.bid === "string" ? p.bid.trim() : "";
    if (!bid) { missingBidF++; continue; }
    if (!realBlocks.has(bid)) danglingF++;
  }
  if (missingBidF) problems.push("usage F rows with missing/blank/unparseable bid=" + missingBidF + " (the writer always records a block id)");
  if (danglingF) problems.push("usage F rows pointing at non-existent blocks=" + danglingF);
  record(
    "other reconciliation (no h_ msgids; bytes self-contained; D well-formed; usage F -> real block)",
    problems.length === 0,
    problems.length === 0
      ? "flow I=" + flowI.length + " D=" + flowD.length + " (no h_ msgids; bytes self-contained; D payloads well-formed; usage F=" + usageF.length + " -> real blocks)"
      : problems.join(" ; "),
  );
}

// ---- 8. proxy-state metadata persisted in session_ext (bili:state) --------
// #9413: an egress-on session's bookkeeping (usage anchor + self-heal suppression)
// is persisted to the session_ext "bili:state" row at each settlement beat so a
// restart restores it instead of cold-loading anchor 0 and nudging blind. The
// incident: every restart saw anchor 0 while the live value sat at 454K. The row
// has exactly one writer (setProxyStateSink), so a malformed row is corruption.
// Absence is a FAILURE only on a fold workload that settled with usage; elsewhere
// informational. ASSUMPTION: the DB comes from a build that includes the #9413
// writer (the gate builds the candidate from master, so it always does — the sink
// is wired at the standard server path, src/server.ts setProxyStateSink). A
// PRE-#9413 fold-workload DB with usage would hard-fail here even though its code
// never wrote the row — do NOT point this check at stale fixtures outside the gate.
// Residual edge: a settle whose compress credit nets tok to 0 yields an empty
// snapshot and no row (compress credit is per-turn, so tok>0 in practice).
{
  const usageS = usage.filter((r) => r.row_type === "S").length;
  const raw = extMap.get("bili:state");
  const problems = [];
  if (raw !== undefined) {
    const v = safeJson(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      problems.push("bili:state is not a JSON object");
    } else {
      for (const k of Object.keys(v)) {
        if (k !== "anchor" && k !== "selfHeal") problems.push("unknown field " + k);
      }
      const a = v.anchor;
      if (a !== undefined && (!(a && typeof a === "object") || !Number.isInteger(a.tok) || a.tok <= 0 || (a.src !== "usage" && a.src !== "estimate" && a.src !== "overflow-arm"))) {
        problems.push("anchor malformed (need {tok: positive int, src: usage|estimate|overflow-arm})");
      }
      const s = v.selfHeal;
      if (s !== undefined && (!(s && typeof s === "object") || typeof s.detected !== "string" || typeof s.action !== "string" || !Number.isFinite(s.since))) {
        problems.push("selfHeal malformed (need {detected: string, action: string, since: number})");
      }
      if (Object.keys(v).length === 0) problems.push("empty object");
    }
  } else if (FOLD_WORKLOAD && usageS > 0) {
    problems.push("fold workload settled with " + usageS + " usage samples but NO bili:state row — proxy-state (usage anchor / self-heal) not persisted across restart (#9413)");
  }
  const summary = raw !== undefined
    ? "bili:state present" + (problems.length === 0 ? " (well-formed)" : " (MALFORMED)")
    : (FOLD_WORKLOAD && usageS > 0
        ? "bili:state ABSENT under fold workload with usage"
        : "bili:state ABSENT (informational — not a fold workload with usage)");
  record(
    "proxy-state metadata persisted in session_ext (bili:state)",
    problems.length === 0,
    problems.length === 0 ? summary : summary + " | " + fmtList(problems, problems.length, " ; "),
  );
}

// ---- verdict ---------------------------------------------------------------
const failed = results.filter((r) => !r.pass && !r.skip);
const passed = results.filter((r) => r.pass && !r.skip);
const skipped = results.filter((r) => r.skip);
const verdict = failed.length === 0 ? (passed.length === 0 ? "SKIP" : "PASS") : "FAIL";
if (JSON_OUT) {
  console.log(JSON.stringify({ verdict, session: sess, folds, checks: results }, null, 2));
} else {
  console.log("# eg-mode DB assertions — session " + sess + " (folds=" + folds + ", flow I/D/U=" + flowI.length + "/" + flowD.length + "/" + flowU.length + ")");
  for (const r of results) console.log((r.skip ? "SKIP" : r.pass ? "PASS" : "FAIL") + "  " + r.name + " — " + r.detail);
  console.log("\nOVERALL: " + verdict + " (" + passed.length + " pass, " + failed.length + " fail, " + skipped.length + " skip)");
}
db.close();
process.exit(failed.length === 0 ? (passed.length === 0 ? 2 : 0) : 1);
