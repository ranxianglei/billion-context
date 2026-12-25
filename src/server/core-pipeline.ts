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
//     direct + serveOpenaiOutbound + egressServedFromLog + an inner
//     try/catch) — it reuses makeEgressDeferHandler but keeps its own body,
//   - the fault ladder (per-lane: the typed-fault sets genuinely differ by
//     what each lane can reach, and the F-C re-decode tail is protocol-specific).

import { recordEgressTurnSafely, egressBlockLedgerFor, egressTruncationRids, egressKernelPass, readIssuedAnchorRid, type EgressAuthorityOutcome } from "./egress-lane-io.js";
import { registerEgressPending, migrateEgressPendingForRefold, type EgressPendingTurn } from "./egress-pending.js";
import { syncCarrierRidsFromLedger, coveredRealHistoryIds, foldCoverage, markNativeCompactionBoundary, reconcileNativeCompactionBoundary, snapshotMessages, restoreNudgeStamps, detectUnannouncedHistoryRewrite, applyCompactionArchive, markCompactionBoundary, REWRITE_MIN_INCOMING_TOTAL, absorbAbortedTurnGrowth, nudgeStampsOf, type NudgeStamps, type Session } from "../session.js";
import { carriesDshLocalCompactionSummary, DSH_LOCAL_COMPACTION_MIN_MISSING } from "./dsh-compaction-guard.js";
import { carriesBiliSnapshotCheckpoint } from "./dsh-authored-compaction.js";
import { carriesCodexLocalCompactionSummary, CODEX_LOCAL_COMPACTION_MIN_MISSING } from "../codex-compact.js";
import { recordConflict, dshNativeCompactionWitness } from "../conflict-watch.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { type EgressViewRow } from "../storage/egress-state.js";
import { EgressInvariantFaultError, recordEgressFoldDelta } from "../storage/egress-record.js";
import {
    anthropicToCore, coreToAnthropic,
    openaiToCore, coreToOpenai,
    googleToCore, coreToGoogle,
    responsesToCore, coreToResponses,
    type AnthropicRequestBody, type OpenAIRequestBody, type GoogleRequestBody, type ResponsesRequestBody,
    type BiliMessage,
} from "acp-kernel/wire";
import { viableRanges } from "acp-kernel";
import type { CompressionCore, Config, CoreMessage, RenderStrategy, ProcessTurnResult, NudgeDecision } from "acp-kernel";
import { reapOrphansLogged, diagNudge, diagTagSummary, deriveTitle, isAutoInjectedNotification } from "../server.js";
import { applyAbsorbView, storeEffectiveAbsorb } from "../absorb.js";
import { storeEffectiveBlockOps } from "../acp-block-ops.js";
import { storeEffectiveRules } from "../rules-feature.js";
import { attachSubagentSessions } from "../subagent-sessions.js";
import { filterDeadRanges } from "../dead-ranges.js";
import { excludeDeadRefRanges } from "../acp-status.js";
import { isSubagentPrompt } from "../session-title.js";
import { recordNudgeObservation } from "../context-analysis.js";
import { yieldToEventLoop } from "../yield-loop.js";
import { SessionStore } from "../persist.js";
import { computeNudgeDecision, surfaceOffDetail, type LaneDecisions } from "./lane-decisions.js";
import type { DecideConfig } from "../nudge-decide.js";
import type { FoldReconcileResult } from "../fold-reconcile.js";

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
// 2. The record seam — WRITE and READ are SEPARATE steps now (#9174). The flow
//    table (the egress op-log: InsertOp/DeleteOp/UpdateOp rows + a system row)
//    is the seam between them. recordEgressLaneTurn books this turn's rows
//    (WRITE half); serveFromLedger replays them back into core and hands the
//    lane its wire-shape render (READ half). Before the split the two were fused
//    in one call (onRebuilt), so "recording" secretly did outbound work too —
//    exactly the write/read tangle #9174 untangles.
//
//    Form A (google/anthropic/responses) uses the pair below. openai's leg is a
//    different shape (recordEgressTurn direct + an inner try/catch + a loud
//    null-rebuild fault) and stays inline, but its read half now replays through
//    the SAME rebuildCoreFromLog (see serveOpenaiOutbound in prepare-openai).
// ---------------------------------------------------------------------------

