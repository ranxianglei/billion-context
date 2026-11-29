// egress-truncation-assert.mjs — per-truncation DATABASE assertions for the
// real-model gate (owner ruling 2026-11-29, id-envelope rewrite, PR after
// #7944): the gate runs the REAL model on a compression task; at every
// truncation (the fold; a proxy restart / model switch) the EGRESS op-log
// database is asserted, not just the bili.log lines.
//
// THE LAYOUT REALITY (learned from the 2026-11-29 first real run):
//   * The local gate sets BILI_SESSIONS_DIR to ONE directory holding a
//     SINGLE flat <sessionsDir>/index.db shared by every pfa session.
//   * op_seq and the flow table are PER (session_id, op_seq): when a fold
//     or a restart switches the client onto a new pfa, the new session's
//     flow starts at op_seq 1 and RE-EMITS every inherited row as I ops
//     (the state rows keep their parent rids; numbering continues from
//     the parent's max rid). So a "restart + fold" shows up as a DIFFERENT
//     session_id whose state rows are byte-identical to the parent's for
//     every surviving rid.
//
// What "healthy" means, by truncation kind (all per session):
//   restartFold / restart —
//     fork case (session id changed):
//       - inherited rows (rid <= before.maxRid) must be BYTE-IDENTICAL
//         modulo the two benign re-render ingredients (the tag's
//         time="first-seen" attribute and the trailing ts field, both
//         re-stamped by the fork; the m-code / token count / text must be
//         untouched — the 2026-11-28 churn incident showed up exactly as
//         re-rendered identity); the system row is exempt (it names the
//         model and legitimately changes on a model switch);
//       - nothing inherited may be missing UNLESS kind allows retirement
//         (restartFold: the fold may have retired a range; restart:
//         nothing may retire);
//       - growth rows (rid > before.maxRid) are the only NEW content;
//         in a stamped session none of them may carry an h_/temp_
//         placeholder id (P1).
//     same-session case: the op-log DELTA since the watermark:
//       - zero U ops on surviving rows (steady-state zero-U contract);
//       - zero D ops for a plain restart;
//       - D ops (fold) may only retire rids that existed before the D;
//       - new I rids strictly above the pre-truncation max (the numbering
//         keeps auto-incrementing — the user-visible symptom of the
//         incident was a frozen/stuck id stream);
//       - P1 as above on the new I rows (stamped sessions only).
//     always: the op log is gapless (row count == max op_seq — a torn
//     write would show as a hole).
//   steady — no flow ops at all between two healthy turns of the SAME
//     session (zero churn); a fork between the two checkpoints degrades
//     to the restart checks (the fork itself re-emits rows, which is
//     legal).
//
// Stamped detection is IN-BAND: a session is stamped iff its live state
// carries at least one non-system, non-placeholder msgid. Unstamped
// clients (e.g. the gate's dsh headless, `plugin=-` — no id channel at
// all) run the h_ baseline BY DESIGN; P1 only binds stamped sessions, so
// the placeholder checks are skipped (and said so) for unstamped ones.
//
// Usage (gate side):
//   const { findEgressDb, snapshot, assertTruncation } = await import(
//     "./egress-truncation-assert.mjs");
//   const s0 = snapshot(sessionsDir);            // null when plane off
//   ... run the turn (fold / kill+respawn / model switch) ...
//   const s1 = snapshot(sessionsDir);
//   const r = assertTruncation({ kind: "restartFold", before: s0, after: s1 });
//   record("A", "egress: t2 restart+fold truncation DB assertions", r.pass, r.evidence);

import { createRequire } from "node:module";
import fs from "node:fs";

const require = createRequire(import.meta.url);

// node:sqlite via createRequire (Node 25 CJS↔ESM interop quirk): the named
// export must be DESTRUCTURED at top level and used DIRECTLY. Chained access
// (`require("node:sqlite").DatabaseSync`) and function-wrapped forms
// (`const DB = () => SQDB; new DatabaseSync(...)`) yield a non-constructible wrapper
// ("DB is not a constructor") even though typeof says "function".
const { DatabaseSync } = require("node:sqlite");

/** Locate the egress database under a sessions dir. Two layouts are real:
 * the LOCAL gate's flat <sessionsDir>/index.db, and the nested per-session
 * <sessionsDir>/<sid>/index.db. Null when the egress plane is off. */
export function findEgressDb(sessionsDir) {
  if (!fs.existsSync(sessionsDir)) return null;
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
  for (const c of cands) if (egressTables(c.dbFile)) return c;
  return null;
}

