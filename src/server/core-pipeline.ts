// #9174 — the ONE shared middle layer of the request pipeline (record seam).
//
// Before this module the four wire lanes (prepare-openai / prepare-anthropic /
// prepare-google / prepare-responses) each carried their OWN byte-for-byte copy
// of the egress recording seam: the deferred-booking handler (#8970) and the
// record leg (recordEgressTurnSafely → syncCarrierRidsFromLedger →
// rebuildCoreFromLog → serve-from-log). Changing any of them meant editing four
// places and always missing at least one. These two functions are that seam,
// extracted ONCE; the lanes call them.
//
// What stays in the lanes (deliberately):
//   - the wire→core parse and the core→wire render (inbound/outbound),
//   - the openai record leg, which is a DIFFERENT shape (recordEgressTurn
//     direct + rebuildOutboundFromLog + egressServedFromLog + an inner
//     try/catch) — it reuses makeEgressDeferHandler but keeps its own body,
//   - the fault ladder (per-lane: the typed-fault sets genuinely differ by
//     what each lane can reach, and the F-C re-decode tail is protocol-specific).

import { recordEgressTurnSafely, egressBlockLedgerFor, egressTruncationRids, type EgressAuthorityOutcome } from "./egress-lane-io.js";
import { registerEgressPending, migrateEgressPendingForRefold, type EgressPendingTurn } from "./egress-pending.js";
import { syncCarrierRidsFromLedger, type Session } from "../session.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import type { BiliMessage } from "acp-kernel/wire";

/** The log funnel every lane already passes around (egress-lane-io.ts keeps
 *  its LaneLog private; the signature is identical). */
type LaneLog = (level: string, msg: string) => void;

/** The exact callback type recordEgressTurnSafely expects for deferTo,
 *  derived from the source so it can never drift from the record seam. */
type EgressDeferHandler = NonNullable<Parameters<typeof recordEgressTurnSafely>[2]["deferTo"]>;

// ---------------------------------------------------------------------------
// 1. The deferred-booking handler (#8970) — was five byte-identical copies.
// ---------------------------------------------------------------------------

/** Build the deferTo callback handed to the record leg. The record seam buffers
 *  this turn's req batch as the session's pending turn instead of appending it;
 *  the reply flushes it at res-done (save()).
 *
 *  #8970 (review HIGH-1): an overflow refold re-prepares the SAME round, so the
 *  pending is migrated in place (migrateEgressPendingForRefold) and the reply's
 *  handle stays valid; a non-reprepare register against the same tail is the
 *  TOCTOU resend, which register's eviction drops as stale.
 *
 *  The handler also reports the largest non-res insert rid in the batch, which
 *  the caller keeps as the ack watermark (egressPendingMaxRid). */
export function makeEgressDeferHandler(args: {
    sessionId: string;
    egressTailKey: string;
    isReprepare: boolean;
    setPending: (handle: EgressPendingTurn, maxRid: number | undefined) => void;
}): EgressDeferHandler {
    const { sessionId, egressTailKey, isReprepare, setPending } = args;
    return (batch) => {
        const migrated = isReprepare ? migrateEgressPendingForRefold(sessionId, egressTailKey, batch) : undefined;
        const handle = migrated ?? registerEgressPending(sessionId, batch, egressTailKey);
        let maxRid: number | undefined;
        for (const op of batch.ops) if (op.type === "I" && op.rid > 0 && op.direction !== "res" && (maxRid === undefined || op.rid > maxRid)) maxRid = op.rid;
        setPending(handle, maxRid);
    };
}

// ---------------------------------------------------------------------------
// 2. The record leg (form A) — was three near-identical copies (google,
//    anthropic, responses). openai's leg is a different shape and stays inline.
// ---------------------------------------------------------------------------

/** Record this turn through the egress op-log seam and serve the rebuilt view
 *  back through onRebuilt. This is the whole "ledger record + outbound
 *  rebuild" step the lanes used to duplicate.
 *
 *  Gate (#7574): when the authority resolved a base but its recordCore is null
 *  (a resolve that refused to hand this turn a recordable view — damaged log or
 *  armed probe failure), the flow is NOT written; return false and let the lane
 *  keep its own core (the retry self-heals).
 *
 *  On a successful record the carrier rids are backfilled from the booked
 *  ledger (#9004: the carrier binds by rid, not msgid), and — only on an
 *  authoritative turn (armed + swap applied) — the outbound is rebuilt from the
 *  log and handed to onRebuilt so the lane renders ITS wire shape from the
 *  rebuilt core. A null rebuild on an authoritative turn is a ledger/outbound
 *  desync and is NOT swallowed here: recordEgressTurnSafely rethrows the typed
 *  faults and the lane's catch ladder surfaces them loudly.
 *
 *  Returns whether the turn was recorded (recorded !== null), which the lane
 *  stores as egressRecordOk for the ack gate. */
export function recordEgressLaneTurn(args: {
    st: Parameters<typeof recordEgressTurnSafely>[0];
    sessionId: string;
    session: Session;
    log: LaneLog;
    egressAuth: EgressAuthorityOutcome | null;
    egressArmed: boolean;
    egressSwapApplied: boolean;
    incrementalResend: boolean;
    /** The kernel's OUTPUT this turn, in the shape recordEgressTurn expects
     *  (the caller applies withoutTurnSeparators when its core still carries
     *  turn separators; the responses core is pre-cleaned). */
    conversation: readonly BiliMessage[];
    systemText: string;
    chainDeclared?: boolean;
    deferTo: EgressDeferHandler;
    onRebuilt: (rebuilt: BiliMessage[]) => void;
}): boolean {
    const { st, sessionId, session, log, egressAuth, egressArmed, egressSwapApplied, incrementalResend, conversation, systemText, chainDeclared, deferTo, onRebuilt } = args;
    if (egressAuth !== null && egressAuth.recordCore === null) return false;
    const recorded = recordEgressTurnSafely(st, sessionId, {
        prev: egressAuth !== null && egressAuth.base.length > 0 ? egressAuth.base : undefined,
        baseSeq: egressAuth?.baseSeq ?? 0,
        incrementalResend,
        conversation,
        systemText,
        log,
        blockLedger: egressBlockLedgerFor(session),
        armed: egressArmed,
        chainDeclared,
        truncatedRids: egressTruncationRids(session.state),
        deferTo,
    });
    if (recorded !== null) syncCarrierRidsFromLedger(session, recorded);
    if (recorded !== null && egressSwapApplied) {
        const rebuilt = rebuildCoreFromLog(recorded);
        if (rebuilt !== null) onRebuilt(rebuilt);
    }
    return recorded !== null;
}
