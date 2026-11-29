// egress-truncation-assert.mjs — per-truncation DATABASE assertions for the
// real-model gate (owner ruling 2026-11-29, id-envelope rewrite, PR after
// #7944): the gate runs the REAL model on a compression task; at every
// truncation (the fold; a proxy restart) the EGRESS op-log database is
// asserted, not just the bili.log lines.
//
// What "healthy" means, by truncation kind:
//   fold    — D ops retire only rows that existed before the fold (no
//             fresh-row retirement); U ops touch ONLY the retired region
//             (nothing else re-renders — the steady-state zero-U contract);
//             every new I row's rid is ABOVE the pre-fold max (the numbering
//             keeps auto-incrementing — the user-visible symptom of the
//             2026-11-28 churn incident was exactly a frozen/stuck id stream);
//             zero h_/temp_ placeholder ids in the live state (P1: a stamped
//             session must never silently fall back to content-hash ids);
//             the op log is gapless (row count == max op_seq — a torn write
//             would show as a hole).
//   restart — a plain restart retires NOTHING (zero D ops) and must not
//             renumber (new I rows strictly above the pre-restart max rid);
//             placeholders and gaps are asserted as in fold.
//   restartFold — restart + fold in one turn: retired rows must be pre-existing, numbering climbs; U legal on both sides.
//   steady  — no flow ops at all between two healthy turns (zero churn: the
//             incident's permanent U/D/I storm showed up exactly here).
//
// Usage (gate side):
//   const { findEgressDb, egressFacts, assertTruncation } = await import(
//     "./egress-truncation-assert.mjs");
//   const db = findEgressDb(sessionsDir);           // null when plane off
//   const before = db && egressFacts(db.dbFile);
//   ... run the turn (fold / kill+respawn) ...
//   const afterDb = findEgressDb(sessionsDir);
//   const r = assertTruncation({ kind: "fold", before, after: egressFacts(afterDb.dbFile), dbAfter: afterDb.dbFile });
//   record("A", "egress: fold truncation DB assertions", r.pass, r.evidence);

import { createRequire } from "node:module";
import fs from "node:fs";

const require = createRequire(import.meta.url);

/** Newest <sessionsDir>/<sid>/index.db whose egress tables exist. Null when
 * the egress plane is off (no tables) or no session exists yet. */
export function findEgressDb(sessionsDir) {
  if (!fs.existsSync(sessionsDir)) return null;
  // Two layouts are real: the LOCAL gate sets BILI_SESSIONS_DIR to one
  // directory holding a SINGLE <sessionsDir>/index.db (flat); the nested
  // per-session layout keeps <sessionsDir>/<sid>/index.db. Check flat first
  // (it is the active db of the layout it belongs to), then newest-first
  // over the nested siblings — a newer sibling without egress tables (plane
  // off, or a session created after the last egress write) must not shadow
  // it, so we fall through.
  const cands = [];
  const flat = `${sessionsDir}/index.db`;
  if (fs.existsSync(flat)) cands.push({ sessionId: "flat", dbFile: flat, mtime: fs.statSync(flat).mtimeMs });
  for (const entry of fs.readdirSync(sessionsDir)) {
    if (entry === "index.db") continue;
    const dbFile = `${sessionsDir}/${entry}/index.db`;
    if (!fs.existsSync(dbFile)) continue;
    cands.push({ sessionId: entry, dbFile, mtime: fs.statSync(dbFile).mtimeMs });
  }
  cands.sort((a, b) => b.mtime - a.mtime);
  for (const c of cands) if (egressFacts(c.dbFile)) return c;
  return null;
}

/** Read-only snapshot of one session's egress tables. Null when the egress
 * tables are absent (plane off). */
export function egressFacts(dbFile) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(`file:${dbFile}?mode=ro`, { readOnly: true });
  try {
    const has = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('egress_state','egress_flow')")
      .all()
      .map((r) => r.name);
    if (!has.includes("egress_state") || !has.includes("egress_flow")) return null;
    const state = db.prepare("SELECT rid, msgid, bytes FROM egress_state ORDER BY rid ASC").all();
    const flowCount = db.prepare("SELECT COUNT(*) c FROM egress_flow").get().c;
    const flowMaxSeq = db.prepare("SELECT COALESCE(MAX(op_seq), 0) m FROM egress_flow").get().m;
    const maxRid = state.reduce((m, r) => (typeof r.rid === "number" && r.rid > m ? r.rid : m), 0);
    return { state, flowCount, flowMaxSeq, maxRid };
  } finally {
    db.close();
  }
}

