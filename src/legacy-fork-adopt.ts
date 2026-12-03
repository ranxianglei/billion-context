import type { CoreMessage } from "acp-kernel";
import { incomingCoreMessages } from "./fork-adoption.js";
import { log as loggerLog } from "./logger.js";
import { getStore, type SessionStore } from "./persist.js";
import { markDirty, withSessionLock, type Session } from "./session.js";
import { coreMessageIdentity } from "./storage/ingest.js";
import type { WireProtocol } from "./util.js";

const LEGACY_FORK_SUFFIX_RE = /^[0-9a-f]{16}(?::[0-9a-f]{16})?$/;
const LEGACY_FORK_TAIL_WINDOW = 64;
const MIN_TAIL_COVERAGE = 0.5;

interface LegacyForkLaneCandidate {
    sessionId: string;
    updatedAt: number;
    blocks: number;
}

interface TailIdentityRow {
    msgId: string;
    identity: string;
}

interface TailCoverageScore {
    tailLen: number;
    tailMatched: number;
    tailCoverage: number;
    maxIncomingIndex: number;
}

interface IncomingIdentityIndex {
    byIdentity: Map<string, number>;
    byMsgId: Map<string, number>;
}

type LegacyForkAdoptOutcome =
    | { status: "skipped" }
    | { status: "none" }
    | { status: "adopted"; laneId: string; blocks: number; updatedAt: number }
    | { status: "warned"; laneId: string; blocks: number; updatedAt: number; reason: string };

function isRawSessionKey(id: string): boolean {
    return id.length > 0 && !id.includes("|sub:") && !id.includes("|aux:");
}

/** Matches only the retired pre-#7525 content-fork shapes:
 *  `<rawId>|sub:<16 hex>:<16 hex>` and `<rawId>|sub:<16 hex>`.
 *  Rejects `:t:` token lanes, `|sub:aux`, and `|sub:task:` lanes. */
export function isLegacyForkLaneId(rawId: string, candidateId: string): boolean {
    if (!isRawSessionKey(rawId)) return false;
    const prefix = `${rawId}|sub:`;
    if (!candidateId.startsWith(prefix)) return false;
    return LEGACY_FORK_SUFFIX_RE.test(candidateId.slice(prefix.length));
}

export function buildIncomingIdentityIndex(incoming: readonly CoreMessage[]): IncomingIdentityIndex {
    const byIdentity = new Map<string, number>();
    const byMsgId = new Map<string, number>();
    for (let i = 0; i < incoming.length; i++) {
        const m = incoming[i]!;
        if (m.id.startsWith("acp_summary_")) continue;
        byIdentity.set(coreMessageIdentity(m), i);
        if (m.id.length > 0) byMsgId.set(m.id, i);
    }
    return { byIdentity, byMsgId };
}

export function scoreTailCoverage(tail: readonly TailIdentityRow[], incoming: IncomingIdentityIndex): TailCoverageScore {
    let tailLen = 0;
    let tailMatched = 0;
    let maxIncomingIndex = -1;
    for (const row of tail) {
        if (row.msgId.startsWith("acp_summary_")) continue;
        tailLen++;
        let pos: number | undefined;
        if (row.identity.length > 0) pos = incoming.byIdentity.get(row.identity);
        if (pos === undefined && row.msgId.length > 0) pos = incoming.byMsgId.get(row.msgId);
        if (pos !== undefined) {
            tailMatched++;
            if (pos > maxIncomingIndex) maxIncomingIndex = pos;
        }
    }
    return {
        tailLen,
        tailMatched,
        tailCoverage: tailLen > 0 ? tailMatched / tailLen : 0,
        maxIncomingIndex,
    };
}

export function laneContinuesBetterThanRaw(lane: TailCoverageScore, raw: TailCoverageScore): boolean {
    if (lane.tailLen === 0 || lane.tailMatched < 2) return false;
    if (lane.tailCoverage < MIN_TAIL_COVERAGE) return false;
    if (raw.tailMatched === 0) return true;
    if (lane.maxIncomingIndex > raw.maxIncomingIndex) return true;
    if (lane.tailCoverage > raw.tailCoverage && lane.tailMatched >= raw.tailMatched) return true;
    if (lane.tailCoverage >= raw.tailCoverage && lane.tailMatched > raw.tailMatched) return true;
    return false;
}

