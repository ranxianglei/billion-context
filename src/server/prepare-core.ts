import type { CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts } from "acp-kernel";
import { buildBlockOpsSystemPrompt, renderNudgeText, viableRanges } from "acp-kernel";
import { ClusterCounter, deriveCanonicalMessageId, imageMediaFingerprint, type BiliMessage } from "acp-kernel/wire";
import { absorbToolName, applyAbsorbView, storeEffectiveAbsorb } from "../absorb.js";
import { storeEffectiveBlockOps } from "../acp-block-ops.js";
import { excludeDeadRefRanges } from "../acp-status.js";
import { buildAbsorbSystemPrompt, buildAcpTagsOnlyPrompt, buildCompressSystemPrompt, withFirstSightDrain, withMarkerIntegrityNote, withProjectAttribution, withSummaryBudgetNote, withMcpDialectNote } from "../compress-tool.js";
import type { ProxyOptions } from "../config.js";
import { recordNudgeObservation } from "../context-analysis.js";
import { durableMessageToolPaths, withDurableProtection } from "../durable-message-guards.js";
import { filterDeadRanges } from "../dead-ranges.js";
import { autoFoldEngaged, autoFoldFloor, conversationPromptSections, externalSummaryEnabled, growthFoldingArmed, messageTimestampSections } from "../external-summary-surface.js";
import { noteSystemPromptFingerprint, reconcileFoldCoverage, resolveFoldReconcileMode } from "../fold-reconcile.js";
import { storedMessagesFor, storedRowLookupFor } from "../fold-decomposition-lookup.js";
import { detectGenerationBoundary, GENERATION_BOUNDARY_NOTE } from "../generation-boundary.js";
import { egressPlaneGateOn, renderNone as knobRenderNone } from "../knobs.js";
import { emitNudgeInjected, nudgeDebugMeta } from "../nudge-debug.js";
import { getStore, SessionStore } from "../persist.js";
import { reconcilePluginFoldCallIds } from "../plugin.js";
import { estimateCoreMessages, estimateCoreMessagesUpper } from "../preflight.js";
import { rulesEnabled, storeEffectiveRules } from "../rules-feature.js";
import { diagNudge, diagTagSummary, deriveTitle, effectiveTokenCount, isAutoInjectedNotification, reapOrphansLogged, stripKernelSummaries } from "../server.js";
import {
    absorbAbortedTurnGrowth,
    applyCompactionArchive,
    coveredRealHistoryIds,
    detectUnannouncedHistoryRewrite,
    foldCoverage,
    markCompactionBoundary,
    markDirty,
    nudgeStampsOf,
    REWRITE_MIN_INCOMING_TOTAL,
    restoreNudgeStamps,
    snapshotMessages,
    storeEffectiveConfig,
    type Session,
} from "../session.js";
import { nudgeSuppressed } from "../session-self-heal.js";
import { isSubagentPrompt } from "../session-title.js";
import { ccrLoopConfig, contentStoreOf, adoptContentStore } from "../store.js";
import { breakerRescueGrant, compressBreakerArmed, withBreakerRescueSuffix } from "../stream.js";
import { attachSubagentSessions } from "../subagent-sessions.js";
import { yieldToEventLoop } from "../yield-loop.js";
import { countSystemAndToolsTokens, emergencyNudgeArmed, emergencyNudgeForConfig } from "./budget.js";
import { buildEgressIdentityInput, egressAuthorityArmed, egressBlockLedgerFor, resolveEgressAuthority, stampEgressRids } from "./egress-lane-io.js";
import { nudgeOn, resolveLaneDecisions, surfaceOffDetail } from "./lane-decisions.js";

type LaneDecisions = ReturnType<typeof resolveLaneDecisions>;
import { effectiveAbsorbBlock, effectiveBlockOpsEnabled } from "./prepare-responses.js";
import { maybeSnapshotView } from "./snapshot-render.js";
import { recordEgressTurn, EgressIdentityFaultError } from "../storage/egress-record.js";
import type { EgressViewRow } from "../storage/egress-state.js";
import { noteOutboundContextEstimates } from "../cache-ledger.js";
import { recordConflict } from "../conflict-watch.js";

