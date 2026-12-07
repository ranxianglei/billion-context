#!/usr/bin/env node
// ---------------------------------------------------------------------------
// egress-db-assert.mjs — the lane-P fold-marathon database verdict.
//
// Opens a gate lane's index.db READ-ONLY and verifies the egress op-log
// plane row-for-row after a session folded >= N times (the pi fold
// marathon). This is the DB-side half of the marathon: the turns prove
// "folds actually fired", this script proves "the plane recorded them
// correctly" — the exact failure class of #8098 (block rows carrying
// 0/0 start/end seqs that could never join the flow) and #8152 (a fold
// that could not be booked, bricking the session).
//
//   node egress-db-assert.mjs <index.db> [--min-folds 5] [--session <id>]
//
// exit 0 = all PASS · 1 = at least one FAIL · 2 = egress plane absent
// (the gate's bili.json did not turn the plane on — nothing to assert;
// the gate records this as a skip, not a failure).
//
// Tables asserted (all session-scoped, schema in src/storage/schema.ts):
//   egress_flow        I/D/U message op-log, op_seq dense per session
//   egress_state       materialized live message view (PK session_id, rid)
//   egress_block_flow  fold-block lifecycle log (append-only, dual clock)
//   egress_block_state materialized live block view (PK session_id, block_id)
//   egress_usage       S samples / F fold events / M restart marks
// ---------------------------------------------------------------------------
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";

const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};
const dbPath = argv.find((a) => !a.startsWith("--"));
const MIN_FOLDS = Number(argOf("--min-folds", "5"));
const WANT_SESSION = argOf("--session", null);

if (!dbPath || !fs.existsSync(dbPath)) {
  console.error(`FAIL db — ${dbPath || "<no path>"} does not exist`);
  process.exit(1);
}
const db = new DatabaseSync(`file:${dbPath}?mode=ro`, { readOnly: true });

let sess = null;
try {
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
  );
  const PLANE = ["egress_flow", "egress_state", "egress_block_flow", "egress_block_state", "egress_usage"];
  const missing = PLANE.filter((t) => !tables.has(t));
  if (missing.length > 0) {
    console.log(`SKIP egress plane not present in ${dbPath} (missing: ${missing.join(", ")}) — plane was off for this run; nothing to assert`);
    process.exit(2);
  }

  if (WANT_SESSION) {
    sess = WANT_SESSION;
  } else {
    // The lane's busiest egress session = the marathon session (warmup
    // sessions, if any, carry a handful of rows at most).
    const r = db
      .prepare("SELECT session_id, COUNT(*) c FROM egress_flow GROUP BY session_id ORDER BY c DESC LIMIT 1")
      .get();
    if (!r) {
      console.log("FAIL session — egress_flow is empty (no egress-on session recorded)");
      process.exit(1);
    }
    sess = r.session_id;
  }
  console.log(`# egress DB assertions — session ${sess} (min folds ${MIN_FOLDS})`);
} finally {
  // (db stays open; closed at the end)
}

