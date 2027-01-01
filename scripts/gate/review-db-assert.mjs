#!/usr/bin/env node
// ---------------------------------------------------------------------------
// review-db-assert.mjs — review-marathon ledger reconciliation verdict.
//
// The review marathon (plugin-lanes.mjs runReviewLane) drives a real
// multi-turn code-review session on opencode2 (target: PR #8728) and
// reconciles the HOST's own message store against bili's egress op-log plane:
//
//   R1  opencode.db messages <-> egress_flow msgids: post-#8804 ("row
//       identity is the server rid") every flow row is idless (msgid '' —
//       buildEgressViewRows demotes h_/r<rid> roots to the empty sentinel),
//       so the pre-#8804 host-msgid prefix reconciliation (#8778's post-
//       #8751 shape) is obsolete — the flow msgid set is empty by
//       construction. What remains is the identity-discipline tooth: a real
//       host msgid on any non-sentinel, non-carrier row is a leak (FAIL). A
//       fully idless flow reconciles VACUOUSLY with a loud note — identity
//       is validated by R4 (rid density), R5 (acp tag == m+rid), R2 (state
//       replay) and R7 (no-U). The system sentinel (msgid='egress-system' / rid 0, #9013)
//       and acp_summary_* / acp_turn_sep_* (ordering-repair carriers) rows
//       are non-host kernel artifacts — excluded and reported by count.
//   R2  egress_flow <-> egress_state: faithful applyOpsToState replay
//       (I splices after payload.after, D removes the pos span
//       payload.{start,end}, U rewrites the write clock) compared row-for-
//       row against egress_state (rid, msgid, part_num, pos, op_seq).
//       UNCONDITIONAL since audit F1 (2026-12-16): the old no-fold branch
//       compared only rid sets and passed state-materialization bugs green;
//       the replay handles dRows === 0 correctly (pure I/U replay).
//   R3  egress_block_flow <-> egress_block_state replay (live-set + dual
//       clock; passes vacuously with a note when the session never folded).
//   R3b block I coveredRanges join real flow rids (#9120 shape; audit F8 —
//       added 2026-12-16; vacuous-with-note when the session never folded).
//   R4  no holes in the autoincrement ids: flow rids dense from 0, flow
//       op_seq dense from 1, and the plane actually recorded rows.
//   R5  every STAMPED flow row carries its acp tag: rows whose core bytes
//       contentType is text/tool-result/reasoning (rid>=1, non-sentinel,
//       non-carrier) must carry a LEADING <acp ...>m<rid padded to 5></acp>
//       (#8856 F3: ^-anchored — the same invariant the runtime assertion
//       enforces); a ref belonging to another rid is a mismatch. An empty
//       stamped set (checked=0) FAILS — the vacuity tooth. tool-call rows
//       are intentionally UNTAGGED (their text IS the function_call wire
//       args — tagging would corrupt the model's tool call).
//   R6  reply-write timing (final turn): the LAST recorded ASSISTANT row
//       (role from its core bytes) must carry a server-issued rid — the
//       post-#8804 identity shape (mirrors the proxy branch). A NULL rid or
//       no assistant row at all is the honest failure (per-turn
//       intermediates are checked live by the lane).
//   R7  the no-U contract (2026-12-16 owner ruling: a U row in the egress
//       table is an error). Accepted rows are frozen — the ledger's bytes
//       win and drift is dropped, never recorded as an update (the product
//       enforces this in applyEgressFreeze + the record-only U drop in
//       recordEgressTurn; this check is the table-side assertion).
//
// --proxy (record-only, non-plugin lane): the host carries NO message
// identity, so the plane records every row idless (msgid '') and never
// stamps acp ref tags. R2/R3/R4 are plane-internal and reused as-is; the
// host-facing checks measure the proxy invariants instead:
//   R1  identity discipline: no non-sentinel row may carry a host msgid
//       (a real msgid = host identity leaked into the plane, H6 invariant);
//       coverage (flowRows vs hostMessages) is reported, not asserted equal.
//   R5  citation-space key: every idless row carries its core `id` inside
//       its bytes (src/storage/egress-block.ts:358-373 keys cold-restart
//       citations by it — a row without one drops out of the citation space).
//   R6  the last recorded ASSISTANT row (role from its core bytes) carries a
//       server-issued rid; replies are recorded idless by recordEgressReply
//       (src/server/egress-lane-io.ts:733).
//   R7  ZERO U rows of any kind — proxy is the strictest form: the review
//       workload never refreshes the standing prompt, so even the system
//       cache-anchor U (the one designed exception, armed lanes) is an error
//       here. The historical failure this catches: generation-time rows and
//       their echoes differ (the host re-serializes tool arguments, the
//       kernel restamps sidecars between generation and echo), and the
//       pre-fix record-only diff recorded every such drift as a U (71 rows
//       in the first proxy run).
//   R8  egress_debug evidence + no plugin headers on the wire (audit F9 —
//       added 2026-12-16): the door recorded the session's requests, and no
//       recorded inbound request carried an x-bili-plugin / x-bili-env /
//       x-bili-msg-ids header — the record-only non-plugin premise measured
//       at the wire level (R1 covers the flow side).
//
//   node review-db-assert.mjs --oc-db <opencode.db> --bili-db <index.db>
//                             --session <ses_...> [--proxy] [--identity]
//                             [--rollout <rollout.jsonl>] [--json <out>]
//
// --identity (WIRE-NATIVE lane — codexreview): codex lifts its /v1/responses
// input[] element ids (self-minted msg_/fco_ uuidv7, provider-echoed rs_/fc_
// verbatim) into the ledger (identity-codex.ts, #8276/#8279; responsesWireIds
// default-on — and NOT pluginMode-gated, so a pure proxy codex turn lifts
// too). The flow CARRIES host ids, which is the OPPOSITE premise of --proxy,
// so the two flags are mutually exclusive:
//   R1  wire-native identity: lifted wire ids must RIDE egress_flow.msgid —
//       at least one row carrying a known wire prefix (msg_/fco_/rs_/fc_),
//       ZERO h_ content-hash msgids (the 2026-12-09 ruling: h_ is never
//       recordable — writeFlowOps throws EgressIdentityFaultError, and the
//       generation-time demotion records reply rows idless instead), and a
//       non-empty non-sentinel flow. Idless rows are expected (reply rows are
//       recorded idless by design, #8514) and counted, not failed.
//   R1b rollout reconciliation (optional --rollout <codex rollout JSONL>):
//       every wire msgid on the flow must be an item id the host itself
//       persisted (payload.id on any line). A rollout without any payload.id
//       (shape drift) reconciles VACUOUSLY with a loud note — "if ids are
//       available there" per the lane's design decision.
//   R2/R3/R3b/R4 are plane-internal (mode-generic) and reused as-is; R5's
//       citation-space key, R6's reply-lands-idless-with-rid, R7's zero-U and
//       R8's no-plugin-headers all hold for the wire-native lane too (reply
//       rows are idless there exactly as in proxy mode — the lift carries
//       REQUEST ids; server replies are not host-minted).
//   The host store is opencode-only: in --proxy/--identity an absent --oc-db
//       degrades to ocIds=[] (host-side counts reported as 0) instead of the
//       native mode's exit 2.
//
// exit 0 = all PASS · 1 = at least one FAIL · 2 = a database/session is
// absent (nothing to assert; the lane records the failure with the exit
// code in the note).
// ---------------------------------------------------------------------------
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";

