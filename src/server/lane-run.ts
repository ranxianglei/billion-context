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
import type { BiliMessage, OpenAIRequestBody } from "acp-kernel/wire";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD, applyMsgIdPin, applyWireMsgIdPin, validateMsgIds, validateWireMsgIds, wirePinGroups } from "../msgid-pin.js";
import { featureEnabled } from "../rollout.js";
import { pluginAgentHeader, reconcilePluginFoldCallIds } from "../plugin.js";
import { computeReasoningBlankConfig, effectiveTokenCount, imageReserveFor, runNudgeDecision } from "../server.js";
import { buildDecisionPrompt, buildDirectiveText, consumeFallback, ladderMode, resolveDecisionRange } from "../nudge-decide.js";
import { reconcileFoldCoverage, noteSystemPromptFingerprint, resolveFoldReconcileMode } from "../fold-reconcile.js";
import { maybeSnapshotView } from "./snapshot-render.js";
import { storedMessagesFor, storedRowLookupFor } from "../fold-decomposition-lookup.js";
import { withBreakerRescueSuffix } from "../stream.js";
import { coveredRealHistoryIds, markDirty, type Session } from "../session.js";
import { getStore } from "../persist.js";
import { buildAck, EnvelopeRejectError, ENV_ACK_HEADER } from "./envelope.js";
import { ABSORB_TOOL_NAME, buildAbsorbSystemPrompt, buildAcpTagsOnlyPrompt, buildCompressSystemPrompt, withFirstSightDrain, withMarkerIntegrityNote, withMcpDialectNote, withSummaryBudgetNote, withProjectAttribution } from "../compress-tool.js";
import { absorbToolName } from "../absorb.js";
import { buildBlockOpsSystemPrompt } from "acp-kernel";
import { imageRescaleToolArmed } from "../store.js";
import { rulesEnabled } from "../rules-feature.js";
import { conversationPromptSections, externalSummaryEnabled, messageTimestampSections } from "../external-summary-surface.js";
import { detectGenerationBoundary, GENERATION_BOUNDARY_NOTE } from "../generation-boundary.js";
import { logRawStripCounts, markerArtifactCount, stripRawStage, type RawStripCounts } from "../marker/engine.js";
import { egressPlaneGateOn } from "../knobs.js";
import { clampOutgoingOutput, countSystemAndToolsTokens, dshLedgerFloorTokens } from "./budget.js";
import { currentCalibrationFactor } from "../util.js";
import type { WireProtocol } from "../util.js";
import { resolveKnownOutputCeiling } from "../server.js";
import { isStrictReasoningEcho, modelIdOf } from "../strict-echo.js";
import { estimateCoreMessages } from "../preflight.js";
import { effectiveAbsorbBlock, effectiveBlockOpsEnabled } from "./lane-config.js";
import { resolveLaneDecisions } from "./lane-decisions.js";
import { CONVERTERS, materializeDeferredBody, resolvePromptCacheKey } from "./lane-converters.js";
import { DeltaReanchorError, evaluateDeltaResend, evaluateWatermarkFastpath, finalizeWatermarkTurn, type FastpathHit, type FastpathOutcome } from "./fastpath.js";
import { effectivePromptCacheRouting } from "../config.js";
import { conversationHeaderSource, resolveRelayAffinityPck } from "../session-id.js";
import { pckKeyAbated } from "../pck-probe.js";
import { egressAuthorityArmed, resolveEgressAuthority, stampEgressRids, egressSwapConsume, establishedSystemFor, type EgressAuthorityOutcome } from "./egress-lane-io.js";
import { tryAssembleIncrView, readLastAnchorRid, IncrementalResendError, type IncrAssembledView } from "./egress-incremental.js";
import { clearEgressPending, findEgressPendingResend, type EgressPendingTurn } from "./egress-pending.js";
import { resolveThreadsRelay, THREADS_REANCHOR_KEY } from "./threads-lane.js";
import { makeEgressDeferHandler, recordEgressLaneTurn, serveFromLedger, detectAndRebaseNativeCompaction, runCorePipeline } from "./core-pipeline.js";
import { EgressAuthorityRejectError, EgressInvariantFaultError, EgressStateCorruptError } from "../storage/egress-record.js";
import { readFlowSystem } from "../storage/egress-serve.js";
import { withoutTurnSeparators } from "../turn-separator.js";
import type { Prepared } from "../server.js";
import type { CacheMarksOutcome, LaneArgs, LanePreparedExtra } from "./lane-runtime.js";