function compareWinners(
    a: { candidate: LegacyForkLaneCandidate; score: TailCoverageScore },
    b: { candidate: LegacyForkLaneCandidate; score: TailCoverageScore },
): number {
    if (a.score.maxIncomingIndex !== b.score.maxIncomingIndex) return b.score.maxIncomingIndex - a.score.maxIncomingIndex;
    if (a.score.tailCoverage !== b.score.tailCoverage) return b.score.tailCoverage - a.score.tailCoverage;
    if (a.score.tailMatched !== b.score.tailMatched) return b.score.tailMatched - a.score.tailMatched;
    return b.candidate.updatedAt - a.candidate.updatedAt;
}

function tailIdentitiesFromSession(session: Session | null, limit = LEGACY_FORK_TAIL_WINDOW): TailIdentityRow[] {
    if (!session) return [];
    const rows: TailIdentityRow[] = [];
    const msgs = session.lastMessages;
    if (msgs && msgs.length > 0) {
        for (const m of msgs) {
            if (m.id.startsWith("acp_summary_")) continue;
            rows.push({ msgId: m.id, identity: coreMessageIdentity(m) });
        }
    }
    if (rows.length >= 2) return rows.slice(-limit);
    const seen = new Set(rows.map((r) => r.msgId));
    const rawIds = Object.keys(session.state.messageRefs.byRaw).filter(
        (id) => !id.startsWith("acp_summary_") && !seen.has(id),
    );
    for (const msgId of rawIds.slice(-limit)) {
        rows.push({ msgId, identity: "" });
    }
    return rows.slice(-limit);
}

/** Self-contained warning emitter when newer legacy fork lanes exist but the
 *  continuity gate declines adoption. Kept isolated so it is trivial to
 *  replace or drop if a separate warning lands upstream. */
function warnOrphanedLegacyForkLane(
    rawId: string,
    candidates: readonly LegacyForkLaneCandidate[],
    reason: string,
    log: (level: string, msg: string) => void,
): void {
    const top = candidates[0]!;
    const extra = candidates.length > 1 ? ` (+${candidates.length - 1} other)` : "";
    log(
        "warn",
        `[persist] orphaned pre-#7525 fork lane detected for ${rawId}: ${top.sessionId} (${top.blocks} block(s), updatedAt ${new Date(top.updatedAt).toISOString()})${extra} — not adopted (${reason}); inspect with: bili export '${top.sessionId}' (#8206)`,
    );
}

function applyAdoptedLegacyLane(
    target: Session,
    source: Session,
    meta?: { protocol?: WireProtocol; upstreamOrigin?: string },
): void {
    const priorRequests = target.stats.requests;
    const priorNextBlockId = target.state.nextBlockId;
    const priorLabel = target.meta.label;
    const priorCanonicalId = typeof target.metadata.canonicalId === "string" ? target.metadata.canonicalId : undefined;

    target.state = source.state;
    target.blockContents = source.blockContents;
    target.lastMessages = source.lastMessages;
    target.lastMessagesFolded = source.lastMessagesFolded;
    target.pluginSnapshot = source.pluginSnapshot;
    target.decompositionLog = source.decompositionLog;
    target.contentStore = source.contentStore;
    if (source.contentStore) target.contentStoreDirty = true;

    // Keep requests monotonic against the raw key (bumping by 1 if nextBlockId would otherwise trail) so staleDiskPayload accepts the adopted save.
    target.stats = { ...source.stats };
    if (target.stats.requests < priorRequests) {
        target.stats.requests = priorRequests;
    }
    if (target.stats.requests === priorRequests && target.state.nextBlockId < priorNextBlockId) {
        target.stats.requests = priorRequests + 1;
    }

    const mergedMetadata: Record<string, unknown> = { ...source.metadata };
    delete mergedMetadata.personaNamespace;
    if (priorCanonicalId !== undefined) mergedMetadata.canonicalId = priorCanonicalId;
    else delete mergedMetadata.canonicalId;
    target.metadata = mergedMetadata;

    target.meta = {
        ...source.meta,
        protocol: target.meta.protocol ?? meta?.protocol ?? source.meta.protocol,
        upstreamOrigin: target.meta.upstreamOrigin ?? meta?.upstreamOrigin ?? source.meta.upstreamOrigin,
        label: priorLabel ?? source.meta.label,
    };
    target.createdAt = Math.min(target.createdAt, source.createdAt);
    target.lastSeen = Date.now();
    target.persistedSavedAt = undefined;
    target.restored = false;
    target.ccrReconcilePending = true;
    target.transient = undefined;
    target.lastCompress = undefined;
    target.pendingRetrievals = [];
}

