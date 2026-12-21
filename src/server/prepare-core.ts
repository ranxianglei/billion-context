import type { CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts } from "acp-kernel";
import { buildBlockOpsSystemPrompt, highestUsedIndex, renderNudgeText, viableRanges } from "acp-kernel";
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
import { elementOfCore } from "../msgid-pin.js";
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
    syncCarrierRidsFromLedger,
    type Session,
} from "../session.js";
import { nudgeSuppressed } from "../session-self-heal.js";
import { isSubagentPrompt } from "../session-title.js";
import { ccrLoopConfig, contentStoreOf, adoptContentStore } from "../store.js";
import { breakerRescueGrant, compressBreakerArmed, withBreakerRescueSuffix } from "../stream.js";
import { attachSubagentSessions } from "../subagent-sessions.js";
import { yieldToEventLoop } from "../yield-loop.js";
import { countSystemAndToolsTokens, emergencyNudgeArmed, emergencyNudgeForConfig } from "./budget.js";
import { buildEgressIdentityInput, egressAuthorityArmed, egressBlockLedgerFor, egressTruncationRids, resolveEgressAuthority, stampEgressRids } from "./egress-lane-io.js";
import { nudgeOn, resolveLaneDecisions, surfaceOffDetail } from "./lane-decisions.js";
import { effectiveAbsorbBlock, effectiveBlockOpsEnabled } from "./prepare-responses.js";
import { maybeSnapshotView } from "./snapshot-render.js";
import { recordEgressTurn, EgressIdentityFaultError, EgressInvariantFaultError, LEADING_ACP_TAG_RE, type EgressOpLogStore } from "../storage/egress-record.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { EGRESS_R_ROOT_RE, type EgressViewRow } from "../storage/egress-state.js";
import { noteOutboundContextEstimates } from "../cache-ledger.js";
import { recordConflict } from "../conflict-watch.js";

type LaneDecisions = ReturnType<typeof resolveLaneDecisions>;

/** Per-session in-memory cache mapping client-supplied host IDs (e.g. `msg_*`,
 *  `msg_*#p1`) to their canonical egress-plane `r<rid>` core IDs. Rebuilt
 *  deterministically from `egress_state` + active blocks after a cold restart. */
const directHostIdToCoreId = new WeakMap<Session, Map<string, string>>();

function hostIdMapFor(session: Session): Map<string, string> {
    let m = directHostIdToCoreId.get(session);
    if (m === undefined) {
        m = new Map<string, string>();
        directHostIdToCoreId.set(session, m);
    }
    return m;
}

function stripLeadingAcpTags(text: string | undefined): string {
    if (typeof text !== "string" || text.length === 0) return "";
    let rest = text;
    for (;;) {
        const m = LEADING_ACP_TAG_RE.exec(rest);
        if (m === null) return rest;
        const after = m.index + m[0].length;
        rest = rest[after] === "\n" ? rest.slice(after + 1) : rest.slice(after);
    }
}

function directContentSignature(m: BiliMessage): string {
    const text = stripLeadingAcpTags(m.text);
    const tc = typeof m.toolCallId === "string" ? m.toolCallId : "";
    const tn = typeof m.toolName === "string" ? m.toolName : "";
    const img = m.imagePart === true && typeof m.imageBase64 === "string" && m.imageBase64.length > 0
        ? imageMediaFingerprint(m.imageBase64)
        : "";
    return `${m.role}\u0000${m.contentType}\u0000${tc}\u0000${tn}\u0000${img}\u0000${text}`;
}

function parseServerRid(id: string): number | undefined {
    const el = elementOfCore(id).element;
    if (!EGRESS_R_ROOT_RE.test(el)) return undefined;
    const n = Number(el.slice(1));
    return Number.isInteger(n) && n >= 1 ? n : undefined;
}