const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};
const ocPath = argOf("--oc-db", null);
const biliPath = argOf("--bili-db", null);
const sess = argOf("--session", null);
const jsonOut = argOf("--json", null);
// --proxy: the record-only non-plugin lane (host carries no message identity;
// every flow row is idless msgid ''). See the header block for what changes.
const proxy = argv.includes("--proxy");
// --identity: the WIRE-NATIVE lane (codexreview) — codex's lifted input[] ids
// ride egress_flow.msgid, so R1 inverts (wire ids MUST ride; h_ must not).
// --rollout <file> optionally reconciles them against the codex rollout JSONL.
// The two modes are opposite premises — mutually exclusive.
const identity = argv.includes("--identity");
const rolloutPath = argOf("--rollout", null);
if (proxy && identity) { console.error("FAIL args — --proxy and --identity are mutually exclusive (opposite R1 premises)"); process.exit(1); }
if (rolloutPath && !identity) { console.error("FAIL args — --rollout requires --identity"); process.exit(1); }
const mode = identity ? "identity" : proxy ? "proxy" : "native";

if (!biliPath || !fs.existsSync(biliPath)) { console.error(`SKIP bili-db absent — ${biliPath || "<no path>"}`); process.exit(2); }
if (!sess) { console.error("FAIL session — --session <ses_...> is required"); process.exit(1); }

const openRo = (p) => new DatabaseSync(`file:${p}?mode=ro`, { readOnly: true });
// The host store is opencode-only (session_message). Native mode hard-requires
// it; the proxy/identity lanes (claude/codex) have no opencode.db at all —
// their R1 reads only the plane, so an absent host store degrades to ocIds=[]
// (host-side counts report 0) instead of exit 2.
let oc = null;
if (ocPath && fs.existsSync(ocPath)) oc = openRo(ocPath);
else if (mode === "native") { console.error(`SKIP oc-db absent — ${ocPath || "<no path>"}`); process.exit(2); }
else console.error(`# note: oc-db absent — ${ocPath || "<no path>"} (${mode} mode: host store optional, host reconciliation skipped)`);
const bili = openRo(biliPath);

