/**
 * The upstream PLANNING leg of the egress record (#9609, owner ruling —
 * 增删改由上游精确下发): decide WHICH rows are added, updated or deleted, and
 * hand the record leg (src/storage/egress-record.ts) a resolved
 * {prev, next, ops} batch. Every derivation lives here — view build, echo
 * reconciliation, dispatch, chain guard, tag-only filter — so the record leg
 * stays a pure record+detect function.
 */

import { buildEgressViewRows, egressEchoContentEq } from "../storage/egress-view.js";
import { EgressInvariantFaultError, isIdRemintU, isKernelTruncationU, isReasoningBlankU, isServerIdMigrationU, type EgressOpLogStore, type EgressRecordArgs, type EgressSourceMsg } from "../storage/egress-record.js";
import { buildCreateReanchorOps, buildFoldOps, buildReconcileOps, EGRESS_H_ROOT_RE, EGRESS_R_ROOT_RE, EGRESS_SYSTEM_MSGID, EGRESS_TOOLS_RID, EgressChainAnchorError, EgressIdentityFaultError, upsertEgressRows, type EgressOp, type EgressViewRow } from "../storage/egress-state.js";
import { isResponsesTurnSeparatorId } from "../turn-separator.js";
import type { EgressBlockLedgerInput } from "../storage/egress-block.js";

/** Pull the canonical content-hash id (`bytes.id`) out of a recorded row's
 *  bytes. Used by the identity-only reconcile pass (#8953): the bytes id is
 *  the row's identity handle — an `r<rid>` id binds an echoed row to its
 *  ledger row, an `h_` id is a hard fault (broken identity chain), and a
 *  missing id means the row carries no identity at all. Returns undefined for
 *  non-object bytes (the system row) or rows without a string id. */
function egressRowBytesId(bytes: string): string | undefined {
    if (typeof bytes !== "string" || bytes.length === 0 || bytes.charCodeAt(0) !== 123 /* '{' */) return undefined;
    let obj: unknown;
    try {
        obj = JSON.parse(bytes);
    } catch {
        return undefined;
    }
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return undefined;
    const id = (obj as Record<string, unknown>).id;
    return typeof id === "string" && id.length > 0 ? id : undefined;
}

/** #8953 (owner ruling 2026-12-19): identity-only absorption — no content
 *  guessing, no orphan pool. A resent entry is absorbed back onto its ledger
 *  row ONLY through a server identity channel: the leading rid tag
 *  (declaredRid) or a server-issued `r<rid>` bytes.id — content is used solely
 *  as a CONFIRMATION (drift → not absorbed). The three content-guessing
 *  fallbacks are retired:
 *   - the h_ fingerprint "orphan pool" and the h_ full-table content match: an
 *     h_ id in the echo stream means the identity chain broke (ingress stamps
 *     r<rid>, never h_) → hard fault, never a guess at which row it is;
 *   - the client-id absorption branch: a client id is not a server identity —
 *     such rows flow to the diff as ordinary entries.
 *  A row with NO identity at all (no rid tag, no bytes id) is a hard fault too:
 *  the ledger never receives a "looks successful" row it cannot locate. The
 *  matched row keeps the recorded direction — the diff emits no op for it, so
 *  a row's birth direction is never rewritten. Mutates `next` in place. */
