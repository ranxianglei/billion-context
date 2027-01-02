import { createHash, randomBytes } from "node:crypto";
import { collectBlockContent, countMessageTokens, defaultCountTokens, formatRanges, formatTagTime, hideConsumedCompressCalls, indexToRef, parseBoundary, viableRanges, DefaultPlanStrategy, type CompressionCore, type Config, type CompressionBlock, type CompressibleRange, type CoreMessage, type CompressionState, type NudgeDecision, type CompressParseDiagnostics, refToIndex, resolveBlockSpan } from "acp-kernel";
import { loadConfigFile, resolveMessageTimestamps } from "./config.js";
import { excludeDeadRefRanges, handleAcpStatus, liveCompressionRanges } from "./acp-status.js";
import { handleAcpCache, prefixTokensBeforeRef, recordCacheFoldsFromBlocks } from "./cache-ledger.js";
import { type Session, cacheBlockContent, effectiveConfig, markDirty, residentPressure, scrubTurnSeparatorIds, statusInputBaseline, truncatedUpstreamOf, withoutTurnSeparators } from "./session.js";
import { COMPRESS_TOOL_NAME, parseCompressInput, ABSORB_TOOL_NAME, type ParsedRange } from "./compress-tool.js";
import { effectiveAbsorbConfig, executeAbsorb, isProxyToolFor } from "./absorb.js";
import { recordCompressCommit } from "./context-analysis.js";
import { executeSearchContextTarget, resolveDecompress } from "./decompress-shared.js";
import { ONE_CALL_HINT } from "acp-kernel";
import { peekStoredTailView } from "./persist.js";
import { imagePlaceholdersForSummary } from "./image-note.js";
import { containsBiliInternalText, containsMarkerLineText, containsRenderTagText, containsToolCallEmissionText, stripAcpTags, tagEchoStripArmed } from "./loop/tag-echo-filter.js";
import { maxShrinkPerCompress } from "./fetch-util.js";
import { compressResult, toolFail, type ProxyToolResult } from "./proxy-tool-result.js";
import { attachSubagentSessions, subagentSessionNote, subagentSessionsOf, syncSubagentSessions } from "./subagent-sessions.js";
import { METADATA_DRIFT_ESCALATED } from "./fold-reconcile.js";
import { safePrefix, safeSuffix, scrubLoneSurrogates } from "./text-safe.js";
import { applyConfiguredCompression } from "./external-summary-compress.js";
import { NUDGE_CREDIT_ROUNDS, unpromptedGateOf } from "./unprompted-gate.js";
import { describeUncoveredRuns, formatProtectedMassCompact, PROTECTED_MASS_RENDER_FLOOR, shortTokenCount, uncoveredAudit } from "./uncovered.js";
import { bookEgressCompressFold, egressOpLogSource, preFlushEgressPendingForFold, retiredRidsOfSession, stampedIdsMissingFromFoldView } from "./egress-fold-booking.js";
import { buildCompressResultRecord, recordCompressAttempt } from "./compress-result.js";
import { markEgressRecordingFault, isEgressRecordingFault } from "./storage/egress-record.js";
import type { EgressPendingTurn } from "./server/egress-pending.js";

// Stateless plan strategy — one instance serves every fold (model + passive paths).
const defaultPlanStrategy = new DefaultPlanStrategy();

export type RewriteCtx = {
    core: CompressionCore;
    config: Config;
    messages: CoreMessage[];
    /** View handed to applyCompression. Defaults to `messages`; hosts whose
     *  `messages` view has pruned/hidden content (so block anchors can't
     *  resolve) pass the unpruned log here (billion-context-pi#195). */
    compressMessages?: CoreMessage[];
    session: Session;
    log: (msg: string) => void;
    debug?: boolean;
    /** #2404: this request's prepare-time nudge — the pre-fold offer the model
     *  acted on. postCompressTail bases "remaining ranges" on it (minus the
     *  just-folded spans) instead of a post-fold recompute, which would advance
     *  the protection window and leak newly-de-protected ranges into the receipt
     *  (zero-growth chained folds + prefix-cache thrash). Preflight internal
     *  lanes pin their round's own processTurn offer (#4227); a lane without
     *  one falls back to the live recompute below. */
    lastNudge?: NudgeDecision;
    /** #9740: this fold runs on the plugin channel — the compress call+result
     *  pair rides the client's resent history and carries the summary, so
     *  the fold's acp_summary carrier rows are filtered out of the egress
     *  booking (bookEgressCompressFold.skipCarrierBooking). Set only by the
     *  plugin tool handler; wire/loop/preflight folds leave it unset and
     *  book carriers unconditionally (#9556). */
    skipCarrierBooking?: boolean;
    /** #9756: this request's deferred egress-batch handle (Prepared's,
     *  plumbed by the relay lanes). The fold booking pre-flushes it BEFORE
     *  advancing the op-log seq, so the turn's stamped rids land instead of
     *  being CAS-dropped and skipped forever. Absent on paths that build no
     *  reply (tool-API / preflight) — the booking then falls back to every
     *  pending registered for the session. */
    egressPendingHandle?: EgressPendingTurn;
};

// Dispatch all four ACP proxy tools to the same logic the OpenAI/Responses
// path uses (loop/core.ts executeProxyTool). compress mutates context
// (handled by applyRanges); the other three are read-only queries whose result
// becomes a text block replacing the intercepted tool_use.
export function executeAnthropicProxyTool(toolName: string, args: Record<string, unknown>, ctx: RewriteCtx, callId?: string): ProxyToolResult {
    if (toolName === COMPRESS_TOOL_NAME) {
        // #9570: this sync lane bypasses the core dispatch chokepoint, so the
        // attempt is recorded here. callId is threaded from the rewriter and
        // handed to the parser — the kernel stamps it onto every parsed range,
        // so the block birth gets the same toolCallId.
        const result = applyRanges(parseCompressInput(args, callId), ctx);
        recordCompressAttempt(ctx.session, callId, result);
        return result;
    }
    if (toolName === "decompress") {
        return resolveDecompress(args, ctx);
    }
    if (toolName === "search_context") {
        return executeSearchContextTarget(args, ctx.core, ctx.session.id, ctx.session.state, ctx);
    }
    if (toolName === "acp_status") {
        return handleAcpStatus(args, ctx);
    }
    if (toolName === "acp_cache") {
        return handleAcpCache(ctx.session, args);
    }
    const absorb = effectiveAbsorbConfig(ctx.session, ctx.config);
    if (absorb?.enabled === true && toolName === (absorb.toolName ?? ABSORB_TOOL_NAME)) {
        return executeAbsorb(args, undefined, absorb, ctx);
    }
    return toolFail(`[Unknown proxy tool: ${toolName}]`);
}

/** Numeric part of a ref ("m00042" → 42, "b3" → 3); 0 for non-numeric. Used to
 *  order ranges by position when picking the fold point (#189 observability). */
function refNum(ref: string): number {
    return Number(ref.replace(/\D/g, "")) || 0;
}

/** #1026: recovery hint appended to failed-compress receipts — the raw-ref
 *  span NOT covered by active blocks right now. Kernel errors tell the model
 *  to run acp_status; a model that retries blind keeps anchoring on refs an
 *  earlier fold already consumed (01a0b0c4, 2026-09-18: three consecutive
 *  failed compresses, two full T1 checkpoints wasted, then it gave up and
 *  let the nudge re-fire every turn). Handing the live span over kills the
 *  retry loop without another round-trip. Boundary counts ACTIVE blocks
 *  only — after a decompress (blocks inactive) the restored span shows as
 *  compressible again, which is exactly the recoverable truth. */
function compressionRecovery(ctx: RewriteCtx, rejected: Array<{ startRef: string; endRef: string }> = []): { hint: string; canRetry: boolean } {
    // #9963 (no-op loop): the recovery offer must NEVER re-advertise a span that
    // overlaps the range the model just tried and the kernel refused. The hint
    // text said "do not repeat the rejected call" but the OFFERED refs still
    // listed the identical dead span (live: m00247–m00307 no-op storm — the
    // receipt re-recommended exactly what it rejected), and the model obeys the
    // refs ("use these refs exactly as listed") over the prose. Enforce the
    // no-repeat structurally: drop any offered range overlapping a rejected one.
    const refNumOf = (ref: string): number => Number(ref.replace(/\D/g, ""));
    const overlapsRejected = (r: { startRef: string; endRef: string }): boolean => {
        const lo = refNumOf(r.startRef), hi = refNumOf(r.endRef);
        return rejected.some((x) => {
            const a = refNumOf(x.startRef), b = refNumOf(x.endRef);
            return Math.max(lo, Math.min(a, b)) <= Math.min(hi, Math.max(a, b));
        });
    };
    try {
        const live = liveCompressionRanges(ctx);
        if (live) {
            const eligible = live.ranges.filter((r) => !overlapsRejected(r));
            if (eligible.length > 0) {
                const ranges = formatRanges(eligible, []).replace(/\s*\n\s*/g, " ");
                return { hint: ` Current compressible ranges (use these refs exactly as listed): ${ranges} Do not repeat the rejected call unchanged; use only the eligible ranges listed here.`, canRetry: true };
            }
            if (live.nudge.tier !== null && live.nudge.tier >= 2) {
                return { hint: " No eligible raw-message ranges remain. A block-distillation nudge is active; call acp_status to inspect its target blocks before requesting a block merge. Do not repeat the rejected message range.", canRetry: false };
            }
            return { hint: " No eligible message ranges are available now; continue the task without compressing. Recheck acp_status after the context changes.", canRetry: false };
        }
        // #3302: the live check only yields a verdict when this pass produced a
        // nudge decision. When it didn't, the previous prepare's offer
        // (ctx.lastNudge) still lists kernel-validated ranges — stale by at
        // most one turn, and self-correcting if one was folded meanwhile (the
        // kernel rejects it as already compressed). Sending the model to
        // acp_status for another full round-trip after EVERY failed compress
        // is exactly the cost this issue reports.
        const last = ctx.lastNudge;
        if (last?.shouldInject && last.compressibleRanges && last.compressibleRanges.length > 0) {
            const minChars = ctx.config.compress.minCompressRange;
            // #10215 Finding6: at hard overflow the kernel offers sub-threshold
            // islands into lastNudge.compressibleRanges (recommend hardOverflow);
            // the inspection/recovery surface must not re-filter them out, or the
            // model sees the island in the nudge but not in the retry hint.
            const hardOverflow = (last.contextUsage ?? 0) >= 1.0;
            const submitGate = (r: CompressibleRangeItem): boolean =>
                minChars <= 0 || hardOverflow || ((r.chars ?? r.tokens * 4) + (r.reasoningTokens ?? 0) * 4) >= minChars;
            const ranges = excludeDeadRefRanges(viableRanges(last.compressibleRanges).filter(submitGate), ctx.session.state.deadRefs).filter((r) => !overlapsRejected(r));
            if (ranges.length > 0) {
                const formatted = formatRanges(ranges, []).replace(/\s*\n\s*/g, " ");
                return { hint: ` Current compressible ranges from the last compression check (use these refs exactly as listed; recheck acp_status if one is rejected): ${formatted} Do not repeat the rejected call unchanged.`, canRetry: true };
            }
        }
    } catch {
        // Never replace a failed live check with a guessed ref span.
    }
    return { hint: " Current compression eligibility could not be determined. Call acp_status before retrying; do not repeat the rejected range blindly.", canRetry: false };
}

export function compressibleSpanHint(ctx: RewriteCtx): string {
    return compressionRecovery(ctx).hint;
}

const M_REF_NUM_RE = /^m0*(\d{1,7})$/i;

// #1001: after a client history rewrite, ref numbers are no longer monotonic
// with message position (surviving old messages keep low refs interleaved with
// fresh high refs), so position-derived spans can come back numerically
// reversed (startId > endId). The kernel resolves boundaries BY POSITION and
// swaps silently — normalize up front so specs and logs stay honest and range
// validity is validated explicitly instead of implicitly. bN/mixed endpoints
// have no cross-namespace ordering and are left untouched.
export function normalizeRangeOrder(ranges: Array<{ startRef: string; endRef: string }>): number {
    let swapped = 0;
    for (const r of ranges) {
        const a = M_REF_NUM_RE.exec(r.startRef.trim());
        const b = M_REF_NUM_RE.exec(r.endRef.trim());
        if (!a || !b) continue;
        if (Number(a[1]) > Number(b[1])) {
            const s = r.startRef;
            r.startRef = r.endRef;
            r.endRef = s;
            swapped++;
        }
    }
    return swapped;
}

// #847: the kernel normalizes reversed startId/endId silently (bounds are
// swapped), so a parameter slip surfaces as an unrelated content error — the
// model then imitates its own failed call in a loop. Surface the reversal.
function reversedRanges(ranges: ParsedRange[]): ParsedRange[] {
    return ranges.filter((r) => refNum(r.startRef) > refNum(r.endRef));
}
// #847: a rejected spec fails deterministically until the visible context
// changes, so repeating it is pure context burn (the incident looped the same
// call 7x over ~13 min while usage climbed 76%→89%). Track recent failed
// specs per session and escalate on repeat instead of echoing the plain gate
// error again. Stored on metadata (persisted) so the streak survives LRU
// eviction/reload; stale keys after a ref reset are harmless (no match).
const FAIL_STREAK_KEY = "compressFailKeys";
const FAIL_STREAK_CAP = 5;
function normalizedSpecKey(ranges: ParsedRange[]): string {
    return ranges
        .map((r) => (refNum(r.startRef) <= refNum(r.endRef) ? `${r.startRef}..${r.endRef}` : `${r.endRef}..${r.startRef}`))
        .sort()
        .join(",");
}
function recordCompressFailure(session: Session, key: string, repeatAdvice?: string, deterministic = true): string {
    if (!key) return "";
    const prev = session.metadata[FAIL_STREAK_KEY];
    const keys = Array.isArray(prev) ? prev.filter((k): k is string => typeof k === "string") : [];
    const occurrences = keys.filter((k) => k === key).length + 1;
    keys.push(key);
    while (keys.length > FAIL_STREAK_CAP) keys.shift();
    session.metadata[FAIL_STREAK_KEY] = keys;
    markDirty(session);
    if (occurrences < 2) return "";
    const advice = repeatAdvice ?? "Call acp_status and follow its current eligibility advice; continue the task if no eligible ranges remain.";
    if (!deterministic) return ` [Repeat-failure guard: this spec has failed ${occurrences} time(s) in this session because external summarization failed. Changing ranges alone does not repair the summary service. ${advice}]`;
    return ` [Repeat-failure guard: you have now requested this exact spec ${occurrences} time(s) in this session and it keeps failing with the same error. Repeating it deterministically fails the same way until the visible context changes — do NOT re-issue it. ${advice}]`;
}
function clearCompressFailures(session: Session): void {
    if (session.metadata[FAIL_STREAK_KEY] !== undefined) {
        delete session.metadata[FAIL_STREAK_KEY];
        markDirty(session);
    }
}
// Occurrences of a failure key currently held in the persisted streak ring
// (read-only companion to recordCompressFailure — call it AFTER the record
// call so the count includes the just-pushed attempt).
function compressFailOccurrencesOf(session: Session, key: string): number {
    if (!key) return 0;
    const prev = session.metadata[FAIL_STREAK_KEY];
    const keys = Array.isArray(prev) ? prev.filter((k): k is string => typeof k === "string") : [];
    return keys.filter((k) => k === key).length;
}

// #2146: the exact-spec repeat guard above is defeated by a model that walks
// spec space — one fresh (also failing) range per call. In the incident,
// glm-5.3-flash burned 2h42m on 161 DISTINCT failing specs after a client
// restart left stale-generation refs in its persisted history, never calling
// acp_status despite every receipt asking it to; the #1026/#1029 hints were
// in the receipts and were ignored. A session-level streak of consecutive
// TOTAL failures (any spec) catches that shape: at N failures the receipt
// switches from diagnostic hints to a hard-stop instruction. Hardcoded by
// design (config-surface discipline, cf. DEGENERATE_FOLD_COVERAGE). Disarm is
// success or 10 min of quiet — refs keep advancing DURING the loop (each
// failed round appends messages), so a frontier-based decay would disarm
// mid-loop and be defeated the same way.
const COMPRESS_LOOP_KEY = "compressFailStreak";
const COMPRESS_LOOP_THRESHOLD = 3;
const COMPRESS_LOOP_DECAY_MS = 10 * 60 * 1000;
// #7300: a success only discharges the breaker when it is a SUBSTANTIAL fold.
// The incident loop was "fail×N → trivial-success×1 → fail×N": each trivial
// fold (86–290 tokens saved — a barely-over-minimum range) reset the streak,
// so the 3-strike breaker never armed and the model burned tokens probing
// forever. A fold below this threshold is still the model probing, not
// "compression is working" — it must not reset the strikes. Hardcoded by
// design (config-surface discipline, same as COMPRESS_LOOP_THRESHOLD above).
const COMPRESS_LOOP_DISCHARGE_MIN_TOKENS = 500;

type CompressLoopStreak = { n: number; lastAt: number; cause?: string; rescued?: boolean };

function readCompressLoopStreak(session: Session): CompressLoopStreak | undefined {
    const v = session.metadata[COMPRESS_LOOP_KEY];
    if (!v || typeof v !== "object") return undefined;
    const o = v as Record<string, unknown>;
    if (typeof o["n"] !== "number" || !Number.isFinite(o["n"]) || typeof o["lastAt"] !== "number") return undefined;
    return {
        n: Math.max(0, Math.floor(o["n"] as number)),
        lastAt: o["lastAt"] as number,
        ...(typeof o["cause"] === "string" && (o["cause"] as string).length > 0 ? { cause: o["cause"] as string } : {}),
        ...(o["rescued"] === true ? { rescued: true } : {}),
    };
}

function writeCompressLoopStreak(session: Session, s: CompressLoopStreak | undefined): void {
    if (s === undefined) delete session.metadata[COMPRESS_LOOP_KEY];
    else session.metadata[COMPRESS_LOOP_KEY] = s;
    markDirty(session);
}

// #2146: the loop-noise pause paragraph. Wording kept VERBATIM on purpose
// (owner decision, 2026-10-07) — the direct voice is part of the fix's
// measured behavior. This comment is written in neutral terms because
// provider-side content scanners read source files that agents open.
function loopNoisePauseParagraph(n: number): string {
    return ` [COMPRESS CIRCUIT BREAKER: ${n} consecutive compress failures in this session — every attempt has failed and further attempts will keep failing. STOP calling compress now: do not try other ranges, do not re-issue any previous range, and do not poll acp_status. Continue your actual task without compressing — compression happens again only when there is genuinely new content to fold.]`;
}

// #2432: substrate-destruction is NOT loop noise. When the fold substrate was
// destroyed by an out-of-band history rewrite, blind stopping leaves the model
// in a room with no exit — the ONLY recovery is one acp_status plus a
// live-range re-anchor, and one substantial success clears the breaker
// (#7300: a trivial fold does not discharge the streak). The blanket "do
// not poll acp_status" order above is right for noise and wrong for this
// cause, so the armed receipt branches on compressFailureCause (#2360 §2.4
// already computes it at the same sites).
function substrateDestructionPauseParagraph(n: number): string {
    return ` [COMPRESS CIRCUIT BREAKER: ${n} consecutive compress failures in this session — every attempt has failed because the fold substrate was destroyed by an out-of-band history rewrite. STOP calling compress now: do not try other ranges and do not re-issue any previous ones. There is exactly ONE recovery step: run acp_status once, then compress ONLY a range it currently reports as compressible — one substantial success clears this breaker (a trivial fold that saves almost nothing does not count). If acp_status reports no compressible ranges, continue your task without compressing.]`;
}

