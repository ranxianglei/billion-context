// src/server/lane-run.ts — THE single protocol-agnostic lane spine (#9174 item-4).
//
// ONE orchestration for all four wire lanes, called from ONE place (handle.ts)
// with an inbound and an outbound protocol. The inbound adapter supplies toCore
// (wire -> core) + conversation metadata; the outbound adapter supplies toWire
// (core -> complete wire body) + tools/budget/decision injection. Everything in
// between runs once here: msgid strip, egress authority, the kernel pass,
// system-prompt assembly, the nudge decision, tools, clamping, stats, the error
// ladder and the ack. Today handle.ts passes inbound === outbound (default
// out = in); the two-parameter shape lets a future config drive a different
// outbound protocol without touching this spine.

import type { CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts } from "acp-kernel";
import { renderNudgeText } from "acp-kernel";
import { recordNudgeInject } from "../cache-ledger.js";
import type { BiliMessage } from "acp-kernel/wire";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD, applyMsgIdPin, applyWireMsgIdPin, validateMsgIds, validateWireMsgIds, wirePinGroups } from "../msgid-pin.js";
import { featureEnabled } from "../rollout.js";
import { pluginAgentHeader, reconcilePluginFoldCallIds } from "../plugin.js";
import { computeReasoningBlankConfig, effectiveTokenCount, imageReserveFor, runNudgeDecision } from "../server.js";
import { buildDecisionPrompt, buildDirectiveText, consumeFallback, ladderMode, resolveDecisionRange } from "../nudge-decide.js";
import { reconcileFoldCoverage, noteSystemPromptFingerprint, resolveFoldReconcileMode } from "../fold-reconcile.js";
import { maybeSnapshotView } from "./snapshot-render.js";
import { storedMessagesFor, storedRowLookupFor } from "../fold-decomposition-lookup.js";
import { withBreakerRescueSuffix } from "../stream.js";
import { coveredRealHistoryIds, markDirty, type Session, type PendingRetrieval } from "../session.js";
import { getStore } from "../persist.js";
import { buildAck, EnvelopeRejectError, ENV_ACK_HEADER } from "./envelope.js";
import { ABSORB_TOOL_NAME, buildAbsorbSystemPrompt, buildAcpTagsOnlyPrompt, buildCompressSystemPrompt, withFirstSightDrain, withMarkerIntegrityNote, withMcpDialectNote, withSummaryBudgetNote, withProjectAttribution } from "../compress-tool.js";
import { absorbToolName } from "../absorb.js";
import { buildBlockOpsSystemPrompt } from "acp-kernel";
import { ccrEnabled, ccrLoopConfig, imageRescaleToolArmed, retrieveToolName } from "../store.js";
import { rulesEnabled } from "../rules-feature.js";
import { conversationPromptSections, externalSummaryEnabled, messageTimestampSections } from "../external-summary-surface.js";
import { detectGenerationBoundary, GENERATION_BOUNDARY_NOTE } from "../generation-boundary.js";
import { reconcileSystemAnchor } from "../system-anchor.js";
import { logRawStripCounts, markerArtifactCount, stripRawStage } from "../marker/engine.js";
import { egressPlaneGateOn } from "../knobs.js";
import { clampOutgoingOutput, countSystemAndToolsTokens, dshLedgerFloorTokens } from "./budget.js";
import { currentCalibrationFactor } from "../util.js";
import type { WireProtocol } from "../util.js";
import { resolveKnownOutputCeiling } from "../server.js";
import { isStrictReasoningEcho, modelIdOf } from "../strict-echo.js";
import { estimateCoreMessages } from "../preflight.js";
import { effectiveAbsorbBlock, effectiveBlockOpsEnabled } from "./lane-config.js";
import { resolveLaneDecisions } from "./lane-decisions.js";
import { CONVERTERS } from "./lane-converters.js";
import { egressAuthorityArmed, resolveEgressAuthority, stampEgressRids, egressSwapConsume, type EgressAuthorityOutcome } from "./egress-lane-io.js";
import { isThreadsBody, ledgerPureAppend, THREADS_REANCHOR_KEY } from "./threads-lane.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { readThreadTail } from "./thread-tracking.js";
import { tryAssembleIncrView, readLastAnchorRid, IncrementalResendError, type IncrAssembledView } from "./egress-incremental.js";
import { clearEgressPending, findEgressPendingResend, type EgressPendingTurn } from "./egress-pending.js";
import { makeEgressDeferHandler, recordEgressLaneTurn, serveFromLedger, detectAndRebaseNativeCompaction, runCorePipeline } from "./core-pipeline.js";
import { EgressAuthorityRejectError, EgressInvariantFaultError, EgressStateCorruptError } from "../storage/egress-record.js";
import { withoutTurnSeparators } from "../turn-separator.js";
import type { Prepared } from "../server.js";
import type { CacheMarksOutcome, LaneArgs, LanePreparedExtra } from "./lane-runtime.js";