function longestIncreasingAnchors(
    pairs: readonly { ci: number; li: number }[],
): Array<{ ci: number; li: number }> {
    const n = pairs.length;
    if (n <= 1) return pairs.slice();
    const tailIdx: number[] = [];
    const prevIdx = new Array<number>(n).fill(-1);
    for (let i = 0; i < n; i++) {
        const li = pairs[i]!.li;
        let lo = 0;
        let hi = tailIdx.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (pairs[tailIdx[mid]!]!.li < li) lo = mid + 1;
            else hi = mid;
        }
        if (lo > 0) prevIdx[i] = tailIdx[lo - 1]!;
        tailIdx[lo] = i;
    }
    const out: Array<{ ci: number; li: number }> = [];
    let cur = tailIdx[tailIdx.length - 1]!;
    while (cur !== -1) {
        out.push(pairs[cur]!);
        cur = prevIdx[cur]!;
    }
    out.reverse();
    return out;
}

interface LiveLedgerEntry {
    rid: number;
    coreId: string;
    core: BiliMessage;
    sig: string;
}

function canonicalLiveCoreForDirect(
    entry: LiveLedgerEntry,
    incomingWireIndex: number | undefined,
    renderStrategy: "none" | "text-only" | "text-plus-tool-result",
): BiliMessage {
    const keepStoredTag =
        renderStrategy === "text-plus-tool-result"
            ? entry.core.contentType === "text" || entry.core.contentType === "tool-result"
            : renderStrategy === "text-only"
                ? entry.core.contentType === "text"
                : false;
    const nextText = !keepStoredTag && typeof entry.core.text === "string"
        ? stripLeadingAcpTags(entry.core.text)
        : entry.core.text;
    const out: BiliMessage = {
        ...entry.core,
        id: entry.coreId,
        ...(nextText !== undefined ? { text: nextText } : {}),
    };
    if (incomingWireIndex !== undefined) out.wireIndex = incomingWireIndex;
    return out;
}