/** WRITE half (form A): book this turn's IUD rows into the egress op-log (the
 *  "flow table") and backfill the carrier rids from the booked ledger (#9004:
 *  the carrier binds by rid, not msgid). Returns the booked rows, or null when
 *  the turn was NOT recorded.
 *
 *  Gate (#7574): when the authority resolved a base but its recordCore is null
 *  (a resolve that refused to hand this turn a recordable view — damaged log or
 *  armed probe failure), the flow is NOT written; return null and let the lane
 *  keep its own core (the retry self-heals).
 *
 *  Typed faults raised by the record itself ARE rethrown by recordEgressTurnSafely
 *  and surface through the lane's catch ladder. This function does NO outbound
 *  work — reading the booked rows back is serveFromLedger's job. */
export function recordEgressLaneTurn(args: {
    st: Parameters<typeof recordEgressTurnSafely>[0];
    sessionId: string;
    session: Session;
    log: LaneLog;
    egressAuth: EgressAuthorityOutcome | null;
    egressArmed: boolean;
    egressSwapApplied: boolean;
    incrementalResend: boolean;
    /** #9301: true when this turn reconciles a BEHIND-but-live anchor (the client
     *  never received a reply the server booked, so it keeps resending an older
     *  anchor). The turn is served from the client's anchor and the orphan rows
     *  booked after it must be RETIRED — so the record runs through diffEgressView
     *  (reanchor), the only no-fold path that emits the D-run. Set from
     *  incrView.reconcile in the lane; undefined/false on every other turn (which
     *  records through the no-D per-row upsert). */
    reanchor?: boolean;
    /** #9301: the client's anchor rid when this turn reconciles a BEHIND-but-live
     *  anchor (set iff `reanchor`). Threaded to the record leg as the scoped-retire
     *  boundary: diffEgressView retires ONLY orphan rows booked after it, keeping
     *  the prefix the client still holds. Undefined on every other turn. */
    reconcileAnchorRid?: number;
    /** The kernel's OUTPUT this turn, in the shape recordEgressTurn expects
     *  (the caller applies withoutTurnSeparators when its core still carries
     *  turn separators; the responses core is pre-cleaned). */
    conversation: readonly BiliMessage[];
    systemText: string;
    /** #9275: the client's RAW system this turn (what the client declared, or
     *  the re-injected established system — never the assembled outbound).
     *  Persisted to the system row's `sys_in`; `systemText` stays in
     *  `bytes`. Required: the lane always holds the split. */
    systemInput: string;
    chainDeclared?: boolean;
    deferTo: EgressDeferHandler;
}): EgressViewRow[] | null {
    const { st, sessionId, session, log, egressAuth, egressArmed, egressSwapApplied, incrementalResend, reanchor, reconcileAnchorRid, conversation, systemText, systemInput, chainDeclared, deferTo } = args;
    if (egressAuth !== null && egressAuth.recordCore === null) return null;
    // #9321: book any WIRE-LANE fold this turn committed before the turn's
    // batch is buffered. The booking advances the log (D-run + carrier + U);
    // the turn batch then re-reads prev/baseSeq (prev: undefined) so its CAS
    // stays valid at flush, and the in-flight row stamps — which STAND at
    // record — never collide with the carrier (ridFloor).
    const pendingFold = session.transient?.pendingEgressFoldDelta;
    let foldBooked = false;
    if (pendingFold !== undefined) {
        // Recompute the in-flight floor NOW (the stash may belong to a dead
        // request): what matters is the refs map as it stands.
        let inFlightMaxRid = 0;
        const byRef = session.state.messageRefs.byRef;
        for (const ref of Object.keys(byRef)) {
            const v = byRef[ref] ?? "";
            if (v.length > 1 && v.startsWith("r")) {
                const n = Number(v.slice(1));
                if (Number.isFinite(n)) inFlightMaxRid = Math.max(inFlightMaxRid, n);
            }
        }
        const foldView = recordEgressFoldDelta({
            store: st,
            sessionId,
            foldSrc: pendingFold.foldSrc,
            deletedIds: pendingFold.deletedIds,
            inserted: pendingFold.inserted,
            updated: pendingFold.updated,
            systemText: pendingFold.systemText,
            nowMs: Date.now(),
            blockLedger: egressBlockLedgerFor(session),
            truncatedRids: egressTruncationRids(session.state),
            reasoningBlankRids: pendingFold.reasoningBlankRids,
            ridFloor: inFlightMaxRid,
            // #9321: retire ONLY kernel-computed deletedIds — absence-retirement
            // would eat rows foldSrc legitimately missed (ref-less recent tail,
            // incl. the row the client's anchor points at) and the next probe
            // would 500 on the dead anchor.
            absenceDeletion: false,
            // #9321: never retire the client's fork point (the row the current
            // anchor names) — retiring delivered history wedges every later
            // incremental resend on a dead anchor (#9301 deadlock class).
            anchorRid: readIssuedAnchorRid(sessionId),
        });
        // #9321: NO syncCarrierRidsFromLedger here. The wire lane's anchor must
        // render EXACTLY as it did before booking existed: untagged. Syncing
        // carrierRid would give the anchor a ledgerSeq → a ref tag
        // (<acp>m000NN</acp>) appears in the NEXT turn's body but not in the
        // fold turn's round-2 body → byte divergence at the summary anchor =
        // the #1548 cache collapse. The ledger carrier row keeps its own rid
        // (record-side stamp); the kernel-side anchor stays a bare marker,
        // matching non-egress and pre-booking wire behavior. The plugin lane
        // keeps its sync (bookEgressFoldDelta immediate path) — its receipt
        // anchor (#9076) is the citation contract there.
        void foldView;
        if (session.transient !== undefined) delete session.transient.pendingEgressFoldDelta;
        foldBooked = true;
    }
    const recorded = recordEgressTurnSafely(st, sessionId, {
        // #9321: after a fold booking the log moved — re-read prev/baseSeq
        // (prev: undefined) so the batch's CAS is valid at flush.
        prev: foldBooked ? undefined : (egressAuth !== null && egressAuth.base.length > 0 ? egressAuth.base : undefined),
        baseSeq: foldBooked ? 0 : (egressAuth?.baseSeq ?? 0),
        incrementalResend,
        reanchor,
        reconcileAnchorRid,
        conversation,
        systemText,
        systemInput,
        log,
        blockLedger: egressBlockLedgerFor(session),
        armed: egressArmed,
        chainDeclared,
        truncatedRids: egressTruncationRids(session.state),
        deferTo,
    });
    if (recorded !== null) syncCarrierRidsFromLedger(session, recorded);
    return recorded;
}

