#!/usr/bin/env node
// turn-shape-assert.mjs — #9753 turn-strategy egress-DB shape gate.
//
// Verifies that a fold under the turn-aligned strategy (recommendStrategy:"turn")
// leaves the CORRECT shape in the egress ledger. This is a permanent gate for the
// turn strategy (owner ruling 2026-12-30): run it with --turn on the opencode2turn
// lane (and any future turn-strategy lane). It is mode-generic and additive — it
// only reads the plane and never mutates, and it is independent of review-db-assert
// (R1..R8), which keeps reconciling the ledger mechanics.
//
// Usage: node turn-shape-assert.mjs --bili-db <index.db> --session <ses_...> [--dump]
// Exit:  0 = all pass (or vacuous), 1 = a turn-shape violation, 2 = SKIP (db absent).
//
// The turn-strategy contract this encodes (see kernel/src/turn-strategy.ts +
// turn-anchors.ts + the #3953 carve):
//   * a TURN ANCHOR is a user message of <= ANCHOR_MAX tokens; it MUST survive any
//     fold (it is carved, never covered/deleted) — this holds whether the fold spans
//     several turns (multi-turn: N anchors + 1 carrier) or a single turn;
//   * an OVERSIZED user message (> ANCHOR_MAX tokens) is NOT an anchor — it is
//     foldable (owner point 7: t2 picks these up); covering it is correct, not a bug;
//   * a fold (>=1 block) must leave >=1 surviving acp_summary carrier;
//   * D (delete) ranges remove CONTENT, never an anchor;
//   * no rid is folded twice (covered by two blocks).
//
// Checks T1..T6:
//   T1  every normal anchor (user, tokens<=ANCHOR_MAX) survives in egress_state and
//       appears in NO block coveredRanges and NO D range;
//   T2  oversized users are foldable — reported, never failed;
//   T3  >=1 block  =>  >=1 surviving acp_summary carrier (count reported; exact
//       wire ARRANGEMENT is informational only — the unit tests assert counts, not
//       carrier position, so we do not lock position here);
//   T4  no anchor rid appears in any D range;
//   T5  no rid is covered by two blocks' coveredRanges;
//   T6  shape classification (informational): per-block multi-turn (>=1 anchor hole
//       or >=2 covered segments) vs single-turn; flags one-turn-multi-block.

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";