function alignDirectMessagesToEgress(args: {
    session: Session;
    st: EgressOpLogStore;
    sessionId: string;
    baseRows: readonly EgressViewRow[];
    msgs: readonly BiliMessage[];
    incomingClientIds: readonly string[];
    renderStrategy: "none" | "text-only" | "text-plus-tool-result";
}): {
    aligned: BiliMessage[];
    foldedCoveredIndices: Set<number>;
} {
    const { session, st, sessionId, baseRows, msgs, incomingClientIds, renderStrategy } = args;
    const hostMap = hostIdMapFor(session);
    const activeCoveredIds = coveredRealHistoryIds(session.state.blocks);
    const forkPointRid = st.getEgressBaseRid?.(sessionId) ?? null;

    const liveEntries: LiveLedgerEntry[] = [];
    const liveByRid = new Map<number, LiveLedgerEntry>();
    const liveByCoreId = new Map<string, LiveLedgerEntry>();
    for (const row of baseRows) {
        if (row.type === "system" || row.type === "acp_summary") continue;
        if (row.direction === "res") continue;
        if (typeof row.rid !== "number" || row.rid < 1) continue;
        if (forkPointRid !== null && forkPointRid > 0 && row.rid > forkPointRid) continue;
        const rebuilt = rebuildCoreFromLog([row]);
        const core = rebuilt?.[0];
        if (!core) continue;
        const coreId = EGRESS_R_ROOT_RE.test(elementOfCore(core.id).element)
            ? core.id
            : core.id || `r${row.rid}`;
        const entry: LiveLedgerEntry = {
            rid: row.rid,
            coreId,
            core,
            sig: directContentSignature(core),
        };
        liveEntries.push(entry);
        if (!liveByRid.has(row.rid)) liveByRid.set(row.rid, entry);
        if (!liveByCoreId.has(coreId)) liveByCoreId.set(coreId, entry);
    }

    const aligned: Array<BiliMessage | undefined> = new Array(msgs.length);
    const matchedLiveRidByIdx = new Map<number, number>();
    const consumedLiveRids = new Set<number>();
    const foldedCoveredIndices = new Set<number>();
    const incomingSigs = msgs.map(directContentSignature);

    const bindLiveEntry = (ci: number, entry: LiveLedgerEntry): void => {
        consumedLiveRids.add(entry.rid);
        matchedLiveRidByIdx.set(ci, entry.rid);
        // Align in-memory tsStamps to the frozen ledger bytes' ts so cold-reloaded
        // op.ts vs processTurn-minted bytes.ts millisecond skew never triggers a U op.
        if (typeof entry.core.ts === "number" && session.state.tsStamps && session.state.tsStamps[entry.coreId] !== entry.core.ts) {
            session.state.tsStamps[entry.coreId] = entry.core.ts;
        }
        aligned[ci] = canonicalLiveCoreForDirect(entry, msgs[ci]!.wireIndex, renderStrategy);
    };

    // Pass 1: O(1) exact in-process host-ID bindings.
    for (let i = 0; i < msgs.length; i++) {
        const cid = incomingClientIds[i] ?? "";
        if (!cid) continue;
        const mappedId = hostMap.get(cid);
        if (!mappedId) continue;
        const live = liveByCoreId.get(mappedId);
        if (live !== undefined && !consumedLiveRids.has(live.rid)) {
            if (incomingSigs[i] === live.sig) {
                bindLiveEntry(i, live);
            } else {
                // Content drifted on a known frozen row: preserve the row's server rid
                // with the incoming text so recordEgressTurn's armed U-gate rejects the
                // mutation (direct lane then fails open without corrupting the ledger).
                consumedLiveRids.add(live.rid);
                matchedLiveRidByIdx.set(i, live.rid);
                aligned[i] = { ...msgs[i]!, id: live.coreId };
            }
            continue;
        }
        if (activeCoveredIds.has(mappedId)) {
            const retiredRid = parseServerRid(mappedId);
            aligned[i] = {
                ...msgs[i]!,
                id: mappedId,
                ...(retiredRid !== undefined ? { ledgerSeq: retiredRid } : {}),
            };
            foldedCoveredIndices.add(i);
        }
    }

    // Pass 2: Anchored monotonic content-signature alignment for unmatched rows
    // (cold restart, cross-lane proxy -> direct switch, or idless hosts).
    const unmatchedCis: number[] = [];
    for (let i = 0; i < msgs.length; i++) {
        if (aligned[i] === undefined) unmatchedCis.push(i);
    }
    const unconsumedLive: LiveLedgerEntry[] = liveEntries.filter((e) => !consumedLiveRids.has(e.rid));

    if (unmatchedCis.length > 0 && unconsumedLive.length > 0) {
        const clientFreq = new Map<string, number>();
        for (const ci of unmatchedCis) {
            const s = incomingSigs[ci]!;
            clientFreq.set(s, (clientFreq.get(s) ?? 0) + 1);
        }
        const liveFreq = new Map<string, number>();
        const liveUniqueIdx = new Map<string, number>();
        for (let li = 0; li < unconsumedLive.length; li++) {
            const s = unconsumedLive[li]!.sig;
            liveFreq.set(s, (liveFreq.get(s) ?? 0) + 1);
            liveUniqueIdx.set(s, li);
        }
        const candidateAnchors: Array<{ ci: number; li: number }> = [];
        for (let ui = 0; ui < unmatchedCis.length; ui++) {
            const s = incomingSigs[unmatchedCis[ui]!]!;
            if (clientFreq.get(s) === 1 && liveFreq.get(s) === 1) {
                candidateAnchors.push({ ci: ui, li: liveUniqueIdx.get(s)! });
            }
        }
        const anchors = longestIncreasingAnchors(candidateAnchors);
        const bindPair = (ui: number, li: number): void => {
            const ci = unmatchedCis[ui]!;
            const entry = unconsumedLive[li]!;
            if (aligned[ci] !== undefined || consumedLiveRids.has(entry.rid)) return;
            bindLiveEntry(ci, entry);
            const cid = incomingClientIds[ci] ?? "";
            if (cid) hostMap.set(cid, entry.coreId);
        };
        const matchWindow = (uStart: number, uEnd: number, lStart: number, lEnd: number): void => {
            let lCursor = lStart;
            for (let ui = uStart; ui < uEnd && lCursor < lEnd; ui++) {
                const sig = incomingSigs[unmatchedCis[ui]!]!;
                for (let li = lCursor; li < lEnd; li++) {
                    if (unconsumedLive[li]!.sig === sig) {
                        bindPair(ui, li);
                        lCursor = li + 1;
                        break;
                    }
                }
            }
        };
        let prevU = 0;
        let prevL = 0;
        for (const anchor of anchors) {
            matchWindow(prevU, anchor.ci, prevL, anchor.li);
            bindPair(anchor.ci, anchor.li);
            prevU = anchor.ci + 1;
            prevL = anchor.li + 1;
        }
        matchWindow(prevU, unmatchedCis.length, prevL, unconsumedLive.length);
    }

    // Pass 3: Cold-restart folded-block gap recovery. Active blocks store their
    // retired r<rid> IDs verbatim; when the unmatched incoming gap between two
    // matched live rids equals the exact count of retired covered r<rid>s in that
    // rid interval, restore those retired r<rid> IDs directly so prune folds them
    // cleanly without consuming fresh rids.
    const retiredCovered: Array<{ id: string; rid: number }> = [];
    for (const coveredId of activeCoveredIds) {
        const rid = parseServerRid(coveredId);
        if (rid !== undefined && !liveByRid.has(rid)) {
            retiredCovered.push({ id: coveredId, rid });
        }
    }
    if (retiredCovered.length > 0) {
        retiredCovered.sort((a, b) => a.rid - b.rid);
        const liveAnchors: Array<{ ci: number; rid: number }> = [];
        for (let i = 0; i < msgs.length; i++) {
            const rid = matchedLiveRidByIdx.get(i);
            if (rid !== undefined) liveAnchors.push({ ci: i, rid });
        }
        const recoverGap = (leftCi: number, leftRid: number, rightCi: number, rightRid: number): void => {
            const gapCis: number[] = [];
            for (let ci = leftCi + 1; ci < rightCi; ci++) {
                if (aligned[ci] === undefined) gapCis.push(ci);
            }
            if (gapCis.length === 0) return;
            const gapRetired = retiredCovered.filter((r) => r.rid > leftRid && r.rid < rightRid);
            if (gapRetired.length !== gapCis.length) return;
            for (let k = 0; k < gapCis.length; k++) {
                const ci = gapCis[k]!;
                const ret = gapRetired[k]!;
                aligned[ci] = { ...msgs[ci]!, id: ret.id, ledgerSeq: ret.rid };
                foldedCoveredIndices.add(ci);
                const cid = incomingClientIds[ci] ?? "";
                if (cid) hostMap.set(cid, ret.id);
            }
        };
        let prevCi = -1;
        let prevRid = 0;
        for (const a of liveAnchors) {
            if (a.rid > prevRid) {
                recoverGap(prevCi, prevRid, a.ci, a.rid);
                prevCi = a.ci;
                prevRid = a.rid;
            }
        }
        recoverGap(prevCi, prevRid, msgs.length, Number.POSITIVE_INFINITY);
    }

    // Pass 4: Remaining unmatched rows are fresh arrivals — emit "" (KDD #28) so
    // stampEgressRids issues fresh dense r<rid> identities above the frontier.
    const out: BiliMessage[] = new Array(msgs.length);
    for (let i = 0; i < msgs.length; i++) {
        out[i] = aligned[i] ?? { ...msgs[i]!, id: "" };
    }
    return { aligned: out, foldedCoveredIndices };
}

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