/** The single lane spine. `inbound` selects the wire->core conversion +
 *  conversation metadata; `outbound` selects the core->wire conversion +
 *  tools/budget/decision injection. Everything else is protocol-agnostic and
 *  runs once. handle.ts calls this once with inbound === outbound today. */
export async function runLane(inbound: WireProtocol, outbound: WireProtocol, a: LaneArgs): Promise<Prepared> {
    const inA = CONVERTERS[inbound];
    const outA = CONVERTERS[outbound];
    const { parsed: parsedIn, req, opts, core, config, prompts, surface, log, session, pluginMode, internalFallback, nativeWindow, model, stream, visibilityMarkers, upstreamOrigin, decide, isReprepare, incrHit } = a;
    const sessionId = session.id;
    let parsed = parsedIn as Record<string, unknown>;

    // #8970/#6525: read + strip the client msgid carriers before anything reaches upstream.
    const incomingMsgIds = parsed[MSG_IDS_BODY_FIELD];
    delete parsed[MSG_IDS_BODY_FIELD];
    delete parsed[MSG_SEQS_BODY_FIELD];

    // Title-gen detection is per-wire (budget field differs); defaults to max_tokens <= 200.
    const isTitleGen = inA.isTitleGen
        ? inA.isTitleGen(parsed)
        : (typeof parsed.max_tokens === "number" ? parsed.max_tokens : 8192) <= 200;

    const zedLane = req.headers["x-bili-zed-lane"] !== undefined;
    const shouldInject = opts.compress.injectTool && (outA.gateToolInjectOnTitleGen ?? true ? !isTitleGen : true) && !zedLane;
    const injectTools = shouldInject && !pluginMode;
    const laneDecisions = resolveLaneDecisions({ protocol: inbound, pluginMode, pluginAgent: typeof session.metadata["pluginAgent"] === "string" ? session.metadata["pluginAgent"] as string : undefined, parsed, shouldInject, pluginHeaderPresent: pluginAgentHeader(req.headers) !== undefined });

    // The conversation field is inbound metadata — derive inbound conversation, count, tail key.
    const convField = inA.conversationField;
    const inboundConversation = (body: Record<string, unknown>): unknown[] => { const c = body[convField]; return Array.isArray(c) ? c : []; };
    let inboundMessageCount = (() => { const c = parsed[convField]; return Array.isArray(c) ? c.length : 1; })();
    const renderStrategy = inA.renderStrategy({ isCompactionTrigger: inA.compactionTrigger?.(parsed) ?? false });

    // #2798: strip echoed ACP panels / marker reports (shared, keyed by protocol).
    let markerCounts = stripRawStage(parsed, inbound);
    logRawStripCounts(markerCounts, log, sessionId);
    const egressTailKey = JSON.stringify(parsed[convField] ?? null);
    if (!isReprepare && findEgressPendingResend(sessionId, egressTailKey)) {
        throw new EnvelopeRejectError(sessionId, "egress_resend_in_flight", "an identical request is already in flight (res not done) — deferred booking (#8970) rejects the resend; wait for the response or reconnect");
    }
    let preparedEgressHandle: EgressPendingTurn | undefined;
    let egressPendingMaxRid: number | undefined;
    ++session.stats.requests;

    let clientSystem = "";
    let sysNotes: string[] = [];
    let outboundSystem: string | undefined;
    let processedMessages: CoreMessage[] = [];
    let originalMessages: CoreMessage[] = [];
    let judgeBaseline: readonly CoreMessage[] | undefined;
    let nudge: NudgeDecision | undefined;
    let nudgeOutcome: Prepared["nudgeOutcome"];
    let nudgeStampsBefore: Prepared["nudgeStampsBefore"];
    let contents: unknown[] = inboundConversation(parsed);
    let egressRecordOk = false;
    let egressArmed = false;
    let toolsOut: unknown = parsed.tools;
    let nudgeText: string | undefined;
    let sysParts: string[] = [];
    let laneState: unknown;
    let cacheMarks: CacheMarksOutcome | undefined;

    let snapFlush: { ok: boolean; epoch: number | undefined } | undefined;
    // [#9214] anthropic Threads relay rendering. A threads-continue carries only
    // the turn's delta; the ledger (egress_flow) is the full history. We assemble
    // base+delta so the kernel sees the whole view and the record leg is a pure
    // append, then tell upstream whether this turn CONTINUES the thread (pure
    // append → send only the delta) or RE-ANCHORS it (fold/edit/bootstrap → send
    // the whole view as a fresh create). threadsBaseLen/threadsDelta are set in
    // the authority seam; threadsOutbound is decided after the record leg.
    const threadsMode = isThreadsBody(parsedIn);
    let threadsBaseLen = -1;
    let threadsDelta: BiliMessage[] | null = null;
    let threadsOutbound: { thread: { type: "create" } | { type: "continue"; previous_message_id: string }; core: BiliMessage[] | null } | undefined;
    try {
        // #8966 egress-plane incremental-resend arm (rid-anchored).
        let incrView: IncrAssembledView | undefined;
        if (incrHit !== undefined) {
            incrView = tryAssembleIncrView({ incrHit, isReprepare, internalFallback, st: getStore().egressOpLogStore(), sessionId, log, lastAnchorRid: readLastAnchorRid(sessionId) });
            if (incrView === undefined) {
                parsed = JSON.parse(await incrHit.body.fullText()) as Record<string, unknown>;
                markerCounts = stripRawStage(parsed, inbound);
                contents = inboundConversation(parsed);
            } else {
                inboundMessageCount = incrView.seedCount + incrView.tailCount;
                parsed = { ...parsed, [convField]: incrView.tailArray } as Record<string, unknown>;
                contents = inboundConversation(parsed);
            }
        }
        // —— INPUT CONVERSION: wire -> core (inbound adapter) ——
        const coreOut = incrView !== undefined
            ? { msgs: incrView.core, systemText: incrView.systemText }
            : inA.toCore(parsed, { egressPlaneOn: egressPlaneGateOn() });
        let msgs = coreOut.msgs;
        clientSystem = coreOut.systemText;
        // protocol-specific state (responses carries its projection here); the
        // other lanes leave it undefined.
        laneState = (coreOut as { laneState?: unknown }).laneState;
        if (opts.stableSystemAnchor && !pluginMode && !isTitleGen) {
            const outcome = reconcileSystemAnchor(session, inbound, clientSystem, sessionId, log);
            sysNotes = outcome.notes;
            clientSystem = outcome.outbound;
        }
        originalMessages = msgs;
        // #6525/#4491/#8804: msgid pin — egress-off plugin lanes only (shared).
        if (!egressPlaneGateOn() && pluginMode && incomingMsgIds !== undefined && featureEnabled("pluginLaneServerHistory")) {
            const wireG = (() => { const g = wirePinGroups(msgs); return g !== null && g.split ? g : null; })();
            const wireHit = wireG !== null && Array.isArray(incomingMsgIds) && incomingMsgIds.length === wireG.size;
            const v = wireHit ? validateWireMsgIds(incomingMsgIds, wireG!, true) : validateMsgIds(incomingMsgIds, msgs.length, true);
            if (v.ok) {
                msgs = wireHit ? applyWireMsgIdPin(msgs, wireG!, v.ids) : applyMsgIdPin(msgs, v.ids);
                originalMessages = msgs;
            } else {
                log("warn", "[" + sessionId + "] [msgid] " + inbound + "-wire pin rejected (" + v.reason + ") — falling back to content-derived ids (#4491/#6525)");
            }
        }
        // #8312 PRE-KERNEL AUTHORITY SEAM: resolve + swap BEFORE the kernel pass.
        let egressAuth: EgressAuthorityOutcome | null = null;
        let egressSwapApplied = false;
        let egTailFrom = -1;
        if (!isTitleGen && egressPlaneGateOn()) {
            egressArmed = egressAuthorityArmed({ sideRequest: isTitleGen, internalFallback });
            const st = getStore().egressOpLogStore();
            if (st) {
                egressAuth = resolveEgressAuthority({ session, st, sessionId, core: msgs, log, armed: egressArmed });
                if (threadsMode && incrView === undefined) {
                    // [#9214] threads relay: a continue carries only the turn's delta;
                    // the ledger is the full history. Assemble the base ahead of the
                    // delta so the kernel's view is whole and the record leg sees a pure
                    // append. Bootstrap (the create itself) has no base — the client's
                    // full history is the source, exactly once. The incrView guard keeps
                    // this off the ACP incremental-resend path (which already assembles a
                    // full view — prepending the ledger base again would duplicate it).
                    if (!egressAuth.bootstrapping && egressAuth.base.length > 0) {
                        const baseCore = rebuildCoreFromLog(egressAuth.base);
                        if (baseCore === null) {
                            // rule 0: a corrupt ledger on a continue turn must fail loud.
                            // Falling through to CREATE + delta-only would silently
                            // truncate the client's entire upstream thread history.
                            throw new EgressStateCorruptError(sessionId, "threads relay: ledger base is unrebuildable on a continue turn — refusing a delta-only create that would truncate the upstream thread");
                        }
                        if (baseCore.length > 0) {
                            threadsDelta = msgs as BiliMessage[];
                            msgs = [...baseCore, ...msgs];
                            originalMessages = msgs;
                            threadsBaseLen = baseCore.length;
                            // [#9214] Route the kernel through the INCREMENTAL pass (#9160):
                            // the ledger seed (base) is authoritative bytes the kernel must not
                            // reprocess; the decision nodes judge on the whole view (ledgerView =
                            // base+delta) while the transform nodes run on the fresh delta only.
                            // The kernel then OUTPUTS the tail, so the record leg appends just the
                            // delta — recording the whole view here would re-write the base's rids
                            // and trip the full-duplicate guard (egress is incremental by default).
                            egressSwapApplied = true;
                            egTailFrom = baseCore.length;
                        }
                    }
                    // [#9214] M2: a continue with no assembled base would render a
                    // delta-only CREATE that orphans the client's entire upstream
                    // thread — the client believes a thread exists, the ledger does
                    // not (lost, egress/reset, or the plane enabled mid-session).
                    // The assembly's unrebuildable-base refusal above guards the
                    // CORRUPT case; this guards the EMPTY case. Fail loud (rule 0).
                    // A legitimate bootstrap is a client CREATE, never a continue.
                    if ((parsedIn as { thread?: { type?: string } }).thread?.type === "continue" && threadsBaseLen < 0) {
                        throw new EgressStateCorruptError(sessionId, "threads relay: client continue against a ledger with no base — refusing a delta-only create that would truncate the upstream thread (ledger lost? egress/reset called? egress plane enabled mid-session?)");
                    }
                } else if (egressArmed && egressAuth.swappedCore !== null) {
                    const swap = egressSwapConsume({ swappedCore: egressAuth.swappedCore, tailFrom: egressAuth.tailFrom, incrActive: incrView !== undefined, incrSeedCount: incrView?.seedCount ?? -1, msgs });
                    if (swap.consumed) { msgs = swap.msgs; originalMessages = msgs; egressSwapApplied = true; egTailFrom = swap.egTailFrom; }
                }
            }
        }
        // #3756 snapshot render + #7439 live rid stamp.
        let renderMsgs = maybeSnapshotView(session, msgs, { sessionId, pluginMode, log });
        renderMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, renderMsgs, undefined, { incrementalResend: incrView !== undefined });
        judgeBaseline = renderMsgs !== msgs ? renderMsgs : undefined;
        const knownRefsBefore = new Set(Object.keys(session.state.messageRefs.byRaw));
        const { tokens: tokenCount, source: tokenCountSource } = effectiveTokenCount(session, renderMsgs, imageReserveFor(session, inA.imageReserveWire, parsed, opts, upstreamOrigin));
        const activeBefore = new Set(session.state.blocks.filter((b) => b.active).map((b) => b.blockId));
        const absorbBlock = effectiveAbsorbBlock(pluginMode, config, opts.compress.absorb);
        const egMode = session.metadata["egressAuthority"] === true;
        const isCompactionTrigger = inA.compactionTrigger?.(parsed) ?? false;
        const absorbActive = absorbBlock?.enabled === true && shouldInject && !isCompactionTrigger && !egMode;
        const blockOpsActive = effectiveBlockOpsEnabled(pluginMode, config, opts.compress.blockOps) && shouldInject && !isCompactionTrigger;
        const rulesActive = rulesEnabled(config) && shouldInject && !isCompactionTrigger && !egMode;
        const loopConfig = ccrLoopConfig(session, { ...config, absorb: absorbActive ? absorbBlock : undefined, egressPlaneOn: egressPlaneGateOn() });
        const { dshRebased } = detectAndRebaseNativeCompaction({ session, msgs, knownRefsBefore: undefined, log, sessionId, titleGen: isTitleGen, compactsClientSide: laneDecisions.profile.compactsClientSide, checkCodex: false, codexHost: false });
        if (pluginMode && !isTitleGen && !isCompactionTrigger) reconcilePluginFoldCallIds(session, msgs);
        const foldMode = resolveFoldReconcileMode(process.env, opts.compress.reconcile);
        const reconcileOutcome = reconcileFoldCoverage(session, msgs, { mode: foldMode, sessionId, log, markerStripped: markerArtifactCount(markerCounts), inboundMessageCount, storedMessages: foldMode === "off" ? undefined : storedMessagesFor(session, sessionId, msgs), storedRowLookup: foldMode === "off" ? undefined : storedRowLookupFor(sessionId) });
        if (!isTitleGen) noteSystemPromptFingerprint(session, clientSystem, { sessionId, log });
        const foldCoveredBefore = session.stats.pendingFoldUsage === true ? coveredRealHistoryIds(session.state.blocks) : null;
        const kopts = inA.kernelOptions?.({ dshRebased, isCompactionTrigger, model, resolvedModel: a.resolvedModel, parsed, reasoning: a.reasoning, renderMsgs, session, upstreamOrigin, isTitleGen });
        // #9176 reasoning blanking — protocol-agnostic (config-gated kernel twin of host #651).
        const reasoningBlank = a.reasoning ? computeReasoningBlankConfig(renderMsgs, a.reasoning, isStrictReasoningEcho(session, upstreamOrigin, modelIdOf(parsed))) : undefined;
        // #9176: stash the resolved config on the session so the fold booking
        // (plugin.ts) can enable reasoning-blank AT COMPRESS time — reclamation
        // rides the fold, not the per-turn pass (runCorePipeline no longer takes it).
        session.metadata.reasoningBlank = reasoningBlank;
        // #9174: protocol-agnostic middle — the kernel pass.
        const pipeline = await runCorePipeline({
            session, log, sessionId, core, config, loopConfig,
            renderMsgs, egTailFrom, egressArmed, egressSwapApplied,
            msgs, originalMessages, tokenCount, tokenCountSource, renderStrategy,
            knownRefsBefore, activeBefore, reconcileOutcome, foldCoveredBefore,
            laneDecisions, injectNudge: opts.compress.injectNudge, injectTool: opts.compress.injectTool,
            decide, modelForDiag: kopts?.modelForDiag ?? model, pluginMode,
            compactForm: kopts?.compactForm, compactionTrigger: kopts?.compactionTrigger,
            detectRewrite: kopts?.detectRewrite ?? { shouldRun: true, dshWitness: false },
            retrievals: kopts?.retrievals,
            foldWarnSuppressed: kopts?.foldWarnSuppressed ?? isTitleGen,
        });
        const { turn, egressMessages, egIncremental, willInjectNudge, emergencyPressureHeld } = pipeline;
        nudge = pipeline.nudge;
        processedMessages = pipeline.processedMessages;
        snapFlush = pipeline.snapFlush;
        nudgeStampsBefore = pipeline.nudgeStampsBefore;
        // #1637/#6861: cache-control marks — protocol-specific (anthropic only).
        // Computed against the FULL stamped inbound view (renderMsgs): the
        // sidecar harvest needs the client's per-message cacheControl, which
        // neither the incremental kernel output (only the fresh tail) nor the
        // ledger-served view carries; the pinned-mark live-id set needs the
        // full history too. The served view shares these stamped ids, so the
        // id-keyed mark map applies to whatever toWire renders (master computed
        // marks on the full kernel output — same shape, same ids).
        // Kernel-pass failures never reach here: the body forwards unchanged.
        cacheMarks = outA.computeCacheMarks?.({ core: renderMsgs, parsed, session, pluginMode });

        // System assembly — protocol-agnostic shared sysParts spine.
        sysParts = [];
        if (clientSystem) sysParts.push(clientSystem);
        let acpStandingPushed = false;
        if (laneDecisions.compressSurfaceOn) { sysParts.push(withProjectAttribution(withMcpDialectNote(withMarkerIntegrityNote(withSummaryBudgetNote(buildCompressSystemPrompt(prompts, messageTimestampSections(conversationPromptSections(surface?.promptSections, externalSummaryEnabled(config)))), externalSummaryEnabled(config)), visibilityMarkers), laneDecisions.mcpDialect, blockOpsActive))); acpStandingPushed = true; }
        else if (!isTitleGen && renderStrategy !== "none") {
            const tagsOnly = buildAcpTagsOnlyPrompt(outA.dialect, prompts, messageTimestampSections(surface?.promptSections));
            if (tagsOnly) { sysParts.push(tagsOnly); acpStandingPushed = true; }
        }
        if (acpStandingPushed && detectGenerationBoundary(session, processedMessages, log)) sysParts.push(GENERATION_BOUNDARY_NOTE);
        if (absorbActive) sysParts.push(buildAbsorbSystemPrompt(absorbToolName(loopConfig)));
        if (blockOpsActive) sysParts.push(buildBlockOpsSystemPrompt(outA.dialect));
        outboundSystem = sysParts.join("\n\n");

        // #8312 POST-KERNEL RECORD + SERVE-FROM-LOG. #9174 ruling: ④write → ⑤read → ③render.
        let recorded: ReturnType<typeof recordEgressLaneTurn> = null;
        if (!isTitleGen && egressPlaneGateOn()) {
            const st = getStore().egressOpLogStore();
            if (st) {
                recorded = recordEgressLaneTurn({ st, sessionId, session, log, egressAuth, egressArmed, egressSwapApplied, incrementalResend: incrView !== undefined || threadsBaseLen >= 0, conversation: withoutTurnSeparators(egressMessages), systemText: outboundSystem ?? clientSystem, deferTo: makeEgressDeferHandler({ sessionId, egressTailKey, isReprepare, setPending: (handle, maxRid) => { preparedEgressHandle = handle; egressPendingMaxRid = maxRid; } }) });
                egressRecordOk = recorded !== null;
            }
        }
        const serveSource = serveFromLedger(recorded, egressSwapApplied, egressArmed);
        if (egIncremental && serveSource !== null) processedMessages = serveSource;
        const serveCore = (serveSource ?? egressMessages) as BiliMessage[];

        // [#9214] threads relay: CONTINUE (pure append → send only this turn's
        // delta, upstream keeps the thread) vs CREATE (fold / content edit /
        // bootstrap → re-anchor with the whole view). The ledger is the authority:
        // the pre-turn base must still be the exact head of the post-turn view, and
        // upstream must have a live tail to continue from. CONSERVATIVE DEFAULT: any
        // doubt (no base, no record, base not the exact head, no live tail) → CREATE,
        // which re-anchors upstream to bili's whole ledger and is always safe.
        // [#9214] fold guard: an out-of-band compress fold (plugin.ts writer) is already
        // absorbed into `base` by the time we read it, so ledgerPureAppend would read TRUE
        // over a folded base and CONTINUE a stale upstream thread (permanent divergence).
        // The fold writer stamps THREADS_REANCHOR_KEY in session_ext (it runs mid-turn and
        // never reaches save()); a pending flag forces CREATE (the re-anchor delivers the
        // folded view to upstream) and is cleared here.
        //
        // Gated on egressAuth !== null: when the egress plane is OFF (or no store) there is
        // no ledger to re-anchor to — leave threadsOutbound undefined so toWire's `...src`
        // keeps the client's own thread field (verbatim passthrough, the base behavior).
        // Emitting CREATE + delta-only there would truncate the client's upstream thread.
        if (threadsMode && egressAuth !== null && incrView === undefined) {
            const tailRef = readThreadTail(session)?.tail;
            const baseView = egressAuth.base;
            const foldPending = getStore()?.getSessionExt(sessionId, THREADS_REANCHOR_KEY) === true;
            const reAnchor = threadsBaseLen < 0 || recorded === null || !ledgerPureAppend(baseView, recorded) || tailRef === undefined || foldPending;
            if (reAnchor) {
                threadsOutbound = { thread: { type: "create" }, core: null };
                if (foldPending) {
                    // [#9214] M1: do NOT clear the re-anchor flag here. This turn's
                    // ledger batch is deferred and only commits at res-done; clearing
                    // now would drop the guard if the forward fails, and the retry
                    // would CONTINUE a stale upstream thread (silent divergence).
                    // Carry the intent on the pending handle — save()/finalizeStream
                    // clear it when the batch actually lands. A failed forward leaves
                    // the flag set, so the retry re-CREATEs (self-healing). Fallback:
                    // no handle (turn not recorded) → clear now (prior behavior).
                    if (preparedEgressHandle !== undefined) preparedEgressHandle.threadsReanchorClear = true;
                    else getStore()?.setSessionExt(sessionId, THREADS_REANCHOR_KEY, false);
                }
            } else {
                const tail = processedMessages.length > threadsBaseLen ? processedMessages.slice(threadsBaseLen) : threadsDelta;
                threadsOutbound = { thread: { type: "continue", previous_message_id: tailRef }, core: (tail ?? []) as BiliMessage[] };
            }
        }

        // Tools — outbound-protocol-specific construction.
        if (injectTools) {
            toolsOut = outA.buildTools({ tools: parsed.tools, session, absorbBlock: absorbBlock as { toolName?: string } | undefined, absorbActive, rulesActive, ccrOn: ccrEnabled(session), imageRescaleArmed: imageRescaleToolArmed(session), blockOpsActive, toolPrompts: surface?.toolPrompts, externalOn: externalSummaryEnabled(config) });
        }

        // Nudge — protocol-agnostic decision; the outbound adapter places the text.
        if (willInjectNudge && turn.nudge) {
            const useDecide = decide !== undefined && turn.nudge.tier === 1 && turn.nudge.breakdown.emergencyOverride !== 1;
            const render = () => {
                const rendered = renderNudgeText(turn.nudge!, prompts, surface?.nudgeSections, outbound);
                if (!rendered.text) return undefined;
                const drained = withFirstSightDrain(rendered.text, turn.nudge!.reason, externalSummaryEnabled(config));
                return withBreakerRescueSuffix(session, withMarkerIntegrityNote(drained, visibilityMarkers));
            };
            if (useDecide && ladderMode(session.metadata) === "fallback") {
                consumeFallback(session.metadata);
                try { const t = render(); if (t !== undefined) { nudgeText = t; nudgeOutcome = "injected"; } else nudgeOutcome = "skipped"; }
                catch (err) { log("warn", "[" + sessionId + "] [acp-nudge] renderNudgeText failed (" + outbound + ") — nudge injection skipped: " + (err instanceof Error ? err.message : String(err))); nudgeOutcome = "skipped"; }
            } else if (useDecide) {
                const ranges = turn.nudge.compressibleRanges ?? [];
                const sideBody = outA.buildDecideSideBody?.({ parsed, core: serveCore, tools: toolsOut, systemText: outboundSystem ?? clientSystem, promptText: buildDecisionPrompt(ranges), maxTokens: decide!.maxTokens });
                const outcome = sideBody !== undefined ? await runNudgeDecision({ req, opts, protocol: outbound, sideBody, session, log }) : { kind: "failed" as const, detail: "no decide side-body" };
                if (outcome.kind === "yes") {
                    const span = resolveDecisionRange(outcome, ranges);
                    if (span) {
                        const drained = withFirstSightDrain(buildDirectiveText(span.startRef, span.endRef, outcome.topic), turn.nudge.reason, externalSummaryEnabled(config));
                        nudgeText = withBreakerRescueSuffix(session, withMarkerIntegrityNote(drained, visibilityMarkers));
                        nudgeOutcome = "injected";
                    } else { nudgeOutcome = "skipped"; log("info", "[" + sessionId + "] [acp-decide] yes but no live range left to target — skipping injection"); }
                } else { nudgeOutcome = "vetoed"; log("info", "[" + sessionId + "] [acp-decide] tier-1 nudge arm not injected (" + (outcome.kind === "failed" ? "decision failed: " + outcome.detail : "model declined") + ") — nothing sent this round"); }
            } else {
                try { const t = render(); if (t !== undefined) { nudgeText = t; nudgeOutcome = "injected"; } else nudgeOutcome = "skipped"; }
                catch (err) { log("warn", "[" + sessionId + "] [acp-nudge] renderNudgeText failed (" + outbound + ") — nudge injection skipped: " + (err instanceof Error ? err.message : String(err))); nudgeOutcome = "skipped"; }
            }
        } else if (emergencyPressureHeld) {
            nudgeOutcome = "gated";
        }
    } catch (err) {
        if (preparedEgressHandle !== undefined) { clearEgressPending(preparedEgressHandle); preparedEgressHandle = undefined; }
        if (err instanceof EnvelopeRejectError) throw err;
        if (err instanceof EgressAuthorityRejectError) throw err;
        if (err instanceof IncrementalResendError) throw err;
        if (err instanceof EgressStateCorruptError) throw err;
        if (err instanceof EgressInvariantFaultError) throw err;
        if (egressPlaneGateOn()) throw err;
        log("warn", "[" + sessionId + "] kernel transform failed, forwarding unchanged: " + String(err));
        if (incrHit !== undefined && contents.length === 0) {
            const reb = JSON.parse(await incrHit.body.fullText()) as Record<string, unknown>;
            stripRawStage(reb, inbound);
            contents = inboundConversation(reb);
        }
        processedMessages = [];
    }

    // —— OUTPUT CONVERSION: core (+ system/tools/nudge) -> complete wire body (outbound adapter) ——
    const threadsCore = threadsOutbound?.core ?? ((processedMessages.length > 0 ? processedMessages : originalMessages) as BiliMessage[]);
    const rebuilt = outA.toWire({ core: threadsCore as BiliMessage[], systemNotes: sysNotes, cacheMarks, nudgeText, model, clientSystem, systemParts: sysParts, tools: toolsOut as unknown[] | undefined, parsed, session, stream, opts, config, upstreamOrigin, log, laneState });
    delete (rebuilt as Record<string, unknown>).prompt_cache_key;
    if (threadsOutbound) (rebuilt as Record<string, unknown>).thread = threadsOutbound.thread;
    if (outA.clampPath) {
        const path = outA.clampPath(parsed);
        if (path !== undefined) {
            clampOutgoingOutput(rebuilt, path, { systemText: outboundSystem ?? clientSystem, tools: toolsOut, processedMessages, lastInputTokens: session.stats.lastInputTokens, lastInputTokensSource: session.stats.lastInputTokensSource, nativeWindow, headroomWindow: config.modelContextLimit, imageTokens: imageReserveFor(session, outA.imageReserveWire, rebuilt, opts, a.billingUpstream ?? upstreamOrigin), kFactor: currentCalibrationFactor(session.stats, session.metadata?.lastModel), kOrigin: session.stats.calibratedEstimateOrigin, origin: a.billingUpstream ?? upstreamOrigin, ledgerFloorTokens: dshLedgerFloorTokens(session.metadata), knownOutputCeiling: resolveKnownOutputCeiling(req.headers, parsed, opts.routes, a.billingUpstream ?? upstreamOrigin, opts.sessionHeader, modelIdOf(parsed)) }, sessionId, log, (c) => { session.stats.lastOutputClamp = { ...c, at: Date.now() }; });
        }
    }
    if (!isTitleGen && outboundSystem !== undefined) {
        session.metadata.systemPromptTokens = countSystemAndToolsTokens(outboundSystem, toolsOut);
    }
    if (!isTitleGen) {
        session.stats.lastLocalTextEstimate = estimateCoreMessages(processedMessages.length > 0 ? processedMessages : originalMessages)
            + countSystemAndToolsTokens(outboundSystem ?? "", toolsOut)
            + imageReserveFor(session, outA.imageReserveWire, rebuilt, opts, a.billingUpstream ?? upstreamOrigin);
        if (upstreamOrigin) session.stats.lastLocalTextEstimateOrigin = upstreamOrigin;
    }
    getStore().ingestRowsNow(session);
    if (!snapFlush || !snapFlush.ok || (session.revisionEpoch ?? 0) !== snapFlush.epoch) markDirty(session);
    if (nudgeOutcome === "injected") recordNudgeInject(session, nudge);
    let responseHeaders: Record<string, string> | undefined;
    if (egressArmed && egressRecordOk) {
        const ack = buildAck(sessionId, egressPendingMaxRid);
        if (ack !== undefined) responseHeaders = { [ENV_ACK_HEADER]: ack };
    }
    const extra: LanePreparedExtra = { sessionId, processedMessages, originalMessages, judgeBaseline, stream, compressInjected: injectTools, pluginMode, laneDecisions, systemNotes: sysNotes, renderStrategy, clientSystem, model, parsed, attachedRetrievals: undefined, attachedRetrievalNoteIds: undefined, reasoningBlank: undefined, cacheMarks };
    return {
        body: JSON.stringify(rebuilt),
        parsedBody: rebuilt,
        session,
 processedMessages,
        originalMessages,
        judgeBaseline,
        protocol: outbound,
        egressPendingHandle: preparedEgressHandle,
        responseExtraHeaders: responseHeaders,
        stream,
        compressInjected: injectTools,
        pluginMode,
        // [#9214] live threads-relay flag: handle.ts uses it to skip preflight
        // compression on threads turns (the relay owns the context; a preflight
        // fold would be an out-of-band retire the fold guard must catch).
        threadsLane: threadsMode,
        mcpDialectNote: laneDecisions.mcpDialect,
        nudge,
        nudgeOutcome,
        nudgeStampsBefore: nudgeOutcome === "injected" ? nudgeStampsBefore : undefined,
        prompts,
        surface,
        ...outA.buildPreparedExtra(extra),
    } as Prepared;
}