// #4812: short refusal for parse-failure receipts once the breaker has climbed
// PAST its arm moment (n > threshold). The full format lecture is first-sight
// teaching — failures 1-3 deliver it, and the arm-moment receipt (n ==
// threshold) keeps its verbatim pause paragraph. Observed in the field: a
// looping model re-issued the same malformed call six times and bili
// re-broadcast the same ~2K-token lecture plus guard plus paragraph on every
// attempt (~12K burned, all ignored) — the breaker escalated wording but never
// enforced. From n+1 on the receipt collapses to this one-liner instead. It is
// self-contained (hideConsumedCompressCalls may have folded the earlier
// lectures away) and deliberately never mentions acp_status: the loop-noise
// paragraph orders "do not poll acp_status", and #2360 measured that two
// contradictory orders in one receipt get obeyed as zero. Calls whose args DO
// parse are never refused here (see applyRanges), so the #2432 substrate
// recovery step — acp_status once, then ONE live range — still goes through
// and can clear the breaker.
function armedRefusalReceipt(n: number, decayMinutes: number): string {
    return `[Compression refused: this call carried no usable ranges and the compress circuit breaker is still armed (${n} consecutive failures) — while it stays armed, repeat parse-failure lectures are withheld. Format reminder: 'content' is ONE string holding every range — each block starts with its 'mNNNNN–mNNNNN optional topic' header line followed by its summary markdown, using refs from your visible history. The breaker disarms on one substantial fold (a trivial one that saves almost nothing does not count) or ${decayMinutes} minutes without a failing call. Continue your task without compressing.]`;
}

// #8193: short refusal for GATE-REJECTED receipts (the ranges parsed, the
// kernel gate refused them) once the breaker has climbed past its arm moment
// (n > threshold). The incident (ses_dd2df…, 2026-12-03): 146 consecutive
// "too small" failures over a protected frontier, each receipt re-broadcast
// ~300–500 tokens of diagnostics while the model slid the same range +4 refs
// per round — the full-receipt path #4812 already collapsed for parse
// failures, but the gate path was never covered. Same invariants: the
// arm-moment receipt (n == threshold) keeps its verbatim paragraph, and
// substrate-destruction failures are NEVER collapsed (#2432: the acp_status
// recovery step must stay visible). Like armedRefusalReceipt it is
// self-contained and carries no refs (no echo channel, #2146).
function armedGateRefusalReceipt(n: number, decayMinutes: number): string {
    return `[Compression refused: the compress circuit breaker is still armed (${n} consecutive failures) and this range folded nothing — while it stays armed, ranges like it keep failing identically and their diagnostics are withheld. Do not re-issue any previously refused range. If an emergency nudge has named a larger compressible range, fold that one instead: one substantial fold clears the breaker (a trivial one that saves almost nothing does not count) or ${decayMinutes} minutes without a failing call disarm it. Otherwise continue your task without compressing.]`;
}

// #8193: the armed breaker's `!breakerArmed` nudge conjunct welded shut the ONE
// channel that names foldable mass (the cross-tier emergency nudge) — the
// incident sat at 70→100% usage with "EMERGENCY T1: max effective pending
// 88,235" suppressed 132 times while 146 failing compress calls bled the
// context to overflow. Each armed streak therefore carries a one-shot rescue
// permission: ONE emergency nudge may punch through the armed gate, and the
// permission is consumed when the nudge text reaches the wire (no re-issuance
// while the streak lives). The permission lives on the streak object itself,
// so it dies with the streak (substantial success / 10 min quiet / cause
// flip) and restarts with a fresh arm.
const BREAKER_RESCUE_SUFFIX = ` [BREAKER RESCUE: the compress circuit breaker is still armed from earlier failures. This nudge overrides its STOP order for ONE call: compress one of the ranges it names. One substantial fold clears the breaker (a trivial one that saves almost nothing does not count); if that call fails, stop compressing and continue your task.]`;

/** #8193: the one-shot rescue permission — armed AND not yet rescued this
 *  streak. */
export function breakerRescueAvailable(session: Session): boolean {
    return compressBreakerDetail(session) !== undefined && readCompressLoopStreak(session)?.rescued !== true;
}

/** #8193: consume the one-shot rescue permission on the live armed streak.
 *  No-op when the breaker is not armed (or already consumed). */
export function markBreakerRescued(session: Session): void {
    const s = readCompressLoopStreak(session);
    if (!s || s.n < COMPRESS_LOOP_THRESHOLD || s.rescued) return;
    writeCompressLoopStreak(session, { ...s, rescued: true });
}

/** #8205: whether the armed breaker grants the one-shot rescue THIS turn.
 *  The grant follows `modelWantsIt` — a kernel-driven decision
 *  (`shouldInject`, e.g. the 70–75% escalation-band T2 distill pick or an
 *  OVER-LIMIT/EMERGENCY max-pending pick) OR a host emergency arm — not only
 *  the host emergency arm. #8193 wired it to the host arm alone, and
 *  `emergencyNudge()` refuses to arm over a kernel decision by construction
 *  (it is the early-advertising path for kernel silence), so a kernel-named
 *  rescue was still sealed behind an armed breaker: incident 2026-12-03
 *  armed at usage 68%, the kernel named the 42,042-token T2 pool from 70%
 *  on, 135 suppressions, zero injections, session died on overflow. The
 *  kernel re-decides every request against actual pending (cadence +
 *  minimum-benefit gates intact), so admitting its pick as the one-shot
 *  rescue is safe; the one-shot consumption (markBreakerRescued) and the
 *  short refusal receipts are unchanged (#8193). */
export function breakerRescueGrant(session: Session, modelWantsIt: boolean): boolean {
    // #2432: a substrate-destruction-armed breaker recovers through the
    // acp_status + live-range steps carried by its (never-collapsed, see
    // above) failure receipt — a kernel-named compress prompt would invite
    // exactly the failing call #2432 sealed (the DSH 0.1.188 shape: host
    // native compaction destroys the fold substrate, the same range stays
    // un-anchorable). No rescue in that cause class.
    if (readCompressLoopStreak(session)?.cause?.startsWith("substrate-destruction")) return false;
    return modelWantsIt && breakerRescueAvailable(session);
}

/** #8193/#8205: append the rescue framing to a nudge the breakerRescue
 *  permission let through (a kernel-named or host-armed emergency nudge
 *  injected while the breaker is armed) and consume the permission. No-op —
 *  text untouched — when disarmed OR when the one-shot permission is already
 *  spent: the one-shot guarantee holds at the wire itself, not only via the
 *  lane-level nudgeOn admission (a same-request double-injection must not
 *  double-spend the framing). */
export function withBreakerRescueSuffix(session: Session, wireText: string): string {
    if (!breakerRescueAvailable(session)) return wireText;
    markBreakerRescued(session);
    return `${wireText}${BREAKER_RESCUE_SUFFIX}`;
}

// #5986 review fix: the observed failure mode after a compress rejection is the
// model getting entangled in compression bookkeeping and then stopping out —
// every parse-failure receipt ends with this explicit return-to-task instruction
// (the armed-breaker one-liner above already carries its own "Continue your task
// without compressing.", so it is left untouched).
const RETURN_TO_TASK_SUFFIX = " This failure only concerns the compress call. Return to the original task now and continue it (visible output or a tool call).";

/** #2146: record one total compress failure (any spec) and return "" while
 *  healthy, or the pause paragraph to embed in the receipt once the
 *  consecutive-failure threshold is reached. Only failed-call receipts carry
 *  it: successful calls always go through, and one SUBSTANTIAL success clears
 *  the streak (clearCompressLoopStreak — #7300: a trivial fold below
 *  COMPRESS_LOOP_DISCHARGE_MIN_TOKENS does not, so the "fail×N → trivial
 *  success×1 → fail×N" loop can still arm the breaker). The pause paragraph
 *  branches on the failure cause (#2432): substrate-destruction gets the
 *  single-recovery-step wording, everything else keeps the verbatim loop-noise
 *  paragraph. */
function noteCompressLoopFailure(ctx: RewriteCtx, specLabel: string, errs?: string, forcedCause?: string): string {
    const now = Date.now();
    let streak = readCompressLoopStreak(ctx.session);
    if (streak && now - streak.lastAt > COMPRESS_LOOP_DECAY_MS) streak = undefined;
    if (streak && (streak.cause === "external-summary") !== (forcedCause === "external-summary")) streak = undefined;
    const n = (streak?.n ?? 0) + 1;
    // #2432: persist the failure cause on the streak so surfaces OUTSIDE the
    // receipt (acp_status) can react to a substrate/stale-ref verdict at n=1
    // instead of waiting for the third failure to arm the breaker. A cause
    // only ever moves forward: an unknown-cause failure keeps the last known
    // verdict rather than erasing it. #3126: host-side gates that know their
    // own verdict before the kernel runs pass it as forcedCause — deriving it
    // from kernel error text would misattribute a gate refusal to content.
    const freshCause = forcedCause ?? (errs !== undefined ? compressFailureCause(errs, ctx.session) : "");
    const cause = freshCause !== "" ? freshCause : streak?.cause;
    // #8193: the one-shot rescue permission is per armed STREAK — a reset
    // (decay / cause flip) rebuilt `streak` to undefined above, so the flag
    // only carries on the same streak that issued it.
    writeCompressLoopStreak(ctx.session, { n, lastAt: now, ...(cause !== undefined ? { cause } : {}), ...(streak?.rescued ? { rescued: true } : {}) });
    if (n < COMPRESS_LOOP_THRESHOLD) return "";
    const label = specLabel || "unparseable call";
    if (n === COMPRESS_LOOP_THRESHOLD) {
        ctx.log(`[warn: compress-loop] circuit breaker armed after ${n} consecutive compress failures (last spec: ${label}) — receipts now demand a full stop; disarms on a substantial fold (≥${COMPRESS_LOOP_DISCHARGE_MIN_TOKENS} tok) or ${COMPRESS_LOOP_DECAY_MS / 60000} min quiet`);
    } else {
        ctx.log(`[warn: compress-loop] failure ${n} in armed streak (last spec: ${label})`);
    }
    if (freshCause === "external-summary") return externalSummaryPauseParagraph(n);
    if (freshCause.startsWith("substrate-destruction")) {
        return substrateDestructionPauseParagraph(n);
    }
    return loopNoisePauseParagraph(n);
}

/** #7300: discharge the breaker streak on a SUBSTANTIAL fold only. A trivial
 *  success (tokensCompressed < COMPRESS_LOOP_DISCHARGE_MIN_TOKENS) is the
 *  model still probing (a barely-over-minimum range), not "compression is
 *  working" — it must not reset the strikes, or the "fail×N → trivial
 *  success×1 → fail×N" loop never arms the breaker. A substantial fold means
 *  the model found a range that genuinely shrank the context, so the loop is
 *  over and the strikes reset. */
function clearCompressLoopStreak(session: Session, tokensCompressed: number): void {
    if (tokensCompressed < COMPRESS_LOOP_DISCHARGE_MIN_TOKENS) return;
    if (readCompressLoopStreak(session)) writeCompressLoopStreak(session, undefined);
}

/** #2432: armed-breaker state for surfaces outside the receipt (acp_status,
 *  nudge injection gates). A streak counts as armed while n ≥ threshold AND
 *  within the decay window — the same two conditions noteCompressLoopFailure
 *  applies, so a decayed-but-not-yet-overwritten streak reads as disarmed
 *  here even before the next failure rewrites the metadata. */
export function compressBreakerDetail(session: Session): { n: number; threshold: number; decayMinutes: number; cause?: string } | undefined {
    const s = readCompressLoopStreak(session);
    if (!s || s.n < COMPRESS_LOOP_THRESHOLD) return undefined;
    if (Date.now() - s.lastAt > COMPRESS_LOOP_DECAY_MS) return undefined;
    return { n: s.n, threshold: COMPRESS_LOOP_THRESHOLD, decayMinutes: Math.round(COMPRESS_LOOP_DECAY_MS / 60000), ...(s.cause !== undefined ? { cause: s.cause } : {}) };
}

function externalSummaryPauseParagraph(n: number): string {
    return ` [COMPRESS CIRCUIT BREAKER: ${n} consecutive compress failures in this session. External summary requests are paused; changing ranges does not repair a failed summary service. Continue the task without compressing. Requests may resume after the external summary configuration or resolved credentials change, or after 10 minutes of cooldown. One successful fold clears the failure streak.]`;
}

export function externalSummaryBreakerRefusal(ctx: RewriteCtx, planFingerprint: string, ranges: readonly { summaryMaxChars?: number }[] = []): string {
    const caps = [...new Set(ranges.map((range) => Math.min(range.summaryMaxChars ?? Infinity, ctx.config.compress.maxSummaryLength)))].sort((a, b) => a - b);
    const fingerprint = createHash("sha256").update(JSON.stringify([
        planFingerprint, ctx.config.compress.minSummaryLength, ctx.config.compress.maxSummaryLength, caps,
    ])).digest("hex");
    const key = "externalSummaryConfigHash";
    const previous = ctx.session.metadata[key];
    const streak = readCompressLoopStreak(ctx.session);
    if (streak?.cause === "external-summary" && ((typeof previous === "string" && previous !== fingerprint) || Date.now() - streak.lastAt > COMPRESS_LOOP_DECAY_MS)) {
        // #7300 reworked clearCompressLoopStreak into a success gate with a
        // substantial-fold guard; a config repair is not a compression success,
        // so erase the streak directly (original #6905 repair semantics).
        clearCompressFailures(ctx.session);
        writeCompressLoopStreak(ctx.session, undefined);
    }
    if (previous !== fingerprint) {
        ctx.session.metadata[key] = fingerprint;
        markDirty(ctx.session);
    }
    const detail = compressBreakerDetail(ctx.session);
    return detail?.cause === "external-summary" ? externalSummaryPauseParagraph(detail.n) : "";
}

export function recordExternalSummaryFailure(ctx: RewriteCtx, ranges: ParsedRange[], advice: string): string {
    const key = normalizedSpecKey(ranges);
    return recordCompressFailure(ctx.session, key, advice, false) + noteCompressLoopFailure(ctx, key, undefined, "external-summary");
}

export function compressBreakerArmed(session: Session): boolean {
    return compressBreakerDetail(session) !== undefined;
}

/** #2432: the last recorded compress-failure cause, readable while the breaker
 *  is NOT yet armed (n < threshold) and within the decay window. acp_status
 *  uses it to stop advertising ranges the moment a failure is attributed to a
 *  dead substrate or a foreign ref generation — before the third failure arms
 *  the breaker and the model has already been pointed at failing ranges twice. */
export function compressLastFailureCause(session: Session): string | undefined {
    const s = readCompressLoopStreak(session);
    if (!s || Date.now() - s.lastAt > COMPRESS_LOOP_DECAY_MS) return undefined;
    return s.cause;
}

// #2360 §2: while the breaker is armed, the kernel's per-error retry guidance
// ("Run acp_status, then call the compress tool again …") sits in the SAME
// receipt as the breaker paragraph's "do not poll acp_status" — the looping
// model got two contradictory orders in one tool result and obeyed neither
// (observed: 3 blind re-issues, zero acp_status calls). Scrub the known
// kernel sentences from the model-visible receipt while armed; the operator
// log keeps the full text. The wording lives in kernel/src/compress.ts
// (gateMessage variants) — if it drifts the scrub misses and the pre-#2360
// behavior returns, which is no worse than today.
const KERNEL_RETRY_GUIDANCE = [
    "Run acp_status, then call the compress tool again using only the refs it reports.",
    "Continue the task, or run acp_status and target one of the CURRENT compressible ranges it reports.",
    "Do not retry this range in any form \u2014 run acp_status and target only the live refs it reports.",
] as const;

function scrubKernelRetryGuidance(errs: string): string {
    let out = errs;
    for (const g of KERNEL_RETRY_GUIDANCE) out = out.split(g).join("");
    return out;
}

/** #2360 §2.4: name the failure class so model and user can tell at a glance
 *  who owns the fix — stale refs (transient), an already-covered range
 *  (nothing to do), or a destroyed substrate (host-native compaction landed
 *  outside bili's knowledge — structural, report it instead of retrying).
 *  Derived from the kernel's gate-message variants (kernel/src/compress.ts);
 *  the escalated fold-drift flag (#2193) sharpens the unanchored case into
 *  the substrate verdict. */
function compressFailureCause(errs: string, session: Session): string {
    if (errs.includes("cannot be anchored")) {
        return session.metadata[METADATA_DRIFT_ESCALATED] === true
            ? "substrate-destruction — host-native compaction or bulk client-side history rewrite landed outside bili's knowledge (#1729/#2193); structural, report it"
            : "content-changed — the messages behind those refs changed and carry new refs now";
    }
    // #3302: "unknown" now covers three sub-cases (earlier generation, typo,
    // sparse-space gap) — name the class honestly; the prefix stays stable for
    // downstream startsWith matching (acp_status verdict sections).
    if (errs.includes("every ref is unknown to this session")) return "stale-ref — the refs do not exist in this session's ref space (another generation, a typo, or pruned gaps)";
    if (errs.includes("covered by active block")) return "covered-by-block — nothing new to fold in that window";
    return "";
}

/** Highest allocated mNNNNN number in the session's ref map (0 when empty). */
function highestMappedRef(state: Pick<CompressionState, "messageRefs">): number {
    let highest = 0;
    for (const ref of Object.keys(state.messageRefs?.byRef ?? {})) {
        const m = M_REF_NUM_RE.exec(ref);
        if (m) highest = Math.max(highest, Number(m[1]));
    }
    return highest;
}

/** #6712: number-preserving scrub marker for a stale requested ref. `m00010`
 *  becomes `[stale-ref:00010]` — the digits stay in the receipt so the caller
 *  can tell which ref it used (and the `range …:` diagnostic line stays
 *  readable), while the bare `mNNNNN` token never reaches the client-persisted
 *  receipt, so the #2146 echo channel stays dead. Non-m ids (unreachable when
 *  `beyond` fires, which requires m-refs) fall back to the bare marker. */
function staleRefMarker(id: string): string {
    const m = /^m(\d+)$/i.exec(id.trim());
    return m ? `[stale-ref:${m[1]}]` : "[stale-ref]";
}

/** #2146: every requested endpoint sits strictly ABOVE the session's highest
 *  mapped m-ref. Such refs cannot exist in this session (refs are never
 *  pre-allocated); the kernel now classifies that case as above-frontier
 *  (#3302) and this note reinforces it with the model-visible consequence —
 *  NO superset of such refs can ever compress — so the model stops re-anchoring
 *  on other stale artifacts instead. */
export function beyondFrontierNote(state: Pick<CompressionState, "messageRefs">, ranges: Array<{ startRef: string; endRef: string }>): string {
    const highest = highestMappedRef(state);
    if (highest <= 0 || ranges.length === 0) return "";
    const allAbove = ranges.every((r) => {
        const s = M_REF_NUM_RE.exec(r.startRef.trim());
        const e = M_REF_NUM_RE.exec(r.endRef.trim());
        return !!s && !!e && Number(s[1]) > highest && Number(e[1]) > highest;
    });
    if (!allAbove) return "";
    const hi = `m${String(highest).padStart(5, "0")}`;
    return ` All requested refs are above this session's highest ref (${hi}) — they cannot exist here (this session allocates no future refs). They are stale artifacts from an earlier session generation left in your visible history; NO superset of them can ever compress. Request only refs ≤ ${hi}, or call acp_status for the live ranges.`;
}

/** #4252 follow-up: PARTIALLY past the frontier — some endpoint above the
 *  highest stored ref while another sits inside it. beyondFrontierNote
 *  (#2146) only fires when EVERY endpoint is above, so a start-in/end-out
 *  range fell through to generic guidance while allocation lagged rendering
 *  (the model sees refs in its transcript that the store has not minted yet)
 *  and it blind-retried against a moving ceiling (incident session 01a15993:
 *  5× gate:none-resolved inside 8 minutes, breaker armed). Name the ceiling
 *  and the clamp explicitly so one retry converges. Fires only when the
 *  all-above note is absent (the two are mutually exclusive by design). */
export function frontierClampNote(
    state: Pick<CompressionState, "messageRefs">,
    ranges: Array<{ startRef: string; endRef: string }>,
    beyond: string,
): string {
    if (beyond !== "" || ranges.length === 0) return "";
    const highest = highestMappedRef(state);
    if (highest <= 0) return "";
    const over = ranges.filter((rg) => {
        const s = M_REF_NUM_RE.exec(rg.startRef.trim());
        const e = M_REF_NUM_RE.exec(rg.endRef.trim());
        return !!s && !!e && (Number(s[1]) > highest || Number(e[1]) > highest);
    });
    if (over.length === 0) return "";
    const hi = `m${String(highest).padStart(5, "0")}`;
    const list = over.map((rg) => `${rg.startRef}–${rg.endRef}`).join(", ");
    return ` Range(s) ${list} extend past this session's highest stored ref (${hi}) — refs are minted as messages are stored, so numbers you can already see rendered may not be ingestible yet. Retry with endId ≤ ${hi}, or call acp_status for the live compressible span.`;
}