export type PluginMessage = Pick<
    BiliMessage,
    | "id"
    | "role"
    | "contentType"
    | "text"
    | "toolName"
    | "toolCallId"
    | "thinkingTokens"
    | "summaryOfBlockId"
    | "ledgerSeq"
    | "ts"
    | "wireIndex"
    | "imagePart"
    | "imageMediaType"
    | "imageBase64"
    | "toolIsError"
>;

export function toPluginMessage(msg: BiliMessage): PluginMessage {
    const out: PluginMessage = {
        id: msg.id,
        role: msg.role,
        contentType: msg.contentType,
    };
    if (msg.text !== undefined) out.text = msg.text;
    if (msg.toolName !== undefined) out.toolName = msg.toolName;
    if (msg.toolCallId !== undefined) out.toolCallId = msg.toolCallId;
    if (msg.thinkingTokens !== undefined) out.thinkingTokens = msg.thinkingTokens;
    if (msg.summaryOfBlockId !== undefined) out.summaryOfBlockId = msg.summaryOfBlockId;
    if (msg.ledgerSeq !== undefined) out.ledgerSeq = msg.ledgerSeq;
    if (msg.ts !== undefined) out.ts = msg.ts;
    if (msg.wireIndex !== undefined) out.wireIndex = msg.wireIndex;
    if (msg.imagePart === true) out.imagePart = true;
    if (msg.imageMediaType !== undefined) out.imageMediaType = msg.imageMediaType;
    if (msg.imageBase64 !== undefined) out.imageBase64 = msg.imageBase64;
    if (msg.toolIsError !== undefined) out.toolIsError = msg.toolIsError;
    return out;
}

interface BuildAcpSystemAppendInput {
    session: Session;
    config: Config;
    prompts: Prompts;
    surface?: PackSurface;
    laneDecisions: LaneDecisions;
    processedMessages: CoreMessage[];
    isTitleGen: boolean;
    visibilityMarkers: boolean;
    absorbActive: boolean;
    absorbTool: string;
    blockOpsActive: boolean;
    log: (level: string, msg: string) => void;
}

export function buildAcpSystemAppend(input: BuildAcpSystemAppendInput): string[] {
    const {
        session,
        config,
        prompts,
        surface,
        laneDecisions,
        processedMessages,
        isTitleGen,
        visibilityMarkers,
        absorbActive,
        absorbTool,
        blockOpsActive,
        log,
    } = input;
    const parts: string[] = [];
    let acpStandingPushed = false;
    if (laneDecisions.compressSurfaceOn) {
        parts.push(
            withProjectAttribution(
                withMcpDialectNote(
                    withMarkerIntegrityNote(
                        withSummaryBudgetNote(
                            buildCompressSystemPrompt(
                                prompts,
                                messageTimestampSections(conversationPromptSections(surface?.promptSections, externalSummaryEnabled(config))),
                            ),
                            externalSummaryEnabled(config),
                        ),
                        visibilityMarkers,
                    ),
                    laneDecisions.mcpDialect,
                    blockOpsActive,
                ),
            ),
        );
        acpStandingPushed = true;
    } else if (!isTitleGen && !knobRenderNone()) {
        const tagsOnly = buildAcpTagsOnlyPrompt("function", prompts, messageTimestampSections(surface?.promptSections));
        if (tagsOnly) {
            parts.push(tagsOnly);
            acpStandingPushed = true;
        }
    }
    if (acpStandingPushed && detectGenerationBoundary(session, processedMessages, log)) {
        parts.push(GENERATION_BOUNDARY_NOTE);
    }
    if (absorbActive) parts.push(buildAbsorbSystemPrompt(absorbTool));
    if (blockOpsActive) parts.push(buildBlockOpsSystemPrompt("function"));
    return parts;
}