const results = [];
// #9368: same truncation discipline as egress-db-assert.mjs — detail lists
// capped at DETAIL_CAP entries with a "(+N more)" marker; the record() note
// cap is large enough that the marker is never eaten.
const DETAIL_CAP = 20;
const fmtList = (items, total, sep) => {
  const shown = items.slice(0, DETAIL_CAP).join(sep);
  const rest = total - Math.min(items.length, DETAIL_CAP);
  return rest > 0 ? `${shown} …(+${rest} more)` : shown;
};
const record = (name, ok, note) => {
  const text = String(note).slice(0, 4000);
  results.push({ name, ok, note: text });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${note ? ` — ${text}` : ""}`);
};

const pad5 = (n) => "m" + String(n).padStart(5, "0");
const dedup = (arr) => { const seen = new Set(); const out = []; for (const x of arr) if (!seen.has(x)) { seen.add(x); out.push(x); } return out; };
// core-bytes helpers (proxy mode): every flow row's bytes is the CORE message
// JSON ({id, role, ...}) — the same shape rebuildCoreFromLog parses
// (src/server/egress-serve.ts:46-63), so id/role are always present.
const bytesJson = (b) => {
  const s = b instanceof Uint8Array ? Buffer.from(b).toString("utf8") : String(b ?? "");
  if (!s.startsWith("{")) return undefined;
  try { return JSON.parse(s); } catch { return undefined; }
};
const coreRole = (r) => { const j = bytesJson(r.bytes); return j && typeof j.role === "string" ? j.role : undefined; };

// ---- host message store (opencode only; proxy/identity lanes run without) ----
const ocMsgs = oc
  ? oc.prepare(
    "SELECT id, type, seq FROM session_message WHERE session_id = ? AND type IN ('user','assistant') ORDER BY seq ASC",
  ).all(sess)
  : [];
const ocIds = dedup(ocMsgs.map((r) => r.id));

// ---- egress plane -----------------------------------------------------------
const flowRows = bili.prepare(
  "SELECT op_seq, row_type, rid, msgid, part_num, type, payload, bytes FROM egress_flow WHERE session_id = ? ORDER BY op_seq ASC",
).all(sess);
const stateRows = bili.prepare(
  "SELECT rid, msgid, part_num, pos, op_seq, role, type FROM egress_state WHERE session_id = ? ORDER BY rid ASC",
).all(sess);
const blockFlow = bili.prepare(
  "SELECT op_seq, flow_op_seq, row_type, block_id, payload FROM egress_block_flow WHERE session_id = ? ORDER BY op_seq ASC",
).all(sess);
const blockState = bili.prepare("SELECT block_id, pos, op_seq, flow_op_seq FROM egress_block_state WHERE session_id = ?").all(sess);

const flowI = flowRows.filter((r) => r.row_type === "I");
const dRows = flowRows.filter((r) => r.row_type === "D");
// #9013: U rows carry no msgid by design — identity is the rid, and the
// system row is the sentinel rid 0. A system-row U (cache-anchor refresh) must
// be recognised as the system row, so key the sentinel on rid 0 too (U rows
// never carry the msgid constant, so the old check misclassified every system U).
const sysSentinel = (r) => r.msgid === "egress-system" || r.rid === 0;

// Kernel-minted carrier msgids — never host identity, never in the host ledger:
// the fold's acp_summary_<blockId> summary carrier AND the Responses ordering
// repair's acp_turn_sep_<n> separator (turn-separator.ts, #2627). Both review
// lanes speak the Responses wire (plugin-lanes.mjs:1877/:1914
// wireApi:"openai-responses"), so separator rows are REAL traffic on the
// native lane too (run4 proxy rv4: rid=147 msgid=acp_turn_sep_1) — every
// consumer of "host msgid" identity must exclude both prefixes symmetrically
// (review round 1, B F1: native R1 alone excluding only acp_summary_ would
// false-red the moment the ordering repair fires).
const isCarrierId = (m) => typeof m === "string" && (m.startsWith("acp_summary_") || m.startsWith("acp_turn_sep_"));

// ---- native host/egress ledger reconciliation (computed once, shared by R1 & R6) ----
// #8751 (2026-12-16, "capture server replies at generation time"): every mode now
// records the server reply into egress_flow at generation time with msgid="" (the
// client has not minted an id yet); the reply's HOST msgid only appears in the NEXT
// request's echo rows. A strict count+order equality of the host ledger (the
// pre-#8751 shape) is therefore structurally unattainable for the PENDING tail — the
// current turn's replies, and in the final turn ALL trailing replies (no next request
// ever comes). Measured shape (out-20261216-master-oc2-fix3-merged, session
// ses_d818d2ff9ffezEMFavghJ8UsDD): echo rows precede the next user row, the flow
// msgid set is an exact prefix of the host ledger, and the uncovered tail is covered
// by idless capture rows after every real row. Post-#8751 reconciliation (#8778,
// review round 1 A#2/#3/#5 + B F1/F2):
//   • the flow msgid set (carriers excluded) must be an exact PREFIX of the host
//     ledger — converged messages echoed in order, nothing extra tolerated;
//   • the pending tail must be assistant messages, and the idless capture tail
//     (msgid="", rid non-null, after every real row) must cover EVERY pending
//     message by COUNT OF ASSISTANT-ROLE rows: a client tool-result row is
//     idless too (h_ demotion, egress-record.ts:882, role "tool") and must not
//     stand in for a missing reply capture (B F2 — native capture failure is
//     silent: handoff-response.ts:158 try/catch swallows, the fallback
//     recordEgressReply returns false for host sessions, so the only teeth are
//     here); multi-part replies only add rows, so the count direction is sound.
const nativeRecon = proxy ? null : (() => {
  const flowAll = dedup(flowI.filter((r) => !sysSentinel(r) && r.msgid !== "" && !isCarrierId(r.msgid)).map((r) => r.msgid));
  let firstDiv = -1;
  for (let i = 0; i < Math.max(ocIds.length, flowAll.length); i++) {
    if (ocIds[i] !== flowAll[i]) { firstDiv = i; break; }
  }
  const prefixOk = firstDiv < 0 || firstDiv === flowAll.length;
  const pending = prefixOk ? ocIds.slice(flowAll.length) : [];
  const typeOf = new Map(ocMsgs.map((r) => [r.id, r.type]));
  const pendingNonAsst = pending.filter((id) => typeOf.get(id) !== "assistant");
  const lastRealOpSeq = flowI.reduce((m, r) => (r.msgid !== "" && r.msgid != null && !sysSentinel(r) ? Math.max(m, r.op_seq) : m), 0);
  const captureTail = flowI.filter((r) => r.msgid === "" && !sysSentinel(r) && r.op_seq > lastRealOpSeq);
  const tailAsst = captureTail.filter((r) => coreRole(r) === "assistant");
  const captureTailOk = pending.length === 0 || (tailAsst.length >= pending.length && captureTail.every((r) => r.rid !== null && r.rid !== undefined));
  return { flowAll, firstDiv, prefixOk, pending, pendingNonAsst, lastRealOpSeq, captureTail, tailAsst, captureTailOk };
})();

// ---- R1: opencode.db <-> egress_flow msgid reconciliation -------------------
if (identity) {
  // WIRE-NATIVE identity (codexreview): codex's input[] element ids are lifted
  // by bili and ride VERBATIM into egress_flow.msgid (identity-codex.ts,
  // #8276/#8279; responsesWireIds default-on, rollout.ts — NOT pluginMode-
  // gated, so the pure-proxy codex lane lifts too). The premise is the
  // OPPOSITE of --proxy: host ids MUST ride. Fail conditions:
  //   - zero wire ids on any row (the lift never fired — a degraded turn, or
  //     an upstream whose request shape the lift cannot key),
  //   - ANY h_ content-hash msgid in the flow (the 2026-12-09 ruling: h_ is
  //     never recordable — writeFlowOps throws EgressIdentityFaultError, and
  //     the generation-time demotion records reply rows idless instead),
  //   - wire ids present but NONE in the known wire space (msg_/fco_ codex-
  //     self-minted, rs_/fc_ provider-echoed): a foreign id space means the
  //     lift carried something that is not codex's wire identity.
  // Idless rows are NOT failures here: reply rows are recorded idless by
  // design (#8514 generation-time capture, h_ demotion) with their citation
  // key in bytes (R5). Carriers (acp_summary_/acp_turn_sep_) are kernel-minted
  // and excluded like everywhere else.
  const nonSentinel = flowI.filter((r) => !sysSentinel(r));
  const isCarrier = (r) => typeof r.msgid === "string" && (r.msgid.startsWith("acp_summary_") || r.msgid.startsWith("acp_turn_sep_"));
  const wireRows = nonSentinel.filter((r) => typeof r.msgid === "string" && r.msgid !== "" && !/^h_/.test(r.msgid) && !isCarrier(r));
  const strictWire = wireRows.filter((r) => /^(msg_|fco_|rs_|fc_)[0-9A-Za-z]/.test(r.msgid));
  const degraded = nonSentinel.filter((r) => typeof r.msgid === "string" && /^h_/.test(r.msgid));
  const idless = nonSentinel.filter((r) => r.msgid === "").length;
  record(
    "R1 wire-native identity: lifted wire ids ride egress_flow.msgid (no h_ hash, no idless-only ledger)",
    nonSentinel.length > 0 && wireRows.length > 0 && strictWire.length > 0 && degraded.length === 0,
    `flowRows=${nonSentinel.length} wire=${wireRows.length} knownWire=${strictWire.length} idless=${idless} degraded(h_)=${degraded.length}${degraded.length ? " [" + fmtList(degraded.map((r) => `rid=${r.rid} msgid=${String(r.msgid).slice(0, 24)}`), degraded.length, ", ") + "]" : ""}${wireRows.length > 0 && strictWire.length === 0 ? " — wire ids present but NONE in the msg_/fco_/rs_/fc_ space: " + fmtList(wireRows.map((r) => String(r.msgid).slice(0, 24)), wireRows.length, ", ") : ""}`,
  );
  // R1b: reconcile the lifted ids against the codex rollout JSONL host store
  // (optional --rollout). Every wire msgid on the flow must be an item id the
  // host itself persisted — the lift may only carry ids that exist host-side.
  if (rolloutPath) {
    // Lenient id collection: every line's payload.id that is a string. The
    // line-TYPE filter would hard-code codex's record shape; payload.id is
    // the field the lift itself reads (identity-codex.ts keys on it), so any
    // record carrying an id counts toward the reconciliation. Exception:
    // session_meta — its payload.id is the THREAD UUID (the session id the
    // plane rows are keyed under), not an item id; counting it would also
    // defeat the no-ids vacuous detection below.
    let rollIds = null;
    try {
      rollIds = [];
      for (const line of fs.readFileSync(rolloutPath, "utf8").split("\n")) {
        if (!line.trim()) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o && o.type === "session_meta") continue;
        const id = o && o.payload && typeof o.payload.id === "string" ? o.payload.id : null;
        if (id) rollIds.push(id);
      }
    } catch { rollIds = null; }
    const wireMsgids = dedup(wireRows.map((r) => r.msgid));
    if (rollIds === null) {
      record("R1b rollout reconciliation (wire ids ⊆ rollout item ids)", false, `rollout unreadable: ${rolloutPath}`);
    } else if (!rollIds.length) {
      // vacuous with a loud note — the rollout parsed but carried no item ids
      // (shape drift): nothing to reconcile against. The lane design says
      // "reconcile ... if ids are available there"; absent ids, say so.
      record("R1b rollout reconciliation (wire ids ⊆ rollout item ids)", true,
        `VACUOUS — ${rolloutPath} carried no payload.id values (rollout shape drift?); host-side reconciliation skipped`);
    } else {
      const rollSet = new Set(rollIds);
      const missing = wireMsgids.filter((m) => !rollSet.has(m));
      record("R1b rollout reconciliation (wire ids ⊆ rollout item ids)", missing.length === 0,
        `wire=${wireMsgids.length} rolloutItems=${rollIds.length} missing=${missing.length}${missing.length ? " [" + fmtList(missing, missing.length, ", ") + "]" : ""}`);
    }
  }
} else if (proxy) {
  // PROXY identity discipline: the host carries no message identity, so the
  // plane must record every non-sentinel row idless (msgid '') — a real msgid
  // on any row means host identity leaked into the plane (self-minted h_
  // hashes are the classic form; the H6 invariant). Coverage is REPORTED,
  // not asserted equal: wire parts and tool rows do not map 1:1 onto host
  // messages, so only the leak direction is a hard failure.
  const nonSentinel = flowI.filter((r) => !sysSentinel(r));
  // Server-issued carriers are NOT host identity (isCarrierId, defined above):
  // counting either prefix as a leak would false-FAIL the moment an ordering
  // repair fires (run4 proxy rv4: rid=147 msgid=acp_turn_sep_1). Only a real
  // host msgid (e.g. a self-minted h_ hash) is a leak.
  const isCarrier = (r) => isCarrierId(r.msgid);
  const carriers = nonSentinel.filter(isCarrier);
  const leaked = nonSentinel.filter((r) => r.msgid !== "" && !isCarrier(r));
  record(
    "R1 proxy identity discipline: plane rows carry no host msgid ('' / carriers only)",
    leaked.length === 0 && nonSentinel.length > 0,
    `flowRows=${nonSentinel.length} hostMessages=${ocIds.length} idless=${nonSentinel.filter((r) => r.msgid === "").length} carriers=${carriers.length} leaked=${leaked.length}${leaked.length ? " [" + fmtList(leaked.map((r) => `rid=${r.rid} msgid=${String(r.msgid).slice(0, 24)}`), leaked.length, ", ") + "]" : ""}`,
  );
} else {
  // Post-#8804 ("row identity is the server rid") every flow row's msgid is ""
  // (buildEgressViewRows demotes h_/r<rid> roots to the empty sentinel), so the
  // original host-msgid prefix reconciliation is OBSOLETE: flowAll is empty by
  // construction and `pending` degenerates to the whole host ledger —
  // pendingNonAsst > 0 is NOT a regression. Row identity is validated by R4
  // (rid density), R5 (acp tag == m+rid, #8856), R2 (state==flow replay) and
  // R7 (no-U freeze). Keep only the identity-discipline teeth (a real host
  // msgid on any row is a leak) and record VACUOUS-with-loud-note (mirror R1b).
  const emptyRows = flowI.filter((r) => r.msgid === "").length;
  const carrierRows = flowI.filter((r) => isCarrierId(r.msgid)).length;
  const leakedHost = flowI.filter((r) => !sysSentinel(r) && r.msgid !== "" && !isCarrierId(r.msgid)).length;
  const ok = leakedHost === 0;
  record(
    "R1 host/egress ledger reconciliation (msgid prefix) — VACUOUS post-#8804; identity = rid (R4/R5/R2/R7)",
    ok,
    `VACUOUS — post-#8804 flow rows are idless by design: hostMessages=${ocIds.length} ''-rows=${emptyRows} carriers=${carrierRows} leakedHostMsgids=${leakedHost}. msgid-prefix recon skipped; identity validated by R4 (rid density) + R5 (tag==rid) + R2 (state replay) + R7 (no-U).`,
  );
}