// #9376: the two decisions of the system-head seam, extracted as pure
// functions so the contract is directly pinnable without a full lane run
// (tests/issue9376-system-head.test.ts). runLane is the only caller; the
// behavior is identical to the inline logic this replaced.
export function shouldBookSystemHead(input: {
    readonly clientProvidedSystem: boolean;
    readonly egressArmed: boolean;
    readonly establishedHead: boolean;
}): boolean {
    // A payload-declared system is always booked (the pre-#9376
    // client-provided clause). The ESTABLISH clause is armed-gated: an
    // internal/unarmed lane never puts a lane-local head into the session's
    // table when the table holds no head yet.
    return input.clientProvidedSystem || (input.egressArmed && !input.establishedHead);
}

export function resolveFlowSystemFromTable(input: {
    readonly fromTable: string | undefined;
    readonly systemToBook: string;
    readonly egressArmed: boolean;
    readonly assembledHead: string;
    readonly sessionId: string;
}): string {
    if (input.fromTable !== undefined) return input.fromTable;
    if (input.systemToBook.length > 0) {
        // The turn booked a head; the table MUST carry it (rid 0 is never
        // retired — fold/reanchor/reconcile all carry it positionally). A
        // missing row is an invariant fault, loud per rule 0 — never a
        // re-rendered dynamic head beside the ledger.
        throw new EgressInvariantFaultError(`egress-system: session ${input.sessionId} — this turn booked a system head but the flow table came back without one; refusing to re-render a dynamic head beside the ledger (#9376)`);
    }
    if (!input.egressArmed) return input.assembledHead;
    // Armed and nothing booked and no row: the table's truth is "no system".
    return "";
}

/** The single lane spine. `inbound` selects the wire->core conversion +
 *  conversation metadata; `outbound` selects the core->wire conversion +
 *  tools/budget/decision injection. Everything else is protocol-agnostic and
 *  runs once. handle.ts calls this once with inbound === outbound today. */
