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
import { egressBlockAppendBody } from "./egress-block.js";
import type { EgressOp, EgressViewRow } from "./egress-state.js";
import { egressAppendTurnBody } from "./egress-state.js";

/** The block-plane half of a fold write, ready to append: the diffed block
 *  ops plus the kstate residual sidecar to store with them. */
export interface EgressFoldBlockWrite {
    ops: EgressBlockOp[];
    kstateJson: string | null;
}

/** One transaction, both planes: the message batch (`ops`, may be empty)
 *  followed by the block batch (`block`, null or empty ops = nothing to do).
 *  `guard.baseSeq` is the op_seq the caller's message view was at — same
 *  contract as egressAppendTurn. Returns the stamped message view the tables
 *  now hold (same as egressAppendTurn). */
export function egressAppendFoldTurn(
    db: SqliteDatabase,
    sessionId: string,
    ops: EgressOp[],
    nowMs: number,
    guard: { baseSeq: number },
    block: EgressFoldBlockWrite | null,
): EgressViewRow[] {
    return db.transaction(() => {
        const stamped = egressAppendTurnBody(db, sessionId, ops, nowMs, guard);
        if (block !== null && block.ops.length > 0) {
            egressBlockAppendBody(db, sessionId, block.ops, block.kstateJson, nowMs);
        }
        return stamped;
    });
}