/** READ half (form A): replay the booked rows back into core and hand the lane
 *  the SOURCE OF TRUTH to render (owner ruling 2026-12-24: ④ write-table →
 *  ⑤ read-table → ③ render — the render CONSUMES the table read, it never
 *  precedes it). Returns the rebuilt core for an authoritative turn (swap
 *  applied), or null when the turn is not authoritative — the lane then renders
 *  its own kernel output (the ledger-free fallback openai's #9160 note calls a
 *  "provably ledger-free" turn).
 *
 *  An authoritative turn whose rebuild returns null is a LOUD fault (#9160
 *  exit-control hole): the ledger and the outbound would desync, so this throws
 *  EgressInvariantFaultError (loud 500, rule 0) rather than silently serving the
 *  kernel output beside the ledger. Gated on egressArmed && swap — the same
 *  authoritative gate the openai leg uses (prepare-openai.ts serveOpenaiOutbound
 *  null branch). */
export function serveFromLedger(
    recorded: EgressViewRow[] | null,
    egressSwapApplied: boolean,
    egressArmed: boolean,
): BiliMessage[] | null {
    if (recorded !== null && egressSwapApplied) {
        const rebuilt = rebuildCoreFromLog(recorded);
        if (rebuilt === null && egressArmed) {
            throw new EgressInvariantFaultError(
                "egress-serve rebuild returned null on an authoritative turn (log gap or out-of-scope row) — refusing to serve kernel output beside the ledger");
        }
        return rebuilt;
    }
    return null;
}

// ---------------------------------------------------------------------------
// 2b. Native-compaction detection — the dsh (#2432) and codex (#2372/#4521)
//     "the client compacted its own history under us" detectors, extracted
//     ONCE. Before this the openai lane carried the dsh block + the codex block
//     and the anthropic lane carried a near-identical dsh block (byte-identical
//     except openai threads the #2621 novelty ref-map). Detection is a pure
//     signal→rebase step: it never touches the kernel turn, so it is
//     lane-independent. The two lanes differ only in the signals they opt into,
//     which are parameters here, not copies.
// ---------------------------------------------------------------------------