/** #6855: the SUCCESS headline must name the range the kernel actually
 *  folded. #4521 clamps an endId above the session's highest allocated ref
 *  down to the highest visible message (the "aiming at the newest tail"
 *  leniency), but the receipt's detail is built from the REQUESTED ranges —
 *  so a clamped success taught the model a ceiling that was never minted
 *  ("Compressed m03693–m03799" when only m03693–m03712 was folded), and its
 *  next call anchored its START at requested-end+1, which #4521 refuses by
 *  design (observed: session 01a1dd94, 22:13 clamp → 22:15 m03800 refusal ×2).
 *  Re-state the effective end; the kernel's snapped warning (carried in
 *  `warnings`) keeps the requested number for correlation.
 *  Clamp the displayed end of a range only when the kernel's own warnings
 *  carry the matching `endId="..."` clamped note — a range the kernel
 *  hard-refused per-range (e.g. START also above the frontier) was NOT
 *  folded and must stay shown exactly as requested, next to its
 *  apply-error note. Missing note / unparseable endpoint = unchanged
 *  (worst case reproduces the pre-fix receipt, never a wrong one). */
export function effectiveCompressedDetail(
    ranges: Array<{ startRef: string; endRef: string }>,
    highest: number,
    warnings: string[],
    foldedSpans?: Array<{ requestedStartRef: string; requestedEndRef: string; startRef: string; endRef: string }>,
): string {
    if (ranges.length === 0) return "";
    const hi = `m${String(highest).padStart(5, "0")}`;
    return ranges
        .map((rg) => {
            const s = M_REF_NUM_RE.exec(rg.startRef.trim());
            const e = M_REF_NUM_RE.exec(rg.endRef.trim());
            // #9885: an IN-BOUNDS raw fold whose coverage was shrunk by an
            // integrity withdrawal / carrier exclusion must headline the
            // ACTUAL folded span, not the request (#9883's receipt-side
            // residual). The created blocks carry the requested range
            // (requestedStartRef/EndRef) and the actual covered frontier
            // (resolveBlockSpan). Override only when an in-bounds m-ref range
            // maps to created block(s) whose actual span is a strict shrinkage
            // of the request. Above-frontier ranges keep the #6855 clamp path
            // below; bN/block-ref, unmatched, and non-shrunk ranges keep the
            // requested display (worst case = the pre-fix receipt, never wrong).
            // NB: only the #6855 clamp warning re-states the requested number;
            // withdrawal/carrier warnings do not carry it — the withdrawn residue
            // stays visible via the nudge / acp_status compressible-ranges list.
            if (foldedSpans && s && e && highest > 0 && Number(e[1]) <= highest) {
                const matching = foldedSpans.filter(
                    // trim BOTH sides: a whitespace-drifted ref (" m00005 ") still
                    // folds (refToIndex trims), and the block keeps the raw string,
                    // so matching only the receipt side would silently miss (#9885 N1).
                    (f) => f.requestedStartRef.trim() === rg.startRef.trim() && f.requestedEndRef.trim() === rg.endRef.trim(),
                );
                const parsed = matching.map((f) => ({ f, fs: M_REF_NUM_RE.exec(f.startRef), fe: M_REF_NUM_RE.exec(f.endRef) }));
                if (matching.length > 0 && parsed.every((x) => x.fs && x.fe)) {
                    const loEntry = parsed.reduce((a, b) => (Number(a.fs![1]) <= Number(b.fs![1]) ? a : b));
                    const hiEntry = parsed.reduce((a, b) => (Number(a.fe![1]) >= Number(b.fe![1]) ? a : b));
                    if (Number(loEntry.fs![1]) > Number(s[1]) || Number(hiEntry.fe![1]) < Number(e[1])) {
                        return `${loEntry.f.startRef}–${hiEntry.f.endRef}`;
                    }
                }
            }
            const clamped =
                highest > 0 &&
                !!s && !!e &&
                Number(s[1]) <= highest &&
                Number(e[1]) > highest &&
                warnings.some((w) => w.includes(`endId="${rg.endRef.trim()}"`));
            return clamped ? `${rg.startRef.trim()}–${hi}` : `${rg.startRef}–${rg.endRef}`;
        })
        .join(", ");
}

/** #2592/F3: after a host-native compaction rebase (resetSessionCompression)
 *  the ref numbering restarted, so pre-rebase refs the model still cites can
 *  never resolve again. Name the rebase as the deterministic cause so the
 *  model stops treating the unknown refs as typos and re-anchors on the live
 *  snapshot instead. Fires only for the below-frontier stale-ref case — when
 *  every requested ref sits above the frontier, #2146's note already names
 *  the earlier-generation cause. */
export function rebaseNote(session: Session, errs: string, beyond: string): string {
    if (beyond !== "" || !errs.includes("every ref is unknown to this session")) return "";
    if (typeof session.metadata.nativeCompactionAt !== "number") return "";
    return ` This session was rebased (host-native compaction) — refs minted before the rebase no longer resolve and no retry can revive them.`;
}

// #1029: after a session-generation change (client restart/fork starts a fresh
// session instance whose refs restart at m00001), stale refs from the previous
// generation fail resolution. The kernel gate points at acp_status; inline the
// current span here so the model can re-issue immediately without the round-trip.
// 2026-11-17 (session 01a1e89d, qwen3.8-27b): the receipt that carries this
// line is PERSISTED in visible history, so a long session accumulates many
// stale copies with different max refs. The model read them as simultaneously
// true ("summaries claimed m02129–m02325, but the highest ref is m02255 —
// something's off"), then aimed compress calls at phantom endpoints
// (m02383/m02489, all above the real frontier) in a 7-call loop. The label
// below makes each copy self-describe as a point-in-time snapshot and names
// the newest copy as the live frontier. Model-facing wording — any future
// edit keeps this stale-copy disambiguation.
function currentRefsSnapshot(ctx: RewriteCtx): string {
    // Refs live in state.messageRefs (mNNNNN namespace); message ids are raw
    // client ids and carry no ref numbers.
    let loId = "";
    let hiId = "";
    let loN = Infinity;
    let hiN = -1;
    for (const ref of Object.keys(ctx.session.state.messageRefs?.byRef ?? {})) {
        const m = M_REF_NUM_RE.exec(ref);
        if (!m) continue;
        const n = Number(m[1]);
        if (n < loN) { loN = n; loId = ref; }
        if (n > hiN) { hiN = n; hiId = ref; }
    }
    if (!loId || !hiId) return "";
    const activeBlocks = ctx.session.state.blocks.filter((b) => b.active).length;
    // 2026-11-24 (session 01a2076a, qwen3.8-27b): the previous wording put the
    // visible count BEFORE the span ("134 visible message(s), refs m00001–
    // m01643") and a weak model read it as "134 messages BEYOND m01643" — it
    // then aimed compress calls at m01643+134=m01777 and other phantom
    // endpoints (six over-shoots in one session, each clamped). The count is a
    // SUBSET of the span: state the span + "nothing above hiId exists" FIRST,
    // then the visible count as an explicit subset — the two numbers must
    // never read as adjacent ranges.
    return ` [Context snapshot at the moment of THIS receipt — point-in-time only: refs are minted continuously, so every earlier copy of this line in the transcript is stale, and the newest copy is the current frontier. Refs minted so far: ${loId}–${hiId}; the newest message is ${hiId} — refs are minted in order and never pre-allocated, so NOTHING numbered above ${hiId} exists. Currently visible: ${ctx.messages.length} message(s)${activeBlocks > 0 ? ` and ${activeBlocks} active block(s) (their folded refs sit inside the same range)` : ""} — every visible ref is a SUBSET of ${loId}–${hiId}, not a tail beyond it. Refs restart at m00001 after a session-generation change — request only refs inside the newest such snapshot, or call acp_status for exact compressible ranges.]`;
}

// #1294 P1: one-line integrity fingerprint per created/updated block — exact
// char length, the #4313 covered-time span and the head/tail excerpts
// (newlines flattened to spaces) so the model can verify its summary was
// stored intact without decompressing. 2026-11-18 (owner): the literal
// `head`/`tail` LABELS were removed — with them the line read as "only the
// ends were stored" and models answered by defensively decompressing fresh
// blocks (#2544); the unlabeled excerpts keep the #1294 self-check and the
// #1615 surrogate-safe cuts without that reading.
export function summaryFingerprintLine(blockId: string, summary: string, range?: { startTs: number; endTs: number } | null): string {
    // #1615: code-unit cuts can split a surrogate pair and the lone half
    // breaks upstream JSON parsing of the whole body — clamp + scrub (#816
    // family, third site; never slice model-visible text by hand again).
    const head = scrubLoneSurrogates(safePrefix(summary, 30).replace(/\r?\n/g, " "));
    const tail = scrubLoneSurrogates(safeSuffix(summary, 100).replace(/\r?\n/g, " "));
    // #4313: the covered window's local time span, appended deterministically
    // from STORED stamps (state.tsStamps) — never a wall-clock read here.
    const span = range ? ` [${formatTagTime(range.startTs)} – ${formatTagTime(range.endTs)}]` : "";
    return ` · ${blockId} full summary ${summary.length}ch${span} "${head} … ${tail}"`;
}

/** #4313: resolve a block's covered time window from the persisted first-sight
 *  stamps (tokenSnapshot discipline). ALL covered ids — the effective message
 *  ids plus any resolvable boundary refs (bN-shaped boundary specs are not
 *  raw ids and simply don't resolve) — must carry a stamp; one unknown time
 *  anywhere in the coverage voids the range instead of silently narrowing it
 *  (a range that starts late would claim events happened later than they
 *  did). The receipt then keeps its pre-feature format. */
export function blockCoverageTimes(block: CompressionBlock, state: CompressionState): { startTs: number; endTs: number } | null {
    const stamps = state.tsStamps;
    if (!stamps) return null;
    let lo: number | undefined;
    let hi: number | undefined;
    const covered = new Map<string, number | undefined>();
    const consider = (id: string | undefined | null) => {
        if (!id || covered.has(id)) return;
        covered.set(id, stamps[id]);
    };
    for (const id of block.effectiveMessageIds) consider(id);
    consider(block.startRef ? state.messageRefs.byRef[block.startRef] : undefined);
    consider(block.endRef ? state.messageRefs.byRef[block.endRef] : undefined);
    for (const ts of covered.values()) {
        if (typeof ts !== "number") return null; // never invent / narrow a range
        if (lo === undefined || ts < lo) lo = ts;
        if (hi === undefined || ts > hi) hi = ts;
    }
    return lo !== undefined && hi !== undefined ? { startTs: lo, endTs: hi } : null;
}

// #1718: log-safe variant of the fingerprint line. Summaries are
// conversation-derived text (local paths, task state, decisions, commands), so
// bili.log must carry only the length — never the head/tail excerpts. The
// model-facing receipt keeps the full fingerprint (#1294 integrity check);
// the two consumers diverge by design.
export function summaryFingerprintLogLine(blockId: string, summary: string): string {
    return ` · ${blockId} summary ${summary.length}ch`;
}

// #1718: m.id is a DETERMINISTIC content hash (deriveMessageId: sha256 over
// role|contentType|toolCallId|toolName|text, see docs/message-identity.md) — logging
// it raw lets identical messages be correlated across sessions/runs/machines
// and enables offline guessing against low-entropy content. Salt with a
// per-process random value: joins within one run still work, cross-run
// correlation dies, and guessing is impossible without the salt (which never
// leaves the process).
const MSG_ID_LOG_SALT = randomBytes(8).toString("hex");
export function saltedMsgIdForLog(id: string, salt: string = MSG_ID_LOG_SALT): string {
    return "x_" + createHash("sha256").update(`${salt}:${id}`).digest("hex").slice(0, 10);
}

// #1494: entries dropped at PARSE time vanish from `ranges`, so the success
// line ("Compressed <detail>") and the 0-blocks failure both list only the
// survivors — a 3-entry call that silently loses one reads as a clean 2-block
// success (the exact report in the issue; the kernel diagnostics carry the
// per-entry reasons but nothing surfaced them when ≥1 range survived).
function droppedEntriesNote(diagnostics: CompressParseDiagnostics): string {
    // #1495: a gateway-stringified content array can arrive CUT — the lenient
    // parser salvages only the complete leading entries (kind="truncated") and
    // the unterminated tail is lost without counting as invalidItems.
    if (diagnostics.kind === "truncated" && diagnostics.invalidItems <= 0) {
        return `[The compress arguments arrived TRUNCATED — only the complete leading entries could be salvaged; any requested range not listed above was LOST, not compressed. Check acp_status for what is still compressible and re-issue the missing range(s).]`;
    }
    if (diagnostics.invalidItems <= 0) return "";
    const reasons = (diagnostics.invalidReasons ?? []).slice(0, 3).map((r) => (r.length > 160 ? safePrefix(r, 160) + "..." : r));
    const why = reasons.length > 0 ? reasons.join(" | ") : `${diagnostics.invalidItems} entr(ies) failed validation (parse kind=${diagnostics.kind})`;
    const n = diagnostics.invalidItems;
    return `[${n} of the submitted entr${n === 1 ? "y" : "ies"} ${n === 1 ? "was" : "were"} REJECTED and NOT compressed: ${why}. Re-issue the rejected range${n === 1 ? "" : "s"} in a new compress call.]`;
}

// #1387 (pi-side #420/#521 alignment): post-compress continuation contract.
// Silence after success is not a stop signal — models extrapolate ghost endIds
// past the session tail and burn a round on kernel rejection. Wording is
// verbatim pi-side so both hosts speak the same contract.
const NO_RANGES_REMAIN_TEXT = "No compressible ranges remain — the context is already at its minimum; continue the task without compressing.";
// #4331 / pi #521 anti-nag rule: below this TOTAL uncovered mass the receipt
// keeps the legacy wording — small leftovers outside the offer must not re-nag
// on every fold. Material leaks (the #4331 class: tens of K tokens raw) override it.
const UNCOVERED_RECEIPT_FLOOR_TOKENS = 10_000;

// #2404: the tail's "remaining ranges" is the LAST NUDGE's offer (the pre-fold
// set the model acted on) minus the just-folded spans — NOT a fresh post-fold
// recompute. Recomputing from live state advances the protection window, so a
// range still protected at nudge time becomes eligible only AFTER the fold and
// leaks into the receipt; the model then folds it at ZERO conversation growth,
// each fold rewriting the history prefix and invalidating the upstream prefix
// cache (fold #1's uncached re-read is paid again by fold #2). Pinning the list
// to the pre-fold offer keeps a not-yet-offered (still-protected) range out of
// the receipt, so the protection holds. Wording unchanged (KDD #8: prompt text
// is kernel-owned) — this is pure bili-side gating.
type CompressibleRangeItem = NonNullable<NudgeDecision["compressibleRanges"]>[number];

// Refs are zero-padded mNNNNN, stable across folds (kernel id-never-reused
// contract); compare numeric parts. Two [start,end] spans overlap iff neither
// ends before the other starts.
function spanNum(ref: string): number {
    const n = Number(ref.replace(/\D/g, ""));
    return Number.isFinite(n) ? n : 0;
}
function spansOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
    const aLo = Math.min(spanNum(aStart), spanNum(aEnd));
    const aHi = Math.max(spanNum(aStart), spanNum(aEnd));
    const bLo = Math.min(spanNum(bStart), spanNum(bEnd));
    const bHi = Math.max(spanNum(bStart), spanNum(bEnd));
    return aLo <= bHi && bLo <= aHi;
}

function postCompressTail(ctx: RewriteCtx, cleanSuccess: boolean, submitted: Array<{ startRef: string; endRef: string }>, foldedState?: CompressionState): string {
    // #9725: for an egress fold the pre-booking commit in applyRanges is gated
    // off, so ctx.session.state may still be PRE-fold here — callers pass the
    // state the fold WILL commit. Every fold-mutated read (deadRefs, blocks via
    // processTurn/uncoveredAudit) must see it, or the tail advice and the audit
    // would screen against PRE-fold state. Absent -> ctx.session.state (the
    // non-egress path, where the commit already ran).
    const state = foldedState ?? ctx.session.state;
    // Same gates as handleAcpStatus: viability floor + the submit gate's raw char
    // count — never advertise a range the kernel would reject (#847).
    const minChars = ctx.config.compress.minCompressRange;
    // #10215 Finding6: hard-overflow islands survive the submit gate (same signal
    // the recommend/offer/fold sides use), so the tail advice matches the offer.
    const hardOverflow = (ctx.lastNudge?.contextUsage ?? 0) >= 1.0;
    const submitGate = (r: CompressibleRangeItem): boolean =>
        minChars <= 0 || hardOverflow || ((r.chars ?? r.tokens * 4) + (r.reasoningTokens ?? 0) * 4) >= minChars;
    let base: CompressibleRangeItem[];
    let tier: number | null;
    if (ctx.lastNudge) {
        // Baseline = this request's prepare-time offer (already viable-filtered
        // by the prepare step), NOT a post-fold recompute (#2404).
        base = excludeDeadRefRanges(viableRanges(ctx.lastNudge.compressibleRanges).filter(submitGate), state.deadRefs);
        tier = ctx.lastNudge.tier ?? null;
    } else {
        // Lane without a pinned offer → fall back to the live recompute (same
        // source as #389); preflight now pins its round's own nudge (#4227).
        // processTurn is pure; the returned state is deliberately NOT adopted.
        let nudge: NudgeDecision | undefined;
        try {
            const turn = ctx.core.processTurn({
                // #5139: same view-class fix as liveCompressionRanges — outbound-only
                // markers must not endpoint ranges screened against the apply view.
                messages: withoutTurnSeparators(ctx.messages),
                state,
                config: ctx.config,
                tokenCount: statusInputBaseline(ctx.session),
                renderTags: "none",
                // #3236: screen advertised tail ranges on the apply class.
                applyView: ctx.compressMessages,
            });
            nudge = turn.nudge;
        } catch {
            return "";
        }
        if (!nudge) return "";
        // The kernel's own eligibility verdict governs the tail: a decision
        // struct with shouldInject === false is the kernel saying the leftover
        // ranges sit below its threshold/floor/cadence (e.g. a 1-message
        // residue exposed by a smaller preserveRecentMessages window, #3058).
        // Advertising them anyway re-nags at zero pressure — the exact disease
        // #1387 (pi #521) fixed. shouldInject=false ⇒ nothing actionable ⇒ fall
        // through to the stop-signal logic below (never list the ranges).
        if (nudge.shouldInject) {
            base = excludeDeadRefRanges(viableRanges(nudge.compressibleRanges).filter(submitGate), state.deadRefs);
        } else {
            base = [];
        }
        tier = nudge.tier ?? null;
    }
    // Drop the offers this call just folded; everything else stays advertised
    // ("compressed 2 of 3 -> show the 1"). Only when ALL offered folded does the
    // stop signal fire below. Ranges not in the pre-fold offer never appear here.
    const remaining = ctx.lastNudge
        ? base.filter((r) => !submitted.some((s) => spansOverlap(r.startRef, r.endRef, s.startRef, s.endRef)))
        : base;
    // #7318: the receipt's "fold more" recommendation — the remaining-offer
    // range list AND the uncovered-history note — is opt-in via
    // compress.postComPressTail (default OFF, stamped per round on
    // session.transient by src/server/handle.ts). Re-advertising ranges after
    // every successful fold drove models into endless fold loops against
    // explicit user stop requests (#7318: 200+ folds in one night; #6522 and
    // #5872 are the same family), each fold rewriting the context prefix and
    // re-billing the prompt cache. The per-turn growth nudge (KDD #8) is a
    // separate channel and is untouched by this knob. The verbatim stop
    // signal below is NOT part of the recommendation — it stays in both
    // modes; with the recommendation off, ranges still outstanding mean the
    // receipt says nothing (no list, no "no ranges remain" claim).
    const recommend = unpromptedGateOf(ctx.session).postComPressTail;
    if (remaining.length > 0) {
        if (!recommend) return "";
        return `\n\nCurrent compressible ranges (use these refs exactly as listed):\n${formatRanges(remaining, [])}\n${ONE_CALL_HINT}`;
    }
    // A tier-distillation nudge means block-boundary compress calls (bN..bM) are
    // still actionable — a stop signal there would contradict the tier trigger.
    // Partial failures stay silent too: the model still owes the errors an answer
    // before any "you are done" verdict (pi #521 gate).
    if (!cleanSuccess || tier !== null) return "";
    // #4331: offer exhaustion is NOT proof the context is at its minimum — the
    // verdict only sees this call's pre-fold offer, and mid-history runs can sit
    // outside every active block AND outside the offer (disjoint folds, dead-ref
    // holes, integrity withdrawals). Audit before making the global claim; the
    // verbatim contract string (#1387) stays intact for genuinely-drained
    // sessions. Advisory only: audit failure degrades to the old wording path.
    try {
        const audit = uncoveredAudit({
            core: ctx.core,
            messages: ctx.messages,
            state,
            config: ctx.config,
            tokenCount: statusInputBaseline(ctx.session),
            applyView: ctx.compressMessages,
            actionableSpans: remaining,
        });
        const runs = audit.runs;
        // #7463: the meter bills protected mass that no offer carries and no
        // model surface names by default — the bili log is its attribution
        // surface (offline diagnosis); one line per qualifying fold, tee'd.
        if (audit.mass.hardTokens + audit.mass.zoneTokens >= PROTECTED_MASS_RENDER_FLOOR) {
            ctx.log(`[acp-compress-obs] protected mass (metered, in no compress offer): hard ${audit.mass.hardTokens} tok (${audit.mass.hardCount} msg) + zone ${audit.mass.zoneTokens} tok (${audit.mass.zoneCount} msg) — top: ${audit.mass.topCarriers.length > 0 ? audit.mass.topCarriers.map((c) => `${c.label} ~${c.tokens}`).join(", ") : "none"}`);
        }
        if (runs.length > 0) {
            const totalMsgs = runs.reduce((s, r) => s + r.count, 0);
            const totalTok = runs.reduce((s, r) => s + r.tokens, 0);
            if (totalTok >= UNCOVERED_RECEIPT_FLOOR_TOKENS) {
                // #7318: recommendation off -> honest silence: no re-nag, and
                // no "already at its minimum" claim while material mass sits
                // uncovered (#4331).
                if (!recommend) return "";
                // #6522 anti-nag latch: notify at most ONCE per nudge-injection
                // cycle. Re-emitting the note after every subsequent successful
                // fold drove models into an infinite compress→note loop — as the
                // session grows the newly offered ranges sit INSIDE the big
                // uncovered tail run, so each fold split/shrunk a run and a
                // span-level "changed set" check still re-fired. The note is
                // advisory and the same detail stays available on demand via
                // acp_status(scope:"uncompressed") (read-only, no gate), so one
                // notice per cycle is enough. Each ACTUAL nudge injection
                // (src/server/handle.ts, nudgeOutcome === "injected") re-opens
                // the latch: a fresh nudge means the context grew big enough
                // again, a new compress-while-you-are-at-it moment. Restart
                // resets the latch (in-memory field) — at most one extra note.
                if (!ctx.session.uncoveredReceiptNoted) {
                    ctx.session.uncoveredReceiptNoted = true;
                    // #7463: name the protected mass in the same note — before
                    // this, the meter-vs-offer gap (usage bills it, no offer
                    // carries it, no surface names it) was unexplainable from
                    // the model's side after a drained-fold receipt. Rides the
                    // same #6522 latch: at most one note per nudge cycle.
                    const protectedNote = formatProtectedMassCompact(audit.mass);
                    return `\n\nUncovered history remains — all offered ranges are folded, but ${totalMsgs} msg(s) across ${runs.length} run(s), ${shortTokenCount(totalTok)} tok, sit outside every active block and are not in this call's offer: ${describeUncoveredRuns(runs)}. The context is not at its minimum (runs may sit below the fold-size gate — named for visibility, not as fold suggestions);${protectedNote} inspect with acp_status(scope:"uncompressed").`;
                }
                // Latch already fired this cycle but material mass still sits
                // uncovered (totalTok >= floor): stay silent, do NOT fall
                // through to the "No compressible ranges remain" claim below —
                // that would assert the context is at its minimum while a
                // >=floor run sits outside every active block (#4331 honesty;
                // the pre-#7318 code always returned the note here, never the
                // minimum claim). The detail stays available on demand via
                // acp_status(scope:"uncompressed").
                return "";
            }
        }
    } catch {
        // Fall through to the contract wording below.
    }
    return `\n\n${NO_RANGES_REMAIN_TEXT}`;
}

