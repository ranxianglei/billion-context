#!/usr/bin/env node
// turn-shape-assert.mjs — #9753 turn-strategy egress-DB shape gate.
//
// Verifies that a fold under the turn-aligned strategy (recommendStrategy:"turn")
// leaves the CORRECT shape in the egress ledger. Permanent gate for the turn
// strategy (owner ruling 2026-12-30/31). Mode-generic, read-only, independent
// of review-db-assert (R1..R8), which keeps reconciling ledger mechanics.
//
// Usage: node turn-shape-assert.mjs --bili-db <index.db> --session <ses_...> [--dump]
// Exit:  0 = all pass (or vacuous), 1 = a turn-shape violation, 2 = SKIP (db absent).
//
// Contract (owner directive 2026-12-31 — Rule 4 + 8000 cap + steer carve REMOVED):
//   * turn protection lives ONLY in the recommendation layer (TurnStrategy emits
//     turn-aligned ranges). The protection/projection layer does NOT special-case
//     user messages, so user messages FOLD like ordinary messages (the old
//     "anchors survive every fold" invariant is GONE — that was the bug).
//   * the FIRST user message is the sole exception: prune's firstUserIndex pin
//     (prefix-cache anchor) keeps it on the wire. It MUST survive.
//   * a fold (>=1 block) must leave >=1 surviving acp_summary carrier;
//   * no rid is folded twice (covered by two blocks).
//
// Checks:
//   T1  HARD  the first user message survives in egress_state (prune pin);
//   T2  info  user messages are foldable — how many folded (covered/D'd);
//   T3  HARD  >=1 block => >=1 surviving acp_summary carrier;
//   T4  info  the first user message is NOT inside any D (delete) range;
//   T5  HARD  no rid is covered by two blocks' coveredRanges (no double-fold);
//   T6  info  per-block covered-segment counts.

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";

const argv = process.argv.slice(2);
const argOf = (n, d) => { const i = argv.indexOf(n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const biliPath = argOf("--bili-db", null);
const sess = argOf("--session", null);
const dump = argv.includes("--dump");
if (!biliPath || !fs.existsSync(biliPath)) { console.error("SKIP bili-db absent — " + (biliPath || "<no path>")); process.exit(2); }
if (!sess) { console.error("FAIL session — --session <ses_...> required"); process.exit(1); }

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
const firstUser = userRids.length ? Math.min(...userRids) : null;
const carriers = stateRows.filter((s) => s.type === "acp_summary").map((s) => s.rid);

// rid -> [blockIds covering it]; blockId -> coveredRanges
const coveredBy = {};
const blockCR = {};
const blockActive = {};
for (const b of blockRows) {
  const payload = j(b.payload);
  blockActive[b.block_id] = payload.active !== false;
  const cr = payload.coveredRanges || [];
  blockCR[b.block_id] = cr;
  for (const r of cr) for (let x = r.start; x <= r.end; x++) { (coveredBy[x] = coveredBy[x] || []).push(b.block_id); }
}
const dRanges = dRows.map((d) => j(d.payload)).filter((p) => p && p.start != null && p.end != null);
const dSet = new Set();
for (const r of dRanges) for (let x = r.start; x <= r.end; x++) dSet.add(x);

const isFolded = (r) => !stateRids.has(r) || (coveredBy[r] && coveredBy[r].length > 0) || dSet.has(r);

// ---- T1 (HARD): first user message survives (prune firstUserIndex pin) ----
const t1ok = firstUser === null || stateRids.has(firstUser);
record("T1 first user message survives (prune pin)", t1ok,
  firstUser === null ? "no user messages yet (vacuous)" : stateRids.has(firstUser) ? "first user rid=" + firstUser + " in egress_state" : "VIOLATION: first user rid=" + firstUser + " MISSING from egress_state (prune pin broken)");

// ---- T2 (info): user messages are foldable ----
const foldedUsers = userRids.filter(isFolded);
record("T2 user messages foldable (informational)", true,
  userRids.length + " user rid(s): " + foldedUsers.length + " folded (covered/D'd), " + (userRids.length - foldedUsers.length) + " surviving (first=prune pin + recent/below-pressure)");

// ---- T3 (HARD): carrier presence + count ----
const hasBlocks = blockRows.length > 0;
const t3ok = !hasBlocks || carriers.length >= 1;
record("T3 fold produces >=1 surviving acp_summary carrier", t3ok,
  !hasBlocks ? "no folds this run (vacuous)" : blockRows.length + " block(s) -> " + carriers.length + " carrier(s) [rid " + (carriers.join(",") || "-") + "]");

// ---- T4 (info): first user message not in any D range ----
const t4ok = firstUser === null || !dSet.has(firstUser);
record("T4 first user message not deleted (informational)", t4ok,
  firstUser === null ? "no user messages (vacuous)" : t4ok ? "first user rid=" + firstUser + " not in any D range" : "NOTE: first user rid=" + firstUser + " inside a D range (prune pin keeps it on the wire regardless)");

// ---- T5 (HARD): no double-cover (ACTIVE blocks only) ----
// A deactivated block (active=false) no longer covers — it was superseded by a
// later fold. Counting it as "covering" false-positives legitimate block
// replacement (run4: b2 deactivated at op_seq 45, then b4 re-folded its region
// at op_seq 47 — no two ACTIVE blocks ever overlapped). The invariant is: no
// rid covered by two ACTIVE blocks simultaneously.
const t5d = Object.entries(coveredBy).filter(([, bs]) => new Set(bs.filter((id) => blockActive[id])).size > 1);
record("T5 no rid covered by two ACTIVE blocks (no double-fold)", t5d.length === 0,
  t5d.length === 0 ? "every rid covered <=1x" : "VIOLATION: " + t5d.slice(0, 10).map(([r, bs]) => r + "->" + [...new Set(bs)].join("+")).join(", "));

// ---- T6 (info): shape classification ----
const shapeNotes = blockRows.map((b) => {
  const cr = blockCR[b.block_id] || [];
  return b.block_id + "(segs:" + cr.length + (cr.length ? ",rid" + cr[0].start + "-" + cr[cr.length - 1].end : "") + ")";
});
record("T6 shape classification (informational)", true, shapeNotes.join(" | ") || "no blocks");

if (dump) {
  console.log("\n--- DUMP (wire order by pos) ---");
  const st = db.prepare("SELECT pos, rid, type, role FROM egress_state WHERE session_id=? ORDER BY pos").all(sess);
  for (const s of st) {
    const mark = s.role === "user" ? (s.rid === firstUser ? "  <== USER (FIRST/prune-pin)" : "  <== USER") : (s.type === "acp_summary" ? "  <== CARRIER" : "");
    console.log(String(s.pos).padStart(4) + " | rid=" + String(s.rid).padStart(4) + " | " + (s.type || "-") + " | " + (s.role || "-") + mark);
  }
}

const fails = results.filter((r) => !r.ok).length;
console.log("# " + (fails === 0 ? "ALL PASS" : fails + "/" + results.length + " FAILED") + " (" + results.length + " assertions)");
process.exit(fails === 0 ? 0 : 1);