/** Detect a client-side native compaction (dsh #2432, or codex #2372/#4521 on
 *  the openai wire) and rebase the ACP compression state onto the compacted
 *  history so this turn's processTurn seeds fresh refs instead of poisoning
 *  fold anchors (the #2432 death spiral). Returns which detectors fired.
 *
 *  @param knownRefsBefore #2621: the pre-turn ref map. The dsh/codex framing
 *    match also demands NOVELTY — a freshly-landed checkpoint is a NEW id, while
 *    every historical quote/replay of the marker string hits an old id. openai
 *    threads it; the other lanes pass undefined (no novelty requirement) and the
 *    detector skips the novelty check (knownIds===undefined).
 *  @param checkCodex openai opts the codex detector in; the other lanes pass
 *    false (codex never transits their wire).
 *  @param codexHost isCodexHost(req.headers), computed by the caller; only read
 *    when checkCodex. */
export function detectAndRebaseNativeCompaction(args: {
    session: Session;
    msgs: BiliMessage[];
    knownRefsBefore: ReadonlySet<string> | undefined;
    log: LaneLog;
    sessionId: string;
    titleGen: boolean;
    compactsClientSide: boolean;
    checkCodex: boolean;
    codexHost: boolean;
}): { dshRebased: boolean; codexRebased: boolean } {
    const { session, msgs, knownRefsBefore, log, sessionId, titleGen, compactsClientSide, checkCodex, codexHost } = args;
    let dshRebased = false;
    if (!titleGen && compactsClientSide && session.state.blocks.some((b) => b.active)) {
        const coveredBeforeDshCompact = coveredRealHistoryIds(session.state.blocks); // #2627: same real-history caliber
        const dshGap = foldCoverage(coveredBeforeDshCompact, msgs.map((m) => m.id));
        // #2621: pass the pre-turn ref map so the framing match also demands
        // NOVELTY — a freshly-landed checkpoint is a NEW id, while every
        // historical quote/replay of the marker string hits an old id.
        if (dshGap && (carriesDshLocalCompactionSummary(msgs, knownRefsBefore) || carriesBiliSnapshotCheckpoint(msgs, knownRefsBefore))) {
            const missing = dshGap.expected - dshGap.matched;
            if (missing >= DSH_LOCAL_COMPACTION_MIN_MISSING && missing * 2 >= dshGap.expected) {
                // #3733: a checkpoint carrying our <bili-snapshot v1 …/> tag is one
                // WE authored (answered locally at the #1729 guard) — same rebase
                // as a foreign one, but recorded + logged as the intended event.
                const authored = carriesBiliSnapshotCheckpoint(msgs, knownRefsBefore);
                if (authored) session.metadata.dshAuthoredCheckpointLanded = true;
                recordConflict(session, "native-compaction", `dsh native compaction: ${missing}/${dshGap.expected} covered id(s) replaced by the compacted history; ACP state rebased (#2432)`);
                log(authored ? "info" : "warn", `[${sessionId}] dsh ${authored ? "AUTHORED checkpoint landed" : "native compaction detected"} (${dshGap.matched}/${dshGap.expected} covered id(s) retained, checkpoint framing in resent history) — ${authored ? "rebasing ACP state onto the authored bili-snapshot checkpoint (#3733)" : "rebasing ACP state onto the compacted history (#2432)"}`);
                markNativeCompactionBoundary(session);
                dshRebased = reconcileNativeCompactionBoundary(session);
            }
        }
    }
    let codexRebased = false;
    // #4521: codex's local auto-compaction lands on THIS wire too — a codex
    // configured for chat completions never transits /v1/responses, so the #2372
    // detector there cannot see it. Same signature+rebase as the responses lane
    // (#2372). Runs after the dsh block so a profile matching both keeps the dsh
    // precedence the responses lane has (dshHit wins there).
    if (checkCodex && codexHost && !dshRebased && !titleGen && session.state.blocks.some((b) => b.active)) {
        const coveredBeforeCodexCompact = coveredRealHistoryIds(session.state.blocks);
        const codexGap = foldCoverage(coveredBeforeCodexCompact, msgs.map((m) => m.id));
        if (codexGap && carriesCodexLocalCompactionSummary(msgs)) {
            const missing = codexGap.expected - codexGap.matched;
            if (missing >= CODEX_LOCAL_COMPACTION_MIN_MISSING && missing * 2 >= codexGap.expected) {
                recordConflict(session, "native-compaction", `codex local auto-compaction: ${missing}/${codexGap.expected} covered id(s) replaced by the compacted history; rebasing ACP state (#2372)`);
                log("warn", `[${sessionId}] codex local auto-compaction detected (${codexGap.matched}/${codexGap.expected} covered ids retained) — rebasing ACP state onto the compacted history (#2372/#4521)`);
                markNativeCompactionBoundary(session);
                codexRebased = reconcileNativeCompactionBoundary(session);
            }
        }
    }
    return { dshRebased, codexRebased };
}

