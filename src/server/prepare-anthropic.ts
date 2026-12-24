import http from "node:http";
import type { CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts } from "acp-kernel";
import { renderNudgeText, viableRanges } from "acp-kernel";
import { recordNudgeInject } from "../cache-ledger.js";
import { anthropicToCore, buildSystem, coreToAnthropic, extractSystem, healAnthropicSystemPositions, insertBeforeTrailingSystemRun, type AnthropicRequestBody, type AnthropicWireMessage, type BiliMessage } from "acp-kernel/wire";
import { rewriteInboundThreadContinue } from "./thread-tracking.js";
import { captureThreadsTurn, estimateThreadsTokens, isThreadsBody, threadsReforgeEnabled } from "./threads-lane.js";
import type { CompressReasoningConfig } from "../reasoning-drop.js";
import type { ProxyOptions } from "../config.js";
import { pluginAgentHeader, reconcilePluginFoldCallIds } from "../plugin.js";
import { applyReasoningDrop, dedupeAdjacentOutputConfig, diagNudge, diagTagSummary, deriveTitle, effectiveTokenCount, imageBillingFor, imageReserveFor, imageTokenCapFor, isAutoInjectedNotification, planReasoningDrop, reapOrphansLogged, runNudgeDecision, stripKernelSummaries, warnAnthropicThinkingPairs, type Prepared } from "../server.js";
import { isSubagentPrompt } from "../session-title.js";
import { recordNudgeObservation } from "../context-analysis.js";
import { buildDecisionPrompt, buildDirectiveText, consumeFallback, ladderMode, resolveDecisionRange, stripDecisionReasoningFields, type DecideConfig } from "../nudge-decide.js";
import { emitNudgeInjected, nudgeDebugMeta } from "../nudge-debug.js";
import { excludeDeadRefRanges } from "../acp-status.js";
import { reconcileFoldCoverage, noteSystemPromptFingerprint, resolveFoldReconcileMode } from "../fold-reconcile.js";
import { maybeSnapshotView } from "./snapshot-render.js";
import { storedMessagesFor, storedRowLookupFor } from "../fold-decomposition-lookup.js";
import { nudgeSuppressed } from "../session-self-heal.js";
import { breakerRescueGrant, compressBreakerArmed, withBreakerRescueSuffix } from "../stream.js";
import { absorbAbortedTurnGrowth, nudgeStampsOf, restoreNudgeStamps, applyCompactionArchive, coveredRealHistoryIds, detectUnannouncedHistoryRewrite, foldCoverage, markCompactionBoundary, markDirty, markNativeCompactionBoundary, reconcileNativeCompactionBoundary, REWRITE_MIN_INCOMING_TOTAL, snapshotMessages, syncCarrierRidsFromLedger, type PendingRetrieval, type Session } from "../session.js";
import { getStore } from "../persist.js";
import { carriesDshLocalCompactionSummary, DSH_LOCAL_COMPACTION_MIN_MISSING } from "./dsh-compaction-guard.js";
import { carriesBiliSnapshotCheckpoint } from "./dsh-authored-compaction.js";
import { ABSORB_TOOL_NAME, READ_ORIGINAL_IMAGE_TOOL, RULE_TOOL, absorbToolsFor, blockOpsTools, retrieveToolsFor, withFirstSightDrain, withMarkerIntegrityNote, withSummaryBudgetNote } from "../compress-tool.js";
import { applyAbsorbView, storeEffectiveAbsorb } from "../absorb.js";
import { storeEffectiveBlockOps } from "../acp-block-ops.js";
import { adoptContentStore, ccrEnabled, ccrLoopConfig, contentStoreOf, dropRetrievals, imageRescaleToolArmed, pruneExpiredRetrievals, reconcileReloadedRetrievals, renderRetrievalNotes, retrieveToolName, snapshotPendingRetrievals, snapshotRetrievalNotes } from "../store.js";
import { rulesEnabled, storeEffectiveRules } from "../rules-feature.js";
import { autoFoldEngaged, autoFoldFloor, externalSummaryEnabled, growthFoldingArmed } from "../external-summary-surface.js";
import { filterDeadRanges } from "../dead-ranges.js";
import { detectGenerationBoundary } from "../generation-boundary.js";
import { attachSubagentSessions } from "../subagent-sessions.js";
import { estimateCoreMessages, estimateCoreMessagesUpper, extractBillingAttributionBlock } from "../preflight.js";
import { dshNativeCompactionWitness, recordConflict } from "../conflict-watch.js";
import { anthropicToolsCarryCacheControl, clientCacheControlsFromSidecars, computeAnthropicMessageMarks, countAnthropicSystemCacheControls, countAnthropicToolsCacheControls, pinClientMessageMarks, stampAnthropicSystemCacheControl } from "../loop/cache-control.js";
import { reconcileSystemAnchor } from "../system-anchor.js";
import { isStrictReasoningEcho, modelIdOf } from "../strict-echo.js";
import { logRawStripCounts, markerArtifactCount, stripRawStage } from "../marker/engine.js";
import { egressPlaneGateOn, imageRescaleMaxDim, renderNone as knobRenderNone } from "../knobs.js";
import { SessionStore } from "../persist.js";
import { applyImageRescalePass } from "../image-rescale.js";
import { isAutoModeClassifier } from "../auto-mode-forge.js";
import { countSystemAndToolsTokens, emergencyNudgeArmed, emergencyNudgeForConfig, projectThinkingMass } from "./budget.js";
import { effectiveAbsorbBlock } from "./prepare-responses.js";
import { effectiveBlockOpsEnabled } from "./prepare-responses.js";
import { injectSystem, injectTool } from "./inject.js";
import { nudgeOn, resolveLaneDecisions, surfaceOffDetail } from "./lane-decisions.js";
import { featureEnabled } from "../rollout.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD, MSGID_MODE_HEADER, applyMsgIdPin, applyMsgSeqStamps, applyWireMsgIdPin, validateMsgIds, validateMsgSeqs, validateWireMsgIds, wirePinGroups } from "../msgid-pin.js";
import { tryIncrementalPin } from "../snapshot/stage0.js";
import { collectRequestIds, probeRequestMembership } from "../request-membership.js";
import { alignIdSet, looksLikeSummaryCarrier } from "../msgid-algebra.js";
import { currentCalibrationFactor } from "../util.js";
import { yieldToEventLoop } from "../yield-loop.js";
import { egressAuthorityArmed, egressBlockLedgerFor, egressTruncationRids, recordEgressTurnSafely, resolveEgressAuthority, stampEgressRids, egressSwapConsume, egressKernelPass, egressSpliceKernelView, type EgressAuthorityOutcome } from "./egress-lane-io.js";
import { tryAssembleIncrView, readLastAnchorRid, IncrementalResendError, type IncrAssembledView, type IncrProbeHit } from "./egress-incremental.js";
import { clearEgressPending, findEgressPendingResend, migrateEgressPendingForRefold, registerEgressPending, type EgressPendingTurn } from "./egress-pending.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { withoutTurnSeparators } from "../turn-separator.js";
import { EgressAuthorityRejectError, EgressInvariantFaultError, EgressStateCorruptError } from "../storage/egress-record.js";
import { buildAck, EnvelopeRejectError, ENV_ACK_HEADER } from "./envelope.js";