// ---- R2: egress_flow <-> egress_state ---------------------------------------
{
  // Audit F1 (2026-12-16): the old no-fold special case compared ONLY rid
  // sets — a state-materialization bug (wrong pos, stale op_seq, msgid or
  // part_num diverging between flow and state) passed green. The replay
  // below handles dRows === 0 correctly (no D ops → pure I/U replay), so it
  // runs UNCONDITIONALLY: every state row is compared per-attribute against
  // a faithful applyOpsToState replay, folded or not.
  {
    // Faithful replay of applyOpsToState (src/storage/egress-state.ts): the
    // live view is a POS-ORDERED list. I splices after an anchor rid
    // (payload.after), D removes the POS span between two rid endpoints
    // (payload {start,end} — NOT a numeric rid range), U rewrites in place.
    // State rows must match (rid, msgid, part_num), the write clock (op_seq)
    // and the pos alignment.
    const safeJson = (s) => { try { return JSON.parse(s); } catch { return {}; } };
    const live = [];
    let corrupt = null;
    for (const r of flowRows) {
      const p = safeJson(r.payload);
      if (r.row_type === "I") {
        const entry = { rid: r.rid, msgid: r.msgid, part_num: r.part_num, op_seq: r.op_seq };
        if (p.after === null || p.after === undefined) { live.unshift(entry); continue; }
        const at = live.findIndex((x) => x.rid === p.after);
        if (at < 0) { corrupt = `I op ${r.op_seq}: anchor rid ${p.after} not live`; break; }
        live.splice(at + 1, 0, entry);
      } else if (r.row_type === "D") {
        const si = live.findIndex((x) => x.rid === p.start);
        const ei = live.findIndex((x) => x.rid === p.end);
        if (si < 0 || ei < 0) { corrupt = `D op ${r.op_seq}: endpoint rid ${si < 0 ? p.start : p.end} not live`; break; }
        if (si > ei) { corrupt = `D op ${r.op_seq}: range inverted (${p.start}..${p.end})`; break; }
        live.splice(si, ei - si + 1);
      } else if (r.row_type === "U") {
        const i = live.findIndex((x) => x.rid === r.rid);
        if (i < 0) { corrupt = `U op ${r.op_seq}: rid ${r.rid} not live`; break; }
        live[i] = { ...live[i], op_seq: r.op_seq };
      }
    }
    const stateByRid = new Map(stateRows.map((s) => [s.rid, s]));
    const mism = [];
    live.forEach((v, pos) => {
      const s = stateByRid.get(v.rid);
      // #9368: collect ALL mismatches (the old length<4 cap made the
      // mismatch= count under-report); the DISPLAY is capped instead.
      if (!s) { mism.push(`live rid ${v.rid} missing from state`); return; }
      if (s.msgid !== v.msgid) { mism.push(`rid ${v.rid} msgid ${s.msgid} != flow ${v.msgid}`); return; }
      if ((s.part_num ?? null) !== (v.part_num ?? null)) { mism.push(`rid ${v.rid} part_num mismatch`); return; }
      if (s.pos !== pos) { mism.push(`rid ${v.rid} pos ${s.pos} != replay ${pos}`); return; }
      if (s.op_seq !== v.op_seq) { mism.push(`rid ${v.rid} op_seq ${s.op_seq} != writing op ${v.op_seq}`); }
    });
    const extra = stateRows.filter((s) => !live.some((x) => x.rid === s.rid));
    record(
      "R2 egress_state == egress_flow replay (per-row rid+msgid+part_num+pos+op_seq, folded or not)",
      !corrupt && mism.length === 0 && extra.length === 0,
      corrupt || `D-rows=${dRows.length} live=${live.length} state=${stateRows.length} mismatch=${mism.length} extra=${extra.length}${mism.length ? ": " + fmtList(mism, mism.length, "; ") : ""}`,
    );
  }
}