// #1495: the kernel's lenient parser salvages complete entries from damaged
// arguments (truncated gateway-stringified arrays, corrupted elements) and
// reports what it dropped via diagnostics — which this path only read on TOTAL
// failure. On partial success the receipt was a clean "[Compressed … → N
// block(s)]" for ranges that were requested but never folded. Every non-total
// receipt now names what was dropped so partial application stays visible and
// re-issuable. Apply-layer per-range errors (unknown refs, …) get the same
// treatment: previously also invisible when some other range in the batch
// succeeded.
function applyErrorNote(r: { errors: string[] }): string {
    if (r.errors.length === 0) return "";
    const errs = r.errors.slice(0, 3).map((e) => e.length > 200 ? `${safePrefix(e, 200)}…` : e).join(" | ");
    return ` Errors: ${errs}`;
}

// #1911: coverage at or above which one fold counts as a degenerate reset —
// the entire live context rewritten into the new block(s), prefix cache
// restarting from scratch. Hardcoded by design (config-surface discipline);
// hosts that want to penalize this shape grep the warn marker below.
const DEGENERATE_FOLD_COVERAGE = 0.8;

/** #3126: refuse up front when the proxy holds NO message view of this
 *  conversation while its ref table says refs exist. The plugin tool endpoint
 *  serves compress from a volatile in-memory view (session.transient.pluginMessages,
 *  with the fork-only pluginSnapshot as fallback) that is legitimately empty
 *  between model requests once the session object left the resident pool
 *  (pool byte budget sessionResidentMaxBytes, evictOldest) or the process restarted — state (every
 *  ref mapping) survives on disk, the message bytes do not (transient is never
 *  persisted; pluginSnapshot persists only for fork sessions, #2077). Feeding
 *  an empty view to the kernel dangles EVERY requested ref, records them all
 *  DEAD (the host commits applyCompression's cloned state even when zero blocks
 *  were created), and the receipt blames "content-changed" — none of which is
 *  true: the refs are intact and the view self-heals on the next model request
 *  (rememberPluginMessages after forward).
 *
 *  #3859: WHICH empty-view calls may still be handed to the kernel is decided
 *  by the kernel's own dead-ref test, not by span overlap. danglingMessageRefs
 *  records a requested ref dead exactly when that BOUNDARY ref is known to this
 *  session but not visible and not inside any active block's effectiveMessageIds
 *  — so a range that overlaps one block while its boundary refs sit in gaps
 *  between blocks passed the old overlap gate and got its live refs tombstoned.
 *  The gate now yields only when every requested range's message-ref boundaries
 *  are point-covered by some active block (block-ref boundaries carry no raw id
 *  and can never be tombstoned). That is also exactly the set of shapes the
 *  kernel could ever serve from state alone (#9726 removed the restoredInline
 *  refold shape; covered-span no-op receipts remain, already-compressed
 *  warnings): with a truly empty view nothing else anchors,
 *  so every uncovered-boundary shape can only fail or corrupt.
 *  Null = no refusal, proceed. */
export function noVisibleContextRefusal(
    ctx: RewriteCtx,
    ranges: ParsedRange[],
    opts?: { loopTracking?: boolean },
): ProxyToolResult | null {
    const view = ctx.compressMessages ?? ctx.messages;
    const mappedRefs = Object.keys(ctx.session.state.messageRefs?.byRef ?? {}).length;
    if (view.length > 0 || mappedRefs === 0) return null;
    // #3859: yield to the kernel only when its own dead-ref test cannot fire on
    // anything here — i.e. every requested message-ref boundary is point-covered
    // by an active block (mirrors danglingMessageRefs: same byRef lookup, same
    // effectiveMessageIds coverage; block-ref boundaries carry no raw id and are
    // skipped there too). Any uncovered boundary would be recorded DEAD on this
    // empty view while still live on disk. A boundary with no known rawId is
    // yielded deliberately: the kernel then only re-records ids already dead
    // (#3302, idempotent) or skips unknown ones — it can never corrupt a live ref.
    const byRef = ctx.session.state.messageRefs?.byRef ?? {};
    const coveredRawIds = new Set(
        ctx.session.state.blocks.filter((b) => b.active).flatMap((b) => b.effectiveMessageIds),
    );
    const unvouchable = ranges.some((r) => [r.startRef, r.endRef].some((ref) => {
        const parsed = parseBoundary(ref);
        if (!parsed || parsed.kind !== "message") return false;
        const rawId = byRef[parsed.raw] ?? byRef[indexToRef(parsed.numericId)];
        return Boolean(rawId) && !coveredRawIds.has(rawId);
    }));
    if (!unvouchable) return null;
    const detail = ranges.map((r) => `${r.startRef}–${r.endRef}`).join(", ");
    // #3918: the "self-heals on the next model request" promise holds ONLY when
    // the reloaded session survives between requests. When this session's
    // last-known live weight cannot fit alongside the current residents within
    // the byte budget, every request cycle ends with it evicted again and this
    // exact refusal repeats forever — say so plainly instead of advising an
    // impossible retry (the incident: a ~444 MiB image session ping-ponging
    // against an ~87.5 MiB peer under the 512 MiB default budget).
    const pressure = residentPressure(ctx.session.id);
    ctx.log(pressure.permanent
        ? `[acp-proxy: compress REFUSED ${detail} — no visible context (view=0 message(s), ${mappedRefs} ref(s) mapped); refs left untouched and nothing recorded as dead — PERMANENT: last-known weight ${formatMiB(pressure.weightBytes)} + other residents ${formatMiB(pressure.otherBytes)} > budget ${formatMiB(pressure.budgetBytes)}; the session cannot stay resident between model requests (#3918)]`
        : `[acp-proxy: compress REFUSED ${detail} — no visible context (view=0 message(s), ${mappedRefs} ref(s) mapped); refs left untouched and nothing recorded as dead — the view self-heals on the next model request (#3126)]`);
    const specKey = normalizedSpecKey(ranges);
    const repeatGuard = recordCompressFailure(ctx.session, specKey, pressure.permanent
        ? "This failure repeats until the resident pool can hold this session alongside the others — closing another open session or raising sessions.residentMaxBytes clears it; waiting for the next turn does NOT."
        : "This failure is the proxy's missing in-memory message view, not your refs — it clears on the next model request. Wait for that turn instead of re-issuing.");
    const loopGuard = opts?.loopTracking === false ? "" : noteCompressLoopFailure(ctx, specKey, undefined, "no-visible-context");
    const healClause = pressure.permanent
        ? ` THIS REFUSAL IS NOT TRANSIENT: your session's last measured memory footprint (~${formatMiB(pressure.weightBytes)}) plus the other resident sessions (~${formatMiB(pressure.otherBytes)}) exceed the resident pool budget (${formatMiB(pressure.budgetBytes)}), so every reload of this session is evicted again and no usable view survives between model requests — retrying now or after the next turn fails identically. To recover: finish or close the other open session(s), or raise sessions.residentMaxBytes in ~/.config/billion-context/billion-context.json (env twin BILI_SESSION_RESIDENT_MAX_BYTES) above ~${formatMiB((pressure.weightBytes ?? 0) + pressure.otherBytes)} and restart bili.`
        : "Do NOT retry now — every retry fails identically until the next model request re-sends the conversation and restores the view. Continue your task; after the next turn you can compress the same ranges again.";
    const receipt = `[Compression FAILED: no visible context — the proxy holds no live message view of this conversation right now (its in-memory copy was dropped between model requests, e.g. by memory eviction or a restart). Your refs are intact and NOTHING was marked dead: ${mappedRefs} ref(s) remain mapped, and this is NOT a ref problem.${healClause} [cause: no-visible-context]${repeatGuard}${loopGuard}]`;
    return compressResult(receipt, "refused", 0, "gate:no-visible-context");
}

/** #3982: evicted-session view recovery — when the effective live view is
 *  empty, restore the raw client view from the unified transcript (persisted
 *  on every save, #3911) BEFORE the no-visible-context gate above. Peek-only
 *  (a store must already exist); any unparsable row keeps the honest refusal.
 *  A non-empty live view stays authoritative — the store is never consulted
 *  for it. Shared by the plain-compress lane (applyRanges) and the external-
 *  summary lane (applyConfiguredCompression). */
export function recoverEvictedView(ctx: RewriteCtx): void {
    if ((ctx.compressMessages ?? ctx.messages).length > 0) return;
    // #9414: an egress session folds the rid-keyed normed flow, never the
    // raw unified-store tail. peekStoredTailView returns the client's raw
    // view (content-hash h_ ids) — folding it births blocks whose coverage
    // orphans the folded originals. When the closure handed us an empty
    // egress flow (fold nothing this pass), leave it empty rather than
    // refilling it with the hash-id window.
    if (ctx.session.metadata?.egressAuthority === true) return;
    const recovered = peekStoredTailView(ctx.session.id);
    if (recovered && recovered.length > 0) {
        ctx.compressMessages = recovered;
        ctx.log(`[acp-proxy: view recovered from the unified store — ${recovered.length} message(s); folding against the persisted raw view (#3982)]`);
    }
}

function formatMiB(bytes: number | undefined): string {
    if (bytes === undefined) return "?";
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

// #2749: display-stub re-submission guard. In plugin mode the model's only
// persistent record of a folded block's summary is the ~200-char display stub
// that hideConsumedCompressCalls writes into the re-sent call args
// (kernel/src/hide-consumed.ts SUMMARY_STUB_CHARS=200 — applied on both the
// live-range rewrite path and the orphan-compact path); the full-text
// acp_summary anchor is stripped there in plugin mode (#1316). Asked to
// summarize again — tier distillation, re-summarization — a model can "recall" only that
// fragment and submit it as if it were the full summary. minSummaryLength (50)
// accepts it and a large range then folds under the truncated record (worst
// variant: re-submitting a covered span silently SHRINKS its canonical summary).
// The stub set is harvested from the kernel's OWN outbound rewrite of the
// current messages rather than mirrored from constants: whatever fragments the
// model can actually see right now are exactly what gets rejected. Exact match
// only — legitimate prose (summaries containing an ellipsis, short summaries,
// ±1-char transcription drift) can never trip it.
export function visibleSummaryStubs(messages: CoreMessage[], state: CompressionState): Set<string> {
    let hidden: { messages: CoreMessage[] };
    try {
        hidden = hideConsumedCompressCalls(state, messages);
    } catch {
        return new Set();
    }
    const stubs = new Set<string>();
    for (const m of hidden.messages) {
        if (m.contentType !== "tool-call" || m.toolName !== COMPRESS_TOOL_NAME || typeof m.text !== "string") continue;
        let parsed: ReturnType<typeof parseCompressInput>;
        try {
            // #5161: quiet — this scan re-parses past calls on every fold; in
            // external-summary mode their summary-less entries are schema-legal,
            // so per-call rejection warns were pure false noise (the scan only
            // needs the summaries that DO parse).
            parsed = parseCompressInput(m.text, undefined, { quiet: true });
        } catch {
            continue;
        }
        for (const r of parsed.ranges) {
            const s = r.summary;
            // Structural band of a kernel-emitted stub: safePrefix(·, 199) +
            // U+2026 ⇒ length 199 or 200 ending in the ellipsis. A legitimate
            // summary never targets an exact 200-char cut mid-word, so this
            // band cannot false-positive on real prose.
            if ((s.length === 199 || s.length === 200) && s.endsWith("\u2026")) stubs.add(s);
        }
    }
    return stubs;
}

/** #8926: an attributed user quote in a submitted summary/topic must be
 *  grounded — the quoted text has to appear verbatim in a user-role
 *  message (the cited ref's message when it resolves). A tool-only range
 *  has no user message to quote, so a `用户 mNNNNN "..."` / `User said
 *  (mNNNNN): "..."` line naming one is fabricated by construction, however
 *  it reached the model (auto range description, prior summary, recall).
 *  Accepting it stores the invention as the user's own words. Narrow
 *  patterns only: unattributed quotes and paraphrases are untouched. */
const USER_QUOTE_RE = /(?:\u7528\u6237|User said|user said)\s*\(?(m\d{4,})\)?\s*[:\uFF1A]?\s*["\u201C\u300C]([^"\u201D\u300D]{4,}?)["\u201D\u300D]/g;

export function findUngroundedUserQuotes(ctx: RewriteCtx, ranges: ParsedRange[]): Array<{ startRef: string; endRef: string; citedRef: string }> {
    const view = ctx.compressMessages ?? ctx.messages;
    const byRef = ctx.session.state.messageRefs?.byRef ?? {};
    const byId = new Map(view.map((m) => [m.id, m] as const));
    const userTexts = view.filter((m) => m.role === "user" && typeof m.text === "string").map((m) => m.text as string);
    const hits: Array<{ startRef: string; endRef: string; citedRef: string }> = [];
    for (const r of ranges) {
        for (const field of [r.topic, r.summary]) {
            if (typeof field !== "string") continue;
            for (const m of field.matchAll(USER_QUOTE_RE)) {
                const citedRef = m[1]!;
                const quote = m[2]!.replace(/(?:\u2026|\.\.\.)\s*$/, "").trim();
                if (quote.length < 4) continue;
                const cited = byRef[citedRef] ? byId.get(byRef[citedRef]) : undefined;
                const grounded = cited
                    ? cited.role === "user" && typeof cited.text === "string" && cited.text.includes(quote)
                    : userTexts.some((t) => t.includes(quote));
                if (!grounded) hits.push({ startRef: r.startRef, endRef: r.endRef, citedRef });
            }
        }
    }
    return hits;
}

export function findVisibleStubResubmissions(ctx: RewriteCtx, ranges: ParsedRange[]): Array<{ startRef: string; endRef: string }> {
    const stubs = visibleSummaryStubs(ctx.compressMessages ?? ctx.messages, ctx.session.state);
    if (stubs.size === 0) return [];
    const hits: Array<{ startRef: string; endRef: string }> = [];
    for (const r of ranges) {
        if (typeof r.summary === "string" && stubs.has(r.summary)) hits.push({ startRef: r.startRef, endRef: r.endRef });
    }
    return hits;
}

/** #4316 layer 3 PR3/3, #4797 rework: resolve a compress call's refs
 *  against the CURRENT live map first, the superseded map second, and refuse
 *  only genuinely-dead cites.
 *
 *  The original span-scan refused any range with a superseded KEY anywhere
 *  between its endpoints — but the restamp's vacated numbers can be handed to
 *  other messages as seq+1 targets in the same sweep, so in a dense space a
 *  superseded key is routinely ALSO the live ref of a different message
 *  (exactly the numbers acp_status advertises). That made the guard reject
 *  every advertised range and dead-loop the session: "call acp_status" →
 *  status lists the same live numbers → refused again — the proxy's own
 *  preflight rescue included (#4797).
 *
 *  Resolution ladder, per ENDPOINT (span folding is endpoint-defined; the
 *  interior number scan only manufactured false hits):
 *  1. live in the current map → keep as-is (collision-band artifact, the
 *     common case for numbers straight out of acp_status / the nudge);
 *  2. superseded key (genuinely vacated) → identity-preserving translation
 *     oldRef → rawId → the same message's current ref — a model citing a
 *     number it saw BEFORE the restamp folds the SAME messages, never the
 *     new owner of that number;
 *  3. neither → leave to the kernel's boundary-not-found handling.
 *  Refusal only when an endpoint is a superseded key whose translation
 *  dead-ends (the message lost its mapping entirely — an honest stale cite).
 *
 *  Transitional honesty: sessions whose restamp predates kernel #5196's
 *  slot-retirement may still carry an ambiguity — a number restamped over a
 *  live occupant, so case 1 can in principle swallow a resent pre-restart
 *  call's intent. #4807 (#4797) traded that seconds-long replay window
 *  against a permanent deadlock; live-first keeps that trade. Kernels from
 *  #5196 onward retire every seat a mover vacates into its own seq+1, so no
 *  freshly stamped number ever names two messages and case 1 can never
 *  mis-engage on such data. */
interface SupersededResolution<T extends { startRef: string; endRef: string } = { startRef: string; endRef: string; summary: string }> {
    rejection: string | null;
    translatedRanges: T[];
    translated: number;
}

export function supersededRefRejection<T extends { startRef: string; endRef: string }>(
    ranges: T[],
    session: Session,
): SupersededResolution<T> {
    const superseded = session.restampSuperseded;
    const out: SupersededResolution<T> = { rejection: null, translatedRanges: [], translated: 0 };
    if (!superseded || superseded.size === 0) {
        out.translatedRanges = ranges.map((r) => ({ ...r }));
        return out;
    }
    const byRef = session.state.messageRefs?.byRef ?? {};
    const byRaw = session.state.messageRefs?.byRaw ?? {};
    const dead: string[] = [];
    const resolveEndpoint = (ref: string): string => {
        if (byRef[ref] !== undefined) return ref;
        const rawId = superseded.get(ref);
        if (rawId === undefined) return ref;
        const next = byRaw[rawId];
        if (typeof next === "string" && next !== ref && byRef[next] === rawId) {
            out.translated++;
            return next;
        }
        dead.push(ref);
        return ref;
    };
    out.translatedRanges = ranges.map((range) => ({
        ...range,
        startRef: resolveEndpoint(range.startRef),
        endRef: resolveEndpoint(range.endRef),
    }));
    if (dead.length === 0) return out;
    const listed = dead.slice(0, 5).join(", ");
    const more = dead.length > 5 ? ` (+${dead.length - 5} more)` : "";
    out.rejection = `ref(s) ${listed}${more} were re-numbered by the ledger alignment and no longer resolve to a live message. Re-read the current labels with acp_status and re-issue.`;
    return out;
}

// #5683: out-of-bounds gate helpers. The recommendation set a compress call may
// cover is judged by COVERAGE over message-ref indices: every index of a
// submitted range must be either already folded into an active block (an
// idempotent resubmit of covered refs reaches the kernel's own no-op receipt —
// those refs never sit in fresh recommendation lists, so excluding them would
// turn an idempotent resubmit into a false refusal) or inside a currently-
// recommended interval.

function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
    if (intervals.length === 0) return [];
    const sorted = intervals.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out: Array<[number, number]> = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
        const last = out[out.length - 1];
        if (sorted[i][0] <= last[1] + 1) last[1] = Math.max(last[1], sorted[i][1]);
        else out.push(sorted[i]);
    }
    return out;
}

