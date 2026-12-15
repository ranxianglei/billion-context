#!/usr/bin/env node
// ---------------------------------------------------------------------------
// review-db-assert.mjs — review-marathon ledger reconciliation verdict.
//
// The review marathon (plugin-lanes.mjs runReviewLane) drives a real
// multi-turn code-review session on opencode2 (target: PR #8728) and
// reconciles the HOST's own message store against bili's egress op-log plane:
//
//   R1  opencode.db messages <-> egress_flow msgids: deduped (first
//       occurrence), count AND order strictly equal. The system sentinel
//       (msgid='egress-system') is excluded from the flow side; '' /
//       acp_summary_* rows are KEPT (they are divergences) but reported
//       separately, with a secondary "real messages only" comparison.
//   R2  egress_flow <-> egress_state: no fold (zero D rows) -> equal row
//       counts and equal rid sets; with folds -> faithful applyOpsToState
//       replay (I splices after payload.after, D removes the pos span
//       payload.{start,end}, U rewrites the write clock) compared row-for-
//       row against egress_state (rid, msgid, part_num, pos, op_seq).
//   R3  egress_block_flow <-> egress_block_state replay (live-set + dual
//       clock; passes vacuously with a note when the session never folded).
//   R4  no holes in the autoincrement ids: flow rids dense from 0, flow
//       op_seq dense from 1, and the plane actually recorded rows.
//   R5  every real flow message carries its acp tag: bytes text contains
//       <acp ...>m<rid padded to 5></acp> (kernel ref derivation,
//       src/storage/egress-block.ts:375). Measured as-is — the owner
//       expects gaps today; the check reports which rids lack a tag.
//   R6  reply-write timing (final turn): the LAST opencode assistant message
//       is already in egress_flow with a rid assigned after the server
//       responded (owner spec: flow must write the reply before the client's
//       next request; per-turn intermediates are checked live by the lane).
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
//
//   node review-db-assert.mjs --oc-db <opencode.db> --bili-db <index.db>
//                             --session <ses_...> [--proxy] [--json <out>]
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

if (!ocPath || !fs.existsSync(ocPath)) { console.error(`SKIP oc-db absent — ${ocPath || "<no path>"}`); process.exit(2); }
if (!biliPath || !fs.existsSync(biliPath)) { console.error(`SKIP bili-db absent — ${biliPath || "<no path>"}`); process.exit(2); }
if (!sess) { console.error("FAIL session — --session <ses_...> is required"); process.exit(1); }

const openRo = (p) => new DatabaseSync(`file:${p}?mode=ro`, { readOnly: true });
const oc = openRo(ocPath);
const bili = openRo(biliPath);