function reconcileEchoedOrphans(sessionId: string, prev: EgressViewRow[], next: EgressViewRow[]): void {
    const prevByRid = new Map<number, EgressViewRow>();
    for (const row of prev) {
        if (typeof row.rid === "number" && row.rid >= 1 && !prevByRid.has(row.rid)) prevByRid.set(row.rid, row);
    }
    // Owner directive 2026-12-19 (no echo in the ledger): a row that comes back
    // declaring its rid in the leading tag — or an untagged full-resend row
    // whose content equals a live row once the tag layer and the server-managed
    // id are ignored — IS that live row. Adopt the recorded row's identity
    // (rid, msgid, direction) AND bytes, so the rid-only upsert sees an
    // identical row and emits nothing: the echoed prefix is cut away by rid,
    // only the fresh tail enters.
    const consumedPrev = new Set<number>();
    for (const row of next) {
        if (row.msgid === EGRESS_SYSTEM_MSGID) continue;
        if (row.declaredRid !== undefined) {
            const hit = prevByRid.get(row.declaredRid);
            if (hit === undefined || consumedPrev.has(hit.rid!) || hit.msgid === EGRESS_SYSTEM_MSGID) continue;
            // #8908 migration (review Finding 1): a res row recorded BEFORE the
            // `dir` attribute carries a dir-less tag; echoed back it computes
            // direction "req" (buildEgressViewRows), so the direction guard below
            // would reject it and re-record a duplicate res row. A row that
            // DECLARES a res ledger row's rid and content-matches it IS that res
            // row coming home — absorb it (adopt 'res'). A req migration's ledger
            // row is 'req', so it is NOT absorbed here and still reaches the diff
            // as a U op (#8781 convergence guarantee preserved).
            if (hit.direction === "res" && egressEchoContentEq(hit.bytes, row.bytes)) {
                row.rid = hit.rid;
                row.msgid = hit.msgid;
                row.direction = hit.direction;
                row.bytes = hit.bytes;
                consumedPrev.add(hit.rid!);
                continue;
            }
            if (hit.direction !== undefined && row.direction !== undefined && hit.direction !== row.direction) continue;
            // #8908: ONLY a res echo is absorbed here. A req row coming back
            // (including a legacy h_→r<rid> id migration) is a real event the
            // diff must handle (a U op, exempted by isIdRemintU — any id-only
            // change, #9013) — not an echo to swallow. Absorbing req rows would
            // erase the migration U and break the #8781 convergence guarantee.
            if (row.direction !== "res") continue;
            if (!egressEchoContentEq(hit.bytes, row.bytes)) continue;
            row.rid = hit.rid;
            row.msgid = hit.msgid;
            row.direction = hit.direction ?? row.direction;
            row.bytes = hit.bytes;
            consumedPrev.add(hit.rid!);
            continue;
        }
        // #8953 (owner ruling 2026-12-19): identity is the ONLY absorption
        // channel — the three content-guessing fallbacks are gone.
        const bid = egressRowBytesId(row.bytes);
        // #8949: a row with NO identity at all (no rid tag, no bytes id, no
        // client msgid) is no longer a fault — the codec mints "" on the plane
        // (the retired acp_flow placeholder's role), and such a row is a BIRTH:
        // it flows to the diff as an ordinary new entry, numbered fresh above
        // the frontier. It is still never content-absorbed (absorption stays
        // rid-only: declaredRid above, r<rid> below) — #8953's no-guessing rule
        // is unchanged; only the "identity-less row is a hard fault" clause is
        // retired together with the placeholder it existed to catch.
        if (bid !== undefined && EGRESS_H_ROOT_RE.test(bid)) {
            // #8953 point 1: an h_ content-hash id in the echo stream means the
            // identity chain broke — ingress stamps r<rid>, never h_. Hard
            // fault; the retired "orphan pool" never guessed the row back.
            throw new EgressIdentityFaultError(
                `session ${sessionId}: echo row carries a content-hash id (${bid}) — row identity is the server-issued r<rid>; an h_ means the identity chain broke and there is no fingerprint fallback (#8953)`,
            );
        }
        // #8908 requirement 2.3 (server split-accept located BY RID, never
        // "一股脑全收"): a resend is absorbed ONLY when it carries a
        // server-issued `r<rid>` id, content used solely as confirmation. A
        // client id (u1), a flow placeholder (acp_flow), or any other id marks
        // a NEW message flowing to the diff; content-matching those would
        // swallow a fresh row that merely duplicates an existing line's text
        // (a user repeating "yes", re-reading the same file, an identical tool
        // result), corrupting it (old id + doubled tag) or silently dropping it
        // (ledger/host divergence → a later base handshake 400s the session).
        if (bid !== undefined && EGRESS_R_ROOT_RE.test(bid)) {
            // Server-issued r<rid>: bind to THAT exact ledger row by rid, confirm
            // by content (drift → not absorbed). Keeps the #8781 h_→r<rid> id
            // migration exemption (its incoming row carries r<rid>).
            const hit = prevByRid.get(Number(bid.slice(1)));
            if (hit !== undefined && hit.msgid !== EGRESS_SYSTEM_MSGID && !consumedPrev.has(hit.rid!) && egressEchoContentEq(hit.bytes, row.bytes)) {
                row.rid = hit.rid;
                row.msgid = hit.msgid;
                row.direction = hit.direction ?? row.direction;
                row.bytes = hit.bytes;
                consumedPrev.add(hit.rid!);
            }
        }
        // #8953 point 2: a client-id row (u1, a1, …) gets NO special absorption —
        // it flows to the diff as an ordinary entry (the per-row upsert binds by
        // rid; a fresh client-id row records fresh). A placeholder-id row
        // (acp_flow…) keeps its placeholder handle and also flows to the diff as
        // a new row (Finding 2: a genuinely new row duplicating existing text is
        // recorded fresh, never content-absorbed).
    }
}