// ---- R3: egress_block_flow <-> egress_block_state replay ---------------------
{
  const live = new Map(); // block_id -> { op_seq, flow_op_seq }
  const neverD = new Set();
  for (const r of blockFlow) {
    if (!r.block_id) continue;
    if (r.row_type === "I" || r.row_type === "U") live.set(r.block_id, { op_seq: r.op_seq, flow_op_seq: r.flow_op_seq });
    else if (r.row_type === "D") { live.delete(r.block_id); neverD.delete(r.block_id); }
    if (r.row_type !== "D") neverD.add(r.block_id);
  }
  const stateByBlock = new Map(blockState.map((r) => [r.block_id, r]));
  const orphans = [...stateByBlock.keys()].filter((b) => !blockFlow.some((r) => r.row_type === "I" && r.block_id === b));
  const missingLive = [...neverD].filter((b) => !stateByBlock.has(b));
  const clockSkew = [...stateByBlock.entries()].filter(([b, s]) => {
    const f = blockFlow.find((r) => r.block_id === b && r.op_seq === s.op_seq);
    return !f || f.flow_op_seq !== s.flow_op_seq;
  }).map(([b]) => b);
  const nBlocks = new Set(blockFlow.filter((r) => r.row_type === "I").map((r) => r.block_id)).size;
  record(
    "R3 egress_block_state == egress_block_flow replay (live set + dual clock)",
    orphans.length === 0 && missingLive.length === 0 && clockSkew.length === 0,
    `blocks=${nBlocks} state=${stateByBlock.size} live=${neverD.size} orphans=${orphans.length} missingLive=${missingLive.length} clockSkew=${clockSkew.length}${nBlocks === 0 ? " (no folds this session — vacuous)" : ""}`,
  );
}

