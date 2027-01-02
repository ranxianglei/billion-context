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
import { pushNudgeInject } from "../storage/egress-record.js";
import type { BiliMessage } from "acp-kernel/wire";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD, applyMsgIdPin, applyMsgSeqStamps, applyWireMsgIdPin, validateMsgIds, validateMsgSeqs, validateWireMsgIds, wirePinGroups } from "../msgid-pin.js";
import { featureEnabled } from "../rollout.js";
import { pluginAgentHeader, reconcilePluginFoldCallIds } from "../plugin.js";
import { computeReasoningBlankConfig, effectiveTokenCount, imageReserveFor, runNudgeDecision, runPassiveCompress } from "../server.js";
import { buildDecisionPrompt, buildDirectiveText, consumeFallback, ladderMode, resolveDecisionRange } from "../nudge-decide.js";
import { emitNudgeInjected, nudgeDebugMeta } from "../nudge-debug.js";
import { reconcileFoldCoverage, noteSystemPromptFingerprint, resolveFoldReconcileMode } from "../fold-reconcile.js";
import { buildAnchoredView, maybeSnapshotView, noteAnchoredRender, SnapshotAnchorFallbackError } from "./snapshot-render.js";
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
import { egressAuthorityArmed, resolveEgressAuthority, stampEgressRids, egressSwapConsume, establishedSystemFor, establishedToolsFor, clientToolsInput, type EgressAuthorityOutcome } from "./egress-lane-io.js";
import { tryAssembleIncrView, incrHitIsSeamReparsable, readLastAnchorRid, IncrementalResendError, type IncrAssembledView } from "./egress-incremental.js";
import { clearEgressPending, findEgressPendingResend, type EgressPendingTurn } from "./egress-pending.js";
import { makeEgressDeferHandler, recordEgressLaneTurn, serveFromLedger, detectAndRebaseNativeCompaction, runCorePipeline } from "./core-pipeline.js";
import { EgressAuthorityRejectError, egressStoreMissingMessage, EgressInvariantFaultError, EgressStateCorruptError, EgressStoreMissingError } from "../storage/egress-record.js";
import { readFlowSystem, readFlowTools } from "../storage/egress-serve.js";
import { withoutTurnSeparators } from "../turn-separator.js";
import type { Prepared } from "../server.js";
import type { CacheMarksOutcome, LaneArgs, LanePreparedExtra, LaneRelayDecision } from "./lane-runtime.js";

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
    const { parsed: parsedIn, req, opts, core, config, prompts, surface, log, session, pluginMode, internalFallback, nativeWindow, model, stream, visibilityMarkers, upstreamOrigin, decide, isReprepare, incrHit } = a;
    const sessionId = session.id;
    let parsed = parsedIn as Record<string, unknown>;

    // #8970/#6525: read + strip the client msgid carriers before anything reaches upstream.
    const incomingMsgIds = parsed[MSG_IDS_BODY_FIELD];
    const incomingMsgSeqs = parsed[MSG_SEQS_BODY_FIELD];
    delete parsed[MSG_IDS_BODY_FIELD];
    delete parsed[MSG_SEQS_BODY_FIELD];

    // #762/#1027: strict-echo criterion — ONE evaluation per turn, shared by the
    // reasoning-blank gate, the decide side-body args, AND the outbound toWire
    // (learned flag OR deepseek upstream origin OR deepseek model id). The
    // outbound wire repair (#9436) lives inside the protocol adapters: they
    // consume this resolved fact (handed down through ToWireArgs) — no wire
    // shape and no protocol branch in this spine, and no second evaluation.
    const strictEchoArmed = isStrictReasoningEcho(session, upstreamOrigin, modelIdOf(parsed));

    // Title-gen detection is per-wire: every outbound adapter owns its budget
    // field — the spine never defaults a wire shape.
    const isTitleGen = inA.isTitleGen(parsed);

    // Tool-injection suppression is a CLIENT-ENTRY fact (the zed lane rides
    // NDJSON byte-passthrough; handle.ts resolves the wire family and publishes
    // the fact as LaneArgs.noToolInject) — the spine never reads a client
    // marker header.
    const shouldInject = opts.compress.injectTool && (outA.gateToolInjectOnTitleGen ?? true ? !isTitleGen : true) && a.noToolInject !== true;
    const injectTools = shouldInject && !pluginMode;
    // #5527 × #9633: the eg probe null-marks the conversation array, so the
    // Responses preamble declarations must ride along separately or the lane
    // would read "declares no tools" on exactly the plane mode that is on.
    const laneDecisionBase = { protocol: inbound, pluginMode, pluginAgent: typeof session.metadata["pluginAgent"] === "string" ? session.metadata["pluginAgent"] as string : undefined, shouldInject, pluginHeaderPresent: pluginAgentHeader(req.headers) !== undefined, deferredPreambleItems: incrHit?.preambleToolItems };
    let laneDecisions = resolveLaneDecisions({ ...laneDecisionBase, parsed });

    // The conversation field is inbound metadata — derive inbound conversation, count, tail key.
    const convField = inA.conversationField;
    const inboundConversation = (body: Record<string, unknown>): unknown[] => { const c = body[convField]; return Array.isArray(c) ? c : []; };
    let inboundMessageCount = (() => { const c = parsed[convField]; return Array.isArray(c) ? c.length : 1; })();
    const renderStrategy = inA.renderStrategy({ isCompactionTrigger: inA.compactionTrigger?.(parsed) ?? false });

    // #2798: strip echoed ACP panels / marker reports (shared, keyed by protocol).
    let markerCounts = stripRawStage(parsed, inbound);
    logRawStripCounts(markerCounts, log, sessionId);
    // #9633/B#1: the tail key is derived AFTER the incremental arm below fills
    // parsed[convField] with the assembled tail. A deferred/synth body's
    // conversation field is null until then, so keying the in-flight resend
    // check here collided every concurrent deferred resend onto the phantom
    // key "null" (and handed makeEgressDeferHandler the same phantom key).
    let egressTailKey = JSON.stringify(parsed[convField] ?? null);
    let preparedEgressHandle: EgressPendingTurn | undefined;
    // #9214/#9382: relay outbound plumbing — the OUTBOUND adapter decides
    // (relayOutbound); the spine only carries the decision to the clear block
    // and the toWire call. Set inside the try where incrView is in scope;
    // consumed after the try-catch (incrView itself is try-block-scoped).
    let relayDecision: LaneRelayDecision | undefined;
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
    // #10288: which arm injected + the span it locked — hoisted out of the
    // nudge block so the injection record pushed at the recordNudgeInject
    // seam below can carry them.
    let nudgeKind: "advisory" | "directive" | "fallback" | undefined;
    let nudgeInjectTarget: { startRef: string; endRef: string } | undefined;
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
    try {
        // #8966 egress-plane incremental-resend arm (rid-anchored).
        // #9633: tryAssembleIncrView returns undefined ONLY for an internalFallback
        // lane (payload NOT the session conversation — #8991); every session body
        // assembles (or the assembler throws loudly — the full-parse fallback is
        // retired). #9667 exception: a CORRUPT ledger (EgressStateCorruptError from
        // the assembler's view re-read) is routed to the pre-kernel authority seam
        // below — that is the loud #7574 handler (armed: latch + reject; unarmed:
        // serve, record nothing) — for incremental/bootstrap shapes only; a
        // threads-continue hit rethrows (review B1: its body is "" and its typed
        // error may be the #9214 M2 policy reject — see the catch). The ledger
        // state is never guessed.
        let incrView: IncrAssembledView | undefined;
        if (incrHit !== undefined) {
            try {
                incrView = tryAssembleIncrView({ incrHit, isReprepare, internalFallback, st: getStore().egressOpLogStore(), sessionId, log, lastAnchorRid: readLastAnchorRid(sessionId) });
            } catch (err) {
                // #9667: the ledger itself is unreadable — the assembler re-read
                // threw the typed corrupt error (rule 0: it never guessed). Fall
                // through to the fresh re-parse below; the authority seam re-reads
                // the log itself and decides: armed → latch + EgressAuthorityRejectError
                // (the #7574 operator path, loud 500 egress_flow_unreadable);
                // unarmed → "turn not recorded", the turn still serves (record-only).
                // Reparsability exception (review B1): incrHitIsSeamReparsable
                // answers whether this hit's body can feed the fresh re-parse
                // below. The threads-continue shape cannot (body "" — nothing
                // to re-parse) and its typed error may be the #9214 M2 policy
                // reject on a READABLE (empty) ledger; swallowing it would
                // crash the re-parse into an opaque 502 and lose the
                // descriptive message. Rethrow = the pre-fix loud behavior.
                // Latching corrupt threads hits needs new machinery (tracked
                // in #9667, not this commit).
                // title-gen exception: the seam gate below (`!isTitleGen`) skips
                // side requests — they are never recorded, so on a corrupt ledger
                // they serve from this re-parsed body instead of base's bare 500;
                // the corruption still latches on the next authority turn.
                if (!(err instanceof EgressStateCorruptError) || !incrHitIsSeamReparsable(incrHit)) throw err;
                incrView = undefined;
            }
            if (incrView === undefined) {
                // internalFallback lane (#8991): the payload is not the session
                // conversation, so the incremental view does not apply — the
                // legacy parse of the same body serves it (full-parse skip, kept).
                // #9667: the corrupt-ledger route lands here too — the seam decides
                // (title-gen excepted: the seam gate skips it, see the catch above).
                parsed = JSON.parse(await incrHit.body.fullText()) as Record<string, unknown>;
                markerCounts = stripRawStage(parsed, inbound);
                contents = inboundConversation(parsed);
            } else {
                inboundMessageCount = incrView.seedCount + incrView.tailCount;
                parsed = { ...parsed, [convField]: incrView.tailArray } as Record<string, unknown>;
                contents = inboundConversation(parsed);
            }
            if (incrView !== undefined) {
                // #10010: the incremental tail is cut at the anchor, so a deferred-tools
                // announcement in the ledger seed is invisible to the synth body — re-resolve
                // with the assembled core so reachability/dialect match the full-body path.
                laneDecisions = resolveLaneDecisions({ ...laneDecisionBase, parsed, deferredAnnouncementMessages: incrView.core });
            }
        }
        // #9633/B#1: parsed now holds the assembled tail (incrView) or the raw
        // conversation (no incrHit) — key the in-flight resend check off the
        // REAL tail, not the synth body's null.
        egressTailKey = JSON.stringify(parsed[convField] ?? null);
        if (!isReprepare && findEgressPendingResend(sessionId, egressTailKey)) {
            throw new EnvelopeRejectError(sessionId, "egress_resend_in_flight", "an identical request is already in flight (res not done) — deferred booking (#8970) rejects the resend; wait for the response or reconnect");
        }
        // #9214/#9382: the outbound relay decision belongs to the OUTBOUND
        // adapter (relayOutbound) — the spine never names a relay protocol.
        // The fold-flag clear defers to the res-done commit through the
        // decision's commitReanchor (the pending handle carries the intent so
        // a failed forward leaves the flag set and the retry re-CREATEs).
        relayDecision = incrView !== undefined ? outA.relayOutbound?.({ session, parsed, view: incrView }) : undefined;
        // —— INPUT CONVERSION: wire -> core (inbound adapter) ——
        // #9434 "no store, no plane" (rule 0 / owner ruling #8991 — fail loud,
        // never degrade): the egress plane's identity/ref machinery (toCore's ""-id
        // minting, kernel assignRefs' egress path, stampEgressRids, the record leg)
        // all REQUIRE the op-log store. When the gate is ON but no store is available
        // (persistence disabled, sqlite sidecar missing, or a network backend where
        // egressOpLogStore() is null), an egress-on toCore mints "" ids that assignRefs
        // then skips, leaving the session with zero refs and a dead compress/fold.
        // Degrading to off-plane identity would be a silent fallback that hides the
        // misconfiguration AND writes refs the egress ledger cannot reconcile, so per
        // rule 0 / #8991 we refuse the turn instead. When a store IS present this is
        // identical to egressPlaneGateOn() — no behavior change on the normal path.
        const egressOpLog = getStore().egressOpLogStore();
        if (egressPlaneGateOn() && egressOpLog === null) {
            throw new EgressStoreMissingError(egressStoreMissingMessage(sessionId, "turn", getStore().sidecarDownReason()));
        }
        const egressPlaneActive = egressPlaneGateOn() && egressOpLog !== null;
        const coreOut = incrView !== undefined
            ? { msgs: incrView.core, systemText: incrView.systemText }
            : inA.toCore(parsed, { egressPlaneOn: egressPlaneActive });
        let msgs = coreOut.msgs;
        clientSystem = coreOut.systemText;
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
        // #4316 seq stamps ride the same gate: the lane-spine refactor (1578d3fa8)
        // dropped the ledger-seq stamping, killing churn-immune coverage on wire
        // lanes; #9444 restores it (the kernel's coverage intervals key on ledgerSeq).
        if (!egressPlaneGateOn() && pluginMode && (incomingMsgIds !== undefined || incomingMsgSeqs !== undefined) && featureEnabled("pluginLaneServerHistory")) {
            if (incomingMsgIds !== undefined) {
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
            if (incomingMsgSeqs !== undefined) {
                const sv = validateMsgSeqs(incomingMsgSeqs, msgs.length);
                if (sv.ok) {
                    msgs = applyMsgSeqStamps(msgs, sv.seqs);
                    originalMessages = msgs;
                } else {
                    log("warn", "[" + sessionId + "] [seq] ledger seq stamps rejected (" + sv.reason + ") — folding back to unstamped messages (#4316)");
                }
            }
        }
        // #8312 PRE-KERNEL AUTHORITY SEAM: resolve + swap BEFORE the kernel pass.
        let egressAuth: EgressAuthorityOutcome | null = null;
        let egressSwapApplied = false;
        let egTailFrom = -1;
        if (!isTitleGen && egressPlaneActive) {
            egressArmed = egressAuthorityArmed({ sideRequest: isTitleGen, internalFallback });
            // #9434: egressPlaneActive already guarantees the op-log store is present
            // (the guard above throws when the gate is ON and it is null), so the old
            // `if (st)` re-check was dead — and a silent-skip shape rule 0 forbids.
            const st = getStore().egressOpLogStore()!;
            egressAuth = resolveEgressAuthority({ session, st, sessionId, core: msgs, log, armed: egressArmed });
            if (egressArmed && egressAuth.swappedCore !== null) {
                const swap = egressSwapConsume({ swappedCore: egressAuth.swappedCore, tailFrom: egressAuth.tailFrom, incrActive: incrView !== undefined, incrSeedCount: incrView?.seedCount ?? -1, msgs });
                if (swap.consumed) { msgs = swap.msgs; originalMessages = msgs; egressSwapApplied = true; egTailFrom = swap.egTailFrom; }
            }
        }
        // #3756 snapshot render + #7439 live rid stamp.
        // #4804 WS delta continuation: the session layer short-circuited a
        // previous_response_id delta onto an augmented body ([...prevOutput,
        // ...newInput]) and stamped the request with the identitySig of its
        // last converted message; handle.ts (client entry) resolves that wire
        // symbol and publishes it as the protocol-neutral LaneArgs fact
        // wsAnchoredTailSig — this spine never reads wire-transport markers.
        // The prefix renders from the unified transcript, the whole converted
        // body rides verbatim as tail — no chain walk. A verification miss
        // throws the typed fallback error; server.ts rethrows it for anchored
        // requests and the session layer turns it into the 400 the client
        // answers with a full replay (lossless recovery). The call site lived
        // in prepare-responses.ts until the thin-shell refactor (aa89b88ac)
        // dropped it; restored — issue #9559.
        // Egress gate: under the egress plane the flow table is the content
        // authority (#9103) and delta continuation belongs to the ledger delta
        // lane (#9382) — the legacy unified-transcript renderer must never mix
        // authorities, so it stands down whenever the plane is active.
        const wsAnchoredTailSig = !egressPlaneActive ? a.wsAnchoredTailSig : undefined;
        let stampInput: BiliMessage[];
        if (wsAnchoredTailSig !== undefined) {
            const anchored = buildAnchoredView(session, msgs, wsAnchoredTailSig);
            if (!anchored.ok) throw new SnapshotAnchorFallbackError(anchored.reason);
            delete session.metadata["snapshotRenderDegradeReason"];
            session.metadata["snapshotRenderTailStart"] = anchored.tailStart;
            noteAnchoredRender(session, log);
            stampInput = anchored.view;
        } else {
            stampInput = maybeSnapshotView(session, msgs, { sessionId, pluginMode, egressPlaneActive, log });
        }
        let renderMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, stampInput, undefined, { incrementalResend: incrView !== undefined });
        // #9493: the stamp is a positional 1:1 map over its input. When its
        // input IS `msgs` (the normal path — maybeSnapshotView only hands
        // back a different array when a live snapshot render fired), flow
        // the stamped ids back into the array in place. `msgs` is the very
        // array `originalMessages` and the responses projection reference,
        // and the wire reconstruction reconciles projection↔core BY ID:
        // without this sync every projection msg stays on the codec's ""
        // marker while every core msg carries r<rid>, so each client
        // message fails the id match and is sent a SECOND time (phantom
        // image copies, split parts). Id-only, in place — the kernel
        // mutates its own copies of renderMsgs afterwards, so object
        // identity must not leak between the two views.
        if (stampInput === msgs) {
            for (let i = 0; i < msgs.length && i < renderMsgs.length; i++) {
                if (msgs[i]!.id !== renderMsgs[i]!.id) msgs[i]!.id = renderMsgs[i]!.id;
            }
        }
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
        const loopConfig = { ...config, absorb: absorbActive ? absorbBlock : undefined, egressPlaneOn: egressPlaneActive };
        const { dshRebased } = detectAndRebaseNativeCompaction({ session, msgs, knownRefsBefore: undefined, log, sessionId, titleGen: isTitleGen, compactsClientSide: laneDecisions.profile.compactsClientSide });
        // #9389 review: the old producer also skipped the fold-call reconcile on
        // the PROMPT form (aa89b88^ prepare-responses.ts:631 gated it with
        // !isCompactionTrigger && !hasCompactionPrompt) — a checkpoint turn must
        // not also fold plugin output into the history it is about to replace.
        // The client entry publishes the form as the protocol-neutral
        // LaneArgs.compactionForm; the spine never names a client.
        if (pluginMode && !isTitleGen && !isCompactionTrigger && a.compactionForm === undefined) reconcilePluginFoldCallIds(session, msgs);
        const foldMode = resolveFoldReconcileMode(process.env, opts.compress.reconcile);
        const reconcileOutcome = reconcileFoldCoverage(session, msgs, { mode: foldMode, sessionId, log, markerStripped: markerArtifactCount(markerCounts), inboundMessageCount, storedMessages: foldMode === "off" ? undefined : storedMessagesFor(session, sessionId, msgs), storedRowLookup: foldMode === "off" ? undefined : storedRowLookupFor(sessionId) });
        if (!isTitleGen) noteSystemPromptFingerprint(session, clientSystem, { sessionId, log });
        const foldCoveredBefore = session.stats.pendingFoldUsage === true ? coveredRealHistoryIds(session.state.blocks) : null;
        const kopts = inA.kernelOptions?.({ dshRebased, isCompactionTrigger, model, resolvedModel: a.resolvedModel, parsed, reasoning: a.reasoning, renderMsgs, session, upstreamOrigin, isTitleGen });
        // #9176 reasoning blanking — protocol-agnostic (config-gated kernel twin of host #651).
        const reasoningBlank = a.reasoning ? computeReasoningBlankConfig(renderMsgs, a.reasoning, strictEchoArmed) : undefined;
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
            compactForm: a.compactionForm, compactionTrigger: kopts?.compactionTrigger,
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
        // #9389 review: the old prepare-responses skipped EVERY bili standing
        // prompt on a compaction trigger turn (aa89b88^ prepare-responses.ts:780/786/806)
        // — the host is asking for its OWN checkpoint, not for our compression
        // instructions, and injecting them made upstream see two templates.
        if (laneDecisions.compressSurfaceOn && !isCompactionTrigger) { sysParts.push(withProjectAttribution(withMcpDialectNote(withMarkerIntegrityNote(withSummaryBudgetNote(buildCompressSystemPrompt(prompts, messageTimestampSections(conversationPromptSections(surface?.promptSections, externalSummaryEnabled(config)))), externalSummaryEnabled(config)), visibilityMarkers), laneDecisions.mcpDialect, blockOpsActive))); acpStandingPushed = true; }
        else if (!isTitleGen && !isCompactionTrigger && renderStrategy !== "none") {
            const tagsOnly = buildAcpTagsOnlyPrompt(outA.dialect, prompts, messageTimestampSections(surface?.promptSections));
            if (tagsOnly) { sysParts.push(tagsOnly); acpStandingPushed = true; }
        }
        if (!isCompactionTrigger && acpStandingPushed && detectGenerationBoundary(session, processedMessages, log)) sysParts.push(GENERATION_BOUNDARY_NOTE);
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
            // #9434: the guard above throws when the gate is ON and the store is null,
            // so st is guaranteed here — the old `if (st)` skip was dead (a silent-skip
            // shape rule 0 forbids). Record unconditionally.
            const st = getStore().egressOpLogStore()!;
            recorded = recordEgressLaneTurn({ st, sessionId, session, log, egressAuth, egressArmed, egressSwapApplied, incrementalResend: incrView !== undefined, reanchor: incrView?.reconcile === true, reconcileAnchorRid: incrView?.reconcileAnchorRid, conversation: withoutTurnSeparators(egressMessages), systemText: systemToBook, systemInput: clientProvidedSystem ? clientSystem : "", toolsInput: clientToolsInput(parsed, inbound, convField, incrHit?.preambleToolItems) ?? establishedToolsFor(sessionId), deferTo: makeEgressDeferHandler({ sessionId, egressTailKey, isReprepare, setPending: (handle, maxRid) => { preparedEgressHandle = handle; egressPendingMaxRid = maxRid; } }) });
            egressRecordOk = recorded !== null;
        }
        // #9214/#9382: a fold re-anchor forces CREATE; the adapter's
        // commitReanchor defers the flag clear to here — the res-done commit
        // (the pending handle carries the intent so a failed forward leaves the
        // flag set and the retry re-CREATEs instead of CONTINUEing stale). No
        // else branch: on a relay turn the record leg always defers, so a
        // pending handle is always present; were it ever not, leaving the flag
        // set is the safe direction.
        if (relayDecision !== undefined && relayDecision.reanchored && preparedEgressHandle !== undefined) {
            relayDecision.commitReanchor?.(preparedEgressHandle);
        }
        const serveSource = serveFromLedger(recorded, egressSwapApplied, egressArmed);
        if (egIncremental && serveSource !== null) processedMessages = serveSource;
        // #9382 review M1: the responses delta lane cuts processedMessages at the
        // ledger seedCount, which is only valid when the ledger view was actually
        // served (processedMessages = serveSource = the full seed+tail). If the
        // ledger could NOT serve it (recorded===null / swap not applied),
        // processedMessages is the kernel's tail-only output — slicing that at
        // seedCount yields an empty delta (a silently dropped turn) or a
        // tail-only "full" upload. Clear the delta intent in that case so the turn
        // renders through the full path instead. The tail-only degradation when the
        // ledger cannot serve is pre-existing (the threads lane shares the exact
        // same serveSource gate); this guard only stops the delta lane from making
        // it worse with an empty-input CONTINUE.
        if (incrView !== undefined && serveSource === null && relayDecision !== undefined) relayDecision.tailDelta = undefined;
        const serveCore = (serveSource ?? egressMessages) as BiliMessage[];

        // Tools — outbound-protocol-specific construction.
        if (injectTools) {
            toolsOut = outA.buildTools({ tools: parsed.tools, session, absorbBlock: absorbBlock as { toolName?: string } | undefined, absorbActive, rulesActive, imageRescaleArmed: imageRescaleToolArmed(session), blockOpsActive, toolPrompts: surface?.toolPrompts, externalOn: externalSummaryEnabled(config) });
        }

        // Nudge — protocol-agnostic decision; the outbound adapter places the text.
        if (willInjectNudge && turn.nudge) {
            const useDecide = decide !== undefined && turn.nudge.tier === 1 && turn.nudge.breakdown.emergencyOverride !== 1;
            // #9444: which injection arm fired — drives the observability event kind
            // (fallback / directive / advisory). Re-wired after #9174 (1578d3fa8)
            // dropped the thick lane adapters' nudgePostInject hooks without
            // re-emitting from the spine, leaving emitNudgeInjected with zero callers.
            // (#10288: nudgeKind hoisted to the runLane scope — the injection
            // record pushed at the recordNudgeInject seam reads it.)
            const render = () => {
                const rendered = renderNudgeText(turn.nudge!, prompts, surface?.nudgeSections, outbound);
                if (!rendered.text) return undefined;
                const drained = withFirstSightDrain(rendered.text, turn.nudge!.reason, externalSummaryEnabled(config));
                return withBreakerRescueSuffix(session, withMarkerIntegrityNote(drained, visibilityMarkers));
            };
            if (useDecide && ladderMode(session.metadata) === "fallback") {
                nudgeKind = "fallback";
                consumeFallback(session.metadata);
                try { const t = render(); if (t !== undefined) { nudgeText = t; nudgeOutcome = "injected"; } else nudgeOutcome = "skipped"; }
                catch (err) { log("warn", "[" + sessionId + "] [acp-nudge] renderNudgeText failed (" + outbound + ") — nudge injection skipped: " + (err instanceof Error ? err.message : String(err))); nudgeOutcome = "skipped"; }
            } else if (useDecide) {
                const ranges = turn.nudge.compressibleRanges ?? [];
                // #9436: strictEchoArmed/log/sessionId ride along so the
                // openai/responses adapters can apply the side-call mirror repair
                // — the protocol detail stays in the adapters, not in this spine.
                const sideBody = outA.buildDecideSideBody?.({ parsed, core: serveCore, tools: toolsOut, systemText: outboundSystem ?? clientSystem, promptText: buildDecisionPrompt(ranges), maxTokens: decide!.maxTokens, model, strictEchoArmed, log, sessionId });
                const outcome = sideBody !== undefined ? await runNudgeDecision({ req, opts, protocol: outbound, sideBody, session, log }) : { kind: "failed" as const, detail: "no decide side-body" };
                if (outcome.kind === "yes") {
                    const span = resolveDecisionRange(outcome, ranges);
                    if (span) {
                        nudgeInjectTarget = { startRef: span.startRef, endRef: span.endRef };
                        if ((config as { passiveCompress?: boolean }).passiveCompress === true) {
                            // Passive compression (opt-in via compress.passiveCompress):
                            // the injection timing has arrived, so the SYSTEM drives
                            // recommend→plan→execute itself — submit the resolved live
                            // range (candidate) + the recommender's candidate protected
                            // refs to the PLAN stage (DefaultPlanStrategy applies #4348),
                            // then the PURE EXECUTOR folds the plan — instead of injecting
                            // a directive and waiting for the model to call the tool.
                            const candidate = ranges.find((r) => r.startRef === span.startRef && r.endRef === span.endRef);
                            const candidateProtectedRefs = new Set<string>();
                            for (const pr of turn.nudge.protectedRanges ?? []) {
                                for (const ref of pr.refs ?? []) candidateProtectedRefs.add(ref);
                            }
                            const pc = await runPassiveCompress({
                                req, opts, protocol: outbound, session, log, core, config,
                                messages: serveCore,
                                candidates: candidate ? [candidate] : [],
                                candidateProtectedRefs,
                                candidateProtectedRanges: turn.nudge.protectedRanges,
                                topic: outcome.topic,
                                // #10013: this turn's deferred batch — flushed
                                // BEFORE the foldSrc capture inside, so the fold's
                                // input view carries the turn's stamped rows.
                                egressPendingHandle: preparedEgressHandle,
                                buildSideBody: (promptText, maxTokens) => outA.buildDecideSideBody?.({ parsed, core: serveCore, tools: toolsOut, systemText: outboundSystem ?? clientSystem, promptText, maxTokens, model, strictEchoArmed, log, sessionId }),
                            });
                            nudgeOutcome = pc.ok ? "injected" : "skipped";
                            if (!pc.ok) log("info", "[" + sessionId + "] [acp-passive] passive compress skipped: " + (pc.detail ?? "?"));
                        } else {
                            // Default (passiveCompress off): inject the directive and let the
                            // model call the compress tool itself (the previous behavior).
                            const drained = withFirstSightDrain(buildDirectiveText(span.startRef, span.endRef, outcome.topic), turn.nudge.reason, externalSummaryEnabled(config));
                            nudgeText = withBreakerRescueSuffix(session, withMarkerIntegrityNote(drained, visibilityMarkers));
                            nudgeKind = "directive";
                            nudgeOutcome = "injected";
                        }
                    } else { nudgeOutcome = "skipped"; log("info", "[" + sessionId + "] [acp-decide] yes but no live range left to target — skipping injection"); }
                } else { nudgeOutcome = "vetoed"; log("info", "[" + sessionId + "] [acp-decide] tier-1 nudge arm not injected (" + (outcome.kind === "failed" ? "decision failed: " + outcome.detail : "model declined") + ") — nothing sent this round"); }
            } else {
                nudgeKind = "advisory";
                try { const t = render(); if (t !== undefined) { nudgeText = t; nudgeOutcome = "injected"; } else nudgeOutcome = "skipped"; }
                catch (err) { log("warn", "[" + sessionId + "] [acp-nudge] renderNudgeText failed (" + outbound + ") — nudge injection skipped: " + (err instanceof Error ? err.message : String(err))); nudgeOutcome = "skipped"; }
            }
            // #9444: re-emit the nudge observability bus event from the spine. The
            // text is the exact string the outbound adapter places on the wire
            // (lane-converters append nudgeText verbatim as the trailing user
            // message), so the event stays byte-identical to what the model reads.
            if (nudgeOutcome === "injected" && nudgeText !== undefined && nudgeKind !== undefined) {
                emitNudgeInjected({
                    sessionId,
                    protocol: outbound,
                    kind: nudgeKind,
                    text: nudgeText,
                    ts: Date.now(),
                    ...nudgeDebugMeta(turn.nudge, renderMsgs),
                });
            }
        } else if (emergencyPressureHeld) {
            nudgeOutcome = "gated";
        }
    } catch (err) {
        if (preparedEgressHandle !== undefined) { clearEgressPending(preparedEgressHandle); preparedEgressHandle = undefined; }
        if (err instanceof EnvelopeRejectError) throw err;
        if (err instanceof EgressAuthorityRejectError) throw err;
        if (err instanceof EgressStoreMissingError) throw err;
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
    //    gets the table's truth: "" (no system). An unarmed turn records
    //    nothing (#9704 retired record-only turns; internal fallback lanes,
    //    non-echo payload #8991/#9006), so it renders its own assembled head
    //    — the pre-#9376 bytes for that corner;
    //    they never ESTABLISH, and a payload-declared system is the session's
    //    own host system (or keys to the lane's own session), so the session's
    //    head stays the session's.
    //  * no table this turn (title-gen / egress off / store absent / flow
    //    latched-unreadable / unarmed turn retired by #9704 → recordCore
    //    null): the turn's own assembled head, exactly the bytes the record
    //    leg would book. An ARMED turn on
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
    const rebuilt = outA.toWire({ core: (processedMessages.length > 0 ? processedMessages : originalMessages) as BiliMessage[], flowSystem, storedToolsInput: recorded !== null ? (readFlowTools(recorded) ?? establishedToolsFor(sessionId)) : establishedToolsFor(sessionId), cacheMarks, nudgeText, model, tools: toolsOut as unknown[] | undefined, parsed, session, stream, opts, config, upstreamOrigin, strictEchoArmed, log, laneState, relay: relayDecision, headers: req.headers, billingUpstream: a.billingUpstream, identity: a.identity });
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
    if (nudgeOutcome === "injected") {
        recordNudgeInject(session, nudge);
        // #10288: the injection has no flow row of its own (the nudge text is
        // wire-level — appended by the outbound adapter, never a conversation
        // row), so the record is queued here and rides the next flow-row write.
        // Which write that is depends on the arm: the deferred arm's batch is
        // buffered, not yet flushed — the flush lands after this seam, so the
        // record rides THAT flush; the passive arm pre-flushes, so its record
        // rides the next turn. The next flow-row write (appendEgressTurnBatch)
        // stamps it onto that batch's FIRST message row (the next-row rule).
        // Plane off → no flow rows exist to ride, so nothing is queued.
        if (egressPlaneGateOn()) {
            pushNudgeInject(sessionId, {
                ranges: nudge?.compressibleRanges ?? [],
                target: nudgeInjectTarget,
                tier: typeof nudge?.tier === "number" ? nudge.tier : null,
                kind: nudgeKind ?? "passive",
                at: Date.now(),
                protocol: outbound,
            });
        }
    }
    let responseHeaders: Record<string, string> | undefined;
    if (egressArmed && egressRecordOk) {
        const ack = buildAck(sessionId, egressPendingMaxRid);
        if (ack !== undefined) responseHeaders = { [ENV_ACK_HEADER]: ack };
    }
    const extra: LanePreparedExtra = { sessionId, processedMessages, originalMessages, judgeBaseline, stream, compressInjected: injectTools, pluginMode, laneDecisions, renderStrategy, clientSystem, model, parsed, reasoningBlank: undefined, cacheMarks, laneState, opts, upstreamOrigin };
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