/** The recommended intervals for THIS call: this request's prepare-time offer
 *  when present (the exact list the nudge text / acp_status showed), else a
 *  live recompute (plugin-lane ctxs carry no prepare snapshot). Same filters as
 *  the advertised surfaces: viable + dead-ref exclusion + minCompressRange. */
function recommendedIntervals(ctx: RewriteCtx): Array<[number, number]> {
    let ranges: CompressibleRange[] | undefined;
    if (ctx.lastNudge) {
        ranges = excludeDeadRefRanges(viableRanges(ctx.lastNudge.compressibleRanges ?? []), ctx.session.state.deadRefs);
    } else {
        ranges = liveCompressionRanges(ctx)?.ranges;
    }
    const minChars = ctx.config.compress.minCompressRange;
    // #10215 Finding6: hard-overflow islands are offered, so include them here too.
    const hardOverflow = (ctx.lastNudge?.contextUsage ?? 0) >= 1.0;
    const out: Array<[number, number]> = [];
    for (const r of ranges ?? []) {
        if (!hardOverflow && minChars > 0 && ((r.chars ?? r.tokens * 4) + (r.reasoningTokens ?? 0) * 4) < minChars) continue;
        const s = refToIndex(r.startRef);
        const e = refToIndex(r.endRef);
        if (s !== null && e !== null && s <= e) out.push([s, e]);
    }
    return mergeIntervals(out);
}

/** Ref-index runs covered by ACTIVE blocks — the covered-resubmit carve-out set. */
function coveredRefRuns(state: CompressionState): Array<[number, number]> {
    const byRaw = state.messageRefs?.byRaw ?? {};
    const nums = new Set<number>();
    for (const block of state.blocks) {
        if (!block.active) continue;
        for (const raw of block.effectiveMessageIds) {
            const ref = byRaw[raw];
            if (!ref) continue;
            const n = refToIndex(ref);
            if (n !== null) nums.add(n);
        }
    }
    const sorted = [...nums].sort((a, b) => a - b);
    const runs: Array<[number, number]> = [];
    for (const n of sorted) {
        const last = runs[runs.length - 1];
        if (last && n === last[1] + 1) last[1] = n;
        else runs.push([n, n]);
    }
    return runs;
}

/** Submitted ranges whose LIVE portion escapes the recommendation set. Empty
 *  array = every span stays within bounds (or is fully covered). Unresolvable
 *  refs are skipped — the downstream gates own those receipts. */
function outOfRecommendedRanges(ranges: ParsedRange[], ctx: RewriteCtx): string[] {
    const exempt = mergeIntervals([...recommendedIntervals(ctx), ...coveredRefRuns(ctx.session.state)]);
    const offending: string[] = [];
    for (const range of ranges) {
        const s = refToIndex(range.startRef);
        const e = refToIndex(range.endRef);
        if (s === null || e === null || s > e) continue;
        let pos = s;
        let within = false;
        for (const [a, b] of exempt) {
            if (b < pos) continue;
            if (a > pos) break;
            pos = Math.max(pos, b) + 1;
            if (pos > e) { within = true; break; }
        }
        if (!within) offending.push(`${range.startRef}–${range.endRef}`);
    }
    return offending;
}