// ---- R3b: block I coveredRanges join real flow rows (#9120 shape) ----------
// Audit F8 (2026-12-16): R3 replays block state against block flow but never
// checked the block COORDS against the message flow — a fold booking a block
// whose coverage references nonexistent rids passed green. #9120: the coord
// IS the coverage proof — `coveredRanges`, multiple {start,end} rid intervals
// per I row; an unproven fold carries [] (well-formed, nothing to join).
// Mirrors the native lane's check (scripts/gate/egress-db-assert.mjs, "block
// I rows: coveredRanges well-formed and join real flow rids").
{
  const ridSet = new Set(flowRows.map((x) => x.rid).filter((x) => x !== null && x !== undefined));
  let checked = 0;
  const bad = [];
  for (const r of blockFlow) {
    if (r.row_type !== "I" || r.block_id === "b0") continue;
    let p;
    try { p = JSON.parse(r.payload); } catch { bad.push(`${r.block_id}:payload-not-json`); continue; }
    if (!Array.isArray(p.coveredRanges)) { bad.push(`${r.block_id}:coveredRanges-missing`); continue; }
    let blockBad = false;
    for (const iv of p.coveredRanges) {
      if (typeof iv?.start !== "number" || typeof iv?.end !== "number"
          || iv.start <= 0 || iv.end < iv.start) {
        bad.push(`${r.block_id}:range ${iv?.start}/${iv?.end}`);
        blockBad = true;
        break;
      }
      for (let rid = iv.start; rid <= iv.end; rid++) {
        if (!ridSet.has(rid)) { bad.push(`${r.block_id}:rid ${rid} not in flow`); blockBad = true; break; }
      }
      if (blockBad) break;
    }
    if (!blockBad) checked++;
  }
  record(
    "R3b block I coveredRanges join real flow rids (#9120 shape)",
    bad.length === 0,
    bad.length === 0 ? `checked ${checked} block I row(s)${checked === 0 ? " (no folds this session — vacuous)" : ""}` : fmtList(bad, bad.length, " ; "),
  );
}

// ---- R4: autoincrement ids dense, no holes -----------------------------------
{
  const rids = [...new Set(flowRows.map((r) => r.rid).filter((x) => x !== null && x !== undefined))].sort((a, b) => a - b);
  // Audit F11 (2026-12-16): the set-based density check below dedupes, so two
  // I rows SHARING a rid (a materialization bug — rids are one-shot message
  // numbers) collapsed to one and passed. Count I-row rid duplicates
  // explicitly; U rows legitimately reuse their target's rid (native system
  // U), D rows carry null — only I rows are checked here.
  const iRids = flowI.map((r) => r.rid).filter((x) => x !== null && x !== undefined);
  const dupRids = [...new Set(iRids.filter((x, i) => iRids.indexOf(x) !== i))];
  const holes = [];
  let holesTotal = 0;
  for (let i = 0; i < rids.length; i++) {
    if (rids[i] !== i) { holesTotal++; if (holes.length < DETAIL_CAP) holes.push(`expected ${i} got ${rids[i]}`); }
  }
  const ridOk = rids.length > 0 && rids[0] === 0 && holes.length === 0 && dupRids.length === 0;
  let opGap = -1;
  flowRows.forEach((r, i) => { if (i > 0 && r.op_seq !== flowRows[i - 1].op_seq + 1 && opGap < 0) opGap = r.op_seq; });
  const opOk = flowRows.length > 0 && flowRows[0].op_seq === 1 && opGap < 0;
  record(
    "R4 autoincrement ids dense (flow rids from 0, op_seq from 1, no holes, no duplicate I rids)",
    ridOk && opOk,
    `rows=${flowRows.length} rids=${rids.length} range=[${rids[0] ?? "-"}..${rids[rids.length - 1] ?? "-"}]${holesTotal ? " holes: " + fmtList(holes, holesTotal, ", ") : ""}${dupRids.length ? ` DUPLICATE I rids: ${fmtList(dupRids, dupRids.length, ",")}` : ""}${opGap >= 0 ? ` op_seq gap before ${opGap}` : ""}${flowRows.length === 0 ? " — NOTHING RECORDED" : ""}`,
  );
}

