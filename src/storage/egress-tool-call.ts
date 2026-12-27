import type { SqliteDatabase } from "./driver.js";

// #9516 directive 2 — the compress tool-call flag on the egress plane (the
// 9th egress-family table). One append-only row per compress tool call that
// COMMITTED a fold: the tool name, a status code, and a summary of the fold's
// fields. The egress plane previously had NO durable record that a compress
// ran, let alone whether it succeeded — the only trace was the receipt text
// the model sees (unreliable by construction). This stream is the record.
//
// Status codes (mirroring CompressOutcomeKind for committed folds):
//   0 — applied (clean fold)
//   1 — partial  (fold committed, but entries were parse-dropped or a range
//                 hit an apply error — neither clean applied nor refused)
// Refused/no-op calls (blocksCreated === 0) never reach the booking
// chokepoint and are NOT flagged here — they committed nothing.
//
// Never shipped: probe-first, no version bump (same rule as the rest of the
// egress family).

export interface EgressToolCallInput {
  toolName: string;
  statusCode: number;
  /** Fold fields worth summarizing (outcome, blocksCreated, tokensCompressed,
   *  errors, dropped). Serialized as JSON; the stream is the truth. */
  summary: unknown;
}

export interface EgressToolCallRow {
  opSeq: number;
  toolName: string;
  statusCode: number;
  /** Raw summary JSON text. */
  summaryText: string;
  createdAt: number;
}

export function egressToolCallAppend(
  db: SqliteDatabase,
  sessionId: string,
  calls: readonly EgressToolCallInput[],
): number {
  if (calls.length === 0) return 0;
  const out = db.transaction(() => {
    const base = (
      db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS n FROM egress_tool_call WHERE session_id = ?").get(sessionId) as { n: number }
    ).n;
    const ins = db.prepare(
      "INSERT INTO egress_tool_call (session_id, op_seq, tool_name, status_code, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    let opSeq = base;
    const now = Date.now();
    let n = 0;
    for (const c of calls) {
      if (typeof c.toolName !== "string" || c.toolName.length === 0) {
        throw new Error("egress-tool-call: empty tool_name");
      }
      if (!Number.isInteger(c.statusCode) || c.statusCode < 0) {
        throw new Error(`egress-tool-call: bad status_code ${String(c.statusCode)}`);
      }
      ++opSeq;
      ins.run(sessionId, opSeq, c.toolName, c.statusCode, JSON.stringify(c.summary ?? null), now);
      ++n;
    }
    return n;
  });
  return out;
}

export function egressToolCallRows(db: SqliteDatabase, sessionId: string): EgressToolCallRow[] {
  const rows = db
    .prepare("SELECT op_seq, tool_name, status_code, summary, created_at FROM egress_tool_call WHERE session_id = ? ORDER BY op_seq ASC")
    .all(sessionId) as Array<{ op_seq: number; tool_name: string; status_code: number; summary: string; created_at: number }>;
  return rows.map((r) => ({
    opSeq: r.op_seq,
    toolName: r.tool_name,
    statusCode: r.status_code,
    summaryText: r.summary,
    createdAt: r.created_at,
  }));
}

/** Session deletion (deleteEgressOps): drop the rows. */
export function egressToolCallDelete(db: SqliteDatabase, sessionId: string): number {
  const b = db.prepare("DELETE FROM egress_tool_call WHERE session_id = ?").run(sessionId);
  return Number(b.changes);
}
