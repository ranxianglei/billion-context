/**
 * #9501: the egress fold-booking chokepoint — the ONE place a compress fold is
 * retired out of the egress op-log, shared by EVERY compress path.
 *
 * Why this module exists (the #9501 bug): a fold commits session.state
 * (applyCompression / applyRanges), but the egress op-log only retires rows via
 * an explicit D-run (recordEgressFoldDelta). The per-turn record seam never
 * emits D (#9232: "fresh rows → I, bound-and-changed rows → U, unchanged → no
 * op, never D"). So a fold that is never booked leaves its folded rids LIVE in
 * the flow forever — the ledger diverges from the outbound view and the session
 * only ever grows. This booking used to live inline in the plugin HTTP handler
 * (src/plugin.ts), which only the native-agent lanes (pi/opencode) reach; the
 * wire/loop lanes (codex/claude) commit the fold through applyRanges and never
 * booked it, so their folded rids leaked (#9501). Moving the booking into
 * applyRanges' success path (the single chokepoint every compress path funnels
 * through) closes that gap; the plugin handler now delegates here too.
 *
 * Also hosts egressOpLogSource (the rid-keyed flow-replay fold source),
 * moved here so the booking and the plugin handler share one implementation
 * with no import cycle.
 */
import { type FoldDeltaResult, type CoreMessage, type CompressionState, type ProtectedRange, highestUsedIndex } from "acp-kernel";
import { getStore } from "./persist.js";
import { rebuildCoreFromLog } from "./storage/egress-serve.js";
import { appendEgressTurnBatch, EGRESS_SYSTEM_MSGID, EgressInvariantFaultError, recordEgressFoldDelta, rebaseAppendEgressBatch } from "./storage/egress-record.js";
import { EgressConcurrentWriteError, EgressFullTableLoadError, EgressStateCorruptError, isEgressHeadRow } from "./storage/egress-state.js";
import { listEgressPendingForSession, type EgressPendingTurn } from "./server/egress-pending.js";
import { renderAnchorTag } from "./server/egress-anchor.js";
import { isFoldCarrierId, isResponsesTurnSeparatorId, scrubTurnSeparatorIds } from "./turn-separator.js";
import type { CompressResultRecord } from "./compress-result.js";
import {
    egressBlockLedgerFor,
    egressTruncationRids,
    foldReasoningReclaimRids,
    stampFlowNumbers,
} from "./server/egress-lane-io.js";
import { THREADS_REANCHOR_KEY } from "./server/threads-lane.js";
import { RESPONSES_REANCHOR_KEY } from "./server/responses-delta-lane.js";
import {
    syncCarrierRidsFromLedger,
    type Session,
} from "./session.js";
import { log as loggerLog } from "./logger.js";

/** #7658 wiring 2: the egress op-log snapshot source. An egress-on
 *  session's unified leg is frozen, so once the in-memory raw snapshot is
 *  gone (dropOverCap under BILI_PUBLIC_SNAPSHOT_CAP_BYTES, or a cold
 *  process whose reconstruction only sees the frozen-at-arm-point rows)
 *  the flow is the ONLY place that still holds the full history — and it
 *  is the content authority by ruling 7439-5, same source the lane serves
 *  from. Last resort after the raw snapshot and the raw-tail
 *  reconstruction, so sessions where those still work keep today's
 *  behavior. */
