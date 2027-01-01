import type { EgressBlockLedgerInput } from "../storage/egress-block.js";
import type { EgressOp, EgressViewRow } from "../storage/egress-state.js";
import type { EgressOpLogStore } from "../storage/egress-record.js";

/**
 * #8970: deferred req booking — the in-memory pending registry.
 *
 * The issue's final rule (owner, 2026-12-20): a turn's req rows are NOT
 * appended at prepare time anymore. They are computed exactly as before
 * (rids allocated from the frontier, guards, citation stamps — all identical),
 * but the append is DEFERRED: the batch is buffered here and lands in the
 * flow only when the turn's res reaches done (handoff-response save()).
 * An interrupted / aborted / errored turn never lands, and a process restart
 * drops the buffer with the process — the client re-sends from the last
 * booked res baseline, and an unbooked message simply does not exist for the
 * ledger (owner ruling Q1=a: passive non-recognition, no reconciliation).
 *
 * Keying is by the per-turn HANDLE object, not by session.stats.requests:
 * the pending is registered deep inside prepare (recordEgressTurn), while
 * the reply capturing the request counter is created later (relay.ts), and a
 * concurrent turn's prepare can bump the counter in between — a counter key
 * would mismatch and could flush the WRONG turn's batch. The handle travels
 * prepare → Prepared.egressPendingHandle → createHandoffReply → save()/
 * mintEarly()/foldEarly() by reference identity: race-free by construction.
 *
 * Concurrency: several pendings may coexist per session (concurrent turns
 * with different tails are NOT resends — they pass). Rids of concurrent
 * pending batches may overlap (each diffed against a stale frontier) — that
 * is safe by design: only ONE flush per op_seq generation can pass the CAS
 * guard (appendTurnBody), the loser's save() skips the whole turn (warn +
 * the existing echo re-record self-heal class), so overlapping speculative
 * rids never both land. A leak (prepare registered a pending but no reply
 * ever settled it — mid-prepare crash between register and forward) is
 * bounded by the per-session eviction cap below.
 */

type EgressPendingBatch = {
    /** The turn's req-side ops — fully computed AND stamped at prepare time. */
    ops: EgressOp[];
    /** The op_seq the batch was diffed against (the CAS guard at flush). */
    baseSeq: number | undefined;
    nowMs: number;
    /** The view the batch was diffed against (replay base at flush). */
    prev: EgressViewRow[];
    /** The block ledger input when the turn carries one (fold write path). */
    ledger: EgressBlockLedgerInput | undefined;
    /** #9689 phase A: the turn's post-turn nudge JSON (session.state.nudge),
     *  carried through the deferred batch so the res-done flush persists it
     *  (egress_flow.nudge + session_ext kstate:nudge) exactly like the direct
     *  path. Optional: absent = this turn does not persist nudge. */
    nudgeJson?: string;
};

export type EgressPendingTurn = EgressPendingBatch & {
    sessionId: string;
    /** Key of the request conversation tail — the resend-rejection matcher:
     *  a request whose tail key equals an in-flight pending turn's is a
     *  resend and is rejected while the res is not done (#8970 「不收」). */
    tailKey: string;
    /** The speculative res rid minted by mintEarly (null until the first text
     *  chunk). #9886: the res row lands on exactly this rid at save() via an
     *  EXPLICIT rid (recordEgressGenerationOrphanEx's rid arg), NOT the diff's
     *  natural allocation — a mid-turn compress fold can pre-flush this turn's
     *  req batch and book its carrier ABOVE this rid (bookEgressCompressFold's
     *  inflightRidFloor yields to every in-flight resRid), so the natural
     *  allocation would overshoot. The fold's carrier yields to this in-flight
     *  number; this rid was RESERVED (the wire tag cites it) but never issued,
     *  so the one-shot guard's issued-set check (egress-state.ts) admits it. */
    resRid: number | null;
    createdAtMs: number;
    /** #9886: set by the fold's pre-flush (preFlushEgressPendingForFold) once it
     *  has appended this turn's req batch (block batch included). save() /
     *  finalizeStream() then SKIP the req re-append — a re-append would re-ride
     *  the stale baseSeq CAS (refused → the whole turn suppressed → the reply
     *  row lost, the #9886 failure) and re-ride the block batch — and book the
     *  res rows on the CURRENT view instead. The ops stay on the pending (NOT
     *  drained) so a concurrent re-append is still CAS-guarded (#9756's
     *  double-write protection is untouched); this flag is the "already
     *  flushed" signal only. */
    reqFlushed?: boolean;
    /** #9214: when set, the res-done commit clears the threads fold re-anchor
     *  flag (THREADS_REANCHOR_KEY) after the batch is appended — a failed
     *  forward leaves the flag set so the retry re-CREATEs the thread. */
    threadsReanchorClear?: boolean;
    /** #9382: when set, the res-done commit clears the responses delta-lane
     *  fold re-anchor flag (RESPONSES_REANCHOR_KEY) after the batch is appended
     *  — a failed forward leaves the flag set so the retry re-CREATEs. */
    responsesReanchorClear?: boolean;
};

