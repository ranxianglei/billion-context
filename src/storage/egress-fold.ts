/** Fold write: message-plane batch + block-plane batch in ONE transaction
 *  (discussions/8312, the "the egress tables are the kernel's input domain"
 *  flip). A fold is just ops — D × covered originals + I (the summary
 *  message) — and a fold that touches blocks is TWO tables' worth of ops.
 *  Before this module those two batches were two transactions: the block
 *  batch ran best-effort AFTER the message batch (egress-record's
 *  ledgerEgressBlocks), so a crash between them left a half-fold — flow D'd
 *  the covered rows but the block table never learned about the fold, and
 *  the block ledger self-healed only on a LATER turn. This module makes the
 *  pair all-or-nothing: either both batches commit or neither does.
 *
 *  The two halves are exactly the transaction bodies the standalone writers
 *  use (egressAppendTurnBody / egressBlockAppendBody), so the fold write and
 *  the single-plane writes share every invariant: the op_seq guard, the
 *  one-shot rid check, the replay-then-apply discipline (#7577 b-fix), the
 *  block-batch validation against the materialized live view, and the
 *  state/ops count assertions. The block rows' flow watermark pointer still
 *  reads inside the same transaction — it sees this turn's message rows, the
 *  same value the two-transaction sequence produced.
 *
 *  Empty message ops are legal here (a turn whose only change is the block
 *  ledger — e.g. the /tool compress endpoint's out-of-band block born with
 *  no flow ops): the guard still serializes, the flow still gets nothing,
 *  and the block batch still applies.
 *
 *  Errors propagate exactly as the standalone writers throw them
 *  (EgressConcurrentWriteError, EgressStateCorruptError,
 *  EgressBlockCorruptError) — the whole transaction rolls back. */

import type { SqliteDatabase } from "./driver.js";
import type { EgressBlockOp } from "./egress-block.js";
import { egressBlockAppendBody, KSTATE_CONSTANTS_KEY } from "./egress-block.js";
import type { EgressOp, EgressViewRow } from "./egress-state.js";
import { egressAppendTurnBody } from "./egress-state.js";

/** The block-plane half of a fold write, ready to append: the diffed block
 *  ops plus the bounded kernel CONSTANTS to persist to session_ext (atomic
 *  with the fold). The block table itself is pure history — no kstate sidecar
 *  rides it (the kstate_json column is gone from both block tables). */
export interface EgressFoldBlockWrite {
    ops: EgressBlockOp[];
    /** #9151: the 6 bounded kernel CONSTANTS to persist to session_ext in the
     *  SAME transaction (atomic with the fold). Undefined = nothing to write
     *  (a block-only turn with no kernel-state change). The constants live in
     *  the session KV; the cold rebuild reads them from there. */
    constants?: Record<string, unknown>;
    /** #9151 follow-up: the full kernel residual serialized onto the block
     *  table's write-only kstate_json snapshot column (historical restore —
     *  the cold rebuild never reads it). Undefined/null = no snapshot. */
    kstateJson?: string | null;
}

/** One transaction, both planes: the message batch (`ops`, may be empty)
 *  followed by the block batch (`block`, null or empty ops = nothing to do).
 *  `guard.baseSeq` is the op_seq the caller's message view was at — same
 *  contract as egressAppendTurn. Returns the stamped message view the tables
 *  now hold (same as egressAppendTurn). nudgeRow0Json (#10288): the row-0
 *  nudge-column override — the caller passes it only for a plain message turn
 *  (see egressAppendTurn). */
export function egressAppendFoldTurn(
    db: SqliteDatabase,
    sessionId: string,
    ops: EgressOp[],
    nowMs: number,
    guard: { baseSeq: number },
    block: EgressFoldBlockWrite | null,
    nudgeJson?: string | null,
    nudgeRow0Json?: string | null,
): EgressViewRow[] {
    return db.transaction(() => {
        const stamped = egressAppendTurnBody(db, sessionId, ops, nowMs, guard, nudgeJson, nudgeRow0Json);
        if (block !== null && block.ops.length > 0) {
            egressBlockAppendBody(db, sessionId, block.ops, block.kstateJson ?? null, nowMs);
        }
        // #9151: the 6 bounded kernel CONSTANTS ride session_ext, atomic with
        // the fold. A crash between the fold commit and a separate constants
        // write would leave timestampsHighWaterRefSeq stale and reopen the ref
        // attribute window on the next restart (a cache-prefix break), so the
        // constants MUST land in this same transaction. Constants are
        // structurally small (6 bounded fields), so the store-level
        // serializeExtValue 4 MB ceiling is not re-checked here — this path is
        // bounded by construction.
        if (block !== null && block.constants !== undefined && Object.keys(block.constants).length > 0) {
            db.prepare(
                "INSERT INTO session_ext (session_id, key, value_json, updated_at) VALUES (?, ?, ?, ?) " +
                    "ON CONFLICT (session_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            ).run(sessionId, KSTATE_CONSTANTS_KEY, JSON.stringify(block.constants), nowMs);
        }
        return stamped;
    });
}
