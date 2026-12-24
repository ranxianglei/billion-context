import http from "node:http";
import type { CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts } from "acp-kernel";
import type { CompressReasoningConfig } from "../reasoning-drop.js";
import { renderNudgeText } from "acp-kernel";
import { recordNudgeInject } from "../cache-ledger.js";
import type { BiliMessage } from "acp-kernel/wire";
import type { ProxyOptions } from "../config.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD, applyMsgIdPin, applyWireMsgIdPin, validateMsgIds, validateWireMsgIds, wirePinGroups } from "../msgid-pin.js";
import { featureEnabled } from "../rollout.js";
import { pluginAgentHeader, reconcilePluginFoldCallIds } from "../plugin.js";
import { effectiveTokenCount, imageReserveFor, runNudgeDecision } from "../server.js";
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
import { logRawStripCounts, markerArtifactCount } from "../marker/engine.js";
import { egressPlaneGateOn } from "../knobs.js";
import { countSystemAndToolsTokens } from "./budget.js";
import { estimateCoreMessages } from "../preflight.js";
import { effectiveAbsorbBlock, effectiveBlockOpsEnabled } from "./prepare-responses.js";
import { resolveLaneDecisions } from "./lane-decisions.js";
import { egressAuthorityArmed, resolveEgressAuthority, stampEgressRids, egressSwapConsume, type EgressAuthorityOutcome } from "./egress-lane-io.js";
import { tryAssembleIncrView, readLastAnchorRid, IncrementalResendError, type IncrAssembledView } from "./egress-incremental.js";
import { clearEgressPending, findEgressPendingResend, type EgressPendingTurn } from "./egress-pending.js";
import { makeEgressDeferHandler, recordEgressLaneTurn, serveFromLedger, detectAndRebaseNativeCompaction, runCorePipeline } from "./core-pipeline.js";
import { EgressAuthorityRejectError, EgressInvariantFaultError, EgressStateCorruptError } from "../storage/egress-record.js";
import { withoutTurnSeparators } from "../turn-separator.js";
import type { Prepared } from "../server.js";
import type { DecideConfig } from "../nudge-decide.js";
import type { IncrProbeHit } from "./egress-incremental.js";
import type { WireLaneAdapter, LaneArgs, LanePreparedExtra, LaneCacheState } from "./lane-runtime.js";


/** The shared lane spine. `adapter` supplies the wire format; everything else
 *  is protocol-agnostic and runs once for all four lanes. Transcribed from the
 *  google lane's orchestration (the #9174 extraction); the four prepare-<wire>
 *  bodies collapse into thin adapters over this. */