function egressTables(dbFile) {
  let db;
  try {
    db = new DatabaseSync(`file:${dbFile}?mode=ro`, { readOnly: true });
    const has = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('egress_state','egress_flow')")
      .all()
      .map((r) => r.name);
    return has.includes("egress_state") && has.includes("egress_flow");
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/** The ACTIVE session in a (possibly flat multi-session) db: the one with
 * the most flow rows. The gate drives one logical session at a time; old
 * pfas are frozen after a fork, the live one is the largest. Null when
 * the plane is off or nothing was ever recorded. */
export function activeSession(dbFile) {
  let db;
  try {
    db = new DatabaseSync(`file:${dbFile}?mode=ro`, { readOnly: true });
    if (!egressTables(dbFile)) return null;
    const r = db.prepare("SELECT session_id, COUNT(*) c FROM egress_flow GROUP BY session_id ORDER BY c DESC, MAX(op_seq) DESC LIMIT 1").get();
    return r ? r.session_id : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Read-only snapshot of ONE session's egress tables. sessionId defaults
 * to the active session. Null when the plane is off or the session is
 * unknown. `byRid` maps rid -> {msgid, bytes} for cross-fork byte
 * comparison. */
export function egressFacts(dbFile, sessionId) {
  let db;
  try {
    db = new DatabaseSync(`file:${dbFile}?mode=ro`, { readOnly: true });
    if (!egressTables(dbFile)) return null;
    const sid = sessionId ?? activeSession(dbFile);
    if (!sid) return null;
    const state = db.prepare("SELECT rid, msgid, bytes FROM egress_state WHERE session_id = ? ORDER BY rid ASC").all(sid);
    const flowCount = db.prepare("SELECT COUNT(*) c FROM egress_flow WHERE session_id = ?").get(sid).c;
    const flowMaxSeq = db.prepare("SELECT COALESCE(MAX(op_seq), 0) m FROM egress_flow WHERE session_id = ?").get(sid).m;
    const maxRid = state.reduce((m, r) => (typeof r.rid === "number" && r.rid > m ? r.rid : m), 0);
    const byRid = new Map(state.map((r) => [r.rid, { msgid: r.msgid, bytes: r.bytes }]));
    const stamped = state.some((r) => isStampedId(r.msgid));
    return { sessionId: sid, state, flowCount, flowMaxSeq, maxRid, byRid, stamped };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** One checkpoint: db file + active-session facts, ready for
 * assertTruncation. Null when the plane is off. */
export function snapshot(sessionsDir) {
  const db = findEgressDb(sessionsDir);
  if (!db) return null;
  const facts = egressFacts(db.dbFile);
  if (!facts) return null;
  return { dbFile: db.dbFile, ...facts };
}

/** Strip the two benign re-render ingredients so the fork byte-compare
 * asserts identity (m-code / tokens / text), not clock: the tag's
 * time="…" attribute (escaped inside the core-element JSON, raw in the
 * system row) and the trailing "ts":<epoch-ms> JSON field. */
function normalizeBytes(bytes) {
  if (typeof bytes !== "string") return bytes;
  return bytes
    .replace(/ time=\\"[^\\]*\\"/g, "")
    .replace(/ time="[^"]*"/g, "")
    .replace(/,?\\"ts\\":\d+/g, "")
    .replace(/,?"ts":\d+/g, "");
}

function placeholder(msgid) {
  return typeof msgid === "string" && (msgid.startsWith("h_") || msgid.startsWith("temp_"));
}


function isStampedId(msgid) {
  return typeof msgid === "string" && !placeholder(msgid)
    && msgid !== "egress-system"
    // SERVER-MINTED, never client-stamped: the fold-summary reserved prefix
    // (an unstamped session that folded once would otherwise misclassify as
    // stamped and trip P1 on its own h_ rows — observed in the 2026-11-29
    // verification run: rid35 acp_summary_b1).
    && !msgid.startsWith("acp_summary_");
}

function opsSince(dbFile, sessionId, afterSeq) {
  const db = new DatabaseSync(`file:${dbFile}?mode=ro`, { readOnly: true });
  try {
    return db
      .prepare("SELECT op_seq, row_type, rid, msgid, payload FROM egress_flow WHERE session_id = ? AND op_seq > ? ORDER BY op_seq ASC")
      .all(sessionId, afterSeq)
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

/** The assertion itself. `before`/`after` are snapshot() results. Returns
 * { pass, evidence } (gate `record` shape). */
export function assertTruncation({ kind, before, after }) {
  const fails = [];
  const ev = [];
  if (!after) return { pass: false, evidence: "no egress db/state to assert against (plane off or empty)" };

  // gapless, always, per session
  if (after.flowCount !== after.flowMaxSeq)
    fails.push(`op-log gap: ${after.flowCount} rows vs max op_seq ${after.flowMaxSeq} (torn write?)`);
  ev.push(`session ${after.sessionId}: ${after.flowCount} ops, maxRid ${after.maxRid}, stamped=${after.stamped}`);

  const fork = before ? before.sessionId !== after.sessionId : true;
  const inheritedMax = before ? before.maxRid : 0;

  if (fork) {
    // Fork/restart lineage: the new session RE-EMITTED the inherited rows.
    // Two benign re-render ingredients are EXCLUDED from the byte compare
    // (both observed in the 2026-11-29 real run, neither is an identity
    // defect): the tag's `time="first-seen"` attribute (re-stamped with the
    // new session's clock on fork) and the trailing JSON `ts` field; the
    // system row (msgid egress-system), whose content legitimately names
    // the model and therefore changes on a model switch.
    const churned = [];
    const missing = [];
    for (const [rid, row] of before?.byRid ?? []) {
      if (rid === 0 || typeof rid !== "number") continue;
      if (row.msgid === "egress-system") continue;
      const now = after.byRid.get(rid);
      if (!now) {
        missing.push(rid);
      } else if (row.msgid !== "egress-system" && normalizeBytes(now.bytes) !== normalizeBytes(row.bytes)) {
        churned.push(rid);
      }
    }
    if (churned.length > 0)
      fails.push(`inherited row(s) RE-RENDERED across the fork (tag churn): rid ${churned.slice(0, 5).join(", ")} — bytes differ`);
    if (kind === "restart" || kind === "steady") {
      if (missing.length > 0)
        fails.push(`rows RETIRED across a plain ${kind === "restart" ? "restart" : "steady checkpoint"} (nothing may retire): rid ${missing.slice(0, 5).join(", ")}`);
    } else if (missing.length > 0) {
      ev.push(`retired across fork (fold region): ${missing.length} rid(s), first ${missing.slice(0, 5).join(", ")}`);
    }
    // growth rows: the genuinely new content
    const growth = after.state.filter((r) => typeof r.rid === "number" && r.rid > inheritedMax);
    if (after.stamped) {
      const ph = growth.filter((r) => placeholder(r.msgid));
      if (ph.length > 0)
        fails.push(`P1 violated: ${ph.length} NEW row(s) carry placeholder id(s) in a stamped session: ${ph.slice(0, 3).map((r) => `rid${r.rid}:${r.msgid}`).join(", ")}`);
    }
    ev.push(`fork from ${before ? before.sessionId : "∅"} (inherited maxRid ${inheritedMax}); growth rows ${growth.length}`);
    if (!after.stamped) ev.push("unstamped session — h_ baseline by design, P1 n/a");
  } else {
    // Same session: assert the op-log delta since the watermark.
    if (!before) {
      ev.push("first checkpoint — no prior watermark, delta checks n/a");
    } else {
      const ops = opsSince(after.dbFile, after.sessionId, before.flowMaxSeq);
      const iOps = ops.filter((o) => o.type === "I");
      const uOps = ops.filter((o) => o.type === "U");
      const dRids = new Set();
      for (const o of ops) if (o.type === "D") for (let rid = o.dStart; rid <= o.dEnd; rid++) dRids.add(rid);
      const beforeRids = new Set(before.state.map((r) => r.rid));
      if (kind === "steady") {
        if (ops.length > 0)
          fails.push(`unexpected flow ops in steady state (zero churn expected): ${ops.slice(0, 3).map((o) => `${o.type}@op${o.opSeq}`).join(", ")}`);
      } else {
        if (kind === "restart" && dRids.size > 0)
          fails.push(`D ops after a plain restart (nothing should retire): rid ${[...dRids].slice(0, 5).join(", ")}`);
        if (kind === "restartFold") {
          const freshRetired = [...dRids].filter((rid) => !beforeRids.has(rid));
          if (freshRetired.length > 0)
            fails.push(`D retired rid(s) that did not exist pre-fold: ${freshRetired.slice(0, 5).join(", ")}`);
          if (dRids.size === 0 && iOps.length > 0 && after.maxRid > before.maxRid)
            ev.push("note: no D ops but numbering climbed — fold may have been a pure append");
        }
        const uOnSurvivors = uOps.filter((o) => !dRids.has(o.rid));
        if (uOnSurvivors.length > 0)
          fails.push(`U op(s) OUTSIDE the retired region (tag churn on surviving rows): rid ${uOnSurvivors.slice(0, 5).map((o) => o.rid).join(", ")}`);
        const badI = iOps.filter((o) => o.rid === null || o.rid <= before.maxRid);
        if (badI.length > 0)
          fails.push(
            `new I row(s) with rid <= pre-truncation max (${before.maxRid}) — numbering must keep auto-incrementing: ${badI.map((o) => `op${o.opSeq} rid=${o.rid}`).join(", ")}`,
          );
        if (after.stamped) {
          const phNew = iOps.filter((o) => o.rid !== null && o.rid > before.maxRid && placeholder(o.msgid));
          if (phNew.length > 0)
            fails.push(`P1 violated: ${phNew.length} NEW row(s) carry placeholder id(s) in a stamped session: ${phNew.slice(0, 3).map((o) => `rid${o.rid}:${o.msgid}`).join(", ")}`);
        }
        ev.push(
          `delta since op ${before.flowMaxSeq}: ${ops.length} op(s) (I ${iOps.length} / D ${dRids.size} rids / U ${uOps.length}); ` +
          `maxRid ${before.maxRid} -> ${after.maxRid}`,
        );
        if (!after.stamped) ev.push("unstamped session — h_ baseline by design, P1 n/a");
      }
    }
  }
  return { pass: fails.length === 0, evidence: ev.join("; ") + (fails.length > 0 ? ` | FAILS: ${fails.join("; ")}` : "") };
}
