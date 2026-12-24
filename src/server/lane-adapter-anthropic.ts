import type { ToolPrompts } from "acp-kernel";
import {
    anthropicToCore,
    buildSystem,
    coreToAnthropic,
    extractSystem,
    healAnthropicSystemPositions,
    insertBeforeTrailingSystemRun,
    type AnthropicRequestBody,
    type AnthropicWireMessage,
    type BiliMessage,
} from "acp-kernel/wire";
import { rewriteInboundThreadContinue } from "./thread-tracking.js";
import {
    captureThreadsTurn,
    estimateThreadsTokens,
    isThreadsBody,
    threadsReforgeEnabled,
} from "./threads-lane.js";
import {
    computeReasoningBlankConfig,
    dedupeAdjacentOutputConfig,
    imageReserveFor,
    warnAnthropicThinkingPairs,
    type Prepared,
} from "../server.js";
import { stripDecisionReasoningFields } from "../nudge-decide.js";
import { emitNudgeInjected, nudgeDebugMeta } from "../nudge-debug.js";
import {
    ABSORB_TOOL_NAME,
    READ_ORIGINAL_IMAGE_TOOL,
    RULE_TOOL,
    absorbToolsFor,
    blockOpsTools,
    retrieveToolsFor,
    withSummaryBudgetNote,
} from "../compress-tool.js";
import { renderRetrievalNotes, retrieveToolName, snapshotRetrievalNotes } from "../store.js";
import { detectGenerationBoundary } from "../generation-boundary.js";
import {
    estimateCoreMessages,
    estimateCoreMessagesUpper,
    extractBillingAttributionBlock,
} from "../preflight.js";
import {
    anthropicToolsCarryCacheControl,
    clientCacheControlsFromSidecars,
    computeAnthropicMessageMarks,
    countAnthropicSystemCacheControls,
    countAnthropicToolsCacheControls,
    pinClientMessageMarks,
    stampAnthropicSystemCacheControl,
} from "../loop/cache-control.js";
import { reconcileSystemAnchor } from "../system-anchor.js";
import { isStrictReasoningEcho, modelIdOf } from "../strict-echo.js";
import { stripRawStage, type RawStripCounts } from "../marker/engine.js";
import { egressPlaneGateOn, renderNone as knobRenderNone } from "../knobs.js";
import { isAutoModeClassifier } from "../auto-mode-forge.js";
import { countSystemAndToolsTokens } from "./budget.js";
import { injectSystem, injectTool } from "./inject.js";
import { featureEnabled } from "../rollout.js";
import {
    MSGID_MODE_HEADER,
    applyMsgIdPin,
    applyMsgSeqStamps,
    applyWireMsgIdPin,
    validateMsgIds,
    validateMsgSeqs,
    validateWireMsgIds,
    wirePinGroups,
} from "../msgid-pin.js";
import { tryIncrementalPin } from "../snapshot/stage0.js";
import { collectRequestIds, probeRequestMembership } from "../request-membership.js";
import { alignIdSet, looksLikeSummaryCarrier } from "../msgid-algebra.js";
import type { Session } from "../session.js";
import type {
    AppendSystemNotesCtx,
    CacheMarksCtx,
    LaneArgs,
    LaneCacheState,
    LanePreparedExtra,
    MsgidPinCtx,
    NudgePostInjectCtx,
    RetrievalNotesCtx,
    StatsCtx,
    SystemAssemblyCtx,
    WireLaneAdapter,
} from "./lane-runtime.js";
import type { CompressReasoningConfig } from "../reasoning-drop.js";

// ─── anthropic-wire helpers (moved out of prepare-anthropic.ts) ───────────

export const TRAILING_ASSISTANT_NUDGE = "[bili] Earlier context was compressed above. Continue the task.";

const lastNonSystemRole = (messages: readonly AnthropicWireMessage[]): string | undefined =>
    messages.findLast((m) => m.role !== "system")?.role;

/**
 * #5604 Egress-plane invariant: every outbound request must end with a USER
 * message. When the fold pipeline closes the tail with an assistant message
 * (the nudge was NOT injected), append a trailing user nudge so the wire
 * never presents a dangling assistant turn.
 */