/** Eviction cap per session: a registered-but-never-settled pending (mid-
 *  prepare crash between register and reply) leaks until evicted. Eight
 *  concurrent in-flight turns on one session is already pathological; the
 *  oldest entries go first. */
const MAX_PENDING_PER_SESSION = 8;

/** sessionId → pending turns in registration order. */
const pendingBySession = new Map<string, EgressPendingTurn[]>();
/** Handle (the turn object itself) → turn, for O(1) lookup by reference. */
const pendingByHandle = new Map<EgressPendingTurn, EgressPendingTurn>();

/** Register a pending turn. The returned object IS the handle the reply
 *  carries (reference identity — see module doc). */
export function registerEgressPending(sessionId: string, batch: EgressPendingBatch, tailKey: string): EgressPendingTurn {
    const turn: EgressPendingTurn = { ...batch, sessionId, tailKey, resRid: null, createdAtMs: Date.now() };
    let list = pendingBySession.get(sessionId);
    if (list === undefined) { list = []; pendingBySession.set(sessionId, list); }
    // #8970: a same-tail register reaching here is a TRUE CONCURRENT resend
    // that slipped through the prepare-top matcher's TOCTOU window (refold
    // migrates in place instead — see migrateEgressPendingForRefold). Drop
    // the stale entry: the latest attempt wins, the evicted one's save
    // suppresses itself (Q1-a self-heal class). Leaving a dead attempt's tail
    // behind would let it reject a later legitimate resend of the same tail
    // forever.
    for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].tailKey === tailKey) { pendingByHandle.delete(list[i]); list.splice(i, 1); }
    }
    list.push(turn);
    pendingByHandle.set(turn, turn);
    while (list.length > MAX_PENDING_PER_SESSION) {
        const evicted = list.shift();
        if (evicted !== undefined) pendingByHandle.delete(evicted);
    }
    return turn;
}


/** #8970 (review HIGH-1): overflow refold (#1195) re-prepares the SAME round
 *  with the SAME tailKey (the parsed body is reused; isReprepare only skips
 *  the in-flight matcher). Migrating the existing same-tail pending IN PLACE
 *  keeps the reply's handle valid — the wrapper built the reply from the
 *  original handle, and the refolded Prepared's handle never reaches it. A
 *  fresh register would evict the old entry (same-tail) and orphan the reply
 *  on a dead handle: the completed turn would book nothing. Returns the
 *  migrated turn (same object, batch fields replaced) or undefined when no
 *  same-tail pending exists (caller registers fresh). */
export function migrateEgressPendingForRefold(sessionId: string, tailKey: string, batch: EgressPendingBatch): EgressPendingTurn | undefined {
    const list = pendingBySession.get(sessionId);
    if (list === undefined) return undefined;
    for (const turn of list) {
        if (turn.tailKey === tailKey) {
            turn.ops = batch.ops;
            turn.baseSeq = batch.baseSeq;
            turn.nowMs = batch.nowMs;
            turn.prev = batch.prev;
            turn.ledger = batch.ledger;
            // #9886 review: reqFlushed describes the CURRENT ops. A refold
            // migration swaps in a fresh (not-yet-flushed) batch, so reset it —
            // otherwise a save() after a same-round re-prepare would skip
            // appending the new batch (stale reqFlushed=true from the first
            // attempt's fold) and strand the req rows.
            turn.reqFlushed = false;
            return turn;
        }
    }
    return undefined;
}

/** save() (res done): take this turn's pending batch for flushing. The entry
 *  is REMOVED before the caller appends — a flush that throws (CAS moved /
 *  corrupt) leaves nothing behind on purpose: the turn's rows re-record via
 *  the next turn's echo (the existing self-heal class), and a retry of the
 *  same batch could never pass the stale CAS guard anyway. Returns undefined
 *  when the handle was already taken / cleared / evicted. */
