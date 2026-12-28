import type { CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts } from "acp-kernel";
import { buildBlockOpsSystemPrompt, highestUsedIndex, renderNudgeText } from "acp-kernel";
import { ClusterCounter, deriveCanonicalMessageId, imageMediaFingerprint, type BiliMessage } from "acp-kernel/wire";
import { absorbToolName } from "../absorb.js";
import { buildAbsorbSystemPrompt, buildAcpTagsOnlyPrompt, buildCompressSystemPrompt, withFirstSightDrain, withMarkerIntegrityNote, withProjectAttribution, withSummaryBudgetNote, withMcpDialectNote } from "../compress-tool.js";
import type { ProxyOptions } from "../config.js";
import { durableMessageToolPaths, withDurableProtection } from "../durable-message-guards.js";
import { conversationPromptSections, externalSummaryEnabled, messageTimestampSections } from "../external-summary-surface.js";
import { noteSystemPromptFingerprint, reconcileFoldCoverage, resolveFoldReconcileMode } from "../fold-reconcile.js";
import { storedMessagesFor, storedRowLookupFor } from "../fold-decomposition-lookup.js";
import { detectGenerationBoundary, GENERATION_BOUNDARY_NOTE } from "../generation-boundary.js";
import { egressPlaneGateOn, renderNone as knobRenderNone } from "../knobs.js";
import { elementOfCore } from "../msgid-pin.js";
import { emitNudgeInjected, nudgeDebugMeta } from "../nudge-debug.js";
import { getStore } from "../persist.js";
import { reconcilePluginFoldCallIds } from "../plugin.js";
import { estimateCoreMessages, estimateCoreMessagesUpper } from "../preflight.js";
import { effectiveTokenCount, stripKernelSummaries } from "../server.js";
import {
    coveredRealHistoryIds,
    markDirty,
    storeEffectiveConfig,
    syncCarrierRidsFromLedger,
    type Session,
} from "../session.js";
import { withBreakerRescueSuffix } from "../stream.js";
import { isFoldCarrierId } from "../turn-separator.js";
import { countSystemAndToolsTokens } from "./budget.js";
import { runCorePipeline } from "./core-pipeline.js";
import { egressAuthorityArmed, egressBlockLedgerFor, egressTruncationRids, resolveEgressAuthority, stampEgressRids } from "./egress-lane-io.js";
import { planEgressTurn } from "./egress-turn-planner.js";
import { effectiveAbsorbBlock, effectiveBlockOpsEnabled } from "./lane-config.js";
import type { LaneDecisions } from "./lane-decisions.js";
import { maybeSnapshotView } from "./snapshot-render.js";
import { recordEgressTurnDelta, EgressIdentityFaultError, EgressInvariantFaultError, type EgressOpLogStore } from "../storage/egress-record.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { EGRESS_R_ROOT_RE, type EgressViewRow } from "../storage/egress-state.js";
import { LEADING_ACP_TAG_RE } from "../storage/egress-view.js";
import { noteOutboundContextEstimates } from "../cache-ledger.js";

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