/** Core cold-load check for orphaned pre-#7525 legacy fork lanes (#8206).
 *  Callers pass the already-loaded raw Session and the incoming request's
 *  CoreMessages (or a lazy provider so the common "no candidates" path pays
 *  zero message conversion cost). */
export async function maybeAdoptLegacyForkLaneForSession(args: {
    session: Session;
    incoming: readonly CoreMessage[] | null | (() => readonly CoreMessage[] | null);
    store: SessionStore;
    meta?: { protocol?: WireProtocol; upstreamOrigin?: string };
    log?: (level: string, msg: string) => void;
    markSessionDirty?: (session: Session) => void;
}): Promise<LegacyForkAdoptOutcome> {
    const { session, store, meta } = args;
    const log = args.log ?? loggerLog;
    const rawId = session.id;
    if (!isRawSessionKey(rawId) || !store.enabled) return { status: "skipped" };

    let rawUpdatedAt = session.persistedSavedAt ?? 0;
    const subLanes = await store.listSubLanesAfterAsync(rawId, rawUpdatedAt);
    let candidates: LegacyForkLaneCandidate[] = subLanes.filter((c) => isLegacyForkLaneId(rawId, c.sessionId));
    if (candidates.length === 0) return { status: "none" };

    if (session.persistedSavedAt === undefined) {
        const storedRawUpdatedAt = await store.sessionUpdatedAtAsync(rawId);
        if (storedRawUpdatedAt !== null && storedRawUpdatedAt > rawUpdatedAt) {
            rawUpdatedAt = storedRawUpdatedAt;
            candidates = candidates.filter((c) => c.updatedAt > rawUpdatedAt);
            if (candidates.length === 0) return { status: "none" };
        }
    }

    const incoming = typeof args.incoming === "function" ? args.incoming() : args.incoming;
    if (!incoming || incoming.length === 0) {
        const top = candidates[0]!;
        const reason = "incoming request history unavailable";
        warnOrphanedLegacyForkLane(rawId, candidates, reason, log);
        return { status: "warned", laneId: top.sessionId, blocks: top.blocks, updatedAt: top.updatedAt, reason };
    }

    const incomingIndex = buildIncomingIdentityIndex(incoming);
    let rawTail = await store.tailMessageIdentitiesAsync(rawId, LEGACY_FORK_TAIL_WINDOW);
    if (rawTail.length === 0) rawTail = tailIdentitiesFromSession(session);
    const rawScore = scoreTailCoverage(rawTail, incomingIndex);

    const passing: { candidate: LegacyForkLaneCandidate; score: TailCoverageScore }[] = [];
    for (const candidate of candidates) {
        let laneTail = await store.tailMessageIdentitiesAsync(candidate.sessionId, LEGACY_FORK_TAIL_WINDOW);
        if (laneTail.length === 0) {
            const loadedForTail = await store.loadReadOnlyAsync(candidate.sessionId, meta);
            laneTail = tailIdentitiesFromSession(loadedForTail);
        }
        const score = scoreTailCoverage(laneTail, incomingIndex);
        if (laneContinuesBetterThanRaw(score, rawScore)) {
            passing.push({ candidate, score });
        }
    }

    if (passing.length === 0) {
        const top = candidates[0]!;
        const reason = "incoming history does not continue legacy lane better than raw key";
        warnOrphanedLegacyForkLane(rawId, candidates, reason, log);
        return { status: "warned", laneId: top.sessionId, blocks: top.blocks, updatedAt: top.updatedAt, reason };
    }

    passing.sort(compareWinners);
    const winner = passing[0]!;
    const source = await store.loadReadOnlyAsync(winner.candidate.sessionId, meta);
    if (!source) {
        const reason = "failed to load legacy lane state";
        warnOrphanedLegacyForkLane(rawId, [winner.candidate], reason, log);
        return { status: "warned", laneId: winner.candidate.sessionId, blocks: winner.candidate.blocks, updatedAt: winner.candidate.updatedAt, reason };
    }
    if (source.metadata?.egressAuthority === true) {
        const reason = "egress-plane legacy lane cannot be adopted into raw key without op-log copy";
        warnOrphanedLegacyForkLane(rawId, [winner.candidate], reason, log);
        return { status: "warned", laneId: winner.candidate.sessionId, blocks: winner.candidate.blocks, updatedAt: winner.candidate.updatedAt, reason };
    }
    if (session.metadata?.egressAuthority === true) {
        const reason = "raw key is egress-armed; adopting a messages-table lane would drop its op-log canonical history";
        warnOrphanedLegacyForkLane(rawId, [winner.candidate], reason, log);
        return { status: "warned", laneId: winner.candidate.sessionId, blocks: winner.candidate.blocks, updatedAt: winner.candidate.updatedAt, reason };
    }
    // #8212: a lane-owned raw key consumes its messages table positionally and
    // does not resync on cold-load adoption, so the post-adoption full ingest
    // skips the stale-row sweep (store.ts completeLog && !hasLaneExt) and the
    // stale pre-adoption rows stay live — the unified replay becomes a union of
    // stale + adopted rows. Refuse adoption; the orphaned lane stays inspectable.
    if (await store.isIncrementalLaneOwnedAsync(rawId)) {
        const reason = "raw key is incremental-lane-owned; adopting a messages-table lane would leave its stale rows live (the lane consumes the table positionally and does not resync on cold-load adoption)";
        warnOrphanedLegacyForkLane(rawId, [winner.candidate], reason, log);
        return { status: "warned", laneId: winner.candidate.sessionId, blocks: winner.candidate.blocks, updatedAt: winner.candidate.updatedAt, reason };
    }

    applyAdoptedLegacyLane(session, source, meta);
    store.prepareForLegacyLaneAdoption(rawId);
    if (args.markSessionDirty) {
        args.markSessionDirty(session);
    } else {
        session.revisionEpoch = (session.revisionEpoch ?? 0) + 1;
        store.scheduleSave(session);
    }
    log(
        "warn",
        `[persist] adopted orphaned pre-#7525 fork lane ${winner.candidate.sessionId} -> ${rawId} (${winner.candidate.blocks} block(s), updatedAt ${new Date(winner.candidate.updatedAt).toISOString()}, tail ${winner.score.tailMatched}/${winner.score.tailLen} vs raw ${rawScore.tailMatched}/${rawScore.tailLen}) (#8206)`,
    );
    return { status: "adopted", laneId: winner.candidate.sessionId, blocks: winner.candidate.blocks, updatedAt: winner.candidate.updatedAt };
}

/** Request-path entry point (called from src/server/handle.ts right after
 *  getSessionAsync on the first non-sidecar turn of a cold-loaded raw key). */
export async function maybeAdoptLegacyForkLane(args: {
    session: Session;
    protocol: WireProtocol;
    parsed: unknown;
    upstreamOrigin?: string;
    log?: (level: string, msg: string) => void;
}): Promise<LegacyForkAdoptOutcome> {
    const { session, protocol, parsed, upstreamOrigin, log } = args;
    if (session.legacyForkChecked || !isRawSessionKey(session.id)) {
        return { status: "skipped" };
    }
    const store = getStore();
    if (!store.enabled) {
        session.legacyForkChecked = true;
        return { status: "skipped" };
    }
    return withSessionLock(session, async () => {
        if (session.legacyForkChecked) return { status: "skipped" };
        session.legacyForkChecked = true;
        return maybeAdoptLegacyForkLaneForSession({
            session,
            incoming: () => incomingCoreMessages(protocol, parsed),
            store,
            meta: { protocol, upstreamOrigin },
            log,
            markSessionDirty: markDirty,
        });
    });
}