const results = [];
const record = (name, ok, note) => {
  results.push({ name, ok, note: String(note).slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${note ? ` — ${String(note).slice(0, 300)}` : ""}`);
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

// ---- host message store -----------------------------------------------------
const ocMsgs = oc.prepare(
  "SELECT id, type, seq FROM session_message WHERE session_id = ? AND type IN ('user','assistant') ORDER BY seq ASC",
).all(sess);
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
const sysSentinel = (r) => r.msgid === "egress-system";

// ---- R1: opencode.db <-> egress_flow msgid reconciliation -------------------
if (proxy) {
  // PROXY identity discipline: the host carries no message identity, so the
  // plane must record every non-sentinel row idless (msgid '') — a real msgid
  // on any row means host identity leaked into the plane (self-minted h_
  // hashes are the classic form; the H6 invariant). Coverage is REPORTED,
  // not asserted equal: wire parts and tool rows do not map 1:1 onto host
  // messages, so only the leak direction is a hard failure.
  const nonSentinel = flowI.filter((r) => !sysSentinel(r));
  // Server-issued carriers are NOT host identity: the fold's acp_summary_<blockId>
  // summary carrier AND the Responses ordering repair's acp_turn_sep_<n> separator
  // (turn-separator.ts, #2627) are both minted by the kernel, never carried by the
  // idless proxy host. Counting either as a leak would false-FAIL the moment an
  // ordering repair fires (run4 proxy rv4: rid=147 msgid=acp_turn_sep_1). Only a
  // real host msgid (e.g. a self-minted h_ hash) is a leak.
  const isCarrier = (r) => typeof r.msgid === "string" && (r.msgid.startsWith("acp_summary_") || r.msgid.startsWith("acp_turn_sep_"));
  const carriers = nonSentinel.filter(isCarrier);
  const leaked = nonSentinel.filter((r) => r.msgid !== "" && !isCarrier(r));
  record(
    "R1 proxy identity discipline: plane rows carry no host msgid ('' / carriers only)",
    leaked.length === 0 && nonSentinel.length > 0,
    `flowRows=${nonSentinel.length} hostMessages=${ocIds.length} idless=${nonSentinel.filter((r) => r.msgid === "").length} carriers=${carriers.length} leaked=${leaked.length}${leaked.length ? " [" + leaked.slice(0, 4).map((r) => `rid=${r.rid} msgid=${String(r.msgid).slice(0, 24)}`).join(", ") + "]" : ""}`,
  );
} else {
  const flowAll = dedup(flowI.filter((r) => !sysSentinel(r)).map((r) => r.msgid));
  const emptyRows = flowI.filter((r) => r.msgid === "").length;
  const carrierRows = flowI.filter((r) => typeof r.msgid === "string" && r.msgid.startsWith("acp_summary_")).length;
  let firstDiv = -1;
  for (let i = 0; i < Math.max(ocIds.length, flowAll.length); i++) {
    if (ocIds[i] !== flowAll[i]) { firstDiv = i; break; }
  }
  const ok = ocIds.length === flowAll.length && firstDiv < 0;
  // secondary: drop placeholder/carrier rows (they are not host messages)
  const flowReal = dedup(flowI
    .filter((r) => !sysSentinel(r) && r.msgid !== "" && !String(r.msgid).startsWith("acp_summary_"))
    .map((r) => r.msgid));
  const realOk = flowReal.length === ocIds.length && flowReal.every((x, i) => x === ocIds[i]);
  const divNote = firstDiv < 0 ? "" : ` first divergence at position ${firstDiv}: opencode=${ocIds[firstDiv] ?? "(end)"} flow=${flowAll[firstDiv] ?? "(end)"}`;
  record(
    "R1 opencode.db messages == egress_flow msgids (deduped, count + order strict)",
    ok,
    `opencode=${ocIds.length} flow=${flowAll.length} (''-rows=${emptyRows} carriers=${carrierRows})${divNote} | real-messages-only comparison: ${realOk ? "MATCH" : "DIVERGE"} (flowReal=${flowReal.length})`,
  );
}

// ---- R2: egress_flow <-> egress_state ---------------------------------------
{
  if (dRows.length === 0) {
    const flowRids = flowI.map((r) => r.rid).sort((a, b) => a - b);
    const stateRids = stateRows.map((r) => r.rid).sort((a, b) => a - b);
    const same = flowRids.length === stateRids.length && flowRids.every((x, i) => x === stateRids[i]);
    record(
      "R2 egress_state count == egress_flow I count (no-fold session)",
      same,
      `flowI=${flowI.length} state=${stateRids.length}${same ? "" : ` rid sets differ: flow=[${flowRids.slice(0, 8).join(",")}] state=[${stateRids.slice(0, 8).join(",")}]`}`,
    );
  } else {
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
      if (!s) { if (mism.length < 4) mism.push(`live rid ${v.rid} missing from state`); return; }
      if (s.msgid !== v.msgid) { if (mism.length < 4) mism.push(`rid ${v.rid} msgid ${s.msgid} != flow ${v.msgid}`); return; }
      if ((s.part_num ?? null) !== (v.part_num ?? null)) { if (mism.length < 4) mism.push(`rid ${v.rid} part_num mismatch`); return; }
      if (s.pos !== pos) { if (mism.length < 4) mism.push(`rid ${v.rid} pos ${s.pos} != replay ${pos}`); return; }
      if (s.op_seq !== v.op_seq) { if (mism.length < 4) mism.push(`rid ${v.rid} op_seq ${s.op_seq} != writing op ${v.op_seq}`); }
    });
    const extra = stateRows.filter((s) => !live.some((x) => x.rid === s.rid));
    record(
      "R2 egress_state == egress_flow replay (folded session)",
      !corrupt && mism.length === 0 && extra.length === 0,
      corrupt || `D-rows=${dRows.length} live=${live.length} state=${stateRows.length} mismatch=${mism.length} extra=${extra.length}${mism.length ? ": " + mism.join("; ") : ""}`,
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

// ---- R4: autoincrement ids dense, no holes -----------------------------------
{
  const rids = [...new Set(flowRows.map((r) => r.rid).filter((x) => x !== null && x !== undefined))].sort((a, b) => a - b);
  const holes = [];
  for (let i = 0; i < rids.length; i++) {
    if (rids[i] !== i) { holes.push(`expected ${i} got ${rids[i]}`); if (holes.length > 3) break; }
  }
  const ridOk = rids.length > 0 && rids[0] === 0 && holes.length === 0;
  let opGap = -1;
  flowRows.forEach((r, i) => { if (i > 0 && r.op_seq !== flowRows[i - 1].op_seq + 1 && opGap < 0) opGap = r.op_seq; });
  const opOk = flowRows.length > 0 && flowRows[0].op_seq === 1 && opGap < 0;
  record(
    "R4 autoincrement ids dense (flow rids from 0, op_seq from 1, no holes)",
    ridOk && opOk,
    `rows=${flowRows.length} rids=${rids.length} range=[${rids[0] ?? "-"}..${rids[rids.length - 1] ?? "-"}]${holes.length ? " holes: " + holes.join(", ") : ""}${opGap >= 0 ? ` op_seq gap before ${opGap}` : ""}${flowRows.length === 0 ? " — NOTHING RECORDED" : ""}`,
  );
}

// ---- R5: every real flow message carries its acp tag == m+rid ----------------
if (proxy) {
  // PROXY mode: the lane is never armed — no acp ref tags are stamped into
  // the recorded bytes (that is the armed plugin render). The proxy
  // invariant is the CITATION-SPACE KEY instead: an idless row is keyed for
  // cold-restart citations by the core `id` inside its bytes
  // (src/storage/egress-block.ts:358-373); a row without one silently drops
  // out of the citation space on restart.
  const idlessRows = flowI.filter((r) => !sysSentinel(r) && r.msgid === "");
  const unkeyed = [];
  for (const r of idlessRows) {
    const j = bytesJson(r.bytes);
    const id = j ? j.id : undefined;
    if (typeof id !== "string" || id.length === 0) { if (unkeyed.length < 6) unkeyed.push(`rid=${r.rid}`); }
  }
  record(
    "R5 every idless flow row carries its core id in bytes (citation-space key, proxy)",
    idlessRows.length > 0 && unkeyed.length === 0,
    `checked=${idlessRows.length} unkeyed=${unkeyed.length}${unkeyed.length ? " [" + unkeyed.join(", ") + "]" : ""}`,
  );
} else {
  const bytesText = (b) => {
    const s = b instanceof Uint8Array ? Buffer.from(b).toString("utf8") : String(b ?? "");
    if (s.startsWith("{")) {
      try { const j = JSON.parse(s); if (typeof j.text === "string") return j.text; } catch {}
    }
    return s;
  };
  const tagRe = /<acp\b[^>]*>\s*([^<]*?)\s*<\/acp>/;
  const realRows = flowI.filter((r) => !sysSentinel(r) && r.msgid !== "");
  const missing = [];
  const mismatched = [];
  for (const r of realRows) {
    const m = tagRe.exec(bytesText(r.bytes));
    if (!m) { if (missing.length < 6) missing.push(`rid=${r.rid}`); continue; }
    if (m[1] !== pad5(r.rid)) { if (mismatched.length < 6) mismatched.push(`rid=${r.rid} tag=${m[1]}`); }
  }
  record(
    "R5 every real flow message carries acp tag == m+rid (pad5)",
    missing.length === 0 && mismatched.length === 0,
    `checked=${realRows.length} missingTag=${missing.length}${missing.length ? " [" + missing.join(",") + "]" : ""} wrongTag=${mismatched.length}${mismatched.length ? " [" + mismatched.join(",") + "]" : ""}`,
  );
}

// ---- R6: final-turn reply write timing ---------------------------------------
if (proxy) {
  // PROXY mode: replies are recorded idless (msgid '') by recordEgressReply
  // (src/server/egress-lane-io.ts:733) — the host's own msgid never reaches
  // the plane. The last recorded ASSISTANT row (role from its core bytes)
  // must carry a server-issued rid; per-turn intermediates are checked live
  // by the lane's proxy branch.
  const asstRows = flowI.filter((r) => !sysSentinel(r) && coreRole(r) === "assistant");
  const last = asstRows.length ? asstRows[asstRows.length - 1] : null;
  const hostAsst = ocMsgs.filter((r) => r.type === "assistant").length;
  const ridOk = Boolean(last) && last.rid !== null && last.rid !== undefined;
  record(
    "R6 last assistant reply in egress_flow with rid (idless, proxy)",
    ridOk,
    last
      ? (ridOk
        ? `reply at rid=${last.rid} (op_seq ${last.op_seq}); flow assistant rows=${asstRows.length} host assistant messages=${hostAsst}`
        : `last assistant row (op_seq ${last.op_seq}) in flow but rid is NULL`)
      : `NO assistant row in egress_flow (host assistant messages=${hostAsst}) — replies are not being recorded`,
  );
} else {
  const asst = ocMsgs.filter((r) => r.type === "assistant");
  const last = asst.length ? asst[asst.length - 1] : null;
  if (!last) {
    record("R6 last opencode assistant reply in egress_flow with rid (final turn)", false, "no assistant messages in opencode.db for this session");
  } else {
    const row = flowI.find((r) => r.msgid === last.id);
    const ridOk = Boolean(row) && row.rid !== null && row.rid !== undefined;
    record(
      "R6 last opencode assistant reply in egress_flow with rid (final turn)",
      ridOk,
      row
        ? (ridOk ? `reply ${last.id} at rid=${row.rid}` : `reply ${last.id} in flow but rid is NULL`)
        : `reply ${last.id} (seq ${last.seq}) NOT in egress_flow after the final server response`,
    );
  }
}

oc.close();
bili.close();
const fails = results.filter((r) => !r.ok).length;
console.log(`# ${fails === 0 ? "ALL PASS" : `${fails}/${results.length} FAILED`} (${results.length} assertions)`);
if (jsonOut) {
  try {
    fs.writeFileSync(jsonOut, JSON.stringify({ session: sess, ocDb: ocPath, biliDb: biliPath, results }, null, 2));
    console.log(`# json written: ${jsonOut}`);
  } catch (e) { console.log(`# json write failed: ${e}`); }
}
process.exit(fails === 0 ? 0 : 1);