const argv = process.argv.slice(2);
const argOf = (n, d) => { const i = argv.indexOf(n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const biliPath = argOf("--bili-db", null);
const sess = argOf("--session", null);
const dump = argv.includes("--dump");
if (!biliPath || !fs.existsSync(biliPath)) { console.error("SKIP bili-db absent — " + (biliPath || "<no path>")); process.exit(2); }
if (!sess) { console.error("FAIL session — --session <ses_...> required"); process.exit(1); }

const ANCHOR_MAX = 8000; // TURN_ANCHOR_MAX_TOKENS — keep in sync with kernel/src/turn-anchors.ts
const db = new DatabaseSync("file:" + biliPath + "?mode=ro", { readOnly: true });
const results = [];
const record = (name, ok, note) => { results.push({ name, ok, note }); console.log((ok ? "PASS" : "FAIL") + " " + name + (note ? " — " + note : "")); };
const j = (s) => { try { return JSON.parse(s); } catch { return {}; } };

// ---- read the ledger (session-filtered; all four tables carry session_id) ----
const iRows = db.prepare("SELECT rid, payload FROM egress_flow WHERE session_id=? AND row_type='I' ORDER BY rid").all(sess);
const dRows = db.prepare("SELECT op_seq, payload FROM egress_flow WHERE session_id=? AND row_type='D' ORDER BY op_seq").all(sess);
const stateRows = db.prepare("SELECT rid, type, role FROM egress_state WHERE session_id=? ORDER BY rid").all(sess);
const blockRows = db.prepare("SELECT block_id, pos, payload FROM egress_block_state WHERE session_id=? ORDER BY pos").all(sess);

const ridInfo = {};
for (const r of iRows) { const p = j(r.payload); if (r.rid != null) ridInfo[r.rid] = { type: p.type, role: p.role, tokens: p.tokens || 0 }; }
const stateRids = new Set(stateRows.map((s) => s.rid));

const userRids = Object.keys(ridInfo).map(Number).filter((r) => ridInfo[r].role === "user");
const normalUser = userRids.filter((r) => ridInfo[r].tokens <= ANCHOR_MAX);
const oversizedUser = userRids.filter((r) => ridInfo[r].tokens > ANCHOR_MAX);
const carriers = stateRows.filter((s) => s.type === "acp_summary").map((s) => s.rid);

// rid -> [blockIds covering it]; blockId -> coveredRanges
const coveredBy = {};
const blockCR = {};
for (const b of blockRows) {
  const cr = j(b.payload).coveredRanges || [];
  blockCR[b.block_id] = cr;
  for (const r of cr) for (let x = r.start; x <= r.end; x++) { (coveredBy[x] = coveredBy[x] || []).push(b.block_id); }
}
const dRanges = dRows.map((d) => j(d.payload)).filter((p) => p && p.start != null && p.end != null);
const dSet = new Set();
for (const r of dRanges) for (let x = r.start; x <= r.end; x++) dSet.add(x);

// ---- T1: anchors survive, never covered, never D'd ----
const t1v = normalUser.filter((r) => !stateRids.has(r) || (coveredBy[r] && coveredBy[r].length) || dSet.has(r));
record("T1 turn anchors preserved (user<=" + ANCHOR_MAX + "tok survive, never covered/D'd)", t1v.length === 0,
  t1v.length === 0 ? normalUser.length + " anchor(s) all survive" : "VIOLATION: anchor(s) " + t1v.join(",") + " covered/deleted");

// ---- T2: oversized users foldable (informational) ----
const overFolded = oversizedUser.filter((r) => !stateRids.has(r));
record("T2 oversized user foldable (informational)", true,
  oversizedUser.length + " oversized: " + (oversizedUser.map((r) => r + "(" + ridInfo[r].tokens + "tok)").join(",") || "none") + "; folded: " + (overFolded.join(",") || "none"));

// ---- T3: carrier presence + count (arrangement informational) ----
const hasBlocks = blockRows.length > 0;
const t3ok = !hasBlocks || carriers.length >= 1;
record("T3 fold produces >=1 surviving acp_summary carrier", t3ok,
  !hasBlocks ? "no folds this run (vacuous)" : blockRows.length + " block(s) -> " + carriers.length + " carrier(s) [rid " + (carriers.join(",") || "-") + "]");

// ---- T4: no anchor in any D range ----
const t4v = normalUser.filter((r) => dSet.has(r));
record("T4 no turn anchor in any D (delete) range", t4v.length === 0,
  t4v.length === 0 ? dRanges.length + " D range(s), 0 anchors touched" : "VIOLATION: anchor(s) " + t4v.join(",") + " inside a D range");

// ---- T5: no double-cover ----
const t5d = Object.entries(coveredBy).filter(([, bs]) => new Set(bs).size > 1);
record("T5 no rid covered by two blocks (no double-fold)", t5d.length === 0,
  t5d.length === 0 ? "every rid covered <=1x" : "VIOLATION: " + t5d.slice(0, 10).map(([r, bs]) => r + "->" + [...new Set(bs)].join("+")).join(", "));

// ---- T6: shape classification (informational) ----
const shapeNotes = [];
for (const b of blockRows) {
  const cr = blockCR[b.block_id] || [];
  const lo = cr.length ? cr[0].start : 0, hi = cr.length ? cr[cr.length - 1].end : 0;
  const holes = normalUser.filter((r) => r >= lo && r <= hi && !(coveredBy[r] || []).includes(b.block_id));
  const multi = holes.length >= 1 || cr.length >= 2;
  shapeNotes.push(b.block_id + ":" + (multi ? "multi-turn" : "single-turn") + "(anchorHoles:" + (holes.join(",") || "none") + ", segs:" + cr.length + ")");
}
record("T6 shape classification (informational)", true, shapeNotes.join(" | ") || "no blocks");

if (dump) {
  console.log("\n--- DUMP (wire order by pos) ---");
  const st = db.prepare("SELECT pos, rid, type, role FROM egress_state WHERE session_id=? ORDER BY pos").all(sess);
  for (const s of st) {
    const mark = s.role === "user" ? "  <== USER" + (ridInfo[s.rid] && ridInfo[s.rid].tokens > ANCHOR_MAX ? "(OVERSIZED)" : "(anchor)") : (s.type === "acp_summary" ? "  <== CARRIER" : "");
    console.log(String(s.pos).padStart(4) + " | rid=" + String(s.rid).padStart(4) + " | " + (s.type || "-") + " | " + (s.role || "-") + mark);
  }
}

const fails = results.filter((r) => !r.ok).length;
console.log("# " + (fails === 0 ? "ALL PASS" : fails + "/" + results.length + " FAILED") + " (" + results.length + " assertions)");
process.exit(fails === 0 ? 0 : 1);