const results = [];
const record = (name, ok, note) => {
  results.push({ name, ok, note: String(note).slice(0, 220) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${note ? ` — ${String(note).slice(0, 220)}` : ""}`);
};

const flowRows = db.prepare("SELECT * FROM egress_flow WHERE session_id = ? ORDER BY op_seq ASC").all(sess);
const stateRows = db.prepare("SELECT * FROM egress_state WHERE session_id = ? ORDER BY rid ASC").all(sess);
const blockFlow = db.prepare("SELECT * FROM egress_block_flow WHERE session_id = ? ORDER BY op_seq ASC").all(sess);
const blockState = db.prepare("SELECT * FROM egress_block_state WHERE session_id = ?").all(sess);
const usageRows = db.prepare("SELECT * FROM egress_usage WHERE session_id = ? ORDER BY op_seq ASC").all(sess);

// ---- fold count ----------------------------------------------------------
const fRows = usageRows.filter((r) => r.row_type === "F");
const bornBlocks = blockFlow.filter((r) => r.row_type === "I");
record(
  `fold count >= ${MIN_FOLDS} (usage F rows / block I rows)`,
  fRows.length >= MIN_FOLDS && bornBlocks.length >= MIN_FOLDS,
  `F=${fRows.length} I-blocks=${bornBlocks.length}`,
);

// ---- block plane: flow replay == materialized state -----------------------
{
  const live = new Map(); // block_id -> { op_seq, flow_op_seq }
  const neverD = new Set();
  for (const r of blockFlow) {
    if (!r.block_id) continue;
    if (r.row_type === "I") live.set(r.block_id, { op_seq: r.op_seq, flow_op_seq: r.flow_op_seq });
    else if (r.row_type === "U") live.set(r.block_id, { op_seq: r.op_seq, flow_op_seq: r.flow_op_seq });
    else if (r.row_type === "D") {
      live.delete(r.block_id);
      neverD.delete(r.block_id);
    }
    if (r.row_type !== "D") neverD.add(r.block_id);
  }
  const stateByBlock = new Map(blockState.map((r) => [r.block_id, r]));
  const orphans = [...stateByBlock.keys()].filter((b) => !bornBlocks.some((r) => r.block_id === b));
  const missingLive = [...neverD].filter((b) => !stateByBlock.has(b));
  const clockSkew = [...stateByBlock.entries()]
    .filter(([b, s]) => {
      const f = blockFlow.find((r) => r.block_id === b && r.op_seq === s.op_seq);
      return !f || f.flow_op_seq !== s.flow_op_seq;
    })
    .map(([b]) => b);
  record(
    "egress_block_state == egress_block_flow replay (live set + dual clock)",
    orphans.length === 0 && missingLive.length === 0 && clockSkew.length === 0,
    `state=${stateByBlock.size} live=${neverD.size} orphans=${orphans.length} missingLive=${missingLive.length} clockSkew=${clockSkew.length}`,
  );
}

// ---- block payload: coords must join the flow -----------------------------
{
  let bad = 0, badIds = [];
  for (const r of blockFlow) {
    if (r.row_type !== "I" || r.block_id === "b0") continue;
    let p;
    try { p = JSON.parse(r.payload); } catch { bad++; badIds.push(`${r.block_id}:payload-not-json`); continue; }
    if (typeof p.startSeq !== "number" || typeof p.endSeq !== "number" || p.startSeq <= 0 || p.endSeq < p.startSeq) {
      bad++; badIds.push(`${r.block_id}:startSeq=${p.startSeq}/endSeq=${p.endSeq}`);
      continue;
    }
    // every coord in [startSeq..endSeq] must resolve to a real flow rid,
    // and the endpoint msgids must be flow rows of that element.
    const ridSet = new Set(flowRows.map((x) => x.rid).filter((x) => x !== null));
    const flowMsgs = new Set(flowRows.map((x) => x.msgid));
    for (let rid = p.startSeq; rid <= p.endSeq; rid++) {
      if (!ridSet.has(rid)) { bad++; badIds.push(`${r.block_id}:rid ${rid} not in flow`); break; }
    }
    if (p.startMsgid && !flowMsgs.has(p.startMsgid.split("#")[0])) { bad++; badIds.push(`${r.block_id}:startMsgid ${p.startMsgid} unknown`); }
    if (p.endMsgid && !flowMsgs.has(p.endMsgid.split("#")[0])) { bad++; badIds.push(`${r.block_id}:endMsgid ${p.endMsgid} unknown`); }
  }
  record(
    "block I rows: startSeq/endSeq > 0 and join real flow rids/msgids (#8098 shape)",
    bad === 0,
    bad === 0 ? `checked ${bornBlocks.length} I rows` : badIds.slice(0, 4).join(" ; "),
  );
}

// ---- block payload: effectiveMessageIds must resolve -----------------------
{
  // A covered id may be the bare element id or a rendered part id elem#pN.
  // Resolve against the FLOW (rows may legitimately be D'd after the fold —
  // they must have EXISTED in the flow at the fold's moment).
  const flowParts = new Set();
  for (const r of flowRows) {
    if (r.msgid === null) continue;
    flowParts.add(r.msgid);
    if (r.part_num !== null && r.part_num !== undefined) flowParts.add(`${r.msgid}#p${r.part_num}`);
  }
  let checked = 0, bad = 0, badIds = [];
  for (const r of blockFlow) {
    if (r.row_type !== "I" || r.block_id === "b0") continue;
    let p;
    try { p = JSON.parse(r.payload); } catch { continue; }
    const ids = Array.isArray(p.effectiveMessageIds) ? p.effectiveMessageIds : [];
    for (const id of ids) {
      checked++;
      if (!flowParts.has(id)) { bad++; if (badIds.length < 4) badIds.push(`${r.block_id}:${id}`); }
    }
  }
  record(
    "block effectiveMessageIds all resolve to flow rows (no dangling coverage)",
    bad === 0,
    `checked=${checked} dangling=${bad}${bad ? " " + badIds.join(",") : ""}`,
  );
}

// ---- fold content retention: the compressed summary must survive -----------
{
  const missing = [];
  for (const r of blockFlow) {
    if (r.row_type !== "I" || r.block_id === "b0") continue;
    let p;
    try { p = JSON.parse(r.payload); } catch { missing.push(`${r.block_id}:payload-not-json`); continue; }
    const summary = typeof p.summaryText === "string" ? p.summaryText.trim() : "";
    const full = typeof p.full === "string" ? p.full.trim() : "";
    if (!summary || !full) missing.push(`${r.block_id}:summary=${summary.length}/full=${full.length}`);
  }
  record(
    "every fold block retains non-empty summaryText and full.text",
    missing.length === 0,
    missing.length === 0 ? `checked ${bornBlocks.filter((b) => b !== "b0").length} blocks` : missing.slice(0, 4).join(" ; "),
  );
}

// ---- fold coverage: every D batch stays inside its compression target ------
{
  const flowByKey = new Map();
  const flowByElement = new Map();
  for (const r of flowRows) {
    if (r.row_type !== "I" || r.msgid === null) continue;
    const key = `${r.msgid}\u0000${r.part_num ?? ""}`;
    if (!flowByKey.has(key)) flowByKey.set(key, []);
    flowByKey.get(key).push(r.rid);
    if (!flowByElement.has(r.msgid)) flowByElement.set(r.msgid, []);
    flowByElement.get(r.msgid).push(r.rid);
  }
  const targetRids = (ids) => {
    const out = new Set();
    for (const id of ids) {
      const part = /^(.*)#p(\d+)$/.exec(id);
      if (part) {
        const key = `${part[1]}\u0000${part[2]}`;
        for (const rid of flowByKey.get(key) ?? []) out.add(rid);
      } else {
        for (const rid of flowByElement.get(id) ?? []) out.add(rid);
      }
    }
    return out;
  };

  // A refold keeps its block id but can replace its summary in place. Include
  // the latest I/U row per block, not only I rows, so the updated snapshot is
  // the target for D batches written after that refold.
  const latestBlockRow = new Map();
  for (const r of blockFlow) {
    if ((r.row_type !== "I" && r.row_type !== "U") || r.block_id === "b0") continue;
    latestBlockRow.set(r.block_id, r);
  }
  const blockGroups = new Map();
  for (const r of latestBlockRow.values()) {
    if (r.flow_op_seq === null || r.flow_op_seq === undefined) continue;
    let p;
    try { p = JSON.parse(r.payload); } catch { continue; }
    if (!blockGroups.has(r.flow_op_seq)) blockGroups.set(r.flow_op_seq, new Set());
    for (const rid of targetRids(Array.isArray(p.effectiveMessageIds) ? p.effectiveMessageIds : [])) {
      blockGroups.get(r.flow_op_seq).add(rid);
    }
  }
  const groupSeqs = [...blockGroups.keys()].sort((a, b) => a - b);
  const safeJson = (s) => { try { return JSON.parse(s); } catch { return {}; } };
  const carrierInsertAfterRids = new Set();
  for (const r of flowRows) {
    if (r.row_type !== "I") continue;
    const p = safeJson(r.payload);
    if (typeof r.msgid === "string" && r.msgid.startsWith("acp_summary_") && typeof p.after === "number") {
      carrierInsertAfterRids.add(p.after);
    }
  }
  const live = [];
  const removedByOp = new Map();
  let corrupt = null;
  for (const r of flowRows) {
    const p = safeJson(r.payload);
    if (r.row_type === "I") {
      const entry = { rid: r.rid, msgid: r.msgid, part_num: r.part_num };
      if (p.after === null || p.after === undefined) live.unshift(entry);
      else {
        const at = live.findIndex((x) => x.rid === p.after);
        if (at >= 0) live.splice(at + 1, 0, entry);
      }
    } else if (r.row_type === "D") {
      const si = live.findIndex((x) => x.rid === p.start);
      const ei = live.findIndex((x) => x.rid === p.end);
      if (si >= 0 && ei >= 0 && si <= ei) {
        const removed = live.slice(si, ei + 1);
        removedByOp.set(r.op_seq, {
          rids: removed.map((x) => x.rid),
          msgids: removed.map((x) => x.msgid),
          anchorRid: si > 0 ? live[si - 1].rid : null,
        });
        live.splice(si, ei - si + 1);
      }
    }
  }

  const dRows = flowRows.filter((r) => r.row_type === "D");
  const dByGroup = new Map();
  let bad = 0;
  let carrierReplacements = 0;
  const badIds = [];
  for (const r of dRows) {
    const groupSeq = groupSeqs.find((seq) => seq >= r.op_seq);
    if (groupSeq === undefined) {
      bad++;
      if (badIds.length < 4) badIds.push(`D op ${r.op_seq}: no later block group`);
      continue;
    }
    if (!dByGroup.has(groupSeq)) dByGroup.set(groupSeq, []);
    dByGroup.get(groupSeq).push(r);
    const removed = removedByOp.get(r.op_seq) ?? { rids: [], msgids: [], anchorRid: null };
    const target = blockGroups.get(groupSeq) ?? new Set();
    const outside = removed.rids.filter((rid) => !target.has(rid));
    // A kernel refold replaces its old summary carrier and retires the live
    // slice that the replacement carrier covers. The product D-gate permits
    // exactly this shape: an inserted carrier anchored at the row before the
    // deleted run, plus at least one old kernel summary carrier inside it.
    const carrierReplacement = outside.length > 0
      && removed.anchorRid !== null
      && carrierInsertAfterRids.has(removed.anchorRid)
      && removed.msgids.some((msgid) => typeof msgid === "string" && msgid.startsWith("acp_summary_"));
    if (carrierReplacement) carrierReplacements++;
    if (outside.length > 0 && !carrierReplacement) {
      bad++;
      if (badIds.length < 4) badIds.push(`D op ${r.op_seq}: rids outside target ${outside.slice(0, 4).join(",")}`);
    }
  }
  for (const [seq, blocks] of blockGroups) {
    if (!dByGroup.has(seq)) {
      bad++;
      if (badIds.length < 4) badIds.push(`block group flow_op_seq ${seq}: no D batch`);
    }
  }
  record(
    "each D batch stays within its fold target or is a carrier replacement",
    bad === 0 && dRows.length > 0,
    bad === 0
      ? `D batches=${dRows.length} block groups=${blockGroups.size} carrier replacements=${carrierReplacements}`
      : badIds.join(" ; "),
  );
}

// ---- message flow integrity ------------------------------------------------
{
  // d1: op_seq dense from 1 (a gap = a lost/overwritten op, the #8098
  // attach-DB twin-overwrite shape).
  let gapAt = -1;
  flowRows.forEach((r, i) => { if (i > 0 && r.op_seq !== flowRows[i - 1].op_seq + 1 && gapAt < 0) gapAt = r.op_seq; });
  const dense = flowRows.length > 0 && flowRows[0].op_seq === 1 && gapAt < 0;
  record("egress_flow op_seq dense from 1", dense, `rows=${flowRows.length}${gapAt >= 0 ? ` first gap before op ${gapAt}` : ""}`);

  // d2: the h_ identity-remint invariant — armed egress sessions must never
  // mint content-hash ids on the record plane (frozen bytes or 400).
  const hCount =
    flowRows.filter((r) => typeof r.msgid === "string" && r.msgid.startsWith("h_")).length +
    stateRows.filter((r) => typeof r.msgid === "string" && r.msgid.startsWith("h_")).length;
  record("no h_ msgids in flow/state (#8098 identity invariant)", hCount === 0, `h_ rows=${hCount}`);

  // d3: this marathon is an append-only fold workload: no message row may be
  // updated, including the system sentinel. A system U here means bili rewrote
  // the standing prompt (#8372 generation-boundary false positive), which is
  // both a prefix-cache break and a violation of the egress op-log contract.
  const badU = flowRows.filter((r) => r.row_type === "U");
  record("no U ops at all (append-only fold workload, including system)", badU.length === 0,
    badU.length === 0 ? "zero U rows" : `bad U: ${badU.slice(0, 3).map((r) => `rid=${r.rid} msgid=${r.msgid} op=${r.op_seq}`).join(", ")}`);
}

// ---- replay egress_flow -> live view, compare with egress_state -----------
{
  // Faithful replay of applyOpsToState (src/storage/egress-state.ts): the
  // live view is a POS-ORDERED list. I splices after an anchor rid
  // (payload.after), D removes the POS span between two rid endpoints
  // (payload {start,end} — NOT a numeric rid range: an I may have spliced
  // between them, so pos order != rid order), U rewrites in place. The
  // state rows must match (rid, msgid, part_num), the write clock
  // (op_seq = last op that touched the row) and the pos alignment.
  const safeJson = (s) => { try { return JSON.parse(s); } catch { return {}; } };
  const live = []; // pos order: { rid, msgid, part_num, op_seq }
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
    if ((s.part_num ?? null) !== (v.part_num ?? null)) { if (mism.length < 4) mism.push(`rid ${v.rid} part_num ${s.part_num} != flow ${v.part_num}`); return; }
    if (s.pos !== pos) { if (mism.length < 4) mism.push(`rid ${v.rid} pos ${s.pos} != replay ${pos}`); return; }
    if (s.op_seq !== v.op_seq) { if (mism.length < 4) mism.push(`rid ${v.rid} op_seq ${s.op_seq} != writing op ${v.op_seq}`); }
  });
  const extra = stateRows.filter((s) => !live.some((x) => x.rid === s.rid));
  const ok = !corrupt && mism.length === 0 && extra.length === 0;
  record(
    "egress_state == egress_flow replay (live rows + pos + write clock)",
    ok,
    corrupt || `live=${live.length} state=${stateRows.length} mismatch=${mism.length} extra=${extra.length}${mism.length ? ": " + mism.join("; ") : ""}${!mism.length && extra.length ? ": " + extra.slice(0, 3).map((s) => `rid=${s.rid}`).join(",") : ""}`,
  );
}