// ---------------------------------------------------------------------------
// 2b. runCorePipeline — the unified protocol-agnostic middle.
//
// #9174: the protocol adapters (prepare-*.ts) keep only the wire format
// (inbound XToCore / outbound coreToX + protocol-specific system / tools /
// nudge / cache / record bits). Everything protocol-agnostic that used to be
// hand-copied into all four lanes lives here once:
//
//   pre-kernel   yield (#4528) -> absorb aborted growth (#5293) -> nudge stamps
//   kernel       egressKernelPass (#9160, already shared)
//   post-kernel  absorb view -> nudge ranges -> title -> nudge decision ->
//                splice/strip/reasoning-drop -> rewrite detection -> compaction
//                archive -> reap orphans -> retrieval notes -> image rescale
//
// Lane branches that are the same work under a different gate are parameters
// (snapshotTarget, detectRewrite, compactForm, retrievals,
// imageRescale); genuinely protocol-owned steps (cache marks, responses
// ordering repair, the record seam, outbound rendering) stay in the adapters.
// ---------------------------------------------------------------------------
interface RunCorePipelineInputs {
    readonly session: Session;
    readonly log: LaneLog;
    readonly sessionId: string;
    readonly core: CompressionCore;
    readonly config: Config;
    readonly loopConfig: Config;
    readonly renderMsgs: BiliMessage[];
    readonly egTailFrom: number;
    readonly egressArmed: boolean;
    readonly egressSwapApplied: boolean;
    readonly msgs: BiliMessage[];
    readonly originalMessages: BiliMessage[];
    readonly tokenCount: number;
    readonly tokenCountSource: "usage" | "estimate";
    readonly renderStrategy: RenderStrategy;
    readonly knownRefsBefore: ReadonlySet<string>;
    readonly activeBefore: Set<string>;
    readonly reconcileOutcome: FoldReconcileResult;
    readonly foldCoveredBefore: ReadonlySet<string> | null;
    readonly laneDecisions: LaneDecisions;
    readonly injectNudge: boolean;
    readonly injectTool: boolean;
    readonly decide?: DecideConfig;
    readonly compactionTrigger?: boolean;
    readonly growthFoldingHealthTarget?: number | undefined;
    readonly modelForDiag: string | undefined;
    readonly pluginMode: boolean;
    // Lane hooks - protocol-agnostic steps that vary only by gate / omission.
    readonly snapshotTarget?: CoreMessage[];
    readonly lastMessagesFolded?: boolean;
    readonly detectRewrite?: { readonly shouldRun: boolean; readonly dshWitness: boolean };
    readonly compactForm?: "trigger" | "prompt" | undefined;
    readonly retrievals?: boolean;
    readonly imageRescale?: boolean;
    /** Fold-coverage warning suppressor — lane gate varies: google/openai pass
     *  isTitleGen, responses passes isCompactionTrigger, anthropic omits. */
    readonly foldWarnSuppressed?: boolean;
}

interface RunCorePipelineResult {
    readonly turn: ProcessTurnResult;
    readonly egIncremental: boolean;
    readonly nudge: NudgeDecision | undefined;
    readonly processedMessages: BiliMessage[];
    readonly egressMessages: BiliMessage[];
    readonly snapFlush: { ok: boolean; epoch: number | undefined } | undefined;
    readonly willInjectNudge: boolean;
    readonly decideTier1Arm: boolean;
    readonly decideFallbackOverride: boolean;
    readonly emergencyPressureHeld: boolean;
    readonly nudgeStampsBefore: NudgeStamps;
}