export async function runLane(adapter: WireLaneAdapter, a: LaneArgs): Promise<Prepared> {
    const { parsed: parsedIn, opts, core, config, prompts, surface, log, session, pluginMode, internalFallback, nativeWindow, model, stream, visibilityMarkers, upstreamOrigin, req, decide, isReprepare, incrHit } = a;
    const sessionId = session.id;
    // #8970/#6525: read + strip the client's msgid carriers before anything can
    // reach the real upstream; pin behind the rollout gate (shared contract).
    let parsed = parsedIn as Record<string, unknown>;
    let incomingMsgIds = parsed[MSG_IDS_BODY_FIELD];
    let incomingMsgSeqs = parsed[MSG_SEQS_BODY_FIELD];
    delete parsed[MSG_IDS_BODY_FIELD];
    delete parsed[MSG_SEQS_BODY_FIELD];
    // Title-gen detection is per-wire and must precede the watermark preprocess
    // (openai's fastpath gates on !isTitleGen) and the inbound-count/contents reads.
    const genMax = (parsed as { generationConfig?: { maxOutputTokens?: number } }).generationConfig?.maxOutputTokens;
    const maxTokens = typeof genMax === "number" ? genMax : 8192;
    const isTitleGen = adapter.isTitleGen ? adapter.isTitleGen({ parsed }) : maxTokens <= 200;
    // openai/responses watermark fastpath (#5403/#8966): may materialize the
    // deferred body, override the inbound count, short-circuit, or throw
    // (DeltaReanchorError). Runs after the msgid strip + isTitleGen, before the
    // inbound-count/contents reads. The opaque state feeds responseHeaders.
    const prep = adapter.preprocess?.({ parsed, req, opts, session, pluginMode, upstreamOrigin, isTitleGen, bodyText: a.bodyText, bodyParseDeferred: a.bodyParseDeferred ?? false });
    if (prep !== undefined && prep.earlyReturn !== undefined) return prep.earlyReturn;
    const preState: unknown = prep?.state;
    if (prep !== undefined && prep.parsed !== undefined) parsed = prep.parsed as Record<string, unknown>;
    // anthropic's auto-mode classifier / Threads / global-scope passthroughs
    // short-circuit the whole spine. They run AFTER the msgid strip so the
    // byte-forwarded body never carries bili-namespaced fields (matching the
    // original prepare-anthropic ordering, where the strip precedes the
    // passthroughs), and rewriteInboundThreadContinue mutates the stripped body.
    const pre = adapter.preSpine?.(a);
    if (pre !== undefined) return pre;
    let inboundMessageCount = prep?.inboundMessageCount ?? adapter.inboundMessageCount(parsed);
    let clientSystem = "";
    let sysNotes: string[] = [];
    let outboundSystem: string | undefined;
    let systemOut: unknown = (parsed as { systemInstruction?: unknown }).systemInstruction ?? (parsed as { system?: unknown }).system;
    let processedMessages: CoreMessage[] = [];
    let originalMessages: CoreMessage[] = [];
    let judgeBaseline: readonly CoreMessage[] | undefined;
    let nudge: NudgeDecision | undefined;
    let nudgeOutcome: Prepared["nudgeOutcome"];
    let nudgeStampsBefore: Prepared["nudgeStampsBefore"];
    let contents: unknown = adapter.inboundConversation(parsed);
    // #8718: stamp the ack only when this turn's rows landed in the op-log.
    let egressRecordOk = false;
    // #8964: function-level so the ack (outside the try) can read it.
    let egressArmed = false;
    let toolsOut: unknown = parsed.tools;
    // #6785: the msgid-mode header rides alongside the egress ack (anthropic).
    let msgidModeHeaders: Record<string, string> | undefined;
    // #9176: the lane's prompt-cache marks (anthropic), threaded to coreToWire + stampSystem.
    let cacheState: LaneCacheState | undefined;
    // the retrieval-note ids attached to the outbound (retrievalNotes hook).
    let attachedRetrievalNoteIds: string[] | undefined;
    // the kernel's attached retrieval refs (anthropic Prepared extras).
    let attachedRetrievals: PendingRetrieval[] | undefined;
    // #3222: the reasoning-drop config computed on the rendered view (anthropic/openai/responses).
    let reasoningBlank: { enabled: boolean; threshold: number; tail: boolean } | undefined;

    const zedLane = req.headers["x-bili-zed-lane"] !== undefined;
    // google/openai gate tool injection on !isTitleGen; anthropic/responses do not (the tool
    // surface is independent of the title-gen check) — gateToolInjectOnTitleGen defaults true.
    const shouldInject = opts.compress.injectTool && (adapter.gateToolInjectOnTitleGen ?? true ? !isTitleGen : true) && !zedLane;
    const injectTools = shouldInject && !pluginMode;
    const laneDecisions = resolveLaneDecisions({ protocol: adapter.protocol, pluginMode, pluginAgent: typeof session.metadata["pluginAgent"] === "string" ? session.metadata["pluginAgent"] as string : undefined, parsed, shouldInject, pluginHeaderPresent: pluginAgentHeader(req.headers) !== undefined });
    const renderStrategy = adapter.renderStrategy();

    // #2798: strip echoed ACP panels / marker reports (wire-specific walk).
    let markerCounts = adapter.stripMarkers(parsed);
    logRawStripCounts(markerCounts, log, sessionId);
    // #8970: resend detection keys off the conversation tail AFTER strip.
    const egressTailKey = adapter.egressTailKey(parsed);
    if (!isReprepare && findEgressPendingResend(sessionId, egressTailKey)) {
        throw new EnvelopeRejectError(sessionId, "egress_resend_in_flight", "an identical request is already in flight (res not done) — deferred booking (#8970) rejects the resend; wait for the response or reconnect");
    }
    let preparedEgressHandle: EgressPendingTurn | undefined;
    let egressPendingMaxRid: number | undefined;
    ++session.stats.requests;

    let snapFlush: { ok: boolean; epoch: number | undefined } | undefined;
    try {
        // #8966 egress-plane incremental-resend arm (rid-anchored).
        let incrView: IncrAssembledView | undefined;
        if (incrHit !== undefined) {
            incrView = tryAssembleIncrView({ incrHit, isReprepare, internalFallback, st: getStore().egressOpLogStore(), sessionId, log, lastAnchorRid: readLastAnchorRid(sessionId) });
            if (incrView === undefined) {
                // The incremental path does not APPLY: re-decode the real body.
                parsed = JSON.parse(await incrHit.body.fullText()) as Record<string, unknown>;
                // F-B: re-strip the re-decoded full body.
                markerCounts = adapter.stripMarkers(parsed);
            } else {
                inboundMessageCount = incrView.seedCount + incrView.tailCount;
                // #8966: re-materialize the null-marker synth with the decoded tail.
                parsed = { ...parsed, contents: incrView.tailArray as unknown } as Record<string, unknown>;
            }
        }
        const coreOut = incrView !== undefined
            ? { msgs: incrView.core, systemText: incrView.systemText }
            : adapter.toCore(parsed, { egressPlaneOn: egressPlaneGateOn() });
        let msgs = coreOut.msgs;
        const systemText = coreOut.systemText;
        clientSystem = systemText;
        // Title-gen side-requests carry their own tiny system — don't reconcile.
        // Lanes with assembleSystem (anthropic/openai/responses) reconcile inside
        // their own system assembly (they rewrite the body's system field, not
        // just the clientSystem variable), so the shared anchor is skipped for them.
        if (opts.stableSystemAnchor && !pluginMode && !isTitleGen && !adapter.assembleSystem) {
            const outcome = reconcileSystemAnchor(session, adapter.protocol, systemText, sessionId, log);
            sysNotes = outcome.notes;
            clientSystem = outcome.outbound;
        }
        originalMessages = msgs;
        // #6525/#4491/#8804: msgid pin — egress-off plugin lanes only. The hook
        // (anthropic) owns its full gate order (pin + seq stamps + observation +
        // incremental fallback + mode header); the shared default is the google
        // inline pin.
        const pinR = adapter.msgidPin?.({ msgs, incomingMsgIds, incomingMsgSeqs, sessionId, session, log, pluginMode, egressPlaneOn: egressPlaneGateOn(), parsed });
        if (pinR !== undefined) {
            msgs = pinR.msgs;
            originalMessages = msgs;
            msgidModeHeaders = pinR.msgidModeHeaders;
        } else if (!egressPlaneGateOn()) {
            if (pluginMode && incomingMsgIds !== undefined) {
                if (featureEnabled("pluginLaneServerHistory")) {
                    const wireG = (() => { const g = wirePinGroups(msgs); return g !== null && g.split ? g : null; })();
                    const wireHit = wireG !== null && Array.isArray(incomingMsgIds) && incomingMsgIds.length === wireG.size;
                    const v = wireHit
                        ? validateWireMsgIds(incomingMsgIds, wireG!, true)
                        : validateMsgIds(incomingMsgIds, msgs.length, true);
                    if (v.ok) {
                        msgs = wireHit
                            ? applyWireMsgIdPin(msgs, wireG!, v.ids)
                            : applyMsgIdPin(msgs, v.ids);
                        originalMessages = msgs;
                    } else {
                        log("warn", `[${sessionId}] [msgid] ${adapter.protocol}-wire pin rejected (${v.reason}) — falling back to content-derived ids (#4491/#6525)`);
                    }
                } else {
                    log("info", `[${sessionId}] [msgid] ${adapter.protocol}-wire biliMsgIds present but pluginLaneServerHistory rollout is off for this install — field stripped, ids not pinned (#6525)`);
                }
            }
        }
        // #8312 PRE-KERNEL AUTHORITY SEAM: resolve + swap BEFORE the kernel pass.
        let egressAuth: EgressAuthorityOutcome | null = null;
        let egressSwapApplied = false;
        // #9160: index into the swapped core where the fresh tail begins.
        let egTailFrom = -1;
        if (!isTitleGen && egressPlaneGateOn()) {
            egressArmed = egressAuthorityArmed({ sideRequest: isTitleGen, internalFallback });
            // #7574: resolve runs on EVERY egress-on turn, armed or not.
            const st = getStore().egressOpLogStore();
            if (st) {
                egressAuth = resolveEgressAuthority({ session, st, sessionId, core: msgs, log, armed: egressArmed });
                if (egressArmed && egressAuth.swappedCore !== null) {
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
        // #3756 snapshot render + #7439 live rid stamp.
        let renderMsgs = maybeSnapshotView(session, msgs, { sessionId, pluginMode, log });
        renderMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, renderMsgs, undefined, { incrementalResend: incrView !== undefined });
        // #4241: the judged baseline is the rendered transcript when the lane replaced the view.
        judgeBaseline = renderMsgs !== msgs ? renderMsgs : undefined;
        // #1001: pre-turn snapshot — processTurn mints fresh refs.
        const knownRefsBefore = new Set(Object.keys(session.state.messageRefs.byRaw));
        const { tokens: tokenCount, source: tokenCountSource } = effectiveTokenCount(session, renderMsgs, imageReserveFor(session, adapter.imageReserveWire as "anthropic" | "openai" | "responses" | "google", parsed, opts, upstreamOrigin));
        const activeBefore = new Set(session.state.blocks.filter((b) => b.active).map((b) => b.blockId));
        const absorbBlock = effectiveAbsorbBlock(pluginMode, config, opts.compress.absorb);
        // #9151: egress-on sessions force absorb/rules OFF.
        const egMode = session.metadata["egressAuthority"] === true;
        const absorbActive = absorbBlock?.enabled === true && shouldInject && !egMode;
        // #5765: block-lifecycle tools — one switch, off by default.
        const blockOpsActive = effectiveBlockOpsEnabled(pluginMode, config, opts.compress.blockOps) && shouldInject;
        const rulesActive = rulesEnabled(config) && shouldInject && !egMode;
        const loopConfig = ccrLoopConfig(session, { ...config, absorb: absorbActive ? absorbBlock : undefined, egressPlaneOn: egressPlaneGateOn() });
        // Native-compaction detection (shared detectAndRebaseNativeCompaction, #9174).
        const { dshRebased } = detectAndRebaseNativeCompaction({
            session, msgs, knownRefsBefore: undefined, log, sessionId,
            titleGen: isTitleGen,
            compactsClientSide: laneDecisions.profile.compactsClientSide,
            checkCodex: false,
            codexHost: false,
        });
        // [#1921] re-anchor fold coverage; #8082 repair legacy plugin fold carriers.
        if (pluginMode && !isTitleGen) reconcilePluginFoldCallIds(session, msgs);
        const foldMode = resolveFoldReconcileMode(process.env, opts.compress.reconcile);
        const reconcileOutcome = reconcileFoldCoverage(session, msgs, { mode: foldMode, sessionId, log, markerStripped: markerArtifactCount(markerCounts), inboundMessageCount, storedMessages: foldMode === "off" ? undefined : storedMessagesFor(session, sessionId, msgs), storedRowLookup: foldMode === "off" ? undefined : storedRowLookupFor(sessionId) });
        // #1921: the fingerprint input is lane-specific (anthropic hashes the RAW
        // client system object, the rest hash the toCore systemText).
        const fpSystem = adapter.fingerprintSystem ? adapter.fingerprintSystem({ parsed, systemText, clientSystem }) : systemText;
        if (!isTitleGen) noteSystemPromptFingerprint(session, fpSystem, { sessionId, log });
        // #1195: pre-turn snapshot of the fold's covered ids.
        const foldCoveredBefore = session.stats.pendingFoldUsage === true
            ? coveredRealHistoryIds(session.state.blocks)
            : null;
        // #3222: reasoning-drop config on the rendered view, BEFORE the kernel pass
        // (anthropic/openai/responses; google has no reasoning blocks → undefined).
        reasoningBlank = adapter.computeReasoningBlank?.({ renderMsgs, reasoning: a.reasoning, session, upstreamOrigin, parsed });
        // the kernel-pass options that differ per wire (anthropic's witness + retrievals).
        const kopts = adapter.kernelOptions?.({ ...a, dshRebased });
        // #9174: protocol-agnostic middle — kernel pass + post-kernel orchestration.
        const pipeline = await runCorePipeline({
            session, log, sessionId, core, config, loopConfig,
            renderMsgs, egTailFrom, egressArmed, egressSwapApplied,
            msgs, originalMessages, tokenCount, tokenCountSource, renderStrategy,
            knownRefsBefore, activeBefore, reconcileOutcome, foldCoveredBefore,
            laneDecisions, injectNudge: opts.compress.injectNudge, injectTool: opts.compress.injectTool,
            decide, modelForDiag: kopts?.modelForDiag ?? model, pluginMode,
            reasoningBlank,
            detectRewrite: kopts?.detectRewrite ?? { shouldRun: true, dshWitness: false },
            retrievals: kopts?.retrievals,
            foldWarnSuppressed: kopts && "foldWarnSuppressed" in kopts ? kopts.foldWarnSuppressed : isTitleGen,
        });
        const { turn, egressMessages, egIncremental, willInjectNudge, emergencyPressureHeld } = pipeline;
        nudge = pipeline.nudge;
        processedMessages = pipeline.processedMessages;
        snapFlush = pipeline.snapFlush;
        nudgeStampsBefore = pipeline.nudgeStampsBefore;
        attachedRetrievals = pipeline.attachedRetrievals;
        // #7398: the pre-injection core is captured here; record runs after the
        // system is assembled so the recorded system row is the OUTBOUND system.
        const laneCoreForRecord = egressMessages;

        // #9176: the lane's prompt-cache marks (anthropic), computed on the
        // post-kernel view. Non-incremental arm; the incremental arm recomputes on
        // the served view below.
        if (adapter.cacheMarks && !egIncremental) {
            cacheState = adapter.cacheMarks.computeOn({ view: processedMessages, attachedRetrievals: pipeline.attachedRetrievals ?? [], session, parsed, pluginMode });
        }

        // System assembly: lanes with assembleSystem (anthropic/openai/responses)
        // own their whole system build (anchor reconciliation, injectSystem, the
        // body system field); the rest use the shared sysParts spine.
        let sysParts: string[] = [];
        if (adapter.assembleSystem) {
            const asm = adapter.assembleSystem({ clientSystem, prompts, surface, config, loopConfig, laneDecisions, renderStrategy, processedMessages, parsed, visibilityMarkers, isTitleGen, pluginMode, session, log, sessionId, upstreamOrigin, model, opts });
            systemOut = asm.systemOut;
            outboundSystem = asm.outboundSystem;
            sysParts = asm.sysParts ?? [];
            if (asm.sysNotes !== undefined) sysNotes = asm.sysNotes;
        } else {
            // ONLY the static compress prompt joins the client's system text — the
            // system is the prefix-cache anchor and must stay byte-stable across turns.
            if (clientSystem) sysParts.push(clientSystem);
            let acpStandingPushed = false;
            if (laneDecisions.compressSurfaceOn) { sysParts.push(withProjectAttribution(withMcpDialectNote(withMarkerIntegrityNote(withSummaryBudgetNote(buildCompressSystemPrompt(prompts, messageTimestampSections(conversationPromptSections(surface?.promptSections, externalSummaryEnabled(config)))), externalSummaryEnabled(config)), visibilityMarkers), laneDecisions.mcpDialect, blockOpsActive))); acpStandingPushed = true; }
            else if (!isTitleGen && renderStrategy !== "none") {
                // #1881: the NEVER-echo prohibition follows the rendered tags, not the tool switch.
                const tagsOnly = buildAcpTagsOnlyPrompt(adapter.dialect, prompts, messageTimestampSections(surface?.promptSections));
                if (tagsOnly) { sysParts.push(tagsOnly); acpStandingPushed = true; }
            }
            // #4305: standing generation-boundary note — rides the ACP standing block.
            if (acpStandingPushed && detectGenerationBoundary(session, processedMessages, log)) sysParts.push(GENERATION_BOUNDARY_NOTE);
            if (absorbActive) sysParts.push(buildAbsorbSystemPrompt(absorbToolName(loopConfig)));
            if (blockOpsActive) sysParts.push(buildBlockOpsSystemPrompt(adapter.dialect));
            outboundSystem = sysParts.join("\n\n");
            // Keep the client's original system object byte-identical when nothing was added.
            if (adapter.buildSystem) systemOut = adapter.buildSystem({ sysParts, clientSystem, parsed });
        }
        // #8312 POST-KERNEL RECORD + SERVE-FROM-LOG. #9174 ruling: ④write → ⑤read → ③render.
        let recorded: ReturnType<typeof recordEgressLaneTurn> = null;
        if (!isTitleGen && egressPlaneGateOn()) {
            const st = getStore().egressOpLogStore();
            if (st) {
                recorded = recordEgressLaneTurn({
                    st, sessionId, session, log,
                    egressAuth, egressArmed, egressSwapApplied,
                    incrementalResend: incrView !== undefined,
                    conversation: withoutTurnSeparators(laneCoreForRecord),
                    systemText: outboundSystem ?? clientSystem,
                    deferTo: makeEgressDeferHandler({ sessionId, egressTailKey, isReprepare, setPending: (handle, maxRid) => { preparedEgressHandle = handle; egressPendingMaxRid = maxRid; } }),
                });
                egressRecordOk = recorded !== null;
            }
        }
        // ⑤ read-table → ③ render the source of truth.
        const serveSource = serveFromLedger(recorded, egressSwapApplied, egressArmed);
        // #9176: on the incremental arm the served wire IS the ledger view, so the
        // cache marks are recomputed on the served view (anthropic).
        if (egIncremental && serveSource !== null) {
            if (adapter.cacheMarks) cacheState = adapter.cacheMarks.computeOn({ view: serveSource, attachedRetrievals: pipeline.attachedRetrievals ?? [], session, parsed, pluginMode });
            processedMessages = serveSource;
        }
        contents = adapter.coreToWire((serveSource ?? egressMessages) as BiliMessage[], { model, state: cacheState !== undefined ? { cacheMarks: cacheState.marks, clientCacheControls: cacheState.clientCacheControls } : undefined });
        // openai renders its system as a leading message rather than a body field.
        if (adapter.injectSystemIntoWire) contents = adapter.injectSystemIntoWire(contents, sysParts);
        if (injectTools) {
            toolsOut = adapter.injectTools({ tools: parsed.tools, specs: adapter.toolSpecs({ session, absorbBlock, absorbActive, rulesActive, ccrOn: ccrEnabled(session), imageRescaleArmed: imageRescaleToolArmed(session), blockOpsActive }), toolPrompts: surface?.toolPrompts, ccrOn: ccrEnabled(session), externalOn: externalSummaryEnabled(config) });
        }
        if (sysNotes.length > 0) {
            if (adapter.appendSystemNotes) contents = adapter.appendSystemNotes({ contents, sysNotes, model, servedFromLedger: serveSource !== null });
            else contents = adapter.appendNudge(contents, sysNotes.join("\n\n---\n\n"), model);
        }
        // the lane's cache-mark stamping of the body system field (anthropic).
        if (adapter.cacheMarks) systemOut = adapter.cacheMarks.stampSystem(systemOut, cacheState);
        if (willInjectNudge && turn.nudge) {
            // #2228: model-decided timing — gentle/over-limit T1 arms ask the model first.
            const useDecide = decide !== undefined && turn.nudge.tier === 1 && turn.nudge.breakdown.emergencyOverride !== 1;
            if (useDecide && ladderMode(session.metadata) === "fallback") {
                consumeFallback(session.metadata);
                try {
                    const rendered = renderNudgeText(turn.nudge, prompts, surface?.nudgeSections, adapter.protocol);
                    if (rendered.text) {
                        const drained = withFirstSightDrain(rendered.text, turn.nudge.reason, externalSummaryEnabled(config));
                        const wireText = withBreakerRescueSuffix(session, withMarkerIntegrityNote(adapter.nudgeBudgetNote ? adapter.nudgeBudgetNote({ text: drained, externalOn: externalSummaryEnabled(config) }) : drained, visibilityMarkers));
                        const preContents = contents;
                        contents = adapter.appendNudge(contents, wireText, model);
                        nudgeOutcome = "injected";
                        if (adapter.nudgePostInject) adapter.nudgePostInject({ kind: "fallback", text: wireText, nudge: turn.nudge, contents, preContents, sessionId });
                    } else {
                        nudgeOutcome = "skipped";
                    }
                } catch (err) {
                    // #9072-L2: a render throw is NOT a silent skip — loud like every other nudge outcome.
                    log("warn", `[${sessionId}] [acp-nudge] renderNudgeText failed (${adapter.protocol}) — nudge injection skipped: ${err instanceof Error ? err.message : String(err)}`);
                    nudgeOutcome = "skipped";
                }
            } else if (useDecide) {
                const ranges = turn.nudge.compressibleRanges ?? [];
                const sideBody = adapter.buildDecideSideBody({ parsed, contents, tools: toolsOut, system: systemOut, promptText: buildDecisionPrompt(ranges), maxTokens: decide!.maxTokens });
                const outcome = await runNudgeDecision({ req, opts, protocol: adapter.protocol, sideBody, session, log });
                if (outcome.kind === "yes") {
                    const span = resolveDecisionRange(outcome, ranges);
                    if (span) {
                        const drained = withFirstSightDrain(buildDirectiveText(span.startRef, span.endRef, outcome.topic), turn.nudge.reason, externalSummaryEnabled(config));
                        const wireText = withBreakerRescueSuffix(session, withMarkerIntegrityNote(adapter.nudgeBudgetNote ? adapter.nudgeBudgetNote({ text: drained, externalOn: externalSummaryEnabled(config) }) : drained, visibilityMarkers));
                        const preContents = contents;
                        contents = adapter.appendNudge(contents, wireText, model);
                        nudgeOutcome = "injected";
                        if (adapter.nudgePostInject) adapter.nudgePostInject({ kind: "decide", text: wireText, nudge: turn.nudge, contents, preContents, sessionId });
                    } else {
                        nudgeOutcome = "skipped";
                        log("info", `[${sessionId}] [acp-decide] yes but no live range left to target — skipping injection`);
                    }
                } else {
                    nudgeOutcome = "vetoed";
                    // #3004: arm-level delivery truth.
                    log("info", `[${sessionId}] [acp-decide] tier-1 nudge arm not injected (${outcome.kind === "failed" ? `decision failed: ${outcome.detail}` : "model declined"}) — nothing sent this round`);
                }
            } else {
                try {
                    const rendered = renderNudgeText(turn.nudge, prompts, surface?.nudgeSections, adapter.protocol);
                    if (rendered.text) {
                        const drained = withFirstSightDrain(rendered.text, turn.nudge.reason, externalSummaryEnabled(config));
                        const wireText = withBreakerRescueSuffix(session, withMarkerIntegrityNote(adapter.nudgeBudgetNote ? adapter.nudgeBudgetNote({ text: drained, externalOn: externalSummaryEnabled(config) }) : drained, visibilityMarkers));
                        const preContents = contents;
                        contents = adapter.appendNudge(contents, wireText, model);
                        nudgeOutcome = "injected";
                        if (adapter.nudgePostInject) adapter.nudgePostInject({ kind: "legacy", text: wireText, nudge: turn.nudge, contents, preContents, sessionId });
                    } else {
                        nudgeOutcome = "skipped";
                    }
                } catch (err) {
                    log("warn", `[${sessionId}] [acp-nudge] renderNudgeText failed (${adapter.protocol}) — nudge injection skipped: ${err instanceof Error ? err.message : String(err)}`);
                    nudgeOutcome = "skipped";
                }
            }
        } else if (emergencyPressureHeld) {
            nudgeOutcome = "gated";
        }

        // the lane's retrieval-note rendering (anthropic appends them as a user turn).
        if (adapter.retrievalNotes) {
            const rn = adapter.retrievalNotes({ contents, sessionId, session });
            contents = rn.contents;
            attachedRetrievalNoteIds = rn.attachedRetrievalNoteIds;
        }

    } catch (err) {
        // #8970 (review ISSUE-1): drop the deferred batch so the client's retry of
        // the same tail is not blocked by a zombie pending until restart.
        if (preparedEgressHandle !== undefined) { clearEgressPending(preparedEgressHandle); preparedEgressHandle = undefined; }
        // In-flight resend rejection (#8994): hard 400 with the fault marker.
        if (err instanceof EnvelopeRejectError) throw err;
        // Ruling 7439-5 (C3): an unreadable op-log on an armed turn is a HARD fail.
        if (err instanceof EgressAuthorityRejectError) throw err;
        // #8966: an ENGAGED incremental-resend assemble failure is a hard fail.
        if (err instanceof IncrementalResendError) throw err;
        // #9021 (rule 0): a corrupt ledger point is a server-side record regression.
        if (err instanceof EgressStateCorruptError) throw err;
        // #8098 / rule 0: a server-side egress invariant fault is a loud 500.
        if (err instanceof EgressInvariantFaultError) throw err;
        // 2026-12-22 (rule 0 — 兜底移除): in egress mode a kernel-transform failure
        // IS the failure — surface it loudly. NEVER forward the CLIENT's raw bytes.
        if (egressPlaneGateOn()) throw err;
        log("warn", `[${sessionId}] kernel transform failed, forwarding unchanged: ${String(err)}`);
        // #8966 F-C: an ENGAGED incremental turn never decoded the client body, so
        // contents stays empty; re-decode the client's real conversation.
        if (incrHit !== undefined && (contents as unknown[]).length === 0) {
            const reb = JSON.parse(await incrHit.body.fullText()) as Record<string, unknown>;
            adapter.stripMarkers(reb);
            contents = adapter.inboundConversation(reb);
        }
        processedMessages = [];
    }

    const rebuilt = adapter.buildBody({ parsed, contents, tools: toolsOut, system: systemOut, log, sessionId });
    // #9114: strip the proxy-injected session-id carrier the real upstream doesn't know.
    delete (rebuilt as Record<string, unknown>).prompt_cache_key;
    // Output-budget clamp is per-lane: anthropic never clamped its outgoing body; google
    // (generationConfig.maxOutputTokens), openai (max_tokens/max_completion_tokens) and
    // responses (max_output_tokens) do — each with its own budget field, system text, and
    // billing upstream. The adapter owns the call so the lane picks the right field/values.
    if (adapter.clampOutput) {
        adapter.clampOutput({ rebuilt: rebuilt as Record<string, unknown>, req, parsed, opts, config, session, systemText: outboundSystem ?? clientSystem, clientSystem, toolsOut, processedMessages, nativeWindow, upstreamOrigin, billingUpstream: a.billingUpstream, model, sessionId, log });
    }
    // #532 / #1933 F1 + #2407: billed-caliber stats (title-gen side requests skip).
    if (adapter.recordStats) {
        adapter.recordStats({ sessionId, processedMessages, originalMessages, systemOut, outboundSystem, toolsOut, rebuilt, opts, upstreamOrigin, isTitleGen, incomingMsgIds, session, model });
    } else {
        if (!isTitleGen && outboundSystem !== undefined) {
            session.metadata.systemPromptTokens = countSystemAndToolsTokens(outboundSystem, toolsOut);
        }
        if (!isTitleGen) {
            session.stats.lastLocalTextEstimate = estimateCoreMessages(processedMessages.length > 0 ? processedMessages : originalMessages)
                + countSystemAndToolsTokens(outboundSystem ?? "", toolsOut)
                + imageReserveFor(session, adapter.imageReserveWire as "anthropic" | "openai" | "responses" | "google", rebuilt, opts, upstreamOrigin);
            if (upstreamOrigin) session.stats.lastLocalTextEstimateOrigin = upstreamOrigin;
        }
    }
    // #3397 durability-before-render: rows durable NOW, before the model call.
    getStore().ingestRowsNow(session);
    // #5874 P2-final: re-arm the debounce only if the session mutated since the flush.
    if (!snapFlush || !snapFlush.ok || (session.revisionEpoch ?? 0) !== snapFlush.epoch) markDirty(session);
    if (nudgeOutcome === "injected") recordNudgeInject(session, nudge);
    // Plugin envelope ack (4-lane): the client anchors its NEXT turn on this ack.
    let responseHeaders: Record<string, string> | undefined = msgidModeHeaders;
    if (adapter.responseHeaders) {
        const rh = adapter.responseHeaders({ state: preState, sessionId });
        if (rh !== undefined) responseHeaders = rh;
    }
    if (egressArmed && egressRecordOk) {
        const ack = buildAck(sessionId, egressPendingMaxRid);
        if (ack !== undefined) responseHeaders = { ...(responseHeaders ?? {}), [ENV_ACK_HEADER]: ack };
    }
    const extra: LanePreparedExtra = { sessionId, processedMessages, originalMessages, judgeBaseline, stream, compressInjected: injectTools, pluginMode, mcpDialectNote: laneDecisions.mcpDialect, nudge, nudgeOutcome, nudgeStampsBefore, prompts, surface, systemNotes: sysNotes, renderStrategy, clientSystem, model, parsed, laneDecisions, attachedRetrievals, attachedRetrievalNoteIds, cacheMarks: cacheState?.marks, clientCacheControls: cacheState?.clientCacheControls, reasoningBlank, msgidModeHeaders };
    return {
        body: JSON.stringify(rebuilt),
        parsedBody: rebuilt,
        session,
        processedMessages,
        originalMessages,
        judgeBaseline,
        protocol: adapter.protocol,
        egressPendingHandle: preparedEgressHandle,
        responseExtraHeaders: responseHeaders,
        stream,
        compressInjected: injectTools,
        pluginMode,
        mcpDialectNote: laneDecisions.mcpDialect,
        nudge,
        nudgeOutcome,
        nudgeStampsBefore: nudgeOutcome === "injected" ? nudgeStampsBefore : undefined,
        prompts,
        surface,
        ...adapter.buildPreparedExtra(extra),
    } as Prepared;
}