interface PrepareCoreTurnInput {
    session: Session;
    sessionId: string;
    core: CompressionCore;
    config: Config;
    prompts: Prompts;
    surface?: PackSurface;
    opts: ProxyOptions;
    model: string;
    systemText: string;
    messages: BiliMessage[];
    pluginMode: boolean;
    pluginAgent?: string;
    upstreamOrigin?: string;
    renderStrategy: "none" | "text-only" | "text-plus-tool-result";
    visibilityMarkers: boolean;
    laneDecisions: LaneDecisions;
    hasClientMsgIds: boolean;
    log: (level: string, msg: string) => void;
}

interface PrepareCoreTurnResult {
    processedMessages: BiliMessage[];
    originalMessages: BiliMessage[];
    systemAppend?: string;
    nudge?: { text: string; severity?: "soft" | "medium" | "hard" | "emergency" };
    nudgeDecision?: NudgeDecision;
    estimatedTokens: number;
    contextLimit: number;
    activeBlocks: number;
    turnSeq: number;
}

function estimateInlineImageTokens(msgs: readonly BiliMessage[]): number {
    let total = 0;
    for (const m of msgs) {
        if (m.imagePart === true && typeof m.imageBase64 === "string" && m.imageBase64.length > 0) {
            total += Math.max(256, Math.min(4096, Math.ceil((m.imageBase64.length * 0.75) / 750)));
        }
    }
    return total;
}

export function normalizeIncomingCoreIds(messages: BiliMessage[]): { msgs: BiliMessage[]; hasClientMsgIds: boolean } {
    const cluster = new ClusterCounter();
    let hasAllHostIds = messages.length > 0;
    const normalized: BiliMessage[] = messages.map((m) => {
        const rawId = typeof m.id === "string" ? m.id.trim() : "";
        if (rawId.length > 0) {
            return m;
        }
        hasAllHostIds = false;
        const mediaFingerprint = m.imagePart === true && typeof m.imageBase64 === "string" && m.imageBase64.length > 0
            ? imageMediaFingerprint(m.imageBase64)
            : undefined;
        const baseId = deriveCanonicalMessageId(
            m.role,
            m.contentType,
            m.text ?? "",
            { toolName: m.toolName, mediaFingerprint },
        );
        const derivedId = cluster.next(baseId);
        return { ...m, id: derivedId };
    });
    return { msgs: normalized, hasClientMsgIds: hasAllHostIds };
}

