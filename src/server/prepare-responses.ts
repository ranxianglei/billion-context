import http from "node:http";
import type { AbsorbConfig, CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts, RenderStrategy } from "acp-kernel";
import { defaultCountTokens, buildBlockOpsSystemPrompt, renderNudgeText, viableRanges } from "acp-kernel";
import { recordNudgeInject } from "../cache-ledger.js";
import { coreToResponses, injectResponsesDeveloperMessage, type BiliMessage, type ResponseInputItem, type ResponsesProjection, type ResponsesRequestBody } from "acp-kernel/wire";
import type { CompressReasoningConfig } from "../reasoning-drop.js";
import { resolveAbsorbSettings } from "../compress-settings.js";
import { effectivePromptCacheRouting, resolveCompressProtocol, type CompressSettings, type ProxyOptions } from "../config.js";
import { currentCalibrationFactor, strippedResponseIdWarning } from "../util.js";
import { applyReasoningDrop, diagNudge, diagTagSummary, deriveTitle, effectiveTokenCount, imageBillingFor, imageReserveFor, imageTokenCapFor, isAutoInjectedNotification, planReasoningDrop, reapOrphansLogged, resolveKnownOutputCeiling, runNudgeDecision, stripKernelSummaries, usageGradeInputBaseline, warnResponsesReasoningPairs, type Prepared } from "../server.js";
import { isSubagentPrompt } from "../session-title.js";
import { collectSeparatorManifest, repairResponsesAssistantOrdering, type SeparatorSlot } from "./responses-ordering.js";
import { withoutTurnSeparators } from "../turn-separator.js";
import { recordNudgeObservation } from "../context-analysis.js";
import { yieldToEventLoop } from "../yield-loop.js";
import { buildDecisionPrompt, buildDirectiveText, consumeFallback, ladderMode, resolveDecisionRange, stripDecisionReasoningFields, type DecideConfig } from "../nudge-decide.js";
import { excludeDeadRefRanges } from "../acp-status.js";
import { mergeAdjacentConfigurationUpdates, patchResponsesInputWithToolImages as patchResponsesInput, responsesToCoreWithToolImages as responsesToCore } from "../responses-tool-output.js";
import { dropWhitespaceResponsesMessageIndices, normalizeResponsesMessageItems, sanitizeResponsesInputIds, shrinkParallelMsgIds } from "../loop/adapter-responses.js";
import { METADATA_LAST_RESPONSES_MODE, noteCanonicalSystemFingerprint, reconcileFoldCoverage, noteSystemPromptFingerprint, resolveFoldReconcileMode } from "../fold-reconcile.js";
import { buildAnchoredView, maybeSnapshotView, noteAnchoredRender, SnapshotAnchorFallbackError, wsAnchoredPayload } from "./snapshot-render.js";
import { FoundationRejectError } from "../snapshot/plane.js";
import { runStage0 } from "../snapshot/stage0.js";
import { featureEnabled } from "../rollout.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD, MSGID_MODE_HEADER, applyMsgSeqStamps, incomingSeqsOf, validateMsgSeqs, wirePinGroups } from "../msgid-pin.js";
import { extractResponsesWireIds, strippedBiliMessageIds } from "../identity-codex.js";
import { storedMessagesFor, storedRowLookupFor } from "../fold-decomposition-lookup.js";
import { nudgeSuppressed, pluginLaneDegraded } from "../session-self-heal.js";
import { breakerRescueGrant, compressBreakerArmed, withBreakerRescueSuffix } from "../stream.js";
import { absorbAbortedTurnGrowth, applyCompactionArchive, coveredRealHistoryIds, foldCoverage, markDirty, markNativeCompactionBoundary, nudgeStampsOf, reconcileNativeCompactionBoundary, REWRITE_MIN_INCOMING_TOTAL, restoreNudgeStamps, snapshotMessages, syncCarrierRidsFromLedger, type Session } from "../session.js";
import { carriesDshLocalCompactionSummary, DSH_LOCAL_COMPACTION_MIN_MISSING } from "./dsh-compaction-guard.js";
import { carriesBiliSnapshotCheckpoint } from "./dsh-authored-compaction.js";
import { recordConflict } from "../conflict-watch.js";
import { ABSORB_TOOL_NAME, BILI_ACP_READONLY_TOOLS_RESPONSES, BILI_ACP_READONLY_TOOLS_RESPONSES_NO_RANGE, BILI_ACP_TOOLS_RESPONSES, BILI_ACP_TOOLS_RESPONSES_NO_RANGE, READ_ORIGINAL_IMAGE_TOOL_RESPONSES, RULE_TOOL_RESPONSES, absorbToolsFor, blockOpsTools, buildAbsorbSystemPrompt, buildAcpTagsOnlyPrompt, buildCompressHybridSystemPrompt, buildCompressSystemPrompt, retrieveToolsFor, withFirstSightDrain, withMarkerIntegrityNote, withMcpDialectNote, withSummaryBudgetNote, withProjectAttribution } from "../compress-tool.js";
import { blockOpsEnabled, storeEffectiveBlockOps } from "../acp-block-ops.js";
import { absorbToolName, applyAbsorbView, storeEffectiveAbsorb } from "../absorb.js";
import { adoptContentStore, ccrEnabled, ccrLoopConfig, contentStoreOf, imageRescaleToolArmed, retrieveToolName } from "../store.js";
import { rulesEnabled, storeEffectiveRules } from "../rules-feature.js";
import { autoFoldEngaged, autoFoldFloor, conversationPromptSections, externalSummaryEnabled, growthFoldingArmed, messageTimestampSections } from "../external-summary-surface.js";
import { filterDeadRanges } from "../dead-ranges.js";
import { detectGenerationBoundary, GENERATION_BOUNDARY_NOTE } from "../generation-boundary.js";
import { joinResponsesSystemSections } from "../responses-system-sections.js";
import { attachSubagentSessions } from "../subagent-sessions.js";
import { estimateCoreMessages, estimateCoreMessagesUpper } from "../preflight.js";
import { hoistTrappedToolItems } from "../tool-pair-order.js";
import { isStrictReasoningEcho, modelIdOf, normalizeStrictEchoResponsesInput } from "../strict-echo.js";
import { reconcileSystemAnchor } from "../system-anchor.js";
import { buildPromptForgeBody, buildTriggerForgeBody, carriesCodexLocalCompactionSummary, codexCompactGate, codexCompactGatePre, codexCompactMode, hasCompactionPrompt, hasCompactionTrigger, isCodexClient, isCodexHost, mergeForgedSummaries, nativeCompactionKey, replaceBiliCompactionItems, stripBiliCompactionItems, CODEX_COMPACT_HEALTH_RATIO, CODEX_LOCAL_COMPACTION_MIN_MISSING } from "../codex-compact.js";
import type { ConversationIdentity } from "../session-id.js";
import { pckKeyAbated } from "../pck-probe.js";
import { reconcilePluginFoldCallIds } from "../plugin.js";
import { logRawStripCounts, markerArtifactCount, stripRawStage } from "../marker/engine.js";
import { egressPlaneGateOn, imageRescaleMaxDim, keepResponseId as knobKeepResponseId, noCompressPrompt as knobNoCompressPrompt, noInjectTool as knobNoInjectTool, renderNone as knobRenderNone } from "../knobs.js";
import { SessionStore, getStore } from "../persist.js";
import { applyImageRescaleItems } from "../image-rescale.js";
import { clampOutgoingOutput, countLoadedToolTokens, countSystemAndToolsTokens, dshLedgerFloorTokens, emergencyNudgeArmed, emergencyNudgeForConfig, modelVisibleTools } from "./budget.js";
import { FORCE_TEXT_PROTOCOL, injectResponsesTool, injectTool } from "./inject.js";
import { nudgeOn, resolveLaneDecisions, surfaceOffDetail } from "./lane-decisions.js";
import { pluginAgentHeader } from "../plugin.js";
import { egressAuthorityArmed, egressBlockLedgerFor, egressTinyBudget, egressTruncationRids, recordEgressTurnSafely, resolveEgressAuthority, stampEgressRids, egressSwapConsume, egressKernelPass, egressSpliceKernelView, type EgressAuthorityOutcome } from "./egress-lane-io.js";
import { clearEgressPending, findEgressPendingResend, migrateEgressPendingForRefold, registerEgressPending, type EgressPendingTurn } from "./egress-pending.js";
import { EgressAuthorityRejectError, EgressInvariantFaultError, EgressStateCorruptError } from "../storage/egress-record.js";
import { EgressFullTableLoadError } from "../storage/egress-state.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { buildAck, EnvelopeRejectError, ENV_ACK_HEADER, rebuildAppendPrefix, restampTailCores } from "./envelope.js";
import { tryAssembleIncrView, readLastAnchorRid, IncrementalResendError, type IncrAssembledView, type IncrProbeHit } from "./egress-incremental.js";