export function egressOpLogSource(session: Session): CoreMessage[] | null {
    if (session.metadata.egressAuthority !== true) return null;
    const st = getStore().egressOpLogStore();
    if (!st) return null;
    // The view read is a FLOW REPLAY — it throws EgressStateCorruptError on a
    // damaged log (the same hard-fail the lanes hit every request). This
    // helper runs in the fork route OUTSIDE its structured-error try, so a
    // damaged parent must degrade to "no source" (a clean 409
    // SNAPSHOT_UNAVAILABLE from forkSnapshot) rather than an unhandled 500.
    // The child's own recovery walk decides the copied log's health.
    let view;
    try {
        view = st.egressStateView(session.id);
    } catch (err) {
        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        loggerLog("warn", `[plugin] egress op-log fork source unreadable for ${session.id} — fork falls through to the next source: ${String(err)}`);
        return null;
    }
    // #8841: the fork source must be the kernel's DENSE conversation, aligned to
    // the kernel's live ref map — not a direction-filtered subset. The kernel
    // numbers EVERY conversation message by r<rid> (messageRefs: m0000N <-> rN),
    // INCLUDING assistant replies the client echoed back (each occupies its own
    // ref). The flow stores request rows with those stamped r<rid> ids, but
    // capture rows (server replies recorded at generation time, #8452/#8751)
    // store a content-hash id (h_...) instead, and an UN-echoed capture was never
    // presented to the kernel so it has no r<rid> ref at all.
    //
    // The previous attempt dropped every 'res' row to dodge the byRaw 409 -- but
    // an echoed assistant reply IS a kernel conversation message, so dropping it
    // punched a hole in the ref sequence (m00001, m00003, m00005 ...) and every
    // compress range spanning the hole died on "refs no longer back any visible
    // message". Align instead of exclude: keep a flow row iff the kernel knows its
    // r<rid> id, and re-key the row's id to that r<rid>. Un-echoed captures (no
    // r<rid> ref) drop out; echoed replies stay as the dense conversation messages
    // they are, so the ref sequence has no gaps.
    const byRaw = session.state.messageRefs.byRaw;
    // #8887/#9514: a rendered summary carrier (flow type "acp_summary", id
    // acp_summary_bN) is a first-class member of a folded conversation. Its
    // byRaw key is the msgid handle, NOT r<rid> (stampFlowNumbers deliberately
    // keeps the carrier's kernel identity), and #9514 issues its ref AT RECORD
    // TIME (syncCarrierRidsFromLedger) — so the handle lookup below completes
    // the "kernel knows this row" predicate with no type special case. Keep
    // the arm, else a folded parent loses its summary on the fork identity
    // path (the carrier row would be filtered out and the fold invisible).
    // #9121: legacy ledgers may carry acp_turn_sep_* rows (booked before the
    // flow writer refused them). They are OUTBOUND-ONLY artifacts — drop them
    // at the source so every consumer (fold/fork/compress) replays a clean
    // conversation and the fold's full diff force-retires the stale rows.
    const conversation = view.filter((r) => !isEgressHeadRow(r.msgid) && (byRaw[`r${r.rid}`] !== undefined || byRaw[r.msgid] !== undefined) && !isResponsesTurnSeparatorId(r.msgid)); // #9801: head rows (system/tools) are not fold conversation
    if (conversation.length === 0) return null;
    const rebuilt = rebuildCoreFromLog(conversation);
    if (!rebuilt) return null;
    // #9052: bake the flow's STRUCTURED rid (row.rid) onto the rebuilt
    // conversation at source — the record leg binds rows BY RID and the
    // fold's attestation reads message.ledgerSeq. See stampFlowNumbers.
    return stampFlowNumbers(rebuilt, conversation, byRaw, new Set(session.state.deadRefs ?? []));
}

/** #10013: the id shape of a STAMPED ledger row (r<rid>) — the ids the egress
 *  fold retires in. Head rows (egress-system / egress-tools) and turn
 *  separators never carry this shape, so a r\d+ id in the block view is a
 *  stamped conversation row the fold MUST be able to retire. */
const LEDGER_ROW_ID = /^r\d+$/;

/** #10013: stamped ledger rows present in the fold's BLOCK view (`messages`)
 *  but MISSING from the fold's INPUT view (`foldSrc`) — the divergence that
 *  leaks messages.
 *
 *  The block is built against `messages` (the served view) and claims every
 *  id in its range as covered; the fold delta can only retire ids it SAW in
 *  `foldSrc` (#9570: exclusion is NOT retirement). A row in `messages` but
 *  not in `foldSrc` is therefore claimed-but-never-retired: it stays live in
 *  the ledger forever (the livelock guard refuses any re-fold of an already-
 *  covered id), and every later request sends the summary AND the raw row —
 *  duplicated content plus a permanent coverage-vs-retirement mismatch.
 *
 *  The early pre-flush (preFlushEgressPendingForFold BEFORE the foldSrc
 *  capture — see the two booking call sites) closes the stamp race that
 *  produces these rows; this predicate is the loud backstop for the residual
 *  CAS-refused edge (a concurrent writer moved the seq without recording
 *  them). Callers MUST fold NOTHING when it returns a non-empty list (rule 0:
 *  no silent degradation — the #9414 "fold NOTHING this pass" precedent).
 *
 *  `retiredIds` (retiredRidsOfSession) excludes rows the session's flow
 *  ALREADY retired (a past D op covers the rid): absence from foldSrc is then
 *  the DESIGNED post-fold shape, not the leak class. A fold's delta can retire
 *  rows BEYOND its own block claim (prune's orphan/pair stripping — probe B of
 *  tests/tight-fold-summaries.test.ts: fold A deleted tool rows its block never
 *  claimed), and the loop's served view keeps carrying the raw pre-fold
 *  conversation — an overlapping re-fold over that territory is kernel T2
 *  nesting, and claiming an already-deleted row leaks nothing (it is gone from
 *  the ledger). The exclusion is exact because rids are never reused (#9756):
 *  a fresh stamped-but-never-landed row (the CAS-refused edge, the #10013
 *  incident shape) has NO D op — it is still reported. A row that landed and
 *  is still live sits in foldSrc anyway (not a candidate).
 *
 *  Scope: this guards the UNDER-retirement direction (view ⊋ foldSrc) only.
 *  The plugin path's dispatch-time compressMessages snapshot can make
 *  foldSrc ⊋ foldView (rows that landed between snapshot and capture) — an
 *  OVER-retirement direction the block-coverage bounds (a block can only
 *  claim ids present in its view) keep harmless; tracked as residual, not
 *  a backstop concern. */
