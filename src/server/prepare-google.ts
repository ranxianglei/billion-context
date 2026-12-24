import http from "node:http";
import type {CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts} from "acp-kernel";
import {renderNudgeText} from "acp-kernel";
import {recordNudgeInject} from "../cache-ledger.js";
import {coreToGoogle, googleToCore, normalizeGoogleUserPartOrder, type BiliMessage, type GoogleContent, type GoogleRequestBody, type GoogleSystemInstruction, type GoogleTool} from "acp-kernel/wire";
import type {ProxyOptions} from "../config.js";
import {MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD, applyMsgIdPin, applyWireMsgIdPin, validateMsgIds, validateWireMsgIds, wirePinGroups} from "../msgid-pin.js";
import {featureEnabled} from "../rollout.js";
import {pluginAgentHeader, reconcilePluginFoldCallIds} from "../plugin.js";
import {currentCalibrationFactor} from "../util.js";
import {effectiveTokenCount, imageReserveFor, resolveKnownOutputCeiling, runNudgeDecision, stripKernelSummaries, usageGradeInputBaseline, type Prepared} from "../server.js";
import {buildDecisionPrompt, buildDirectiveText, consumeFallback, ladderMode, resolveDecisionRange, stripDecisionReasoningFields, type DecideConfig} from "../nudge-decide.js";
import {reconcileFoldCoverage, noteSystemPromptFingerprint, resolveFoldReconcileMode} from "../fold-reconcile.js";
import {maybeSnapshotView} from "./snapshot-render.js";
import {storedMessagesFor, storedRowLookupFor} from "../fold-decomposition-lookup.js";
import {withBreakerRescueSuffix} from "../stream.js";
import {coveredRealHistoryIds, markDirty, type Session} from "../session.js";
import {getStore} from "../persist.js";
import {buildAck, EnvelopeRejectError, ENV_ACK_HEADER} from "./envelope.js";
import {tryIncrementalPin} from "../snapshot/stage0.js";
import {ABSORB_TOOL_NAME, READ_ORIGINAL_IMAGE_TOOL_GOOGLE, RULE_TOOL_GOOGLE, absorbToolsFor, blockOpsTools, buildAbsorbSystemPrompt, buildAcpTagsOnlyPrompt, buildCompressSystemPrompt, retrieveToolsFor, withFirstSightDrain, withMarkerIntegrityNote, withMcpDialectNote, withSummaryBudgetNote, withProjectAttribution} from "../compress-tool.js";
import {absorbToolName} from "../absorb.js";
import {buildBlockOpsSystemPrompt} from "acp-kernel";
import {ccrEnabled, ccrLoopConfig, contentStoreOf, imageRescaleToolArmed, retrieveToolName} from "../store.js";
import {rulesEnabled} from "../rules-feature.js";
import {conversationPromptSections, externalSummaryEnabled, messageTimestampSections} from "../external-summary-surface.js";
import {detectGenerationBoundary, GENERATION_BOUNDARY_NOTE} from "../generation-boundary.js";
import {reconcileSystemAnchor} from "../system-anchor.js";
import {logRawStripCounts, markerArtifactCount, stripRawStage} from "../marker/engine.js";
import {egressPlaneGateOn, renderNone as knobRenderNone} from "../knobs.js";
import {clampOutgoingOutput, countSystemAndToolsTokens, dshLedgerFloorTokens} from "./budget.js";
import {estimateCoreMessages} from "../preflight.js";
import {effectiveAbsorbBlock, effectiveBlockOpsEnabled} from "./prepare-responses.js";
import {injectGoogleTool, injectTool} from "./inject.js";
import {resolveLaneDecisions} from "./lane-decisions.js";
import {egressAuthorityArmed, resolveEgressAuthority, stampEgressRids, egressSwapConsume, type EgressAuthorityOutcome} from "./egress-lane-io.js";
import {tryAssembleIncrView, readLastAnchorRid, IncrementalResendError, type IncrAssembledView, type IncrProbeHit} from "./egress-incremental.js";
import {clearEgressPending, findEgressPendingResend, type EgressPendingTurn} from "./egress-pending.js";
import {makeEgressDeferHandler, recordEgressLaneTurn, serveFromLedger, detectAndRebaseNativeCompaction, runCorePipeline} from "./core-pipeline.js";
import {EgressAuthorityRejectError, EgressInvariantFaultError, EgressStateCorruptError} from "../storage/egress-record.js";
import {EgressFullTableLoadError} from "../storage/egress-state.js";
import {withoutTurnSeparators} from "../turn-separator.js";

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
        // Native-compaction detection (dsh #2432/#2658) is now the shared
        // detectAndRebaseNativeCompaction (#9174): google opts no codex detector
        // and passes no novelty ref-map. Runs BEFORE reconcileFoldCoverage/processTurn.
        detectAndRebaseNativeCompaction({
            session, msgs, knownRefsBefore: undefined, log, sessionId,
            titleGen: isTitleGen,
            compactsClientSide: laneDecisions.profile.compactsClientSide,
            checkCodex: false,
            codexHost: false,
        });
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
        // #9174: protocol-agnostic middle — the kernel pass + post-kernel
        // orchestration (absorb view, nudge decision, splice/strip, rewrite
        // detection, compaction archive, retrieval notes, image rescale) live
        // here ONCE for all four lanes. The lane keeps only the wire format:
        // outbound coreToGoogle + system + record + tools + nudge injection.
        const pipeline = await runCorePipeline({
            session, log, sessionId, core, config, loopConfig,
            renderMsgs, egTailFrom, egressArmed, egressSwapApplied,
            msgs, originalMessages, tokenCount, tokenCountSource, renderStrategy,
            knownRefsBefore, activeBefore, reconcileOutcome, foldCoveredBefore,
            laneDecisions, injectNudge: opts.compress.injectNudge, injectTool: opts.compress.injectTool,
            decide, modelForDiag: model, pluginMode,
            detectRewrite: { shouldRun: true, dshWitness: false },
            foldWarnSuppressed: isTitleGen,
        });
        const { turn, egressMessages, egIncremental, willInjectNudge, emergencyPressureHeld } = pipeline;
        nudge = pipeline.nudge;
        processedMessages = pipeline.processedMessages;
        snapFlush = pipeline.snapFlush;
        nudgeStampsBefore = pipeline.nudgeStampsBefore;
        // #7398 all-lanes (ruling 7439-4): the pre-injection core is captured
        // here; the egress authority seam (egress-lane-io) runs after the
        // system is assembled below, so the recorded system row is the
        // lane's OUTBOUND system.
        const laneCoreForRecord = egressMessages;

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
        // #9174 owner ruling 2026-12-24: ④ write-table → ⑤ read-table → ③
        // render. The outbound CONSUMES the table read (serveFromLedger's
        // return); a ledger-free turn renders the kernel output. An
        // authoritative turn whose rebuild is null throws inside
        // serveFromLedger (#9160 exit control) — no silent fallback.
        let recorded: ReturnType<typeof recordEgressLaneTurn> = null;
        if (!isTitleGen && egressPlaneGateOn()) {
            const st = getStore().egressOpLogStore();
            if (st) {
                // #9174: WRITE half — book this turn's rows into the flow table
                // (recordEgressLaneTurn: the #7574 recordCore gate, the #9004 carrier
                // backfill, the #8970 defer).
                recorded = recordEgressLaneTurn({
                    st, sessionId, session, log,
                    egressAuth, egressArmed, egressSwapApplied,
                    incrementalResend: incrView !== undefined,
                    conversation: withoutTurnSeparators(laneCoreForRecord),
                    systemText: googleOutboundSystem ?? googleClientSystem,
                    deferTo: makeEgressDeferHandler({ sessionId, egressTailKey, isReprepare, setPending: (handle, maxRid) => { preparedEgressHandle = handle; egressPendingMaxRid = maxRid; } }),
                });
                egressRecordOk = recorded !== null;
            }
        }
        // ⑤ read-table → ③ render the source of truth.
        const serveSource = serveFromLedger(recorded, egressSwapApplied, egressArmed);
        // #9176: on the incremental arm the served wire IS the ledger view —
        // restore processedMessages to the full view so downstream consumers
        // (relay round-2, clamping, local estimates) keep the history the
        // tail-only kernel output no longer carries.
        if (egIncremental && serveSource !== null) processedMessages = serveSource;
        rebuiltContents = coreToGoogle(serveSource ?? egressMessages, { model });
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