// ---- R5: every real flow message carries its acp tag == m+rid ----------------
if (proxy || identity) {
  // PROXY/IDENTITY mode: the lane is never armed — no acp ref tags are stamped
  // into the recorded bytes (that is the armed plugin render). The invariant is
  // the CITATION-SPACE KEY instead: an idless row is keyed for cold-restart
  // citations by the core `id` inside its bytes
  // (src/storage/egress-block.ts:358-373); a row without one silently drops
  // out of the citation space on restart. The wire-native lane shares the
  // premise: its REPLY rows are idless exactly like the proxy lane's (the lift
  // carries REQUEST ids; server replies are not host-minted).
  const idlessRows = flowI.filter((r) => !sysSentinel(r) && r.msgid === "");
  // #9368: keep the FULL unkeyed count (the old length<6 collection cap made
  // unkeyed= under-report); the displayed list is capped instead.
  let unkeyedTotal = 0;
  const unkeyed = [];
  for (const r of idlessRows) {
    const j = bytesJson(r.bytes);
    const id = j ? j.id : undefined;
    if (typeof id !== "string" || id.length === 0) { unkeyedTotal++; if (unkeyed.length < DETAIL_CAP) unkeyed.push(`rid=${r.rid}`); }
  }
  record(
    `R5 every idless flow row carries its core id in bytes (citation-space key, ${mode})`,
    idlessRows.length > 0 && unkeyedTotal === 0,
    `checked=${idlessRows.length} unkeyed=${unkeyedTotal}${unkeyedTotal ? " [" + fmtList(unkeyed, unkeyedTotal, ", ") + "]" : ""}`,
  );
} else {
  const bytesText = (b) => {
    const s = b instanceof Uint8Array ? Buffer.from(b).toString("utf8") : String(b ?? "");
    if (s.startsWith("{")) {
      try { const j = JSON.parse(s); if (typeof j.text === "string") return j.text; } catch {}
    }
    return s;
  };
  // #8856 F3: anchor at ^ so the gate checks the LEADING tag — the same
  // invariant the runtime assertion enforces (LEADING_ACP_TAG_RE is ^-anchored).
  // An unanchored match would accept a foreign tag anywhere in the row and call
  // it "leading", weaker than the invariant it claims to verify.
  const tagRe = /^<acp\b[^>]*>\s*([^<]*?)\s*<\/acp>/;
  // Post-#8804 the msgid column is "" for every row, so the old `msgid !== ""`
  // filter selected NOTHING (R5 was vacuous, checked=0). #8856 mints the acp
  // citation tag from the ACTUAL rid at record time (stampCitationsOnOps), so
  // the real invariant: every row #8856 STAMPS carries a leading tag whose ref
  // === m+pad5(rid). Stamped types = text / tool-result / reasoning. tool-call
  // rows are intentionally UNTAGGED (their text IS the function_call wire args
  // — tagging would corrupt the model's tool call); carriers/separators and the
  // system sentinel are excluded. Validate exactly the stamped set.
  const STAMPED_TYPES = new Set(["text", "tool-result", "reasoning"]);
  const realRows = flowI.filter((r) => {
    if (sysSentinel(r)) return false;
    if ((r.rid ?? -1) < 1) return false;
    if (isCarrierId(r.msgid)) return false;
    const j = bytesJson(r.bytes);
    return !!j && STAMPED_TYPES.has(typeof j.contentType === "string" ? j.contentType : "");
  });
  // #9368: full totals via separate counters; displayed lists capped at DETAIL_CAP.
  let missingTotal = 0, mismatchedTotal = 0;
  const missing = [];
  const mismatched = [];
  for (const r of realRows) {
    const m = tagRe.exec(bytesText(r.bytes));
    if (!m) { missingTotal++; if (missing.length < DETAIL_CAP) missing.push(`rid=${r.rid}`); continue; }
    if (m[1] !== pad5(r.rid)) { mismatchedTotal++; if (mismatched.length < DETAIL_CAP) mismatched.push(`rid=${r.rid} tag=${m[1]}`); }
  }
  record(
    "R5 every stamped flow row carries acp tag == m+rid (pad5)",
    realRows.length > 0 && missingTotal === 0 && mismatchedTotal === 0,
    `checked=${realRows.length} missingTag=${missingTotal}${missingTotal ? " [" + fmtList(missing, missingTotal, ",") + "]" : ""} wrongTag=${mismatchedTotal}${mismatchedTotal ? " [" + fmtList(mismatched, mismatchedTotal, ",") + "]" : ""}`,
  );
}

// ---- R6: final-turn reply write timing ---------------------------------------
if (proxy || identity) {
  // PROXY/IDENTITY mode: the last recorded ASSISTANT row (role from its core
  // bytes) must carry a server-issued rid; per-turn intermediates are checked
  // live by the lane's proxy branch. Replies land idless (msgid '') — server
  // replies are never host-minted — but by different paths: proxy records via
  // recordEgressReply (egress-lane-io.ts:795); identity's ledger already
  // carries host msgids (the codex lift rides REQUEST rows), so
  // recordEgressReply's ledgerIsHost guard (egress-lane-io.ts:830-832) skips
  // and the generation-time orphan capture records it instead
  // (handoff-response.ts:158, runs for EVERY mode since #8751).
  const asstRows = flowI.filter((r) => !sysSentinel(r) && coreRole(r) === "assistant");
  const last = asstRows.length ? asstRows[asstRows.length - 1] : null;
  const hostAsst = ocMsgs.filter((r) => r.type === "assistant").length;
  const ridOk = Boolean(last) && last.rid !== null && last.rid !== undefined;
  record(
    `R6 last assistant reply in egress_flow with rid (idless, ${mode})`,
    ridOk,
    last
      ? (ridOk
        ? `reply at rid=${last.rid} (op_seq ${last.op_seq}); flow assistant rows=${asstRows.length} host assistant messages=${hostAsst}`
        : `last assistant row (op_seq ${last.op_seq}) in flow but rid is NULL`)
      : `NO assistant row in egress_flow (host assistant messages=${hostAsst}) — replies are not being recorded`,
  );
} else {
  // Post-#8804 ("row identity is the server rid") flow rows are idless, so the
  // host-msgid lookup can never match and the tailTethered heuristic degenerates.
  // Identity = rid: the last recorded ASSISTANT row (role from the core bytes)
  // must carry a server-issued rid. Mirrors the proxy branch above.
  const asstRows = flowI.filter((r) => !sysSentinel(r) && coreRole(r) === "assistant");
  const last = asstRows.length ? asstRows[asstRows.length - 1] : null;
  const hostAsst = ocMsgs.filter((r) => r.type === "assistant").length;
  const ridOk = Boolean(last) && last.rid !== null && last.rid !== undefined;
  record(
    "R6 last assistant reply in egress_flow with rid (idless, native)",
    ridOk,
    last
      ? (ridOk
        ? `reply at rid=${last.rid} (op_seq ${last.op_seq}); flow assistant rows=${asstRows.length} host assistant messages=${hostAsst}`
        : `last assistant row (op_seq ${last.op_seq}) in flow but rid is NULL`)
      : `NO assistant row in egress_flow (host assistant messages=${hostAsst}) — replies are not being recorded`,
  );
}