export function retiredRidsOfSession(sessionId: string): Set<string> {
    const st = getStore()?.egressOpLogStore();
    return st?.egressRetiredRids?.(sessionId) ?? new Set<string>();
}

export function stampedIdsMissingFromFoldView(args: {
    messages: readonly { id: string }[];
    foldSrc: readonly { id: string }[];
    retiredIds?: ReadonlySet<string>;
}): string[] {
    const srcIds = new Set<string>();
    for (const m of args.foldSrc) srcIds.add(m.id);
    const missing: string[] = [];
    for (const m of args.messages) {
        if (!LEDGER_ROW_ID.test(m.id)) continue;
        if (srcIds.has(m.id)) continue;
        if (args.retiredIds?.has(m.id)) continue;
        missing.push(m.id);
    }
    return missing;
}

/** #9756: land this turn's deferred egress batch BEFORE a fold booking advances
 *  the op-log seq — the follow-up #9501's review comment tracked.
 *
 *  The bug: a fold turn's ingress leg has already STAMPED fresh rows
 *  (ingressEgressRows: ledgerSeq + r<rid> id, the kernel's byRaw already
 *  carries their m<rid> refs) but the turn's deferred req batch is only
 *  recorded at res-done — and a fold booking mid-turn advances the seq, so
 *  the res-done flush hits the CAS guard (stale baseSeq) and is dropped.
 *  The stamp numbers (rid 11-13 in the issue's repro) never land while the
 *  summary carrier books ABOVE them (inflightRidFloor, #9555) → permanent
 *  holes in the flow's rid space (egress_flow density gate: check4
 *  "ids dense from 0"). Rids are never reused, so the holes survive forever.
 *
 *  The fix: flush the pending batch at the chokepoint, BEFORE
 *  recordEgressFoldDelta advances the seq. The batch's baseSeq is still the
 *  turn-start one (the fold has not booked yet) → the CAS guard passes →
 *  the stamped rids land; the carrier then books above the (now-recorded)
 *  frontier with NO skipped numbers.
 *
 *  #9886: after the append SUCCEEDS, the pending is flagged reqFlushed —
 *  the batch (block batch included) has landed exactly once. The handle stays
 *  REGISTERED (resRid + the reanchor flags must survive for save()), but the
 *  res-done flush (save()/finalizeStream) sees reqFlushed and books ONLY the
 *  res rows on the current view: no stale-baseSeq re-flush (which the CAS
 *  guard would refuse → the whole turn suppressed → the reply row lost — the
 *  #9886 failure), no double-ride of the block batch. The ops stay on the
 *  pending (NOT drained) so a concurrent re-append is still CAS-guarded
 *  (#9756's double-write protection is untouched). A CAS REFUSAL leaves the
 *  flag unset: save()'s flush then re-rides the stale baseSeq, is refused,
 *  and the turn suppresses itself exactly like before (#9756/#9061 self-heal:
 *  the next turn's echo re-records) — the CAS remains the double-write guard:
 *  the batch can land exactly once.
 *
 *  Target selection: the caller's per-request handle when it has one (the
 *  wire/loop/JSON lanes plumb RewriteCtx.egressPendingHandle); otherwise
 *  every pending registered for this session, newest first (the tool-API /
 *  preflight compress paths build no reply — but a concurrent in-flight
 *  model request's pending may still be buffered, and folding past it is
 *  what would strand its rids). An entry whose ops are empty is a no-op
 *  (nothing to land).
 *
 *  Failure posture (#10280): a CAS refusal (EgressConcurrentWriteError) is
 *  the designed benign signal (#9061/#8970 — a concurrent writer moved the
 *  seq), but it is no longer terminal: the batch is REBASED onto the current
 *  view (rebaseAppendEgressBatch — a synchronous re-plan + append, direct
 *  support rather than a retry) so the stamped rows the wire already cites
 *  land BEFORE the fold reads its source (#10013 stays whole). A rebase that
 *  itself refuses degrades to warn and continue when the refusal is a benign
 *  self-healing signal — a CAS trip, a one-shot-rid guard (EgressStateCorruptError),
 *  or the armed U-gate (EgressInvariantFaultError, e.g. a true concurrent-turn
 *  collision re-planning a non-exempt U over a concurrently-landed row); the
 *  batch stays registered and self-heals via the echo re-record, and nothing
 *  corrupt is written (#9756). Anything else (a block-plane fault, an
 *  unexpected internal error) rethrows: applyRanges marks it and surfaces a 500
 *  (rule 0 — never swallowed).
 */