// ---- usage plane ------------------------------------------------------------
{
  let gapAt = -1;
  usageRows.forEach((r, i) => { if (i > 0 && r.op_seq !== usageRows[i - 1].op_seq + 1 && gapAt < 0) gapAt = r.op_seq; });
  const dense = usageRows.length > 0 && usageRows[0].op_seq === 1 && gapAt < 0;
  record("egress_usage op_seq dense from 1", dense, `rows=${usageRows.length}${gapAt >= 0 ? ` first gap before op ${gapAt}` : ""}`);

  const blockIds = new Set(blockFlow.map((r) => r.block_id));
  let checked = 0, bad = 0;
  for (const r of fRows) {
    let p;
    try { p = JSON.parse(r.payload); } catch { bad++; continue; }
    checked++;
    if (p.bid && !blockIds.has(p.bid)) bad++;
  }
  record("every usage F row points at a real block", bad === 0, `F rows=${fRows.length} dangling=${bad}`);
}

db.close();
const fails = results.filter((r) => !r.ok).length;
console.log(`# ${fails === 0 ? "ALL PASS" : `${fails}/${results.length} FAILED`} (${results.length} assertions)`);
try {
  const out = argOf("--json", null);
  if (out) {
    fs.writeFileSync(out, JSON.stringify({ session: sess, minFolds: MIN_FOLDS, db: dbPath, results }, null, 2));
    console.log(`# json written: ${out}`);
  }
} catch (e) { console.log(`# json write failed: ${e}`); }
process.exit(fails === 0 ? 0 : 1);