export async function prepareResponses(
    parsed: ResponsesRequestBody,
    req: http.IncomingMessage,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    prompts: Prompts,
    surface: PackSurface,
    log: (level: string, msg: string) => void,
    session: Session,
    identity: ConversationIdentity,
    pluginMode: boolean,
    internalFallback: boolean,
    upstreamOrigin: string,
    nativeWindow: number,
    reasoning: CompressReasoningConfig | undefined,
    visibilityMarkers: boolean,
    billingUpstream?: string,
    decide?: DecideConfig,
    isReprepare = false,
    incrHit?: IncrProbeHit,
): Promise<Prepared> {
    const sessionId = session.id;
    let inboundMessageCount = Array.isArray(parsed.input) ? parsed.input.length : 1;
    const stream = parsed.stream === true;
    // envelope retired (#8994): the turn is an ordinary request body; no envelope to strip.
    // #3222: #651's reasoning-drop plan, computed on the INBOUND history before
    // core.processTurn — see planReasoningDrop for why the post-turn view is too late.
    let reasoningPlan = new Set<string>();
    if (reconcileNativeCompactionBoundary(session)) {
        log("info", `[${sessionId}] reconciled ACP state after native Responses compact boundary`);
    }

    // Unlike the legacy text-template heuristic, an opaque native checkpoint
    // explicitly announces a replacement history even after old blocks were
    // reaped. Persist its identity so replay/restart cannot reset newer folds.
    const checkpoint = isCodexHost(req.headers) && !hasCompactionTrigger(parsed.input)
        ? nativeCompactionKey(parsed.input) : undefined;

    // A codex client echoes our forged compaction item back in the next
    // request; replace it with a plain summary-carrying user message so the
    // handoff rides the replayable history (kernel-compressible, retained by
    // codex's own user-message rule) instead of a foreign opaque blob. Real
    // OpenAI blobs carry no bili marker and pass through untouched.
    let echoReplaced = false;
    if (Array.isArray(parsed.input)) {
        const { items, replaced, dropped } = replaceBiliCompactionItems(parsed.input);
        if (replaced + dropped > 0) {
            // Only a real replacement carries a summary into the history; a
            // drop-only echo removed a marker blob without inserting one, so the
            // forge-time captured summaries must still be re-injected (#1064).
            if (replaced > 0) echoReplaced = true;
            log("info", `[${sessionId}] replaced ${replaced} echoed bili compaction item(s) with summary handoff message(s)${dropped > 0 ? `, dropped ${dropped} legacy marker item(s)` : ""}`);
            parsed.input = items as typeof parsed.input;
        }
    }

    let processedMessages: CoreMessage[] = [];
    // #6181 2×2: the msgid + ledger-seq dual-channel the plugin host rides
    // on the body (src/msgid-pin.ts) — read and STRIPPED before any
    // projection so the real upstream never sees a field it does not know.
    // (Same discipline as the openai twin.)
    let incomingMsgIds = (parsed as unknown as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    // envelope append hands the short [anchor,…tail] id list via
    // handoff.incomingTailIds (NOT incomingMsgIds). Keep it in a separate
    // variable so the shared stage-0 incremental-pin branch
    // (pluginMode && incomingTailIds) fires exactly as in the openai lane —
    // collapsing it into incomingMsgIds (the old `??`) left BOTH stage-0 pin
    // branches unreachable for append, so the tail ids were recorded empty and
    // the next turn's anchor (a previous tail id) never resolved →
    // envelope_reanchor 400.
    let incomingTailIds: string[] | undefined;
    const incomingSeqsRaw = incomingSeqsOf(parsed);
    delete (parsed as unknown as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
    delete (parsed as unknown as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    // #564/#2627: the ordering separators THIS turn's repair actually inserted,
    // recorded by the producer so provenance never has to be inferred from item
    // text later. Empty on the overwhelming majority of turns.
    let separatorSlots: SeparatorSlot[] = [];
    let originalMessages: CoreMessage[] = [];
    let judgeBaseline: readonly CoreMessage[] | undefined;
    let nudge: NudgeDecision | undefined;
    let nudgeOutcome: Prepared["nudgeOutcome"];
    let nudgeStampsBefore: Prepared["nudgeStampsBefore"];
    let responsesProjection: ResponsesProjection | undefined;
    let rebuiltInput: ResponseInputItem[] | string = parsed.input;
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
    let toolsOut = parsed.tools;
    let transformOk = false;
    let responsesDevContent: string | undefined;
    let sysNotes: string[] = [];
    // #3713: billed tokens of the #1638-masked mid-history sys/dev items — they
    // ride the rebuilt input verbatim yet enter neither projection.msgs nor
    // projection.systemParts, so every projection-built estimator must add them
    // back explicitly (same extraction + chars/4 method as estimateWireOverhead).

    // #242: over-long input item ids (poisoned rollouts) 400 upstream on every
    // request; rewrite them to short deterministic ids before anything reads
    // or replays the input.
    // omp-style type-less user items must be typed before the projection
    // drops them (see normalizeResponsesMessageItems) — before id sanitize and
    // whitespace drop so those see the canonical form.
    const typedItems = normalizeResponsesMessageItems(parsed.input);
    if (typedItems > 0) {
        log("info", `[${sessionId}] stamped type:"message" on ${typedItems} type-less input item(s) before projection (omp wire form)`);
    }
    const preSanitizeIds: [object, string][] = [];
    if (Array.isArray(parsed.input)) {
        for (const item of parsed.input) {
            if (item !== null && typeof item === "object") {
                const rawId = (item as { id?: unknown }).id;
                if (typeof rawId === "string" && rawId.length > 0) preSanitizeIds.push([item, rawId]);
            }
        }
    }
    sanitizeResponsesInputIds(parsed.input);
    for (const [item, origId] of preSanitizeIds) {
        if ((item as { id?: unknown }).id === undefined) strippedBiliMessageIds.set(item, origId);
    }

    const preDropLen = Array.isArray(parsed.input) ? parsed.input.length : -1;
    const droppedEmptyIdx = dropWhitespaceResponsesMessageIndices(parsed.input);
    if (droppedEmptyIdx.length > 0) {
        if (Array.isArray(parsed.input)) {
            for (let i = droppedEmptyIdx.length - 1; i >= 0; i--) parsed.input.splice(droppedEmptyIdx[i], 1);
        }
        log("info", `[${sessionId}] dropped ${droppedEmptyIdx.length} whitespace-only message item(s) before projection (flattened-turn artifact)`);
        // The msgid envelope is POSITIONAL — a dropped item must drop its id
        // too, or the id array desyncs from the wire items and runStage0's
        // FULL-form check (declaredIds.length === msgs.length) misreads the
        // request as a TAIL delta: every id after the hole mis-pins and the
        // fold anchor row loses its identity downstream (the summary carrier
        // then retires — gate 2026-12-07, wire lane t4: 0 of 12 markers in
        // the outbound body). Only shrink when the array was parallel to
        // begin with; a genuine TAIL/full array is left to the stage-0
        // validator, which knows both forms.
        if (Array.isArray(incomingMsgIds) && incomingMsgIds.length === preDropLen) {
            incomingMsgIds = shrinkParallelMsgIds(incomingMsgIds, droppedEmptyIdx);
        }
    }

    let markerCounts = stripRawStage(parsed, "responses");
    logRawStripCounts(markerCounts, log, sessionId);

    const postStripLen = Array.isArray(parsed.input) ? parsed.input.length : -1;
    const postStripEmptyIdx = dropWhitespaceResponsesMessageIndices(parsed.input);
    if (postStripEmptyIdx.length > 0) {
        if (Array.isArray(parsed.input)) {
            for (let i = postStripEmptyIdx.length - 1; i >= 0; i--) parsed.input.splice(postStripEmptyIdx[i], 1);
        }
        log("info", `[${sessionId}] dropped ${postStripEmptyIdx.length} post-strip empty message item(s) before projection`);
        if (Array.isArray(incomingMsgIds) && incomingMsgIds.length === postStripLen) {
            incomingMsgIds = shrinkParallelMsgIds(incomingMsgIds, postStripEmptyIdx);
        }
    }

    // #8970 「不收」: while a turn's res is not done its req rows are pending
    // (deferred booking). A resend of the SAME request (same conversation
    // tail) is a resend, not a new turn — reject it; the original turn owns
    // the booking and its save() flushes req+res atomically. Before the
    // stats.requests bump: a rejected request must not disturb any state the
    // in-flight turn's reply guards watch. isReprepare skips the check — a
    // server-side re-prepare (overflow refold) carries the same tail and
    // would match its OWN pending. Keyed AFTER the parsed.input mutations
    // above (compaction-item replace / normalize / sanitize / whitespace-drop /
    // raw-stage strip) so an overflow-refold re-prepare — which re-prepares the
    // SAME mutated object — recomputes an identical key and the migration
    // matches (review MEDIUM-2).
    const egressTailKey = JSON.stringify(parsed.input ?? null);
    if (!isReprepare && findEgressPendingResend(sessionId, egressTailKey)) {
        throw new EnvelopeRejectError(sessionId, "egress_resend_in_flight", "an identical request is already in flight (res not done) — deferred booking (#8970) rejects the resend; wait for the response or reconnect");
    }
    // #8970: the pending req batch handle this turn's reply flushes at
    // res-done (deferred booking).
    let preparedEgressHandle: EgressPendingTurn | undefined;
    let egressPendingMaxRid: number | undefined;
    ++session.stats.requests;

    // zed cloud wire: the response is NDJSON byte-passthrough, so an in-stream
    // acp loop is structurally unreachable (same reasoning as DSH #3177) — the
    // model-side compress surface (tools + standing prompt + nudge) is off.
    const zedLane = req.headers["x-bili-zed-lane"] !== undefined;
    const shouldInject = opts.compress.injectTool && !zedLane;
    const injectTools = shouldInject && !pluginMode;
    // #3417: surface gating lives in lane-decisions (observed reachability
    // overrides the dsh default, #3401).
    const laneDecisions = resolveLaneDecisions({ protocol: "responses", pluginMode, pluginAgent: typeof session.metadata["pluginAgent"] === "string" ? session.metadata["pluginAgent"] as string : undefined, parsed, shouldInject, pluginHeaderPresent: pluginAgentHeader(req.headers) !== undefined });
    // Effective gate for the standing prompt + nudge: DSH reads as injectTool-off so it takes the same
    // stable tags-only developer slot as any non-injecting session (prefix cache stays append-stable).
    const compressSurfaceOn = laneDecisions.compressSurfaceOn;
    // Codex native remote-compact request: no compress prompt/tools (the model
    // produces the compaction itself), no acp tags, plain passthrough so the
    // response terminal state can gate the rebase marker.
    const isCompactionTrigger = hasCompactionTrigger(parsed.input);
    // #3477: codex compaction FORM (trigger / recognized local prompt / ordinary
    // turn), computed on the echo-replaced input (final for the request) BEFORE
    // processTurn so the post-turn archive below can gate on it. A compaction-
    // generation request is the compression mechanism itself and must NOT consume
    // an announced /__bili/plugin/compact boundary — only an ordinary turn may.
    // Reused at the forge branch instead of being re-derived there.
    const compactForm: "trigger" | "prompt" | undefined = isCompactionTrigger
        ? "trigger"
        : hasCompactionPrompt(parsed.input)
            ? "prompt"
            : undefined;
    // Route config is keyed by the upstream THIS request goes to (#286: a
    // session can outlive its first relay — session.meta.upstreamOrigin is
    // first-wins and would silently ignore the new relay's route settings).
    const responsesTextProtocol = FORCE_TEXT_PROTOCOL ||
        resolveCompressProtocol(opts.routes, upstreamOrigin) === "marker";
    // #8523: responses tool results are plain string content on this wire too,
    // so a leading <acp> line is wire-safe (aligned with the anthropic/openai
    // lanes). Structured (image) tool results must NEVER carry a tag — the host
    // rebuild (responses-tool-output.ts) keeps them byte-identical to the client
    // original; their position rides the turn-level anchors + ref continuity
    // documented in the acpTags prompt.
    const renderTags: RenderStrategy = knobRenderNone() || isCompactionTrigger ? "none" : "text-plus-tool-result";

    // #5874 P2-final: in-request snapshot flush verdict (set after processTurn,
    // read at end-of-prepare to decide whether the debounce still needs a shot).
    let snapFlush: { ok: boolean; epoch: number | undefined } | undefined;
    // #7064 §8 phase 2: x-bili-msgid-mode signal (set after stage 0 below).
    let msgidModeHeaders: Record<string, string> | undefined;
    try {
        // [#1638] Position-preserve mid-history system/developer items for
        // plugin agents and native Codex. Both append developer
        // notifications mid-history and re-send them every turn; the kernel
        // hoists system/developer content from ANY position into
        // projection.systemParts, so the merged developer block injected at
        // the front of the rebuilt input churns every turn and breaks the
        // upstream prefix cache (sawtooth down to the instructions-only
        // residual). Marking the non-head items with an unknown type just for
        // the duration of responsesToCore keeps them out of systemParts and
        // puts them in the projection layout as coreId-less slots, which
        // patchResponsesInput re-emits verbatim in their original position —
        // the position-preserved semantics the openai-chat wire already has
        // (head-only hoist, kernel src/wire/openai.ts). Other proxy clients
        // retain their existing hoist behavior for strict upstreams (#377).
        // #2867: canonical incoming system/developer view — computed BEFORE the
        // in-place marking below re-types the mid items, and independent of
        // pluginMode by construction (kernel systemParts order mirrored:
        // instructions first, then every sys/dev item in wire order). This is
        // what the host SENT; the ledger pairs it with the forwarded-projection
        // fingerprint so a self-heal mode switch stops masquerading as a host
        // rewrite (#2867).
        const canonicalSysDev = canonicalResponsesSystem(parsed);
        const curMode: "plugin" | "proxy" = pluginMode ? "plugin" : "proxy";
        const prevMode = session.metadata[METADATA_LAST_RESPONSES_MODE] as "plugin" | "proxy" | undefined;
        session.metadata[METADATA_LAST_RESPONSES_MODE] = curMode;
        if (prevMode !== undefined && prevMode !== curMode) {
            const reason = curMode === "plugin"
                ? "plugin lane restored (live x-bili-plugin header)"
                : pluginLaneDegraded(session)
                    ? "self-heal degrade-to-proxy (#2155)"
                    : "plugin header absent (headerless client or pi-subagent channel fallback #2268)";
            log("info", `[${sessionId}] [responses] compression mode switched ${prevMode}→${curMode} (${reason}) — the forwarded system projection may change shape with it; any resulting prefix invalidation is attributed to this projection switch, not a host rewrite (#2867)`);
        }
        // #4166: the #1638 re-typing trick is retired. Position preservation
        // is codec-native now — responsesToCore turns mid-history
        // system/developer items into positioned sidecar cores (with refs,
        // fold coverage, and byte-stable verbatim re-emission) for EVERY
        // client, not just plugin/codex; the head prefix still hoists into
        // systemParts for strict single-system upstreams (#377).
        // Plugin envelope (discussions/7978) — RETIRED (#8994): the x_bili_env
        // minimal-body splice is gone. The responses lane rides the #8966
        // incremental resend below: the body re-sends the full conversation, the
        // probe locates the last server-reply (res) rid anchor and decodes only
        // the delta tail, and the authoritative prefix is rebuilt from the
        // ledger. Legacy bodies (input present) flow through untouched.
        // RECORD form override: the #8966 incremental arm below sets this from
        // the ledger prefix + decoded tail (responses outbound is wire-
        // projection-driven, so the prefix must ride the wire).
        let envRecordMsgs: BiliMessage[] | undefined;
        // #8966 incremental resend (anonymous/idle proxy channel): the body
        // re-sends the FULL conversation and the legacy path JSON.parses all of
        // it (100MB-class, synchronous, blocks the event loop). The probe
        // located the last server-reply (res) rid anchor and decoded ONLY the
        // delta tail after it; the authoritative prefix comes from the ledger.
        // The responses outbound is wire-PROJECTION-driven (rebuiltInput =
        // patchResponsesInput(projection, laneCore)), so a tail-only projection
        // would drop the prefix from the upstream outbound — rebuild a FULL wire
        // exactly like the envelope append splice above (proven path): ledger
        // prefix via coreToResponses + the decoded tail. The seed is the
        // ledger's authoritative bytes, so prefix churn on the wire is
        // irrelevant — only the rid anchor and the decoded tail matter.
        let egressIncrActive = false;
        // #9160: the incremental view's seed prefix length (tail boundary); -1 =
        // unknown (incrView is block-scoped, hoisted here for the swap block).
        let egressIncrSeedCount = -1;
        if (incrHit !== undefined) {
            const incrView = tryAssembleIncrView({ incrHit, isReprepare, internalFallback, st: getStore().egressOpLogStore(), sessionId, log, lastAnchorRid: readLastAnchorRid(sessionId) });
            if (incrView === undefined) {
                parsed = JSON.parse(await incrHit.body.fullText()) as ResponsesRequestBody;
                // F-B (reviewer A2): re-strip the re-decoded full body (the initial
                // stripRawStage ran on the null-marker synth, a no-op).
                markerCounts = stripRawStage(parsed, "responses");
                const fbEmptyIdx = dropWhitespaceResponsesMessageIndices(parsed.input);
                if (fbEmptyIdx.length > 0 && Array.isArray(parsed.input)) {
                    for (let i = fbEmptyIdx.length - 1; i >= 0; i--) parsed.input.splice(fbEmptyIdx[i], 1);
                }
            } else {
                try {
                    const { prefix } = rebuildAppendPrefix(sessionId, incrHit.anchorRid);
                    const pg = wirePinGroups(prefix);
                    const tailConv = responsesToCore({ ...parsed, input: incrView.tailArray as ResponseInputItem[] }, { egressPlaneOn: egressPlaneGateOn() });
                    // B#4: compute EVERY throw-prone piece before committing any
                    // assignment, so a throw here (e.g. coreToResponses) cannot
                    // leave envRecordMsgs set against a re-parsed full body.
                    const prefixWire = coreToResponses(prefix);
                    const newInput = [...prefixWire, ...(incrView.tailArray as ResponseInputItem[])];
                    const newEnvRecordMsgs = pg !== null ? [...prefix, ...restampTailCores(tailConv.msgs, pg.min + pg.size)] : undefined;
                    if (newEnvRecordMsgs !== undefined) envRecordMsgs = newEnvRecordMsgs;
                    parsed = { ...parsed, input: newInput } as unknown as ResponsesRequestBody;
                    inboundMessageCount = prefix.length + incrView.tailCount;
                    egressIncrActive = true;
                    egressIncrSeedCount = incrView.seedCount;
                } catch (err) {
                    // #8966: the incremental path is engaged, so a wire-rebuild
                    // failure is a hard error — throw, NOT a silent full-parse
                    // fallback (AGENTS.md rule 0: no fallback / no retreat).
                    // #9130 ruling: the full-table-load assertion keeps its identity — no conversion into a retryable resend error.
                    if (err instanceof EgressFullTableLoadError) throw err;
                    throw new IncrementalResendError(`incremental resend: responses wire rebuild failed — ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        }
        const projection = responsesToCore(parsed, { egressPlaneOn: egressPlaneGateOn() });
        if (checkpoint && checkpoint !== session.metadata.codexNativeCompactionKey) {
            const covered = coveredRealHistoryIds(session.state.blocks);
            const gap = foldCoverage(covered, projection.msgs.map(message => message.id));
            // A checkpoint may predate this process's first observation (for
            // example after an upgrade). Keep folds whose entire source still
            // exists; only missing coverage or an empty substrate needs rebasing.
            const rebase = covered.size === 0 || gap !== null;
            if (rebase) {
                markNativeCompactionBoundary(session);
                reconcileNativeCompactionBoundary(session);
            }
            session.metadata.codexNativeCompactionKey = checkpoint;
            markDirty(session);
            log("info", `[${sessionId}] native opaque Responses checkpoint observed; ACP state ${rebase ? "rebased" : "retained (coverage intact)"}`);
        }
        responsesProjection = projection;
        // Client's own system text captured BEFORE the anchor reconciliation
        // below can replace systemParts — fingerprinting the post-anchor value
        // would track bili's managed text and hide client-side drift (#1930-3).
        const responsesClientSystem = joinResponsesSystemSections(projection.systemParts);
        // Compaction-trigger requests are the compression mechanism itself —
        // their payload shape must not gain anchor state or note items.
        if (opts.stableSystemAnchor && !pluginMode && !isCompactionTrigger) {
            const fresh = joinResponsesSystemSections(projection.systemParts);
            const outcome = reconcileSystemAnchor(session, "responses", fresh, sessionId, log);
            sysNotes = outcome.notes;
            if (outcome.outbound !== fresh) projection.systemParts = outcome.outbound ? [outcome.outbound] : [];
        }
        let { msgs } = projection;
        if (envRecordMsgs !== undefined) msgs = envRecordMsgs;
        originalMessages = msgs;
        // Mode 2 (#8276): responses-lane WIRE-NATIVE identity. No client-pushed
        // identity arrived (no biliMsgIds body field, no envelope) — lift the
        // stable ids codex mints on every wire element straight off the wire,
        // aligned to the projection's wire groups, all-or-nothing. Feeds the
        // SAME runStage0 consumer below (incomingMsgIds), so codex gets exact
        // host ids instead of content-derived h_ with zero client change.
        // `wireNative` marks this provenance so stage-0 pins it even without
        // pluginMode — a proxy codex turn has no other identity channel, and
        // dropping the lift would send every egress-on turn to h_ → 400.
        let wireNative = false;
        if (incomingMsgIds === undefined && incomingTailIds === undefined && featureEnabled("responsesWireIds")) {
            const wireIds = extractResponsesWireIds(parsed.input, msgs);
            if (wireIds !== undefined) {
                incomingMsgIds = wireIds;
                wireNative = true;
                log("info", `[${sessionId}] responses wire-native: lifted ${wireIds.length} stable input[].id(s) — host identity, not content-hash`);
            } else if (Array.isArray(parsed.input)) {
                let any_wire_id = false;
                for (const item of parsed.input) {
                    if (item !== null && typeof item === "object" && typeof (item as { id?: unknown }).id === "string" && (item as { id: string }).id.length > 0) {
                        any_wire_id = true;
                        break;
                    }
                }
                if (any_wire_id) {
                    log("warn", `[${sessionId}] responses wire-native: degraded to content-hash despite wire ids present (input=${parsed.input.length}, msgs=${msgs.length})`);
                }
            }
        }
        // #6181 2×2: stamp the M2 seqs carrier onto the converted array
        // (parallel to input; malformed/absent → null → the M2 fast path is
        // disabled, the full-resend world-match path still works).
        const incomingSeqs: number[] | null =
            incomingSeqsRaw !== undefined && incomingSeqsRaw.length === msgs.length && validateMsgSeqs(incomingSeqsRaw, msgs.length).ok
                ? incomingSeqsRaw
                : null;
        if (incomingSeqs !== null) applyMsgSeqStamps(msgs, incomingSeqs);
        // #6181 2×2 stage 0 (brief 19544722): the SHARED pin + world-match
        // + kernel-input assembly (src/snapshot/stage0.ts — the SAME helper
        // as the openai lane, same red gate). Before processTurn, so an R3
        // FoundationRejectError carries zero kernel side effects.
        // #6564 note: the responses-wire pin that #6564 added inline here is
        // SUBSUMED by runStage0 (same validateMsgIds+applyMsgIdPin under the
        // pluginLaneServerHistory gate); the pinned `msgs` flows through the
        // render below to the kernel/store. No double-pin.
        const s0 = runStage0({
            sessionId,
            lane: "responses",
            msgs,
            incomingMsgIds,
            incomingTailIds,
            incomingSeqs,
            pluginMode,
            wireNative,
            // Identity consolidation (discussions/7591): egress-on sessions
            // carry no conversations row — the in-memory metadata field is
            // the row's source of truth, use it instead of the store lookup.
            // Predicate mirrors the row write verbatim (ingest.ts namespace =
            // the pluginAgent when a non-empty string, else "proxy") so the
            // two cannot drift apart.
            convBound: session.metadata["egressAuthority"] === true ? (typeof session.metadata["pluginAgent"] === "string" && session.metadata["pluginAgent"] !== "") : undefined,
            log,
        });
        if (s0.pinned !== null) {
            msgs = s0.pinned;
            originalMessages = msgs;
        }
        // #7064 D3 (尾锚常活): the stage-0 cursor may have advanced BEFORE
        // processTurn — bump the session revision so the per-turn snapshot
        // flush below (snapFlush epoch proof) observes the advance. A fork
        // taken between the cursor write and the flush otherwise reads a
        // STALE parent revision and lands the child on the wrong lane.
        if (s0.anchorAdvanced) markDirty(session);
        // #7064 §8: the pin-mode signal (what the client may send NEXT
        // turn) rides this lane's response headers — the responses lane
        // has no watermark plane, so it is stamped independently of
        // x-bili-pf-seq (the client's pfIdTailForm reads mode only).
        // #6785 review fix: "incremental" is gated on the flag (the upgrade
        // never travels while it is off); the "full" DOWNGRADE travels even
        // when the flag is off — the rollback self-heal (an already
        // upgraded client must be told to send the full form again).
        if (s0.pinMode === "full" || (featureEnabled("pluginMsgIdIncremental") && s0.pinMode !== null)) {
            msgidModeHeaders = { [MSGID_MODE_HEADER]: s0.pinMode };
        }
        // #3756 snapshot render: outbound prefix from the unified transcript
        // (fold-time ids, immune to identity re-mints); live tail keeps the
        // client's bytes. No-op when the lane is inactive/degraded; the
        // reconcile call below still observes the CLIENT view.
        // #4804 WS delta continuation: the session layer short-circuited a
        // previous_response_id delta onto an augmented body ([...prevOutput,
        // ...newInput]) and stamped this request with the identitySig of its
        // last converted message. The prefix renders from the unified
        // transcript, the whole converted body rides verbatim as tail — no
        // chain walk. A verification miss throws the typed fallback error;
        // the session layer turns it into the 400 the client answers with a
        // full replay (lossless recovery).
        // #8312 PRE-KERNEL AUTHORITY SEAM (discussions/8312): the egress flow
        // is the kernel's input domain — resolve + swap BEFORE processTurn
        // (the openai lane's shape; this lane used to swap post-kernel, which
        // let the kernel eat client bytes on recorded-only turns). Compaction
        // turns and tiny-budget side requests stay record-exempt (as before).
        // Unreadable flow → hard fail (reject), never a silent legacy run.
        const egressSide = isCompactionTrigger || egressTinyBudget(parsed);
        let egressAuth: EgressAuthorityOutcome | null = null;
        let egressSwapApplied = false;
        // #9160: index into the swapped core where the fresh tail begins (-1 =
        // no clean boundary: full pass, byte-identical to pre-#9160).
        let egTailFrom = -1;
        if (!egressSide && egressPlaneGateOn()) {
            // One egress seam for every lane (#8964): plugin AND anonymous
            // proxy/idle alike arm it; only internal-fallback lanes (memory /
            // degraded / compression-proxy) stay unarmed record-only (the
            // permissive diff still records them; the pi-subagent channel is
            // armed since #9006 — its payload is the child session's own
            // echoed conversation).
            egressArmed = egressAuthorityArmed({ sideRequest: egressSide, internalFallback });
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
                        incrActive: egressIncrActive, incrSeedCount: egressIncrSeedCount,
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
        const wsAnchored = !pluginMode ? wsAnchoredPayload(req) : undefined;
        let renderMsgs: BiliMessage[];
        if (wsAnchored) {
            const anchored = buildAnchoredView(session, msgs, wsAnchored.tailSig);
            if (!anchored.ok) throw new SnapshotAnchorFallbackError(anchored.reason);
            delete session.metadata["snapshotRenderDegradeReason"];
            session.metadata["snapshotRenderTailStart"] = anchored.tailStart;
            noteAnchoredRender(session, log);
            renderMsgs = anchored.view;
        } else {
            renderMsgs = maybeSnapshotView(session, msgs, { sessionId, pluginMode, log });
        }
        // #7439 follow-up (C6), re-cut 2026-11-29: LIVE RID STAMP (system
        // row = sentinel rid 0; live and cold rebuild are one number space).
        // Same reference when off.
        renderMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, renderMsgs, undefined, { incrementalResend: egressIncrActive });
        // #4241: the render lane replaced the view (reference-inequality is the
        // discriminator — maybeSnapshotView returns the SAME array when idle),
        // so the judged baseline is the rendered transcript, not the inbound.
        judgeBaseline = renderMsgs !== msgs ? renderMsgs : undefined;
        if (opts.debug) {
            log("info", `[${sessionId}] input items: ${Array.isArray(parsed.input) ? parsed.input.map((i: ResponseInputItem) => i.type).join(",") : "(string)"}`);
        }
        const { tokens: tokenCount, source: tokenCountSource } = effectiveTokenCount(session, renderMsgs, imageReserveFor(session, "responses", parsed, opts, billingUpstream ?? upstreamOrigin));
        // Absorb markers ride in the kernel's processTurn output (gated by
        // config.absorb). The marker/text protocol has no native tool channel,
        // so strip absorb from the loop config there (both modes).
        const absorbBlock = effectiveAbsorbBlock(pluginMode, config, opts.compress.absorb);
        const absorbTools = absorbToolsFor(absorbBlock?.toolName ?? ABSORB_TOOL_NAME);
        // #9151: egress-on sessions force absorb/rules OFF (growth sets retired).
        const egMode = session.metadata["egressAuthority"] === true;
        const absorbActive = absorbBlock?.enabled === true && shouldInject && !isCompactionTrigger && !responsesTextProtocol && !egMode;
        // #5765: block ops ride the hybrid function lane too (text protocol
        // included — unlike absorb they ARE function tools there).
        const blockOps = blockOpsTools();
        const blockOpsActive = effectiveBlockOpsEnabled(pluginMode, config, opts.compress.blockOps) && shouldInject && !isCompactionTrigger;
        const rulesActive = rulesEnabled(config) && shouldInject && !isCompactionTrigger && !responsesTextProtocol && !egMode;
        const loopConfig = ccrLoopConfig(session, { ...config, absorb: absorbActive ? absorbBlock : undefined, egressPlaneOn: egressPlaneGateOn() });
        // #2372/#2432: LOCAL auto-compaction — the client compacts on its own
        // and the call never transits the proxy; the first the proxy hears of
        // it is this request replaying [compaction summary, retained tail…].
        // Without a boundary here the folded head's covered ids simply vanish:
        // syncBlocks keeps partially-alive blocks active forever, fold anchors
        // self-destruct on the first pass, and every later turn logs coverage
        // drift without recovering (the #2193 escalation is observe-only).
        // TWO producers replay that shape on this wire: codex (rollout event
        // type:"compacted", #2372) and dsh desktop's compaction-basic
        // checkpoint (#2432) — docs/configuration.md names responses "the lane dsh
        // desktop's compaction actually rides" (#2360), yet before the #2451
        // review this slot covered codex only and the dsh desktop scenario
        // fell back into the pre-#2432 death spiral. Detect (client identity
        // + summary template in a resent message + decimated fold coverage)
        // and rebase through the same reset the /responses/compact endpoint
        // path uses — mark + reconcile back-to-back resets NOW, so this turn's
        // processTurn assigns fresh refs onto the compacted view instead of
        // poisoning anchors first.
        // #3686: host policy — a declared plugin host with a codex-shaped UA is not codex.
        const codexLane = !isCompactionTrigger && isCodexHost(req.headers);
        const dshLane = !isCompactionTrigger && laneDecisions.profile.compactsClientSide; // #3417 registry property (dsh native compaction, #2432)
        if ((codexLane || dshLane) && session.state.blocks.some((b) => b.active)) {
            const coveredBeforeLocalCompact = coveredRealHistoryIds(session.state.blocks);
            const localGap = foldCoverage(coveredBeforeLocalCompact, msgs.map((m) => m.id));
            // #2621: pre-turn ref map for the dsh novelty gate — a freshly-landed
            // checkpoint is a NEW id; historical quotes/replays hit old ids.
            const knownIdsBeforeLocalCompact = new Set(Object.keys(session.state.messageRefs.byRaw));
            const codexHit = codexLane && carriesCodexLocalCompactionSummary(msgs);
            const dshHit = dshLane && (carriesDshLocalCompactionSummary(msgs, knownIdsBeforeLocalCompact) || carriesBiliSnapshotCheckpoint(msgs, knownIdsBeforeLocalCompact));
            const dshAuthored = dshLane && carriesBiliSnapshotCheckpoint(msgs, knownIdsBeforeLocalCompact);
            if (localGap && (codexHit || dshHit)) {
                const missing = localGap.expected - localGap.matched;
                const minMissing = dshHit ? DSH_LOCAL_COMPACTION_MIN_MISSING : CODEX_LOCAL_COMPACTION_MIN_MISSING;
                if (missing >= minMissing && missing * 2 >= localGap.expected) {
                    if (dshHit) {
                        // #3733: our own <bili-snapshot v1 …/> tag = authored checkpoint.
                        if (dshAuthored) session.metadata.dshAuthoredCheckpointLanded = true;
                        recordConflict(session, "native-compaction", `dsh native compaction: ${missing}/${localGap.expected} covered id(s) replaced by the compacted history; ACP state rebased (#2432)`);
                        log(dshAuthored ? "info" : "warn", `[${sessionId}] dsh ${dshAuthored ? "AUTHORED checkpoint landed" : "native compaction detected"} (${localGap.matched}/${localGap.expected} covered id(s) retained, checkpoint framing in resent history) — ${dshAuthored ? "rebasing ACP state onto the authored bili-snapshot checkpoint (#3733)" : "rebasing ACP state onto the compacted history (#2432)"}`);
                    } else {
                        recordConflict(session, "native-compaction", `codex local auto-compaction: ${missing}/${localGap.expected} covered id(s) replaced by the compacted history; rebasing ACP state (#2372)`);
                        log("warn", `[${sessionId}] codex local auto-compaction detected (${localGap.matched}/${localGap.expected} covered ids retained) — rebasing ACP state onto the compacted history (#2372)`);
                    }
                    markNativeCompactionBoundary(session);
                    reconcileNativeCompactionBoundary(session);
                }
            }
        }
        // #3477: snapshot the active fold blocks BEFORE processTurn's syncBlocks
        // deactivates the ones whose covered ids left the shortened history; the
        // post-turn archive below consumes the announced /__bili/plugin/compact
        // boundary (#395) against this pre-turn set. Mirrors the anthropic/openai/
        // google lanes — the responses lane was the only one missing the consumer.
        const activeBefore = new Set(session.state.blocks.filter((b) => b.active).map((b) => b.blockId));
        // #3587: keep native Pi compress carrier identity — plugin lanes re-send
        // their own compress call pairs; reconcile their ids before the re-anchor.
        if (pluginMode && !isCompactionTrigger && !hasCompactionPrompt(parsed.input)) reconcilePluginFoldCallIds(session, msgs);
        // [#1921] re-anchor fold coverage onto churned-but-same messages
        // before the #1195 snapshot, so covered ids surviving a client
        // re-serialization stay covered (src/fold-reconcile.ts).
const foldMode = resolveFoldReconcileMode(process.env, opts.compress.reconcile);
reconcileFoldCoverage(session, msgs, { mode: foldMode, sessionId, log, markerStripped: markerArtifactCount(markerCounts), inboundMessageCount, storedMessages: foldMode === "off" ? undefined : storedMessagesFor(session, sessionId, msgs), storedRowLookup: foldMode === "off" ? undefined : storedRowLookupFor(sessionId) });
        if (!isCompactionTrigger) {
            noteSystemPromptFingerprint(session, responsesClientSystem, { sessionId, log });
            // #2867: the mode-independent twin — lets the ledger classify a
            // forwarded-system flip as host-side vs proxy-projection-side.
            noteCanonicalSystemFingerprint(session, canonicalSysDev);
        }
        // #1195: pre-turn snapshot of the fold's covered ids — syncBlocks inside
        // processTurn may deactivate fully-drifted blocks, erasing them.
        const foldCoveredBefore = session.stats.pendingFoldUsage === true
            ? coveredRealHistoryIds(session.state.blocks)
            : null;
        // #3222: BEFORE processTurn — its hide-compress-calls node removes
        // inactive call+result pairs inside, which would strip the anchors
        // this pass needs (the leak applies to the bare name too).
        reasoningPlan = planReasoningDrop(renderMsgs, reasoning, isStrictReasoningEcho(session, upstreamOrigin, modelIdOf(parsed)));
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
            renderTags, contentStore: contentStoreOf(session),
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
        if (foldCoveredBefore !== null && !isCompactionTrigger && msgs.length >= REWRITE_MIN_INCOMING_TOTAL) {
            const gap = foldCoverage(foldCoveredBefore, msgs.map((m) => m.id));
            if (gap) log("warn", `[${sessionId}] [acp-drift] fold coverage mismatch: ${gap.matched}/${gap.expected} covered message id(s) present in resent history — ${gap.expected - gap.matched} covered id(s) missing from resent history — mutation (content edit invalidates content-hash refs, fold silently lost) or client-side deletion/truncation (benign, message no longer on the wire); observability complement to the #1328 overflow rescue (#1195)`);
        }
        storeEffectiveAbsorb(session, loopConfig);
        storeEffectiveBlockOps(session, loopConfig);
        storeEffectiveRules(session, config);
        turn.messages = applyAbsorbView(turn.messages, session.state, loopConfig, tokenCount);
        turn.messages = attachSubagentSessions(turn.messages, session);
        // Drop sub-viability fragments before any consumer sees them: a tiny
        // range in the list makes batched compress attempts fail atomically
        // (kernel validates the whole batch). Mirrors billion-context-pi.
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
        log("info", diagTagSummary(turn.messages, sessionId, renderTags));
        // #2155: a self-heal-suppressed session stops nagging. #3004: the decide
        // ladder's fallback is the ONE exception — it is the failure-recovery path
        // and must reach the model even while suppression is latched, or the two
        // mechanisms dead-lock (suppression gates this flag, which gates the branch
        // that breaks it; release waits on compression only a nudge could prompt).
        // Self-limiting: consumeFallback resets on the same round, so at most one
        // advisory punches through per 3 consecutive decision failures.
        const decideTier1Arm = decide !== undefined && !!turn.nudge && turn.nudge.tier === 1 && turn.nudge.breakdown.emergencyOverride !== 1;
        const decideFallbackOverride = decideTier1Arm && ladderMode(session.metadata) === "fallback";
        const nudgeEligible = opts.compress.injectNudge && !!turn.nudge && compressSurfaceOn && !isCompactionTrigger && (!nudgeSuppressed(session) || decideFallbackOverride) && !compressBreakerArmed(session) && !(autoFoldEngaged(loopConfig, session) && growthFoldingArmed(loopConfig, codexLane && codexCompactMode() === "intercept" ? loopConfig.modelContextLimit * CODEX_COMPACT_HEALTH_RATIO : undefined, autoFoldFloor(session)));
        // #3461: pressure admitted by every standing gate but held by the backoff
        // is still an active nudge round — self-heal credit (#2155/#3004) must
        // not starve because we chose not to re-inject this round.
        const emergencyPressureHeld = nudgeEligible && !!turn.nudge && !turn.nudge.shouldInject && emergencyNudgeForConfig(turn.nudge, loopConfig);
        // #3482 Step 2.5: the ONE nudge gate (lane-decisions). The responses lane's
        // two DELIBERATE differences are explicit inputs: the compaction
        // trigger (#2155/#2432 — a trigger request never carries the nudge)
        // and the codex-intercept health window (#2774).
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
            compactionTrigger: isCompactionTrigger,
            suppressionBypassed: !nudgeSuppressed(session) || decideFallbackOverride,
            breakerArmed: compressBreakerArmed(session),
            breakerRescue: breakerRescueGrant(session, modelWantsIt),
            autoFoldEngaged: autoFoldEngaged(loopConfig, session),
            growthFoldingArmed: growthFoldingArmed(loopConfig, codexLane && codexCompactMode() === "intercept" ? loopConfig.modelContextLimit * CODEX_COMPACT_HEALTH_RATIO : undefined, autoFoldFloor(session)),
            modelWantsIt,
        });
        const caLine = recordNudgeObservation(sessionId, turn, tokenCount, config.modelContextLimit, willInjectNudge, decideTier1Arm && !decideFallbackOverride, surfaceOffDetail(laneDecisions, opts.compress.injectTool));
        if (caLine) log("info", caLine);
        log("info", diagNudge(turn, sessionId, tokenCount, config.modelContextLimit, parsed.model, willInjectNudge, decideTier1Arm && !decideFallbackOverride, surfaceOffDetail(laneDecisions, opts.compress.injectTool)));
        // #9121: the ledger records ONLY the real conversation core. The ordering
        // repair mints OUTBOUND-ONLY turn separators (acp_turn_sep_*) into its
        // OUTPUT for the wire; those markers must never be booked into egress_flow
        // (a position-scoped id re-minted per turn -> rid inflation, #9029
        // collisions, ts drift). So the record uses `coreForRecord` — the repair
        // INPUT, which by construction contains no separators — while the repair
        // OUTPUT (processedMessages / laneCore) feeds the wire only. Separators are
        // therefore never GENERATED into the recorded body, not stripped after the
        // fact. (src/turn-separator.ts OUTBOUND-ONLY contract.)
        // #9160: splice the untouched ledger seed back so downstream consumers
        // keep seeing the FULL view (byte-identical to the full pass).
        const kernelView = egressSpliceKernelView(renderMsgs, egTailFrom, egIncremental, turn.messages);
        const coreForRecord = applyReasoningDrop(stripKernelSummaries(kernelView, turn.state), reasoningPlan, log, sessionId);
        const ordered = repairResponsesAssistantOrdering(coreForRecord, originalMessages);
        processedMessages = ordered.messages;
        separatorSlots = ordered.slots;
        // #3477: consume the announced native-compaction boundary (pi session_compact
        // → /__bili/plugin/compact → markCompactionBoundary) exactly once, after the
        // post-compaction history was processed: archives the deactivated blocks,
        // prunes obsolete refs, clears pending. No-op when the boundary is absent or
        // already consumed. Skipped on a compaction-generation request (trigger/prompt
        // form) so that turn cannot eat an unrelated pending marker.
        if (compactForm === undefined) {
            applyCompactionArchive(session, activeBefore, new Set(msgs.map((m) => m.id)), log);
        }
        reapOrphansLogged(session, msgs, log, sessionId);
        // #7398 all-lanes (ruling 7439-4): serve this turn's outbound core
        // from the egress op-log before the item rebuild — the recorded bytes
        // are this session's server truth. Compaction-generation turns
        // (trigger/prompt form) are transient, like title-gen, and are not
        // recorded nor served.
        let laneCore = processedMessages;
        // #8312 POST-KERNEL RECORD + SERVE-FROM-LOG: record the kernel's
        // output (fold atomically with the block ledger — discussions/8312),
        // then serve this turn's outbound from the recorded rows. The swap
        // itself moved pre-kernel (the seam above); record-only and
        // bootstrap turns keep their default outbound bytes (no regression).
        // System text is the lane's stable parts (the developer block is
        // injected below and rebuilt live every turn — recording it would
        // churn the system row).
        if (!egressSide && egressPlaneGateOn()) {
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
                    incrementalResend: egressIncrActive,
                    // #8856: the citation tag is minted at record time
                    // (stampEgressOpCitations in the storage layer) — the
                    // conversation goes in as-is; the old serve-time stamper
                    // (stampEgressCitations) is retired with the issue's three
                    // defects (res untagged / idless exemption dead / stamped
                    // rid ≠ recorded rid).
                    // #9121: record the pre-repair CORE (coreForRecord). It is the
                    // repair's INPUT, so it never contains the ordering repair's
                    // OUTBOUND-ONLY turn separators (src/turn-separator.ts contract) —
                    // they are minted only into the wire view (processedMessages /
                    // laneCore) above. The serve-from-log swap below re-repairs the
                    // rebuilt view so the wire keeps its separators.
                    conversation: coreForRecord,
                    systemText: projection.systemParts.join("\n\n"),
                    log,
                    blockLedger: egressBlockLedgerFor(session),
                    armed: egressArmed,
                    // 2026-12-10 (owner ruling — previous_response_id as identity anchor): the chain
                    // declaration rides the body; the storage layer faults it
                    // (400 + chain_anchor_unresolved, nothing recorded) when
                    // this turn's diff would rewrite or retire ledger rows —
                    // an unverifiable anchor and a corrupting tail-only
                    // record in one check (see recordEgressTurn chainDeclared).
                    // A clean full resend carrying the id is unaffected.
                    chainDeclared: typeof parsed.previous_response_id === "string" && parsed.previous_response_id !== "",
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
                        // #9121: the record above stripped the ordering separators,
                        // so the rebuilt view has none. Re-run the ordering repair
                        // on it: the separators land back on the SERVE view (the
                        // wire keeps its legal shape) and separatorSlots is
                        // re-minted in the same pass — collectSeparatorManifest
                        // below matches carriers by object identity against the
                        // final wire array, so the slots MUST come from this repair,
                        // not the pre-record one. withoutTurnSeparators also heals
                        // legacy ledgers that still carry acp_turn_sep_* rows.
                        const reRepaired = repairResponsesAssistantOrdering(withoutTurnSeparators(rebuilt), originalMessages);
                        laneCore = reRepaired.messages;
                        separatorSlots = reRepaired.slots;
                    }
                }
            }
        }
        rebuiltInput = patchResponsesInput(projection, laneCore);
        if (Array.isArray(rebuiltInput)) rebuiltInput = mergeAdjacentConfigurationUpdates(hoistTrappedToolItems(rebuiltInput));
        // #3400: the Responses steady path rebuilds items from the RAW parsed
        // input (patchOriginalItem), so BiliMessage-level modifications never
        // reach it — rescale at item level instead. Outbound copies only.
        if (Array.isArray(rebuiltInput)) rebuiltInput = (await applyImageRescaleItems(rebuiltInput as unknown[], { session, sessionId, log, maxDim: imageRescaleMaxDim(), toolArmed: imageRescaleToolArmed(session) })) as ResponseInputItem[];
        // Fallback path: when the echo did NOT come back this turn (client
        // dropped it / restarted), the history-borne handoff is absent and the
        // forge-time captured summaries are re-injected into the developer
        // message so the pre-compaction content is never lost. When the echo
        // DID come back, the replacement message carries the summaries and
        // the injection is suppressed to avoid duplicating them.
        const forgedSummaries = echoReplaced
            ? []
            : (session.metadata.codexForgedSummaries as string[] | undefined) ?? [];
        // #1881: the NEVER-echo prohibition follows the rendered tags, not the tool switch.
        const tagsOnlyPrompt = !compressSurfaceOn && !isCompactionTrigger && !knobNoCompressPrompt() && !knobRenderNone()
            ? buildAcpTagsOnlyPrompt(responsesTextProtocol ? "hybrid" : "function", prompts, messageTimestampSections(surface?.promptSections, responsesTextProtocol ? "hybrid" : "function"))
            : "";
        // #4305: standing generation-boundary note — byte-stable once detected;
        // never on a compaction-trigger passthrough (renderTags="none" there).
        const genBoundaryActive = detectGenerationBoundary(session, processedMessages, log);
        if (compressSurfaceOn && !isCompactionTrigger && !knobNoCompressPrompt()) {
            const prompt = withProjectAttribution(withMcpDialectNote(withMarkerIntegrityNote(withSummaryBudgetNote(responsesTextProtocol ? buildCompressHybridSystemPrompt(prompts, messageTimestampSections(conversationPromptSections(surface?.promptSections, externalSummaryEnabled(config)), "hybrid")) : buildCompressSystemPrompt(prompts, messageTimestampSections(conversationPromptSections(surface?.promptSections, externalSummaryEnabled(config)))), externalSummaryEnabled(config)), visibilityMarkers), laneDecisions.mcpDialect, blockOpsActive));
            const devParts = [...projection.systemParts, ...forgedSummaries, prompt];
            if (genBoundaryActive) devParts.push(GENERATION_BOUNDARY_NOTE);
            if (absorbActive) devParts.push(buildAbsorbSystemPrompt(absorbToolName(loopConfig)));
            if (blockOpsActive) devParts.push(buildBlockOpsSystemPrompt(responsesTextProtocol ? "hybrid" : "function"));
            const devContent = joinResponsesSystemSections(devParts);
            responsesDevContent = devContent;
            if (forgedSummaries.length > 0) log("debug", `[${sessionId}] [inject] ${forgedSummaries.length} captured summary block(s) re-injected into developer message`);
            rebuiltInput = injectResponsesDeveloperMessage(rebuiltInput, devContent, projection.headRole ?? "developer");
            if (!knobNoInjectTool() && injectTools) {
                // #1712: decompress's startId/endId execute only on CCR-armed
                // sessions (#1179) — serve the no-range schema otherwise.
                const ccrOn = ccrEnabled(session);
                const respExtra = [...(absorbActive ? [absorbTools.responses] : []), ...(rulesActive ? [RULE_TOOL_RESPONSES] : []), ...(ccrOn ? [retrieveToolsFor(retrieveToolName(session)).responses] : []), ...(imageRescaleToolArmed(session) ? [READ_ORIGINAL_IMAGE_TOOL_RESPONSES] : []), ...(blockOpsActive ? blockOps.responses : [])];
                toolsOut = responsesTextProtocol
                    ? injectResponsesTool(parsed.tools, [...(ccrOn ? BILI_ACP_READONLY_TOOLS_RESPONSES : BILI_ACP_READONLY_TOOLS_RESPONSES_NO_RANGE), ...(blockOpsActive ? blockOps.responses : [])], surface?.toolPrompts, externalSummaryEnabled(config))
                    : injectResponsesTool(parsed.tools, respExtra.length > 0 ? [...(ccrOn ? BILI_ACP_TOOLS_RESPONSES : BILI_ACP_TOOLS_RESPONSES_NO_RANGE), ...respExtra] : (ccrOn ? BILI_ACP_TOOLS_RESPONSES : BILI_ACP_TOOLS_RESPONSES_NO_RANGE), surface?.toolPrompts, externalSummaryEnabled(config));
            }
        } else if (tagsOnlyPrompt !== "" || projection.systemParts.length > 0 || forgedSummaries.length > 0) {
            const devContent = joinResponsesSystemSections([...projection.systemParts, ...forgedSummaries, ...(tagsOnlyPrompt !== "" ? [tagsOnlyPrompt] : []), ...(genBoundaryActive && !isCompactionTrigger ? [GENERATION_BOUNDARY_NOTE] : [])]);
            responsesDevContent = devContent;
            if (forgedSummaries.length > 0) log("debug", `[${sessionId}] [inject] ${forgedSummaries.length} captured summary block(s) re-injected into developer message`);
            rebuiltInput = injectResponsesDeveloperMessage(rebuiltInput, devContent, projection.headRole ?? "developer");
        }
        if (sysNotes.length > 0) {
            const inputItems: ResponseInputItem[] = typeof rebuiltInput === "string"
                ? [{ type: "message", role: "user", content: rebuiltInput }]
                : rebuiltInput;
            for (const text of sysNotes) {
                inputItems.push({ type: "message", role: "user", content: text });
            }
            rebuiltInput = inputItems;
        }
        // A nudge appended after a trailing `compaction_trigger` would break
        // the upstream's "must be the final input item" requirement and is
        // redundant — the native compact IS the compression. Otherwise injected
        // in BOTH modes (#451): plugin agents supply the ACP tools but have no
        // nudge channel of their own, so this proxy-side nudge is the proactive
        // trigger (preflight alone fires only at the hard limit). Ephemeral user
        // message — not persisted, prefix-cache-anchor safe.
        if (willInjectNudge && turn.nudge) {
            // #2228: model-decided timing (see prepareAnthropic for the policy):
            // gentle/over-limit T1 arms ask the model first; EMERGENCY and
            // tier>=2 keep the legacy advisory.
            const useDecide = decide !== undefined && turn.nudge.tier === 1 && turn.nudge.breakdown.emergencyOverride !== 1;
            if (useDecide && ladderMode(session.metadata) === "fallback") {
                consumeFallback(session.metadata);
                try {
                    const rendered = renderNudgeText(turn.nudge, prompts, surface?.nudgeSections, "responses");
                    const renderedWithPayload = rendered.text;
                    if (rendered.text) {
                        const inputItems: ResponseInputItem[] = typeof rebuiltInput === "string"
                            ? [{ type: "message", role: "user", content: rebuiltInput }]
                            : rebuiltInput;
                        inputItems.push({ type: "message", role: "user", content: withBreakerRescueSuffix(session, withMarkerIntegrityNote(withSummaryBudgetNote(withFirstSightDrain(renderedWithPayload, turn.nudge.reason, externalSummaryEnabled(config)), externalSummaryEnabled(config)), visibilityMarkers)) });
                        rebuiltInput = inputItems;
                        log("debug", `[${sessionId}] [inject] ephemeral nudge appended as trailing user turn (${rendered.text.length} chars)`);
                        nudgeOutcome = "injected";
                    } else {
                        nudgeOutcome = "skipped";
                    }
                } catch (err) {
                    // #9072-L2: a render throw is NOT a silent skip — the
                    // legitimate empty-nudge case is the else branch above; a
                    // failure here must be loud like every other nudge outcome
                    // (the decision path logs too).
                    log("warn", `[${sessionId}] [acp-nudge] renderNudgeText failed (responses) — nudge injection skipped: ${err instanceof Error ? err.message : String(err)}`);
                    nudgeOutcome = "skipped";
                }
            } else if (useDecide) {
                const ranges = turn.nudge.compressibleRanges ?? [];
                // Mirror the post-try strict-echo repair on the stable prefix so
                // the side call's bytes match the main request's cache line.
                const stableItems: ResponseInputItem[] = typeof rebuiltInput === "string"
                    ? [{ type: "message", role: "user", content: rebuiltInput }]
                    : normalizeStrictEchoResponsesInput([...rebuiltInput], isStrictReasoningEcho(session, upstreamOrigin, modelIdOf(parsed)), log, sessionId);
                const sideBody: Record<string, unknown> = { ...parsed, input: [...stableItems, { type: "message", role: "user", content: buildDecisionPrompt(ranges) }], tools: toolsOut, stream: false, max_output_tokens: decide.maxTokens };
                stripDecisionReasoningFields("responses", sideBody);
                const outcome = await runNudgeDecision({ req, opts, protocol: "responses", sideBody, session, log });
                if (outcome.kind === "yes") {
                    const span = resolveDecisionRange(outcome, ranges);
                    if (span) {
                        const inputItems: ResponseInputItem[] = typeof rebuiltInput === "string"
                            ? [{ type: "message", role: "user", content: rebuiltInput }]
                            : [...stableItems];
                        inputItems.push({ type: "message", role: "user", content: withBreakerRescueSuffix(session, withMarkerIntegrityNote(withSummaryBudgetNote(withFirstSightDrain(buildDirectiveText(span.startRef, span.endRef, outcome.topic), turn.nudge.reason, externalSummaryEnabled(config)), externalSummaryEnabled(config)), visibilityMarkers)) });
                        rebuiltInput = inputItems;
                        log("debug", `[${sessionId}] [inject] compress directive appended as trailing user turn`);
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
                    const rendered = renderNudgeText(turn.nudge, prompts, surface?.nudgeSections, "responses");
                    const renderedWithPayload = rendered.text;
                    if (rendered.text) {
                        const inputItems: ResponseInputItem[] = typeof rebuiltInput === "string"
                            ? [{ type: "message", role: "user", content: rebuiltInput }]
                            : rebuiltInput;
                        inputItems.push({ type: "message", role: "user", content: withBreakerRescueSuffix(session, withMarkerIntegrityNote(withSummaryBudgetNote(withFirstSightDrain(renderedWithPayload, turn.nudge.reason, externalSummaryEnabled(config)), externalSummaryEnabled(config)), visibilityMarkers)) });
                        rebuiltInput = inputItems;
                        log("debug", `[${sessionId}] [inject] ephemeral nudge appended as trailing user turn (${rendered.text.length} chars)`);
                        nudgeOutcome = "injected";
                    } else {
                        nudgeOutcome = "skipped";
                    }
                } catch (err) {
                    // #9072-L2: a render throw is NOT a silent skip — the
                    // legitimate empty-nudge case is the else branch above; a
                    // failure here must be loud like every other nudge outcome
                    // (the decision path logs too).
                    log("warn", `[${sessionId}] [acp-nudge] renderNudgeText failed (responses) — nudge injection skipped: ${err instanceof Error ? err.message : String(err)}`);
                    nudgeOutcome = "skipped";
                }
            }
        } else if (emergencyPressureHeld) {
            nudgeOutcome = "gated";
        }
        transformOk = true;
    } catch (err) {
        // #8970 (review ISSUE-1): a hard fault rethrown below kills prepare
        // before any reply/finalizeStream can settle the deferred batch; drop
        // it here so the client's retry of the same tail is not blocked by a
        // zombie pending until restart.
        if (preparedEgressHandle !== undefined) { clearEgressPending(preparedEgressHandle); preparedEgressHandle = undefined; }
        // #6181 B1: the R3 identity fault is a HARD reject, not a degrade —
        // rethrow it to the server funnel (400 + x-bili-snapshot:identity)
        // BEFORE the generic 503; zero kernel side effects by construction
        // (it throws before processTurn).
        if (err instanceof FoundationRejectError) throw err;
        // Envelope fault (malformed / re-anchor): hard 400 with the
        // x-bili-env-fault marker — the client keeps its ack and re-appends (`create` is fenced on a live ledger). Never
        // the generic forward (the envelope turn has no usable legacy
        // fallback: its authority IS the envelope).
        if (err instanceof EnvelopeRejectError) throw err;
        // Ruling 7439-5 (C3, PR #7684): an unreadable op-log on an armed turn
        // is a HARD fail (500 + x-bili-egress: unreadable) — the generic
        // forward below would send the CLIENT'S bytes, which the ruling
        // forbids (the openai lane already rethrows this exact error).
        if (err instanceof EgressAuthorityRejectError) throw err;
        // #8966: an ENGAGED incremental-resend assemble failure is a hard fail
        // (500 + x-bili-egress: incremental) — NOT a silent forward of the
        // half-built body (rebuiltInput would stay the null-marker, forwarding
        // input: null). Also revives the round-4 wire-rebuild throw above.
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
        // into rebuiltInput (parsed.input is the null-marker at the time
        // rebuiltInput was bound), so "forwarding unchanged" would emit
        // input:null. Re-decode the client's real input.
        if (incrHit !== undefined && !Array.isArray(rebuiltInput) && typeof rebuiltInput !== "string") {
            // Strip the re-decoded bytes so echoed ACP panels / marker reports
            // can't leak upstream — same #7884 invariant as the F-B re-decode.
            const reb = JSON.parse(await incrHit.body.fullText()) as ResponsesRequestBody;
            stripRawStage(reb, "responses");
            rebuiltInput = reb.input;
        }
        processedMessages = [];
    }

    // E2 compaction forms: codex's native remote-compaction request (final
    // input item is compaction_trigger) — and, since #3008, the LOCAL inline
    // auto-compact that travels as an ordinary turn opening with codex's
    // SUMMARIZATION_PROMPT template (prompt form). When the kill-switch is
    // on, the client is codex, and the safety gate passes, forge a success
    // reply and skip upstream — a deterministic handoff to the ACP state
    // instead of a foreign compaction blob (the prompt form alone otherwise
    // re-caches the full unfolded history, 720k tokens in the #3008 incident).
    let codexForge: Prepared["codexForge"] | undefined;
    if (transformOk
        && compactForm !== undefined
        && codexCompactMode() === "intercept"
        && isCodexHost(req.headers) // #3686: host policy, not wire profile
        && codexCompactGate(session, config.modelContextLimit, transformOk)) {
        const summaries = session.state.blocks.filter((b) => b.active).map((b) => b.summary);
        const prevForged = session.metadata.codexForgedSummaries as string[] | undefined;
        const captured = mergeForgedSummaries(prevForged, session.state.blocks);
        if (captured.length !== (prevForged?.length ?? 0)) {
            session.metadata.codexForgedSummaries = captured;
            markDirty(session);
        }
        // Codex recomputes its ledger from the next real request, but the
        // usage we mint here must not read as an empty context: fall back to
        // estimating the payload itself when lastInputTokens is stale/zero.
        // The reply honors parsed.stream (JSON body when not streaming).
        const est = defaultCountTokens(typeof parsed.input === "string" ? parsed.input : JSON.stringify(parsed.input ?? ""));
        const total = Math.max(session.stats.lastInputTokens, est, 1);
        codexForge = compactForm === "trigger"
            ? {
                kind: "trigger",
                ...buildTriggerForgeBody(summaries.join("\n\n"), { inputTokens: total, outputTokens: 0, totalTokens: total }, stream),
            }
            : {
                kind: "prompt",
                ...buildPromptForgeBody(summaries.join("\n\n"), { inputTokens: total, outputTokens: 0, totalTokens: total }, stream),
            };
        log("info", `[${sessionId}] codex compact intercepted (${compactForm} form); forged ${stream ? "SSE" : "JSON"} with ${summaries.length} block summary(s), upstream not contacted`);
    }

    // #1479: Responses-wire twin of the #762 repair — fold + kernel round-trip
    // can leave a tool-call run without its reasoning item. Repair BEFORE the
    // sentinel sees the array (a normalized body must not fire its own canary).
    if (Array.isArray(rebuiltInput)) rebuiltInput = normalizeStrictEchoResponsesInput(rebuiltInput, isStrictReasoningEcho(session, upstreamOrigin, modelIdOf(parsed)), log, sessionId);
    const rebuilt: ResponsesRequestBody = { ...parsed, input: rebuiltInput, tools: toolsOut };
    warnResponsesReasoningPairs(Array.isArray(rebuiltInput) ? rebuiltInput : [], log, sessionId);
    if (!isCompactionTrigger) {
        clampOutgoingOutput(rebuilt as Record<string, unknown>, "max_output_tokens", { systemText: (responsesProjection?.systemParts ?? []).join("\n"), tools: toolsOut, processedMessages, lastInputTokens: session.stats.lastInputTokens, lastInputTokensSource: session.stats.lastInputTokensSource, nativeWindow, headroomWindow: config.modelContextLimit, imageTokens: imageReserveFor(session, "responses", rebuilt, opts, billingUpstream ?? upstreamOrigin), kFactor: currentCalibrationFactor(session.stats, session.metadata?.lastModel), kOrigin: session.stats.calibratedEstimateOrigin, origin: billingUpstream ?? upstreamOrigin, ledgerFloorTokens: dshLedgerFloorTokens(session.metadata), knownOutputCeiling: resolveKnownOutputCeiling(req.headers, parsed as Record<string, unknown>, opts.routes, billingUpstream ?? upstreamOrigin, opts.sessionHeader, modelIdOf(parsed)) }, sessionId, log, (c) => { session.stats.lastOutputClamp = { ...c, at: Date.now() }; });
    }
    // Route with the upstream THIS request goes to — session.meta.upstreamOrigin
    // is first-wins and would keep injecting pck toward a relay we switched
    // away from (same class of bug as the compressProtocol fix above, #286).
    const promptCacheKey = resolvePromptCacheKey(
        rebuilt.prompt_cache_key,
        identity,
        effectivePromptCacheRouting(opts.promptCache),
        upstreamOrigin,
        sessionId,
    );
    if (promptCacheKey && !rebuilt.prompt_cache_key) rebuilt.prompt_cache_key = promptCacheKey;
    // #3813: mirror the OpenAI lane's #2645 ablation consult — once an egress
    // origin+model is A/B-confirmed to reject prompt_cache_key, drop it here too
    // (client-supplied or injected) so each turn stops re-paying a 400 + retry.
    if (pckKeyAbated(billingUpstream, upstreamOrigin, modelIdOf(parsed))) delete rebuilt.prompt_cache_key;
    // This adapter is stateless: we replay the FULL conversation in `input`.
    // Strip Responses' native chaining field so the upstream does not resolve
    // stored server-side state ON TOP of the input we already sent (which would
    // duplicate history for clients that use store:true + chaining). Empirically
    // codex sends store:false and never sets previous_response_id, so this is a
    // no-op for codex — kept defensively for any client that does chain. Set
    // ACP_KEEP_RESPONSE_ID=1 / compat.keepResponseId=true to preserve it (diagnostic only). `instructions`
    // was already lifted into the developer message at input[1]; forwarding it
    // again here double-sends it and violates the responses_lite contract
    // (top-level instructions must stay empty for code_mode tool exposure).
    // #1954: stripping is only lossless when input already holds the full
    // conversation. Warn when we strip a non-empty id so a native-chaining
    // (delta) continuation that loses its history is visible, not silent 200s.
    if (!knobKeepResponseId()) {
        const chainWarn = strippedResponseIdWarning(rebuilt.previous_response_id);
        if (chainWarn) log("warn", `[${sessionId}] ${chainWarn}`);
        delete rebuilt.previous_response_id;
    }
    delete rebuilt.instructions;
    // Same rationale as prepareOpenai: strip the OpenAI-host-only cache
    // directive; keep prompt_cache_key. Sent by hermes' codex transport and
    // by any PI_CACHE_RETENTION=long client.
    delete (rebuilt as Record<string, unknown>).prompt_cache_retention;
    // Log the final tools we forward upstream so we can confirm ACP tools are
    // present. Distinguishes "compress" (top-level function) from Codex
    // namespace items (type:namespace/custom).
    if (opts.debug) {
        const fwdTools = (Array.isArray(toolsOut) ? toolsOut : []).map((t) => {
            const r = t as Record<string, unknown>;
            const sub = Array.isArray(r.tools) ? `(${r.tools.length} sub)` : "";
            return `${r.type as string}:${(r.name as string) ?? "?"}${sub}`;
        });
        log("info", `[${sessionId}] responses forward tools=[${fwdTools.join(",")}] injectTool=${injectTools}${pluginMode ? " (plugin mode: wire injection suppressed)" : ""} NO_INJECT_TOOL=${knobNoInjectTool()} NO_COMPRESS_PROMPT=${knobNoCompressPrompt()}`);
    }
    // #532: measure the outbound developer(system)+tools overhead for the panel.
    // On this wire the leading system rides the injected developer message
    // outside the fold space; #4166 made mid-history sys/dev items real cores,
    // so the message estimators below classify them like every other message.
    const loadedToolTokens = countLoadedToolTokens(rebuilt);
    if (transformOk) {
        session.metadata.systemPromptTokens = countSystemAndToolsTokens(responsesDevContent ?? "", toolsOut) + loadedToolTokens;
        const catalogTokens = defaultCountTokens(JSON.stringify(toolsOut ?? []));
        const visibleTokens = defaultCountTokens(JSON.stringify(modelVisibleTools(toolsOut)));
        if (catalogTokens >= 50_000 || catalogTokens !== visibleTokens || loadedToolTokens > 0) {
            log("info", `[${sessionId}] tool-budget catalog~${catalogTokens} visible~${visibleTokens} loaded~${loadedToolTokens} instruction~${defaultCountTokens(responsesDevContent ?? "")} tokens (estimates; definitions preserved)`);
        }
    }
    // #728: record this turn's outbound payload upper bound as the fallback
    // token source for upstreams that never report usage (see effectiveTokenCount).
    // Compaction-trigger requests are the compression mechanism itself — no
    // incremental decision hangs off them, so don't leave a stale reading.
    if (!isCompactionTrigger) {
        // One tree walk shared by both calibers (see the anthropic lane).
        const imageReserve = imageReserveFor(session, "responses", rebuilt, opts, billingUpstream ?? upstreamOrigin);
        session.stats.localInputEstimate = estimateCoreMessagesUpper(processedMessages.length > 0 ? processedMessages : originalMessages)
            + countSystemAndToolsTokens(responsesDevContent ?? "", toolsOut)
            + loadedToolTokens
            + imageReserve;
        // #1933 F1: billed-caliber twin (chars/4) for the k̂ learning pair —
        // see the anthropic-lane counterpart above. #4166: mid-history sys/dev
        // items are cores now, so both estimators see the same wire set the
        // preflight base measures.
        session.stats.lastLocalTextEstimate = estimateCoreMessages(processedMessages.length > 0 ? processedMessages : originalMessages)
            + countSystemAndToolsTokens(responsesDevContent ?? "", toolsOut)
            + loadedToolTokens
            + imageReserve;
        const responsesPairOrigin = billingUpstream ?? upstreamOrigin;
        if (responsesPairOrigin) session.stats.lastLocalTextEstimateOrigin = responsesPairOrigin;
    }
    // #3397 durability-before-render (see prepare-anthropic.ts): rows durable NOW, before the model call.
    getStore().ingestRowsNow(session);
    // #5874 P2-final: the in-request snapshot flush above already persisted
    // this revision; re-arm the debounce only if the session mutated since
    // (stats probes land at the next flush) or the flush never landed.
    if (!snapFlush || !snapFlush.ok || (session.revisionEpoch ?? 0) !== snapFlush.epoch) markDirty(session);
    // #564/#2627: ONE serialization of the outbound body. The same string is
    // both what we send and what the separator manifest binds to, so the claims
    // can never be attributed to a body that differs by even one byte.
    const sentBodyStr = JSON.stringify(rebuilt);
    const separatorManifest = collectSeparatorManifest(
        Array.isArray(rebuiltInput) ? rebuiltInput : undefined,
        separatorSlots,
        sentBodyStr,
    );
    if (nudgeOutcome === "injected") recordNudgeInject(session, nudge);
    return {
        body: sentBodyStr,
        parsedBody: rebuilt,
        session,
        processedMessages,
        originalMessages,
        judgeBaseline,
        ...(separatorManifest !== undefined ? { separatorManifest } : {}),
        responsesProjection,
        // Plugin envelope ack (4-lane): the client anchors its NEXT turn on
        // this ack (<base_rid>); absent/unparseable on a 200 → it keeps
        // the prior boundary and re-appends (#8738 keeps the ack; a create on a
        // live ledger is fenced — never a silent re-create).
        responseExtraHeaders: (() => {
            // The armed authority turn (plugin AND proxy alike) gets the ack; the
            // server-side egress_base_rid pointer (buildAck's setEgressBaseRid) stays
            // current. Internal fallback lanes are unarmed and do not ack.
            // #8970 ISSUE-2 (narrow, self-healing - no code fix): the pending-aware
            // base can name a rid that is not booked yet (a deferred turn still in
            // flight, or one that failed and dropped its pending). buildAck advances
            // the base over the pending max (#8994 idless flow anchors on res-tags,
            // no envelope echo), so a stale anchor converges on the next booked turn.
            // Never terminal.
            const ack = egressArmed && egressRecordOk ? buildAck(sessionId, egressPendingMaxRid) : undefined;
            return ack !== undefined ? { ...(msgidModeHeaders ?? {}), [ENV_ACK_HEADER]: ack } : msgidModeHeaders;
        })(),
        systemNotes: sysNotes,
        protocol: "responses",
        egressPendingHandle: preparedEgressHandle,
        stream,
        compressInjected: injectTools && !isCompactionTrigger,
        pluginMode,
        mcpDialectNote: laneDecisions.mcpDialect,
        responsesTextProtocol,
        nudge,
        nudgeOutcome,
        nudgeStampsBefore: nudgeOutcome === "injected" ? nudgeStampsBefore : undefined,
        prompts,
        surface,
        renderTags,
        resetAfterSuccess: isCompactionTrigger,
        codexForge,
        dropReasoning: (msgs: BiliMessage[]) => applyReasoningDrop(msgs, reasoningPlan, log, sessionId),
    };
}