export function preFlushEgressPendingForFold(args: {
    sessionId: string;
    /** This request's deferred-batch handle (RewriteCtx.egressPendingHandle).
     *  Absent on paths that build no reply — the session-list fallback
     *  covers those. */
    handle?: EgressPendingTurn;
}): void {
    const store = getStore()?.egressOpLogStore();
    // Invariant: unreachable via bookEgressCompressFold — its no-flow skip
    // (same store singleton) returned before the pre-flush call, so a fold
    // reaching here always had a store. The guard stays for direct callers;
    // a silent return here would only ever mean "no store, nothing to land".
    if (!store) return;
    const targets = args.handle !== undefined ? [args.handle] : listEgressPendingForSession(args.sessionId);
    for (const pending of targets) {
        // #9886 review: already landed by an earlier fold this turn (a turn can
        // fold more than once) — re-appending would just CAS-refuse on the stale
        // baseSeq and log a misleading "concurrent writer" warn. The batch landed
        // exactly once; skip it.
        if (pending.reqFlushed) continue;
        if (pending.ops.length === 0) continue;
        try {
            appendEgressTurnBatch({
                store,
                sessionId: pending.sessionId,
                ops: pending.ops,
                baseSeq: pending.baseSeq,
                nowMs: pending.nowMs,
                prev: pending.prev,
                ledger: pending.ledger,
                nudgeJson: pending.nudgeJson,
            });
            // #9886: the batch landed (block batch included) — flag the pending
            // reqFlushed so the turn's res-done flush (save()/finalizeStream)
            // books ONLY the res rows on the current view instead of re-riding
            // the stale baseSeq CAS (refused → the whole turn suppressed → the
            // reply row lost). The ops stay on the pending (NOT drained) so a
            // concurrent re-append is still CAS-guarded (#9756's double-write
            // protection is untouched — see tests/issue9756-rid-density). The
            // handle stays registered: save() still takes it (resRid + reanchor
            // flags) and removes it at res-done.
            pending.reqFlushed = true;
        } catch (err) {
            if (err instanceof EgressConcurrentWriteError) {
                // Symmetry note: NOT wrapped in egressPlaneGateOn() (unlike the
                // analogous suppressions in handoff-response.ts finalizeStream/
                // save) — harmless asymmetry: bookEgressCompressFold is only
                // reachable on egress-authority sessions, so this catch can only
                // run on the plane. The refusal itself is the designed benign
                // signal (#9061/#8970 precedent), not a rule-0 swallow.
                //
                // #10280: a stale baseSeq is no longer a dead end — re-plan the
                // batch against the CURRENT view and land it right here, so the
                // fold's source (read after this loop) carries the stamped rows
                // the wire cites instead of tripping the #10013 backstop. The
                // rebase is a synchronous re-plan + append (direct support, not
                // a retry loop); the CAS guard still adjudicates every write,
                // so a genuinely concurrent turn that re-plans onto a
                // conflicting row is refused by the armed U-gate below and
                // NOTHING is written.
                try {
                    rebaseAppendEgressBatch({
                        store,
                        sessionId: pending.sessionId,
                        ops: pending.ops,
                        prev: pending.prev,
                        nowMs: pending.nowMs,
                        ledger: pending.ledger,
                        nudgeJson: pending.nudgeJson,
                    });
                    pending.reqFlushed = true;
                    continue;
                } catch (rebaseErr) {
                    if (
                        rebaseErr instanceof EgressConcurrentWriteError ||
                        rebaseErr instanceof EgressStateCorruptError ||
                        rebaseErr instanceof EgressInvariantFaultError
                    ) {
                        // The refuse-and-warn class (#9756/#9061): the batch
                        // stays registered and self-heals via the next turn's
                        // echo re-record; the fold proceeds and the carrier
                        // still lands above the in-flight floor (#9555).
                        loggerLog("warn", `[${args.sessionId}] [egress-fold] #10280 pre-flush rebase refused (${String(rebaseErr)}) — the deferred batch stays registered and self-heals via the next turn's echo re-record`);
                        continue;
                    }
                    throw rebaseErr;
                }
            }
            throw err;
        }
    }
}

/**
 * #9501: book a committed compress fold into the egress op-log — retire the
 * folded rids (D-run), land the fresh summary carrier (I), sync the block
 * ledger, and re-mint the client's incremental anchor on the receipt.
 *
 * MUST be called from the compress path's success point (applyRanges' final
 * return) for an egress-authority session whose fold created >= 1 block. The
 * per-turn record seam never emits D (#9232), so without this the fold's rids
 * stay live in the flow forever (ledger/view divergence — #9501).
 *
 * Gating is the CALLER's job (egressAuthority && outcome applied|partial &&
 * blocksCreated > 0); this function re-checks only the store/source availability
 * and returns the receipt unchanged when the fold has nothing to book against
 * (no unified store, or an empty flow — the synthetic/test shape). A booking
 * failure is NOT caught here: it propagates so the caller surfaces a 500
 * (rule 0 — never swallowed into a warn). #9725: the caller's pre-booking
 * commit is gated off for exactly the calls that reach this function, so a
 * booking fault leaves session.state PRE-fold — the two planes never diverge;
 * the loud 500 lets the model retry from a consistent state.
 */