export function applyRanges(parsed: ReturnType<typeof parseCompressInput>, ctx: RewriteCtx, opts?: { loopTracking?: boolean }): ProxyToolResult {
    // #2146: preflight overflow-compress is bili's OWN internal lane — its
    // failures have separate reporting (noteSkip) and must not arm the
    // model-facing circuit breaker on attempts the model never made.
    const trackLoop = opts?.loopTracking !== false;
    // #5683/#5943: unprompted-compression policy gate (timing). Model-initiated
    // calls only — bili's own overflow backstop folds ride loopTracking:false
    // above and never reach this check, so availability is unaffected even when
    // the nudge channel itself is suppressed. "armed" here reads as LIVE NUDGE
    // CREDIT (#5943): a window of NUDGE_CREDIT_ROUNDS model rounds minted by the
    // last actually-injected nudge, refreshed by each new one and decayed by
    // every un-nudged model round (see src/unprompted-gate.ts) — NOT this-round
    // arm, which refused every multi-round cleanup continuation.
    const gate = trackLoop ? unpromptedGateOf(ctx.session) : undefined;
    if (gate?.requireNudge && !gate.armed) {
        ctx.log("[acp-proxy: refused unprompted compress — no live nudge credit (window expired or never minted) (compress.requireNudge)]");
        // #6728: gate refusals charge the failure ledger like every other
        // reject path — otherwise a model re-submitting the same range gets
        // byte-identical receipts forever and the breaker never arms.
        const specKey =
          parsed.ranges.length > 0
            ? normalizedSpecKey(parsed.ranges)
            : "unprompted";
        // The spec-repeat guard text recordCompressFailure returns is dropped
        // by the collapse below (one counter, stated once — same as the scope
        // gate under it); only the ledger charge matters here.
        recordCompressFailure(ctx.session, specKey);
        const loopGuard = trackLoop ? noteCompressLoopFailure(ctx, specKey) : "";
        const occurrences = compressFailOccurrencesOf(ctx.session, specKey);
        // #6728: repeat-collapse, same shape as the parse-failure one-liner
        // below — the first refusal keeps the full teaching receipt; every
        // repeat gets one line pointing back at it.
        if (trackLoop && occurrences >= 2) {
            ctx.log(
                `[acp-proxy: unprompted-gate receipt collapsed to one-liner (attempt ${occurrences})]`,
            );
            return compressResult(
                `[Compression REFUSED again — this exact call has now been refused ${occurrences} time(s) the same way (compress.requireNudge); nothing was compressed. The full refusal and its conditions are in the FIRST refused receipt above — do not re-send this call verbatim.${loopGuard}]`,
                "refused",
                0,
                "unprompted",
            );
        }
        return compressResult(`[Compression REFUSED: unprompted compression is disabled on this route (compress.requireNudge) — you may only call compress while a nudge credit is live, i.e. within ${NUDGE_CREDIT_ROUNDS} model rounds of a compression nudge that was actually injected. No live credit right now: the last injected nudge's window has expired, or no nudge was ever injected. Continue the task without folding; when a nudge appears, follow its ranges.${loopGuard}]`, "refused", 0, "unprompted");
    }
    let { ranges, diagnostics } = parsed;
    if (ranges.length === 0) {
        ctx.log("[acp-proxy: compress call had no valid ranges; nothing compressed.]");
        const rawReasons = diagnostics.invalidReasons ?? [];
        for (const reason of rawReasons) ctx.log(`[acp-proxy: rejected entry: ${reason}]`);
        // #1029: keep the ENTIRE failure on ONE line. buildVisibilityMarker
        // (the ❌ status line streamed to the client) keeps only line 1, so the
        // old multi-line "Rejected entries:" list reached clients as a dangling
        // header with no entries — stored in client history and re-sent forever,
        // and useless for self-correction. Inline the reasons instead (full
        // list stays logged above).
        const reasons = rawReasons.slice(0, 3).map((r) => (r.length > 160 ? safePrefix(r, 160) + "..." : r));
        const why = reasons.length > 0 ? ` Rejected entries: ${reasons.join(" | ")}.` : "";
        // #1366: a call with NO content at all ({} / "" args — an "empty companion"
        // compress() emitted alongside the real one) must never be told to
        // "re-issue": a structurally empty call fails identically every time, so
        // that advice loops until the #847 guard trips. The #362 shape-drift case
        // ({ranges: …} instead of {content: …}) stays on the format lecture below:
        // there, fixing the key CAN succeed, so re-issue IS the right advice.
        const isEmptyCall =
            rawReasons.length === 0 &&
            (diagnostics.kind === "empty-input" ||
                (diagnostics.kind === "missing-content" && !(diagnostics.keys ?? []).includes("ranges")));
        // #1502: a raw-string argument the lenient parser could not salvage
        // (malformed-json/truncated; diag.length is set only for string inputs)
        // used to arrive here pre-degraded to {} and inherit the empty-call
        // verdict above. Name the real cause — syntax corruption, not emptiness —
        // safe label: length only, no payload echo (#1454 pattern).
        const argLen = diagnostics.length;
        const argCorruption =
            !isEmptyCall &&
            argLen !== undefined &&
            (diagnostics.kind === "malformed-json" || diagnostics.kind === "truncated");
        // #5981: an EMPTY call dispatched from a stream that was CUT before its
        // terminal event is not the model's empty companion call — the argument
        // deltas never arrived. The bytes are identical by the time the parser
        // sees them, so only the truncation stamp can tell the two apart. This
        // branch must run BEFORE the #847/#4812 failure ledgers: those counters
        // exist to detect a model repeating a spec it authored, and charging a
        // transport failure to them would (a) arm the model-facing breaker on
        // failures the model never caused and (b) collapse this receipt into a
        // do-not-retry refusal precisely when a retry is the correct action.
        const cutStream = isEmptyCall ? truncatedUpstreamOf(ctx.session) : undefined;
        if (cutStream !== undefined) {
            // #5981: the spec-keyed #847 ledger is deliberately NOT charged —
            // it tells the model "you have requested this exact spec N times",
            // which is false (the model never sent a spec; the bytes were cut).
            // The session-level #4812 streak IS charged: a transport that stays
            // broken must still bound the re-issue advice, or the model retries
            // a dead stream until the turn dies — the runaway #2146 exists to
            // stop. At the threshold this collapses into the same armed refusal
            // every other receipt gets.
            const lostLoopGuard = trackLoop ? noteCompressLoopFailure(ctx, `lost-in-transit:${diagnostics.kind}`, undefined, "truncated-upstream") : "";
            const lostArmed = trackLoop ? compressBreakerDetail(ctx.session) : undefined;
            ctx.log(`[acp-proxy: compress arguments lost in transit — the ${cutStream.protocol} stream was cut before its terminal event (${cutStream.cause}); not counted against the model's spec repeat guard]`);
            if (lostArmed !== undefined && lostArmed.n > COMPRESS_LOOP_THRESHOLD) {
                return compressResult(armedRefusalReceipt(lostArmed.n, lostArmed.decayMinutes), "refused", 0, `parse:${diagnostics.kind}:lost-in-transit`);
            }
            return compressResult(`[Compression FAILED: ARGUMENTS LOST IN TRANSIT — the upstream ${cutStream.protocol} stream carrying this call was cut before its terminal event (${cutStream.cause}), so the compress arguments never arrived. The call reached the proxy EMPTY through no fault of yours; nothing was compressed and this is NOT an empty-intent call. RE-ISSUE the compress call with the content you intended: ONE 'content' STRING holding every range, each block starting with its header line 'mNNNNN–mNNNNN optional topic' followed by that block's summary markdown.${lostLoopGuard}]`, "refused", 0, `parse:${diagnostics.kind}:lost-in-transit`);
        }
        const parseKey = `parse:${diagnostics.kind}:${diagnostics.invalidItems}:${rawReasons.slice(0, 3).join("|")}`;
        const guard = recordCompressFailure(
            ctx.session,
            parseKey,
            isEmptyCall
                ? "An empty call fails identically on every retry — drop it instead of re-issuing."
                : argCorruption
                    ? "Do not retry the same corrupt byte string — re-issue the call as one well-formed JSON object."
                    : "Fix the argument shape against the format below instead of re-issuing the same malformed call.",
        );
        const loopGuard = trackLoop ? noteCompressLoopFailure(ctx, parseKey) : "";
        // #4812: enforce the armed breaker on parse-failure receipts — see
        // armedRefusalReceipt for the invariants (arm-moment receipt unchanged;
        // parsing-valid calls never blocked; preflight lane untouched via
        // trackLoop).
        const armedDetail = trackLoop ? compressBreakerDetail(ctx.session) : undefined;
        if (armedDetail !== undefined && armedDetail.n > COMPRESS_LOOP_THRESHOLD) {
            ctx.log(`[acp-proxy: parse-failure receipt collapsed to short refusal (breaker armed, n=${armedDetail.n}, kind=${diagnostics.kind})`);
            return compressResult(armedRefusalReceipt(armedDetail.n, armedDetail.decayMinutes), "refused", 0, `parse:${diagnostics.kind}`);
        }
        // Repeat-parse-failure collapse: from the 2nd identical parse failure
        // on, the full format lecture + eligibility list re-appends ~200 words
        // per retry (the field loop stacked 8 receipts before stopping, and
        // the per-retry counter fed the model's "the user keeps asking the
        // same message" misread). The FIRST failure keeps the full teaching
        // receipt; every repeat gets ONE line pointing back at it. The
        // spec-repeat guard text is dropped here on purpose — one counter,
        // stated once.
        const occurrences = compressFailOccurrencesOf(ctx.session, parseKey);
        // #4812: collapse to a one-liner only on the tracked lane — the
        // preflight lane (loopTracking:false) must always return the full
        // receipt (it never arms and never collapses).
        if (trackLoop && occurrences >= 2) {
            ctx.log(`[acp-proxy: parse-failure receipt collapsed to one-liner (attempt ${occurrences}, kind=${diagnostics.kind})]`);
            return compressResult(`[Compression FAILED again — this exact call has now failed ${occurrences} time(s) the same way (kind=${diagnostics.kind}); nothing was compressed. The full format guide and eligible ranges are in the FIRST failed receipt above — do not re-send this call verbatim.${loopGuard}]`, "refused", 0, `parse:${diagnostics.kind}`);
        }
        if (isEmptyCall) {
            return compressResult(`[Compression FAILED: the call carried no content at all (kind=${diagnostics.kind}) — an empty compress() compresses nothing and can never succeed. Do NOT re-issue an empty call; if you meant to compress, put content as ONE non-empty string in that SAME single call — each block headed by a 'mNNNNN–mNNNNN optional topic' line followed by its summary markdown.${guard}${loopGuard}${RETURN_TO_TASK_SUFFIX}]`, "refused", 0, `parse:${diagnostics.kind}`);
        }
        if (argCorruption) {
            const truncNote = diagnostics.kind === "truncated" ? " (looks truncated)" : "";
            return compressResult(`[Compression FAILED: the call's arguments (${argLen} chars) were not parseable JSON${truncNote} — the intended content was lost and nothing was compressed. Re-issue ONE compress call whose arguments parse as a single object with a STRING 'content' field: {"content": "<each block headed 'mNNNNN–mNNNNN optional topic', its summary on the following lines>"}. Never send 'content' as an actual JSON array or nested object — it is one plain string.${guard}${loopGuard}${RETURN_TO_TASK_SUFFIX}]`, "refused", 0, `parse:${diagnostics.kind}`);
        }
        const recovery = loopGuard === "" ? compressionRecovery(ctx) : { hint: "", canRetry: false };
        const retry = recovery.canRetry ? " Re-issue the compress call using those eligible refs." : "";
        // #4252 hole-closure receipt: the shape that most often lands here is a
        // range OBJECT encoded INSIDE the content string (muscle memory from
        // the pre-2026-11-23 parameter descriptions, which advertised a JSON
        // string; the JSON-array invitation was removed on 2026-11-23 after a
        // weak model digested the dual formats and stopped emitting compress,
        // session 01a2040e). Point the retry at line form only — never
        // advertise the JSON fallback back.
        // #10215 Problem 1: content-not-array fires when the content string carries
        // NO 'mNNNNN–mNNNNN' header line — the model wrote a summary body but forgot
        // the range header (parse-compress-input.ts:250-252, all-headerless entries).
        // The old hint ("do not JSON-encode anything") misdiagnosed that as JSON
        // encoding and never named the real fix. Give the TARGETED recovery: prepend
        // the missing header line and re-send. The parser is NOT weakened — this only
        // makes the refusal's recovery hint truthful about the one missing piece.
        const notArrayHint = diagnostics.kind === "content-not-array"
            ? " Your 'content' is missing its 'mNNNNN–mNNNNN' header line — it reads as a summary body with no range header. PREPEND the header line 'mNNNNN–mNNNNN optional topic' (the mNNNNN refs of the range you are folding; call acp_status for current refs) before that summary and RE-SEND the call. Keep it one plain string — do not JSON-encode anything."
            : "";
        return compressResult(`[Compression FAILED: no valid ranges parsed (kind=${diagnostics.kind}, dropped=${diagnostics.invalidItems}).${why}${notArrayHint} compress takes ONE 'content' STRING holding every range: each block starts with its header line 'mNNNNN–mNNNNN optional topic' followed by that block's summary markdown. startId/endId are mNNNNN message refs from the conversation (call acp_status to see current refs).${recovery.hint}${retry}${guard}${loopGuard}${RETURN_TO_TASK_SUFFIX}]`, "refused", 0, `parse:${diagnostics.kind}`);
    }
    // #847: detect reversed refs as SUBMITTED, before #1001 normalization
    // rewrites them (order matters — normalizeRangeOrder mutates in place).
    const revs = reversedRanges(ranges);
    const swappedRanges = normalizeRangeOrder(ranges);
    if (swappedRanges > 0) {
        ctx.log(`[acp-proxy: normalized ${swappedRanges} reversed range(s) to ascending ref order (#1001)]`);
    }
    ctx.log(`[acp-proxy: compress requested ${ranges.length} range(s): ${ranges.map((r) => `${r.startRef}–${r.endRef}`).join(", ")}]`);
    ctx.log(`[acp-proxy: ctx has ${ctx.messages.length} message(s), state has ${Object.keys(ctx.session.state.messageRefs?.byRef ?? {}).length} ref(s) mapped]`);
    // #4316 PR3/3 (#4797 rework): resolve the cited refs against the live map
    // first, the superseded map second — see supersededRefRejection. Live
    // endpoints pass untouched; genuinely-vacated ones are translated onto
    // the SAME message's current ref (identity-preserving); only
    // dead-end translations refuse.
    const supersededRes = supersededRefRejection(ranges, ctx.session);
    if (supersededRes.rejection !== null) {
        ctx.log(`[acp-proxy: refused compress citing superseded ref(s): ${supersededRes.rejection} (#4316 PR3/3)]`);
        return compressResult(`[Compression REFUSED: ${supersededRes.rejection} The refs in this call no longer identify the same messages and folding them would compress the wrong span. Re-issue the compress call with the updated labels.]`, "refused", 0, "superseded-ref");
    }
    // supersededRefRejection returns a fresh identity-preserving copy of EVERY
    // range (a plain {...r} when nothing was translated) — adopt it
    // unconditionally so the scope gate below judges the exact refs the fold
    // will act on.
    ranges = supersededRes.translatedRanges;
    if (supersededRes.translated > 0) {
        ctx.log(`[acp-proxy: translated ${supersededRes.translated} superseded ref(s) onto current labels (identity-preserving, #4797): ${ranges.map((r) => `${r.startRef}–${r.endRef}`).join(", ")}]`);
    }
    // #5683: out-of-bounds policy gate (scope). Runs only on live, normalized
    // refs (post-#1001 order fix + post-#4316 superseded translation), so the
    // coverage judgment compares like-for-like against the advertised set.
    if (gate?.requireRecommendation) {
        const offending = outOfRecommendedRanges(ranges, ctx);
        if (offending.length > 0) {
            const listed = offending.slice(0, 3).join(", ") + (offending.length > 3 ? ` (+${offending.length - 3} more)` : "");
            ctx.log(`[acp-proxy: refused out-of-recommendation compress — span(s) ${listed} outside the current recommendation set (compress.requireRecommendation)]`);
            // #6728: charge the SPEC-REPEAT ledger (recordCompressFailure) so
            // the repeat-collapse below fires on identical re-submission.
            // #7197: do NOT charge the session-level breaker
            // (noteCompressLoopFailure) — the scope gate is a range-correctness
            // gate ("your span was wrong"), not a fold-feasibility signal; its
            // recovery (acp_status → an in-recommendation retry) is always
            // available and succeeds if followed, so arming the breaker (which
            // orders "do not try other ranges … do not poll acp_status") would
            // forbid the only recovery the code still allows. The nudge gate
            // above keeps the breaker charge (its recovery is "wait for a
            // nudge" — the model cannot self-recover).
            const specKey = normalizedSpecKey(ranges);
            recordCompressFailure(ctx.session, specKey);
            const occurrences = compressFailOccurrencesOf(ctx.session, specKey);
            if (trackLoop && occurrences >= 2) {
                ctx.log(
                    `[acp-proxy: out-of-recommendation receipt collapsed to one-liner (attempt ${occurrences})]`,
                );
                return compressResult(
                    `[Compression REFUSED again — span(s) ${listed} have now been refused ${occurrences} time(s) the same way (compress.requireRecommendation); nothing was compressed. The full refusal and the current compressible ranges are in the FIRST refused receipt above — do not re-send this call verbatim.`,
                    "refused",
                    0,
                    "out-of-recommendation",
                );
            }
            // #6728: when nothing is recommended at all — no prepare-time
            // offer and no live ranges — "call acp_status and stay within
            // them" is a dead end; the context is already at its minimum,
            // so say so plainly (#4812-style terminal wording) instead.
            const recommendedEmpty =
                recommendedIntervals(ctx).length === 0 &&
                (liveCompressionRanges(ctx)?.ranges.length ?? 0) === 0;
            const advice = recommendedEmpty
                ? " No compressible ranges remain — the context is already at its minimum; continue the task without compressing. Compression happens again only when there is genuinely new content to fold."
                : " Call acp_status for the current compressible ranges and stay within them: subdividing a listed span into smaller chunks is fine.";
            return compressResult(`[Compression REFUSED: out-of-bounds compression is disabled on this route (compress.requireRecommendation) — span(s) ${listed} contain content bili does not currently recommend folding.${advice}]`, "refused", 0, "out-of-recommendation");
        }
    }
    if (ctx.messages.length > 0) {
        const ids = ctx.messages.slice(0, 10).map((m) => `${saltedMsgIdForLog(m.id)}(${(m.text ?? "").length}c)`).join(", ");
        ctx.log(`[acp-proxy: first msg ids: ${ids}]`);
    }
    recoverEvictedView(ctx);
    const noView = noVisibleContextRefusal(ctx, ranges, { loopTracking: trackLoop });
    if (noView) return noView;
    // #2749: reject summaries that are byte-identical to a display stub the
    // model can currently see (the fragments it can "recall" after the
    // full-text anchor was stripped in plugin mode). Log carries refs only —
    // never the fragment itself (business content, #1454 pattern).
    // #8926: reject summaries carrying an attributed user quote that is
    // not verbatim in the cited user message (see findUngroundedUserQuotes).
    // Log carries refs only — never the quote itself (#1454 pattern).
    const quoteHits = findUngroundedUserQuotes(ctx, ranges);
    if (quoteHits.length > 0) {
        const detail = quoteHits.map((h) => `${h.startRef}\u2013${h.endRef} cites ${h.citedRef}`).join(", ");
        ctx.log(`[acp-proxy: compress rejected \u2014 ${quoteHits.length} attributed user quote(s) not verbatim in the cited user message (#8926): ${detail}]`);
        const specKey = `ungrounded-quote:${detail}`;
        const guard = recordCompressFailure(ctx.session, specKey, "Drop the quote or paraphrase without quotation marks, then re-issue.");
        const loopGuard = trackLoop ? noteCompressLoopFailure(ctx, specKey) : "";
        return compressResult(`[Compression FAILED: the summary for ${detail} attributes a direct quote to a user message that does not contain that text verbatim \u2014 a range with no user message cannot be quoted as the user speaking, and auto-generated range descriptions are not the user's words. Nothing was compressed. Re-issue with the quote removed, or paraphrased without quotation marks; quote the user only with text copied verbatim from that user message.${guard}${loopGuard}]`, "refused", 0, "ungrounded-user-quote");
    }
    const stubHits = findVisibleStubResubmissions(ctx, ranges);
    if (stubHits.length > 0) {
        const detail = stubHits.map((h) => `${h.startRef}–${h.endRef}`).join(", ");
        ctx.log(`[acp-proxy: compress rejected — ${stubHits.length} submitted summary fragment(s) byte-identical to a currently-visible display stub (#2749): ${detail}]`);
        const specKey = `stub:${detail}`;
        const guard = recordCompressFailure(ctx.session, specKey, "Restore the content first — decompress the block(s) whose stub you copied, or search_context — then re-issue with a fresh, complete summary.");
        const loopGuard = trackLoop ? noteCompressLoopFailure(ctx, specKey) : "";
        return compressResult(`[Compression FAILED: the summary for ${detail} is byte-identical to a display stub currently visible in your history — a ~200-char truncated preview of an already-stored summary, NOT a complete summary. Accepting it would fold those ranges under a fragment and lose everything after the cut (when re-folding the same block, silently shrink its stored summary). Nothing was compressed. Do NOT re-issue the fragment: first restore what you need to summarize (decompress the source block(s), or search_context), then re-issue the compress call with a fresh, complete summary covering the range's key information.${guard}${loopGuard}]`, "refused", 0, "stub-resubmission");
    }
    try {
        // #9635: the egress fold source (ledger view) — computed ONCE here and
        // handed to applyCompression as the declaration view (the 'fold' input),
        // then to the fold booking below. The declaration's ids must live in the
        // ledger space so every one resolves to a booked row; block creation
        // still runs on 'messages' (the protection domain is untouched).
        // Non-egress sessions get no fold view and thus no declaration.
        // #10013: land this turn's deferred batch BEFORE the fold input view is
        // captured — the block is built against foldView (which carries this
        // turn's stamped rows) while the fold delta can only retire ids present
        // in foldSrc (#9570: exclusion is NOT retirement). A stamped-but-
        // buffered row would be claimed-by-the-block yet invisible-to-the-fold
        // → claimed-but-never-retired → a permanent leak (the livelock guard
        // refuses any re-fold of a covered id). The booking's own pre-flush
        // (#9756) runs AFTER the declaration is computed — too late; flush here
        // (handle from RewriteCtx; session-list fallback on reply-less paths —
        // the same targets the booking's late flush uses).
        if (ctx.session.metadata.egressAuthority === true) {
            try {
                preFlushEgressPendingForFold({ sessionId: ctx.session.id, handle: ctx.egressPendingHandle });
            } catch (flushErr) {
                // #10013 review: a non-CAS throw from the flush (corrupt log /
                // block-plane fault — preFlush rethrows those by design) is an
                // EGRESS RECORDING fault, not a model/request fault. Mark it so
                // the outer catch rethrows it loudly (500) instead of arming the
                // compress breaker — mirrors the booking's bookErr handling.
                markEgressRecordingFault(flushErr);
                throw flushErr;
            }
        }
        const foldSrc = ctx.session.metadata.egressAuthority === true
            ? egressOpLogSource(ctx.session)
            : null;
        const beforeIds = new Set(ctx.session.state.blocks.map((b) => b.blockId));
        const beforeSummaries = new Map(ctx.session.state.blocks.map((b) => [b.blockId, b.summary] as const));
        const foldView = ctx.compressMessages ?? ctx.messages;
        // #10013 backstop: the fold's input view must contain every stamped
        // ledger row the block will be built against. Residual exposure is the
        // CAS-refused flush (a concurrent writer moved the seq — designed
        // benign, #9061): folding anyway would claim coverage the fold cannot
        // retire, so fold NOTHING this pass and let the next turn retry (the
        // rows land by then — #9414 precedent: no silent degradation).
        // The `foldSrc.length > 0` guard MIRRORS the applyCompression fold-
        // declaration gate below (empty foldSrc = no egress declaration = no
        // coverage to diverge from retirement) — not a separate hole.
        if (foldSrc !== null && foldSrc.length > 0) {
            const missing = stampedIdsMissingFromFoldView({
                messages: foldView,
                foldSrc,
                // Rows the flow already retired (past D ops) are absent from
                // foldSrc BY DESIGN — a fold's delta can retire rows beyond
                // its own block claim, and claiming an already-deleted row
                // leaks nothing. Only never-landed rows are the #10013 class.
                retiredIds: retiredRidsOfSession(ctx.session.id),
            });
            if (missing.length > 0) {
                // #10215 Problem 2: there is NO automatic re-run of a refused fold.
                // The old receipt promised "the fold re-runs automatically" AND "do
                // NOT re-send" — a false promise that left the span permanently
                // unfolded (the model waited for a re-run that never came). The
                // truthful recovery: the missing rows land by the NEXT turn (the
                // deferred batch flushes), and the MODEL must re-send the compress
                // call then. Re-sending again THIS turn fails identically.
                ctx.log(`[acp-proxy: compress REFUSED — fold input view incomplete: ${missing.length} stamped ledger row(s) in the fold view are missing from the fold source (${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}); the deferred batch did not land (CAS?) — folding would claim coverage the fold cannot retire (permanent leak, #10013). Nothing was compressed. There is NO automatic re-run: the rows land by the next turn and the model must re-send the compress call then.]`);
                return compressResult(`[Compression FAILED — host-side fold view race, not your span: the ledger fold source is missing ${missing.length} stamped row(s) (${missing.slice(0, 5).join(", ")}). Nothing was compressed, and this fold does NOT re-run automatically. The missing rows land by the next turn — RE-SEND this compress call on a later turn (or run acp_status once and compress a range it reports as compressible). Re-sending again this same turn fails identically until the ledger catches up.]`, "refused", 0, "fold-input-incomplete");
            }
        }
        // #9635 review (kernel agent, CRITICAL): the #2748 image-note footer and
        // the #2627 turn-sep coverage scrub are host-side mutations of the built
        // state. The fold booking commits the declaration's state snapshot
        // (session.state = foldDelta.state), so these MUST land before the
        // declaration is computed — inside applyCompression, via the fold.finalize
        // hook — otherwise the booking silently reverts them (its snapshot
        // predates them) and the booked carriers lose the footer too. For an
        // egress fold the hook runs them; for non-egress (no fold view → no hook)
        // the same finalize runs right after the call below.
        const applyImageFooter = (state: CompressionState) => {
            const byRaw = state.messageRefs?.byRaw;
            let messagesById: Map<string, CoreMessage> | undefined;
            for (const b of state.blocks) {
                if (beforeIds.has(b.blockId) || b.directMessageIds.length === 0) continue;
                if (!messagesById) {
                    messagesById = new Map();
                    for (const message of foldView) {
                        if (!messagesById.has(message.id)) messagesById.set(message.id, message);
                    }
                }
                const notes: string[] = [];
                for (const id of b.directMessageIds) {
                    const m = messagesById.get(id);
                    if (!m) continue;
                    notes.push(...imagePlaceholdersForSummary(m, byRaw?.[id]));
                }
                if (notes.length > 0) {
                    b.summary = `${b.summary}\n\n[folded images: ${notes.join(" ")} — decompress({ imageRef }) restores pixels]`;
                }
            }
        };
        const finalizeFoldState = (state: CompressionState) => {
            applyImageFooter(state);
            const scrubbed = scrubTurnSeparatorIds(state.blocks);
            if (scrubbed > 0) ctx.log(`[acp-proxy: scrubbed ${scrubbed} turn-separator id(s) from fold coverage (#2627)]`);
        };
        // #9176/#9235: the fold-time config — egress plane declared from the
        // SESSION stamp, plus the per-turn reasoning-blank override. Same config
        // the fold booking used to build inline before the declaration moved here.
        const foldReasoningBlank = ctx.session.metadata.reasoningBlank as
            | { enabled?: boolean; threshold?: number; tail?: boolean }
            | undefined;
        // recommend→plan→execute (model-driven): the model picked the ranges (the
        // compress tool call above); this path routes them through
        // DefaultPlanStrategy.plan — the same plan stage the passive path (#9793)
        // uses — so BOTH paths funnel through one plan owning the #4348 fold
        // exemptions (aged compress exchanges stripped from the carve's protected
        // set) AND the #9800 measure-4 guards (no range consumes an active block
        // or its summary carrier). applyCompression is a PURE EXECUTOR — it makes
        // no protection decisions of its own.
        const candidateExclusionRefs = new Set<string>();
        for (const pr of ctx.lastNudge?.protectedRanges ?? []) {
            for (const ref of pr.refs ?? []) candidateExclusionRefs.add(ref);
        }
        const foldPlan = defaultPlanStrategy.plan({
            candidates: ranges,
            candidateProtectedRefs: candidateExclusionRefs,
            messages: foldView,
            state: ctx.session.state,
            config: ctx.config,
        });
        const res = ctx.core.applyCompression({
            ranges: foldPlan.ranges,
            messages: foldView,
            state: ctx.session.state,
            config: ctx.config,
            protectedMessageIds: foldPlan.protectedRefs,
            // #10215 problem 3: hard-overflow size-gate bypass. The model is
            // acting on the latest nudge; if that nudge fired at usage >= 100%
            // (HARD-OVERFLOW), the recommend side offered orphaned sub-threshold
            // fragments on the same signal, so the apply size gate must accept
            // them too — otherwise the refused fragment loops forever. Sourced
            // from lastNudge.contextUsage so offer and fold agree exactly.
            hardOverflow: (ctx.lastNudge?.contextUsage ?? 0) >= 1.0,
            ...(foldSrc !== null && foldSrc.length > 0
                ? {
                    fold: {
                        view: foldSrc,
                        config: {
                            ...effectiveConfig(ctx.session, ctx.config),
                            egressPlaneOn: true,
                            ...(foldReasoningBlank !== undefined ? { reasoningBlank: foldReasoningBlank } : {}),
                        },
                        finalize: finalizeFoldState,
                    },
                }
                : {}),
        });
        // Finalize the returned state here whenever the kernel hook did NOT run.
        // The hook (inside applyCompression) runs only for an egress fold with a
        // non-empty view AND blocksCreated > 0. Two host-side gaps remain:
        //   - non-egress (no fold view) → no hook;
        //   - egress but a no-op fold (blocksCreated === 0) → no hook (the kernel
        //     skips the declaration for zero blocks) and booking is gated off
        //     too, yet the pre-#9635 code scrubbed unconditionally after every
        //     commit. applyImageFooter is a no-op when no new block exists (every
        //     block is in beforeIds), so this only re-establishes the #2627
        //     scrub. An egress fold with blocksCreated > 0 was already finalized
        //     by the hook — do NOT re-run it here (would double the #2748 footer).
        if (foldSrc === null || foldSrc.length === 0 || res.result.blocksCreated === 0) finalizeFoldState(res.state);
        const r = res.result;
        // #3322: coverage-monotonicity backstop. A committed fold must never
        // leave a previously-covered message without ANY covering block: on
        // full-resend hosts the kernel's turn-integrity gate once judged splits
        // against the fold's own set instead of post-fold coverage, so ids
        // carried by consumed blocks were withdrawn wholesale — the processed
        // view doubled (253→519), the local estimate blew past the window and
        // preflight fail-fasted forever while upstream had headroom. Measure
        // active-block coverage before vs after on the clone; any loss means
        // this fold GROWS the live view, refuse it before commit (state and
        // prefix cache untouched). Healthy folds never lose coverage: fresh
        // folds add it, refolds preserve it, integrity withdrawals only touch
        // direct ids of the range being folded.
        {
            const coveredAfter = new Set<string>();
            for (const b of res.state.blocks) {
                if (!b.active) continue;
                for (const id of b.effectiveMessageIds) coveredAfter.add(id);
            }
            const lostCoverage = new Set<string>();
            for (const b of ctx.session.state.blocks) {
                if (!b.active) continue;
                for (const id of b.effectiveMessageIds) {
                    if (!coveredAfter.has(id)) lostCoverage.add(id);
                }
            }
            if (lostCoverage.size > 0) {
                const detail = ranges.map((rg) => `${rg.startRef}–${rg.endRef}`).join(", ");
                const sample = [...lostCoverage].slice(0, 5).map((id) => saltedMsgIdForLog(id)).join(", ");
                const specKey = normalizedSpecKey(ranges);
                const repeatGuard = recordCompressFailure(ctx.session, specKey);
                ctx.log(`[acp-proxy: compress REFUSED ${detail} — coverage regression: ${lostCoverage.size} previously-folded message(s) would lose ALL covering block(s) (${sample}); committing it grows the live view and can push the local estimate past the model window (#3322). State left uncommitted, prefix cache untouched.]`);
                const receipt = `[Compression refused: coverage regression — folding these ranges would leave ${lostCoverage.size} already-folded message(s) without any covering block, so the live context view would GROW instead of shrink (and the size estimate can blow past the model window, bricking the session behind permanent preflight rejections). Nothing was folded: no block was created and the context prefix/cache were left untouched. Retry with ranges aligned to whole turns (do not cut through a reasoning/tool-call/result group), target fewer blocks, or continue your task without compressing.${repeatGuard !== "" ? " " + repeatGuard : ""}]`;
                return compressResult(receipt, "refused", 0, "gate:coverage-regression");
            }
        }
        // #2748: the image-note footer is applied by finalizeFoldState ABOVE the
        // applyCompression call (before the declaration AND this gate), so the
        // net-benefit gate still measures the real post-wrap mass — see
        // applyImageFooter. Moved there by #9635 so the fold booking, which
        // commits the declaration's state snapshot, does not revert the footer.
        // #2748: net-benefit gate runs BEFORE the commit. applyCompression
        // returns a FRESH cloned state — the assignment below is the act that
        // rewrites the context prefix and re-pays the prefix cache, so the
        // accept/reject decision must fall on the clone first. Old behavior
        // committed first and only appended a "[Net context change]" honesty
        // note afterwards, silently accepting zero/negative net folds plus the
        // unavoidable cache re-pay they force (issue #2748). Net delta per
        // touched block: new blocks remove their compressedTokens and add their
        // (wrapped) summary mass; refolds swap old summary mass for new.
        let netDelta = 0;
        let touchedBlocks = 0;
        for (const b of res.state.blocks) {
            const prev = beforeSummaries.get(b.blockId);
            if (prev === undefined) {
                touchedBlocks += 1;
                netDelta += b.compressedTokens - defaultCountTokens(b.summary);
            } else if (prev !== b.summary) {
                touchedBlocks += 1;
                netDelta += defaultCountTokens(prev) - defaultCountTokens(b.summary);
            }
        }
        if (r.blocksCreated > 0 && touchedBlocks > 0 && netDelta <= 0) {
            const detail = ranges.map((rg) => `${rg.startRef}–${rg.endRef}`).join(", ");
            const revNote = revs.length > 0
                ? ` Note: startId > endId in range(s) ${revs.map((rg) => `${rg.startRef}→${rg.endRef}`).join(", ")} — your refs were reversed and normalized to ascending order before evaluation.`
                : "";
            const netDesc = netDelta < 0
                ? `committing it would grow the context by ${-netDelta} token(s)`
                : `committing it leaves the context size unchanged`;
            // #847 repeat-guard: re-issuing the SAME bloated range escalates
            // advice; deliberately NOT fed into the #2146 circuit breaker — a
            // too-long summary is recoverable (write a shorter one), so arming
            // "stop calling compress entirely" would wrongly kill legit folds.
            const specKey = normalizedSpecKey(ranges);
            const repeatGuard = recordCompressFailure(ctx.session, specKey);
            ctx.log(`[acp-proxy: compress REFUSED ${detail} — no net shrink (net delta=${netDelta} tok across ${touchedBlocks} touched block(s)); state left uncommitted, prefix cache untouched]`);
            const receipt = `[Compression refused: no net shrink — the summary you supplied is not smaller than the range it replaces (${netDesc}). Nothing was folded: no block was created and the context prefix/cache were left untouched.${revNote} Do not re-issue this same range and summary; supply a much shorter summary for the range, target a larger span so the summary shrinks it, or continue your task without compressing.${repeatGuard !== "" ? " " + repeatGuard : ""}]`;
            return compressResult(receipt, "refused", 0, "gate:no-net-shrink");
        }
        // #9725: the in-memory commit is GATED on whether the egress fold
        // booking below will run. When it will, bookEgressCompressFold is the
        // SOLE committer: it records the fold into the egress op-log FIRST and
        // only then commits the declaration's state (#9689 record-before-
        // commit). An ungated commit here would fold memory ahead of the
        // ledger — a booking fault would leave session.state folded with no
        // D-run booked, the two-plane divergence #9725 retires (an egress
        // session's authoritative content is the op-log). Readers between here
        // and the booking take `res.state` explicitly (postCompressTail,
        // highestMappedRef, the subagent mirror's live-block set — the state
        // this line used to commit);
        // prefixTokensBeforeRef / recordCacheFoldsFromBlocks read
        // messageRefs/tokenSnapshot, which the kernel pipeline carries through
        // untouched (fold-invariant by construction).
        const willBookEgressFold = ctx.session.metadata.egressAuthority === true && r.blocksCreated > 0;
        if (!willBookEgressFold) ctx.session.state = res.state;
        // #2627 turn-sep coverage scrub now runs inside finalizeFoldState ABOVE
        // the commit, so the committed state already sees clean coverage. (Moved
        // by #9635 so the fold booking, which commits the declaration's state
        // snapshot, does not revert the scrub.) The subagent mirroring below
        // sees the same post-fold blocks through res.state directly (its live
        // set is passed explicitly — #9725), not through the commit.
        // Cache original content for newly-created blocks. Collect against the
        // SAME view the kernel folded against (ctx.compressMessages ??
        // ctx.messages — the fold input above): on an egress session
        // compressMessages is the canonical rid-keyed flow (#9414/#9052) while
        // ctx.messages can be a post-swap window missing folded rows, and an
        // EMPTY-view fold recovers its source from the unified store (#3982).
        // Collecting against any other view leaves the block's originals
        // uncached and decompress silently incomplete (#9659/#9526). Storing the
        // text here lets decompress work in later rounds where neither carries
        // the originals.
        // Two views are cached so decompress can honor the `full` flag: `one`
        // (direct messages + nested child summaries) and `full` (all originals).
        // Leaf blocks have no active nested children, so both kernel paths
        // emit byte-identical text — persist a single copy in that case
        // (#401: the duplicate was 50% of blockContents bytes on disk).
        const contentSource = ctx.compressMessages ?? ctx.messages;
        for (const b of res.state.blocks) {
            if (beforeIds.has(b.blockId)) continue;
            const full = collectBlockContent(res.state, b, contentSource, { full: true });
            const one = collectBlockContent(res.state, b, contentSource, { full: false });
            if (full.count > 0 || one.count > 0) {
                const sameView = one.text === full.text && one.count === full.count;
                cacheBlockContent(ctx.session, b.blockId, {
                    one: sameView ? null : { text: one.text, count: one.count },
                    full: { text: full.text, count: full.count },
                });
            }
        }
        // #1995 review ④ host-side image-note footer + the #2748 net-benefit
        // gate now run ABOVE the commit (before `ctx.session.state = res.state`)
        // so a zero/negative net fold is refused before it rewrites the prefix
        // cache; `const r` is defined there too.
        const detail = ranges.map((rg) => `${rg.startRef}–${rg.endRef}`).join(", ");
        if (revs.length > 0) {
            ctx.log(`[acp-proxy: reversed range(s) in compress call: ${revs.map((rg) => `${rg.startRef}->${rg.endRef}`).join(", ")}`);
        }

        if (r.blocksCreated === 0) {
            // #4521: the idempotent no-op class — kernel folded nothing because
            // there was nothing left to fold (every range already covered, or
            // entirely inside the protected zone), and that is NOT a failure:
            // no breaker arm, no loop-guard streak, success-shaped receipt.
            // This was the dominant "compression FAILED, retry, FAILED again"
            // driver on long sessions (live incident: session 01a18a4d, 4
            // consecutive refusals 20:09 over ranges that were 100% legal).
            if (r.errors.length === 0) {
                const warnText = r.warnings.length > 0 ? r.warnings.join(" ") : "every requested range was already folded or protected.";
                ctx.log(`[acp-proxy: compress no-op ${detail} → 0 blocks (nothing left to fold; nothing failed)]`);
                // Reuse the failure-path recovery hint verbatim: a model that
                // keeps aiming at covered/protected ranges needs the live
                // pointer (eligible ranges, distillation target, or the explicit
                // stop wording) — without it the no-op receipt says "do not
                // resend" but never says what TO do, which is how the retry
                // loops persisted (#4521). eligibilityFailure stays guarded by
                // compressionRecovery itself (never a guessed span).
                const recovery = compressionRecovery(ctx, ranges);
                // #9570 review (BLOCKER): the no-op carries the kernel's counter
                // (always 0 here — nothing was folded). Omitting it made the
                // loud recordCompressAttempt validation throw on EVERY no-op on
                // egress sessions, crashing dispatch and resurrecting the #9570
                // retry storm. The fix is at the source, never a writer coercion.
                return compressResult(`[Compression no-op: nothing was folded and nothing failed — ${warnText}${recovery.hint} Continue your current task.]`, "applied", 0, "noop", r.tokensCompressed);
            }
            const errs = r.errors.join("; ") || "no blocks created";
            // #2362: machine-readable failure class for the [plugin] execution
            // line — outcome=refused alone never says why in the logs.
            const gateReason = /cannot be anchored/.test(errs) ? "gate:cannot-anchor"
                : /already compressed/.test(errs) ? "gate:already-compressed"
                : /requested range\(s\) resolved/.test(errs) ? "gate:none-resolved"
                : /too small/.test(errs) ? "gate:too-small"
                : /Batch rejected before folding any range/.test(errs) ? "gate:summary-length"
                : "gate:other";
            const revNote = revs.length > 0
                ? ` Note: startId > endId in range(s) ${revs.map((rg) => `${rg.startRef}→${rg.endRef}`).join(", ")} — your refs were reversed; they were normalized to ascending order before evaluation, so check your ref order.`
                : "";
            ctx.log(`[acp-proxy: compress FAILED ${detail} → 0 blocks. ${errs}${revs.length > 0 ? " [reversed refs]" : ""}]`);
            // #1036 span hint names boundary+1..highest ("still raw") — it
            // duplicates the snapshot's lo–hi exactly when no fold covers
            // anything, so only append it when active blocks exist.
            const spanHint = compressibleSpanHint(ctx);
            // #1112: when the ENTIRE visible context is under the minimum, no
            // COMBINATION of ranges can succeed either (the kernel sums chars
            // across ranges against one threshold) — the generic "combine more
            // messages" advice sent models into acp_status/search_context
            // retry loops on fresh sessions. Append a conclusive verdict to the
            // standard failure (keeping the kernel reason + #847 reversal note
            // intact, all on one line for the client marker) so the model stops
            // inspecting state and lets the original turn continue.
            const minChars = ctx.config.compress.minCompressRange;
            const totalChars = (ctx.messages.length > 0 ? ctx.messages : (ctx.compressMessages ?? ctx.messages))
                .reduce((n, m) => n + (m.text ?? "").length, 0);
            const noViableAnywhere = minChars > 0 && totalChars < minChars
                ? ` This conversation holds only ${totalChars} char(s) — below the ${minChars}-char minimum, so NO range can succeed yet; do not retry compress or call acp_status/search_context about it — continue answering the user's task.`
                : "";
            const dropped = droppedEntriesNote(diagnostics);
            const specKey = normalizedSpecKey(ranges);
            const repeatGuard = recordCompressFailure(ctx.session, specKey);
            const loopGuard = trackLoop ? noteCompressLoopFailure(ctx, specKey, errs) : "";
            const beyond = beyondFrontierNote(ctx.session.state, ranges);
            const clamp = frontierClampNote(ctx.session.state, ranges, beyond);
            // #2146: once the breaker arms, the diagnostic hint cluster it used
            // to lead with has proven unread by the looping model — swap it for
            // the hard-stop paragraph instead of stacking more ignored advice.
            const hints = loopGuard === ""
                ? `${beyond}${clamp}${rebaseNote(ctx.session, errs, beyond)}${currentRefsSnapshot(ctx)}${repeatGuard}${spanHint}${noViableAnywhere}`
                : `${beyond}${loopGuard}`;
            // #2360 §2: one instruction per receipt — while armed, the kernel's
            // "run acp_status and retry" guidance is scrubbed from the model-
            // visible text (the breaker paragraph below forbids exactly that),
            // and the cause label names who owns the failure. The ctx.log line
            // above keeps the full kernel text for operators.
            const receiptErrs = loopGuard === "" ? errs : scrubKernelRetryGuidance(errs);
            const cause = compressFailureCause(errs, ctx.session);
            // #8193: past the arm moment, a gate-rejected range re-broadcasts
            // its full diagnostics on every sliding retry — the incident's
            // bleed path (146 × ~300–500 tok → overflow death). Collapse to
            // the short refusal; the ctx.log line above keeps the full kernel
            // text for operators. Substrate-destruction stays on the full
            // receipt (#2432: its acp_status recovery step must remain
            // visible), and the arm moment (n == threshold) keeps its
            // verbatim paragraph (#4812 invariant) — the `n > threshold`
            // condition is what excludes it. The check reads the PERSISTED
            // (merged) cause, not the fresh one: a stale-ref "too small"
            // failure under a substrate-destroyed streak must still hand the
            // model its recovery step (#2432), even when THIS round's kernel
            // error names no cause.
            const armedDetail = trackLoop ? compressBreakerDetail(ctx.session) : undefined;
            if (armedDetail !== undefined && armedDetail.n > COMPRESS_LOOP_THRESHOLD && !armedDetail.cause?.startsWith("substrate-destruction")) {
                ctx.log(`[acp-proxy: gate-rejected receipt collapsed to short refusal (breaker armed, n=${armedDetail.n}, ${gateReason})`);
                return compressResult(armedGateRefusalReceipt(armedDetail.n, armedDetail.decayMinutes), "refused", 0, gateReason);
            }
            let receipt = `[Compression FAILED: ${receiptErrs}${cause ? ` [cause: ${cause}]` : ""}${revNote}${hints}${dropped ? " " + dropped : ""}${applyErrorNote(r)}]`;
            // #2146: when every requested ref is provably stale-generation, the
            // kernel's per-range error text hands those exact phantom numbers
            // straight back into the client-persisted history — where the
            // looping model reads them as unfinished work and slides further up
            // the same ladder (incident log: m29971–m30020 → m30021–m30070 → …
            // across hours). Scrub the requested endpoints from the model-
            // visible receipt so that echo channel dies; the ctx.log line above
            // keeps the real refs for the operator. Live refs are untouched:
            // when the note fires, every requested ref exceeds the session's
            // highest mapped ref, so no live snapshot number can collide.
            // #6712: the scrub must not erase WHICH ref was requested — a bare
            // `[stale-ref]` leaves the caller unable to tell what it asked
            // for, so it cannot self-correct. The marker keeps the ref number
            // (`[stale-ref:00010]`) while never emitting the bare `mNNNNN`
            // token, so the #2146 echo channel stays dead.
            if (beyond !== "") {
                for (const rg of ranges) {
                    for (const id of [rg.startRef, rg.endRef]) {
                        receipt = receipt.split(id).join(staleRefMarker(id));
                    }
                }
            }
            return compressResult(receipt, "refused", 0, gateReason);
        }
        // #5608-D: this fold is the session's next legitimate cache-breaking
        // boundary — flag the one-time #4316 citation-space alignment to ride
        // it (persist.scheduleSave consumes the marker before serializing).
        // Armed only HERE, past the blocksCreated === 0 returns above: a
        // refused or no-op compress rewrites no history, so it is not a
        // boundary — arming on it let the next save run the alignment (and
        // its time-attribute mark raise) on a call that folded nothing.
        ctx.session.pendingLedgerAlign = true;
        clearCompressFailures(ctx.session);
        // #7300: only a SUBSTANTIAL fold discharges the breaker. r.tokensCompressed
        // is the TOTAL folded mass (kernel sums the folded message tokens and
        // never subtracts the new summary), so a barely-over-minimum range reads
        // ~1250 even when the NET saving is 86–290 tokens — the incident's
        // trivial folds. Use the NET saving (folded mass minus the new summary
        // mass of the block(s) this fold created/updated): a trivial fold is the
        // model still probing and must not reset the strikes.
        const newSummaryTokens = res.state.blocks
            .filter((b) => !beforeIds.has(b.blockId) || beforeSummaries.get(b.blockId) !== b.summary)
            .reduce((n, b) => n + defaultCountTokens(b.summary), 0);
        const netSaved = Math.max(0, r.tokensCompressed - newSummaryTokens);
        clearCompressLoopStreak(ctx.session, netSaved);

        // #189 observability: record the rewrite magnitude + fold point so a
        // downstream transient rejection (GLM 3007) can be correlated with it.
        // #1911: the denominator must live in the SAME space as the numerator.
        // r.tokensCompressed is a fresh kernel count over THIS request's view;
        // stats.lastInputTokens is a session scalar from the previous request's
        // usage report — stale-netted by unconsumed compress credits, clobbered
        // by concurrent streams sharing the session id, or absent after an
        // aborted turn. Mixing the two produced impossible "shrink 287%" lines
        // and postCtx≈0 artifacts that also froze the nudge baseline (#728
        // shape) and poisoned the cache ledger (#1839). Count the current view
        // with the kernel's own per-message counter instead — a same-space
        // denominator makes the ratio structurally ≤1, so #1839's
        // "trustworthy baseline" gate is subsumed and no longer needed.
        // #3307: "the current view" is the LIVE context being managed — the
        // compressed outbound (ctx.messages / processedMessages), i.e. what gets
        // billed next — NOT the client's un-shrunken resend. applyCompression
        // still runs on ctx.compressMessages (raw message boundaries, #2627) so
        // the fold geometry maps correctly; only the OBSERVABILITY denominator
        // moves. A stateless client (codex_webui) re-sends its FULL history every
        // turn, so preferring compressMessages made V ~50x the billed input and
        // read every real fold as a ~1% shrink — postCtx/ceiling and the
        // degenerate-fold gate below all distorted off the wrong basis.
        // #4227: id→tokens map over the same live view — one scan serves both meters.
        const viewMessages = ctx.messages;
        const viewTokById = new Map<string, number>();
        let viewTokens = 0;
        for (const m of viewMessages) {
            const t = countMessageTokens(m);
            viewTokById.set(m.id, t);
            viewTokens += t;
        }
        // This-fold ratio only: lastCompress, the degenerate-fold gate and the
        // staged-compress note all judge ONE rewrite, never the session (#4227).
        // #3307: keep the raw-inbound total alongside (log-only) so one capture
        // shows the view-factor collapse — V=live vs Vraw=inbound — separating it
        // from the residual chars/4-vs-BPE estimator factor without a second trip.
        let rawViewTokens = 0;
        for (const m of ctx.compressMessages ?? ctx.messages) rawViewTokens += countMessageTokens(m);
        const shrinkRatio = viewTokens > 0 ? Math.min(1, r.tokensCompressed / viewTokens) : 0;
        const foldPoint = [...ranges].sort((a, b) => refNum(a.startRef) - refNum(b.startRef))[0]?.startRef ?? "unknown";
        ctx.session.lastCompress = { at: Date.now(), shrinkRatio, foldPoint, blocks: r.blocksCreated, tokensCompressed: r.tokensCompressed };
        ctx.session.stats.pendingFoldUsage = true;
        // Context analysis: pair this commit with the recent nudge offer so the
        // acceptance rate (offered vs folded) is measurable (#session-aedc188c).
        recordCompressCommit(ctx.session.id, r.tokensCompressed, r.blocksCreated);
        // #695: the next request materializes this fold — its prefix-cache hit
        // ceiling ≈ anchor / postFoldContext. sys length is unknown here, so
        // anchor (active block summaries) is a LOWER bound; the fold=new
        // [acp-usage] line reports the real cached, separating physics from
        // upstream eviction.
        const anchorTok = res.state.blocks.reduce((n, b) => n + (b.active ? Math.ceil(b.summary.length / 4) : 0), 0);
        const activeBlockCount = res.state.blocks.filter((b) => b.active).length;
        // #4227: postCtx is the RENDERED post-fold context — raw view minus what
        // EVERY active block covers (union, so overlapping merged blocks count
        // once), not "raw view minus this fold". The old value ignored all
        // earlier blocks' net savings: with 86+ active blocks it read as the
        // full resend mass (#4224: postCtx≈14.5M while most of it was already
        // covered) and printed "shrink 0%" + "ceiling ≥0%" for a heavily
        // compressed session. Single-block sessions are byte-identical to the
        // old value (union == this fold); re-entering anchors stay reported
        // separately as anchor≈ below, so nothing double-counts.
        const coveredIds = new Set<string>();
        for (const b of res.state.blocks) if (b.active) for (const id of b.effectiveMessageIds) coveredIds.add(id);
        let coveredTok = 0;
        let clientPruned = 0;
        for (const id of coveredIds) {
            const t = viewTokById.get(id);
            if (t !== undefined) coveredTok += t;
            else clientPruned++;
        }
        const postCtx = Math.max(0, viewTokens - coveredTok);
        const cumSaved = Math.max(0, viewTokens - postCtx);
        const cumShrinkRatio = viewTokens > 0 ? Math.min(1, cumSaved / viewTokens) : 0;
        const ceiling = postCtx > 0 ? Math.floor((100 * anchorTok) / postCtx) : 0;
        // #8219: in the client-native-fold lane (#1685) the client deletes the
        // folded originals from its own resend by design, so the covered ids are
        // ABSENT from the live view and coveredTok reads 0 — the cumulative
        // ratio is structurally ~0%, not a zombie. Surface the client-pruned
        // count so the structural artifact is visible next to the on-wire
        // covered tokens (the two rows answer "how much is on the wire vs how
        // much the client already pruned").
        const prunedNote = clientPruned > 0 ? ` · client-pruned ${clientPruned} covered id(s) off the wire (native-fold lane, cumulative ratio reads on-wire only)` : "";
        ctx.log(`[acp-compress-obs] shrink ${Math.round(shrinkRatio * 100)}% this-fold (~${r.tokensCompressed}/${viewTokens} tok) · cumulative ${Math.round(cumShrinkRatio * 100)}% (~${cumSaved}/${viewTokens} tok on-wire covered)${prunedNote} foldPoint=${foldPoint} blocks=${r.blocksCreated} anchor≈${anchorTok} tok (${activeBlockCount} active blocks, sys excluded) postCtx≈${postCtx} → next-request cache ceiling ≥${ceiling}%`);
        // #1911: a fold covering most of the live context is a degenerate reset —
        // legitimate as a marathon-session strategy, but it rewrites the whole
        // prefix and leaves only the anchor summaries. Hosts need a
        // machine-greppable marker to audit/penalize it (the obs line alone is
        // indistinguishable from a normal fold's).
        if (shrinkRatio >= DEGENERATE_FOLD_COVERAGE) {
            ctx.log(`[warn: degenerate-fold] [acp-compress-obs] covers ${Math.round(shrinkRatio * 100)}% of the live context (~${r.tokensCompressed}/${viewTokens} tok) leaving ${activeBlockCount} active block(s), anchor≈${anchorTok} tok — the whole prefix rewrites and the prefix cache restarts from scratch on the next request`);
        }
        // #800: feed the cache ledger — the next request's usage report will
        // attribute its re-pay cliff to these folds via decomposeSample.
        const newFoldBlocks = res.state.blocks.filter((b) => !beforeIds.has(b.blockId));
        // #3307: the ledger credits a fold only when firstFoldStartTokens=X < billed
        // input, but X is a kernel chars/4 estimate vs provider-billed input — in long
        // sessions X can land >= input and the re-pay drops unattributed. Log X plus the
        // same-space view tokens (V/Vp) so one capture separates unit-scale from view
        // identity as the inflation source.
        if (newFoldBlocks.length > 0) {
            const xs = newFoldBlocks.map((b) => (b.startRef ? `${b.startRef}=${prefixTokensBeforeRef(ctx.session, b.startRef)}` : `${b.blockId}=none`)).join(" ");
            ctx.log(`[acp-compress-obs] fold-attribution X(firstFoldStartTokens)=${xs} · V=${viewTokens} Vraw=${rawViewTokens} Vp=${postCtx} (#3307)`);
        }
        recordCacheFoldsFromBlocks(ctx.session, newFoldBlocks, { V: viewTokens, Vp: postCtx });

        const warn = r.warnings.length > 0 ? ` ${r.warnings.join("; ")}` : "";
        // #1495: apply-layer per-range errors (unknown refs, …) were invisible
        // whenever some other range in the batch succeeded — surface them on
        // the success line too, not only on total failure.
        // #6855: headline echoes the EFFECTIVE (kernel-clamped) range, not the
        // requested one — the requested number stays in `warn` for correlation.
        // #9885: also hand it the created blocks' ACTUAL covered spans (keyed by
        // the requested range they were minted from) so an integrity-withdrawal /
        // carrier-exclusion shrinkage is reported as the real fold, not the request.
        // #9725: res.state — the state the (gated-off) commit above would have
        // installed; for an egress fold ctx.session.state may still be PRE-fold.
        const foldedSpans = newFoldBlocks
            .map((b) => {
                const span = resolveBlockSpan(b, res.state.messageRefs.byRaw);
                if (!span) return null;
                return {
                    requestedStartRef: b.requestedStartRef ?? b.startRef ?? "",
                    requestedEndRef: b.requestedEndRef ?? b.endRef ?? "",
                    startRef: span.startRef,
                    endRef: span.endRef,
                };
            })
            .filter((f): f is { requestedStartRef: string; requestedEndRef: string; startRef: string; endRef: string } => f !== null);
        const effectiveDetail = effectiveCompressedDetail(ranges, highestMappedRef(res.state), r.warnings, foldedSpans);
        let msg = `[Compressed ${effectiveDetail} → ${r.blocksCreated} block(s), ~${r.tokensCompressed} tokens saved.${warn}${applyErrorNote(r)}]`;
        // 2026-11-18 (owner): receipts are the only system lines that quote
        // user speech (Last-user anchor / summary content) yet carry NO <acp>
        // time tag on the wire — a weak model cannot tell when a fold happened
        // vs what the user said "just now" (ti_an incident 2026-11-17: phantom
        // "user's latest message (m02386/m02387)"). Stamp the fold moment so
        // the receipt has the same temporal footing as a tagged user message.
        // Wall clock at commit is fine here — the receipt is a fresh tail
        // message, never part of a prefix-cache-stable region.
        msg += ` folded at ${formatTagTime(Date.now())}`;
        // #1718: log copy mirrors the receipt but swaps each fingerprint line
        // for its length-only form — summary excerpts must not reach bili.log.
        let logMsg = msg;
        // #2748: the net-benefit gate (and its netDelta/touchedBlocks tally)
        // moved ABOVE the commit — a zero/negative net fold is refused before
        // it rewrites the prefix cache, so any fold reaching this success path
        // genuinely shrank; no post-commit growth note is needed anymore.
        // #1494: a partial fold must not read as a clean success — surface the
        // parse-dropped entries (and log them server-side) so the model
        // re-issues the rejected range instead of believing it folded.
        // #1495: droppedEntriesNote also covers kind="truncated" salvage loss.
        const dropped = droppedEntriesNote(diagnostics);
        if (dropped !== "") {
            ctx.log(`[acp-proxy: compress PARTIAL — kind=${diagnostics.kind} ${diagnostics.invalidItems} entr(ies) rejected at parse: ${(diagnostics.invalidReasons ?? []).join(" | ")}]`);
            msg += `\n${dropped}`;
            logMsg += `\n${dropped}`;
        }
        // #1294 P1: append a fingerprint line per created/updated block —
        // summary rewrites (the rewriteBlockSummary user action) update an
        // existing block in place (same id), so "updated" means any
        // pre-existing block whose summary changed.
        // #1702: opencode sub-agent session ids are captured mechanically at
        // this same fold commit into a metadata sidecar (structured field
        // extraction from the dispatch pairs — summary text never carries the
        // duty), and the receipt names them so the id stays model-visible.
        const changedBlocks = res.state.blocks.filter((b) => {
            const prev = beforeSummaries.get(b.blockId);
            return prev === undefined || prev !== b.summary;
        });
        // #9725: the live set is passed explicitly — on an egress session the
        // in-memory commit is gated until the fold booking below, so
        // session.state is still PRE-fold here. The mirror must judge
        // liveness against the post-fold blocks the fold commits (what the
        // pre-gating commit used to make session.state), or the fresh blocks'
        // entries are pruned the moment they are written (#1702 ids lost).
        syncSubagentSessions(ctx.session, changedBlocks, ctx.compressMessages ?? ctx.messages, res.state.blocks);
        // #4313 toggle (PR #5236; default-on follow-up): the [start – end]
        // coverage span rides the same flag as the wire tags — default ON; the
        // opt-out (file `compress.messageTimestamps: false` or env "0") keeps
        // receipts byte-identical to pre-feature master. Storage still stamps
        // unconditionally; this only gates the display span.
        const messageTimestampsOn = resolveMessageTimestamps(loadConfigFile().compress);
        const subagentMap = subagentSessionsOf(ctx.session);
        for (const b of changedBlocks) {
            msg += `\n${summaryFingerprintLine(b.blockId, b.summary, messageTimestampsOn ? blockCoverageTimes(b, res.state) : null)}`;
            logMsg += `\n${summaryFingerprintLogLine(b.blockId, b.summary)}`;
            const ids = subagentMap[b.blockId];
            if (ids !== undefined && ids.length > 0) {
                // block id + opaque ses_ identifier only — no summary text, so the
                // note is safe in the log copy as well (#1718 scope is excerpts).
                const note = `\n${subagentSessionNote(b.blockId, ids)}`;
                msg += note;
                logMsg += note;
            }
        }
        // #2544: receipt fingerprint lines once showed labeled head/tail
        // excerpts and were read as "only the ends were stored", triggering
        // defensive decompresses of freshly created blocks. The labels are
        // gone (2026-11-18, owner) but the opposite is still stated at the
        // moment the suspicion could arise, routing detail retrieval through
        // search_context first, matching the kernel's "use search_context
        // BEFORE decompressing" guidance.
        // Model-facing receipt only — the log copy carries no excerpts by
        // design (#1718), so it keeps neither the fingerprints nor this note.
        if (changedBlocks.length > 0) {
            msg += "\nEvery summary is stored in full — to retrieve a specific detail from a new block, call search_context({ query }) first; decompress only if that doesn't answer it.";
        }
        // #189 staged compression (gated): a rewrite above the configured max
        // shrink is the shape that trips provider risk-control; steer the model
        // toward smaller, tail-biased ranges so the prefix (m00001..foldPoint)
        // survives for prefix caching and each round's transition stays gentle.
        const maxShrink = maxShrinkPerCompress();
        if (maxShrink !== undefined && shrinkRatio > maxShrink) {
            const staged = ` [Staged-compress: this rewrite shrank context ${Math.round(shrinkRatio * 100)}%, above your ${Math.round(maxShrink * 100)}% per-compress target — the shape that trips provider risk-control (3007). Next time compress a SMALLER, TAIL-biased range (the most recent large content) and keep the stable prefix intact.]`;
            msg += staged;
            logMsg += staged;
        }
        // The fold materializes only at the NEXT request's processTurn; the
        // post-compress re-request re-sends the unfolded history (prefix-cache
        // friendly), so usage reports until then over-report. Net the savings
        // out immediately and keep them as a credit the usage recorders apply,
        // so the next nudge decision sees post-compress reality instead of
        // re-firing on the stale pre-compress number (#252 double-inject).
        ctx.session.stats.compressCreditTokens = (ctx.session.stats.compressCreditTokens ?? 0) + r.tokensCompressed;
        // #1911: deliberately NO estimate fallback here. Writing viewTokens − S
        // into lastInputTokens would leave an estimate-grade value in a
        // usage-grade field (source stays "usage") and arm kernel context-space
        // truncation differently from master — mid-history rewrites that break
        // the #1592 render contract (proven by A/B on fold-round2-shape).
        // Zero-baseline sessions are handled by the existing #728 machinery.
        ctx.session.stats.lastInputTokens = Math.max(0, ctx.session.stats.lastInputTokens - r.tokensCompressed);
        // #1387: post-compress snapshot / stop signal ride on the netted
        // (post-compress) token count, matching what the next turn sees.
        // #2404: base the "remaining ranges" on this request's pre-fold offer
        // (ctx.lastNudge) minus the submitted spans — a partial fold still shows
        // what was offered but not folded; recovery for rejected refs rides the
        // error note above (#1495/#847), not the range list.
        // #9725: pass the post-fold state explicitly — for an egress fold the
        // pre-booking commit is gated off, so ctx.session.state may still be
        // PRE-fold here; res.state is the state the booking will commit.
        const tail = postCompressTail(ctx, r.errors.length === 0, ranges, res.state);
        msg += tail;
        logMsg += tail;
        ctx.log(`[acp-proxy: ${logMsg}]`);
        // #9501: book the fold into the egress op-log (#9725: this booking is
        // the fold's SOLE committer — the pre-booking commit is gated off).
        // The per-turn
        // record seam never emits D (#9232: "fresh rows → I, bound-and-changed
        // rows → U, unchanged → no op, never D"), so a fold that is never booked
        // leaves its folded rids LIVE in the flow forever — the ledger diverges
        // from the outbound view and the session only ever grows. applyRanges is
        // the single chokepoint EVERY compress path funnels through (wire/loop,
        // the JSON rewriters, and the plugin handler), so booking here retires
        // the folded rids for ALL lanes — the wire/loop lanes (codex/claude)
        // previously committed the fold here and never booked it (#9501). Gating:
        // egress-authority session + the fold created >= 1 block (blocksCreated
        // === 0 already returned refused/noop above; outcome here is always
        // applied|partial). The receipt may gain a fresh incremental anchor tag
        // (#9076).
        //
        // #9501 rule 0: a booking fault must propagate loudly (500), never be
        // swallowed into an in-band "Compression FAILED" receipt — a swallowed
        // fault would (a) arm the compress breaker on a server-side fault and
        // (b) regress the plugin lane's former loud 500. #9725: the fold is no
        // longer committed before this point (the gated commit above is off for
        // these calls), so a fault here leaves session.state PRE-fold — memory
        // and ledger agree on "not folded" and the model's retry starts from a
        // consistent state. Mark (idempotent: recordEgressFoldDelta marks its
        // own append faults, but the #9414 guard and the flow-replay load
        // throw BEFORE that catch) and rethrow past the catch-all below.
        //
        // #9501 review (handoff-response.ts CAS interaction — FIXED by #9756):
        // booking here advances the op-log seq MID-TURN, which used to strand
        // the turn's deferred req batch (buffered at prepare time with the
        // turn-start baseSeq): the res-done flush hit the CAS guard and was
        // dropped, and the rids the ingress leg had stamped on those rows
        // never landed while the summary carrier booked above them — permanent
        // holes in the flow's rid space (density gate check4). The booking now
        // PRE-FLUSHES the deferred batch first (preFlushEgressPendingForFold,
        // handle plumbed via RewriteCtx.egressPendingHandle; session-list
        // fallback on reply-less paths), so the stamped rids land before the
        // seq moves. The res-done flush is then CAS-refused exactly like a fold
        // turn's deferred batch always was — the CAS is the double-write guard
        // (#9061 self-heal semantics unchanged; a session that ENDS on a fold
        // turn no longer loses the batch).
        // #1875: blocksCreated > 0 with parse-dropped entries or per-range apply
        // errors is a PARTIAL fold — neither clean applied nor refused.
        const foldOutcome = dropped !== "" || r.errors.length > 0 ? "partial" : "applied";
        // #9725: the gated commit at the top of the success path uses this
        // exact condition (willBookEgressFold) — single source of truth; the
        // two must never disagree, or the fold would be committed by nobody.
        if (willBookEgressFold) {
            // #9570: the fold's machine-readable outcome rides the block rows —
            // success/failure becomes a payload read (compressResult.code),
            // never a receipt-text match. The stamp lands on the blocks THIS
            // fold births (bookEgressCompressFold → buildEgressBlockSnapshots);
            // the toolCallId is the wire call the fold ran under (the kernel
            // stamped it onto every parsed range — same id the block's
            // compressCallId carries).
            try {
                // #9570 review (finding 3): built INSIDE the try so a
                // record-construction fault is marked an egress recording fault
                // (loud rethrow below) — never misattributed to the compress
                // failure path (in-band refused receipt + breaker arming).
                // #9725: at this point the fold is NOT yet committed (the
                // booking commits it only after a successful record), so a
                // loud throw here leaves both planes PRE-fold; a refused
                // receipt would misattribute a server-side fault to the
                // compress outcome and arm the breaker on it.
                const foldRecord = buildCompressResultRecord({
                    code: foldOutcome,
                    blocksCreated: r.blocksCreated,
                    tokensCompressed: r.tokensCompressed,
                    toolCallId: parsed.ranges[0]?.compressCallId,
                });
                msg = bookEgressCompressFold({
                    session: ctx.session,
                    foldSrc,
                    fold: res.fold,
                    receiptText: msg,
                    compressResult: foldRecord,
                    // persist the fold's EFFECTIVE exclusion plan on the
                    // birthed blocks — the PLAN's protected set (post-#4348:
                    // aged compress stripped), NOT the recommender's raw
                    // candidates. A candidate ref the plan stripped (aged
                    // compress the fold folded through) must not be stamped as
                    // excluded. `refs` on each range is the authoritative
                    // effective set; span/count/tools describe the proposed
                    // group. The DB-side counterpart of the deletion ranges, so
                    // the {compress, exclude} plan is reconstructable.
                    excludedRanges: (ctx.lastNudge?.protectedRanges ?? [])
                        .map((pr) => ({
                            ...pr,
                            refs: (pr.refs ?? []).filter((ref) => foldPlan.protectedRefs.has(ref)),
                        }))
                        .filter((pr) => (pr.refs?.length ?? 0) > 0),
                    // #9740: plugin-channel folds book no carriers — the
                    // compress pair riding the client's history carries the
                    // summary (set by the plugin tool handler); proxy-mode
                    // folds leave it unset (#9556).
                    skipCarrierBooking: ctx.skipCarrierBooking,
                    // #9756: this request's deferred batch — pre-flushed
                    // inside the booking before the seq advances.
                    egressPendingHandle: ctx.egressPendingHandle,
                    // #9725: the post-fold state the gated commit above would
                    // have installed. The booking's no-flow skip path commits
                    // it (fold lives in memory, warned UNBOOKED — the
                    // historical behavior); a booking fault commits NOTHING, so
                    // session.state stays PRE-fold and the two planes agree.
                    unbookedState: res.state,
                });
            } catch (bookErr) {
                markEgressRecordingFault(bookErr);
                throw bookErr;
            }
        }
        return compressResult(msg, foldOutcome, r.blocksCreated, undefined, r.tokensCompressed);
    } catch (err) {
        // #9501 rule 0: an egress booking fault rethrows loudly (500) instead of
        // being converted into an in-band refused receipt + breaker arming
        // (misattributing a server-side fault to the model's request). #9725:
        // with the pre-booking commit gated off, the fault leaves session.state
        // PRE-fold — both planes agree on "not folded". Mirrors the relay's
        // egress-fault rethrow and the plugin handler's outer catch. Booking
        // faults are marked at the call site above; every other fault
        // (applyCompression / gate) keeps the existing compress-failure handling.
        if (isEgressRecordingFault(err)) throw err;
        ctx.log(`[acp-proxy: compress failed: ${String(err)}]`);
        const specKey = normalizedSpecKey(ranges);
        const repeatGuard = recordCompressFailure(ctx.session, specKey);
        const loopGuard = trackLoop ? noteCompressLoopFailure(ctx, specKey, String(err)) : "";
        const advice = loopGuard === "" ? `${repeatGuard}${compressibleSpanHint(ctx)}` : loopGuard;
        return compressResult(`[Compression FAILED: ${String(err)}${advice}]`, "refused", 0, "exception");
    }
}