export function prepareResponsesCompact(
    body: Buffer,
    parsed: ResponsesRequestBody,
    session: Session,
    req: http.IncomingMessage,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
): Prepared {
    ++session.stats.requests;
    // #6539 KDD #17: the msgid carriers ride the body on the PLUGIN-lane
    // chained rounds that take THIS verbatim path (the main /responses
    // pipeline strips them in prepareResponses; this function bypasses it,
    // so the strip must live here too). Mutate `parsed` (same as the main
    // pipeline) and force a rebuilt body whenever a field was present —
    // the raw-buffer fallback would otherwise forward the carrier verbatim.
    const hadMsgIdFields =
        Object.prototype.hasOwnProperty.call(parsed, MSG_IDS_BODY_FIELD) ||
        Object.prototype.hasOwnProperty.call(parsed, MSG_SEQS_BODY_FIELD);
    delete (parsed as unknown as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    delete (parsed as unknown as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
    // A bili-forged compaction item is never for the upstream (it carries our
    // sentinel blob) — strip it on every forwarding path, same as the normal
    // /responses pipeline does.
    const cleaned = Array.isArray(parsed.input) ? stripBiliCompactionItems(parsed.input) : parsed.input;
    const stripped = hadMsgIdFields || (Array.isArray(parsed.input) && cleaned.length !== parsed.input.length);
    const forgeBody: ResponsesRequestBody = { ...parsed, input: cleaned };
    const base: Prepared = {
        body: stripped ? Buffer.from(JSON.stringify(forgeBody)) : body,
        session,
        processedMessages: [],
        originalMessages: [],
        protocol: "responses",
        stream: parsed.stream === true,
        compressInjected: false,
        resetAfterSuccess: true,
    };
    // #332: gate preconditions BEFORE the transform — when they fail the
    // request passes through verbatim without running processTurn (no state
    // mutation as a side effect of a compact that will not be intercepted).
    // #3686: host policy, not wire profile — declared plugin hosts are exempt.
    if (codexCompactMode() !== "intercept" || !isCodexHost(req.headers) || !Array.isArray(parsed.input)
        || !codexCompactGatePre(session, config.modelContextLimit)) {
        return base;
    }
    // The state commit below is all-or-nothing: every non-forge path restores
    // the pre-turn state so a passthrough compact is not raced against a
    // half-applied fold (the upstream's own compaction boundary is handled by
    // markNativeCompactionBoundary + rebase instead).
    const prevState = session.state;
    const prevStore = session.contentStore;
    const prevStoreDirty = session.contentStoreDirty === true;
    // E2 endpoint form: /responses/compact. When the gate passes, run the same
    // fold pipeline as a normal turn and forge the compacted history as
    // {"output": [...]} — a deterministic handoff to the ACP state instead of a
    // foreign compaction blob.
    let transformOk = false;
    try {
        const projection = responsesToCore(forgeBody, { egressPlaneOn: egressPlaneGateOn() });
        // The forged handoff is one-shot with no tool channel: strip absorb so
        // no [ACP absorb] instruction bakes into the forged history, and run
        // the absorb view so absorbed pairs stay hidden in it (wire parity).
        const compactConfig = ccrLoopConfig(session, { ...config, absorb: undefined, egressPlaneOn: egressPlaneGateOn() });
        // #8949 follow-up: codex is idless — the forged handoff must carry server-issued
        // r<rid> identity, not the codec's "" birth handle, before the ARMED kernel
        // (egressPlaneOn) sees it. Stamp the projection's messages so processTurn and
        // the ordering repair share the r<rid> space (repair matches by id).
        // patchResponsesInput is ID-keyed (it matches projection.msgs against the processed
        // messages by core id), so the "" projection vs r<rid> processed messages mismatch
        // is real — items rebuild via coreToResponses and no-coreId slots
        // (compaction_trigger) reorder. That mismatch is deliberate and main-lane-consistent
        // (the main lane has patched the projection against r<rid> laneCore the same way
        // since #8774; pre-#8781 the projection side was h_, #8781–#8948 the acp_flow
        // placeholder, now the "" birth handle — same shape rule, none matches r<rid>), and
        // the snapshot stays on the projection for the same reason; both are left as-is.
        // The forged-shape consequences are tracked in a follow-up. No-op when the plane is off.
        const stampedMsgs = stampEgressRids(getStore()?.egressOpLogStore(), session.id, projection.msgs, undefined);
        const turn = core.processTurn({ messages: stampedMsgs, state: session.state, config: compactConfig, tokenCount: usageGradeInputBaseline(session), renderTags: knobRenderNone() ? "none" : "text-only", contentStore: contentStoreOf(session) });
        session.state = turn.state;
        adoptContentStore(session, turn.contentStore);
        transformOk = true;
        if (!codexCompactGate(session, config.modelContextLimit, transformOk)) {
            session.state = prevState;
            session.contentStore = prevStore;
            session.contentStoreDirty = prevStoreDirty;
            return base;
        }
        const viewed = applyAbsorbView(turn.messages, turn.state, compactConfig, usageGradeInputBaseline(session));
        const processed = repairResponsesAssistantOrdering(stripKernelSummaries(viewed, turn.state), stampedMsgs).messages;
        let output = patchResponsesInput(projection, processed);
        if (typeof output === "string") {
            session.state = prevState;
            session.contentStore = prevStore;
            session.contentStoreDirty = prevStoreDirty;
            return base;
        }
        output = mergeAdjacentConfigurationUpdates(hoistTrappedToolItems(output));
        snapshotMessages(session, projection.msgs);
        markDirty(session);
        log("info", `[${session.id}] codex compact intercepted (endpoint); forged history with ${output.length} item(s), upstream not contacted`);
        return { ...base, codexForge: { kind: "endpoint", body: JSON.stringify({ output }), contentType: "application/json" } };
    } catch (err) {
        session.state = prevState;
        session.contentStore = prevStore;
        session.contentStoreDirty = prevStoreDirty;
        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        log("warn", `[${session.id}] codex compact forge failed (${String(err)}); passing through to upstream`);
        return base;
    }
}

export function isChatGptCodexUpstream(upstream: string | undefined): boolean {
    if (!upstream) return false;
    try {
        return new URL(upstream).hostname.toLowerCase() === "chatgpt.com";
    } catch {
        return false;
    }
}

export function isCodexResponsesLite(headers: http.IncomingHttpHeaders, _body: ResponsesRequestBody): boolean {
    // additional_tools is NOT a lite signal: codex always sends it and it coexists
    // with injected `tools` (verified end-to-end). Only the explicit header counts.
    if (headers["x-openai-internal-codex-responses-lite"] !== undefined) return true;
    return false;
}

export function shouldInjectPromptCacheKey(
    routing: ProxyOptions["promptCache"]["routing"],
    upstream: string | undefined,
): boolean {
    if (routing === "enabled") return true;
    if (routing === "disabled" || !upstream) return false;
    try {
        return new URL(upstream).hostname.toLowerCase() === "api.openai.com";
    } catch {
        return false;
    }
}

export function resolvePromptCacheKey(
    explicit: string | undefined,
    identity: ConversationIdentity,
    routing: ProxyOptions["promptCache"]["routing"],
    upstream: string | undefined,
    sessionId?: string,
): string | undefined {
    if (explicit?.trim()) {
        // #5079: a body key echoing the conversation id whose binding did NOT
        // come from that very field is bili's own emission (PI_CACHE_RETENTION=
        // long clients, hermes' codex transport) — subject to the routing
        // switch. A key that IS the binding (promoted identity) is client-
        // owned and always forwards.
        const biliOwned = sessionId !== undefined && identity.source !== "prompt-cache-key" && explicit.trim() === sessionId;
        if (biliOwned && routing === "disabled") return undefined;
        return explicit;
    }
    if (!identity.clientProvided || !shouldInjectPromptCacheKey(routing, upstream)) return undefined;
    return identity.value;
}

// #1359: which absorb block governs a session, by lane. Proxy lane keeps the
// per-request merged block (provider/model overrides apply); plugin lane uses
// the base block so the manifest's advertised name and the gate's adjudicated
// name always agree — provider/model absorb.* overrides are proxy-lane-only.
export function effectiveAbsorbBlock(pluginMode: boolean, config: Config, baseAbsorb?: CompressSettings["absorb"]): AbsorbConfig | undefined {
    return pluginMode ? resolveAbsorbSettings(baseAbsorb) : config.absorb;
}

// #5765: plugin-mode twin of effectiveAbsorbBlock — in plugin mode the
// per-request kernel Config does not carry the host-resolved blockOps block
// (the plugin manifest resolves it from the raw host settings), so fall back
// to the raw setting; proxy mode reads the resolved per-request Config.
export function effectiveBlockOpsEnabled(pluginMode: boolean, config: Config, baseBlockOps?: CompressSettings["blockOps"]): boolean {
    return pluginMode ? baseBlockOps?.enabled === true : blockOpsEnabled(config);
}

// #2867: canonical incoming system/developer view of a Responses body — the
// top-level instructions first (mirroring the kernel's responsesToCore
// systemParts order), then EVERY system/developer item in wire order, with
// text extracted exactly like the kernel's messageContent (string passthrough,
// input_text/output_text parts joined by "\n"). Mode-independent by
// construction: it never consults pluginMode or the projection, so a self-heal
// degrade cannot move it — only a real change to what the host sent can. The
// ledger pairs its fingerprint with the forwarded-projection one to classify a
// forwarded-system flip as host-side vs proxy-projection-side (#2867).
export function canonicalResponsesSystem(body: ResponsesRequestBody): Array<{ role: string; text: string }> {
    const out: Array<{ role: string; text: string }> = [];
    if (typeof body.instructions === "string" && body.instructions.trim()) {
        out.push({ role: "instructions", text: body.instructions });
    }
    if (!Array.isArray(body.input)) return out;
    for (const rawItem of body.input) {
        const item = rawItem as { type?: unknown; role?: unknown; content?: unknown };
        if ((item.type === undefined || item.type === "message") && (item.role === "system" || item.role === "developer")) {
            out.push({ role: String(item.role), text: canonicalPartText(item.content) });
        }
    }
    return out;
}

function canonicalPartText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((part) => {
        const p = part as { type?: unknown; text?: unknown };
        return (p.type === "input_text" || p.type === "output_text") && typeof p.text === "string" ? p.text : "";
    }).join("\n");
}
