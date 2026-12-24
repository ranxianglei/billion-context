import http from "node:http";
import type { CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts } from "acp-kernel";
import { renderNudgeText, viableRanges } from "acp-kernel";
import { recordNudgeInject } from "../cache-ledger.js";
import { coreToGoogle, googleToCore, normalizeGoogleUserPartOrder, type BiliMessage, type GoogleContent, type GooglePart, type GoogleRequestBody, type GoogleSystemInstruction, type GoogleTool } from "acp-kernel/wire";
import type { ProxyOptions } from "../config.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD, applyMsgIdPin, applyWireMsgIdPin, validateMsgIds, validateWireMsgIds, wirePinGroups } from "../msgid-pin.js";
import { featureEnabled } from "../rollout.js";
import { pluginAgentHeader, reconcilePluginFoldCallIds } from "../plugin.js";
import { currentCalibrationFactor } from "../util.js";
import { diagNudge, diagTagSummary, deriveTitle, effectiveTokenCount, imageBillingFor, imageReserveFor, imageTokenCapFor, isAutoInjectedNotification, reapOrphansLogged, resolveKnownOutputCeiling, runNudgeDecision, stripKernelSummaries, usageGradeInputBaseline, type Prepared } from "../server.js";
import { isSubagentPrompt } from "../session-title.js";
import { recordNudgeObservation } from "../context-analysis.js";
import { yieldToEventLoop } from "../yield-loop.js";
import { buildDecisionPrompt, buildDirectiveText, consumeFallback, ladderMode, resolveDecisionRange, stripDecisionReasoningFields, type DecideConfig } from "../nudge-decide.js";
import { excludeDeadRefRanges } from "../acp-status.js";
import { epochConfirmPending, reconcileFoldCoverage, noteSystemPromptFingerprint, resolveFoldReconcileMode } from "../fold-reconcile.js";
import { carriesV1ClientCompactionSummary } from "../v1internal.js";
import { maybeSnapshotView } from "./snapshot-render.js";
import { storedMessagesFor, storedRowLookupFor } from "../fold-decomposition-lookup.js";
import { nudgeSuppressed } from "../session-self-heal.js";
import { breakerRescueGrant, compressBreakerArmed, withBreakerRescueSuffix } from "../stream.js";
import { absorbAbortedTurnGrowth, nudgeStampsOf, restoreNudgeStamps, applyCompactionArchive, coveredRealHistoryIds, detectUnannouncedHistoryRewrite, foldCoverage, markCompactionBoundary, markDirty, markNativeCompactionBoundary, reconcileNativeCompactionBoundary, REWRITE_MIN_INCOMING_TOTAL, snapshotMessages, syncCarrierRidsFromLedger, type Session } from "../session.js";
import { getStore } from "../persist.js";
import { buildAck, EnvelopeRejectError, ENV_ACK_HEADER } from "./envelope.js";
import { tryIncrementalPin } from "../snapshot/stage0.js";
import { recordConflict } from "../conflict-watch.js";
import { carriesDshLocalCompactionSummary, DSH_LOCAL_COMPACTION_MIN_MISSING } from "./dsh-compaction-guard.js";
import { carriesBiliSnapshotCheckpoint } from "./dsh-authored-compaction.js";
import { ABSORB_TOOL_NAME, READ_ORIGINAL_IMAGE_TOOL_GOOGLE, RULE_TOOL_GOOGLE, absorbToolsFor, blockOpsTools, buildAbsorbSystemPrompt, buildAcpTagsOnlyPrompt, buildCompressSystemPrompt, retrieveToolsFor, withFirstSightDrain, withMarkerIntegrityNote, withMcpDialectNote, withSummaryBudgetNote, withProjectAttribution } from "../compress-tool.js";
import { absorbToolName, applyAbsorbView, storeEffectiveAbsorb } from "../absorb.js";
import { storeEffectiveBlockOps } from "../acp-block-ops.js";
import { buildBlockOpsSystemPrompt } from "acp-kernel";
import { adoptContentStore, ccrEnabled, ccrLoopConfig, contentStoreOf, imageRescaleToolArmed, retrieveToolName } from "../store.js";
import { rulesEnabled, storeEffectiveRules } from "../rules-feature.js";
import { autoFoldEngaged, autoFoldFloor, conversationPromptSections, externalSummaryEnabled, growthFoldingArmed, messageTimestampSections } from "../external-summary-surface.js";
import { filterDeadRanges } from "../dead-ranges.js";
import { detectGenerationBoundary, GENERATION_BOUNDARY_NOTE } from "../generation-boundary.js";
import { attachSubagentSessions } from "../subagent-sessions.js";
import { reconcileSystemAnchor } from "../system-anchor.js";
import { logRawStripCounts, markerArtifactCount, stripRawStage } from "../marker/engine.js";
import { egressPlaneGateOn, imageRescaleMaxDim, renderNone as knobRenderNone } from "../knobs.js";
import { SessionStore } from "../persist.js";
import { applyImageRescalePass } from "../image-rescale.js";
import { clampOutgoingOutput, countSystemAndToolsTokens, dshLedgerFloorTokens, emergencyNudgeArmed, emergencyNudgeForConfig } from "./budget.js";
import { estimateCoreMessages } from "../preflight.js";
import { effectiveAbsorbBlock, effectiveBlockOpsEnabled } from "./prepare-responses.js";
import { injectGoogleTool, injectTool } from "./inject.js";
import { nudgeOn, resolveLaneDecisions, surfaceOffDetail } from "./lane-decisions.js";
import { egressAuthorityArmed, egressBlockLedgerFor, egressTruncationRids, recordEgressTurnSafely, resolveEgressAuthority, stampEgressRids, egressSwapConsume, egressKernelPass, egressSpliceKernelView, type EgressAuthorityOutcome } from "./egress-lane-io.js";
import { tryAssembleIncrView, readLastAnchorRid, IncrementalResendError, type IncrAssembledView, type IncrProbeHit } from "./egress-incremental.js";
import { clearEgressPending, findEgressPendingResend, migrateEgressPendingForRefold, registerEgressPending, type EgressPendingTurn } from "./egress-pending.js";
import { EgressAuthorityRejectError, EgressInvariantFaultError, EgressStateCorruptError } from "../storage/egress-record.js";
import { EgressFullTableLoadError } from "../storage/egress-state.js";
import { withoutTurnSeparators } from "../turn-separator.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";

function appendGoogleNudge(contents: GoogleContent[], text: string, model?: string): GoogleContent[] {
    const last = contents[contents.length - 1];
    if (last && (last.role ?? "user") !== "model") {
        const parts = Array.isArray(last.parts) ? last.parts : [];
        // #3159: a plain-text tail after a functionResponse part 400s on
        // Vertex — normalize so the new text leads (#5390: skipped for Claude
        // targets, whose Anthropic-behind-Google backend wants tool_result first).
        return [
            ...contents.slice(0, -1),
            { ...last, parts: normalizeGoogleUserPartOrder([...parts, { text }], { model }) },
        ];
    }
    return [...contents, { role: "user", parts: [{ text }] }];
}

/** Gemini native wire (`POST /v1beta/models/<model>:generateContent|
 *  :streamGenerateContent`): the OpenAI branch's twin — hoist the system
 *  dimension out of the fold space, fold, re-inject — with three wire-specific
 *  differences:
 *    - the model, and whether the reply streams, live in the URL PATH, so the
 *      caller passes both in (the body carries neither);
 *    - the system rides in `systemInstruction`, never inside `contents`;
 *    - Gemini rejects non-alternating roles, which coreToGoogle enforces by
 *      merging same-side core runs, so the nudge merges into the trailing user
 *      turn instead of starting a new one.
 *  #651's reasoning drop deliberately does NOT apply here: Gemini 3 validates
 *  the `thoughtSignature` of replayed parts, and dropping a thought part takes
 *  its signature with it (400 INVALID_ARGUMENT). */