export type JsonToolCall = { name: string; args: unknown; id?: string };

export function runJsonRewrite(steps: Generator<JsonToolCall, unknown, string>, execute: (call: JsonToolCall) => string): unknown {
    let step = steps.next();
    while (!step.done) step = steps.next(execute(step.value));
    return step.value;
}

export async function runJsonRewriteAsync(steps: Generator<JsonToolCall, unknown, string>, execute: (call: JsonToolCall) => Promise<string>): Promise<unknown> {
    let step = steps.next();
    while (!step.done) step = steps.next(await execute(step.value));
    return step.value;
}

export function rewriteJsonResponse(body: unknown, ctx: RewriteCtx): unknown {
    return runJsonRewrite(rewriteJsonSteps(body, ctx), (call) => executeAnthropicProxyTool(call.name, call.args as Record<string, unknown>, ctx, call.id).text);
}

export async function rewriteJsonResponseAsync(body: unknown, ctx: RewriteCtx, signal?: AbortSignal): Promise<unknown> {
    return runJsonRewriteAsync(rewriteJsonSteps(body, ctx), async (call) => {
        if (call.name !== COMPRESS_TOOL_NAME) return executeAnthropicProxyTool(call.name, call.args as Record<string, unknown>, ctx).text;
        // #9570: one-shot Anthropic rewriter lane — records here (bypasses the
        // core dispatch chokepoint).
        const result = await applyConfiguredCompression(call.args, ctx, call.id, signal);
        recordCompressAttempt(ctx.session, call.id, result);
        return result.text;
    });
}