function placeholder(msgid) {
  return typeof msgid === "string" && (msgid.startsWith("h_") || msgid.startsWith("temp_"));
}

function opsSince(dbFile, afterSeq) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(`file:${dbFile}?mode=ro`, { readOnly: true });
  try {
    return db
      .prepare("SELECT op_seq, row_type, rid, msgid, payload FROM egress_flow WHERE op_seq > ? ORDER BY op_seq ASC")
      .all(afterSeq)
      .map((r) => {
        const type = r.row_type;
        const payload = type === "D" ? JSON.parse(r.payload) : {};
        return {
          opSeq: r.op_seq,
          type,
          rid: typeof r.rid === "number" ? r.rid : null,
          msgid: r.msgid,
          dStart: type === "D" ? Number(payload.start) : null,
          dEnd: type === "D" ? Number(payload.end) : null,
        };
      });
  } finally {
    db.close();
  }
}

/** The assertion itself. Returns { pass, evidence } (gate `record` shape). */
export function assertTruncation({ kind, before, after, dbAfter }) {
  const fails = [];
  const ev = [];
  const ph = after.state.filter((r) => placeholder(r.msgid));
  if (ph.length > 0)
    fails.push(
      `P1 violated: ${ph.length} placeholder id(s) in the live state — ${ph.slice(0, 3).map((r) => r.msgid).join(", ")} (a stamped session must never carry h_/temp_ ids)`,
    );
  if (after.flowCount !== after.flowMaxSeq)
    fails.push(`op-log gap: ${after.flowCount} rows vs max op_seq ${after.flowMaxSeq} (torn write?)`);
  const ops = opsSince(dbAfter, before.flowMaxSeq);
  const dRids = new Set();
  for (const o of ops) if (o.type === "D") for (let rid = o.dStart; rid <= o.dEnd; rid++) dRids.add(rid);
  const beforeRids = new Set(before.state.map((r) => r.rid));
  const iOps = ops.filter((o) => o.type === "I");
  const uOps = ops.filter((o) => o.type === "U");
  const badI = iOps.filter((o) => o.rid === null || o.rid <= before.maxRid);
  if (kind === "fold") {
    const freshRetired = [...dRids].filter((rid) => !beforeRids.has(rid));
    if (freshRetired.length > 0)
      fails.push(`D retired rid(s) that did not exist pre-fold: ${freshRetired.slice(0, 5).join(", ")}`);
    const uOnSurvivors = uOps.filter((o) => !dRids.has(o.rid));
    if (uOnSurvivors.length > 0)
      fails.push(`U op(s) OUTSIDE the fold region (tag churn on surviving rows): rid ${uOnSurvivors.slice(0, 5).map((o) => o.rid).join(", ")}`);
    if (dRids.size === 0) fails.push("fold fired but NO rows were retired in the op log (fold never recorded)");
  } else if (kind === "restart") {
    if (dRids.size > 0)
      fails.push(`D ops after a plain restart (nothing should retire): rid ${[...dRids].slice(0, 5).join(", ")}`);
  } else if (kind === "restartFold") {
    // restart + fold in one turn (Lane A's t2): retired rows must have
    // existed before the turn, numbering must keep climbing; U on either
    // side is legal (restart re-render + the fold region).
    const freshRetired = [...dRids].filter((rid) => !beforeRids.has(rid));
    if (freshRetired.length > 0)
      fails.push(`D retired rid(s) that did not exist before the turn: ${freshRetired.slice(0, 5).join(", ")}`);
  } else {
    // steady
    if (ops.length > 0)
      fails.push(`unexpected flow ops in steady state (zero churn expected): ${ops.slice(0, 3).map((o) => `${o.type}@op${o.opSeq}`).join(", ")}`);
  }
  if (badI.length > 0)
    fails.push(
      `new I row(s) with rid <= pre-truncation max (${before.maxRid}) — the numbering must keep auto-incrementing: ${badI.map((o) => `op${o.opSeq} rid=${o.rid}`).join(", ")}`,
    );
  ev.push(
    `${ops.length} flow op(s) since watermark (I ${iOps.length} / D ${dRids.size} rids / U ${uOps.length}); ` +
    `maxRid ${before.maxRid} -> ${after.maxRid}; placeholders ${ph.length}`,
  );
  return { pass: fails.length === 0, evidence: ev.join("; ") + (fails.length > 0 ? ` | FAILS: ${fails.join("; ")}` : "") };
}