export async function runLane(inbound: WireProtocol, outbound: WireProtocol, a: LaneArgs): Promise<Prepared> {
    const inA = CONVERTERS[inbound];
    const outA = CONVERTERS[outbound];
    const { parsed: parsedIn, req, opts, core, config, prompts, surface, log, session, pluginMode, internalFallback, nativeWindow, model, stream, visibilityMarkers, upstreamOrigin, decide, isReprepare, incrHit, bodyText } = a;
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

    // #5403/#5418 watermark fastpath (rollout-gated; plugin lane only): a
    // verified hit ASSERTS the re-sent prefix is unchanged, so this turn skips
    // the full-body re-strip/re-convert below — the prefix view comes from the
    // seed stash minted on identical bytes last turn (#3642 deterministic ids),
    // while head + tail fragments and scalar fields are decoded from raw
    // slices. Every miss falls through to the legacy path byte-identically.
    // RESTORED: #9174 item-4 dropped the call sites from prepare-openai.ts;
    // the engine (fastpath.ts) never moved, the stamp just stopped being made.
    let wpHit: FastpathHit | undefined;
    let wpOutcome: FastpathOutcome | null = null;
    let wpFullText: string | undefined;
    let wpModel = "";
    let wpSeedSystemText = "";
    let wpTurnStrip: RawStripCounts | undefined;
    // #8994: pf/watermark is a legacy full-resend fastpath; under the egress plane
    // (eg mode) the res-tag incremental arm owns resend detection, so pf is forced OFF.
    if (inbound === "openai" && bodyText !== undefined && pluginMode && !isTitleGen && featureEnabled("pluginFullResendWatermark") && !egressPlaneGateOn()) {
        wpFullText = bodyText;
        wpModel = typeof parsed.model === "string" ? parsed.model : "";
        // Delta arm first: a delta claim is EXCLUSIVE — the body carries only
        // the tail slice, so the full-body lane cannot evaluate it at all. A
        // satisfiable claim yields the same FastpathHit the full lane would;
        // an unsatisfiable one throws the 400 re-anchor (handle.ts).
        const wpDelta = evaluateDeltaResend(parsed as OpenAIRequestBody, bodyText, req, session, { pluginMode, titleGen: isTitleGen, model: wpModel }, log);
        if (wpDelta !== null) {
            if ("reanchor" in wpDelta) throw new DeltaReanchorError(wpDelta.reanchor);
            wpOutcome = { hit: wpDelta.hit, measuredT: wpDelta.hit.totalT, decision: "delta-hit", creditedMiss: false, receivedTailIds: wpDelta.receivedTailIds };
            log("debug", `[${session.id}] fastpath ${wpOutcome.decision} T=${wpDelta.hit.totalT}`);
        } else {
            wpOutcome = evaluateWatermarkFastpath(bodyText, req, session, { pluginMode, titleGen: isTitleGen, model: wpModel }, log);
            log("debug", `[${session.id}] fastpath ${wpOutcome.hit ? "HIT" : wpOutcome.decision}${wpOutcome.creditedMiss ? "(credited)" : ""}${wpOutcome.measuredT !== undefined ? ` T=${wpOutcome.measuredT}` : ""}`);
        }
        // #7398 perf: on a hit the window view is all this turn decodes — the
        // full-body materialization is replaced by the raw-span window (no
        // prefix byte is ever decoded); every OTHER field stays as parsed.
        if (wpOutcome.hit !== null) {
            wpHit = wpOutcome.hit;
            parsed = materializeDeferredBody(parsed as OpenAIRequestBody, wpHit.fieldSpans.keys(), wpHit.windowMessages) as unknown as Record<string, unknown>;
            inboundMessageCount = wpHit.totalT;
        }
    }

    // #2798: strip echoed ACP panels / marker reports (shared, keyed by protocol).
    // On a watermark hit no walk runs this turn — the cached counts describe
    // the window's logical view, so report zero wall time for THIS turn (#6018).
    let markerCounts: RawStripCounts = wpHit !== undefined ? { ...wpHit.markerCounts, strippedMs: 0 } : stripRawStage(parsed, inbound);
    logRawStripCounts(markerCounts, log, sessionId);
    const egressTailKey = JSON.stringify(parsed[convField] ?? null);
    if (!isReprepare && findEgressPendingResend(sessionId, egressTailKey)) {
        throw new EnvelopeRejectError(sessionId, "egress_resend_in_flight", "an identical request is already in flight (res not done) — deferred booking (#8970) rejects the resend; wait for the response or reconnect");
    }
    let preparedEgressHandle: EgressPendingTurn | undefined;
    // #9214: threads relay outbound state. Set inside the try where incrView is
    // in scope; consumed by the toWire call after the try-catch (incrView itself
    // is try-block-scoped). threadsReanchor gates the fold-flag clear.
    let threadsToWire: { mode: "create" | "continue"; previousMessageId?: string; tailFrom?: number } | undefined;
    let threadsReanchor = false;
    let egressPendingMaxRid: number | undefined;
    ++session.stats.requests;

    let clientSystem = "";
    let flowSystem: string;
    let outboundSystem: string | undefined;
    let systemToBook = "";
    let recorded: ReturnType<typeof recordEgressLaneTurn> = null;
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
    // #6525/#4491/#8804: did the msgid pin reassign this turn's view? The
    // watermark snapshot choice (below) keys off it — a length check alone would
    // false-positive on an unpinned hit (msgs IS the view then).
    let msgidPinApplied = false;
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
        // #9214: threads relay — when the inbound assembled a threads-continue
        // view (eg mode only; the inbound detection is plane-gated), decide the
        // outbound thread field now (the fold-flag clear is deferred to the
        // res-done commit, after the pending handle exists).
        if (incrView?.threads !== undefined) {
            const relay = resolveThreadsRelay(session, parsed);
            if (relay !== undefined) {
                threadsToWire = { mode: relay.mode, previousMessageId: relay.previousMessageId, tailFrom: relay.mode === "continue" ? incrView.seedCount : undefined };
                threadsReanchor = relay.reanchored;
            }
        }
        // —— INPUT CONVERSION: wire -> core (inbound adapter) ——
        const coreOut = incrView !== undefined
            ? { msgs: incrView.core, systemText: incrView.systemText }
            // #5403: on a watermark hit the view IS the seed stash + this turn's
            // window (old prepare-openai.ts:357) — the windowed parsed body is
            // never converted; the stashed prefix cores are reused verbatim.
            : wpHit !== undefined ? { msgs: wpHit.view, systemText: wpHit.systemText }
            : inA.toCore(parsed, { egressPlaneOn: egressPlaneGateOn() });
        let msgs = coreOut.msgs;
        clientSystem = coreOut.systemText;
        // #5403: the watermark seed's system text + this turn's strip counts —
        // finalize stamps them when the fastpath ran (old prepare-openai.ts:368-371).
        wpSeedSystemText = clientSystem;
        wpTurnStrip = markerCounts;
        // #9275: did THIS turn's client carry a system? Captured before the
        // re-injection below so the write leg can tell a genuine omission (a
        // declare-once client relying on the ledger) from a client-supplied one.
        const clientProvidedSystem = clientSystem.length > 0;
        // #9275: on an omission turn, read the ledger's established RAW system
        // (the sys_in column) back into clientSystem so the downstream consumers
        // — token accounting, output clamp, decide-side body — and the system
        // assembly see the full head, not just the bili blocks. This is a READ of
        // the table's RAW column; the system ROW is NOT re-booked on omission
        // turns (write leg below) — the table already holds the established head.
        if (!clientProvidedSystem && !isTitleGen && egressPlaneGateOn()) clientSystem = establishedSystemFor(sessionId);
        // protocol-specific state (responses carries its projection here); the
        // other lanes leave it undefined.
        laneState = (coreOut as { laneState?: unknown }).laneState;
        originalMessages = msgs;
        // #6525/#4491/#8804: msgid pin — egress-off plugin lanes only (shared).
        if (!egressPlaneGateOn() && pluginMode && incomingMsgIds !== undefined && featureEnabled("pluginLaneServerHistory")) {
            const wireG = (() => { const g = wirePinGroups(msgs); return g !== null && g.split ? g : null; })();
            const wireHit = wireG !== null && Array.isArray(incomingMsgIds) && incomingMsgIds.length === wireG.size;
            const v = wireHit ? validateWireMsgIds(incomingMsgIds, wireG!, true) : validateMsgIds(incomingMsgIds, msgs.length, true);
            if (v.ok) {
                msgs = wireHit ? applyWireMsgIdPin(msgs, wireG!, v.ids) : applyMsgIdPin(msgs, v.ids);
                originalMessages = msgs;
                msgidPinApplied = true;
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
                if (egressArmed && egressAuth.swappedCore !== null) {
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
        // Full-body text for the whole-wire image accounting (window-only bodies
        // would under-count pre-existing images — old prepare-openai.ts:322-323).
        const { tokens: tokenCount, source: tokenCountSource } = effectiveTokenCount(session, renderMsgs, imageReserveFor(session, inA.imageReserveWire, wpHit !== undefined && wpFullText !== undefined ? wpFullText : parsed, opts, upstreamOrigin));
        const activeBefore = new Set(session.state.blocks.filter((b) => b.active).map((b) => b.blockId));
        const absorbBlock = effectiveAbsorbBlock(pluginMode, config, opts.compress.absorb);
        const egMode = session.metadata["egressAuthority"] === true;
        const isCompactionTrigger = inA.compactionTrigger?.(parsed) ?? false;
        const absorbActive = absorbBlock?.enabled === true && shouldInject && !isCompactionTrigger && !egMode;
        const blockOpsActive = effectiveBlockOpsEnabled(pluginMode, config, opts.compress.blockOps) && shouldInject && !isCompactionTrigger;
        const rulesActive = rulesEnabled(config) && shouldInject && !isCompactionTrigger && !egMode;
        const loopConfig = { ...config, absorb: absorbActive ? absorbBlock : undefined, egressPlaneOn: egressPlaneGateOn() };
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
        // #7366/#7064: the wpHit pin/window snapshot choice (openai-only; dead
        // under the egress plane — #8994 — where it collapses to the plain
        // view). Restored with the watermark fastpath: an unpinned hit snapshots
        // ONLY the window cores (the prefix is already resident); a pinned hit
        // snapshots the full pinned view.
        const wpHitPinned = wpHit !== undefined && msgidPinApplied && originalMessages.length === wpHit.view.length;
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
            snapshotTarget: wpHit !== undefined ? (wpHitPinned ? originalMessages : wpHit.windowCores) : undefined,
            lastMessagesFolded: wpHit !== undefined ? (wpHitPinned ? false : true) : undefined,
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
        const bookedSystem = outboundSystem ?? clientSystem;
        // #9376: the table ALWAYS holds the session's system head. Book it
        // whenever this turn declares one (a client system wins outright and
        // re-stamps sys_in with its RAW) OR the table holds no head yet (fresh
        // session / bootstrap): until a declaration replaces it, the assembled
        // head IS the session's system. On an omission turn with an established
        // head the write is skipped — the table persists the head (the diff
        // never retires rid 0) and the read serves it (#9275). Internal
        // fallback lanes (#8991/#9006) never ESTABLISH — the establish clause
        // is armed-gated. A lane whose payload DECLARES a system still books
        // that declaration under the pre-#9376 client-provided clause: for the
        // zombie and compression-proxy lanes that declaration IS the session's
        // own host system, and the zcode-memory lane keys to its own per-query
        // lane session — so no foreign head enters the session's table.
        const establishedHead = egressAuth !== null && egressAuth.base.some((r) => r.rid === 0);
        systemToBook = shouldBookSystemHead({ clientProvidedSystem, egressArmed, establishedHead }) ? bookedSystem : "";
        if (!isTitleGen && egressPlaneGateOn()) {
            const st = getStore().egressOpLogStore();
            if (st) {
                recorded = recordEgressLaneTurn({ st, sessionId, session, log, egressAuth, egressArmed, egressSwapApplied, incrementalResend: incrView !== undefined, reanchor: incrView?.reconcile === true, reconcileAnchorRid: incrView?.reconcileAnchorRid, conversation: withoutTurnSeparators(egressMessages), systemText: systemToBook, systemInput: clientProvidedSystem ? clientSystem : "", deferTo: makeEgressDeferHandler({ sessionId, egressTailKey, isReprepare, setPending: (handle, maxRid) => { preparedEgressHandle = handle; egressPendingMaxRid = maxRid; } }) });
                egressRecordOk = recorded !== null;
            }
        }
        // #9214: a fold re-anchor forces CREATE; defer the flag clear to the
        // res-done commit (the pending handle carries the intent so a failed
        // forward leaves the flag set and the retry re-CREATEs the thread). No
        // else branch: on a relay turn the record leg always defers, so a pending
        // handle is always present; were it ever not, leaving the flag set is the
        // safe direction — the next continue re-CREATEs instead of CONTINUEing stale.
        if (threadsReanchor && preparedEgressHandle !== undefined) {
            preparedEgressHandle.threadsReanchorClear = true;
        }
        const serveSource = serveFromLedger(recorded, egressSwapApplied, egressArmed);
        if (egIncremental && serveSource !== null) processedMessages = serveSource;
        const serveCore = (serveSource ?? egressMessages) as BiliMessage[];

        // Tools — outbound-protocol-specific construction.
        if (injectTools) {
            toolsOut = outA.buildTools({ tools: parsed.tools, session, absorbBlock: absorbBlock as { toolName?: string } | undefined, absorbActive, rulesActive, imageRescaleArmed: imageRescaleToolArmed(session), blockOpsActive, toolPrompts: surface?.toolPrompts, externalOn: externalSummaryEnabled(config) });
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
                const sideBody = outA.buildDecideSideBody?.({ parsed, core: serveCore, tools: toolsOut, systemText: outboundSystem ?? clientSystem, promptText: buildDecisionPrompt(ranges), maxTokens: decide!.maxTokens, model });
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

    // #9376 flow-authority READ — ONE authority per turn, no dynamic fallback
    // (owner ruling: "flow 表是啥渲染啥"). The table's system row (rid 0) IS
    // the outbound head:
    //  * the table served this turn (recorded !== null — egress on, flow
    //    healthy): render EXACTLY the table's row. A turn that booked a head
    //    always finds it (the establish booking above; the diff never retires
    //    rid 0) — a missing row there is an invariant fault, loud per rule 0,
    //    never a re-rendered dynamic head beside the ledger. An omission turn
    //    (or internal lane) that booked nothing serves the established head;
    //    a session that never declared anything and has no blocks to speak of
    //    gets the table's truth: "" (no system). Internal fallback lanes on a
    //    never-established session (non-echo payload, #8991/#9006) render
    //    their own assembled head — the pre-#9376 bytes for that corner;
    //    they never ESTABLISH, and a payload-declared system is the session's
    //    own host system (or keys to the lane's own session), so the session's
    //    head stays the session's.
    //  * no table this turn (title-gen / egress off / store absent / flow
    //    latched-unreadable → recordCore null): the turn's own assembled
    //    head, exactly the bytes the record leg would book. An ARMED turn on
    //    a latched-unreadable flow never gets here — resolveEgressAuthority
    //    already threw; a store-absent turn (legacy/network backend) records
    //    nothing and renders the assembled head, the only head available.
    if (recorded !== null) {
        flowSystem = resolveFlowSystemFromTable({
            fromTable: readFlowSystem(recorded),
            systemToBook,
            egressArmed,
            assembledHead: outboundSystem ?? clientSystem,
            sessionId,
        });
    } else {
        flowSystem = outboundSystem ?? clientSystem;
    }

    // —— OUTPUT CONVERSION: core (+ system/tools/nudge) -> complete wire body (outbound adapter) ——
    const rebuilt = outA.toWire({ core: (processedMessages.length > 0 ? processedMessages : originalMessages) as BiliMessage[], flowSystem, cacheMarks, nudgeText, model, tools: toolsOut as unknown[] | undefined, parsed, session, stream, opts, config, upstreamOrigin, log, laneState, threads: threadsToWire });
    // #2218/#2645/#5079/#3813: prompt_cache_key policy is PER-LANE. #9174
    // item-4 collapsed the four prepare-* lanes into this spine and reduced
    // the gate to one unconditional strip — which silently dropped genuine
    // client keys on the openai/responses wires (4× issue2218 e2e + gate
    // probes F4/W7 red on master). Restored here, keyed on the OUTBOUND wire:
    if (outbound === "openai") {
        // Body-only relay affinity for plugin hosts (dsh): stamping writes the
        // conversation id into prompt_cache_key. #5079 gated the stamp behind
        // promptCache.routing (default DISABLED — most upstreams neither use
        // nor tolerate the field): auto/enabled keep the #2645 default-on
        // behavior with the egress 400 A/B seam as the rejection backstop;
        // disabled never emits a bili-owned key but still forwards genuine
        // client keys verbatim (and still honors an A/B ablation against
        // them).
        const pckDecision = resolveRelayAffinityPck(
            conversationHeaderSource(req.headers)?.name,
            parsed.prompt_cache_key,
            a.billingUpstream,
            upstreamOrigin,
            effectivePromptCacheRouting(opts.promptCache),
            sessionId,
            modelIdOf(parsed),
        );
        if (pckDecision === "stamp") {
            rebuilt.prompt_cache_key = sessionId;
        } else if (pckDecision === "drop") {
            delete (rebuilt as Record<string, unknown>).prompt_cache_key;
        }
        // keep-client: the client's own key rides through `...parsed` untouched.
    } else if (outbound === "responses") {
        // Stateless codex clients: inject the identity's stable key when the
        // upstream actually uses pck (#286: route with the origin THIS request
        // goes to). #3813: once an egress origin+model is A/B-confirmed to
        // reject prompt_cache_key, drop it (client-supplied or injected) so
        // each turn stops re-paying a 400 + retry.
        const promptCacheKey = a.identity !== undefined
            ? resolvePromptCacheKey(
                  typeof rebuilt.prompt_cache_key === "string" ? rebuilt.prompt_cache_key : undefined,
                  a.identity,
                  effectivePromptCacheRouting(opts.promptCache),
                  upstreamOrigin,
                  sessionId,
              )
            : undefined;
        if (promptCacheKey && !rebuilt.prompt_cache_key) rebuilt.prompt_cache_key = promptCacheKey;
        if (pckKeyAbated(a.billingUpstream, upstreamOrigin, modelIdOf(parsed))) delete (rebuilt as Record<string, unknown>).prompt_cache_key;
    } else {
        // anthropic: pck is the omp plugin's identity stamp (#268), not part
        // of the Anthropic Messages API — stripped here. google: no native
        // pck field (#9114), and its toWire does NOT strip it either (only
        // buildDecideSideBody does) — THIS delete is the actual pck stripper
        // for the google wire (≡ the retired prepare-google.ts:591), not a
        // belt-and-braces for toWire. Do not remove it: the google main path
        // would otherwise leak the anthropic pck stamp onto the wire.
        delete (rebuilt as Record<string, unknown>).prompt_cache_key;
    }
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
    // #5403/#7398: the watermark stamp rides the response headers (old
    // prepare-openai.ts:995-1016) — the measured wire element count T tells the
    // plugin client what the server actually measured this turn, hit or miss.
    // The pin-mode signal (MSGID_MODE_HEADER) that used to ride along is NOT
    // restored: the #6525/#4491/#8804 msgid-pin rewrite retired the pinMode
    // output it was keyed to.
    if (wpFullText !== undefined && wpOutcome !== null && wpTurnStrip !== undefined) {
        responseHeaders = finalizeWatermarkTurn(session, wpOutcome, {
            model: wpModel,
            legacyCores: originalMessages,
            rawSystemText: wpHit !== undefined ? wpHit.systemText : wpSeedSystemText,
            turnStripCounts: wpTurnStrip,
        });
        if (Object.keys(responseHeaders).length === 0) responseHeaders = undefined;
    }
    if (egressArmed && egressRecordOk) {
        const ack = buildAck(sessionId, egressPendingMaxRid);
        if (ack !== undefined) responseHeaders = { ...(responseHeaders ?? {}), [ENV_ACK_HEADER]: ack };
    }
    const extra: LanePreparedExtra = { sessionId, processedMessages, originalMessages, judgeBaseline, stream, compressInjected: injectTools, pluginMode, laneDecisions, renderStrategy, clientSystem, model, parsed, reasoningBlank: undefined, cacheMarks };
    return {
        body: JSON.stringify(rebuilt),
        parsedBody: rebuilt,
        session,
 processedMessages,
        originalMessages,
        judgeBaseline,
        protocol: outbound,
        egressPendingHandle: preparedEgressHandle,
        flowSystem,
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
        ...outA.buildPreparedExtra(extra),
    } as Prepared;
}