function* rewriteJsonSteps(body: unknown, ctx: RewriteCtx): Generator<JsonToolCall, unknown, string> {
    if (!body || typeof body !== "object") return body;
    const b = body as { content?: unknown[]; stop_reason?: string };
    if (!Array.isArray(b.content)) return body;
    let converted = false;
    let sawRealToolUse = false;
    const newContent: unknown[] = [];
    for (const block of b.content) {
        const blk = block as { type?: string; name?: string; input?: unknown; id?: string };
        if (blk.type === "tool_use" && typeof blk.name === "string" && isProxyToolFor(blk.name, ctx.session, ctx.config)) {
            converted = true;
            const args = (blk.input && typeof blk.input === "object" ? blk.input : {}) as Record<string, unknown>;
            const text = yield { name: blk.name, args, id: blk.id };
            newContent.push({ type: "text", text });
        } else {
            if (blk.type === "tool_use") sawRealToolUse = true;
            newContent.push(block);
        }
    }
    b.content = newContent;
    if (converted && !sawRealToolUse) b.stop_reason = "end_turn";
    // Absorb signature in whole text (m00885): drop only when the request
    // actually instructed the model about absorb — the shape check alone
    // cannot tell an emission from a user-quoted fragment.
    const absorbArmed = effectiveAbsorbConfig(ctx.session, ctx.config)?.enabled === true;
    let requestText: string | undefined;
    for (const blk of newContent) {
        const t = (blk as { type?: string; text?: string }).text;
        // #9484: shape machine gated — disarmed ⇒ exact-grammar channels only
        // (marker lines / bili artifacts), streaming parity.
        const stripArmed = tagEchoStripArmed();
        if (typeof t === "string"
            && ((stripArmed && (containsRenderTagText(t) || containsMarkerLineText(t) || containsBiliInternalText(t) || (absorbArmed && containsToolCallEmissionText(t))))
                || (!stripArmed && (containsMarkerLineText(t) || containsBiliInternalText(t))))) {
            ctx.log(`[tag-echo] stripped: non-stream model output ACP echo (render tags/markers/internal artifacts): ${t.slice(0, 120).replace(/\n/g, " ")}`);
            (blk as { text?: string }).text = stripAcpTags(t, absorbArmed, absorbArmed && stripArmed ? (requestText ??= JSON.stringify(ctx.messages)) : undefined, !stripArmed);
        }
    }
    return body;
}

export type { CompressionState };