export async function runCorePipeline(inp: RunCorePipelineInputs): Promise<RunCorePipelineResult> {
    const {
        session, log, sessionId, core, config, loopConfig, renderMsgs, egTailFrom,
        egressArmed, egressSwapApplied, msgs, originalMessages, tokenCount, tokenCountSource,
        renderStrategy, knownRefsBefore, activeBefore, reconcileOutcome, foldCoveredBefore,
        laneDecisions, injectNudge, injectTool, decide, compactionTrigger, growthFoldingHealthTarget,
        modelForDiag, pluginMode,
    } = inp;

    // --- pre-kernel (protocol-agnostic) ---
    // #4528: yield before the largest synchronous pass so queued requests serve.
    await yieldToEventLoop();
    // #5293: re-anchor the nudge growth reference after a user-aborted turn.
    absorbAbortedTurnGrowth(session, tokenCount);
    const nudgeStampsBefore = nudgeStampsOf(session);

    // --- kernel pass (the one shared entry, #9160) ---
    const { turn, egIncremental } = egressKernelPass({
        core, renderMsgs, egTailFrom, egressArmed, egressSwapApplied,
        snapshotRenderTailStart: session.metadata["snapshotRenderTailStart"],
        // #9176: reasoning reclamation rides the fold (plugin.ts), NOT this
        // per-turn pass — the incremental arm runs every turn and blanking there
        // was the review MAJOR-1. Config stays plain loopConfig.
        state: session.state, config: loopConfig, tokenCount, tokenCountSource,
        renderTags: renderStrategy,
    });
    session.state = turn.state;
    const nudgeHeldAfterReject = session.transient?.nudgeHeldAfterReject === true;
    if (nudgeHeldAfterReject) restoreNudgeStamps(session, nudgeStampsBefore);

    // --- snapshot + flush ---
    snapshotMessages(session, inp.snapshotTarget ?? originalMessages);
    if (inp.lastMessagesFolded !== undefined) session.lastMessagesFolded = inp.lastMessagesFolded;
    const snapFlush = await SessionStore.flushOrSkip(session);
    // #4528: split the post-processing scan passes from the kernel pass.
    await yieldToEventLoop();
    session.stats.compressCreditTokens = 0;
    if (!inp.foldWarnSuppressed && foldCoveredBefore !== null && msgs.length >= REWRITE_MIN_INCOMING_TOTAL) {
        const gap = foldCoverage(foldCoveredBefore, msgs.map((m) => m.id));
        if (gap) log("warn", `[${sessionId}] [acp-drift] fold coverage mismatch: ${gap.matched}/${gap.expected} covered message id(s) present in resent history — ${gap.expected - gap.matched} covered id(s) missing from resent history — mutation (content edit invalidates content-hash refs, fold silently lost) or client-side deletion/truncation (benign, message no longer on the wire); observability complement to the #1328 overflow rescue (#1195)`);
    }

    // --- absorb / block-ops / rules persistence ---
    storeEffectiveAbsorb(session, loopConfig);
    storeEffectiveBlockOps(session, loopConfig);
    storeEffectiveRules(session, config);
    turn.messages = applyAbsorbView(turn.messages, session.state, loopConfig, tokenCount);
    turn.messages = attachSubagentSessions(turn.messages, session);

    // --- nudge ranges + stats + title ---
    if (turn.nudge) turn.nudge.compressibleRanges = filterDeadRanges(session, excludeDeadRefRanges(viableRanges(turn.nudge.compressibleRanges), session.state.deadRefs));
    const nudge = turn.nudge;
    session.stats.contextTokens = tokenCount;
    session.stats.contextTokensSource = tokenCountSource;
    if (!session.meta.title || isAutoInjectedNotification(session.meta.title) || isSubagentPrompt(session.meta.title)) {
        const t = deriveTitle(msgs);
        if (t) session.meta.title = t;
    }
    log("info", diagTagSummary(turn.messages, sessionId, renderStrategy));

    // --- nudge decision (#9174 layer-2: the one shared computation) ---
    const nudgeDecision = computeNudgeDecision({
        nudge, injectNudge, laneDecisions, session, loopConfig, tokenCount,
        nudgeHeldAfterReject, decide, compactionTrigger, growthFoldingHealthTarget,
    });
    const { decideTier1Arm, decideFallbackOverride, emergencyPressureHeld, willInjectNudge } = nudgeDecision;
    const caLine = recordNudgeObservation(sessionId, turn, tokenCount, config.modelContextLimit, willInjectNudge, decideTier1Arm && !decideFallbackOverride, surfaceOffDetail(laneDecisions, injectTool));
    if (caLine) log("info", caLine);
    log("info", diagNudge(turn, sessionId, tokenCount, config.modelContextLimit, modelForDiag, willInjectNudge, decideTier1Arm && !decideFallbackOverride, surfaceOffDetail(laneDecisions, injectTool)));

    // (#9176: no host-side splice/strip/reasoning-drop) The kernel output IS the
    // recorded view (the tail on the incremental pass); the ledger is the only
    // full view. Reasoning-blank (#651's drop, now the kernel's reasoning-blank
    // node) rides with the kernel output. Downstream consumers that need the full
    // history get it from the served-view restore each lane does after
    // serveFromLedger.
    const processedMessages = turn.messages;

    // --- rewrite detection (#1001; responses skips) ---
    if (inp.detectRewrite !== undefined && inp.detectRewrite.shouldRun) {
        const rewrite = detectUnannouncedHistoryRewrite(session, knownRefsBefore, msgs.map((m) => m.id), reconcileOutcome);
        if (rewrite.churnExplained) {
            recordConflict(session, "id-churn-adoption", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known; fold-reconcile re-anchored every covered id (0 unmatched) — bili-side id re-mint across builds (#3642), not a client rewrite — no compaction boundary (#4131)`);
            log("info", `[${sessionId}] cross-build id churn adopted: hash-identity collapse (${rewrite.knownIncoming}/${rewrite.incomingTotal} pre-turn refs of ${rewrite.knownBefore} known) explained by fold-reconcile full re-anchor (0 unmatched) — skipping compaction boundary (#4131/#3642)`);
        } else if (rewrite.detected) {
            const dshWitness = inp.detectRewrite.dshWitness ? dshNativeCompactionWitness(session, { incomingTotal: rewrite.incomingTotal, knownBefore: rewrite.knownBefore }) : undefined;
            log("warn", `[${sessionId}] ${dshWitness !== undefined ? "client-native compaction landing (framing absent; attributed from refusal ledger)" : "unannounced client history rewrite"} detected (${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known) — marking compaction boundary (#1001${dshWitness !== undefined ? "/#2709" : ""})`);
            if (dshWitness !== undefined) {
                recordConflict(session, "native-compaction-inferred", `framing absent on replay; bili refused ${dshWitness} client-native compaction call(s) this session (#1729/#2028) — attributed to client-native compaction [inferred] (${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming carry pre-turn refs of ${rewrite.knownBefore} known, #2709)`);
            } else {
                recordConflict(session, "unannounced-rewrite", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known`);
            }
            markCompactionBoundary(session);
        }
    }

    // --- compaction archive (#3477: responses gates on compactForm) ---
    if (inp.compactForm === undefined) applyCompactionArchive(session, activeBefore, new Set(msgs.map((m) => m.id)), log);

    // --- reap orphans ---
    reapOrphansLogged(session, msgs, log, sessionId);

    // (#9176) image rescale removed — the record leg writes the kernel view as-is.
    const egressMessages = processedMessages;

    return { turn, egIncremental, nudge, processedMessages, egressMessages, snapFlush, willInjectNudge, decideTier1Arm, decideFallbackOverride, emergencyPressureHeld, nudgeStampsBefore };
}

// ---------------------------------------------------------------------------
// 3. The cross-protocol composition — the payoff of the three-layer split.
//
//    LAYER 1 inbound  : wire(A) → protocol-agnostic core messages  (XToCore)
//    LAYER 2 middle   : the ONE protocol-agnostic kernel turn       (egressKernelPass → processTurn)
//    LAYER 3 outbound : core messages → wire(B)                    (coreToX)
//
//    Before the split, each prepare* lane FUSED layer 1 and layer 3 into one
//    1000+ line function bound to a single `protocol` variable, so inbound and
//    outbound could never differ. The split makes A ≠ B expressible: the middle
//    below is the same code path every same-protocol lane runs; only the two
//    adapters around it change.
//
//    TEST-ONLY (composition-level proof): these symbols back
//    tests/issue9174-cross-protocol.test.ts. The production request path still
//    routes a single protocol (handle.ts); wiring in≠out end-to-end is future
//    work and must thread the system prompt first (see inboundToCore's warning).
// ---------------------------------------------------------------------------

/** The four wire protocols a lane can speak, inbound or outbound. */
export type CrossWireProtocol = "anthropic" | "openai" | "google" | "responses";

/** LAYER 1 — inbound adapter: wire(A) → core messages. One per protocol; a thin
 *  call over the kernel's pure XToCore primitive (the conversion itself lives in
 *  the kernel, untouched). This is the inbound half the lanes used to fuse.
 *
 *  WARNING — system content is NOT carried. Each XToCore returns a side field for
 *  the wire's system prompt (anthropic system + cacheControls, openai systemText,
 *  google systemInstruction, responses systemParts); this returns only .msgs and
 *  drops all of it. Harmless for the lean composition below (its test bodies carry
 *  no system), but a PRODUCTION wiring MUST thread the system through or throw
 *  loudly — silently dropping it is exactly a rule-0 degradation. */
function inboundToCore(
    protocol: CrossWireProtocol,
    body: unknown,
    opts: { egressPlaneOn?: boolean } = {},
): BiliMessage[] {
    switch (protocol) {
        case "anthropic": return anthropicToCore(body as AnthropicRequestBody, opts).msgs;
        case "openai":    return openaiToCore(body as OpenAIRequestBody, opts).msgs;
        case "google":    return googleToCore(body as GoogleRequestBody, opts).msgs;
        case "responses": return responsesToCore(body as ResponsesRequestBody, opts).msgs;
    }
}

/** LAYER 3 — outbound adapter: core messages → wire(B). One per protocol; a thin
 *  call over the kernel's pure coreToX primitive. */
function coreToWire(
    protocol: CrossWireProtocol,
    messages: BiliMessage[],
    opts: { model?: string } = {},
): unknown {
    switch (protocol) {
        case "anthropic": return coreToAnthropic(messages);
        case "openai":    return coreToOpenai(messages);
        case "google":    return coreToGoogle(messages, { model: opts.model });
        case "responses": return coreToResponses(messages);
    }
}

/** The cross-protocol composition: inbound(A) → shared kernel middle →
 *  outbound(B). This is what the three-layer split makes EXPRESSIBLE. The middle
 *  (egressKernelPass → processTurn) is the SAME protocol-agnostic code path every
 *  same-protocol lane runs; only the two adapters differ.
 *
 *  The middle here is the lean, deterministic path (egressArmed=false → a plain
 *  processTurn: no egress authority, no swap, no record). It also does NOT carry
 *  any protocol's system prompt (see inboundToCore's warning) — wiring this into a
 *  live request path requires threading system through first. The full production
 *  middle layers egress authority, the record seam (recordEgressLaneTurn above),
 *  nudge injection and each protocol's bookkeeping ON TOP of this same kernel
 *  call — the lane-specific bookkeeping is deliberately NOT folded into a single
 *  pass (it genuinely differs per lane: see the divergence notes in the issue);
 *  what the split guarantees is that the wire↔core conversion and the kernel turn
 *  are each written ONCE and freely composable. */
export function composeCrossProtocol(args: {
    core: CompressionCore;
    session: Session;
    config: Config;
    inboundProtocol: CrossWireProtocol;
    inboundBody: unknown;
    outboundProtocol: CrossWireProtocol;
    model?: string;
    renderTags?: RenderStrategy;
}): { outbound: unknown; turn: ReturnType<typeof egressKernelPass>["turn"] } {
    const renderMsgs = inboundToCore(args.inboundProtocol, args.inboundBody, { egressPlaneOn: false });
    const tokenCount = estimateWireTokens(renderMsgs);
    const { turn } = egressKernelPass({
        core: args.core,
        renderMsgs,
        egTailFrom: 0,
        egressArmed: false,
        egressSwapApplied: false,
        snapshotRenderTailStart: undefined,
        state: args.session.state,
        config: args.config,
        tokenCount,
        tokenCountSource: "estimate",
        renderTags: args.renderTags,
    });
    const outbound = coreToWire(args.outboundProtocol, turn.messages as BiliMessage[], { model: args.model });
    return { outbound, turn };
}

/** A rough token estimate for the lean composition path. The production lanes
 *  use effectiveTokenCount with protocol-specific image reserves; this only needs
 *  to stay small enough that a short prompt runs a deterministic pass-through
 *  turn under the ceiling. */
function estimateWireTokens(messages: BiliMessage[]): number {
    let chars = 0;
    for (const m of messages) if (typeof m.text === "string") chars += m.text.length;
    return Math.max(1, Math.ceil(chars / 4));
}