export function ensureUserTail(
    messages: AnthropicWireMessage[],
    clientMessages: readonly AnthropicWireMessage[],
): AnthropicWireMessage[] {
    if (lastNonSystemRole(messages) !== "assistant") return messages;
    if (lastNonSystemRole(clientMessages) === "assistant") return messages;
    return insertBeforeTrailingSystemRun(messages, [
        { role: "user", content: TRAILING_ASSISTANT_NUDGE },
    ]);
}

function hasGlobalScopeSystem(parsed: AnthropicRequestBody): boolean {
    const sys = parsed.system;
    if (!Array.isArray(sys)) return false;
    return sys.some((b) => (b.cache_control as { scope?: unknown } | undefined)?.scope === "global");
}

// ─── msgid observation telemetry (#6525) ──────────────────────────────────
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

export const anthropicLaneAdapter: WireLaneAdapter = {
    protocol: "anthropic",
    renderStrategy() {
        return knobRenderNone() ? "none" : "text-plus-tool-result";
    },
    imageReserveWire: "anthropic",
    // injectSystem hard-codes the "function" dialect internally; the shared
    // sysParts path (which reads `dialect`) is skipped for lanes with an
    // assembleSystem hook, so this value is never consumed — "function" is the
    // safe literal for the Anthropic family.
    dialect: "function",
    // #4315/#5560: the title generator runs with a tiny max_tokens budget; the
    // anthropic wire signals this with `max_tokens` (NOT generationConfig).
    isTitleGen: ({ parsed }) =>
        typeof (parsed as AnthropicRequestBody).max_tokens === "number" &&
        (parsed as AnthropicRequestBody).max_tokens! <= 200,
    // anthropic gates tool injection on `modelSurfaceOn` (no title-gen guard),
    // unlike google/openai which gate on `!isTitleGen`.
    gateToolInjectOnTitleGen: false,
    toCore(parsed, opts) {
        const c = anthropicToCore(parsed as AnthropicRequestBody, { egressPlaneOn: opts.egressPlaneOn });
        return { msgs: c.msgs, systemText: extractSystem((parsed as AnthropicRequestBody).system) ?? "" };
    },
    coreToWire(core, opts) {
        const state = opts.state as { cacheMarks?: Map<string, { type: "ephemeral" }>; clientCacheControls?: Map<string, unknown> } | undefined;
        return coreToAnthropic(core as BiliMessage[], (state?.cacheMarks ?? state?.clientCacheControls) as Map<string, unknown> | undefined);
    },
    appendNudge(contents, text) {
        return insertBeforeTrailingSystemRun(contents as AnthropicWireMessage[], [{ role: "user", content: text }]);
    },
    buildBody(a) {
        const parsed = a.parsed as AnthropicRequestBody;
        let contents = a.contents as AnthropicWireMessage[];
        const tailGuarded = ensureUserTail(contents, parsed.messages);
        if (tailGuarded !== contents) {
            a.log("warn", `[${a.sessionId}] trailing-assistant: closed outbound tail with a user nudge (#5604)`);
        }
        const deduped = dedupeAdjacentOutputConfig(tailGuarded);
        if (deduped !== tailGuarded) {
            a.log("warn", `[${a.sessionId}] adjacent-output-config: collapsed duplicate effort directive(s) after fold reconstruction (#5688)`);
        }
        const healed = healAnthropicSystemPositions(deduped);
        warnAnthropicThinkingPairs(parsed.messages, healed, a.log, a.sessionId);
        const rebuilt: AnthropicRequestBody = { ...parsed, messages: healed, system: a.system as AnthropicRequestBody["system"], tools: a.tools as AnthropicRequestBody["tools"] };
        delete (rebuilt as Record<string, unknown>).prompt_cache_key;
        return rebuilt as unknown as Record<string, unknown>;
    },
    buildDecideSideBody(a) {
        const sideBody: AnthropicRequestBody = {
            ...(a.parsed as AnthropicRequestBody),
            messages: healAnthropicSystemPositions(
                insertBeforeTrailingSystemRun(
                    dedupeAdjacentOutputConfig(a.contents as AnthropicWireMessage[]),
                    [{ role: "user", content: a.promptText }],
                ),
            ),
            system: a.system as AnthropicRequestBody["system"],
            tools: a.tools as AnthropicRequestBody["tools"],
            stream: false,
            max_tokens: a.maxTokens,
        };
        delete (sideBody as Record<string, unknown>).prompt_cache_key;
        stripDecisionReasoningFields("anthropic", sideBody);
        return sideBody as unknown as Record<string, unknown>;
    },
    stripMarkers(parsed: unknown): RawStripCounts {
        return stripRawStage(parsed, "anthropic");
    },
    injectTools(a) {
        return injectTool(a.tools as unknown[], a.specs, a.toolPrompts as ToolPrompts | undefined, a.ccrOn, a.externalOn);
    },
    toolSpecs(a) {
        const absorbTools = absorbToolsFor((a.absorbBlock as { toolName?: string } | undefined)?.toolName ?? ABSORB_TOOL_NAME);
        const blockOps = blockOpsTools();
        return [
            ...(a.absorbActive ? [absorbTools.anthropic] : []),
            ...(a.rulesActive ? [RULE_TOOL] : []),
            ...(a.ccrOn ? [retrieveToolsFor(retrieveToolName(a.session)).anthropic] : []),
            ...(a.imageRescaleArmed ? [READ_ORIGINAL_IMAGE_TOOL] : []),
            ...(a.blockOpsActive ? blockOps.anthropic : []),
        ];
    },
    egressTailKey(parsed) {
        return JSON.stringify((parsed as AnthropicRequestBody).messages ?? null);
    },
    inboundMessageCount(parsed) {
        const messages = (parsed as AnthropicRequestBody).messages;
        return Array.isArray(messages) ? messages.length : 1;
    },
    inboundConversation(body) {
        return (body as AnthropicRequestBody).messages;
    },
    buildPreparedExtra(a: LanePreparedExtra): Partial<Prepared> {
        return {
            anthropicSystem: (a.parsed as AnthropicRequestBody).system,
            anthropicBillingBlock: a.laneDecisions.billingBlockWanted
                ? extractBillingAttributionBlock((a.parsed as AnthropicRequestBody).system)
                : undefined,
            anthropicCacheMarks: a.cacheMarks,
            anthropicClientCacheControls: a.clientCacheControls,
            systemNotes: a.systemNotes,
            renderTags: a.renderStrategy,
            reasoningBlank: a.reasoningBlank,
            attachedRetrievals: a.attachedRetrievals,
            attachedRetrievalNoteIds: a.attachedRetrievalNoteIds,
        };
    },

    // ─── anthropic-specific hooks ──────────────────────────────────────────

    // #9174: the three inbound passthroughs run BEFORE any kernel work and
    // byte-forward the request. preSpine runs AFTER the msgid strip so the
    // forwarded body never carries bili-namespaced fields.
    preSpine(a: LaneArgs): Prepared | undefined {
        const { session, log, stream, prompts, surface, pluginMode, opts } = a;
        const sessionId = session.id;
        const parsed = a.parsed as AnthropicRequestBody;

        if (isAutoModeClassifier(parsed)) {
            log("info", `[${sessionId}] auto-mode classifier passthrough (skipping compress injection)`);
            return {
                body: JSON.stringify(parsed), session, processedMessages: [], originalMessages: [],
                anthropicSystem: parsed.system, protocol: "anthropic", stream, compressInjected: false,
                pluginMode, nudge: undefined, prompts, surface,
            } as Prepared;
        }
        if (!pluginMode && isThreadsBody(parsed)) {
            const mirror = captureThreadsTurn(sessionId, parsed, log);
            const prepared = {
                body: JSON.stringify(parsed), session, processedMessages: [], originalMessages: [],
                anthropicSystem: parsed.system, protocol: "anthropic", stream, compressInjected: false,
                pluginMode, nudge: undefined, prompts, surface, threadsLane: true,
            } as Prepared;
            const threadsWindow = opts.modelContextLimit && opts.modelContextLimit > 0 ? opts.modelContextLimit : 200_000;
            if (
                mirror.available &&
                (parsed.thread as { type?: unknown }).type === "continue" &&
                threadsReforgeEnabled() &&
                estimateThreadsTokens(mirror.meta, mirror.entries) > threadsWindow
            ) {
                prepared.threadsReforge = { sessionId, entries: mirror.entries, meta: mirror.meta, windowTokens: threadsWindow };
            }
            return prepared;
        }
        if (!pluginMode && hasGlobalScopeSystem(parsed)) {
            log("info", `[${sessionId}] global-scope system passthrough (skipping compress injection, #2648)`);
            return {
                body: JSON.stringify(parsed), session, processedMessages: [], originalMessages: [],
                anthropicSystem: parsed.system, protocol: "anthropic", stream, compressInjected: false,
                pluginMode, nudge: undefined, prompts, surface,
            } as Prepared;
        }
        rewriteInboundThreadContinue(parsed as unknown as { thread?: unknown }, session, log, sessionId);
        return undefined;
    },

    // anthropic's kernel options (#9174): dshWitness rebase detection, retrievals
    // enabled, resolvedModel override, NO reasoningBlank in the pipeline args
    // (it is computed separately and passed via the reasoningBlank field).
    kernelOptions(a) {
        return {
            detectRewrite: { shouldRun: !(a as LaneArgs & { dshRebased: boolean }).dshRebased, dshWitness: true },
            retrievals: true,
            modelForDiag: (a as LaneArgs).resolvedModel ?? (a.parsed as AnthropicRequestBody).model,
        };
    },

    // #9176/#3222: the reasoning-blank config is computed on the pre-kernel
    // render view (hide-compress-calls strips the anchor), so it must run here,
    // not inside the pipeline.
    computeReasoningBlank(a) {
        return computeReasoningBlankConfig(
            a.renderMsgs as BiliMessage[],
            a.reasoning,
            isStrictReasoningEcho(a.session, a.upstreamOrigin, modelIdOf(a.parsed)),
        );
    },

    // #1085: the anthropic system is assembled by injectSystem (NOT the shared
    // sysParts path). The stable-anchor reconciliation runs here too (it mutates
    // parsed.system before injectSystem reads it).
    assembleSystem(a: SystemAssemblyCtx) {
        let sysNotes: string[] = [];
        if (a.opts.stableSystemAnchor && !a.pluginMode) {
            const body = a.parsed as AnthropicRequestBody;
            const fresh = extractSystem(body.system);
            const outcome = reconcileSystemAnchor(a.session, "anthropic", fresh, a.sessionId, a.log);
            sysNotes = outcome.notes;
            if (outcome.outbound !== fresh) body.system = buildSystem(outcome.outbound, body.system);
        }
        const systemOut = injectSystem(
            a.parsed as AnthropicRequestBody,
            a.opts,
            a.prompts,
            a.loopConfig,
            a.surface,
            a.visibilityMarkers,
            a.laneDecisions.compressSurfaceOff,
            a.laneDecisions.mcpDialect,
            detectGenerationBoundary(a.session, a.processedMessages, a.log),
        );
        return { systemOut, outboundSystem: extractSystem(systemOut) ?? "", sysNotes };
    },

    // #1637/#8949/#9176: prompt-cache breakpoint management. computeOn runs on
    // the post-kernel view (non-incremental) or the served view (incremental);
    // stampSystem re-applies the cache_control on the system field after render.
    cacheMarks: {
        computeOn(a: CacheMarksCtx): LaneCacheState {
            const clientControls = clientCacheControlsFromSidecars(a.view as BiliMessage[]);
            const parsedBody = a.parsed as AnthropicRequestBody;
            const marks =
                clientControls.size > 0 || anthropicToolsCarryCacheControl(parsedBody.tools)
                    ? undefined
                    : computeAnthropicMessageMarks(a.view as { id?: string }[], a.attachedRetrievals.length, a.session);
            const clientManaged = marks === undefined && !a.pluginMode;
            let clientCacheControls: Map<string, unknown> | undefined;
            if (clientManaged) {
                const messageCap = Math.max(
                    0,
                    4 - countAnthropicSystemCacheControls(parsedBody.system) - countAnthropicToolsCacheControls(parsedBody.tools),
                );
                const liveIds = new Set(
                    a.view.map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0),
                );
                clientCacheControls = pinClientMessageMarks(clientControls, liveIds, a.session, messageCap);
            } else {
                clientCacheControls = clientControls;
            }
            return { marks, clientCacheControls };
        },
        stampSystem(systemOut: unknown, state: LaneCacheState | undefined): unknown {
            return stampAnthropicSystemCacheControl(systemOut as AnthropicRequestBody["system"], state?.marks !== undefined);
        },
    },

    // #1085: system notes are re-inserted before the trailing system run when the
    // request was NOT served from the ledger (the served view already carries them).
    appendSystemNotes(a: AppendSystemNotesCtx): unknown {
        if (!a.servedFromLedger && a.sysNotes.length > 0) {
            return insertBeforeTrailingSystemRun(
                a.contents as AnthropicWireMessage[],
                a.sysNotes.map((text) => ({ role: "user" as const, content: text })),
            );
        }
        return a.contents;
    },

    // #326 parity: the anthropic nudge telemetry keys the turn on the PRE-nudge
    // contents (nudgeDebugMeta), and the kind label differs from the spine's
    // fallback/decide/legacy triple.
    nudgePostInject(a: NudgePostInjectCtx): void {
        emitNudgeInjected({
            sessionId: a.sessionId,
            protocol: "anthropic",
            kind: a.kind === "fallback" ? "fallback" : a.kind === "decide" ? "directive" : "advisory",
            text: a.text,
            ts: Date.now(),
            ...nudgeDebugMeta(a.nudge, a.preContents as Array<{ role?: string; content?: unknown }>),
        });
    },

    // anthropic wraps every nudge text in the summary-budget note (#9174); the
    // other lanes' spine does not.
    nudgeBudgetNote(a: { text: string; externalOn: boolean }): string {
        return withSummaryBudgetNote(a.text, a.externalOn);
    },

    // #9174: retrieval notes are rendered onto the outbound contents after the
    // nudge, and the note ids are recorded for the ledger.
    retrievalNotes(a: RetrievalNotesCtx): { contents: unknown; attachedRetrievalNoteIds: string[] } {
        const retrNotes = snapshotRetrievalNotes(a.session);
        const retrNote = renderRetrievalNotes(retrNotes);
        const contents = retrNote
            ? insertBeforeTrailingSystemRun(a.contents as AnthropicWireMessage[], [{ role: "user", content: retrNote }])
            : a.contents;
        return { contents, attachedRetrievalNoteIds: retrNotes.map((n) => n.id) };
    },

    // #9174: the anthropic stats carry BOTH the upper-bound localInputEstimate
    // and the billable lastLocalTextEstimate, plus the request-membership probe.
    recordStats(a: StatsCtx): void {
        const imageReserve = imageReserveFor(a.session, "anthropic", a.rebuilt, a.opts, a.upstreamOrigin);
        const localInputEstimate =
            estimateCoreMessagesUpper(a.processedMessages.length > 0 ? a.processedMessages : a.originalMessages) +
            countSystemAndToolsTokens(extractSystem(a.systemOut as AnthropicRequestBody["system"]), a.toolsOut) +
            imageReserve;
        a.session.stats.localInputEstimate = localInputEstimate;
        a.session.stats.lastLocalTextEstimate =
            estimateCoreMessages(a.processedMessages.length > 0 ? a.processedMessages : a.originalMessages) +
            countSystemAndToolsTokens(extractSystem(a.systemOut as AnthropicRequestBody["system"]), a.toolsOut) +
            imageReserve;
        probeRequestMembership(
            a.session,
            collectRequestIds(a.incomingMsgIds, a.originalMessages),
            a.session.stats.localInputEstimate ?? 0,
        );
        if (a.upstreamOrigin) a.session.stats.lastLocalTextEstimateOrigin = a.upstreamOrigin;
    },

    // #6525/#4316/#6785: the anthropic msgid pin is the most elaborate of the
    // four lanes (wire-pin groups, incremental pin, seq stamps, mode header).
    msgidPin(a: MsgidPinCtx): { msgs: BiliMessage[]; msgidModeHeaders: Record<string, string> | undefined } {
        const { sessionId, log, pluginMode } = a;
        let msgs = a.msgs;
        let msgidPinMode: "incremental" | "full" | null = null;
        let msgidModeHeaders: Record<string, string> | undefined;
        const incomingMsgIds = a.incomingMsgIds;
        const incomingMsgSeqs = a.incomingMsgSeqs;

        if (pluginMode && (incomingMsgIds !== undefined || incomingMsgSeqs !== undefined)) {
            if (featureEnabled("pluginLaneServerHistory")) {
                if (!a.egressPlaneOn) {
                    const wireG = (() => {
                        const g = wirePinGroups(msgs);
                        return g !== null && g.split ? g : null;
                    })();
                    const idsFullForm =
                        Array.isArray(incomingMsgIds) &&
                        (incomingMsgIds.length === msgs.length ||
                            (wireG !== null && incomingMsgIds.length === wireG.size))
                            ? (incomingMsgIds as string[])
                            : undefined;
                    const wireHit =
                        wireG !== null &&
                        Array.isArray(incomingMsgIds) &&
                        incomingMsgIds.length === wireG.size &&
                        incomingMsgIds.length !== msgs.length;
                    const v =
                        idsFullForm === undefined
                            ? undefined
                            : wireHit
                              ? validateWireMsgIds(idsFullForm, wireG, true)
                              : validateMsgIds(idsFullForm, msgs.length, true);
                    if (v !== undefined && v.ok) {
                        msgs = wireHit ? applyWireMsgIdPin(msgs, wireG, v.ids) : applyMsgIdPin(msgs, v.ids);
                        noteMsgIdObservation(a.session, v.ids, msgs, log, sessionId);
                        msgidPinMode = "incremental";
                    } else if (v !== undefined) {
                        log("warn", `[${sessionId}] [msgid] pin rejected (${v.reason}) — falling back to content-derived ids (#4491)`);
                        msgidPinMode = "full";
                    } else if (Array.isArray(incomingMsgIds) && incomingMsgIds.length > 0 && incomingMsgIds.length !== msgs.length) {
                        const ip = tryIncrementalPin(sessionId, "anthropic", msgs, incomingMsgIds as string[], log);
                        if (ip !== null) {
                            msgs = ip;
                            noteMsgIdObservation(a.session, ip.map((m) => m.id), msgs, log, sessionId);
                            msgidPinMode = "incremental";
                        } else {
                            msgidPinMode = "full";
                        }
                    }
                }
                const sv = incomingMsgSeqs === undefined ? undefined : validateMsgSeqs(incomingMsgSeqs, msgs.length);
                if (sv !== undefined && sv.ok) {
                    msgs = applyMsgSeqStamps(msgs, sv.seqs);
                } else if (sv !== undefined) {
                    log("warn", `[${sessionId}] [msgid] ledger seq stamps rejected (${sv.reason}) — folding back to unstamped messages (#4316)`);
                }
            } else {
                log("info", `[${sessionId}] [msgid] biliMsgIds present but pluginLaneServerHistory rollout is off for this install — field stripped, ids not pinned (#4491)`);
            }
        }
        if (msgidPinMode === "full" || (featureEnabled("pluginMsgIdIncremental") && msgidPinMode !== null)) {
            msgidModeHeaders = { [MSGID_MODE_HEADER]: msgidPinMode };
        }
        return { msgs, msgidModeHeaders };
    },

    // #9174: the anthropic fingerprint hashes the RAW system field (not the
    // extracted text), matching the pre-refactor noteSystemPromptFingerprint call.
    fingerprintSystem(a: { parsed: Record<string, unknown> }): unknown {
        return a.parsed.system;
    },
};