function stripBookedWriteNonce(msg: BiliMessage): BiliMessage {
    if (!Object.hasOwn(msg, "_wn")) return msg;
    const copy = { ...msg } as Record<string, unknown>;
    delete copy["_wn"];
    return copy as unknown as BiliMessage;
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
    const clean = stripBookedWriteNonce(entry.core);
    const out: BiliMessage = {
        ...clean,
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
    freshIndices: Set<number>;
    driftedFrozenIndices: Set<number>;
    ledgerSeedView: BiliMessage[];
} {
    const { session, st, sessionId, baseRows, msgs, incomingClientIds, renderStrategy } = args;
    const hostMap = hostIdMapFor(session);
    const activeCoveredIds = coveredRealHistoryIds(session.state.blocks);
    const forkPointRid = st.getEgressBaseRid?.(sessionId) ?? null;

    const liveEntries: LiveLedgerEntry[] = [];
    const liveByRid = new Map<number, LiveLedgerEntry>();
    const liveByCoreId = new Map<string, LiveLedgerEntry>();
    const baseSeedRows: Array<{ kind: "summary"; msg: BiliMessage } | { kind: "live"; entry: LiveLedgerEntry }> = [];

    for (const row of baseRows) {
        if (row.type === "system") continue;
        if (row.direction === "res") continue;
        if (typeof row.rid !== "number" || row.rid < 1) continue;
        if (row.type !== "acp_summary" && forkPointRid !== null && forkPointRid > 0 && row.rid > forkPointRid) continue;
        const rebuilt = rebuildCoreFromLog([row]);
        const core = rebuilt?.[0];
        if (!core) continue;
        if (row.type === "acp_summary") {
            baseSeedRows.push({ kind: "summary", msg: stripBookedWriteNonce(core) });
            continue;
        }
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
        baseSeedRows.push({ kind: "live", entry });
        if (!liveByRid.has(row.rid)) liveByRid.set(row.rid, entry);
        if (!liveByCoreId.has(coreId)) liveByCoreId.set(coreId, entry);
    }

    const aligned: Array<BiliMessage | undefined> = new Array(msgs.length);
    const matchedLiveRidByIdx = new Map<number, number>();
    const matchedWireIdxByRid = new Map<number, number | undefined>();
    const consumedLiveRids = new Set<number>();
    const foldedCoveredIndices = new Set<number>();
    const driftedFrozenIndices = new Set<number>();
    const incomingSigs = msgs.map(directContentSignature);

    const bindLiveEntry = (ci: number, entry: LiveLedgerEntry): void => {
        consumedLiveRids.add(entry.rid);
        matchedLiveRidByIdx.set(ci, entry.rid);
        matchedWireIdxByRid.set(entry.rid, msgs[ci]!.wireIndex);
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
                // Content drifted on a known frozen row: keep the server rid with
                // incoming text so recordEgressTurnDelta rejects the mutation and
                // the direct lane fails open without corrupting the ledger.
                consumedLiveRids.add(live.rid);
                matchedLiveRidByIdx.set(i, live.rid);
                matchedWireIdxByRid.set(live.rid, msgs[i]!.wireIndex);
                driftedFrozenIndices.add(i);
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

    // Pass 3: Cold-restart folded-block gap recovery.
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

    // Pass 4: Remaining unmatched rows are fresh arrivals ("" birth handle, KDD #28).
    const freshIndices = new Set<number>();
    const out: BiliMessage[] = new Array(msgs.length);
    for (let i = 0; i < msgs.length; i++) {
        if (aligned[i] === undefined) {
            freshIndices.add(i);
            out[i] = { ...msgs[i]!, id: "" };
        } else {
            out[i] = aligned[i]!;
        }
    }

    // Reconstruct the surviving ledger seed view (including acp_summary carriers at
    // their exact ledger positions) with matched incoming wireIndices attached.
    const ledgerSeedView: BiliMessage[] = [];
    for (const item of baseSeedRows) {
        if (item.kind === "summary") {
            ledgerSeedView.push(item.msg);
        } else if (consumedLiveRids.has(item.entry.rid)) {
            ledgerSeedView.push(
                canonicalLiveCoreForDirect(item.entry, matchedWireIdxByRid.get(item.entry.rid), renderStrategy),
            );
        }
    }

    return { aligned: out, foldedCoveredIndices, freshIndices, driftedFrozenIndices, ledgerSeedView };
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
    let freshIndices = new Set<number>();
    let driftedFrozenIndices = new Set<number>();
    let ledgerSeedView: BiliMessage[] = [];

    const egressStore = getStore()?.egressOpLogStore() ?? null;
    const egressArmed = egressAuthorityArmed({ sideRequest: false, internalFallback: false }) && egressStore !== null;

    if (egressArmed && egressStore !== null) {
        const auth = resolveEgressAuthority({ session, st: egressStore, sessionId, core: [], log, armed: true });
        egressBaseRows = auth.base;
        egressBaseSeq = auth.baseSeq;
        egressBootstrap = auth.bootstrapping;
        if (egressBootstrap) {
            msgs = msgs.map((m) => ({ ...m, id: "" }));
            for (let i = 0; i < msgs.length; i++) freshIndices.add(i);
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
            freshIndices = alignedRes.freshIndices;
            driftedFrozenIndices = alignedRes.driftedFrozenIndices;
            ledgerSeedView = alignedRes.ledgerSeedView;
            egressSwapApplied = true;
        }
    }

    let fullRenderMsgs = maybeSnapshotView(session, msgs, { sessionId, pluginMode, egressPlaneActive: egressArmed, log });
    let nonFoldedRenderMsgs: BiliMessage[] = fullRenderMsgs;
    let egTailFrom = -1;

    if (egressArmed && egressStore !== null) {
        const refFloor = egressBootstrap ? highestUsedIndex(session.state.messageRefs) : 0;
        if (egressBootstrap && refFloor > 0) {
            // A pre-egress session carrying legacy h_ refs starts its bootstrap rids
            // strictly above highestUsedIndex so #9029 stays armed with zero collision.
            let nextRid = refFloor;
            fullRenderMsgs = fullRenderMsgs.map((m) => {
                const rid = ++nextRid;
                return { ...m, id: `r${rid}`, ledgerSeq: rid };
            });
            nonFoldedRenderMsgs = fullRenderMsgs;
        } else {
            const nonFolded: BiliMessage[] = [];
            const nonFoldedPositions: number[] = [];
            for (let i = 0; i < fullRenderMsgs.length; i++) {
                if (!foldedCoveredIndices.has(i)) {
                    nonFolded.push(fullRenderMsgs[i]!);
                    nonFoldedPositions.push(i);
                }
            }
            const stampedNonFolded = stampEgressRids(egressStore, sessionId, nonFolded, undefined);
            const merged = fullRenderMsgs.slice();
            for (let k = 0; k < nonFoldedPositions.length; k++) {
                merged[nonFoldedPositions[k]!] = stampedNonFolded[k]!;
            }
            fullRenderMsgs = merged;
            nonFoldedRenderMsgs = stampedNonFolded;

            // Compute contiguous fresh-tail boundary inside nonFoldedRenderMsgs for the
            // shared #9160 incremental kernel pass when no frozen row drifted.
            if (egressSwapApplied && driftedFrozenIndices.size === 0) {
                if (freshIndices.size === 0) {
                    // Pure resend (#9606): zero fresh rows -> tail starts at end (empty slice).
                    egTailFrom = nonFoldedPositions.length;
                } else {
                    let firstFreshPos = -1;
                    let contiguous = true;
                    for (let k = 0; k < nonFoldedPositions.length; k++) {
                        const isFresh = freshIndices.has(nonFoldedPositions[k]!);
                        if (isFresh && firstFreshPos === -1) firstFreshPos = k;
                        else if (!isFresh && firstFreshPos !== -1) { contiguous = false; break; }
                    }
                    if (contiguous && firstFreshPos >= 0) egTailFrom = firstFreshPos;
                }
            }
        }
    }

    const clientIdByCoreId = new Map<string, string>();
    const freshCoreIds = new Set<string>();
    const driftedCoreIds = new Set<string>();
    if (egressArmed && fullRenderMsgs.length === incomingClientIds.length) {
        const hostMap = hostIdMapFor(session);
        for (let i = 0; i < fullRenderMsgs.length; i++) {
            const coreId = fullRenderMsgs[i]!.id;
            const cid = incomingClientIds[i] ?? "";
            if (cid && coreId) {
                hostMap.set(cid, coreId);
                clientIdByCoreId.set(coreId, cid);
            }
            if (freshIndices.has(i) && coreId) freshCoreIds.add(coreId);
            if (driftedFrozenIndices.has(i) && coreId) driftedCoreIds.add(coreId);
        }
    }

    const originalMessages: BiliMessage[] = fullRenderMsgs;
    const knownRefsBefore = new Set(Object.keys(session.state.messageRefs.byRaw));
    const imageTokens = estimateInlineImageTokens(fullRenderMsgs);
    const { tokens: tokenCount, source: tokenCountSource } = effectiveTokenCount(session, fullRenderMsgs, imageTokens);

    const activeBefore = new Set(session.state.blocks.filter((b) => b.active).map((b) => b.blockId));
    const absorbBlock = effectiveAbsorbBlock(pluginMode, effectiveConfig, opts.compress.absorb);
    const absorbActive = absorbBlock?.enabled === true && !egressArmed;
    const blockOpsActive = effectiveBlockOpsEnabled(pluginMode, effectiveConfig, opts.compress.blockOps);
    const loopConfig: Config = {
        ...effectiveConfig,
        absorb: absorbActive ? absorbBlock : undefined,
        egressPlaneOn: egressArmed,
    };

    if (pluginMode) reconcilePluginFoldCallIds(session, fullRenderMsgs);
    const foldMode = resolveFoldReconcileMode(process.env, opts.compress.reconcile);
    const reconcileOutcome = reconcileFoldCoverage(session, fullRenderMsgs, {
        mode: foldMode,
        sessionId,
        log,
        markerStripped: 0,
        inboundMessageCount: fullRenderMsgs.length,
        storedMessages: foldMode === "off" ? undefined : storedMessagesFor(session, sessionId, fullRenderMsgs),
        storedRowLookup: foldMode === "off" ? undefined : storedRowLookupFor(sessionId),
    });
    noteSystemPromptFingerprint(session, systemText, { sessionId, log });

    const foldCoveredBefore = session.stats.pendingFoldUsage === true
        ? coveredRealHistoryIds(session.state.blocks)
        : null;

    // Shared protocol-agnostic middle layer (#9174).
    const pipeline = await runCorePipeline({
        session,
        log,
        sessionId,
        core,
        config,
        loopConfig,
        renderMsgs: egTailFrom >= 0 ? nonFoldedRenderMsgs : fullRenderMsgs,
        egTailFrom,
        egressArmed,
        egressSwapApplied,
        msgs: fullRenderMsgs,
        originalMessages,
        tokenCount,
        tokenCountSource,
        renderStrategy,
        knownRefsBefore,
        activeBefore,
        reconcileOutcome,
        foldCoveredBefore,
        laneDecisions,
        injectNudge: opts.compress.injectNudge,
        injectTool: opts.compress.injectTool,
        modelForDiag: model,
        pluginMode,
        detectRewrite: { shouldRun: true, dshWitness: false },
        foldWarnSuppressed: false,
        lastMessagesFolded: false,
    });

    const { turn, egIncremental, willInjectNudge } = pipeline;

    // Reconstruct the full surviving view for downstream host splice & pluginSnapshot.
    const rawSurviving: BiliMessage[] = egIncremental
        ? [...ledgerSeedView, ...(pipeline.processedMessages as BiliMessage[])]
        : (pipeline.processedMessages as BiliMessage[]);
    const processedMessages = stripKernelSummaries(rawSurviving, turn.state);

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

    // Egress delta record leg (#9232 / #9590 / #9606 / #9612):
    // - Pure resend (zero fresh rows, zero drifted frozen rows): no-op (#9606).
    // - Bootstrap (empty prev): record all surviving rows.
    // - Steady-state: record ONLY fresh delta rows (never re-writing accepted prev rids
    //   or booked _wn nonces). Drifted frozen rows intentionally ride through so the
    //   armed U-gate rejects them loudly and the direct lane fails open cleanly.
    const pureResend = egressArmed && egressSwapApplied && freshCoreIds.size === 0 && driftedCoreIds.size === 0;
    if (egressArmed && egressStore !== null && (egressSwapApplied || egressBootstrap) && !pureResend) {
        try {
            let recordConv: BiliMessage[];
            if (egressBootstrap) {
                recordConv = processedMessages.length > 0 ? processedMessages : fullRenderMsgs;
            } else if (driftedCoreIds.size > 0) {
                recordConv = processedMessages.filter((m) => driftedCoreIds.has(m.id) || freshCoreIds.has(m.id));
            } else if (egIncremental) {
                recordConv = pipeline.egressMessages as BiliMessage[];
            } else {
                recordConv = processedMessages.filter((m) => freshCoreIds.has(m.id));
            }
            recordConv = recordConv.filter((m) => !isFoldCarrierId(m.id));
            if (recordConv.length > 0) {
                const freshStampedTs = recordConv.find((m) => !knownRefsBefore.has(m.id) && typeof m.ts === "number")?.ts;
                const recorded = recordEgressTurnDelta(planEgressTurn({
                    store: egressStore,
                    sessionId,
                    prev: egressBaseRows ?? undefined,
                    baseSeq: egressBaseSeq,
                    conversation: recordConv,
                    systemText: outboundSystem,
                    systemInput: systemText,
                    nowMs: freshStampedTs ?? Date.now(),
                    blockLedger: egressBlockLedgerFor(session),
                    armed: true,
                    reanchor: false,
                    truncatedRids: egressTruncationRids(session.state),
                }));
                syncCarrierRidsFromLedger(session, recorded);
            }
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
                    turn.nudge.breakdown.emergencyOverride === 1 || pipeline.emergencyPressureHeld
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