// ---- R7: the no-U contract (2026-12-16 owner ruling) --------------------------
{
  // A U row in egress_flow means accepted bytes changed after the fact. The
  // product forbids it on every turn (applyEgressFreeze runs on armed AND
  // record-only turns; the record-only U drop strips stray U ops before any
  // write), so a U here is either a kernel regression or — historically — the
  // generation/echo shape drift the pre-fix record-only diff recorded.
  // PROXY: zero U of any kind (the review workload never refreshes the
  // standing prompt; even the system cache-anchor U is an error). NATIVE:
  // non-system U hard-fails (the armed invariant's contract, table-side);
  // system U is the designed cache-anchor exception — reported, not failed.
  const uRowsAll = flowRows.filter((r) => r.row_type === "U");
  const uSystem = uRowsAll.filter(sysSentinel);
  const uNonSystem = uRowsAll.filter((r) => !sysSentinel(r));
  const uDetail = (rows) => fmtList(rows.map((r) => `op_seq=${r.op_seq} rid=${r.rid} msgid=${String(r.msgid).slice(0, 16)}`), rows.length, ", ");
  if (proxy || identity) {
    const parts = [];
    if (uNonSystem.length) parts.push(`non-system [${uDetail(uNonSystem)}] — generation/echo drift leaked into the op log`);
    if (uSystem.length) parts.push(`system [${uDetail(uSystem)}] — standing prompt refreshed mid-run: workload precondition violated (a system-U is the product's designed cache-anchor exception, but the proxy review workload must never refresh it — gate-strict red by the 2026-12-16 ruling, not a drift bug)`);
    record(
      "R7 zero U rows in egress_flow (record-only: accepted rows frozen, drift never recorded; the workload must also never refresh the standing prompt)",
      uRowsAll.length === 0,
      `U rows=${uRowsAll.length} (system=${uSystem.length} non-system=${uNonSystem.length})${parts.length ? ` — ${parts.join("; ")}` : ""}`,
    );
  } else {
    record(
      "R7 no non-system U rows in egress_flow (armed invariant: accepted rows frozen)",
      uNonSystem.length === 0,
      `U rows=${uRowsAll.length} non-system=${uNonSystem.length} system=${uSystem.length}${uNonSystem.length ? ` [${uDetail(uNonSystem)}]` : ""}${uSystem.length ? ` (system U reported: cache-anchor refresh is the designed exception — ${uSystem.length} row(s))` : ""}`,
    );
  }
}

// ---- R8 (PROXY only): record-only non-plugin premise at the WIRE level ------
// Audit F9 (2026-12-16): the native lane asserts plugin identity headers in
// egress_debug (plugin-lanes.mjs "egress_debug evidence block"); the proxy
// lane's premise is its NEGATIVE — the door forwarded and recorded the
// requests (egress_debug rows exist; the table is plane-gated, src/storage/
// schema.ts), and NO recorded inbound request carried a plugin envelope or
// identity header. R1 covers the flow side (no msgid leaks); this covers the
// wire side — a host that secretly loaded the plugin (or leaked a carrier
// header) fails here even when the flow rows look clean.
if (proxy || identity) {
  let debugRows = null;
  try { debugRows = bili.prepare("SELECT url, status, inc_headers FROM egress_debug WHERE session_id = ?").all(sess); } catch { debugRows = null; }
  const pluginHeaderRe = /x-bili-plugin|x-bili-env|x-bili-msg-ids/i;
  const leakedHeaders = debugRows ? debugRows.filter((r) => pluginHeaderRe.test(r.inc_headers ?? "")) : [];
  record(
    "R8 egress_debug evidence + no plugin headers on the wire (record-only premise)",
    Boolean(debugRows) && debugRows.length > 0 && leakedHeaders.length === 0,
    debugRows === null
      ? "egress_debug table missing — plane OFF? (the table is created only when egressPlane is on)"
      : `debug rows=${debugRows.length}${leakedHeaders.length ? ` — PLUGIN HEADERS LEAKED on ${leakedHeaders.length} row(s): ${fmtList(leakedHeaders.map((r) => String(r.url).slice(0, 60)), leakedHeaders.length, " | ")}` : " — no x-bili-plugin/x-bili-env/x-bili-msg-ids header on any recorded request"}`,
  );
}

if (oc) oc.close();
bili.close();
const fails = results.filter((r) => !r.ok).length;
console.log(`# ${fails === 0 ? "ALL PASS" : `${fails}/${results.length} FAILED`} (${results.length} assertions)`);
if (jsonOut) {
  try {
    fs.writeFileSync(jsonOut, JSON.stringify({ session: sess, ocDb: ocPath, biliDb: biliPath, mode, rollout: rolloutPath, results }, null, 2));
    console.log(`# json written: ${jsonOut}`);
  } catch (e) { console.log(`# json write failed: ${e}`); }
}
process.exit(fails === 0 ? 0 : 1);