/** Plan this turn's sparse ops: decide WHICH rows are added, updated or
 * deleted — the decision half of the old recordEgressTurnCore (#9609,
 * owner ruling — 记录函数只负责记录,增删改由上游精确下发). `prev` is
 * this turn's starting point — the previous turn's view when present,
 * otherwise a one-shot hydrate from the tables (owner ruling 7439-3: the
 * tables are the only state; there is no long-lived in-memory view cache).
 * `baseSeq` belongs with a caller-supplied `prev` (the op_seq that view
 * was read at); without it the guard is off (single-writer callers).
 *
 * planEgressTurn returns the resolved {prev, next, ops, ...} batch; the
 * record leg ({@link recordEgressTurn}) records + detects only — the
 * append, the in-place apply to the materialized live view (7773 — there
 * is no compaction step: the flow keeps every row forever) and the guard
 * against a log that moved since `baseSeq` was read are ONE transaction
 * (egressAppendTurn) there, and any EgressStateCorruptError /
 * EgressConcurrentWriteError propagates — the caller handles it per the
 * degrade ladder (no fuzzy fallback, KDD discipline). planEgressTurn +
 * recordEgressTurn together are the old recordEgressTurn. The dead
 * `refMap` field is dropped.
 */
export type EgressTurnPlanArgs = {
    store: EgressOpLogStore;
    sessionId: string;
    prev: EgressViewRow[] | undefined;
    /** op_seq `prev` was read at (enables the moved-log guard). */
    baseSeq?: number;
    conversation: readonly EgressSourceMsg[];
    systemText: string | undefined;
    /** #9275: the client's RAW system (A) for this turn — what the system
     *  row's `sys_in` carries (the sticky copy the pf-lane delta arm and the
     *  incremental lane read back as the client's system, NOT the assembled
     *  outbound). Omitted = legacy single-text stamp (`sys_in` = systemText,
     *  callers that do not hold the split). `""` is a DECLARED no-system:
     *  `sys_in` is left unwritten, never overwritten with the assembled text. */
    systemInput?: string;
    nowMs: number;
    /** #7664 (PR-A): when present (the egress-on latch is set), the
     *  in-memory kernel block set is diffed into the block ledger AFTER the
     *  flow append — the unified-leg recorder's twin, which egress-on
     *  sessions never run (their unified ingest is frozen). */
    blockLedger?: EgressBlockLedgerInput;
    /** #8098 (owner ruling 2026-12-02): the HARD gates run ONLY for armed turns.
     *  Since the #8880 single-channel flip only the plugin lane arms (plane on,
     *  not a side request). #8908: the structural diff is gone — every normal
     *  turn (armed or not) records via the per-row rid upsert (no D), so the
     *  ONLY hard gate left is the armed U-check (accepted bytes frozen except
     *  the system row). Side requests, the anonymous proxy/idless lane and the
     *  internal fallback lanes stay unarmed → they skip that U-check and record
     *  the U; the rollout gate is install-global and must not brick them.
     *  (#8908 item-4: the old "permissive diff" fallback for these lanes is
     *  retired — there is no separate idle-lane diff branch left to clear.) */
    armed?: boolean;
    /** #8098: this turn is a REANCHOR (envelope cmd=create — the client's
     *  fresh truth after a reanchor/retry). #9298: an UNTAGGED create retires the
     *  prior round's rows via an explicit D+range (buildCreateReanchorOps) and
     *  re-enters fresh; a rid-TAGGED create keeps cited rows' identity via the
     *  bind-based pass (buildFoldOps). A fork child's first turn no longer
     *  re-anchors — #9302 cuts the child's egress ledger at the fork point, so
     *  there is no inherited tail to retire. */
    reanchor?: boolean;
    /** #9301: this turn is a RECONCILE — the client's anchor was BEHIND the last
     *  anchor the server issued (a reply's delivery was lost) and is being served
     *  from the client's anchor. `reconcileAnchorRid` is that anchor; the record leg
     *  retires ONLY the orphan rows booked after it (buildReconcileOps) and keeps the
     *  prefix the client still holds, instead of a whole-round re-anchor that would
     *  drop the prefix. Set together with reanchor=true (which exempts the chain guard
     *  and arms the D-gate). */
    reconcileAnchorRid?: number;
    /** #8908 pt 3: this record is the COMPRESS FOLD booking (plugin.ts books the
     *  fold into the flow at compress time, atomically with the eg block
     *  ledger). The fold is the ONE writer that retires rows, so it keeps
     *  diffEgressView's full diff — the D-run (retired cells) + the fresh summary
     *  I — instead of the normal path's no-D per-row upsert. U is never produced
     *  by the fold (only a bytes change turns an I into a U, and compress re-renders
     *  the summary carrier, it does not rewrite live rows). */
    fold?: boolean;
    /** #9021: this record is the INCREMENTAL-RESEND arm (#8966) re-recording
     *  the session's own ledger seed rows — skip the fork cutoff like the fold
     *  (the ack watermark lags a raw-client resend that never acks). */
    incrementalResend?: boolean;
    /** 2026-12-10 (owner ruling — previous_response_id as identity anchor): the
     *  caller declares this turn a CHAIN turn — the responses lane passes it
     *  when the body carries a non-empty previous_response_id, i.e. the client
     *  states the turn continues a response this server cannot resolve (no
     *  response-id registry exists; upstream resp ids are never persisted).
     *  When such a turn's diff would rewrite or retire existing rows
     *  (non-system U / any D), the declaration is unverifiable AND the record
     *  corrupts the ledger (tail-only vs full history — the permissive diff
     *  cannot tell "append" from "my history is now only this tail"): throw
     *  EgressChainAnchorError before any write. Clean full resends (I-only
     *  diffs, system-text churn) are unaffected. */
    chainDeclared?: boolean;
    /** #8921 (source-based): the set of ledger rids the KERNEL's own
     *  emergency-truncation latch (session.state.emergencyTruncateLatch)
     *  declared it clipped this session. The server maps the latch refs
     *  (m<ledgerSeq> = m<rid> on the egress plane) to rids and passes them in.
     *  A non-system U on one of those rids is server-side rendering, not client
     *  drift, and is exempt from the armed U-gate — by PROVENANCE (the kernel
     *  said it clipped this row), never by inspecting the bytes. Fail-closed:
     *  a rid the kernel never declared stays a fault. */
    truncatedRids?: ReadonlySet<number>;
    /** #9176: the set of ledger rids the KERNEL's reasoning-blank node declared
     *  it blanked in this compress (fold). The fold booking maps the kernel's
     *  declared refs (m<rid> on the egress plane) to rids and passes them in; a
     *  non-system U on one of those rids is exempt from the armed U-gate by
     *  PROVENANCE (the kernel blanked it), never by inspecting the bytes.
     *  Fail-closed: a rid the kernel never declared stays a fault. */
    reasoningBlankRids?: ReadonlySet<number>;
    /** #9689 phase A: the turn's post-turn nudge state, serialized by the
     *  caller (session.state.nudge). Threaded to the record leg so EVERY turn
     *  persists nudge into egress_flow.nudge + the session_ext kstate:nudge
     *  fast-path key (was fold-only → a plain turn's nudge delta was lost on
     *  restart). Optional: absent = this turn does not persist nudge. */
    nudgeJson?: string;
    /** #9801: the client's RAW tool-declaration bytes for the tools head row
     *  (egress-tools). Omitted = no tools row this turn. The proxy-injected bili
     *  tools are NOT stored — only the client's own declaration, byte-faithful. */
    toolsInput?: string;
    /** #8970 (deferred req booking — the issue's final rule: book the req
     *  only at res done): when present (and the turn is not a compress fold),
     *  the append does NOT run at prepare time. The fully-computed batch
     *  (ops + CAS baseSeq + diff base) is handed to the callback — the caller
     *  buffers it as the session's pending turn (src/server/egress-pending.ts)
     *  — and the PROJECTED view (the replay the append would have produced)
     *  is returned in its place, so the outbound rebuild consumes it exactly
     *  like a stamped view. The batch lands in the flow when the turn's res
     *  reaches done (the caller flushes from save()); an interrupted turn
     *  never lands, and a restart drops the in-memory buffer with the
     *  process. The compress fold (fold:true) is never deferred: the
     *  compression already happened and its booking must not be rollbackable. */
    deferTo?: (batch: {
        ops: EgressOp[];
        baseSeq: number | undefined;
        nowMs: number;
        prev: EgressViewRow[];
        ledger: EgressBlockLedgerInput | undefined;
        projected: EgressViewRow[];
        nudgeJson: string | undefined;
    }) => void;
};