export async function prepareCoreTurn(input: PrepareCoreTurnInput): Promise<PrepareCoreTurnResult> {
    const {
        session,
        sessionId,
        core,
        config,
        prompts,
        surface,
        opts,
        model,
        systemText,
        pluginMode,
        upstreamOrigin,
        renderStrategy,
        visibilityMarkers,
        laneDecisions,
        hasClientMsgIds,
        log,
    } = input;

    const turnSeq = ++session.stats.requests;
    storeEffectiveConfig(session, config);
    const durableClassifier = input.pluginAgent ? durableMessageToolPaths[input.pluginAgent] : undefined;
    const effectiveConfig = durableClassifier !== undefined ? withDurableProtection(config, durableClassifier) : config;
    if (model) session.metadata.lastModel = model;

    let msgs = input.messages;
    let originalMessages: BiliMessage[] = msgs;

    let egressBaseRows: EgressViewRow[] | null = null;
    let egressBaseSeq = 0;
    let egressSwapApplied = false;
    let egressBootstrap = false;
    const egressArmed =
        hasClientMsgIds
        && (egressAuthorityArmed({ pluginMode, pinned: true, sideRequest: false })
            || (pluginMode && egressPlaneGateOn() && session.metadata["egressAuthority"] === true));

    if (egressArmed) {
        const st = getStore().egressOpLogStore();
        if (st) {
            const auth = resolveEgressAuthority({ session, st, sessionId, core: msgs, log, armed: true });
            egressBaseRows = auth.base;
            egressBaseSeq = auth.baseSeq;
            egressBootstrap = auth.bootstrapping;
            if (auth.swappedCore !== null) {
                const incomingWireIndices = msgs.map((m) => m.wireIndex);
                msgs = auth.swappedCore.map((swappedMsg, idx) =>
                    incomingWireIndices[idx] !== undefined && swappedMsg.wireIndex !== incomingWireIndices[idx]
                        ? { ...swappedMsg, wireIndex: incomingWireIndices[idx] }
                        : swappedMsg,
                );
                originalMessages = msgs;
                egressSwapApplied = true;
            }
        }
    }

    let renderMsgs = maybeSnapshotView(session, msgs, { sessionId, pluginMode, log });
    renderMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, renderMsgs, undefined);

    const knownRefsBefore = new Set(Object.keys(session.state.messageRefs.byRaw));
    const imageTokens = estimateInlineImageTokens(renderMsgs);
    const { tokens: tokenCount, source: tokenCountSource } = effectiveTokenCount(session, renderMsgs, imageTokens);

    const activeBefore = new Set(session.state.blocks.filter((b) => b.active).map((b) => b.blockId));
    const absorbBlock = effectiveAbsorbBlock(pluginMode, effectiveConfig, opts.compress.absorb);
    const absorbActive = absorbBlock?.enabled === true;
    const blockOpsActive = effectiveBlockOpsEnabled(pluginMode, effectiveConfig, opts.compress.blockOps);
    const loopConfig = ccrLoopConfig(session, { ...effectiveConfig, absorb: absorbActive ? absorbBlock : undefined });

    if (pluginMode) reconcilePluginFoldCallIds(session, msgs);
    const foldMode = resolveFoldReconcileMode(process.env, opts.compress.reconcile);
    const reconcileOutcome = reconcileFoldCoverage(session, msgs, {
        mode: foldMode,
        sessionId,
        log,
        markerStripped: 0,
        inboundMessageCount: msgs.length,
        storedMessages: foldMode === "off" ? undefined : storedMessagesFor(session, sessionId, msgs),
        storedRowLookup: foldMode === "off" ? undefined : storedRowLookupFor(sessionId),
    });
    noteSystemPromptFingerprint(session, systemText, { sessionId, log });

    const foldCoveredBefore = session.stats.pendingFoldUsage === true
        ? coveredRealHistoryIds(session.state.blocks)
        : null;

    await yieldToEventLoop();
    absorbAbortedTurnGrowth(session, tokenCount);
    const nudgeStampsBefore = nudgeStampsOf(session);
    const turn = core.processTurn({
        messages: renderMsgs,
        state: session.state,
        config: loopConfig,
        tokenCount,
        tokenCountSource,
        renderTags: renderStrategy,
        contentStore: contentStoreOf(session),
    });
    session.state = turn.state;
    const nudgeHeldAfterReject = session.transient?.nudgeHeldAfterReject === true;
    if (nudgeHeldAfterReject) restoreNudgeStamps(session, nudgeStampsBefore);
    adoptContentStore(session, turn.contentStore);

    snapshotMessages(session, originalMessages);
    session.lastMessagesFolded = false;
    await SessionStore.flushOrSkip(session);
    await yieldToEventLoop();

    session.stats.compressCreditTokens = 0;
    if (foldCoveredBefore !== null && msgs.length >= REWRITE_MIN_INCOMING_TOTAL) {
        const gap = foldCoverage(foldCoveredBefore, msgs.map((m) => m.id));
        if (gap) {
            log("warn", `[${sessionId}] [acp-drift] fold coverage mismatch: ${gap.matched}/${gap.expected} covered message id(s) present in resent history`);
        }
    }

    storeEffectiveAbsorb(session, loopConfig);
    storeEffectiveBlockOps(session, loopConfig);
    storeEffectiveRules(session, config);
    turn.messages = applyAbsorbView(turn.messages, session.state, loopConfig, tokenCount);
    turn.messages = attachSubagentSessions(turn.messages, session);

    if (turn.nudge) {
        turn.nudge.compressibleRanges = filterDeadRanges(
            session,
            excludeDeadRefRanges(viableRanges(turn.nudge.compressibleRanges), session.state.deadRefs),
        );
    }

    session.stats.contextTokens = tokenCount;
    session.stats.contextTokensSource = tokenCountSource;
    if (!session.meta.title || isAutoInjectedNotification(session.meta.title) || isSubagentPrompt(session.meta.title)) {
        const derived = deriveTitle(msgs);
        if (derived) session.meta.title = derived;
    }

    if (egressArmed && session.meta.title) {
        try {
            const st = getStore().egressOpLogStore();
            st?.ensureEgressIdentity?.(buildEgressIdentityInput(session));
        } catch (err) {
            log("warn", `[${sessionId}] egress: turn-1 title re-upsert failed: ${String((err as { message?: unknown })?.message ?? err).slice(0, 200)}`);
        }
    }

    log("info", diagTagSummary(turn.messages, sessionId, renderStrategy));

    const nudgeEmergency = turn.nudge === undefined || turn.nudge.shouldInject
        ? false
        : emergencyNudgeArmed(
            session,
            turn.nudge,
            loopConfig.compress.minCompressRange,
            tokenCount,
            loopConfig.nudge.growthFloor,
            loopConfig.nudge.maxContextLimitPct,
        );
    const modelWantsIt = turn.nudge !== undefined && (turn.nudge.shouldInject || nudgeEmergency);
    const willInjectNudge = !nudgeHeldAfterReject && nudgeOn({
        injectNudge: opts.compress.injectNudge,
        hasNudgePlan: !!turn.nudge,
        compressSurfaceOn: laneDecisions.compressSurfaceOn,
        compactionTrigger: false,
        suppressionBypassed: !nudgeSuppressed(session),
        breakerArmed: compressBreakerArmed(session),
        breakerRescue: breakerRescueGrant(session, modelWantsIt),
        autoFoldEngaged: autoFoldEngaged(loopConfig, session),
        growthFoldingArmed: growthFoldingArmed(loopConfig, undefined, autoFoldFloor(session)),
        modelWantsIt,
    });

    const caLine = recordNudgeObservation(
        sessionId,
        turn,
        tokenCount,
        config.modelContextLimit,
        willInjectNudge,
        false,
        surfaceOffDetail(laneDecisions, opts.compress.injectTool),
    );
    if (caLine) log("info", caLine);
    log("info", diagNudge(turn, sessionId, tokenCount, config.modelContextLimit, model, willInjectNudge, false, surfaceOffDetail(laneDecisions, opts.compress.injectTool)));

    const processedMessages = stripKernelSummaries(turn.messages as BiliMessage[], turn.state);

    const rewrite = detectUnannouncedHistoryRewrite(session, knownRefsBefore, msgs.map((m) => m.id), reconcileOutcome);
    if (rewrite.churnExplained) {
        recordConflict(session, "id-churn-adoption", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming carry pre-turn refs of ${rewrite.knownBefore} known; fold-reconcile re-anchored every covered id`);
    } else if (rewrite.detected) {
        recordConflict(session, "unannounced-rewrite", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming carry pre-turn refs of ${rewrite.knownBefore} known`);
        markCompactionBoundary(session);
    }

    applyCompactionArchive(session, activeBefore, new Set(msgs.map((m) => m.id)), log);
    reapOrphansLogged(session, msgs, log, sessionId);

    const sysAppendParts = buildAcpSystemAppend({
        session,
        config,
        prompts,
        surface,
        laneDecisions,
        processedMessages,
        isTitleGen: false,
        visibilityMarkers,
        absorbActive,
        absorbTool: absorbToolName(loopConfig),
        blockOpsActive,
        log,
    });
    const systemAppend = sysAppendParts.length > 0 ? sysAppendParts.join("\n\n") : undefined;
    const outboundSystem = [systemText, ...sysAppendParts].filter((s) => s.length > 0).join("\n\n");

    if (egressPlaneGateOn() && !(egressArmed && !egressSwapApplied && !egressBootstrap)) {
        const st = getStore().egressOpLogStore();
        if (st) {
            try {
                recordEgressTurn({
                    store: st,
                    sessionId,
                    prev: egressBaseRows ?? undefined,
                    baseSeq: egressBaseSeq,
                    conversation: processedMessages.length > 0 ? processedMessages : originalMessages,
                    systemText: outboundSystem,
                    nowMs: Date.now(),
                    blockLedger: egressBlockLedgerFor(session),
                    armed: egressArmed,
                    reanchor: false,
                    capabilityDeclared: hasClientMsgIds,
                });
            } catch (err) {
                if (err instanceof EgressIdentityFaultError) {
                    log("warn", `[${sessionId}] plugin-prepare egress record skipped (identity): ${err.message}`);
                } else {
                    log("warn", `[${sessionId}] plugin-prepare egress record failed (best-effort): ${String(err)}`);
                }
            }
        }
    }

    let nudgeOut: { text: string; severity?: "soft" | "medium" | "hard" | "emergency" } | undefined;
    if (willInjectNudge && turn.nudge) {
        try {
            const rendered = renderNudgeText(turn.nudge, prompts, surface?.nudgeSections, "openai");
            if (rendered.text) {
                const text = withBreakerRescueSuffix(
                    session,
                    withMarkerIntegrityNote(
                        withSummaryBudgetNote(
                            withFirstSightDrain(rendered.text, turn.nudge.reason, externalSummaryEnabled(config)),
                            externalSummaryEnabled(config),
                        ),
                        visibilityMarkers,
                    ),
                );
                const severity: "soft" | "medium" | "hard" | "emergency" =
                    turn.nudge.breakdown.emergencyOverride === 1 || nudgeEmergency
                        ? "emergency"
                        : (turn.nudge.tier ?? 1) >= 2
                            ? "hard"
                            : "soft";
                nudgeOut = { text, severity };
                const nudgeMeta = nudgeDebugMeta(
                    turn.nudge,
                    processedMessages.map((m) => ({ role: m.role, content: m.text ?? "" })),
                );
                emitNudgeInjected({
                    sessionId,
                    protocol: "plugin-direct",
                    kind: "advisory",
                    text,
                    ts: Date.now(),
                    ...nudgeMeta,
                });
            }
        } catch {
            nudgeOut = undefined;
        }
    }

    const sysTokens = countSystemAndToolsTokens(outboundSystem, undefined);
    session.metadata.systemPromptTokens = sysTokens;
    const outImgTokens = estimateInlineImageTokens(processedMessages);
    const upperBound = estimateCoreMessagesUpper(processedMessages.length > 0 ? processedMessages : originalMessages) + sysTokens + outImgTokens;
    const textEst = estimateCoreMessages(processedMessages.length > 0 ? processedMessages : originalMessages) + sysTokens + outImgTokens;
    noteOutboundContextEstimates(session, {
        upperBound,
        scaledText: textEst,
        imageTokens: outImgTokens,
        calibrated: false,
    });
    session.stats.lastLocalTextEstimate = textEst;
    if (upstreamOrigin) session.stats.lastLocalTextEstimateOrigin = upstreamOrigin;

    markDirty(session);

    return {
        processedMessages,
        originalMessages,
        systemAppend,
        nudge: nudgeOut,
        nudgeDecision: turn.nudge,
        estimatedTokens: textEst,
        contextLimit: config.modelContextLimit,
        activeBlocks: session.state.blocks.filter((b) => b.active).length,
        turnSeq,
    };
}