function buildAcpSystemAppend(input: BuildAcpSystemAppendInput): string[] {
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
    log: (level: string, msg: string) => void;
}

interface PrepareCoreTurnResult {
    processedMessages: BiliMessage[];
    responseMessages: BiliMessage[];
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
    const planeOn = egressPlaneGateOn() && getStore()?.egressOpLogStore() != null;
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
            { toolName: m.toolName, mediaFingerprint, egressPlaneOn: planeOn },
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
        log,
    } = input;

    const turnSeq = ++session.stats.requests;
    storeEffectiveConfig(session, config);
    const durableClassifier = input.pluginAgent ? durableMessageToolPaths[input.pluginAgent] : undefined;
    const effectiveConfig = durableClassifier !== undefined ? withDurableProtection(config, durableClassifier) : config;
    if (model) session.metadata.lastModel = model;

    const incomingClientIds = input.messages.map((m) => (typeof m.id === "string" ? m.id.trim() : ""));
    let msgs = input.messages;
    let egressBaseRows: EgressViewRow[] | null = null;
    let egressBaseSeq = 0;
    let egressSwapApplied = false;
    let egressBootstrap = false;
    let foldedCoveredIndices = new Set<number>();

    const egressStore = getStore()?.egressOpLogStore() ?? null;
    const egressArmed = egressAuthorityArmed({ sideRequest: false, internalFallback: false }) && egressStore !== null;

    if (egressArmed && egressStore !== null) {
        const auth = resolveEgressAuthority({ session, st: egressStore, sessionId, core: [], log, armed: true });
        egressBaseRows = auth.base;
        egressBaseSeq = auth.baseSeq;
        egressBootstrap = auth.bootstrapping;
        if (egressBootstrap) {
            // Turn-1 egress bootstrap: strip host IDs to "" (KDD #28) so every row enters
            // the egress plane with a server-issued r<rid> identity, identical to proxy lanes.
            msgs = msgs.map((m) => ({ ...m, id: "" }));
        } else {
            const alignedRes = alignDirectMessagesToEgress({
                session,
                st: egressStore,
                sessionId,
                baseRows: auth.base,
                msgs,
                incomingClientIds,
                renderStrategy,
            });
            msgs = alignedRes.aligned;
            foldedCoveredIndices = alignedRes.foldedCoveredIndices;
            egressSwapApplied = true;
        }
    }

    let renderMsgs = maybeSnapshotView(session, msgs, { sessionId, pluginMode, log });
    if (egressArmed && egressStore !== null) {
        const refFloor = egressBootstrap ? highestUsedIndex(session.state.messageRefs) : 0;
        if (egressBootstrap && refFloor > 0) {
            // A pre-egress session carrying legacy h_ refs in session.state.messageRefs
            // starts its bootstrap rids strictly above highestUsedIndex so #9029 stays armed
            // and messageRefs/egress_state share one non-colliding rid space from turn 1.
            let nextRid = refFloor;
            renderMsgs = renderMsgs.map((m) => {
                const rid = ++nextRid;
                return { ...m, id: `r${rid}`, ledgerSeq: rid };
            });
        } else if (foldedCoveredIndices.size === 0) {
            renderMsgs = stampEgressRids(egressStore, sessionId, renderMsgs, undefined);
        } else {
            // Only stamp non-folded rows so already-retired covered rows do not consume
            // fresh rids above the frontier on every full-resend turn.
            const nonFolded: BiliMessage[] = [];
            const nonFoldedPositions: number[] = [];
            for (let i = 0; i < renderMsgs.length; i++) {
                if (!foldedCoveredIndices.has(i)) {
                    nonFolded.push(renderMsgs[i]!);
                    nonFoldedPositions.push(i);
                }
            }
            const stampedNonFolded = stampEgressRids(egressStore, sessionId, nonFolded, undefined);
            const merged = renderMsgs.slice();
            for (let k = 0; k < nonFoldedPositions.length; k++) {
                merged[nonFoldedPositions[k]!] = stampedNonFolded[k]!;
            }
            renderMsgs = merged;
        }
    }

    const clientIdByCoreId = new Map<string, string>();
    if (egressArmed && renderMsgs.length === incomingClientIds.length) {
        const hostMap = hostIdMapFor(session);
        for (let i = 0; i < renderMsgs.length; i++) {
            const coreId = renderMsgs[i]!.id;
            const cid = incomingClientIds[i] ?? "";
            if (cid && coreId) {
                hostMap.set(cid, coreId);
                clientIdByCoreId.set(coreId, cid);
            }
        }
    }

    const originalMessages: BiliMessage[] = renderMsgs;
    const knownRefsBefore = new Set(Object.keys(session.state.messageRefs.byRaw));
    const imageTokens = estimateInlineImageTokens(renderMsgs);
    const { tokens: tokenCount, source: tokenCountSource } = effectiveTokenCount(session, renderMsgs, imageTokens);

    const activeBefore = new Set(session.state.blocks.filter((b) => b.active).map((b) => b.blockId));
    const absorbBlock = effectiveAbsorbBlock(pluginMode, effectiveConfig, opts.compress.absorb);
    const absorbActive = absorbBlock?.enabled === true;
    const blockOpsActive = effectiveBlockOpsEnabled(pluginMode, effectiveConfig, opts.compress.blockOps);
    const loopConfig = ccrLoopConfig(session, {
        ...effectiveConfig,
        absorb: absorbActive ? absorbBlock : undefined,
        egressPlaneOn: egressArmed,
    });

    if (pluginMode) reconcilePluginFoldCallIds(session, renderMsgs);
    const foldMode = resolveFoldReconcileMode(process.env, opts.compress.reconcile);
    const reconcileOutcome = reconcileFoldCoverage(session, renderMsgs, {
        mode: foldMode,
        sessionId,
        log,
        markerStripped: 0,
        inboundMessageCount: renderMsgs.length,
        storedMessages: foldMode === "off" ? undefined : storedMessagesFor(session, sessionId, renderMsgs),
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
    if (foldCoveredBefore !== null && renderMsgs.length >= REWRITE_MIN_INCOMING_TOTAL) {
        const gap = foldCoverage(foldCoveredBefore, renderMsgs.map((m) => m.id));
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
        const derived = deriveTitle(renderMsgs);
        if (derived) session.meta.title = derived;
    }

    if (egressArmed && egressStore !== null && session.meta.title) {
        try {
            egressStore.ensureEgressIdentity?.(buildEgressIdentityInput(session));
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

    const rewrite = detectUnannouncedHistoryRewrite(session, knownRefsBefore, renderMsgs.map((m) => m.id), reconcileOutcome);
    if (rewrite.churnExplained) {
        recordConflict(session, "id-churn-adoption", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming carry pre-turn refs of ${rewrite.knownBefore} known; fold-reconcile re-anchored every covered id`);
    } else if (rewrite.detected) {
        recordConflict(session, "unannounced-rewrite", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming carry pre-turn refs of ${rewrite.knownBefore} known`);
        markCompactionBoundary(session);
    }

    applyCompactionArchive(session, activeBefore, new Set(renderMsgs.map((m) => m.id)), log);
    reapOrphansLogged(session, renderMsgs, log, sessionId);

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

    if (egressArmed && egressStore !== null && (egressSwapApplied || egressBootstrap)) {
        try {
            const recordConv = processedMessages.length > 0 ? processedMessages : renderMsgs;
            const freshStampedTs = recordConv.find((m) => !knownRefsBefore.has(m.id) && typeof m.ts === "number")?.ts;
            const recorded = recordEgressTurn({
                store: egressStore,
                sessionId,
                prev: egressBaseRows ?? undefined,
                baseSeq: egressBaseSeq,
                conversation: recordConv,
                systemText: outboundSystem,
                nowMs: freshStampedTs ?? Date.now(),
                blockLedger: egressBlockLedgerFor(session),
                armed: true,
                reanchor: false,
                truncatedRids: egressTruncationRids(session.state),
            });
            syncCarrierRidsFromLedger(session, recorded);
        } catch (err) {
            if (err instanceof EgressIdentityFaultError) {
                log("warn", `[${sessionId}] plugin-prepare egress record skipped (identity): ${err.message}`);
            } else if (err instanceof EgressInvariantFaultError) {
                log("warn", `[${sessionId}] plugin-prepare egress record skipped (invariant): ${err.message}`);
            } else {
                log("warn", `[${sessionId}] plugin-prepare egress record failed (best-effort): ${String(err)}`);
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

    const responseMessages = clientIdByCoreId.size > 0
        ? processedMessages.map((m) => {
            const clientId = clientIdByCoreId.get(m.id);
            return clientId !== undefined ? { ...m, id: clientId } : m;
        })
        : processedMessages;

    return {
        processedMessages,
        responseMessages,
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