export async function prepareAnthropic(
    parsed: AnthropicRequestBody,
    req: http.IncomingMessage,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    prompts: Prompts,
    surface: PackSurface,
    log: (level: string, msg: string) => void,
    session: Session,
    pluginMode: boolean,
    internalFallback: boolean,
    upstreamOrigin: string,
    reasoning: CompressReasoningConfig | undefined,
    visibilityMarkers: boolean,
    /** The route's resolved model, when the caller already has one. On the
     *  Anthropic-on-Vertex wire the body carries `anthropic_version` and no
     *  `model`, so the diag line below would otherwise print `undefined`. */
    resolvedModel?: string,
    decide?: DecideConfig,
    isReprepare = false,
    incrHit?: IncrProbeHit,
): Promise<Prepared> {
    const sessionId = session.id;
    const stream = parsed.stream === true;
    let inboundMessageCount = Array.isArray(parsed.messages) ? parsed.messages.length : 1;
    // #4491: bili-namespaced msgid channel. Stripped UNCONDITIONALLY — the real
    // upstream must never see a field it doesn't know (same discipline as
    // prompt_cache_key below); pinning happens after core conversion, gated.
    let incomingMsgIds = (parsed as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    delete (parsed as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    const incomingMsgSeqs = (parsed as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
    delete (parsed as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
    // #8970 「不收」: while a turn's res is not done its req rows are pending
    // (deferred booking). A resend of the SAME request (same conversation
    // tail) is a resend, not a new turn — reject it; the original turn owns
    // the booking and its save() flushes req+res atomically. Before the
    // zed cloud wire: the response is NDJSON byte-passthrough, so an in-stream
    // acp loop is structurally unreachable (same reasoning as DSH #3177) — the
    // model-side compress surface (tools + standing prompt + nudge) is off.
    const zedLane = req.headers["x-bili-zed-lane"] !== undefined;
    const modelSurfaceOn = opts.compress.injectTool && !zedLane;
    const injectTools = modelSurfaceOn && !pluginMode;
    // #3417: lane decisions (profile + per-wire observation) own the
    // surface gates; the dsh* alias stays for the remaining reads in this
    // file (Step 3 of #3417 renames the consumers).
    const laneDecisions = resolveLaneDecisions({
        protocol: "anthropic",
        pluginMode,
        pluginAgent: typeof session.metadata["pluginAgent"] === "string" ? session.metadata["pluginAgent"] as string : undefined,
        parsed,
        shouldInject: modelSurfaceOn,
        pluginHeaderPresent: pluginAgentHeader(req.headers) !== undefined,
    });
    // #3222: #651's reasoning-drop plan, computed on the INBOUND history before
    // core.processTurn — see planReasoningDrop for why the post-turn view is too late.
    let reasoningPlan = new Set<string>();

    if (isAutoModeClassifier(parsed)) {
        log("info", `[${sessionId}] auto-mode classifier passthrough (skipping compress injection)`);
        return { body: JSON.stringify(parsed), session, processedMessages: [], originalMessages: [], anthropicSystem: parsed.system, protocol: "anthropic", stream, compressInjected: false, pluginMode, nudge: undefined, prompts, surface } as Prepared;
    }

    // [#2926] anthropic Threads lane — BEFORE the #2648 global-scope stand-down:
    // Claude Code's own main loop runs threads with a global-scope system
    // block, so the ordering decides which lane claims the turn (#2884: the
    // stand-down swallowed whole CC sessions and silently disabled folding).
    // Threads state lives server-side; `continue` bodies carry only deltas,
    // so bili's history-rewrite lever does not exist here. Mirror the turn
    // into the unified store (capture is always on where the sidecar lives),
    // forward byte-faithfully, and arm a reforge when the mirror crossed the
    // window — the only channel that can deliver a fold to a server-side
    // thread is a fresh `create`. handle.ts executes the plan.
    if (!pluginMode && isThreadsBody(parsed)) {
        const mirror = captureThreadsTurn(sessionId, parsed, log);
        const prepared: Prepared = {
            body: JSON.stringify(parsed),
            session,
            processedMessages: [],
            originalMessages: [],
            anthropicSystem: parsed.system,
            protocol: "anthropic",
            stream,
            compressInjected: false,
            pluginMode,
            nudge: undefined,
            prompts,
            surface,
            threadsLane: true,
        } as Prepared;
        const threadsWindow = opts.modelContextLimit && opts.modelContextLimit > 0 ? opts.modelContextLimit : 200_000;
        if (
            mirror.available &&
            (parsed.thread as { type?: unknown }).type === "continue" &&
            threadsReforgeEnabled() &&
            estimateThreadsTokens(mirror.meta, mirror.entries) > threadsWindow
        ) {
            prepared.threadsReforge = {
                sessionId,
                entries: mirror.entries,
                meta: mirror.meta,
                windowTokens: threadsWindow,
            };
        }
        return prepared;
    }

    // #2648: when the host pins a system block to cache_control.scope:"global",
    // Anthropic renders tools BEFORE system, so the six ACP tools bili injects here
    // (narrower scope) land ahead of a global block → upstream 400 ("scope:global …
    // found after content with a narrower cache scope"). Global-scope caching is the
    // host's own cross-prompt posture; bili's per-session injection cannot sit ahead
    // of it, so stand down (forward untouched) rather than 400. Healthy main turns
    // use ephemeral/unscoped system, so they keep full compression.
    if (!pluginMode && hasGlobalScopeSystem(parsed)) {
        log("info", `[${sessionId}] global-scope system passthrough (skipping compress injection, #2648)`);
        return { body: JSON.stringify(parsed), session, processedMessages: [], originalMessages: [], anthropicSystem: parsed.system, protocol: "anthropic", stream, compressInjected: false, pluginMode, nudge: undefined, prompts, surface } as Prepared;
    }

    // #2701: anthropic Threads — retarget an inbound continue whose target
    // the proxy itself already consumed (compress-loop internal rounds) to
    // the tracked tail, and reset tracking on a create. Runs BEFORE any
    // rebuild so the mutation rides the {...parsed} spread into every
    // downstream body. Ids the proxy never observed pass through untouched.
    rewriteInboundThreadContinue(parsed as unknown as { thread?: unknown }, session, log, sessionId);

    let processedMessages: CoreMessage[] = [];
    let attachedRetrievals: PendingRetrieval[] = [];
    let attachedRetrievalNoteIds: string[] = [];
    let originalMessages: CoreMessage[] = [];
    let judgeBaseline: readonly CoreMessage[] | undefined;
    let nudge: NudgeDecision | undefined;
    let nudgeOutcome: Prepared["nudgeOutcome"];
    let nudgeStampsBefore: Prepared["nudgeStampsBefore"];
    let rebuiltMessages = parsed.messages;
    // #8718 (Review B major): the envelope ack must only be stamped when THIS
    // turn's rows actually landed in the op-log. recordEgressTurnSafely now
    // THROWS on a concurrent-write / corrupt-log failure (rule 0, 2026-12-22 —
    // the old swallow-and-return-null is gone); when it throws, egressRecordOk
    // stays false and the turn keeps its default outbound. Stamping an ack
    // anyway would advance the client's tail boundary past elements the server
    // never recorded, silently losing that turn's context for the rest of the
    // session (the old server-count ack happened to self-heal by resending).
    // No ack → the client keeps its prior ack (#8738 removed the forget-ack
    // self-heal) and re-ships the un-recorded tail as an append next turn — a
    // create on a live ledger is fenced (envelope_create_not_first), so the
    // convergence path is a re-append, never a silent re-create.
    let egressRecordOk = false;
    // #8964: function-level so the ack (outside the request try-block below) can read it;
    // the armed flag itself is set inside the try via egressAuthorityArmed(...).
    let egressArmed = false;
    let anthropicCacheMarks: Map<string, { type: "ephemeral" }> | undefined;
    let clientCacheControls: Map<string, unknown> | undefined;
    let systemOut = parsed.system;
    let toolsOut = parsed.tools;
    // #2483: single source for the effective render strategy — processTurn, the
    // diag log and Prepared must all report what was actually rendered (the
    // log label used to hardcode "text-only" and lie under renderNone).
    // #8523: aligned with the openai lane (#8260) — tool results are plain
    // string content on this wire too, so a leading <acp> line is wire-safe.
    const renderStrategy = knobRenderNone() ? "none" : "text-plus-tool-result";

    // #1085: sticky head-system anchor — freeze the client's own `system` text
    // at first sight and forward it byte-stable; detected changes ride as
    // trailing user notes. Mutating parsed.system in place makes every
    // downstream consumer (injectSystem, Prepared.anthropicSystem → loop)
    // inherit the anchor, and the failure path below keeps forwarding it too.
    let sysNotes: string[] = [];
    // [#1930-3] The client's own system captured BEFORE the anchor
    // replacement below — fingerprinting the post-anchor value tracks bili's
    // managed text and hides client-side drift (same rationale as the
    // responses site; keeps all four wires on one semantic).
    const clientSystem = parsed.system;
    // #2189: from clientSystem (pre-anchor) — the anchor buildSystem below may
    // collapse the block array, and subscription-OAuth upstreams 429 summary
    // calls whose system lacks this block.
    // #3482 site 1: the billing-attribution block (#2189) moves with the
    // session summary calls — policy in the registry (dsh declares it),
    // observation over defaults: a request observed carrying the block keeps
    // it honored on every lane. Extraction stays here (anthropic is the only
    // wire whose system is a block array); the decision is lane-decisions'.
    const anthropicBillingBlock = laneDecisions.billingBlockWanted ? extractBillingAttributionBlock(clientSystem) : undefined;
    // Plugin-mode agents own their context management and may already apply
    // their own cache-friendly head handling (#1085 scope: plain-proxy mode
    // only) — anchoring them would double-process.
    if (opts.stableSystemAnchor && !pluginMode) {
        const fresh = extractSystem(parsed.system);
        const outcome = reconcileSystemAnchor(session, "anthropic", fresh, sessionId, log);
        sysNotes = outcome.notes;
        if (outcome.outbound !== fresh) {
            parsed.system = buildSystem(outcome.outbound, parsed.system);
        }
    }

    // The classifier passthrough above and prepareResponsesCompact return before
    // this strip; no client emits an ACP panel on those paths, so that's safe.
    let markerCounts = stripRawStage(parsed, "anthropic");
    logRawStripCounts(markerCounts, log, sessionId);
    // #8970 MEDIUM-NEW: egressTailKey must be computed AFTER stripRawStage -
    // an overflow-refold re-prepare reuses the same (already stripped) parsed
    // body, so a pre-strip tailKey differs between run 1 and run 2 and the
    // refold migration misses (stale book + leaked refolded batch). Mirrors responses.
    // stats.requests bump: a rejected request must not disturb any state the
    // in-flight turn's reply guards watch. isReprepare skips the check — a
    // server-side re-prepare (overflow refold) carries the same tail and
    // would match its OWN pending.
    const egressTailKey = JSON.stringify(parsed.messages ?? null);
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
    // #7064 §8 phase 2: pin-mode signal (set in the pin block below).
    let msgidPinMode: "full" | "incremental" | null = null;
    let msgidModeHeaders: Record<string, string> | undefined;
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
                parsed = JSON.parse(await incrHit.body.fullText()) as AnthropicRequestBody;
                // F-B (reviewer A2): the initial stripRawStage ran on the null-marker
                // synth (a no-op); re-strip the re-decoded full body so echoed ACP
                // panels / marker reports can't leak to the model or the ledger
                // (legacy strips; #7884 post-strip-ledger invariant).
                markerCounts = stripRawStage(parsed, "anthropic");
            } else {
                inboundMessageCount = incrView.seedCount + incrView.tailCount;
                // #8966: the probe left a null conversation marker (the whole
                // point — the prefix is never re-decoded). Re-materialize the
                // tail so downstream wire readers that consume parsed.messages
                // (ensureUserTail's clientMessages #5604, warnAnthropicThinkingPairs
                // #2864) see an array instead of null. The prefix rides the
                // ledger; only the decoded tail is re-attached here.
                parsed = { ...parsed, messages: incrView.tailArray as unknown as AnthropicRequestBody["messages"] } as AnthropicRequestBody;
            }
        }
        const converted = incrView !== undefined
            ? {
                msgs: incrView.core,
                // anthropicToCore's Flat carries no systemText (the Anthropic
                // system rides a top-level field, which the synth already has);
                // the only extra output is the cache-control map, re-derived from
                // the decoded tail. On the egress plane the tail core ids are ""
                // (id-less since #8949), a shape rekeyWindowCores passes through,
                // so the re-derived keys stay aligned with the assembled core tail.
                cacheControls: anthropicToCore({ ...parsed, messages: incrView.tailArray } as unknown as AnthropicRequestBody, { egressPlaneOn: egressPlaneGateOn() }).cacheControls,
            }
            : anthropicToCore(parsed, { egressPlaneOn: egressPlaneGateOn() });
        let msgs = converted.msgs;
        originalMessages = msgs;
        // #4491: pin identity to client-supplied ids (plugin lanes only — pure
        // proxy traffic has no msgid channel and stays on snapshot render D).
        // Everything downstream keys off these ids: kernel ref assignment,
        // fold coverage, and the unified-table rows the rawTail ingest writes.
        if (pluginMode && (incomingMsgIds !== undefined || incomingMsgSeqs !== undefined)) {
            if (featureEnabled("pluginLaneServerHistory")) {
                // #8804: the msgid pin is removed — this block only runs
                // egress-off (the pin is the messages-ledger identity path;
                // under egress the row identity is the server-issued rid).
                if (!egressPlaneGateOn()) {
                    // #7064 §8 phase 2: the same TWO-FORM rule as stage 0 (the
                    // openai / responses lanes) — this lane pins inline (no
                    // runStage0), so the split is local: len === view = FULL
                    // list (existing path), len !== view = TAIL form (the
                    // shared drift-class helper: anchor + width + entry
                    // screen; any mismatch degrades to the full signal, never
                    // rejects — opencode V1's anthropic-wire header is the
                    // steady-state consumer).
                    // #7439 follow-up: the full list is per-CORE or per-WIRE-
                    // ELEMENT (dual-mode, same rule as stage0 — a split group
                    // guarantees element count < core count, no ambiguity).
                    const wireG = (() => { const g = wirePinGroups(msgs); return g !== null && g.split ? g : null; })();
                    const idsFullForm = Array.isArray(incomingMsgIds) && (incomingMsgIds.length === msgs.length || (wireG !== null && incomingMsgIds.length === wireG.size)) ? (incomingMsgIds as string[]) : undefined;
                    const wireHit = wireG !== null && Array.isArray(incomingMsgIds) && incomingMsgIds.length === wireG.size && incomingMsgIds.length !== msgs.length;
                    // §14 (f93c3ad94): a "" tool-result element is legitimate
                    // and reaches BOTH arms; allowEmpty opts in exactly like
                    // stage0's does (#8692). The stamped-header channel
                    // filters empty entries upstream (incomingMsgIdsHeader);
                    // the biliMsgIds BODY field does not — under §14 "" is a
                    // legal id there too, so both id channels ride this
                    // relaxation (an old client simply never sends "").
                    const v = idsFullForm === undefined ? undefined : (wireHit ? validateWireMsgIds(idsFullForm, wireG!, true) : validateMsgIds(idsFullForm, msgs.length, true));
                    if (v !== undefined && v.ok) {
                        msgs = wireHit ? applyWireMsgIdPin(msgs, wireG!, v.ids) : applyMsgIdPin(msgs, v.ids);
                        originalMessages = msgs;
                        noteMsgIdObservation(session, v.ids, msgs, log, sessionId);
                        msgidPinMode = "incremental";
                    } else if (v !== undefined) {
                        log("warn", `[${sessionId}] [msgid] pin rejected (${v.reason}) — falling back to content-derived ids (#4491)`);
                        msgidPinMode = "full";
                    } else if (Array.isArray(incomingMsgIds) && incomingMsgIds.length > 0 && incomingMsgIds.length !== msgs.length) {
                        const ip = tryIncrementalPin(sessionId, "anthropic", msgs, incomingMsgIds as string[], log);
                        if (ip !== null) {
                            msgs = ip;
                            originalMessages = ip;
                            noteMsgIdObservation(session, ip.map((m) => m.id), msgs, log, sessionId);
                            msgidPinMode = "incremental";
                        } else {
                            msgidPinMode = "full";
                        }
                    }
                }
                // #4316 PR2/3: re-attach the ledger seq stamps the lane sent —
                // the same parallel-array lifecycle as the ids (strip →
                // validate → apply), so fold coverage can key on seq
                // intervals and refs can connect to the unified log.
                const sv = incomingMsgSeqs === undefined ? undefined : validateMsgSeqs(incomingMsgSeqs, msgs.length);
                if (sv !== undefined && sv.ok) {
                    msgs = applyMsgSeqStamps(msgs, sv.seqs);
                    originalMessages = msgs;
                } else if (sv !== undefined) {
                    log("warn", `[${sessionId}] [msgid] ledger seq stamps rejected (${sv.reason}) — folding back to unstamped messages (#4316)`);
                }
            } else {
                log("info", `[${sessionId}] [msgid] biliMsgIds present but pluginLaneServerHistory rollout is off for this install — field stripped, ids not pinned (#4491)`);
            }
        }
        // #6785 review fix: "incremental" is gated on the flag (the upgrade
        // never travels while it is off); the "full" DOWNGRADE travels even
        // when the flag is off — the rollback self-heal (an already upgraded
        // client must be told to send the full form again).
        if (msgidPinMode === "full" || (featureEnabled("pluginMsgIdIncremental") && msgidPinMode !== null)) {
            msgidModeHeaders = { [MSGID_MODE_HEADER]: msgidPinMode };
        }
        // #8312 (the table-as-input-domain flip): PRE-KERNEL authority seam —
        // this lane joins the openai lane's shape: the kernel's INPUT is the
        // flow's bytes for existing rows (probe-verified) plus the client's
        // fresh tail. The swap feeds maybeSnapshotView / stampEgressRids
        // below exactly as the client view did; post-kernel, the RECORDED
        // view is served back through coreToAnthropic (the outbound IS the
        // table). Unreadable flow → hard fail (EgressAuthorityRejectError);
        // probe failure = legacy for this turn (flow NOT advanced).
        const anthropicTitleGen = typeof parsed.max_tokens === "number" && parsed.max_tokens <= 200;
        let egressAuth: EgressAuthorityOutcome | null = null;
        let egressSwapApplied = false;
        // #9160: index into the swapped core where the fresh tail begins (-1 =
        // no clean boundary: full pass, byte-identical to pre-#9160).
        let egTailFrom = -1;
        if (egressPlaneGateOn() && !anthropicTitleGen) {
            // One egress seam for every lane (#8964): plugin AND anonymous
            // proxy/idle alike arm it; only internal-fallback lanes (memory /
            // degraded / compression-proxy) stay unarmed record-only (the
            // pi-subagent channel is armed since #9006 — its payload is the
            // child session's own echoed conversation).
            egressArmed = egressAuthorityArmed({ sideRequest: anthropicTitleGen, internalFallback });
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
        // #3756 snapshot render: outbound prefix from the unified transcript
        // (fold-time ids, immune to identity re-mints); live tail keeps the
        // client's bytes. No-op when the lane is inactive/degraded; the
        // reconcile call below still observes the CLIENT view.
        let renderMsgs = maybeSnapshotView(session, msgs, { sessionId, pluginMode, log });
        // #7439 follow-up (C6), re-cut 2026-11-29: LIVE RID STAMP — the
        // outbound messages carry the exact numbers the egress log will give
        // their rows (system row = sentinel rid 0; live and cold rebuild are
        // one number space, no restart re-tagging). Same reference when off.
        renderMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, renderMsgs, undefined, { incrementalResend: incrView !== undefined });
        // #4241: the render lane replaced the view (reference-inequality is the
        // discriminator — maybeSnapshotView returns the SAME array when idle),
        // so the judged baseline is the rendered transcript, not the inbound.
        judgeBaseline = renderMsgs !== msgs ? renderMsgs : undefined;
        // #1320: signature-only thinking blocks bill restored thinking tokens upstream
        // but project as empty text locally — attribute the provider-vs-local residual
        // to them so every meter sees the billed context (metering-only, wire untouched).
        const inboundImageTokens = imageReserveFor(session, "anthropic", parsed, opts, upstreamOrigin);
        projectThinkingMass(msgs, {
            providerInputTokens: session.stats.lastInputTokens,
            measured: session.stats.lastInputTokensSource === "usage",
            systemText: extractSystem(parsed.system),
            tools: parsed.tools,
            imageTokens: inboundImageTokens,
            storedOverhead: typeof session.metadata.systemPromptTokens === "number" ? session.metadata.systemPromptTokens : undefined,
            calibrationFactor: currentCalibrationFactor(session.stats, session.metadata?.lastModel),
            calibrationOrigin: session.stats.calibratedEstimateOrigin,
            currentOrigin: upstreamOrigin,
        });
        // #1001: pre-turn snapshot — processTurn below assigns fresh refs to every
        // previously-unknown id, which would make rewrite detection read 1.0.
        const knownRefsBefore = new Set(Object.keys(session.state.messageRefs.byRaw));
        // tokenCount drives the nudge decision ("should we compress?"). It MUST
        // be the real context size, never an estimate — estimates undercount
        // CJK text 3-4x and never trigger compression for Chinese sessions.
        // Use the upstream's own input_tokens from the PREVIOUS turn (known by
        // now — the response came back). First turn has no history → 0 (never
        // triggers anyway). extractSystem is still called so sysText flows into
        // the fallback path below if we ever need it, but we no longer feed
        // estimates to the kernel.
        extractSystem(parsed.system);
        // #553-follow-up exception to the "never estimates" rule above: anonymous
        // zero-baseline forks replay their FULL raw history with no measurement,
        // so feeding 0 blinds the nudge (usage 0%, growth ref 0) and no
        // compression trigger fires until overflow. See effectiveTokenCount.
        const { tokens: tokenCount, source: tokenCountSource } = effectiveTokenCount(session, renderMsgs, inboundImageTokens);
        const activeBefore = new Set(session.state.blocks.filter((b) => b.active).map((b) => b.blockId));
        // Absorb markers are injected by the kernel's processTurn from
        // config.absorb. With no channel to call the tool (injection off),
        // strip absorb from the loop config so the REQUIRED instruction never
        // reaches the wire. Hiding recorded absorptions is unaffected
        // (applyAbsorbView hides regardless of enablement).
        const absorbBlock = effectiveAbsorbBlock(pluginMode, config, opts.compress.absorb);
        const absorbTools = absorbToolsFor(absorbBlock?.toolName ?? ABSORB_TOOL_NAME);
        // #9151: egress-on sessions force absorb/rules OFF — the absorbed/rules
        // growth sets are retired from the kstate residual (no dedicated egress
        // table), so the features must not run. Arm marker = the session-level
        // egress commitment (KDD#25).
        const egMode = session.metadata["egressAuthority"] === true;
        const absorbActive = absorbBlock?.enabled === true && modelSurfaceOn && !egMode;
        // #5765: block-lifecycle tools — one switch, off by default.
        const blockOps = blockOpsTools();
        const blockOpsActive = effectiveBlockOpsEnabled(pluginMode, config, opts.compress.blockOps) && modelSurfaceOn;
        // acp_rule has no processTurn side effect (no markers/instructions are
        // ever injected into messages), so unlike absorb it needs no loop-
        // config stripping — only tool availability matters.
        const rulesActive = rulesEnabled(config) && modelSurfaceOn && !egMode;
        // [#1097] the kernel ccr-store node ID-references oversized tool results
        // BEFORE absorb (ID-reference wins over distill); armed policy is
        // stamped per-request — strip `ccr` from the loop config when disarmed
        // (plugin mode / no tool channel) so placeholders never hit the wire.
        const loopConfig = ccrLoopConfig(session, { ...config, absorb: absorbActive ? absorbBlock : undefined, egressPlaneOn: egressPlaneGateOn() });
        // #2432/#2658: dsh desktop's native compaction can LAND without ever
        // transiting bili — its summarizer calls ctx.llm.stream() directly and
        // manual /compact / idle-session paths have no ALS attribution, so the
        // plugin's takeover gate sends them DIRECT past the proxy. First notice
        // = this request replaying [checkpoint summary, retained tail…] against
        // the same session id. The openai/responses lanes rebase on that
        // signature (#2432/#2451); this lane had the server-side REFUSAL gate
        // but not the post-landing recovery, so any checkpoint landing here
        // (direct bypass, future gate mismatch) left the ACP
        // state permanently unrebased — the cannot-be-anchored death spiral plus
        // persistent prefix-cache loss (#2596). Same signature+rebase as the
        // twin lanes: detection runs BEFORE reconcileFoldCoverage/processTurn;
        // either signal alone stays on the existing paths (framing paste with
        // intact history has no gap; a gap without framing falls through to
        // detectUnannouncedHistoryRewrite below). Title-gen side requests are
        // skipped like on the openai lane (same tiny-budget heuristic).
        // #6061: honour a boundary armed on an earlier request. The detector in
        // generation-boundary.ts arms it when stale above-frontier citations prove
        // the persisted ledger is from a previous generation; the dsh branch below
        // only fires on a client-side compaction signature, which a plain
        // model/upstream switch does not produce — that left the two surfaces (nudge
        // vs compress) permanently disagreeing about "highest allocated ref".
        if (reconcileNativeCompactionBoundary(session)) {
            log("info", `[${sessionId}] [acp-gen-boundary] ref ledger belongs to a previous generation — ACP compression state rebased onto the current one`);
        }
        let dshRebased = false;
        if (!anthropicTitleGen && laneDecisions.profile.compactsClientSide && session.state.blocks.some((b) => b.active)) {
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
                    dshRebased = reconcileNativeCompactionBoundary(session);
                }
            }
        }
        // [#1921] re-anchor fold coverage onto churned-but-same messages
        // before the #1195 snapshot, so covered ids surviving a client
        // re-serialization stay covered (src/fold-reconcile.ts).
        // #8082: repair legacy plugin fold carriers on this lane too — same
        // placement and conditions as the Responses lane (#3587).
        if (pluginMode && !anthropicTitleGen) reconcilePluginFoldCallIds(session, msgs);
        const foldMode = resolveFoldReconcileMode(process.env, opts.compress.reconcile);
        const reconcileOutcome = reconcileFoldCoverage(session, msgs, { mode: foldMode, sessionId, log, markerStripped: markerArtifactCount(markerCounts), inboundMessageCount, storedMessages: foldMode === "off" ? undefined : storedMessagesFor(session, sessionId, msgs), storedRowLookup: foldMode === "off" ? undefined : storedRowLookupFor(sessionId) });
        noteSystemPromptFingerprint(session, clientSystem, { sessionId, log });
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
        if (foldCoveredBefore !== null && msgs.length >= REWRITE_MIN_INCOMING_TOTAL) {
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
        log("info", diagTagSummary(turn.messages, sessionId, renderStrategy));
        // #2155: a self-heal-suppressed session (nudge idle / zombie fallback)
        // stops nagging — including the emergency path, per session. #3004: the
        // decide ladder's fallback is the ONE exception — it is the failure-
        // recovery path and must reach the model even while suppression is
        // latched, or the two mechanisms dead-lock (suppression gates this flag,
        // which gates the branch that breaks it; release waits on compression
        // only a nudge could prompt). Self-limiting: consumeFallback resets on
        // the same round, so at most one advisory punches through per 3
        // consecutive decision failures.
        const decideTier1Arm = decide !== undefined && !!turn.nudge && turn.nudge.tier === 1 && turn.nudge.breakdown.emergencyOverride !== 1;
        const decideFallbackOverride = decideTier1Arm && ladderMode(session.metadata) === "fallback";
        const nudgeEligible = opts.compress.injectNudge && !!turn.nudge && laneDecisions.compressSurfaceOn && (!nudgeSuppressed(session) || decideFallbackOverride) && !compressBreakerArmed(session) && !(autoFoldEngaged(loopConfig, session) && growthFoldingArmed(loopConfig, undefined, autoFoldFloor(session)));
        // #3461: pressure admitted by every standing gate but held by the backoff
        // is still an active nudge round — self-heal credit (#2155/#3004) must
        // not starve because we chose not to re-inject this round.
        const emergencyPressureHeld = nudgeEligible && !!turn.nudge && !turn.nudge.shouldInject && emergencyNudgeForConfig(turn.nudge, loopConfig);
        // #3482 Step 2.5: the ONE nudge gate. This lane has no compaction
        // trigger and no intercept health window — those differences are
        // explicit inputs on the responses lane.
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
        log("info", diagNudge(turn, sessionId, tokenCount, config.modelContextLimit, resolvedModel ?? parsed.model, willInjectNudge, decideTier1Arm && !decideFallbackOverride, surfaceOffDetail(laneDecisions, opts.compress.injectTool)));
        // #9160: splice the untouched ledger seed back so downstream consumers
        // keep seeing the FULL view (byte-identical to the full pass).
        const kernelView = egressSpliceKernelView(renderMsgs, egTailFrom, egIncremental, turn.messages);
        processedMessages = applyReasoningDrop(stripKernelSummaries(kernelView, turn.state), reasoningPlan, log, sessionId);
        // #1001: a silent client history rewrite takes the same archive+prune path
        // as an announced /compact boundary — syncBlocks above has already
        // deactivated the blocks whose sources left the context. Skipped when
        // the rewrite was just classified as dsh native compaction above
        // (#2432/#2658): it is already recorded as "native-compaction" and
        // rebased — a second "unannounced-rewrite" entry beside it would present
        // the substrate destruction as "another compressor fighting you".
        if (!dshRebased) {
            const rewrite = detectUnannouncedHistoryRewrite(session, knownRefsBefore, msgs.map((m) => m.id), reconcileOutcome);
            if (rewrite.churnExplained) {
                // #4131: cross-build id re-mint (#3642) — fold-reconcile found every
                // covered id on the wire; adopt instead of destroying.
                recordConflict(session, "id-churn-adoption", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known; fold-reconcile re-anchored every covered id (0 unmatched) — bili-side id re-mint across builds (#3642), not a client rewrite — no compaction boundary (#4131)`);
                log("info", `[${sessionId}] cross-build id churn adopted: hash-identity collapse (${rewrite.knownIncoming}/${rewrite.incomingTotal} pre-turn refs of ${rewrite.knownBefore} known) explained by fold-reconcile full re-anchor (0 unmatched) — skipping compaction boundary (#4131/#3642)`);
            } else if (rewrite.detected) {
                // #2709: attribute a framing-absent rewrite to client-native compaction when bili witnessed the client's own compaction being refused — stops the phantom-second-compressor errand.
                const dshWitness = dshNativeCompactionWitness(session, { incomingTotal: rewrite.incomingTotal, knownBefore: rewrite.knownBefore });
                log("warn", `[${sessionId}] ${dshWitness !== undefined ? "client-native compaction landing (framing absent; attributed from refusal ledger)" : "unannounced client history rewrite"} detected (${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known) — marking compaction boundary (#1001${dshWitness !== undefined ? "/#2709" : ""})`);
                if (dshWitness !== undefined) {
                    recordConflict(session, "native-compaction-inferred", `framing absent on replay; bili refused ${dshWitness} client-native compaction call(s) this session (#1729/#2028) — attributed to client-native compaction [inferred] (${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming carry pre-turn refs of ${rewrite.knownBefore} known, #2709)`);
                } else {
                    recordConflict(session, "unannounced-rewrite", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known`);
                }
                markCompactionBoundary(session);
            }
        }
        applyCompactionArchive(session, activeBefore, new Set(msgs.map((m) => m.id)), log);
        reapOrphansLogged(session, msgs, log, sessionId);
        // [#1271/#1343] plugin mode: acp_retrieve already acked via the tool API; snapshot
        // the queued full text onto THIS forward (stays in the queue until commit/drop, so an
        // upstream failure drops-and-logs it instead of vanishing it).
        if (pluginMode && ccrEnabled(session)) {
            reconcileReloadedRetrievals(session);
            pruneExpiredRetrievals(session);
            attachedRetrievals = snapshotPendingRetrievals(session);
            if (attachedRetrievals.length > 0) processedMessages = [...processedMessages, ...attachedRetrievals.map((i) => i.injection)];
        }
        // #1637: cumulative cache_control marks applied through the kernel's own
        // applier (same machine the round-2 adapter uses); marks ride the last
        // STABLE message — ephemeral tails (retrievals/sysNotes/nudge/id note)
        // never carry a breakpoint. Client-managed controls (message blocks,
        // tools entries — WC-010's combined budget) pass through untouched.
        // #8949: rebuild the client's breakpoint map from the per-message
        // sidecar against the outbound (stamped) ids — the codec's map is keyed
        // by the minted id, which collapses to "" on the egress plane and never
        // matches r<rid>, dropping every client breakpoint.
        const clientControls = clientCacheControlsFromSidecars(processedMessages as BiliMessage[]);
        anthropicCacheMarks = clientControls.size > 0 || anthropicToolsCarryCacheControl(parsed.tools)
            ? undefined
            : computeAnthropicMessageMarks(processedMessages as { id?: string }[], attachedRetrievals.length, session);
        // #6861: a client-managed session's moving breakpoints are pinned
        // cumulatively (same discipline as our own marks) so the outbound
        // history stays append-stable: without pinning, the client's last-
        // message breakpoint moves every turn and the old message's bytes
        // rewrite mid-history on every request. The pinned map is what the
        // round-2 adapter rebuilds from too (#2499). Proxy mode ONLY: in
        // plugin mode the host owns the rolling marks (opencode retouch
        // channel, "no accumulation" contract) — pinning there breaks the
        // host's latest-only discipline (opencode-rolling-cache-marks).
        const clientManaged = anthropicCacheMarks === undefined && !pluginMode;
        if (clientManaged) {
            const messageCap = Math.max(0, 4 - countAnthropicSystemCacheControls(parsed.system) - countAnthropicToolsCacheControls(parsed.tools));
            const liveIds = new Set(processedMessages.map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0));
            clientCacheControls = pinClientMessageMarks(clientControls, liveIds, session, messageCap);
        } else {
            clientCacheControls = clientControls;
        }
        // #3400: egress image rescale — outbound copies only; the originals
        // stay in session state/persistence untouched.
        let egressMessages = await applyImageRescalePass(processedMessages as BiliMessage[], { session, sessionId, log, maxDim: imageRescaleMaxDim(), toolArmed: imageRescaleToolArmed(session) });
        // #7398 all-lanes (ruling 7439-4): the egress round-trip for this
        // lane runs AFTER injectSystem below — the recorded system row must
        // be the lane's OUTBOUND system, post-injection (a pre-injection
        // client head would make the +U-visible system drift meaningless);
        // the pre-injection core is captured here so the record sees this
        // turn's messages regardless of the serve swap.
        const laneCoreForRecord = egressMessages;
        rebuiltMessages = coreToAnthropic(egressMessages, anthropicCacheMarks ?? clientCacheControls);
        if (sysNotes.length > 0) {
            rebuiltMessages = insertBeforeTrailingSystemRun(rebuiltMessages, sysNotes.map((text) => ({ role: "user" as const, content: text })));
        }

        systemOut = injectSystem(parsed, opts, prompts, loopConfig, surface, visibilityMarkers, laneDecisions.compressSurfaceOff, laneDecisions.mcpDialect, detectGenerationBoundary(session, processedMessages, log));
        // #8312 (the table-as-input-domain flip): RECORD the kernel's output
        // against the pre-kernel resolve's base, then serve the recorded view
        // back through the lane's converter — the outbound IS the table (flow
        // bytes for existing rows + this turn's fresh tail). The reject check
        // now sits pre-kernel (the seam above): a rejected turn never runs
        // processTurn, nothing is recorded, the retry self-heals. Record-only
        // turns (never armed, no latch) resolve pre-kernel too (so a damaged
        // mirror logs "turn not recorded" here as well), record against the
        // resolved base, and keep their default outbound — no swap.
        if (egressPlaneGateOn() && !anthropicTitleGen) {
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
                    systemText: extractSystem(systemOut) ?? "",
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
                        rebuiltMessages = coreToAnthropic(rebuilt, anthropicCacheMarks ?? clientCacheControls);
                    }
                }
            }
        }
        // #1637: stamp the steady body's system. NOTE: parsed.system stays the
        // #1085 frozen CLIENT head (injectSystem's in-place view) — the round-2
        // adapter consumes that frozen head and stamps its own rebuild, so NO
        // write-back here (writing the full systemOut back would double-append
        // the compress prompt on round-2, the exact F2 seam the matrix pins).
        systemOut = stampAnthropicSystemCacheControl(systemOut, anthropicCacheMarks !== undefined);
        if (injectTools) {
            toolsOut = injectTool(parsed.tools, [...(absorbActive ? [absorbTools.anthropic] : []), ...(rulesActive ? [RULE_TOOL] : []), ...(ccrEnabled(session) ? [retrieveToolsFor(retrieveToolName(session)).anthropic] : []), ...(imageRescaleToolArmed(session) ? [READ_ORIGINAL_IMAGE_TOOL] : []), ...(blockOpsActive ? blockOps.anthropic : [])], surface?.toolPrompts, ccrEnabled(session), externalSummaryEnabled(config));
        }
        // Nudge as a separate trailing user message (cache-friendly): the
        // system block stays byte-stable so the prefix cache survives.
        // Injected in BOTH modes (#451): in plugin mode the agent supplies the
        // ACP tools but has NO nudge channel of its own, so this proxy-side
        // nudge IS the proactive trigger — preflight alone only fires at the
        // hard limit. Ephemeral user message: not persisted, never enters the
        // agent's re-sent history, safe for the prefix-cache anchor.
        if (willInjectNudge && turn.nudge) {
            // #2228: model-decided timing. Only gentle/over-limit T1 arms ask
            // the model (a cheap side call over the session's cached prefix)
            // whether compressing NOW serves the current task; a strict-JSON
            // yes injects an explicit directive with a program-finalized span,
            // anything else injects nothing this round. EMERGENCY arms and
            // tier>=2 distillation keep the legacy advisory below.
            const useDecide = decide !== undefined && turn.nudge.tier === 1 && turn.nudge.breakdown.emergencyOverride !== 1;
            // Nudge debug record fields (billion-context-pi #326 parity) —
            // computed from the PRE-nudge array so the turnKey is the user
            // message, stable across the turn's re-injections.
            const nudgeMeta = nudgeDebugMeta(turn.nudge, rebuiltMessages);
            if (useDecide && ladderMode(session.metadata) === "fallback") {
                consumeFallback(session.metadata);
                try {
                    const rendered = renderNudgeText(turn.nudge, prompts, surface?.nudgeSections, "anthropic");
                    const renderedWithPayload = rendered.text;
                    if (rendered.text) {
                        const wireText = withBreakerRescueSuffix(session, withMarkerIntegrityNote(withSummaryBudgetNote(withFirstSightDrain(renderedWithPayload, turn.nudge.reason, externalSummaryEnabled(config)), externalSummaryEnabled(config)), visibilityMarkers));
                        rebuiltMessages = insertBeforeTrailingSystemRun(rebuiltMessages, [{ role: "user", content: wireText }]);
                        nudgeOutcome = "injected";
                        emitNudgeInjected({ sessionId, protocol: "anthropic", kind: "fallback", text: wireText, ts: Date.now(), ...nudgeMeta });
                    } else {
                        nudgeOutcome = "skipped";
                    }
                } catch (err) {
                    // #9072-L2: a render throw is NOT a silent skip — the
                    // legitimate empty-nudge case is the else branch above; a
                    // failure here must be loud like every other nudge outcome
                    // (the decision path logs too).
                    log("warn", `[${sessionId}] [acp-nudge] renderNudgeText failed (anthropic) — nudge injection skipped: ${err instanceof Error ? err.message : String(err)}`);
                    nudgeOutcome = "skipped";
                }
            } else if (useDecide) {
                const ranges = turn.nudge.compressibleRanges ?? [];
                // [#5688] the side call shares the main request's upstream —
                // un-deduped rebuiltMessages would 400 the decision too.
                // [#4570] and the side array must obey the system-position rule
                // on the array actually sent, which is exactly this one; #5432
                // inserts the prompt BEFORE a trailing client system run so the
                // backstop below stays a no-op for legal shapes.
                const sideBody: Record<string, unknown> = { ...parsed, messages: healAnthropicSystemPositions(insertBeforeTrailingSystemRun(dedupeAdjacentOutputConfig(rebuiltMessages), [{ role: "user", content: buildDecisionPrompt(ranges) }])), system: systemOut, tools: toolsOut, stream: false, max_tokens: decide.maxTokens };
                delete sideBody.prompt_cache_key;
                stripDecisionReasoningFields("anthropic", sideBody);
                const outcome = await runNudgeDecision({ req, opts, protocol: "anthropic", sideBody, session, log });
                if (outcome.kind === "yes") {
                    const span = resolveDecisionRange(outcome, ranges);
                    if (span) {
                        const wireText = withBreakerRescueSuffix(session, withMarkerIntegrityNote(withSummaryBudgetNote(withFirstSightDrain(buildDirectiveText(span.startRef, span.endRef, outcome.topic), turn.nudge.reason, externalSummaryEnabled(config)), externalSummaryEnabled(config)), visibilityMarkers));
                        rebuiltMessages = insertBeforeTrailingSystemRun(rebuiltMessages, [{ role: "user", content: wireText }]);
                        nudgeOutcome = "injected";
                        emitNudgeInjected({ sessionId, protocol: "anthropic", kind: "directive", text: wireText, ts: Date.now(), ...nudgeMeta });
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
                    const rendered = renderNudgeText(turn.nudge, prompts, surface?.nudgeSections, "anthropic");
                    const renderedWithPayload = rendered.text;
                    if (rendered.text) {
                        const wireText = withBreakerRescueSuffix(session, withMarkerIntegrityNote(withSummaryBudgetNote(withFirstSightDrain(renderedWithPayload, turn.nudge.reason, externalSummaryEnabled(config)), externalSummaryEnabled(config)), visibilityMarkers));
                        rebuiltMessages = insertBeforeTrailingSystemRun(rebuiltMessages, [{ role: "user", content: wireText }]);
                        nudgeOutcome = "injected";
                        emitNudgeInjected({ sessionId, protocol: "anthropic", kind: "advisory", text: wireText, ts: Date.now(), ...nudgeMeta });
                    } else {
                        nudgeOutcome = "skipped";
                    }
                } catch (err) {
                    // #9072-L2: a render throw is NOT a silent skip — the
                    // legitimate empty-nudge case is the else branch above; a
                    // failure here must be loud like every other nudge outcome
                    // (the decision path logs too).
                    log("warn", `[${sessionId}] [acp-nudge] renderNudgeText failed (anthropic) — nudge injection skipped: ${err instanceof Error ? err.message : String(err)}`);
                    nudgeOutcome = "skipped";
                }
            }
        } else if (emergencyPressureHeld) {
            nudgeOutcome = "gated";
        }
        // [#1343/#1457] surface any earlier undelivered retrieve as an ephemeral
        // trailing user note (after every stable message; only a client trailing
        // system run may follow it — #5432).
        // Snapshot WITHOUT consuming: forward() commits the ids only once
        // upstream accepts this request; on failure they ride the next one.
        const retrNotes = snapshotRetrievalNotes(session);
        const retrNote = renderRetrievalNotes(retrNotes);
        if (retrNote) {
            rebuiltMessages = insertBeforeTrailingSystemRun(rebuiltMessages, [{ role: "user", content: retrNote }]);
            attachedRetrievalNoteIds = retrNotes.map((n) => n.id);
        }
    } catch (err) {
        // #8970 (review ISSUE-1): a hard fault rethrown below kills prepare
        // before any reply/finalizeStream can settle the deferred batch; drop
        // it here so the client's retry of the same tail is not blocked by a
        // zombie pending until restart.
        if (preparedEgressHandle !== undefined) { clearEgressPending(preparedEgressHandle); preparedEgressHandle = undefined; }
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
        // half-built body (rebuiltMessages would stay null → TypeError below).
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
        // (parsed is the synth null-marker), so rebuiltMessages is null here and
        // "forwarding unchanged" would emit messages:null upstream. Re-decode the
        // client's real bytes (the body the probe retained).
        if (incrHit !== undefined && !Array.isArray(rebuiltMessages)) {
            // Strip the re-decoded bytes so echoed ACP panels / marker reports
            // can't leak upstream — same #7884 invariant as the F-B re-decode.
            const reb = JSON.parse(await incrHit.body.fullText()) as AnthropicRequestBody;
            stripRawStage(reb, "anthropic");
            rebuiltMessages = reb.messages;
        }
        if (attachedRetrievals.length > 0) dropRetrievals(session, attachedRetrievals.map((i) => i.ref), "prepare failed; forwarded unprocessed");
        processedMessages = [];
    }
    // #532: measure the outbound system+tools overhead for the status panel's
    // SysPrompt row — the kernel breakdown classifies messages only, and on
    // this wire the system rides the top-level `system` field outside the fold.
    session.metadata.systemPromptTokens = countSystemAndToolsTokens(extractSystem(systemOut), toolsOut);
    // #3397 durability-before-render: make this turn's ledger rows durable NOW
    // (synchronous SQLite ingest, no JSON envelope) so the refs the model is
    // about to see are on disk BEFORE the response is sent. Without this, a
    // crash before the debounced save (#5155) leaves rendered refs unbacked —
    // the #3397 orphaned-generation gap that makes a later turn cite refs the
    // gate rejects as "above the highest allocated ref". markDirty below keeps
    // the JSON envelope debounced; this only moves the small row ingest ahead.
    getStore().ingestRowsNow(session);
    // #5874 P2-final: the in-request snapshot flush above already persisted
    // this revision; re-arm the debounce only if the session mutated since
    // (stats probes land at the next flush) or the flush never landed.
    if (!snapFlush || !snapFlush.ok || (session.revisionEpoch ?? 0) !== snapFlush.epoch) markDirty(session);

    // [#5604] a preflight fold of the tail (soft protection relaxed to 0, or a
    // tail tool pair in neverPreserveRecentTools) can leave the outbound array
    // ending on an assistant turn, which Anthropic /
    // Bedrock reject as unsupported prefill. Close the tail with one thin user
    // nudge before the trailing system run, after every cache-stable message.
    // A client-authored assistant tail (deliberate prefill) passes through.
    const tailGuarded = ensureUserTail(rebuiltMessages, parsed.messages);
    if (tailGuarded !== rebuiltMessages) {
        log("warn", `[${sessionId}] trailing-assistant: closed outbound tail with a user nudge (#5604)`);
        rebuiltMessages = tailGuarded;
    }

    // [#5688] fold reconstruction can leave two per-turn effort directives
    // ({role:"system", content:[], output_config}) adjacent — OpenRouter rejects
    // that shape with a hard 400 on every retry. Collapse to the latter before
    // egress; the helper returns the input array unchanged on the clean path.
    const dedupedMessages = dedupeAdjacentOutputConfig(rebuiltMessages);
    if (dedupedMessages !== rebuiltMessages) {
        log("warn", `[${sessionId}] adjacent-output-config: collapsed duplicate effort directive(s) after fold reconstruction (#5688)`);
    }

    // #4570: notes, nudges and the retrieval note append AFTER coreToAnthropic's
    // heal, so the position rule is enforced again on the array actually sent.
    // This is the LAST transform: the rule is judged on the exact array the
    // upstream receives, with #5604's tail nudge and #5688's collapse in place.
    // The pass only re-voices illegal systems in place (never reorders), so the
    // trailing-user tail #5604 established stays last.
    const healedMessages = healAnthropicSystemPositions(dedupedMessages);
    // #8625: a client-authored assistant tail (prefill) whose content ends
    // with trailing whitespace — leftover newline or the single-space
    // placeholder marker stripping degrades a blanked slot to — is a hard
    // Anthropic 400. Trim at egress, on every assistant message: a
    // final-only trim mutates the message when it becomes history next
    // turn and breaks the prefix cache, so the egress bytes for a given
    // assistant turn must not depend on its position.
    const egressMessages = trimAssistantTrailingWhitespace(healedMessages);
    warnAnthropicThinkingPairs(parsed.messages, egressMessages, log, sessionId);
    const rebuilt: AnthropicRequestBody = { ...parsed, messages: egressMessages, system: systemOut, tools: toolsOut };
    // prompt_cache_key is the omp plugin's session id stamped for the proxy's
    // identity chain (#268), not part of the Anthropic Messages API — strip it
    // so the real upstream never sees a field it doesn't know.
    delete (rebuilt as Record<string, unknown>).prompt_cache_key;
    // #728: record the char-count upper bound of THIS turn's outbound payload
    // (post-fold messages + system/tools overhead + images) as the fallback
    // token source for upstreams that never report usage — read only while
    // lastInputTokens == 0 (effectiveTokenCount). When the kernel transform
    // above failed, processedMessages is empty and the forwarded body is the
    // UNPROCESSED projection — measure that instead so the fallback isn't
    // blinded to a system+tools-only floor.
    // Unprocessed projection — measure that instead so the fallback isn't
    // blinded to a system+tools-only floor. The image reserve is shared by
    // both calibers below (one tree walk instead of two).
    const imageReserve = imageReserveFor(session, "anthropic", rebuilt, opts, upstreamOrigin);
    session.stats.localInputEstimate = estimateCoreMessagesUpper(processedMessages.length > 0 ? processedMessages : originalMessages)
        + countSystemAndToolsTokens(extractSystem(systemOut), toolsOut)
        + imageReserve;
    // #1933 F1: billed-caliber twin of the row above (chars/4 instead of
    // char-count upper bound) — settleUsageReport pairs it with this turn's
    // usage report to learn the per-route estimate-calibration factor k̂.
    session.stats.lastLocalTextEstimate = estimateCoreMessages(processedMessages.length > 0 ? processedMessages : originalMessages)
        + countSystemAndToolsTokens(extractSystem(systemOut), toolsOut)
        + imageReserve;
    // #4805: id-membership evidence for the settle gate — the envelope ids
    // when the lane sends them (any rollout state), else the tool-call ids
    // resent in the history. Placed after the payload row above so the
    // main-scale tiebreak sees this request's own upper bound.
    probeRequestMembership(session, collectRequestIds(incomingMsgIds, originalMessages), session.stats.localInputEstimate ?? 0);
    if (upstreamOrigin) session.stats.lastLocalTextEstimateOrigin = upstreamOrigin;
    if (nudgeOutcome === "injected") recordNudgeInject(session, nudge);
    // Plugin envelope ack (4-lane): the client anchors its NEXT turn on this
    // ack (<base_rid>); absent/unparseable on a 200 → it keeps the prior
    // boundary and re-appends (#8738 keeps the ack; a create on a live ledger is
    // fenced — never a silent re-create).
    let ackHeaders = msgidModeHeaders;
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
        if (ack !== undefined) ackHeaders = { ...(ackHeaders ?? {}), [ENV_ACK_HEADER]: ack };
    }
    return { body: JSON.stringify(rebuilt), parsedBody: rebuilt, session, attachedRetrievals, attachedRetrievalNoteIds, processedMessages, originalMessages, judgeBaseline, anthropicSystem: parsed.system, anthropicBillingBlock, anthropicCacheMarks, anthropicClientCacheControls: clientCacheControls, systemNotes: sysNotes, protocol: "anthropic", egressPendingHandle: preparedEgressHandle, responseExtraHeaders: ackHeaders, stream, compressInjected: injectTools, pluginMode, mcpDialectNote: laneDecisions.mcpDialect, nudge, nudgeOutcome, nudgeStampsBefore: nudgeOutcome === "injected" ? nudgeStampsBefore : undefined, prompts, surface, renderTags: renderStrategy, dropReasoning: (msgs: BiliMessage[]) => applyReasoningDrop(msgs, reasoningPlan, log, sessionId) } as Prepared;
}

export const TRAILING_ASSISTANT_NUDGE = "[bili] Earlier context was compressed above. Continue the task.";

const lastNonSystemRole = (messages: readonly AnthropicWireMessage[]): string | undefined => messages.findLast((m) => m.role !== "system")?.role;

// #8625: trim trailing whitespace from assistant messages at egress.
// Anthropic 400s only on a FINAL assistant tail, but the trim applies to
// every assistant turn: trimming only the final one rewrites its bytes
// when it becomes mid-history next turn, mutating the cached prefix
// (cache-proof / cache-friendly-plugin anthropic lanes). Position-
// independent egress bytes keep history byte-stable. Text blocks that
// empty out are dropped, and the message itself goes when nothing
// remains. Non-text blocks (tool_use, signed thinking) are never
// rewritten. Returns the input array unchanged when there is nothing
// to trim.
export function trimAssistantTrailingWhitespace(messages: AnthropicWireMessage[]): AnthropicWireMessage[] {
    let out: AnthropicWireMessage[] | undefined;
    for (let idx = 0; idx < messages.length; idx++) {
        const msg = messages[idx]!;
        const trimmed = msg.role === "assistant" ? trimAssistantMessage(msg) : msg;
        if (trimmed === msg) { out?.push(msg); continue; }
        out ??= messages.slice(0, idx);
        if (trimmed !== undefined) out.push(trimmed);
    }
    return out ?? messages;
}

// One assistant message with its trailing text whitespace trimmed, the
// message itself when untouched, or undefined when nothing remains.
function trimAssistantMessage(msg: AnthropicWireMessage): AnthropicWireMessage | undefined {
    if (typeof msg.content === "string") {
        const trimmed = msg.content.trimEnd();
        if (trimmed === msg.content) return msg;
        return trimmed.length === 0 ? undefined : { ...msg, content: trimmed };
    }
    if (!Array.isArray(msg.content)) return msg;
    const blocks = [...msg.content] as Array<Record<string, unknown>>;
    let changed = false;
    // Trim the LAST text block even when non-text blocks follow it: a
    // fold turn merges the assistant prose with its compress tool_use
    // into one message, and the prose bytes must match the turn where
    // that same prose was the final text-only tail.
    for (;;) {
        let k = -1;
        for (let i = blocks.length - 1; i >= 0; i--) {
            const part = blocks[i]!;
            if (typeof part.text === "string" && (part.type === undefined || part.type === "text")) { k = i; break; }
        }
        if (k < 0) break;
        const part = blocks[k]!;
        const trimmed = (part.text as string).trimEnd();
        if (trimmed.length > 0) {
            if (trimmed !== part.text) { blocks[k] = { ...part, text: trimmed }; changed = true; }
            break;
        }
        blocks.splice(k, 1);
        changed = true;
    }
    if (!changed) return msg;
    return blocks.length === 0 ? undefined : { ...msg, content: blocks as AnthropicWireMessage["content"] };
}

export function ensureUserTail(messages: AnthropicWireMessage[], clientMessages: readonly AnthropicWireMessage[]): AnthropicWireMessage[] {
    if (lastNonSystemRole(messages) !== "assistant" || lastNonSystemRole(clientMessages) === "assistant") return messages;
    return insertBeforeTrailingSystemRun(messages, [{ role: "user", content: TRAILING_ASSISTANT_NUDGE }]);
}

// #2648: true when any system block pins cache_control.scope:"global". bili's
// narrower-scope ACP-tool injection renders ahead of such a block and 400s
// upstream (see the passthrough gate above), so the host must be left untouched.
function hasGlobalScopeSystem(parsed: AnthropicRequestBody): boolean {
    const sys = parsed.system;
    if (!Array.isArray(sys)) return false;
    return sys.some((b) => (b.cache_control as { scope?: unknown } | undefined)?.scope === "global");
}

// #4491: id-set algebra over the pinned observation. The unified store does
// the mechanical append/tombstone/reactivate at ingest; this is the judgment
// layer — vanish-reason classification (compressed vs deleted) and epoch
// detection — surfaced as logs + bounded session metadata counters. Best
// effort by design: an observability failure must never disturb the turn.
const MSGID_OBSERVED_CAP = 65_536;

function noteMsgIdObservation(session: Session, ids: string[], msgs: BiliMessage[], log: (level: string, msg: string) => void, sessionId: string): void {
    try {
        const prevRaw = session.metadata["msgidObserved"];
        const prev = Array.isArray(prevRaw) ? (prevRaw as string[]) : [];
        const covered = new Set<string>();
        for (const b of session.state.blocks) if (b.active) for (const id of b.effectiveMessageIds) covered.add(id);
        const summarySeen = msgs.some((m) => looksLikeSummaryCarrier(m));
        const stats = alignIdSet(prev, ids, { coveredIds: covered, summarySeen });
        if (stats.epoch) {
            session.metadata["msgidEpochs"] = ((session.metadata["msgidEpochs"] as number | undefined) ?? 0) + 1;
            log("warn", `[${sessionId}] [msgid] generation switch detected (${String(prev.length)}→${String(ids.length)} ids overlap-ratio below threshold) — controlled rebuild, tombstones keep history (#4491)`);
        } else if (stats.vanished.length > 0 || stats.appends.length > 0 || stats.edits.length > 0) {
            const compressed = stats.vanished.filter((v) => v.reason === "compressed").length;
            log("info", `[${sessionId}] [msgid] aligned kept=${String(stats.kept)} appends=${String(stats.appends.length)} vanished=${String(stats.vanished.length)}(compressed=${String(compressed)}) edits=${String(stats.edits.length)}`);
        }
        session.metadata["msgidObserved"] = ids.length <= MSGID_OBSERVED_CAP ? ids : [];
    } catch (err) {
        log("warn", `[${sessionId}] [msgid] observation accounting failed: ${String(err)}`);
    }
}