export function takeEgressPending(handle: EgressPendingTurn | undefined): EgressPendingTurn | undefined {
    if (handle === undefined) return undefined;
    const p = pendingByHandle.get(handle);
    if (p === undefined) return undefined;
    pendingByHandle.delete(handle);
    const list = pendingBySession.get(p.sessionId);
    if (list !== undefined) {
        const i = list.indexOf(p);
        if (i >= 0) list.splice(i, 1);
        if (list.length === 0) pendingBySession.delete(p.sessionId);
    }
    return p;
}

/** #9756: this session's registered pending turns, newest first (a COPY —
 *  mutation goes through the handles). The fold booking's pre-flush uses this
 *  as its fallback target set when the caller has no per-request handle
 *  (the tool-API / preflight compress paths build no reply and register no
 *  pending themselves — but a concurrent in-flight model request's pending
 *  may still be buffered, and folding past it is what would strand its rid
 *  numbers). Registered order is oldest-first, so the list is reversed:
 *  newest first — the freshest batch's baseSeq is the one most likely to
 *  still pass the CAS guard. */
export function listEgressPendingForSession(sessionId: string): EgressPendingTurn[] {
    const list = pendingBySession.get(sessionId);
    if (list === undefined) return [];
    return [...list].reverse();
}

/** foldEarly()/discard() (interrupted turns): drop this turn's pending — the
 *  turn never reached res-done, so nothing may ever land. Returns true when
 *  an entry was dropped. */
export function clearEgressPending(handle: EgressPendingTurn | undefined): boolean {
    if (handle === undefined) return false;
    const p = pendingByHandle.get(handle);
    if (p === undefined) return false;
    pendingByHandle.delete(handle);
    const list = pendingBySession.get(p.sessionId);
    if (list !== undefined) {
        const i = list.indexOf(p);
        if (i >= 0) list.splice(i, 1);
        if (list.length === 0) pendingBySession.delete(p.sessionId);
    }
    return true;
}

/** The resend-rejection matcher (#8970 「不收」): true when an in-flight
 *  pending turn exists for the session whose request tail key equals
 *  tailKey — a resend of the in-flight turn arriving before its res is done.
 *  A different tail (subagent fan-out, title generation, a genuine new turn)
 *  never matches and passes. */
export function findEgressPendingResend(sessionId: string, tailKey: string): boolean {
    const list = pendingBySession.get(sessionId);
    if (list === undefined) return false;
    return list.some((p) => p.tailKey === tailKey);
}

/** mintEarly: record the speculative res rid once the first text chunk minted
 *  a wire tag for it. */
export function setEgressPendingResRid(handle: EgressPendingTurn | undefined, resRid: number): boolean {
    if (handle === undefined) return false;
    const p = pendingByHandle.get(handle);
    if (p === undefined) return false;
    p.resRid = resRid;
    return true;
}

/** The rid frontier a deferred turn's speculations must sit above: the store's
 *  issued max UNION THIS TURN'S OWN pending I rids (the rows the flush is
 *  about to append). mintEarly's speculative res rid = this + 1.
 *
 *  Only THIS turn's pending counts: a concurrent turn's pending rids are not
 *  in the log and its flush either wins or loses the CAS race — when this
 *  turn's flush succeeds, the store frontier is exactly what this turn's
 *  natural allocation saw at prepare time plus its own rids. Mixing in other
 *  pendings would over-estimate and dangle the wire tag. */
export function egressPendingFrontier(sessionId: string, handle: EgressPendingTurn | undefined, store: EgressOpLogStore): number {
    let frontier = typeof store.egressStateMaxRid === "function" ? store.egressStateMaxRid(sessionId) : 0;
    const p = handle === undefined ? undefined : pendingByHandle.get(handle);
    if (p !== undefined) {
        for (const op of p.ops) {
            if (op.type === "I" && typeof op.rid === "number" && op.rid > frontier) frontier = op.rid;
        }
    }
    return frontier;
}

/** True when this turn's pending batch carries at least one I row — the
 *  mintEarly empty-view gate must see the pending rows or a create/bootstrap
 *  turn (nothing booked yet) would never mint a res tag. */
export function hasEgressPendingRows(handle: EgressPendingTurn | undefined): boolean {
    if (handle === undefined) return false;
    const p = pendingByHandle.get(handle);
    return p !== undefined && p.ops.some((op) => op.type === "I");
}