export function bookEgressCompressFold(args: {
    session: Session;
    /** #9635: the ledger view (the egress fold source) the fold was computed
     *  against. applyCompression's declaration (args.fold) was computed over
     *  THIS view, so every declared id resolves to a ledger row. The booking
     *  no longer re-derives the fold source itself. */
    foldSrc: CoreMessage[] | null;
    /** #9635: the fold declaration produced by applyCompression (input.fold).
     *  The booking consumes it directly instead of re-running the fold
     *  pipeline (computeFoldDelta) — the fold's product IS this delta (#9621).
     *  Optional only for the #9501 no-flow path, where foldSrc is null and the
     *  booking returns before the declaration is read. */
    fold?: FoldDeltaResult;
    /** The compress receipt text; an ordinary tool result. #9963: when the fold
     *  books an acp_summary carrier, an <bili-anchor> + acp tag (shared rid = the
     *  carrier's LIVE ledger rid) is APPENDED after the heading — so the
     *  user-visible "📦 [ACP] Compressed …" marker (which reads the first line)
     *  is preserved and the probe can still scan the anchor. The plugin channel
     *  (skipCarrierBooking) books no carrier, so its receipt returns unchanged
     *  (#9740). */
    receiptText: string;
    /** #9570: the fold's machine-readable outcome record — stamped on the
     *  blocks this fold births (EgressBlockSnapshot.compressResult), so
     *  success/failure is a payload read, never a receipt-text match. Absent
     *  on callers that don't track the outcome (the record leg); blocks born
     *  without it simply carry no record. */
    compressResult?: CompressResultRecord;
    /** the fold's exclusion plan (the recommender's ProtectedRange[]),
     *  stamped on the blocks this fold births — persisted alongside the
     *  deletion ranges so the DB reconstructs the fold's full {compress,
     *  exclude} plan. Absent on callers that don't track it. */
    excludedRanges?: ProtectedRange[];
    /** #9725: the post-fold in-memory state the caller committed (or would have
     *  committed) before calling. The no-flow skip path below commits it — the
     *  fold lives in memory, warned UNBOOKED — exactly as the old caller-side
     *  pre-commit did. A booking FAULT commits nothing: the caller's commit is
     *  gated off, so session.state stays PRE-fold and the two planes agree.
     *  Absent on direct drivers that manage their own commit. */
    unbookedState?: CompressionState;
    /** #9740: set by the plugin-channel tool handler. The compress
     *  call+result pair rides the client's resent history and its arguments
     *  carry the summary (prune's #4311 exemption keys off exactly that),
     *  so booking an acp_summary carrier row too would record the SAME
     *  summary twice in the flow. The carrier I-ops are filtered out here;
     *  the D-run, block ledger, and state commit are unchanged. Proxy-mode
     *  folds (wire/loop/preflight — no flag) book carriers unconditionally:
     *  there the tool call is ephemeral (never enters client history) or
     *  absent entirely, and the carrier is the summary's only landing point
     *  (#9556). */
    skipCarrierBooking?: boolean;
    /** #9756: this request's deferred egress-batch handle (the wire/loop/JSON
     *  lanes plumb it from Prepared.egressPendingHandle via
     *  RewriteCtx.egressPendingHandle). When present, the pre-flush below
     *  lands exactly this turn's batch before the booking advances the seq.
     *  Absent on paths that build no reply (tool-API / preflight) — the
     *  pre-flush then covers every pending registered for the session. */
    egressPendingHandle?: EgressPendingTurn;
}): string {
    const { session } = args;
    let receiptText = args.receiptText;
    const foldStore = getStore()?.egressOpLogStore();
    const foldSrc = args.foldSrc;
    if (!foldStore || !foldSrc || foldSrc.length === 0) {
        // #9501 review nit: a fold that created blocks but found no flow to book
        // against is abnormal for an egress-authority session (the authority
        // stamp implies a flow). The fold is committed HERE (below) but left
        // UNBOOKED, so make the skip visible instead of silent (rule 0); the
        // receipt returns unchanged.
        // #9725: this skip is the ONE path that commits without booking — the
        // caller's pre-booking commit is gated off for every call that reaches
        // this function, so commit the caller's post-fold state here (the
        // historical "fold lives in memory" behavior, preserved). The warn
        // stays loud.
        if (args.unbookedState) session.state = args.unbookedState;
        loggerLog("warn", `[${session.id}] [egress-fold] compress fold created blocks but the egress flow is empty/unavailable — fold committed but NOT booked into the op-log (#9501). The block plane carries NO verdict for this fold; session_ext["compress:last-result"] still records the attempt — reconcile the two planes if they disagree (#9570)`);
        return receiptText;
    }
    // #9635: the fold declaration is CONSUMED, not recomputed. applyCompression
    // ran the fold pipeline over foldSrc — the ledger view this booking is
    // reconciled against, handed to it as the `fold` input — and produced this
    // delta. No egressOpLogSource re-derivation and no computeFoldDelta re-run
    // happen here anymore: the fold's product IS this delta (#9621). foldSrc is
    // stampFlowNumbers-stamped (every row carries a ledgerSeq, legacy rows are
    // dropped at source), so the #9029/#8797 tripwires pass by construction;
    // the egress plane (#9235) and the reasoning-blank reclaim (#9176) are
    // declared on the fold config applyCompression ran with.
    // #9635: a valid fold source always carries a declaration — applyCompression
    // declares whenever it is given a fold view, and this booking runs only
    // when the fold created blocks. Fail loudly on a missing declaration;
    // never silently skip (rule 0).
    const foldDelta = args.fold;
    if (!foldDelta) {
        throw new Error(`[${session.id}] [egress-fold] #9635 contract violation: a valid foldSrc arrived with no fold declaration — applyCompression must declare whenever a fold input is given`);
    }
    // #9689 goal ⑥ (record-before-commit): the state commit + turn-sep scrub
    // moved to AFTER recordEgressFoldDelta below — a booking failure must leave
    // session.state PRE-fold so the two planes never diverge (the #9682
    // amplifier). The record's post-fold inputs are read from foldDelta.state.
    const systemText = foldStore.egressStateView(session.id).find((r) => r.msgid === EGRESS_SYSTEM_MSGID)?.bytes;
    // #9362: complete the fold's reasoning-reclaim declaration —
    // every reasoning rid the delta carries, not just the ones the
    // kernel's blank node zeroed (the fold re-render also changes
    // other reasoning rows' bytes; see foldReasoningReclaimRids).
    const reasoningReclaimRids = foldReasoningReclaimRids(foldDelta.reasoningBlankRefs);
    // #9556: the acp_summary carrier row is the summary's ONLY landing
    // point for a pruned client — one that folds but never echoes the
    // compress tool-call pair back. A client that DOES echo the pair is
    // served by the pair itself: reconcile binds the block's compressCallId
    // and prune's #4311 exemption suppresses the kernel anchor, so the
    // summary rides the call arguments and a booked carrier row is a second
    // record of the same summary. #9740 (owner ruling 2026-12-30): the
    // plugin channel — where the native compress call+result pair normally
    // rides the client's resent history — books no carriers. The D-run,
    // block ledger, and state commit are booked either way (#8887), and a
    // later fold retires the compress call rows themselves (t2's D-run /
    // hide-consumed #8312) — never a carrier. Every fold WITHOUT the flag
    // keeps the unconditional booking — proxy wire/loop/relay folds (the
    // call is ephemeral), preflight folds (no call exists at all, #470), and
    // degraded plugin sessions (#2155 flips them to the wire lane): there
    // the call is ephemeral or absent, and the carrier is the pruned
    // client's only summary path. Accepted tradeoff
    // (#9740): when a pruned PLUGIN client echoes nothing, the summary
    // lands on the wire only while the proxy's capture of the compress
    // response is still in the served view (issue7478's negative lane:
    // the captured call is the sole carrier). An un-echoed capture has
    // no ledger ref (it was never presented to the kernel), so it is
    // not part of any fold's input and a fold's D-run cannot retire it
    // (#9570: retirement only from declared deletedIds) — an ECHOED
    // capture is what a later fold's D-run retires (hide-consumed
    // #8312). Once the capture leaves the served view the summary is
    // lost on the wire — the block ledger still retains it for
    // decompress.
    // Invariant (review B-3, hardening note): on this channel `inserted`
    // carries carriers ONLY — the fold pipeline's sole non-carrier insertion
    // source is remint's h_ content-hash renumbering
    // (kernel/src/instance-reid.ts), and egressOpLogSource never admits h_
    // ids — so the filter drops whole chains and cannot leave a survivor
    // pointing at a filtered id. Should a future change admit non-carrier
    // insertions here, their afterId must be rewired through the filtered
    // carriers first; until then a dangling afterId stays a loud
    // EgressIdentityFaultError rather than being silently spliced — a broken
    // invariant should surface, not be absorbed.
    const foldInserted = args.skipCarrierBooking === true
        ? foldDelta.inserted.filter((ins) => !isFoldCarrierId(ins.message.id))
        : foldDelta.inserted;
    // #9756: land this turn's deferred egress batch BEFORE the booking
    // advances the seq — the follow-up #9501's review tracked. Without it
    // the res-done flush hits the CAS guard (the booking moved the seq),
    // the batch is dropped, and the rid numbers the ingress leg already
    // stamped (in the kernel's byRaw) never land while the carrier books
    // above them → permanent holes in the flow's rid space (density
    // gate check4). With it, the stamped rids land first and the carrier
    // books above them with no skipped numbers. A CAS refusal here (a
    // concurrent writer moved the seq) degrades to exactly the old
    // behavior — warn + the floor below still keeps the carrier clear of
    // the stamped numbers (#9029 trip avoided).
    preFlushEgressPendingForFold({ sessionId: session.id, handle: args.egressPendingHandle });
    // #9555: the rid frontier the store knows is STALE mid-turn — this
    // turn's fresh rows were stamped by ingressEgressRows (ledgerSeq +
    // r<rid> id, the kernel's byRaw already carries their m<rid> refs)
    // but are only RECORDED at res-done, and a fold turn's deferred req
    // batch is CAS-dropped anyway (#9501 note above). A carrier booked
    // off the bare store frontier re-issues a number the ingress leg
    // already minted this turn → the kernel ref allocator trips
    // (#9029). The kernel's ref map is the record of every rid the
    // ingress leg has issued so far (on-plane, every byRaw value IS a
    // ledgerSeq stamp — client-id-keyed rows included), so its highest
    // index is the true minted frontier; the carrier lands above it.
    // Since #9756 the pre-flush above usually lands those rids first, so
    // the store frontier already equals this floor and NO number is
    // skipped; the floor stays as the defense-in-depth for the CAS-
    // refused case (a skipped number then costs density, never reuse —
    // rids are never reused, so the carrier still can't collide).
    // #9886 (the fold is the LATER allocation — 谁先进来谁保号,后进来的领新号):
    // a turn that streamed its first text chunk BEFORE the fold fired
    // (mid-stream compress trigger) has already minted a speculative res rid
    // onto the wire (mintEarlyDeferred -> EgressPendingTurn.resRid; the wire
    // tag cites it). The carrier must clear every number an in-flight turn's
    // wire tag already cites — re-issuing one would make that turn's save()
    // book the row on a DIFFERENT rid than its cited tag, failing the
    // citation invariant. The registry holds exactly the unsettled turns
    // (takeEgressPending removes an entry once its turn settled), so the
    // floor spans the own-turn handle AND any concurrent turn's mint.
    const inflightRidFloor = Math.max(
        highestUsedIndex(foldDelta.state.messageRefs),
        ...listEgressPendingForSession(session.id).map((p) => p.resRid ?? 0),
    );
    // #9232: the booking lands the delta through the gated
    // append — the armed U-gate runs UNCHANGED; the view-level
    // full-duplicate assertion has no view to inspect and is
    // NOT skipped anywhere. No try/catch here: a booking failure
    // propagates and surfaces as a 500 (rule 0).
    const foldView = recordEgressFoldDelta({
        store: foldStore,
        sessionId: session.id,
        foldSrc,
        deletedIds: foldDelta.deletedIds,
        inserted: foldInserted,
        systemText,
        nowMs: Date.now(),
        blockLedger: egressBlockLedgerFor(session, args.compressResult, foldDelta.state, args.excludedRanges),
        // #8921: a clipped row's U is server-side rendering,
        // exempt by provenance (the latch's rids), never by
        // bytes.
        truncatedRids: egressTruncationRids(foldDelta.state),
        // #9176 + #9362: the kernel's reasoning-blank node
        // declared which reasoning rows it blanked at fold time,
        // PLUS every reasoning rid the delta carries. The armed
        // U-gate exempts exactly those rows' U (fold reclaim
        // provenance), so a reclaimed reasoning's bytes change
        // doesn't trip the freeze.
        reasoningBlankRids: reasoningReclaimRids,
        // #9555: rids the ingress leg minted THIS turn but the store
        // has not recorded yet — the carrier must land above them.
        inflightRidFloor,
        // #9689 phase A: persist the post-fold (reset) nudge alongside the fold.
        // Read from foldDelta.state — the commit happens after this record.
        nudgeJson: JSON.stringify(foldDelta.state.nudge),
    });
    // #9689 goal ⑥ (record-before-commit): the ledger write above SUCCEEDED —
    // only now commit the in-memory state. Had recordEgressFoldDelta thrown,
    // session.state would still be PRE-fold, so "state folded / ledger not
    // folded" divergence (the #9682 amplifier) is impossible. The commit is a
    // plain assignment that cannot fail, so "booked => committed" holds.
    // #9725: this is now the SOLE committer for egress folds — the caller's
    // pre-booking commit (applyRanges) is gated off (willBookEgressFold), so
    // the invariant holds end-to-end: fault => neither plane moved, booked =>
    // both planes folded.
    session.state = foldDelta.state;
    // #9635/#2627 belt-and-suspenders: the declaration's state snapshot is
    // taken AFTER the #2627 turn-sep scrub — the finalize hook scrubs inside
    // applyCompression, before computeFoldDelta — so foldDelta.state is already
    // clean. This re-scrub is a deliberate no-op guard: it keeps the committed-
    // state invariant "no outbound-only turn-separator ids in coverage"
    // self-enforcing here instead of trusting the call ordering, against a
    // future refactor that moves the scrub back to post-clone.
    scrubTurnSeparatorIds(session.state.blocks);
    // #9004: persist the booked carrier rid onto the block so the
    // kernel stamps it as ledgerSeq on every re-render — the record
    // leg then binds the carrier by rid, retiring its msgid lookup.
    syncCarrierRidsFromLedger(session, foldView);
    // #9214/#9382/#9270: a fold re-anchors the threads + responses delta
    // lanes — stamp the re-anchor flag so the next continue turn
    // re-CREATEs (re-uploads the folded view) instead of CONTINUEing a
    // stale upstream thread/chain. Guarded: a failed stamp on an instance
    // with no unified sidecar must never die on the fold. Loud log, never
    // silent (rule 0).
    try {
        getStore()?.setSessionExt(session.id, THREADS_REANCHOR_KEY, true);
        getStore()?.setSessionExt(session.id, RESPONSES_REANCHOR_KEY, true);
    } catch (reanchorErr) {
        loggerLog("error", `[${session.id}] [egress-fold] threads/responses re-anchor stamp FAILED (${String(reanchorErr)}) — fold succeeded; the next continue turn decides from the recorded tail instead of a forced re-CREATE`);
    }
    // #9963: stamp the fold receipt with an acp tag whose rid IS the anchor.
    // rid = the booked acp_summary carrier's ledger rid ("acp summary rid") —
    // the issuer's freshly-minted row for this fold's summary. The receipt is
    // an ordinary tool result, never booked itself, so the tag must NOT point
    // at the receipt row: it points at the carrier row, which IS booked, so the
    // incremental probe / record leg resolve it to a live ledger row. The client
    // reads the rid off the wire and anchors its next incremental resend here,
    // instead of a pre-fold rid the fold just retired (#9963 deadlock).
    // #9963 (A#1): match ONLY the carriers THIS fold inserted — foldView is the
    // whole live ledger, so a stale carrier booked by an EARLIER fold is still
    // there. Scanning it wholesale would stamp a LATER plugin-channel fold's
    // receipt with an older carrier's rid (breaking #9740 "receipt returns
    // unchanged") and could re-anchor to a row whose retirement would drop
    // already-delivered history. foldInserted already drops carriers when
    // skipCarrierBooking is set, so its carrier ids are exactly "the ones this
    // fold booked and may anchor".
    const thisFoldCarrierIds = new Set<string>();
    for (const ins of foldInserted) {
        if (isFoldCarrierId(ins.message.id)) thisFoldCarrierIds.add(ins.message.id);
    }
    let carrierRid: number | undefined;
    for (const row of foldView) {
        if (thisFoldCarrierIds.has(row.msgid) && row.type === "acp_summary" && typeof row.rid === "number" && row.rid >= 1) {
            if (carrierRid === undefined || row.rid > carrierRid) carrierRid = row.rid;
        }
    }
    // Only stamp when the fold actually booked a carrier — the carrier rid is
    // a LIVE ledger row, so the client can anchor its next incremental resend
    // there without a dead-anchor 500. The plugin channel (skipCarrierBooking)
    // books no carrier; its receipt rides the client's own history and mints no
    // anchor here (its #9740 contract is "receipt returns unchanged").
    if (carrierRid !== undefined) {
        // #9963: stamp ONLY the <bili-anchor> on the receipt — the one mark the
        // client actually consumes. The client's incremental cut (envelope-client
        // findLastAnchorIndex/pickCutIndex, #9076) and the server probe
        // (scanAnchorTags) both key off <bili-anchor>; the anchor's rid is the
        // booked acp_summary carrier's LIVE ledger rid, so the client's next
        // resend cuts at a live row instead of hard-50ing on the folded one.
        // NO acp tag is stamped: a receipt is a tool_result, and the only reader
        // of a dir="res" acp tag (extractResTagRid, via textCarrier) skips
        // tool_result blocks — an acp tag here would be dead weight (owner call).
        // #9963 (B#1): the stamp is APPENDED after the receipt's heading, NOT
        // PREPENDED. buildVisibilityMarker (loop/core.ts) renders the
        // user-visible "📦 [ACP] …" marker from the tool result's FIRST line;
        // prepending would make that line the raw <bili-anchor> (blank in HTML
        // clients) and lose the "Compressed …" heading. Appending keeps the
        // first line the heading while the anchor stays in the receipt body for
        // the probe (scanAnchorTags) to find.
        receiptText = receiptText + "\n" + renderAnchorTag(carrierRid);
    }
    // #9570/#9623: the compress fold used to stop minting an anchor on the
    // receipt. (#9076 anchored the receipt because the then-fold retired the
    // row the client's incremental anchor pointed at; #9583 retired that need.
    // Anchoring the receipt made IT the incremental fork element, so the cut
    // dropped the receipt from the tail, and it was never booked (so not in
    // the seed either), and the model never saw its own tool result and re-sent
    // the compress call (#9570).) #9963 RE-ADDS the anchor, but its rid names
    // the booked CARRIER's live row — not a pre-fold rid the fold just retired
    // — so the client's next incremental resend cuts at a LIVE row instead of
    // hard-500ing (#9963 deadlock). KNOWN EXPOSURE: the receipt still rides as
    // the fork element and the anchored cut tiles seed(up to carrier)++tail
    // (after the receipt), so the receipt TEXT itself is not re-served (#9570
    // mechanism) — flagged to the owner for a live-verification pass.
    return receiptText;
}