/** #9609 (owner ruling — "记录函数只负责记录,增删改由上游精确下发"): the
 * DECISION leg — the whole "which rows get added / deleted / updated"
 * computation, moved here from the old recordEgressTurnCore: hydrate
 * `prev`, build the view, run the separator gate + echo reconciliation,
 * dispatch I/U/D (reconcile / reanchor / fold / upsert), enforce the chain
 * guard, drop tag-only U. Writes NOTHING — returns the resolved record-leg
 * input for {@link recordEgressTurn}. */
export function planEgressTurn(args: EgressTurnPlanArgs): EgressRecordArgs {
    const { store, sessionId, conversation, systemText, nowMs } = args;
    let prev = args.prev;
    let baseSeq = args.baseSeq;
    if (prev === undefined) {
        // Cursor first, view second: a writer landing in between makes the
        // guard refuse this turn instead of stacking ops on a moved log.
        baseSeq = store.egressStateMaxSeq(sessionId);
        prev = store.egressStateView(sessionId);
    }
    // #8804: the #8098/#8514 re-base guard (h_ 400 on a host-id ledger) is
    // retired with the pin mechanism — it protected the dual-identity system
    // (client msgid pinned onto rows vs server rid). Row identity is the rid
    // alone now; buildEgressViewRows demotes hash ids to the "" sentinel.
    const next = buildEgressViewRows(conversation, systemText, args.toolsInput);
    // #9121 (owner directive 2026-12-22): the flow table stores REAL HISTORY
    // ONLY. The Responses ordering repair's turn separators (acp_turn_sep_*)
    // are OUTBOUND-ONLY markers (src/turn-separator.ts: "exclude them
    // everywhere coverage is stored or compared"); their ids are per-turn
    // position numbers that reset to _1 every round, so recording them booked
    // the same id under a fresh rid every turn — rid inflation, #9029
    // collisions, ts drift. This seam is the one gate every REQUEST-
    // conversation write funnels through (the generation-side direct appends
    // — orphan bytes, res-tag mints, handoff batches — carry only
    // server-produced output, which never contains separators): a separator
    // row reaching here is a caller bug — throw loudly (rule 0, no silent
    // booking), never write.
    for (const row of next) {
        if (isResponsesTurnSeparatorId(row.msgid)) {
            throw new EgressInvariantFaultError(
                `egress record refused: turn separator row ${row.msgid} reached the flow writer — ` +
                `ordering separators are OUTBOUND-ONLY (src/turn-separator.ts); the caller must ` +
                `strip them (withoutTurnSeparators) before recordEgressTurn (#9121)`,
            );
        }
    }
    // #8953 identity-only reconcile: absorb a resend onto its ledger row by rid
    // ONLY (leading rid tag or r<rid> bytes.id, content as confirmation). An h_
    // id or an identity-less row is a hard fault — no content-guessing fallback.
    reconcileEchoedOrphans(sessionId, prev, next);
    // #8767 (owner ruling 2026-12-17): the ledger freeze (applyEgressFreeze)
    // is retired — row identity is the rid alone. The diff's rid-first pass
    // (#8774) + structural matching locate the rows; the no-U contract below
    // drops any non-system U a drifted resend would produce. Nothing is
    // paired or frozen before the diff anymore.
    // ridHighWater: row ids (2026-11-28: = message numbers) continue from
    // the flow's MAX(rid) — ids never reuse, a retired row's rid stays
    // spent forever, and an I takes a FRESH number above every number ever
    // issued — the old cited-number collision class is impossible.
    // #8774: rid-first identity. A reanchor (create) turn that declares NO row
    // identities retires every existing row and enters the create's rows fresh;
    // a turn whose rows carry rid tags keeps their identity (tagged rows keep
    // their rid, rows the create does not cite retire via the D-run).
    // #8908: the record leg's per-row upsert REPLACES diffEgressView's full
    // structural diff on the NORMAL (non-reanchor) path. Each next row binds to
    // its prev counterpart BY RID ALONE (the leading acp tag's declared rid,
    // else the server-issued r<rid> the ingress leg stamped onto the row); a
    // bound row whose bytes changed emits U, an unbound row enters fresh (I)
    // above the frontier with a dense/monotonic/never-reused rid. NO D is ever
    // emitted here — a row the client trimmed simply leaves the next view and
    // is NEVER traversed, so the old D-gate's "the client deleted history it
    // was told to keep" fault (#8098) is retired with it (issue #8908 pt 5).
    // Retirement (D) is produced ONLY by the compress fold (#8896). The rid
    // allocation + the two binding guards (#8841 direction, #8841 fork cutoff —
    // #9013 retired msgid agreement: the rid IS the identity). NOTE (#9021):
    // this upsert path binds RID-FIRST (r.rid ?? r.declaredRid — the server
    // stamp is the sole numbering authority, #9030), whereas diffEgressView
    // (the reanchor/fold path) stays TAG-FIRST (r.declaredRid ?? r.rid — client
    // tag rows on reanchor genuinely carry no server rid). The two therefore no
    // longer mirror exactly for rows carrying both rids; the incremental arm
    // (#8966) records through upsert, so #9021's bind divergence is fixed there.
    // diff's tag-first bind is deliberate and out of #9021's scope.
    //
    // #9298 (owner ruling 2026-12-25): the general structural-diff engine
    // (diffEgressView) is REMOVED. Retirement is now explicit and shaped by the
    // caller's knowledge of WHY a round retires rows:
    //  - CREATE / REANCHOR (envelope cmd=create), UNTAGGED (no next row declares
    //    a rid): a fresh truth — the caller KNOWS it retires the whole prior
    //    round, so buildCreateReanchorOps emits ONE explicit D+range over the
    //    non-system prev rows and enters the create's rows fresh. No structural
    //    diff; the system carrier (rid 0) is never in the retired span (#9275).
    //  - CREATE / REANCHOR, rid-TAGGED (a next row declares a rid): cited rows
    //    keep their identity — only the bind-based pass expresses that, so it uses
    //    buildFoldOps (the former diffEgressView, now system-row-exempt).
    //  - COMPRESS FOLD booking (args.fold, the test-only view path): the ONE
    //    writer that retires covered cells uses buildFoldOps. The production
    //    compress fold is recordEgressFoldDelta → buildFoldDeltaOps (id-space),
    //    which never touched the view diff.
    //  - every other round: the no-D per-row upsert below.
    // A fork child's FIRST turn no longer re-anchors: #8908's forkReanchorPending
    // mark (and the retire-all D-run it drove) is removed with the diff engine —
    // that retire-all was the #7658 T2 prefix-loss source (it dropped the child's
    // untagged prefix). The child's first turn is now an ordinary upsert. #9302:
    // the fork itself CUTS the child's egress ledger at the fork point (view-prefix
    // copy of the parent's state up to the branch), so the child never inherits the
    // parent's post-branch tail — there is no tail to retire, and the first turn
    // binds the inherited prefix by rid and appends the branch fresh.
    const reanchor = args.reanchor === true;
    // #8908: the #8841 fork cutoff (sessions.egress_base_rid = the client ack
    // watermark) guards CLIENT binds — a fork child must never bind a fresh row onto
    // a post-fork-point occurrence. The COMPRESS FOLD BOOKING is not a client bind:
    // it is the server re-recording the session's OWN folded view, binding the
    // survivors (head/tail) by rid and retiring the covered cells. Applying the ack
    // cutoff here would reject any survivor whose rid sits above the ack (the tail,
    // after a fold) and re-mint it to a fresh rid — which the snapshot filter then
    // drops, losing the tail. So the fold binds by rid ALONE, with no cutoff.
    // #9021: the incremental-resend arm (#8966) re-records the session's OWN
    // ledger seed rows; like the compress fold it binds by rid alone with no
    // fork cutoff (the ack watermark lags a raw-client resend that never acks).
    const matchCutoffRid = (args.fold === true || args.incrementalResend === true) ? undefined : (store.getEgressBaseRid?.(sessionId) ?? undefined);
    const ridHigh = store.egressStateMaxRid?.(sessionId) ?? 0;
    // Untagged create = force-retire (no next row carries a declared rid); a tagged
    // create keeps cited rows' identity and takes the bind-based pass. Mirrors the
    // force-retire test in src/server/egress-lane-io.ts (#9298).
    const createIsUntagged = !next.some((r) => r.msgid !== EGRESS_SYSTEM_MSGID && r.declaredRid !== undefined);
    // #9301: a RECONCILE turn retires ONLY the orphan band (the rows booked after the
    // client's stale anchor) and keeps the prefix — an explicit, caller-shaped retire,
    // checked BEFORE the reanchor/fold/upsert paths. It sets reanchor=true too, which
    // exempts the chain-anchor guard below — a reconcile is a server-side repair of a
    // lost delivery, not a client-driven chain record. (The D-gate that once keyed on
    // reanchor was retired in #8908; reconcileAnchorRid must be tested first.)
    const ops: EgressOp[] = args.reconcileAnchorRid !== undefined
        ? buildReconcileOps(prev, next, ridHigh, args.reconcileAnchorRid)
        : reanchor
            ? (createIsUntagged
                ? buildCreateReanchorOps(prev, next, ridHigh)
                : buildFoldOps(prev, next, ridHigh, { matchCutoffRid }))
            : args.fold === true
                ? buildFoldOps(prev, next, ridHigh, { matchCutoffRid })
                : upsertEgressRows(prev, next, ridHigh, { matchCutoffRid });
    // 2026-12-10 (owner ruling — previous_response_id as identity anchor): the chain
    // anchor guard. A declared chain turn whose record diff would rewrite or
    // retire existing rows fails HERE — atomically, before any write, nothing
    // recorded — with the same 400-class treatment as the re-base guard above
    // (recovery: resend the full input without previous_response_id; the WS
    // lane's existing contract). The system row is exempt: its U is a
    // controlled update (the armed gate's only allowed U), never corruption.
    // Precedes the armed gate: this precise 400-class fault supersedes the
    // invariant assertion's 500 for the chain-declaration case.
    // #8774 (review B Minor-1): a REANCHOR turn is exempt. reanchor=true
    // means the diff is a server-side re-anchor, not a client-driven
    // tail-only chain record. The reanchor kind that reaches record with a
    // non-empty prev is the create bootstrap's internal re-prepare rounds
    // (the create fence serializes genuine creates under the session lock,
    // and a mid-session create faults envelope_create_not_first before
    // record). Round 1 of such a turn was never served, so retiring its
    // rows cannot break the client's chain view — and the guard's recovery
    // ("resend without previous_response_id") is unactionable on a create
    // anyway (the fence rejects the resend). Pre-fix, a create carrying
    // previous_response_id whose payload needed a preflight fold faulted 400
    // chain_anchor_unresolved on the in-pipeline re-prepare's force-retire
    // D-run — a false positive this PR introduced. The reachable re-prepare
    // is runPrepare(true) (the #5974 corrective probe / fold rebuild in
    // src/server.ts — isReprepare=true bypasses the create fence); since
    // #8784 the overflow-refold re-run carries isReprepare=true too (the
    // runPreparedPipeline thread in src/server/handle.ts), re-injecting its
    // envelope so record sees the client id channel — pre-fix the re-run ran
    // envelope-less and faulted envelope_required at record (the create fence
    // was never the blocker; with env undefined the fence block is skipped).
    // Client-driven chain
    // turns (reanchor=false) still fault exactly as the 2026-12-10 ruling
    // demands. #8921: the kernel's own emergency-truncation clip is exempt
    // from the U clause here exactly as it is at the armed gate below —
    // server-side rendering, not client drift; blocking it would reproduce
    // the permanent-500 loop on chain-declared sessions (the guard's
    // recovery advice does not stop the latch from re-clipping next turn).
    if (
        args.chainDeclared === true
        && args.reanchor !== true
        && ops.some((op) => op.type === "D" || (op.type === "U" && op.rid !== 0 && op.rid !== EGRESS_TOOLS_RID && !isServerIdMigrationU(op, prev) && !isIdRemintU(op, prev) && !isKernelTruncationU(op, args.truncatedRids) && !isReasoningBlankU(op, args.reasoningBlankRids))) // #9801: tools head U (rid -1) is server-rendered, not a chain-tail rewrite
    ) {
        throw new EgressChainAnchorError(
            `previous_response_id chain declaration unverifiable (no response-id registry exists server-side) and recording this turn would rewrite or retire existing ledger rows (session ${sessionId}) — the ledger is NOT re-based on a chain tail; nothing was recorded, recovery is to resend the full input without previous_response_id`,
        );
    }
    // Non-system U handling (ruling 2026-12-18, egress rid-only): the
    // unconditional drop is GONE — a diff-produced U is WRITTEN like any other
    // op. Armed lanes reject a non-system U upstream (assertEgressOpsInvariants
    // throws EgressInvariantFaultError: accepted bytes are frozen); record-only
    // lanes record it. The system row (rid 0) is the designed cache-anchor
    // refresh and is never an error.
    // #9689 goal ⑥: the isTagOnlyU (#8856 echo-shape) drop is REMOVED together
    // with the fold U channel. The armed fold path now produces only I+D (no U),
    // and record-only sessions — the sole remaining producer of tag-only U — are
    // being retired (separate issue). Real content drift still reaches the armed
    // gate (throw) or record-only (written); a pure h_→r<rid> id migration is
    // exempted at the gate by isIdRemintU (#9013).

    // #9609: hand-off to the record leg — a NEW field on EgressTurnPlanArgs
    // must be threaded through this return AND declared on EgressRecordArgs,
    // or the record leg silently never sees it (tsc only enforces the
    // fields RecordArgs declares — a field left OPTIONAL there, or
    // threaded via a spread, drops silently). Keep the three in sync:
    // PlanArgs / this return / RecordArgs.
    return {
        store,
        sessionId,
        prev,
        baseSeq,
        next,
        ops,
        nowMs,
        systemText,
        systemInput: args.systemInput,
        armed: args.armed,
        reanchor: args.reanchor,
        blockLedger: args.blockLedger,
        truncatedRids: args.truncatedRids,
        reasoningBlankRids: args.reasoningBlankRids,
        fold: args.fold,
        deferTo: args.deferTo,
        nudgeJson: args.nudgeJson,
    };
}