export async function prepareGoogle(
    parsed: GoogleRequestBody,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    prompts: Prompts,
    surface: PackSurface,
    log: (level: string, msg: string) => void,
    session: Session,
    pluginMode: boolean,
    internalFallback: boolean,
    nativeWindow: number,
    model: string | undefined,
    stream: boolean,
    visibilityMarkers: boolean,
    upstreamOrigin: string,
    req: http.IncomingMessage,
    decide?: DecideConfig,
    isReprepare = false,
    incrHit?: IncrProbeHit,
): Promise<Prepared> {
    const sessionId = session.id;
    // #8970 「不收」: while a turn's res is not done its req rows are pending
    // (deferred booking). A resend of the SAME request (same conversation
    // tail) is a resend, not a new turn — reject it; the original turn owns
    // the booking and its save() flushes req+res atomically. Before the
    // #6525: the client may stamp the envelope (`biliMsgIds`) on plugin-wire
    // full-resend turns. Read + strip it before anything can reach the real
    // upstream, then pin behind the rollout gate (same contract as the openai/
    // anthropic twins). Nothing extra is ever forwarded either way.
    let incomingMsgIds = (parsed as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    delete (parsed as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    // Same unconditional strip for the seqs carrier (biliLedgerSeqs) — parity
    // with the openai/anthropic/responses prepare lanes: the real upstream
    // must never see a field it does not know.
    delete (parsed as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
    // envelope retired (#8994): the turn is an ordinary request body; no envelope to strip.
    let inboundMessageCount = Array.isArray(parsed.contents) ? parsed.contents.length : 1;
    let googleClientSystem = "";
    let sysNotes: string[] = [];
    let googleOutboundSystem: string | undefined;
    let systemInstruction: GoogleSystemInstruction | undefined = parsed.systemInstruction;
    let processedMessages: CoreMessage[] = [];
    let originalMessages: CoreMessage[] = [];
    let judgeBaseline: readonly CoreMessage[] | undefined;
    let nudge: NudgeDecision | undefined;
    let nudgeOutcome: Prepared["nudgeOutcome"];
    let nudgeStampsBefore: Prepared["nudgeStampsBefore"];
    let rebuiltContents: GoogleContent[] = Array.isArray(parsed.contents) ? parsed.contents : [];
    // #8718 (Review B major): stamp the envelope ack only when this turn's rows
    // landed in the op-log — a swallowed record failure (concurrent write /
    // corrupt log) must NOT advance the client's tail boundary past unrecorded
    // elements (silent permanent context loss). No ack → the client keeps its
    // boundary and re-appends the tail next turn → self-heal (create is fenced
    // on a non-empty ledger, so re-append — not re-create — is the recovery).
    let egressRecordOk = false;
    // #8964: function-level so the ack (outside the request try-block below) can read it;
    // the armed flag itself is set inside the try via egressAuthorityArmed(...).
    let egressArmed = false;
    let toolsOut: GoogleTool[] | undefined = parsed.tools;

    const genConfig = parsed.generationConfig;
    const declaredMax = genConfig ? genConfig.maxOutputTokens : undefined;
    const maxTokens = typeof declaredMax === "number" ? declaredMax : 8192;
    // Title-generation requests (tiny budget) get no compress tooling — same
    // heuristic and same prefix-cache rationale as prepareOpenai.
    const isTitleGen = maxTokens <= 200;
    // zed cloud wire: the response is NDJSON byte-passthrough, so an in-stream
    // acp loop is structurally unreachable (same reasoning as DSH #3177) — the
    // model-side compress surface (tools + standing prompt + nudge) is off.
    const zedLane = req.headers["x-bili-zed-lane"] !== undefined;
    const shouldInject = opts.compress.injectTool && !isTitleGen && !zedLane;
    const injectTools = shouldInject && !pluginMode;
    // #3417: surface gating lives in lane-decisions (observed reachability
    // overrides the dsh default, #3401); alias kept for the remaining reads.
    const laneDecisions = resolveLaneDecisions({ protocol: "google", pluginMode, pluginAgent: typeof session.metadata["pluginAgent"] === "string" ? session.metadata["pluginAgent"] as string : undefined, parsed, shouldInject, pluginHeaderPresent: pluginAgentHeader(req.headers) !== undefined });
    // #2483: this lane used to ignore renderNone entirely (hardcoded "text-only"
    // in processTurn, Prepared and countTokens) — the knob was dead config on /v1beta.
    // #8523: stays "text-only" — client-sent functionResponse parts ride out
    // verbatim via rawGoogleParts (toolResultParts raw-first), so a flipped
    // strategy would be a wire no-op on the main flow while the rebuild path's
    // jsonValue fallback would reshape structured responses. Enabling tool-result
    // tags here needs the contentParts-style "changed text re-renders parts"
    // treatment for functionResponse first — separate wire decision (#8260).
    const renderStrategy = knobRenderNone() ? "none" : "text-only";

    // #2798: google previously only stripped chain carriers — panels, status
    // marker lines and report bodies rode the rebuild unseen (the old generic
    // walk cannot read content.parts). stripRawStage owns the google walk.
    let markerCounts = stripRawStage(parsed, "google");
    logRawStripCounts(markerCounts, log, sessionId);
    // #8970 MEDIUM-NEW: egressTailKey must be computed AFTER stripRawStage -
    // an overflow-refold re-prepare reuses the same (already stripped) parsed
    // body, so a pre-strip tailKey differs between run 1 and run 2 and the
    // refold migration misses (stale book + leaked refolded batch). Mirrors responses.
    // stats.requests bump: a rejected request must not disturb any state the
    // in-flight turn's reply guards watch. isReprepare skips the check — a
    // server-side re-prepare (overflow refold) carries the same tail and
    // would match its OWN pending.
    const egressTailKey = JSON.stringify(parsed.contents ?? null);
    if (!isReprepare && findEgressPendingResend(sessionId, egressTailKey)) {
        throw new EnvelopeRejectError(sessionId, "egress_resend_in_flight", "an identical request is already in flight (res not done) — deferred booking (#8970) rejects the resend; wait for the response or reconnect");
    }
    // #8970: the pending req batch handle this turn's reply flushes at
    // res-done (deferred booking).
    let preparedEgressHandle: EgressPendingTurn | undefined;
    let egressPendingMaxRid: number | undefined;
    ++session.stats.requests;

    // #5874 P2-final: in-request snapshot flush verdict (set after processTurn,
    // read at end-of-prepare to decide whether the debounce still needs a shot).
    let snapFlush: { ok: boolean; epoch: number | undefined } | undefined;
    try {
        // #8966 egress-plane incremental-resend arm (rid-anchored; anonymous/
        // idle proxy channel). The handle.ts probe located the fork anchor by the
        // echoed ACP rid tag and left the conversation array as a null marker;
        // assemble the core from the ledger prefix + the decoded delta tail.
        // undefined => the legacy full parse below runs (byte-identical).
        let incrView: IncrAssembledView | undefined;
        if (incrHit !== undefined) {
            incrView = tryAssembleIncrView({ incrHit, isReprepare, internalFallback, st: getStore().egressOpLogStore(), sessionId, log, lastAnchorRid: readLastAnchorRid(sessionId) });
            if (incrView === undefined) {
                // The incremental path does not APPLY (reprepare, internal
                // fallback, or no store): the probe left a null conversation
                // marker, so re-decode the real body before the legacy
                // conversion below. (An ENGAGED assemble failure throws
                // IncrementalResendError; it does not reach this branch.)
                parsed = JSON.parse(await incrHit.body.fullText()) as GoogleRequestBody;
                // F-B (reviewer A2): re-strip the re-decoded full body (the initial
                // stripRawStage ran on the null-marker synth, a no-op) so echoed ACP
                // panels / marker reports can't leak to the model or the ledger.
                markerCounts = stripRawStage(parsed, "google");
            } else {
                inboundMessageCount = incrView.seedCount + incrView.tailCount;
                // #8966: re-materialize the null-marker synth with the decoded
                // tail (mirror the anthropic lane) so any downstream wire reader
                // of parsed.contents sees an array, not null. The prefix rides
                // the ledger; only the decoded tail is re-attached here.
                parsed = { ...parsed, contents: incrView.tailArray as unknown as GoogleRequestBody["contents"] } as GoogleRequestBody;
            }
        }
        const coreOut = incrView !== undefined
            ? { msgs: incrView.core, systemText: incrView.systemText }
            : googleToCore(parsed, { egressPlaneOn: egressPlaneGateOn() });
        let msgs = coreOut.msgs;
        const systemText = coreOut.systemText;
        googleClientSystem = systemText;
        // Title-gen side-requests carry their own tiny system — reconciling
        // them would pollute the conversation's anchor state.
        if (opts.stableSystemAnchor && !pluginMode && !isTitleGen) {
            const outcome = reconcileSystemAnchor(session, "google", systemText, sessionId, log);
            sysNotes = outcome.notes;
            googleClientSystem = outcome.outbound;
        }
        originalMessages = msgs;
        // #6525/#4491 parity: pin identity to client-supplied ids (plugin lanes
        // only — pure proxy traffic has no msgid channel), the SAME gated
        // contract as the openai/anthropic twins. No watermark fast-path on
        // this wire, so there is no `wpHit` skip.
        // A full-length id list (rare: the tail happens to cover the whole
        // view) is equally a valid [anchor, ...tail] — tryIncrementalPin's
        // own width check decides; no need to special-case the count here.
        // #8804: the msgid pin is removed — the pin chain only runs
        // egress-off (row identity is the server-issued rid).
        if (!egressPlaneGateOn()) {
            if (pluginMode && incomingMsgIds !== undefined) {
                if (featureEnabled("pluginLaneServerHistory")) {
                    // #7439 follow-up: per-CORE or per-WIRE-ELEMENT full list
                    // (dual-mode, same rule as stage0 — a split group guarantees
                    // element count < core count, no ambiguity).
                    const wireG = (() => { const g = wirePinGroups(msgs); return g !== null && g.split ? g : null; })();
                    const wireHit = wireG !== null && Array.isArray(incomingMsgIds) && incomingMsgIds.length === wireG.size;
                    // §14 (f93c3ad94): envelope create/re-anchor rides this lane
                    // too — a "" tool-result element is legitimate and reaches
                    // BOTH arms; allowEmpty opts in exactly like stage0's and the
                    // anthropic twin's do (#8692). The stamped-header channel
                    // filters empty entries upstream; the biliMsgIds BODY field
                    // does not — under §14 "" is a legal id there too, so both id
                    // channels ride this relaxation (an old client simply never
                    // sends "").
                    const v = wireHit
                        ? validateWireMsgIds(incomingMsgIds, wireG!, true)
                        : validateMsgIds(incomingMsgIds, msgs.length, true);
                    if (v.ok) {
                        msgs = wireHit
                            ? applyWireMsgIdPin(msgs, wireG!, v.ids)
                            : applyMsgIdPin(msgs, v.ids);
                        originalMessages = msgs;
                    } else {
                        log("warn", `[${sessionId}] [msgid] google-wire pin rejected (${v.reason}) — falling back to content-derived ids (#4491/#6525)`);
                    }
                } else {
                    log("info", `[${sessionId}] [msgid] google-wire biliMsgIds present but pluginLaneServerHistory rollout is off for this install — field stripped, ids not pinned (#6525)`);
                }
            }
        }
        // #8312 PRE-KERNEL AUTHORITY SEAM (discussions/8312): the egress flow
        // is the kernel's input domain — resolve + swap BEFORE processTurn
        // (the openai lane's shape; this lane used to swap post-kernel, which
        // let the kernel eat client bytes on recorded-only turns). Unreadable
        // flow → hard fail (reject), never a silent legacy run.
        let egressAuth: EgressAuthorityOutcome | null = null;
        let egressSwapApplied = false;
        // #9160: index into the swapped core where the fresh tail begins (-1 =
        // no clean boundary: full pass, byte-identical to pre-#9160).
        let egTailFrom = -1;
        if (!isTitleGen && egressPlaneGateOn()) {
            // One egress seam for every lane (#8964): plugin AND anonymous
            // proxy/idle alike arm it; only internal-fallback lanes (memory /
            // degraded / compression-proxy) stay unarmed record-only (the
            // permissive diff still records them; the pi-subagent channel is
            // armed since #9006 — its payload is the child session's own
            // echoed conversation).
            egressArmed = egressAuthorityArmed({ sideRequest: isTitleGen, internalFallback });
            // #7574: resolve runs on EVERY egress-on turn, armed or not — a
            // damaged mirror log must log "turn not recorded" (record-only,
            // write skipped) exactly as it refuses to run on client bytes
            // (armed, hard fail). The record gate below keys off the outcome
            // (recordCore === null → skip).
            const st = getStore().egressOpLogStore();
            if (st) {
                egressAuth = resolveEgressAuthority({ session, st, sessionId, core: msgs, log, armed: egressArmed });
                if (egressArmed && egressAuth.swappedCore !== null) {
                    // #9160 follow-up: shared swap consumption (egressSwapConsume) —
                    // derive the incremental tail boundary; originalMessages = the
                    // consumed core in both branches.
                    const swap = egressSwapConsume({
                        swappedCore: egressAuth.swappedCore, tailFrom: egressAuth.tailFrom,
                        incrActive: incrView !== undefined, incrSeedCount: incrView?.seedCount ?? -1,
                        msgs,
                    });
                    if (swap.consumed) {
                        msgs = swap.msgs;
                        originalMessages = msgs;
                        egressSwapApplied = true;
                        egTailFrom = swap.egTailFrom;
                    }
                }
            }
        }
        // #3756 snapshot render: the outbound prefix renders from the unified
        // transcript (server-authoritative, fold-time ids — immune to identity
        // re-mints #3752); only the live tail keeps the client's bytes.
        // No-op returns `msgs` when the lane is inactive/degraded.
        // reconcileFoldCoverage below still observes the CLIENT view.
        // (#651 keeps reasoning-drop off this wire — Gemini validates
        // thoughtSignature — so only tokenCount + processTurn consume the
        // render view, unlike the openai/responses lanes' third consumer.)
        let renderMsgs = maybeSnapshotView(session, msgs, { sessionId, pluginMode, log });
        // #7439 follow-up (C6), re-cut 2026-11-29: LIVE RID STAMP (system
        // row = sentinel rid 0; live and cold rebuild are one number space).
        // Same reference when off.
        renderMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, renderMsgs, undefined, { incrementalResend: incrView !== undefined });
        // #4241: the render lane replaced the view (reference-inequality is the
        // discriminator — maybeSnapshotView returns the SAME array when idle),
        // so the judged baseline is the rendered transcript, not the inbound.
        judgeBaseline = renderMsgs !== msgs ? renderMsgs : undefined;
        // #1001: pre-turn snapshot — processTurn below assigns fresh refs to every
        // previously-unknown id, which would make rewrite detection read 1.0.
        const knownRefsBefore = new Set(Object.keys(session.state.messageRefs.byRaw));
        const { tokens: tokenCount, source: tokenCountSource } = effectiveTokenCount(session, renderMsgs, imageReserveFor(session, "google", parsed, opts, upstreamOrigin));
        const activeBefore = new Set(session.state.blocks.filter((b) => b.active).map((b) => b.blockId));
        const absorbBlock = effectiveAbsorbBlock(pluginMode, config, opts.compress.absorb);
        const absorbTools = absorbToolsFor(absorbBlock?.toolName ?? ABSORB_TOOL_NAME);
        // #9151: egress-on sessions force absorb/rules OFF (growth sets retired).
        const egMode = session.metadata["egressAuthority"] === true;
        const absorbActive = absorbBlock?.enabled === true && shouldInject && !egMode;
        // #5765: block-lifecycle tools — one switch, off by default.
        const blockOps = blockOpsTools();
        const blockOpsActive = effectiveBlockOpsEnabled(pluginMode, config, opts.compress.blockOps) && shouldInject;
        // acp_rule has no processTurn side effect (no markers/instructions are
        // ever injected into messages), so unlike absorb it needs no loop-
        // config stripping — only tool availability matters.
        const rulesActive = rulesEnabled(config) && shouldInject && !egMode;
        const loopConfig = ccrLoopConfig(session, { ...config, absorb: absorbActive ? absorbBlock : undefined, egressPlaneOn: egressPlaneGateOn() });
        // #2432/#2658: same post-landing recovery as the openai/responses/
        // anthropic lanes — dsh desktop's native compaction can land without
        // transiting bili (direct-bypass / future gate mismatch); first notice =
        // this request replaying [checkpoint summary,
        // retained tail…] against the same session id. Before #2658 every lane
        // except openai/responses left such a landing unrebased (cannot-be-
        // anchored death spiral + prefix-cache loss). Dual signal only:
        // checkpoint framing in resent history AND decimated fold coverage;
        // detection runs BEFORE reconcileFoldCoverage/processTurn. No known
        // dsh+google traffic yet — this closes the same hole on the fourth wire.
        if (!isTitleGen && laneDecisions.profile.compactsClientSide && session.state.blocks.some((b) => b.active)) {
            const coveredBeforeDshCompact = coveredRealHistoryIds(session.state.blocks); // #2627: same real-history caliber
            const dshGap = foldCoverage(coveredBeforeDshCompact, msgs.map((m) => m.id));
            if (dshGap && (carriesDshLocalCompactionSummary(msgs) || carriesBiliSnapshotCheckpoint(msgs))) {
                const missing = dshGap.expected - dshGap.matched;
                if (missing >= DSH_LOCAL_COMPACTION_MIN_MISSING && missing * 2 >= dshGap.expected) {
                    // #3733: our own <bili-snapshot v1 …/> tag = authored checkpoint.
                    const authored = carriesBiliSnapshotCheckpoint(msgs);
                    if (authored) session.metadata.dshAuthoredCheckpointLanded = true;
                    recordConflict(session, "native-compaction", `dsh native compaction: ${missing}/${dshGap.expected} covered id(s) replaced by the compacted history; ACP state rebased (#2432)`);
                    log(authored ? "info" : "warn", `[${sessionId}] dsh ${authored ? "AUTHORED checkpoint landed" : "native compaction detected"} (${dshGap.matched}/${dshGap.expected} covered id(s) retained, checkpoint framing in resent history) — ${authored ? "rebasing ACP state onto the authored bili-snapshot checkpoint (#3733)" : "rebasing ACP state onto the compacted history (#2432)"}`);
                    markNativeCompactionBoundary(session);
                    reconcileNativeCompactionBoundary(session);
                }
            }
        }
        if (!isTitleGen && (session.state.blocks.some((b) => b.active) || epochConfirmPending(session))) {
            const checkpointSummary = carriesV1ClientCompactionSummary(msgs);
            const armedAt = typeof session.metadata.v1ClientCheckpointArmedAt === "number" ? session.metadata.v1ClientCheckpointArmedAt : undefined;
            const armed = armedAt !== undefined && Date.now() - armedAt < 15 * 60_000;
            if (checkpointSummary || armed) {
                const coveredBeforeV1Compact = coveredRealHistoryIds(session.state.blocks);
                const v1Gap = foldCoverage(coveredBeforeV1Compact, msgs.map((m) => m.id));
                const v1Missing = v1Gap ? v1Gap.expected - v1Gap.matched : 0;
                const decimated = v1Gap !== null && v1Missing >= DSH_LOCAL_COMPACTION_MIN_MISSING && v1Missing * 2 >= v1Gap.expected;
                if (decimated || (epochConfirmPending(session) && checkpointSummary)) {
                    delete session.metadata.v1ClientCheckpointArmedAt;
                    const detail = v1Gap ? `${v1Gap.matched}/${v1Gap.expected} covered id(s) retained` : "epoch confirm pending";
                    recordConflict(session, "native-compaction", `v1internal client checkpoint landed (${detail}); ACP state rebased onto fresh epoch`);
                    log("info", `[${sessionId}] [v1internal] client checkpoint landed (${detail}) — rebasing ACP state onto fresh epoch`);
                    markNativeCompactionBoundary(session);
                    reconcileNativeCompactionBoundary(session);
                }
            }
        }
        // [#1921] re-anchor fold coverage onto churned-but-same messages
        // before the #1195 snapshot, so covered ids surviving a client
        // re-serialization stay covered (src/fold-reconcile.ts).
        // #8082: repair legacy plugin fold carriers on this lane too — same
        // placement and conditions as the Responses lane (#3587).
        if (pluginMode && !isTitleGen) reconcilePluginFoldCallIds(session, msgs);
        const foldMode = resolveFoldReconcileMode(process.env, opts.compress.reconcile);
        const reconcileOutcome = reconcileFoldCoverage(session, msgs, { mode: foldMode, sessionId, log, markerStripped: markerArtifactCount(markerCounts), inboundMessageCount, storedMessages: foldMode === "off" ? undefined : storedMessagesFor(session, sessionId, msgs), storedRowLookup: foldMode === "off" ? undefined : storedRowLookupFor(sessionId) });
        if (!isTitleGen) noteSystemPromptFingerprint(session, systemText, { sessionId, log });
        // #1195: pre-turn snapshot of the fold's covered ids — syncBlocks inside
        // processTurn may deactivate fully-drifted blocks, erasing them.
        const foldCoveredBefore = session.stats.pendingFoldUsage === true
            ? coveredRealHistoryIds(session.state.blocks)
            : null;
        // #4528: processTurn is the largest single synchronous pass over the
        // resent history; yield before it so UI/API requests that queued during
        // this turn are served, not frozen behind the whole turn.
        await yieldToEventLoop();
        // #5293: re-anchor the nudge growth reference after a user-aborted turn (no-op otherwise).
        absorbAbortedTurnGrowth(session, tokenCount);
        // #6531: snapshot before the kernel pass so a 4xx reject of the
        // nudge-carrying request rolls the cadence back to pre-turn (lane
        // mirror of the anthropic-lane fix).
        nudgeStampsBefore = nudgeStampsOf(session);
        // #9160 follow-up: shared kernel pass (egressKernelPass) — the gate, the
        // tail slice, the ledger view and the protection snapshot live in one
        // place for all four lanes.
        const { turn, egIncremental } = egressKernelPass({
            core, renderMsgs, egTailFrom,
            egressArmed, egressSwapApplied,
            snapshotRenderTailStart: session.metadata["snapshotRenderTailStart"],
            state: session.state, config: loopConfig, tokenCount, tokenCountSource,
            renderTags: renderStrategy, contentStore: contentStoreOf(session),
        });
        session.state = turn.state;
        const nudgeHeldAfterReject = session.transient?.nudgeHeldAfterReject === true;
        if (nudgeHeldAfterReject) restoreNudgeStamps(session, nudgeStampsBefore);
        adoptContentStore(session, turn.contentStore);
        // In-request ledger flush: the transcript up to THIS user message is
        // durable before the model call (#3397 durability-before-render) and
        // the stage-0 envelope / M2 evidence read a current ledger.
        // snapshotMessages first: the persist build reads session.lastMessages
        // — and it stays the RAW client resend (never the D-lane view: its
        // synthetic acp_summary anchor is not a transcript message).
        snapshotMessages(session, originalMessages);
        snapFlush = await SessionStore.flushOrSkip(session);
        // #4528: split the kernel pass from its post-processing scan passes so
        // each is a bounded synchronous stretch rather than one long block.
        await yieldToEventLoop();
        // The fold from last turn's compress has now materialized in state —
        // future usage reports are post-fold reality, drop the credit.
        session.stats.compressCreditTokens = 0;
        if (foldCoveredBefore !== null && !isTitleGen && msgs.length >= REWRITE_MIN_INCOMING_TOTAL) {
            const gap = foldCoverage(foldCoveredBefore, msgs.map((m) => m.id));
            if (gap) log("warn", `[${sessionId}] [acp-drift] fold coverage mismatch: ${gap.matched}/${gap.expected} covered message id(s) present in resent history — ${gap.expected - gap.matched} covered id(s) missing from resent history — mutation (content edit invalidates content-hash refs, fold silently lost) or client-side deletion/truncation (benign, message no longer on the wire); observability complement to the #1328 overflow rescue (#1195)`);
        }
        storeEffectiveAbsorb(session, loopConfig);
        storeEffectiveBlockOps(session, loopConfig);
        storeEffectiveRules(session, config);
        turn.messages = applyAbsorbView(turn.messages, session.state, loopConfig, tokenCount);
        turn.messages = attachSubagentSessions(turn.messages, session);
        // #3204: also drop DEAD-ref-bracketing spans at this single point so
        // every downstream consumer (decision prompt + directive, prose nudge,
        // emergency override, preflight length gates) sees only spans the
        // submit gate can accept — no surface advertises a doomed span.
        // #2638: also drop remembered structurally-dead spans (kernel preview
        // returned "no new compressible messages") — a nudge advertising them
        // steers the model into an atomically-refused compress call.
        if (turn.nudge) turn.nudge.compressibleRanges = filterDeadRanges(session, excludeDeadRefRanges(viableRanges(turn.nudge.compressibleRanges), session.state.deadRefs));
        nudge = turn.nudge;
        session.stats.contextTokens = tokenCount;
        session.stats.contextTokensSource = tokenCountSource;
        if (!session.meta.title || isAutoInjectedNotification(session.meta.title) || isSubagentPrompt(session.meta.title)) {
            const t = deriveTitle(msgs);
            if (t) session.meta.title = t;
        }
        log("info", diagTagSummary(turn.messages, sessionId, renderStrategy));
        // #2155: a self-heal-suppressed session stops nagging. #3004: the decide
        // ladder's fallback is the ONE exception — it is the failure-recovery path
        // and must reach the model even while suppression is latched, or the two
        // mechanisms dead-lock (suppression gates this flag, which gates the branch
        // that breaks it; release waits on compression only a nudge could prompt).
        // Self-limiting: consumeFallback resets on the same round, so at most one
        // advisory punches through per 3 consecutive decision failures.
        const decideTier1Arm = decide !== undefined && !!turn.nudge && turn.nudge.tier === 1 && turn.nudge.breakdown.emergencyOverride !== 1;
        const decideFallbackOverride = decideTier1Arm && ladderMode(session.metadata) === "fallback";
        const nudgeEligible = opts.compress.injectNudge && !!turn.nudge && laneDecisions.compressSurfaceOn && (!nudgeSuppressed(session) || decideFallbackOverride) && !compressBreakerArmed(session) && !(autoFoldEngaged(loopConfig, session) && growthFoldingArmed(loopConfig, undefined, autoFoldFloor(session)));
        // #3461: pressure admitted by every standing gate but held by the backoff
        // is still an active nudge round — self-heal credit (#2155/#3004) must
        // not starve because we chose not to re-inject this round.
        const emergencyPressureHeld = nudgeEligible && !!turn.nudge && !turn.nudge.shouldInject && emergencyNudgeForConfig(turn.nudge, loopConfig);
        // #3482 Step 2.5: the ONE nudge gate (lane-decisions). No compaction trigger
        // and no intercept health window on this wire — those differences are
        // explicit inputs on the responses lane. The standalone `shouldInject`
        // conjunct is subsumed by compressSurfaceOn (=== shouldInject &&
        // compressReachable).
        // #8193: hoist the emergency-bar check so the rescue permission and
        // modelWantsIt share ONE call — emergencyNudgeArmed ARMS its gate on
        // first sight (metadata side effect), so it must not run twice in one
        // turn. The ternary mirrors the old `shouldInject ||
        // emergencyNudgeArmed(...)` short-circuit exactly (same call count,
        // same first-seen arm).
        const nudgeEmergency = turn.nudge === undefined || turn.nudge.shouldInject
            ? false
            : emergencyNudgeArmed(session, turn.nudge, loopConfig.compress.minCompressRange, tokenCount, loopConfig.nudge.growthFloor, loopConfig.nudge.maxContextLimitPct);
        // #8205: hoist so the rescue grant and the modelWantsIt conjunct share
        // the SAME value — the grant must cover kernel-driven decisions
        // (shouldInject), not only the host emergency arm (see
        // breakerRescueGrant).
        const modelWantsIt = turn.nudge !== undefined && (turn.nudge.shouldInject || nudgeEmergency);
        const willInjectNudge = !nudgeHeldAfterReject && nudgeOn({
            injectNudge: opts.compress.injectNudge,
            hasNudgePlan: !!turn.nudge,
            compressSurfaceOn: laneDecisions.compressSurfaceOn,
            compactionTrigger: false,
            suppressionBypassed: !nudgeSuppressed(session) || decideFallbackOverride,
            breakerArmed: compressBreakerArmed(session),
            breakerRescue: breakerRescueGrant(session, modelWantsIt),
            autoFoldEngaged: autoFoldEngaged(loopConfig, session),
            growthFoldingArmed: growthFoldingArmed(loopConfig, undefined, autoFoldFloor(session)),
            modelWantsIt,
        });
        const caLine = recordNudgeObservation(sessionId, turn, tokenCount, config.modelContextLimit, willInjectNudge, decideTier1Arm && !decideFallbackOverride, surfaceOffDetail(laneDecisions, opts.compress.injectTool));
        if (caLine) log("info", caLine);
        log("info", diagNudge(turn, sessionId, tokenCount, config.modelContextLimit, model, willInjectNudge, decideTier1Arm && !decideFallbackOverride, surfaceOffDetail(laneDecisions, opts.compress.injectTool)));
        // #9160: splice the untouched ledger seed back so downstream consumers
        // keep seeing the FULL view (byte-identical to the full pass).
        const kernelView = egressSpliceKernelView(renderMsgs, egTailFrom, egIncremental, turn.messages);
        processedMessages = stripKernelSummaries(kernelView, turn.state);
        // #1001: a silent client history rewrite takes the same archive+prune path
        // as an announced /compact boundary — syncBlocks above has already
        // deactivated the blocks whose sources left the context.
        {
            const rewrite = detectUnannouncedHistoryRewrite(session, knownRefsBefore, msgs.map((m) => m.id), reconcileOutcome);
            if (rewrite.churnExplained) {
                // #4131: cross-build id re-mint (#3642) — fold-reconcile found every
                // covered id on the wire; adopt instead of destroying.
                recordConflict(session, "id-churn-adoption", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known; fold-reconcile re-anchored every covered id (0 unmatched) — bili-side id re-mint across builds (#3642), not a client rewrite — no compaction boundary (#4131)`);
                log("info", `[${sessionId}] cross-build id churn adopted: hash-identity collapse (${rewrite.knownIncoming}/${rewrite.incomingTotal} pre-turn refs of ${rewrite.knownBefore} known) explained by fold-reconcile full re-anchor (0 unmatched) — skipping compaction boundary (#4131/#3642)`);
            } else if (rewrite.detected) {
                log("warn", `[${sessionId}] unannounced client history rewrite detected (${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known) — marking compaction boundary (#1001)`);
                recordConflict(session, "unannounced-rewrite", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known`);
                markCompactionBoundary(session);
            }
        }
        applyCompactionArchive(session, activeBefore, new Set(msgs.map((m) => m.id)), log);
        reapOrphansLogged(session, msgs, log, sessionId);
        // #3400: egress image rescale — outbound copies only; the originals
        // stay in session state/persistence untouched.
        let egressMessages = await applyImageRescalePass(processedMessages as BiliMessage[], { session, sessionId, log, maxDim: imageRescaleMaxDim(), toolArmed: imageRescaleToolArmed(session) });
        // #7398 all-lanes (ruling 7439-4): the pre-injection core is captured
        // here; the egress authority seam (egress-lane-io) runs after the
        // system is assembled below, so the recorded system row is the
        // lane's OUTBOUND system.
        const laneCoreForRecord = egressMessages;
        rebuiltContents = coreToGoogle(egressMessages, { model });

        // ONLY the static compress prompt joins the client's system text — the
        // system instruction is the prefix-cache anchor and must stay
        // byte-stable across turns. The per-turn nudge is appended to the
        // trailing user content below (see prepareOpenai for the rationale).
        const sysParts: string[] = [];
        if (googleClientSystem) sysParts.push(googleClientSystem);
        // Same triple-wrap as every other wire (anthropic/responses/openai) and
        // as the folded re-request view (below): the notes are byte-stable
        // constants, so the system anchor stays identical across normal turns
        // and round-2 re-requests — skipping them here would fork the prefix
        // at every fold and collapse the upstream cache hit.
        let acpStandingPushed = false;
        if (laneDecisions.compressSurfaceOn) { sysParts.push(withProjectAttribution(withMcpDialectNote(withMarkerIntegrityNote(withSummaryBudgetNote(buildCompressSystemPrompt(prompts, messageTimestampSections(conversationPromptSections(surface?.promptSections, externalSummaryEnabled(config)))), externalSummaryEnabled(config)), visibilityMarkers), laneDecisions.mcpDialect, blockOpsActive))); acpStandingPushed = true; }
        else if (!isTitleGen && renderStrategy !== "none") {
            // #1881: the NEVER-echo prohibition follows the rendered tags, not the tool switch.
            const tagsOnly = buildAcpTagsOnlyPrompt("function", prompts, messageTimestampSections(surface?.promptSections));
            if (tagsOnly) { sysParts.push(tagsOnly); acpStandingPushed = true; }
        }
        // #4305: standing generation-boundary note — rides the ACP standing block,
        // byte-stable once detected; never on a view that carries no ACP surface.
        if (acpStandingPushed && detectGenerationBoundary(session, processedMessages, log)) sysParts.push(GENERATION_BOUNDARY_NOTE);
        if (absorbActive) sysParts.push(buildAbsorbSystemPrompt(absorbToolName(loopConfig)));
        if (blockOpsActive) sysParts.push(buildBlockOpsSystemPrompt("function"));
        googleOutboundSystem = sysParts.join("\n\n");
        // Untouched when nothing was added beyond the client's own text: the
        // original `systemInstruction` object then rides through byte-identical
        // instead of being re-serialized into a new shape.
        const extraSystemParts = sysParts.slice(googleClientSystem ? 1 : 0);
        systemInstruction = extraSystemParts.length > 0 ? { parts: sysParts.map((text) => ({ text })) } : parsed.systemInstruction;
        // #8312 POST-KERNEL RECORD + SERVE-FROM-LOG: record the kernel's
        // output (fold atomically with the block ledger — discussions/8312),
        // then serve this turn's outbound from the recorded rows. The swap
        // itself moved pre-kernel (the seam above); record-only and
        // bootstrap turns keep their default outbound bytes (no regression).
        if (!isTitleGen && egressPlaneGateOn()) {
            const st = getStore().egressOpLogStore();
            // #7574: recordCore === null = resolve refused to hand this turn a
            // recordable view (damaged log — "turn not recorded" already
            // logged — or armed probe failure: the ruling keeps the flow
            // unadvanced). Skip the write; the turn keeps its default
            // outbound and the retry self-heals.
            if (st && (egressAuth === null || egressAuth.recordCore !== null)) {
                const recorded = recordEgressTurnSafely(st, sessionId, {
                    prev: egressAuth !== null && egressAuth.base.length > 0 ? egressAuth.base : undefined,
                    baseSeq: egressAuth?.baseSeq ?? 0,
                    // #9021: incremental-resend arm re-records own ledger seed rows — skip fork cutoff.
                    incrementalResend: incrView !== undefined,
                    // #9121: turn separators are OUTBOUND-ONLY; a legacy dirty ledger replayed
                    // through this lane must not re-book them (the record seam would fault).
                    conversation: withoutTurnSeparators(laneCoreForRecord),
                    systemText: googleOutboundSystem ?? googleClientSystem,
                    log,
                    blockLedger: egressBlockLedgerFor(session),
                    armed: egressArmed,
                    // #8921 (source-based): the kernel's own truncation latch → rids, so the
                    // armed U-gate exempts the kernel's emergency truncation by provenance.
                    truncatedRids: egressTruncationRids(session.state),
                    // #8970: defer the append — the batch is buffered as this
                    // turn's pending and flushes at res-done (save()).
                    deferTo: (batch) => {
                        // #8970 (review HIGH-1): overflow refold re-prepares the SAME
                        // round — migrate the pending in place so the reply's handle stays
                        // valid; a non-reprepare same-tail register is the TOCTOU resend
                        // (register's eviction drops the stale one).
                        const migrated = isReprepare ? migrateEgressPendingForRefold(sessionId, egressTailKey, batch) : undefined;
                        preparedEgressHandle = migrated ?? registerEgressPending(sessionId, batch, egressTailKey);
                        let maxRid: number | undefined;
                        for (const op of batch.ops) if (op.type === "I" && op.rid > 0 && op.direction !== "res" && (maxRid === undefined || op.rid > maxRid)) maxRid = op.rid;
                        egressPendingMaxRid = maxRid;
                    },
                });
                // #9004: backfill block.carrierRid from the booked carrier so the kernel
                // stamps it with ledgerSeq on later turns — the carrier binds by rid, not msgid.
                if (recorded !== null) syncCarrierRidsFromLedger(session, recorded);
                egressRecordOk = recorded !== null;
                if (recorded !== null && egressSwapApplied) {
                    const rebuilt = rebuildCoreFromLog(recorded);
                    if (rebuilt !== null) {
                        rebuiltContents = coreToGoogle(rebuilt, { model });
                    }
                }
            }
        }
        if (injectTools) {
            toolsOut = injectGoogleTool(parsed.tools, [...(absorbActive ? [absorbTools.google] : []), ...(rulesActive ? [RULE_TOOL_GOOGLE] : []), ...(ccrEnabled(session) ? [retrieveToolsFor(retrieveToolName(session)).google] : []), ...(imageRescaleToolArmed(session) ? [READ_ORIGINAL_IMAGE_TOOL_GOOGLE] : []), ...(blockOpsActive ? blockOps.google : [])], surface?.toolPrompts, ccrEnabled(session), externalSummaryEnabled(config));
        }
        if (sysNotes.length > 0) {
            rebuiltContents = appendGoogleNudge(rebuiltContents, sysNotes.join("\n\n---\n\n"), model);
        }
        if (willInjectNudge && turn.nudge) {
            // #2228: model-decided timing (see prepareAnthropic for the policy):
            // gentle/over-limit T1 arms ask the model first; EMERGENCY and
            // tier>=2 keep the legacy advisory.
            const useDecide = decide !== undefined && turn.nudge.tier === 1 && turn.nudge.breakdown.emergencyOverride !== 1;
            if (useDecide && ladderMode(session.metadata) === "fallback") {
                consumeFallback(session.metadata);
                try {
                    const rendered = renderNudgeText(turn.nudge, prompts, surface?.nudgeSections, "google");
                    const renderedWithPayload = rendered.text;
                    if (rendered.text) {
                        rebuiltContents = appendGoogleNudge(rebuiltContents, withBreakerRescueSuffix(session, withMarkerIntegrityNote(withFirstSightDrain(renderedWithPayload, turn.nudge.reason, externalSummaryEnabled(config)), visibilityMarkers)), model);
                        nudgeOutcome = "injected";
                    } else {
                        nudgeOutcome = "skipped";
                    }
                } catch (err) {
                    // #9072-L2: a render throw is NOT a silent skip — the
                    // legitimate empty-nudge case is the else branch above; a
                    // failure here must be loud like every other nudge outcome
                    // (the decision path logs too).
                    log("warn", `[${sessionId}] [acp-nudge] renderNudgeText failed (google) — nudge injection skipped: ${err instanceof Error ? err.message : String(err)}`);
                    nudgeOutcome = "skipped";
                }
            } else if (useDecide) {
                const ranges = turn.nudge.compressibleRanges ?? [];
                const sideBody: Record<string, unknown> = { ...parsed, contents: [...rebuiltContents, { role: "user", parts: [{ text: buildDecisionPrompt(ranges) }] }], tools: toolsOut, systemInstruction, generationConfig: { ...(parsed.generationConfig ?? {}), maxOutputTokens: decide.maxTokens } };
                delete sideBody.prompt_cache_key;
                stripDecisionReasoningFields("google", sideBody);
                const outcome = await runNudgeDecision({ req, opts, protocol: "google", sideBody, session, log });
                if (outcome.kind === "yes") {
                    const span = resolveDecisionRange(outcome, ranges);
                    if (span) {
                        rebuiltContents = appendGoogleNudge(rebuiltContents, withBreakerRescueSuffix(session, withMarkerIntegrityNote(withFirstSightDrain(buildDirectiveText(span.startRef, span.endRef, outcome.topic), turn.nudge.reason, externalSummaryEnabled(config)), visibilityMarkers)), model);
                        nudgeOutcome = "injected";
                    } else {
                        nudgeOutcome = "skipped";
                        log("info", `[${sessionId}] [acp-decide] yes but no live range left to target — skipping injection`);
                    }
                } else {
                    nudgeOutcome = "vetoed";
                    // #3004: arm-level delivery truth (see the openai-lane note).
                    log("info", `[${sessionId}] [acp-decide] tier-1 nudge arm not injected (${outcome.kind === "failed" ? `decision failed: ${outcome.detail}` : "model declined"}) — nothing sent this round`);
                }
            } else {
                try {
                    const rendered = renderNudgeText(turn.nudge, prompts, surface?.nudgeSections, "google");
                    const renderedWithPayload = rendered.text;
                    if (rendered.text) {
                        rebuiltContents = appendGoogleNudge(rebuiltContents, withBreakerRescueSuffix(session, withMarkerIntegrityNote(withFirstSightDrain(renderedWithPayload, turn.nudge.reason, externalSummaryEnabled(config)), visibilityMarkers)), model);
                        nudgeOutcome = "injected";
                    } else {
                        nudgeOutcome = "skipped";
                    }
                } catch (err) {
                    // #9072-L2: a render throw is NOT a silent skip — the
                    // legitimate empty-nudge case is the else branch above; a
                    // failure here must be loud like every other nudge outcome
                    // (the decision path logs too).
                    log("warn", `[${sessionId}] [acp-nudge] renderNudgeText failed (google) — nudge injection skipped: ${err instanceof Error ? err.message : String(err)}`);
                    nudgeOutcome = "skipped";
                }
            }
        } else if (emergencyPressureHeld) {
            nudgeOutcome = "gated";
        }
    } catch (err) {
        // #8970 (review ISSUE-1): a hard fault rethrown below kills prepare
        // before any reply/finalizeStream can settle the deferred batch; drop
        // it here so the client's retry of the same tail is not blocked by a
        // zombie pending until restart.
        if (preparedEgressHandle !== undefined) { clearEgressPending(preparedEgressHandle); preparedEgressHandle = undefined; }
        // In-flight resend rejection (#8994): hard 400 with the
        // x-bili-env-fault marker — the client waits for the response or
        // reconnects. Never the generic forward (the resend must not double-book).
        if (err instanceof EnvelopeRejectError) throw err;
        // Ruling 7439-5 (C3, PR #7684): an unreadable op-log on an armed turn
        // is a HARD fail (500 + x-bili-egress: unreadable) — the generic
        // forward below would send the CLIENT'S bytes, which the ruling
        // forbids (the openai lane already rethrows this exact error).
        if (err instanceof EgressAuthorityRejectError) throw err;
        // #8966: an ENGAGED incremental-resend assemble failure is a hard fail
        // (500 + x-bili-egress: incremental) — NOT a silent forward of the
        // half-built body (rebuiltContents would stay the null-marker empty []).
        if (err instanceof IncrementalResendError) throw err;
        // #9021 (rule 0): a corrupt ledger point is a server-side record
        // regression — propagate it loudly, not warn-and-keep-going (which
        // would silently drop the turn rows). Mirrors prepare-openai.ts.
        if (err instanceof EgressStateCorruptError) throw err;
        // #8098: a server-side egress invariant fault is a loud 500 — the
        // generic forward below would serve the client's bytes on a regression.
        // 2026-12-22 (rule 0 — 兜底移除): this is the lane-side half of the record
        // fault ladder — recordEgressTurnSafely rethrows EIF, and WITHOUT this
        // rethrow the outer catch below would swallow it into "forwarding
        // unchanged" (serving the CLIENT's bytes on a server-side regression).
        if (err instanceof EgressInvariantFaultError) throw err;
        // 2026-12-22 (rule 0 — 兜底移除, owner ruling): in egress mode a kernel-transform
        // failure IS the failure — surface it loudly through the server funnel (5xx).
        // NEVER fall through to "forward the CLIENT's raw bytes unrecorded": that
        // degrade is precisely the fallback that masks dev-phase bugs (owner: eg 模式
        // 失败就是失败，不要兜底). The typed hard faults above already rethrow; this
        // catches everything else. (Non-eg / legacy keeps the forward below.)
        if (egressPlaneGateOn()) throw err;
        log("warn", `[${sessionId}] kernel transform failed, forwarding unchanged: ${String(err)}`);
        // #8966 F-C: an ENGAGED incremental turn never decoded the client body
        // (parsed.contents is the null-marker), so rebuiltContents stays the
        // empty [] init and "forwarding unchanged" would emit contents:[] (an
        // empty conversation). Re-decode the client's real contents.
        if (incrHit !== undefined && rebuiltContents.length === 0) {
            // Strip the re-decoded bytes so echoed ACP panels / marker reports
            // can't leak upstream — same #7884 invariant as the F-B re-decode.
            const reb = JSON.parse(await incrHit.body.fullText()) as GoogleRequestBody;
            stripRawStage(reb, "google");
            rebuiltContents = reb.contents;
        }
        processedMessages = [];
    }

    const rebuilt: GoogleRequestBody = { ...parsed, contents: rebuiltContents, tools: toolsOut, systemInstruction };
    // #9114: prompt_cache_key is the omp plugin's session id stamped for the
    // proxy's identity chain (#268 parity with prepareAnthropic), not part of
    // the Gemini API — strip it so the real upstream never sees a field it
    // doesn't know.
    delete (rebuilt as Record<string, unknown>).prompt_cache_key;
    clampOutgoingOutput(rebuilt as Record<string, unknown>, "generationConfig.maxOutputTokens", { systemText: googleClientSystem, tools: toolsOut, processedMessages, lastInputTokens: session.stats.lastInputTokens, lastInputTokensSource: session.stats.lastInputTokensSource, nativeWindow, headroomWindow: config.modelContextLimit, imageTokens: imageReserveFor(session, "google", rebuilt, opts, upstreamOrigin), kFactor: currentCalibrationFactor(session.stats, session.metadata?.lastModel), kOrigin: session.stats.calibratedEstimateOrigin, origin: upstreamOrigin, ledgerFloorTokens: dshLedgerFloorTokens(session.metadata), knownOutputCeiling: resolveKnownOutputCeiling(req.headers, parsed as Record<string, unknown>, opts.routes, upstreamOrigin, opts.sessionHeader, model) }, sessionId, log, (c) => { session.stats.lastOutputClamp = { ...c, at: Date.now() }; });
    // #532: title-gen side requests carry their own tiny system — skip them.
    if (!isTitleGen && googleOutboundSystem !== undefined) {
        session.metadata.systemPromptTokens = countSystemAndToolsTokens(googleOutboundSystem, toolsOut);
    }
    // #1933 F1 + #2407: billed-caliber denominator of the k̂ learning pair.
    // The Google lane was the only one of the four never recording it, so
    // Gemini-native routes could never learn the calibration factor and
    // stayed raw-estimate caliber forever. Mirrors the anthropic/openai/
    // responses lanes (same estimateCoreMessages caliber, projected thinking
    // mass included); title-gen side requests skip like the rows above.
    if (!isTitleGen) {
        session.stats.lastLocalTextEstimate = estimateCoreMessages(processedMessages.length > 0 ? processedMessages : originalMessages)
            + countSystemAndToolsTokens(googleOutboundSystem ?? "", toolsOut)
            + imageReserveFor(session, "google", rebuilt, opts, upstreamOrigin);
        if (upstreamOrigin) session.stats.lastLocalTextEstimateOrigin = upstreamOrigin;
    }
    // #3397 durability-before-render (see prepare-anthropic.ts): rows durable NOW, before the model call.
    getStore().ingestRowsNow(session);
    // #5874 P2-final: the in-request snapshot flush above already persisted
    // this revision; re-arm the debounce only if the session mutated since
    // (stats probes land at the next flush) or the flush never landed.
    if (!snapFlush || !snapFlush.ok || (session.revisionEpoch ?? 0) !== snapFlush.epoch) markDirty(session);
    if (nudgeOutcome === "injected") recordNudgeInject(session, nudge);
    // Plugin envelope ack (4-lane): the client anchors its NEXT turn on this
    // ack (<base_rid>); absent/unparseable on a 200 → it keeps the prior
    // boundary and re-appends (#8738 keeps the ack; a create on a live ledger is
    // fenced — never a silent re-create).
    let googleResponseHeaders: Record<string, string> | undefined;
    // The armed authority turn (plugin AND proxy alike) gets the ack; the
    // server-side egress_base_rid pointer (buildAck's setEgressBaseRid) stays
    // current. Internal fallback lanes are unarmed and do not ack.
    if (egressArmed && egressRecordOk) {
        // #8970 ISSUE-2 (narrow, self-healing - no code fix): the pending-aware
        // base can name a rid that is not booked yet (a deferred turn still in
        // flight, or one that failed and dropped its pending). buildAck advances
        // the base over the pending max (#8994 idless flow anchors on res-tags,
        // no envelope echo), so a stale anchor converges on the next booked turn.
        // Never terminal.
        const ack = buildAck(sessionId, egressPendingMaxRid);
        if (ack !== undefined) googleResponseHeaders = { [ENV_ACK_HEADER]: ack };
    }
    return { body: JSON.stringify(rebuilt), parsedBody: rebuilt, session, processedMessages, originalMessages, judgeBaseline, protocol: "google", egressPendingHandle: preparedEgressHandle, responseExtraHeaders: googleResponseHeaders, stream, compressInjected: injectTools, pluginMode, mcpDialectNote: laneDecisions.mcpDialect, nudge, nudgeOutcome, nudgeStampsBefore: nudgeOutcome === "injected" ? nudgeStampsBefore : undefined, prompts, surface, google: { system: googleClientSystem, model }, systemNotes: sysNotes, renderTags: renderStrategy } as Prepared;
}

/** `POST /v1beta/models/<model>:countTokens` — the fold-prune twin of
 *  prepareCountTokens: the client measures the payload the proxy would
 *  actually forward. Gemini's endpoint reads `contents`/`systemInstruction`
 *  and answers `{totalTokens}`, so only the contents array is rewritten. */
export function prepareGoogleCountTokens(
    parsed: GoogleRequestBody,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    session: Session,
    model?: string,
): Prepared {
    const sessionId = session.id;
    try {
        const { msgs } = googleToCore(parsed, { egressPlaneOn: egressPlaneGateOn() });
        // Read-only preview: the store rides in so placeholder substitution is
        // counted, but nothing is adopted (state is discarded here too).
        // #8781 follow-up: the plane is ARMED here (egressPlaneOn), and an idless body
        // arrives as an h_ content hash, which the kernel's tripwire rejects. Stamp the
        // prospective r<rid> first so the preview counts what the plane would actually
        // serve. No-op when the plane is off.
        const stampedMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, msgs, undefined);
        const turn = core.processTurn({ messages: stampedMsgs, state: session.state, config: ccrLoopConfig(session, { ...config, egressPlaneOn: egressPlaneGateOn() }), tokenCount: usageGradeInputBaseline(session), renderTags: knobRenderNone() ? "none" : "text-only", contentStore: contentStoreOf(session) });
        const stripped = stripKernelSummaries(turn.messages, turn.state);
        const rebuilt: GoogleRequestBody = { ...parsed, contents: coreToGoogle(stripped as BiliMessage[], { model }) };
        delete (rebuilt as Record<string, unknown>).prompt_cache_key; // #9114: pck parity with the main lane
        log("info", `[${sessionId}] countTokens pruned: ${stampedMsgs.length} → ${stripped.length} msgs`);
        return {
            body: JSON.stringify(rebuilt),
            session,
            processedMessages: [],
            originalMessages: stampedMsgs,
            protocol: "google",
            stream: false,
            compressInjected: false,
        };
    } catch (err) {
        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        log("warn", `[${sessionId}] countTokens prune failed, forwarding unchanged: ${String(err)}`);
        return {
            body: JSON.stringify({ ...parsed }),
            session,
            processedMessages: [],
            originalMessages: [],
            protocol: "google",
            stream: false,
            compressInjected: false,
        };
    }
}
