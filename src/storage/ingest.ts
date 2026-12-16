/**
 * Legacy → unified mapping (#2671 Phase 1).
 *
 * ingestSession() converts a session as returned by SessionStore.loadSync
 * into UnifiedStore rows. loadLegacyView() reconstructs, from those rows
 * alone, the same view object the corpus pins digests for.
 *
 * Migration contract (every line here is load-bearing for digest equality):
 *  - messages is an APPEND-ONLY LOG keyed by identity (session, msg_id,
 *    content_hash). Split tool-call cores share an id but hold different
 *    content parts → distinct rows. Byte-identical resends are the same row
 *    (kernel identity is id-based; #1476 renumbers new instances, which get
 *    new ids anyway). seq = first-seen arrival order.
 *  - pluginSnapshot / lastMessages are POINTER SEQUENCES into that log
 *    (tail_json): they are views (subsequences), never re-stored as content.
 *    pluginSnapshot is the frozen raw prefix; lastMessages is the folded
 *    visible tail — a suffix SLICE of the log would be wrong because
 *    folding removes entries from the middle.
 *  - ref numbers come from state.messageRefs.byRaw verbatim (TEXT, may be
 *    \"BLOCKED\"); ref_num is the numeric projection for ordering queries.
 *  - blocks.ord = state.blocks array order (== blockContents Map order);
 *    payload_json carries the verbatim CompressionBlock.
 *  - the state object is rebuilt in mergeState field order (persist.ts) —
 *    canonical digests are key-order sensitive.
 *  - dead_refs.ord preserves the kernel's numeric-ascending array order.
 */

import type { CoreMessage, CompressionBlock } from "../../kernel/src/types.js";
import type { BlockView } from "../session.js";
import { refToIndex } from "../../kernel/src/refs.js";
import { sha256Hex, type BlockRow, type CcrEntryRow, type IngestSessionInput, type MessageRow, type RefRow, type SessionRow } from "./store.js";
import { CcrLedgerRow, hydrateSlimCcrStore, isEmptyStateValue, slimCcrEnvelope, splitKstate } from "./slim.js";
import { log as loggerLog } from "../logger.js";
import { splitMediaContent, identityOfStoredContent } from "./identity.js";

/**
 * Field order of the hydration merge output — DERIVED from mergeState itself
 * (src/state-hydration.ts), not hand-kept: the hand list had already drifted
 * (#4192). The loader rebuilds the state object in exactly this order.
 */
import { COMPRESSION_STATE_FIELDS as MERGE_STATE_FIELDS } from "../state-hydration.js";
import { KSTATE_RESIDUAL_FIELDS } from "./egress-block.js";

/** Fields owned by dedicated tables/columns — never inside kstate_json. */
const TABLE_OWNED_FIELDS = new Set(["blocks", "messageRefs", "deadRefs", "nextBlockId", "nextRunId"]);

export interface LegacySessionLike {
    id: string;
    createdAt: number;
    lastSeen: number;
    meta: Record<string, unknown>;
    stats: Record<string, unknown>;
    metadata: Record<string, unknown>;
    state: {
        blocks: CompressionBlock[];
        messageRefs: { byRaw: Record<string, string>; byRef: Record<string, string> };
        deadRefs?: string[];
        nextBlockId: number;
        nextRunId: number;
        [k: string]: unknown;
    };
    blockContents: Map<string, { one: BlockView | null; full: BlockView }>;
    lastMessages?: CoreMessage[];
    lastMessagesFolded?: boolean;
    pluginSnapshot?: CoreMessage[];
    /** #3301: external-converter import payload — original message
     *  decompositions interned BEFORE the snapshot/tail so their rows get the
     *  lowest seqs (they are the oldest evidence). Consumed by the full
     *  ingest only; the delta planner falls back to the full path while it is
     *  present (its rows would otherwise be skipped as "trusted prefix"). */
    decompositionLog?: CoreMessage[];
    contentStore?: { version: 1; byHash: Record<string, string>; byRef: Record<string, unknown> };
}

interface IngestPlan extends IngestSessionInput {
    /** Resolved log seqs for pluginSnapshot entries (null when absent). */
    pluginSnapshotSeqs: number[] | null;
    tailSeqs: number[] | null;
    /** Window re-anchor (#7474): every plan row is RESOLVED by indexed
     *  identity point lookup inside the ingest transaction (existing row
     *  keeps its seq, new rows continue after max(seq)) instead of the
     *  full path's O(all rows) identity-map scan. A plan with zero
     *  resolvable rows (nothing anchored yet) refuses in-txn and falls to
     *  the full ingest. */
    reanchor?: boolean;
}

/** #3133 test instrumentation: per-message JSON serializations performed by
 *  the planners in this process (intern pass, delta probe, delta new-tail
 *  pass). The watermark fix exists to make this O(new messages) per save
 *  instead of O(full log) — the storage watermark tests assert exactly
 *  that; production code never reads it. */
export const ingestSerializations = { count: 0 };

/** One messages-log entry with its ABSOLUTE seq already assigned (intern
 *  assigns first-seen order; the delta planner continues after the trusted
 *  prefix). */
/**
 * #3762 media CAS split: pull the top-level imageBase64 payload out of the
 * serialized message. The stored content keeps the key POSITION but carries
 * a {"$media": sha256(bytes)} reference; the bytes themselves live in the
 * content CAS, refcounted via message_media rows. Key order is preserved by
 * JSON.parse, so hydrate-and-restringify is byte-identical — every existing
 * reader (getMessages hydrates before returning) sees the verbatim original.
 * No media (or empty) → passthrough with the plain content hash.
 */
interface LogEntry {
    seq: number;
    msgId: string;
    content: string;
    hash: string;
    identity: string;
    role: string;
    kind: string;
    ref: string | null;
    media?: { hash: string; bytes: string }[];
    /** #4313: first-sight wall-clock stamp carried by the message object
     *  (absent for pre-feature / imported payloads). Stored into the
     *  messages.ts column verbatim; the value is NEVER part of content
     *  (see serializeForStore). */
    ts?: number;
}

/** Adapts any Session-shaped object (persist loadSync output) to the
 *  ingest input type. Structural on purpose: no import of src/session.ts
 *  (avoids a module cycle through persist.ts). */
export function toLegacyLike(s: {
    id: string;
    createdAt: number;
    lastSeen: number;
    meta: Record<string, unknown>;
    stats: Record<string, unknown>;
    metadata: Record<string, unknown>;
    state: unknown;
    blockContents: LegacySessionLike["blockContents"];
    lastMessages?: LegacySessionLike["lastMessages"];
    lastMessagesFolded?: boolean;
    pluginSnapshot?: LegacySessionLike["pluginSnapshot"];
    decompositionLog?: LegacySessionLike["decompositionLog"];
    contentStore?: LegacySessionLike["contentStore"];
}): LegacySessionLike {
    return {
        id: s.id,
        createdAt: s.createdAt,
        lastSeen: s.lastSeen,
        meta: s.meta,
        stats: s.stats,
        metadata: s.metadata,
        state: s.state as unknown as LegacySessionLike["state"],
        blockContents: s.blockContents,
        lastMessages: s.lastMessages,
        lastMessagesFolded: s.lastMessagesFolded,
        pluginSnapshot: s.pluginSnapshot,
        decompositionLog: s.decompositionLog,
        contentStore: s.contentStore,
    };
}

/** #4313: storage serialization of a message — ts rides the dedicated
 *  column, NEVER the content bytes: stored content stays byte-identical to
 *  what a pre-feature save wrote for the same logical message, so content
 *  hash / identity / boundary probes cannot churn when stamps attach.
 *  ts is appended last by its producers (stamper node, row hydration), so
 *  deleting it restores the pre-feature key order exactly. */
function serializeForStore(m: CoreMessage): string {
    if (m.ts === undefined) return stringifyForStore(m);
    const copy = { ...m };
    delete copy.ts;
    return stringifyForStore(copy);
}

/** #5627: V8's serializer recurses into arbitrarily nested data, so a
 *  pathologically nested message dies as the generic "Maximum call stack
 *  size exceeded" naming nothing. Re-throw naming the OFFENDING MESSAGE so
 *  the failure forensics point at the exact row to remove or flatten. */
function stringifyForStore(m: CoreMessage): string {
    try {
        return JSON.stringify(m);
    } catch (err) {
        if (err instanceof RangeError) {
            throw new RangeError(`message ${m.id}: nesting too deep for JSON serialization (engine call-stack overflow) — remove or flatten this message to unblock the unified store`);
        }
        throw err;
    }
}

/** A persisted turn-final reply row. Stored under the session's
 *  `metadata.handoffReply` (see src/server/handoff-response.ts) — OUTSIDE the
 *  messages table on purpose: the table's seq space is the ref-ledger
 *  substrate (persist.maybeRestampToLedger aligns live refs onto row seq+1,
 *  #4316), so non-view rows would desync every post-fold ref. metadata_json
 *  is persisted in both the legacy file and the unified DB (identical in
 *  both views ⇒ digest-equal), so the reply still lands durably in the DB —
 *  #6947 — without touching the view, the ledger, or any wire. */
export interface HandoffReplyStashRow {
    msgId: string;
    content: string;
    hash: string;
    identity: string;
    role: string;
    kind: string;
    media?: { hash: string; bytes: string }[];
    ts?: number;
}

/** Plan-ready representation of a core the store has never seen through a
 *  request — the turn-final handoff reply. Runs the EXACT serialization
 *  chain the planners use (serializeForStore → splitMediaContent →
 *  identityOfStoredContent), so the row's identity equals the one a client
 *  re-send of the same reply would derive — DB readers can dedup the stash
 *  against view rows by (msgId, identity) if they ever join. Exported so the
 *  host capture (handoff-response.ts) and this module cannot drift apart. */
export function planStoredMessageRow(m: CoreMessage): HandoffReplyStashRow {
    const raw = serializeForStore(m);
    ingestSerializations.count++;
    const parsed = JSON.parse(raw) as { role?: unknown; contentType?: unknown };
    const split = splitMediaContent(raw);
    return {
        msgId: m.id,
        content: split.content,
        hash: split.hash,
        identity: identityOfStoredContent(split.content),
        role: typeof parsed.role === "string" ? parsed.role : "assistant",
        kind: typeof parsed.contentType === "string" ? parsed.contentType : "message",
        ...(split.media.length > 0 ? { media: split.media } : {}),
        ...(typeof m.ts === "number" ? { ts: m.ts } : {}),
    };
}

/** Position-independent ingest dedupe identity of a CoreMessage (#4390/#8206).
 *  Matches the `messages.identity` column written by planIngest without
 *  touching ingestSerializations instrumentation. */
export function coreMessageIdentity(m: CoreMessage): string {
    const raw = serializeForStore(m);
    const split = splitMediaContent(raw);
    return identityOfStoredContent(split.content);
}

/** Builds rows + pointer sequences. Pure: no database touched, so tests can
 *  assert the mapping itself. seq assignment: first-seen over the ordered
 *  union (pluginSnapshot first — frozen raw prefix — then fresh tail ids). */
export function planIngest(session: LegacySessionLike): IngestPlan {
    const byRawRef = session.state.messageRefs.byRaw;

    // Pass 1: ordered union of identities (msg_id + content hash).
    // #3133: no cross-save memo — the wire entry points replace the message
    // array with freshly parsed objects on every request, so an object-
    // identity WeakMap never hits on the production save path. The cost cut
    // lives in planIngestDelta + the sessions.last_ingested_seq watermark.
    const log: LogEntry[] = [];
    const seqByIdentity = new Map<string, number>();
    const intern = (m: CoreMessage): number => {
        const raw = serializeForStore(m);
        ingestSerializations.count++;
        const parsed = JSON.parse(raw) as { role: string; contentType?: string };
        const split = splitMediaContent(raw);
        const entry = { msgId: m.id, content: split.content, hash: split.hash, role: parsed.role, kind: parsed.contentType ?? "message", media: split.media };
        // #4390: the cross-save JOIN key is the POSITION-INDEPENDENT identity
        // (stored-bytes serialization minus id/wireIndex). content_hash stays
        // the byte-faithful CAS key; only the join moves to identity.
        const identity = identityOfStoredContent(entry.content);
        const key = `${m.id}\u0000${identity}`;
        const existing = seqByIdentity.get(key);
        if (existing !== undefined) return existing;
        const seq = log.length;
        seqByIdentity.set(key, seq);
        log.push({ seq, msgId: m.id, content: entry.content, hash: entry.hash, identity, role: entry.role, kind: entry.kind, ref: byRawRef[m.id] ?? null, ...(entry.media.length > 0 ? { media: entry.media } : {}), ...(typeof m.ts === "number" ? { ts: m.ts } : {}) });
        return seq;
    };
    // #3301: import payload first — its rows must sit below the snapshot/tail
    // seqs so the stored log reads oldest-evidence-first.
    if (session.decompositionLog && session.decompositionLog.length > 0) session.decompositionLog.forEach(intern);
    const pluginSnapshotSeqs = session.pluginSnapshot ? session.pluginSnapshot.map(intern) : null;
    const tailSeqs = session.lastMessages ? session.lastMessages.map(intern) : null;

    return finishPlan(session, byRawRef, log, pluginSnapshotSeqs, tailSeqs);
}

/** #3133 fast-path planner: build the ingest plan for a session whose
 *  stored tail is a VERIFIED trusted prefix — the sessions row's watermark
 *  names the absolute seq backing the LAST tail message at save time, and
 *  `trustedTailSeqs` is that save's persisted tailSeqs (same transaction
 *  wrote both, so they cannot disagree). Soundness of skipping rows 0..L-1:
 *  every one of them was part of the tail that set the watermark (rows
 *  written by that save), and the probe pins slot L-1 to row `watermark`
 *  with nothing above it — so this save only has to append tail[L..] at
 *  watermark+1, watermark+2, … Only messages PAST the trusted prefix pay
 *  stringify+hash; given the same log, finishPlan() emits every row family
 *  byte-identical to planIngest's. The store-state equivalence holds under
 *  a strict-append precondition (#4182): no message in tail[L..] may
 *  carry an ALREADY-STORED identity (msg_id + content_hash). The planner
 *  cannot see stored prefix identities — that is the point of skipping
 *  them — so a resent/replayed message (#3661-class: content-derived ids
 *  mean a resend IS the same identity) is appended as a fresh placeholder
 *  slot, and the RAW PLAN diverges from planIngest, which dedups it onto
 *  its existing seq via seqByIdentity. That divergence is by design,
 *  neutralized at the store layer: UnifiedStore.ingestSession's delta
 *  branch probes every new message's identity against the messages table
 *  inside its transaction (the strictly-append guard behind
 *  UNIQUE(session_id, msg_id, content_hash), SQLite + MySQL) and refuses
 *  the whole plan on any hit; the caller then runs the exact full path,
 *  whose dedup makes the COMMITTED store state equal to a pure full
 *  ingest's anyway. Cost of a violation: one refused delta attempt + one
 *  redundant full write — never wrong rows.
 *
 *  A second, intra-plan facet of the #4182 divergence stays open: two NEW
 *  byte-identical messages inside the same tail share ONE content-derived
 *  identity, so both pass the stored-identity probe above; the UNIQUE
 *  constraint then silently skips the second insert, leaving its tailSeqs
 *  slot pointing at nothing — the read view drops that entry for one save
 *  cycle. The next save self-heals: the boundary probe finds no row at the
 *  new watermark, refuses the delta, and the exact full path re-dedups.
 *  Bounded and unusual-input-only; closing it (an intra-plan seen-set in
 *  the store guard) changes fallback behavior and is a separate decision.
 *
 *  Returns null (→ full ingest) when: a pluginSnapshot is present (its
 *  entries may dedup against the trusted prefix and renumber the log),
 *  the tail is absent or not longer than the trusted prefix (shrunk /
 *  rewound / folded-in-place), or the boundary identity disagrees with the
 *  tail slot at L-1 (edited/deleted/re-minted history). Interior edits
 *  BELOW the boundary are the watermark design's accepted trade-off — they
 *  never mis-attribute, only leave stale rows, and the sampled verify
 *  digest is the backstop. Exception (#3919): the HEAD slot (index 0) is
 *  additionally probed via `head` (id-only, zero serialization cost — core
 *  ids are content-derived, so a rewrite changes the id) so prefix rewrites
 *  fail the delta immediately instead of riding it for ≤ VERIFY_EVERY_
 *  INGESTS saves; deeper same-id byte drift below the boundary stays the
 *  sampled backstop's job. */
export function planIngestDelta(
    session: LegacySessionLike,
    watermark: number,
    trustedTailSeqs: number[],
    boundary: { msgId: string; contentHash: string },
    hasRawTail: boolean,
    head?: { msgId: string } | null,
    snapshotTrust?: SnapshotTrust | null,
): IngestPlan | null {
    // A retained/forked session persists its full raw snapshot on
    // every save, which used to force the O(history) full path forever (the
    // DSH 10k-message sessions: ~22k serializations + 4–40 s of blocked event
    // loop per save). When the stored snapshot pointers are a verified prefix
    // of the live snapshot (same probes as the tail: boundary bytes + head id),
    // only the appended snapshot entries are planned; the store resolves each
    // one in-transaction or refuses (→ exact full path).
    const snap = session.pluginSnapshot;
    const hasSnap = snap !== undefined && snap.length > 0;
    if (hasSnap && !snapshotTrustHolds(snap, snapshotTrust)) return null;
    // #3301: an import payload would be skipped as "trusted prefix" here — force
    // the full path so its rows actually land.
    if (session.decompositionLog && session.decompositionLog.length > 0) return null;
    const tail = session.lastMessages;
    const trustedLen = trustedTailSeqs.length;
    if (
        !tail ||
        trustedLen === 0 ||
        !Number.isSafeInteger(watermark) ||
        watermark < 0 ||
        // An equal-length tail is a VALID empty delta, but ONLY on the raw
        // lineage: a caller passing the envelope's bounded folded RE-RENDER
        // (no rawTail — e.g. the stale-convergence record(disk) path) may
        // present the SAME identities in a DIFFERENT order (#2960 ⑤: the
        // table holds the raw tail; the envelope re-renders it folded), and
        // the boundary probe can match while the served view would stay on
        // the raw ordering instead of the envelope render the disk record
        // promised. Envelope renders must fall through to the full ingest,
        // which rebuilds tailSeqs in the envelope's order.
        (tail.length === trustedLen && !hasRawTail) ||
        tail.length < trustedLen ||
        trustedTailSeqs[trustedLen - 1] !== watermark
    ) {
        return null;
    }
    // Boundary probe, content side: ONE serialization+hash of the tail slot
    // at the trusted prefix's end. Identities are content-derived and
    // unique within one conversion pass, so a match proves this tail slot
    // IS the message the watermark was set from.
    const probe = serializeForStore(tail[trustedLen - 1]);
    ingestSerializations.count++;
    // #3762: the stored boundary hash covers the MEDIA-SPLIT serialization;
    // split the probe the same way so image messages verify identically.
    if (tail[trustedLen - 1].id !== boundary.msgId || splitMediaContent(probe).hash !== boundary.contentHash) return null;
    // #3919 head probe: the positional assumption covers the whole trusted
    // prefix, but historically only its LAST slot was vouched for — a
    // rewrite of an older message below the boundary rode the delta until
    // the sampled verify cleared the watermark ≤ VERIFY_EVERY_INGESTS saves
    // later (in full mode those stale bytes could even be served from the
    // index). Id-only compare: core ids are content-derived, so a rewrite
    // changes the id at zero serialization cost per save; mismatch fails
    // soft to the exact full path. Deeper same-id byte drift below the
    // boundary stays the sampled backstop's job (trade-off unchanged).
    if (head !== undefined && head !== null && trustedLen > 1 && tail[0].id !== head.msgId) return null;
    const byRawRef = session.state.messageRefs.byRaw;
    const log: LogEntry[] = [];
    const appended: number[] = [];
    for (let i = trustedLen; i < tail.length; i++) {
        const m = tail[i];
        const raw = serializeForStore(m);
        ingestSerializations.count++;
        const parsed = JSON.parse(raw) as { role: string; contentType?: string };
        const split = splitMediaContent(raw);
        // Placeholder seqs under the aligned assumption (no rows above the
        // watermark); ingestSession renumbers from max(seq)+1 inside the
        // transaction when a fold left rows above the trusted tip.
        const seq = watermark + 1 + log.length;
        appended.push(seq);
        log.push({
            seq,
            msgId: m.id,
            content: split.content,
            hash: split.hash,
            identity: identityOfStoredContent(split.content),
            role: parsed.role,
            kind: parsed.contentType ?? "message",
            ref: byRawRef[m.id] ?? null,
            ...(split.media.length > 0 ? { media: split.media } : {}),
            ...(typeof m.ts === "number" ? { ts: m.ts } : {}),
        });
    }
    // planIngest's snapshot ternary replicated on the ORIGINAL value: an
    // array (even empty, as fork receipts carry) maps to [], null stays
    // null — loadLegacyView distinguishes the two, so they must not collapse.
    const sp = hasSnap ? snapshotPointersFor(snap, snapshotTrust!, log) : null;
    // tailSeqs stay ABSOLUTE (the trusted prefix's seqs are the stored ones,
    // holes included — folding removes log positions from the middle); the
    // delta path skips remapPlanToAbsolute by construction.
    const tailSeqs = [...trustedTailSeqs, ...appended];
    const plan = finishPlan(session, byRawRef, log, sp ? sp.pluginSnapshotSeqs : session.pluginSnapshot ? [] : null, tailSeqs);
    if (sp) plan.snapshotDelta = sp.snapshotDelta;
    return plan;
}

type SnapshotEntries = NonNullable<LegacySessionLike["pluginSnapshot"]>;

/** The stored snapshot pointer prefix still describes the live
 *  snapshot — the same two probes as the tail (boundary bytes, head id). */
function snapshotTrustHolds(snap: SnapshotEntries, t: SnapshotTrust | null | undefined): t is SnapshotTrust {
    const n = t?.trustedSeqs.length ?? 0;
    if (!t || n === 0 || snap.length < n) return false;
    const probe = serializeForStore(snap[n - 1]);
    ingestSerializations.count++;
    if (snap[n - 1].id !== t.boundary.msgId || splitMediaContent(probe).hash !== t.boundary.contentHash) return false;
    return n === 1 || snap[0].id === t.headMsgId;
}

/** Snapshot pointers for a trusted prefix plus the appended
 *  entries — a row of this plan's log (its placeholder seq, which the store
 *  maps to the absolute seq in-txn) or an already stored row (-1 + identity
 *  lookup in-txn). Key = msg_id + content identity, the same key planIngest's
 *  union dedups on; the FIRST log row with a key is the one the insert keeps. */
function snapshotPointersFor(
    snap: SnapshotEntries,
    t: SnapshotTrust,
    log: LogEntry[],
): { pluginSnapshotSeqs: number[]; snapshotDelta: NonNullable<IngestSessionInput["snapshotDelta"]> } {
    const placeholderByKey = new Map<string, number>();
    for (const e of log) {
        const k = `${e.msgId}\u0000${e.identity}`;
        if (!placeholderByKey.has(k)) placeholderByKey.set(k, e.seq);
    }
    const lookups = new Map<number, { msgId: string; identity: string; contentHash: string }>();
    const pluginSnapshotSeqs = [...t.trustedSeqs];
    for (let i = pluginSnapshotSeqs.length; i < snap.length; i++) {
        const m = snap[i];
        const raw = serializeForStore(m);
        ingestSerializations.count++;
        const split = splitMediaContent(raw);
        const identity = identityOfStoredContent(split.content);
        const placeholder = placeholderByKey.get(`${m.id}\u0000${identity}`);
        if (placeholder !== undefined) {
            pluginSnapshotSeqs.push(placeholder);
        } else {
            lookups.set(pluginSnapshotSeqs.length, { msgId: m.id, identity, contentHash: split.hash });
            pluginSnapshotSeqs.push(-1);
        }
    }
    return { pluginSnapshotSeqs, snapshotDelta: { trustedSeqs: t.trustedSeqs, lookups } };
}

/** The stored snapshot-pointer trust a snapshot-bearing delta
 *  needs — the persisted pluginSnapshotSeqs, the row identity at its last
 *  slot (bytes) and the msg_id at its first slot (head probe). */
export interface SnapshotTrust {
    trustedSeqs: number[];
    boundary: { msgId: string; contentHash: string };
    headMsgId: string | null;
}

/** Local diagnostic for the slow-ingest line: name the planIngestDelta gate
 *  that refused. Runs only on the fallback path (one extra serialization). */
export function explainDeltaMiss(
    session: LegacySessionLike,
    trustedLen: number,
    boundary: { msgId: string; contentHash: string },
    head: { msgId: string } | undefined,
    hasRawTail: boolean,
    snapshotTrust: SnapshotTrust | null,
): string {
    const snap = session.pluginSnapshot;
    if (snap && snap.length > 0) {
        const n = snapshotTrust ? snapshotTrust.trustedSeqs.length : 0;
        if (!snapshotTrust || n === 0) return "snap-no-trust";
        if (snap.length < n) return `snap-shrank ${snap.length}<${n}`;
        if (snap[n - 1].id !== snapshotTrust.boundary.msgId) return `snap-boundary-id (snap ${snap.length}/${n}, now at ${snap.findIndex((m) => m.id === snapshotTrust.boundary.msgId)})`;
        if (splitMediaContent(serializeForStore(snap[n - 1])).hash !== snapshotTrust.boundary.contentHash) return `snap-boundary-bytes (snap ${snap.length}/${n})`;
        if (n > 1 && snap[0].id !== snapshotTrust.headMsgId) return "snap-head-id";
    }
    if (session.decompositionLog && session.decompositionLog.length > 0) return "decomposition-log";
    const tail = session.lastMessages;
    if (!tail) return "no-tail";
    if (tail.length < trustedLen) return `tail-shrank ${tail.length}<${trustedLen}`;
    if (tail.length === trustedLen && !hasRawTail) return `equal-len-folded ${trustedLen}`;
    if (tail[trustedLen - 1].id !== boundary.msgId) return `boundary-id (tail ${tail.length}/${trustedLen}, now at ${tail.findIndex((m) => m.id === boundary.msgId)})`;
    if (splitMediaContent(serializeForStore(tail[trustedLen - 1])).hash !== boundary.contentHash) return `boundary-bytes (tail ${tail.length}/${trustedLen})`;
    if (head && trustedLen > 1 && tail[0].id !== head.msgId) return `head-id (tail ${tail.length}/${trustedLen}, now at ${tail.findIndex((m) => m.id === head.msgId)})`;
    return `other (tail ${tail.length}/${trustedLen})`;
}

/** #7474 window re-anchor planner: the pf-window lane persists only the
 *  tail window (~56 rows), so planIngestDelta's strict-append assumption
 *  (the tail EXTENDS the trusted prefix) is structurally false — equal /
 *  sliding / shrinking windows refuse at the gate, and the full ingest
 *  pays O(all session rows) per HIT turn to re-derive what one indexed
 *  point lookup per window row can answer (idx_messages_identity):
 *  existing rows keep their seq, new rows continue after max(seq). Every
 *  window row is identity-probed inside the transaction — no positional
 *  assumption rides below the window (the same trust model the full path
 *  gives window plans; the sampled digest stays the backstop). Any doubt
 *  (all rows new, a tombstone, changed bytes at a stable identity) refuses
 *  to the exact full path. */
export function planIngestReanchor(session: LegacySessionLike, snapshotTrust?: SnapshotTrust | null): IngestPlan | null {
    // A snapshot-bearing session re-anchors only under the same
    // snapshot-pointer trust as the delta (its folded saves used to pay the
    // O(history) full path on every turn).
    const snap = session.pluginSnapshot;
    const hasSnap = snap !== undefined && snap.length > 0;
    if (hasSnap && !snapshotTrustHolds(snap, snapshotTrust)) return null;
    // #3301: import payloads need the full path (sweep + lowest-seq rows).
    if (session.decompositionLog && session.decompositionLog.length > 0) return null;
    const tail = session.lastMessages;
    if (!tail || tail.length === 0) return null;
    const byRawRef = session.state.messageRefs.byRaw;
    const log: LogEntry[] = [];
    for (let i = 0; i < tail.length; i++) {
        const m = tail[i];
        const raw = serializeForStore(m);
        ingestSerializations.count++;
        const parsed = JSON.parse(raw) as { role: string; contentType?: string };
        const split = splitMediaContent(raw);
        // Placeholder seqs in WINDOW ORDER (1..n); the transaction resolves
        // each to its absolute seq (existing row's seq or max(seq)+k) and
        // remaps tailSeqs + block bounds through the same map.
        log.push({
            seq: i + 1,
            msgId: m.id,
            content: split.content,
            hash: split.hash,
            identity: identityOfStoredContent(split.content),
            role: parsed.role,
            kind: parsed.contentType ?? "message",
            ref: byRawRef[m.id] ?? null,
            ...(split.media.length > 0 ? { media: split.media } : {}),
            ...(typeof m.ts === "number" ? { ts: m.ts } : {}),
        });
    }
    const sp = hasSnap ? snapshotPointersFor(snap, snapshotTrust!, log) : null;
    const plan = finishPlan(session, byRawRef, log, sp ? sp.pluginSnapshotSeqs : session.pluginSnapshot ? [] : null, log.map((e) => e.seq));
    if (sp) plan.snapshotDelta = sp.snapshotDelta;
    plan.reanchor = true;
    return plan;
}

/** Shared plan tail (everything except the messages log): given the same
 *  log + session, byte-identical output for both planners — the watermark
 *  fast path must not change what a full ingest would write. (#4182: the
 *  duplicate-identity case feeds this function DIFFERENT logs by design;
 *  see planIngestDelta's strict-append precondition.) */
function finishPlan(
    session: LegacySessionLike,
    byRawRef: Record<string, string>,
    log: LogEntry[],
    pluginSnapshotSeqs: number[] | null,
    tailSeqs: number[] | null,
): IngestPlan {
    // Ref ledger: verbatim, ordered by the persisted map's key order.
    // Ghost ids (dead refs) have rows here and nowhere else — by design.
    const refs: RefRow[] = Object.entries(byRawRef).map(([rawId, ref], ord) => ({
        ord,
        rawId,
        ref,
        refNum: refToIndex(ref),
    }));

    const messages: MessageRow[] = log.map((e) => ({
        seq: e.seq,
        msgId: e.msgId,
        ref: e.ref,
        refNum: e.ref === null ? null : refToIndex(e.ref),
        role: e.role,
        kind: e.kind,
        content: e.content,
        contentHash: e.hash,
        identity: e.identity,
        ...(e.media && e.media.length > 0 ? { media: e.media } : {}),
        ...(typeof e.ts === "number" ? { ts: e.ts } : {}),
    }));

    // #4316 layer 3: the ledger positions of a block's covered messages —
    // min/max seq over the rows its coverage resolves to. Ghost ids (no row
    // in this plan's log) are skipped; a block whose coverage resolves to no
    // row keeps the -1/-1 "unknown bounds" shape (pre-layer-3
    // rows stored 0/0 placeholders; both are simply "no interval evidence"). These bounds are the durable interval form of coverage:
    // independent of message ids, so byte churn can never invalidate them.
    const seqById = new Map<string, number>();
    for (const e of log) if (!seqById.has(e.msgId)) seqById.set(e.msgId, e.seq);

    const completedViews = completeBlockContents(session.blockContents, session.state.blocks);
    const blocks: BlockRow[] = session.state.blocks.map((b, ord) => {
        const views = completedViews.get(b.blockId);
        const full = views?.full ?? { text: b.summary, count: 0 };
        const one = views?.one ?? null;
        const summaryJson = JSON.stringify(full);
        const oneJson = one === null ? null : JSON.stringify(one);
        const covered = { effectiveMessageIds: b.effectiveMessageIds, directMessageIds: b.directMessageIds };
        let startSeq = -1;
        let endSeq = -1;
        for (const id of b.effectiveMessageIds) {
            const s = seqById.get(id);
            if (s === undefined) continue;
            if (startSeq === -1 || s < startSeq) startSeq = s;
            if (s > endSeq) endSeq = s;
        }
        // #7439 follow-up (C6): the kernel's OWN attested coverage bounds,
        // carried on their native 1-based display space (CoreMessage.ledgerSeq
        // / refs #4316 L3). The transcript resolution above lives in 0-based
        // table space and is what eg-off keeps; egress-on sessions bind from
        // these (see the per-block rule in ingestSession) — without it the
        // flow-folded ids are already D'd from the view at save time and the
        // bound would resolve to the honest no-claim sentinel.
        const proven = typeof b.startSeq === "number" && typeof b.endSeq === "number" && b.startSeq >= 1 && b.endSeq >= b.startSeq
            ? { provenStartSeq: b.startSeq, provenEndSeq: b.endSeq }
            : {};
        return {
            blockId: b.blockId,
            ord,
            startSeq,
            endSeq,
            ...proven,
            startRef: b.startRef !== undefined ? refToIndex(b.startRef) : null,
            endRef: b.endRef !== undefined ? refToIndex(b.endRef) : null,
            tier: b.tier,
            summary: summaryJson,
            one: oneJson,
            // #5744: carry the digests so ingestSession can compare against the
            // stored row BEFORE any CAS op (putContent with a precomputed hash
            // recomputes nothing — same bytes, same utf8, same sha256).
            summaryHash: sha256Hex(summaryJson),
            oneHash: oneJson === null ? null : sha256Hex(oneJson),
            supersedesBlockId: null,
            active: b.active,
            createdAt: b.createdAt,
            coveredHash: sha256Hex(JSON.stringify(covered)),
            payloadJson: JSON.stringify(b),
        };
    });

    // #4216/#4242: the orphan journal — blockContents entries whose block is
    // gone from state.blocks (#2695 reap keeps the contents for decompress).
    // Rides every plan; the store merges it into sessions.orphans_json in the
    // same transaction as the rest of the session. This is what makes the
    // reap shape REPRESENTABLE, so record() no longer skips the ingest (the
    // freeze in #4216: sessions stuck at hours-old rows).
    const knownBlockIds = new Set(session.state.blocks.map((b) => b.blockId));
    const orphanEntries: Record<string, { one: unknown; full: unknown }> = {};
    for (const [blockId, view] of session.blockContents) {
        if (!knownBlockIds.has(blockId)) orphanEntries[blockId] = { one: view.one, full: view.full };
    }
    const orphansJson = Object.keys(orphanEntries).length > 0 ? JSON.stringify(orphanEntries) : null;

    const deadRefs = (session.state.deadRefs ?? []).map((ref, ord) => ({
        ord,
        ref,
        refNum: refToIndex(ref) ?? Number.MAX_SAFE_INTEGER,
        recordedAt: session.lastSeen,
    }));

    const ccrEntries: CcrEntryRow[] = session.contentStore
        ? Object.entries(session.contentStore.byRef).map(([key, value], ord): CcrEntryRow => {
              const content = JSON.stringify(value);
              // #6785 step 6: the orig half — the kernel invariant
              // (content-store.ts storeOriginal) pins byHash[entry.hash]
              // as the original text behind each entry; the slim column
              // keeps no bytes, so the CAS row must carry them.
              const entry = value as { hash?: unknown } | null;
              const origKey = entry !== null && typeof entry === "object" && typeof entry.hash === "string" ? entry.hash : null;
              if (origKey === null) {
                  // Hashless/null entry (fork-receipt stubs): no original
                  // exists, so the row is complete as-is — "" keeps it
                  // slim-hydratable (null would mark the WHOLE store
                  // file-lane-authoritative and drop the orphan byHash half).
                  return { ord, key, content, contentHash: sha256Hex(content), origContent: "", origHash: sha256Hex("") };
              }
              const stored = session.contentStore!.byHash[origKey];
              // A missing byHash entry (bytes absent from memory/sidecar)
              // must land as null, not "": "" would look like a legitimate
              // empty original and the slim store would reconstruct an
              // empty original instead of degrading to the file lane
              // (getCcrEntries null contract, store.ts).
              const orig = stored === undefined ? null : stored;
              return { ord, key, content, contentHash: sha256Hex(content), origContent: orig, origHash: orig === null ? null : sha256Hex(orig) };
          })
        : [];

    // #7577 D4: egress-on sessions do not persist tsStamps/tokenSnapshot/
    // lastPassIds in the kstate column: tsStamps is derived on load from the
    // egress view (the I rows carry the kernel raw msgid + first-observed
    // wall-clock ts), tokenSnapshot is recomputed by the kernel's render
    // pass, and lastPassIds self-heals after the first compress pass.
    // Excluding them keeps the column bounded (<2KB residual sidecar).
    const egressOn = session.metadata["egressAuthority"] === true;
    const KSTATE_TRIM_FIELDS = new Set(["tsStamps", "tokenSnapshot", "lastPassIds"]);
    // #7658 PR-B: the write-side half of the kstate retirement. When an
    // egress-on session DOES get a unified write (the arm point, or the first
    // legacy ingest after the plane rolls back with a stale in-memory state),
    // the column carries ONLY the bounded residual — the same field set the
    // block-ledger sidecar carries. Everything else (blocks, messageRefs,
    // tsStamps, tokenSnapshot, lastPassIds) is rebuildable from the op log at
    // load (rebuildEgressKstateOverlay); storing it would only grow the
    // column and create a second, stale authority.
    // NOTE: an armed egress-on session's unified legs are frozen anyway
    // (egressProjectionFrozen) — this gate covers the arm-point and
    // rollback-window writes.
    // KDD #25 (owner ruling 2026-11-26): folded into egressPlane — ONE
    // switch; the former egressKstateRetireWrites gate was removed.
    const retireWrites = egressOn;
    const KSTATE_RESIDUAL_SET = new Set<string>(KSTATE_RESIDUAL_FIELDS);
    const kstateRaw: Record<string, unknown> = {};
    for (const field of MERGE_STATE_FIELDS) {
        if (TABLE_OWNED_FIELDS.has(field)) continue;
        if (egressOn && KSTATE_TRIM_FIELDS.has(field)) continue;
        if (retireWrites && !KSTATE_RESIDUAL_SET.has(field)) continue;
        const v = (session.state as Record<string, unknown>)[field];
        if (v !== undefined) kstateRaw[field] = v;
    }
    // #6785 step 8: the kstate slim split — bounded fields stay in the
    // column (order preserved), unbounded record/array fields ride one row
    // each in state_fields (see splitKstate).
    const { column: kstateColumn, rows: stateFields } = splitKstate(MERGE_STATE_FIELDS, kstateRaw);

    const sessionRow: SessionRow = {
        sessionId: session.id,
        // #4390: fork lineage into the unified row — the envelope's
        // metadata.derivedFromSessionId (written by handle.ts at fork time)
        // used to be the ONLY carrier; envelope loss orphaned the family.
        parentSessionId: typeof session.metadata.derivedFromSessionId === "string" && session.metadata.derivedFromSessionId.length > 0
            ? session.metadata.derivedFromSessionId
            : null,
        forkPointSeq: null,
        protocol: typeof session.meta.protocol === "string" ? session.meta.protocol : null,
        label: typeof session.meta.label === "string" ? session.meta.label : null,
        title: typeof session.meta.title === "string" ? session.meta.title : null,
        hostTitle: typeof session.meta.hostTitle === "string" ? session.meta.hostTitle : null,
        // #2960: identity columns — the agent namespace that owns the
        // conversation and the upstream origin the JSON shard was written
        // under. Descriptive here; R2.1 promotes them into the row key.
        namespace: typeof session.metadata.pluginAgent === "string" && session.metadata.pluginAgent
            ? session.metadata.pluginAgent
            : "proxy",
        origin: typeof session.meta.upstreamOrigin === "string" ? session.meta.upstreamOrigin : null,
        status: "active",
        createdAt: session.createdAt,
        updatedAt: session.lastSeen,
        orphansJson,
        nextBlockId: session.state.nextBlockId,
        nextRunId: session.state.nextRunId,
        metaJson: JSON.stringify(session.meta),
        statsJson: JSON.stringify(session.stats),
        metadataJson: JSON.stringify(session.metadata),
        kstateJson: JSON.stringify(kstateColumn),
        tailJson: JSON.stringify({ pluginSnapshotSeqs, tailSeqs, tailFolded: session.lastMessagesFolded === true }),
        // #6785 step 6: slim envelope — the column keeps key→hash only; the
        // original bytes live in the CAS behind ccr_entries and are re-fetched
        // on read (byte-identical by construction).
        ccrJson: session.contentStore ? JSON.stringify(slimCcrEnvelope(session.contentStore)) : null,
    };

    return { session: sessionRow, messages, blocks, deadRefs, refs, ccrEntries, stateFields, pluginSnapshotSeqs, tailSeqs };
}

/** Rebuilds the legacy load view from unified rows alone. */
/** Digest/enrichment symmetry (#2960 R2.2): sessions MAY carry state.blocks
 *  entries with no blockContents map slot (hand-built records, web seeds —
 *  real compression always populates both). planIngest synthesizes a view for
 *  such blocks ({text: block.summary, count: 0}, one: null) so the index can
 *  replay every block row; the replay side (loadLegacyView) then shows MORE
 *  than the sparse original and the shadow digest would false-alarm. The
 *  expect leg must apply the same completion — single source, both legs. */
export function completeBlockContents(
    views: Map<string, { one: BlockView | null; full: BlockView }>,
    blocks: ReadonlyArray<{ blockId: string; summary?: string | undefined }>,
): Map<string, { one: BlockView | null; full: BlockView }> {
    if (blocks.length === 0 || (views.size >= blocks.length && blocks.every((b) => views.has(b.blockId)))) return views;
    const out = new Map(views);
    for (const b of blocks) {
        if (!out.has(b.blockId)) out.set(b.blockId, { one: null, full: (b.summary === undefined ? { count: 0 } : { text: b.summary, count: 0 }) as BlockView });
    }
    return out;
}

interface LegacyViewRows {
    session: {
        sessionId: string;
        createdAt: number;
        updatedAt: number;
        nextBlockId: number;
        nextRunId: number;
        metaJson: string;
        statsJson: string;
        metadataJson: string;
        kstateJson: string;
        tailJson: string;
        ccrJson: string | null;
        orphansJson?: string | null;
    };
    messages: { seq: number; msgId: string; ref: string | null; content: string }[];
    blocks: { blockId: string; summary: string; one: string | null; payloadJson: string }[];
    deadRefs: { ord: number; ref: string }[];
    refs: { ord: number; rawId: string; ref: string }[];
}

interface LegacyView {
    id: string;
    createdAt: number;
    lastSeen: number;
    meta: Record<string, unknown>;
    stats: Record<string, unknown>;
    metadata: Record<string, unknown>;
    state: Record<string, unknown>;
    blockContents: Map<string, { one: BlockView | null; full: BlockView }>;
    lastMessages?: CoreMessage[];
    lastMessagesFolded?: boolean;
    pluginSnapshot?: CoreMessage[];
    contentStore?: LegacySessionLike["contentStore"];
    /** #4390: tail/pluginSnapshot pointers whose backing row is missing. */
    tailGaps?: number;
}

type BlockContents = LegacyView["blockContents"];

/** Shared by full-view and resident-field reads; each page is released after parsing. */
export function appendBlockContents(contents: BlockContents, rows: Pick<LegacyViewRows["blocks"][number], "blockId" | "summary" | "one">[]): void {
    for (const b of rows) {
        contents.set(b.blockId, {
            one: b.one === null ? null : (JSON.parse(b.one) as BlockView),
            full: JSON.parse(b.summary) as BlockView,
        });
    }
}

export function mergeOrphanBlockContents(contents: BlockContents, orphansJson: string | null | undefined): void {
    // Reaped originals survive without resurrecting their state.blocks rows.
    if (orphansJson !== null && orphansJson !== undefined && orphansJson !== "") {
        try {
            const orphans = JSON.parse(orphansJson) as Record<string, { one: BlockView | null; full: BlockView }>;
            for (const [blockId, view] of Object.entries(orphans)) {
                if (!contents.has(blockId)) contents.set(blockId, view);
            }
        } catch {
            // corrupt journal → skip; the JSON envelope still carries the text
        }
    }
}

/** Incremental cold-load assembly keeps raw CAS strings to one page at a time. */
export class LegacyViewBuilder {
    readonly messageSeqs: number[];
    private readonly tail: {
        pluginSnapshotSeqs: number[] | null;
        tailSeqs: number[] | null;
        tailFolded: boolean;
    };
    private readonly state: Record<string, unknown> = {};
    private readonly blocks: unknown[] = [];
    private readonly blockContents: BlockContents = new Map();
    private readonly messagesBySeq = new Map<number, CoreMessage>();
    private ccrRows: readonly CcrLedgerRow[] = [];
    private orphanViews?: Record<string, { one: unknown; full: unknown }>;
    private stateFieldsRows: Record<string, string> | null = null;
    /** The kstate column as stored — needed by applyStateFieldsRows to
     *  tell an older build's default from a value written after the rows
     *  (#7574 rollback). */
    private columnKstate: Record<string, unknown> = {};

    constructor(
        private readonly session: LegacyViewRows["session"],
        refs: LegacyViewRows["refs"],
        deadRefs: LegacyViewRows["deadRefs"],
    ) {
        const kstate = JSON.parse(session.kstateJson) as Record<string, unknown>;
        this.columnKstate = kstate;
        this.tail = JSON.parse(session.tailJson);
        this.messageSeqs = [...new Set([...(this.tail.tailSeqs ?? []), ...(this.tail.pluginSnapshotSeqs ?? [])])];

        // messageRefs rebuilt from the ref ledger verbatim: ord preserves the
        // persisted map's key order (digest-sensitive), and ghost ids survive
        // even though no message row backs them (#2362 Kernel Contract).
        const byRaw: Record<string, string> = {};
        const byRef: Record<string, string> = {};
        for (const r of refs) {
            byRaw[r.rawId] = r.ref;
            // "BLOCKED" is a byRaw-only token: the in-memory map keeps the
            // inverse projection strictly mNNNNN→rawId. Admitting it into byRef
            // mints a key the persisted state never had (#2671 soak: sub-agent
            // sessions with protected messages drifted on every save).
            if (r.ref !== "BLOCKED" && byRef[r.ref] === undefined) byRef[r.ref] = r.rawId;
        }

        const state = this.state;
        for (const field of MERGE_STATE_FIELDS) {
            switch (field) {
                case "blocks":
                    state.blocks = this.blocks;
                    break;
                case "messageRefs":
                    state.messageRefs = { byRaw, byRef };
                    break;
                case "deadRefs":
                    state.deadRefs = deadRefs.length > 0 ? deadRefs.map((d) => d.ref) : undefined;
                    break;
                case "nextBlockId":
                    state.nextBlockId = session.nextBlockId;
                    break;
                case "nextRunId":
                    state.nextRunId = session.nextRunId;
                    break;
                default:
                    // #6785 step 8: row-backed fields ride state_fields and
                    // are overlaid at finish() (addStateFields); the legacy
                    // column (pre-upgrade rows) still carries them, so the
                    // column value is the base either way.
                    if (kstate[field] !== undefined) state[field] = kstate[field];
                    break;
            }
        }
    }

    /** #6785 step 8: the unbounded CompressionState field rows (state_fields
     *  table). Call AFTER constructing, BEFORE finish(); rows overlay the
     *  column values (legacy sessions have no rows → column serves). */
    addStateFields(fields: Record<string, string>): void {
        this.stateFieldsRows = fields;
    }

    /** #6785 step 8: apply the row-backed state fields OVER the column
     *  values (rows win; corrupt row → column value, if any, stays).
     *  #7574 (rollback): a build that predates the rows does not know the
     *  nine fields moved out of the column — it loads a session WITHOUT
     *  them and writes the column back. When this build returns, a column
     *  that carries one of the fields means "written by the older build
     *  after the rows": a NON-EMPTY column value is newer than the row
     *  (something was added while the older build ran) and stays; an EMPTY
     *  one (the older build's default) gives way to the row, which still
     *  holds the value from before. Every row used to win unconditionally,
     *  so a rule or a token-snapshot entry added while the older build ran
     *  silently vanished on the next load. */
    private applyStateFieldsRows(): void {
        if (this.stateFieldsRows === null) return;
        for (const [field, valueJson] of Object.entries(this.stateFieldsRows)) {
            let value: unknown;
            try {
                value = JSON.parse(valueJson);
            } catch { continue; /* corrupt row → column value (if any) stays */ }
            const column = this.columnKstate[field];
            if (column !== undefined && !isEmptyStateValue(column)) continue;
            this.state[field] = value;
        }
    }

    addBlocks(rows: LegacyViewRows["blocks"]): void {
        for (const b of rows) this.blocks.push(JSON.parse(b.payloadJson));
        appendBlockContents(this.blockContents, rows);
    }

    addMessages(rows: LegacyViewRows["messages"]): void {
        for (const m of rows) this.messagesBySeq.set(m.seq, JSON.parse(m.content) as CoreMessage);
    }

    /** #6785 step 6: the ccr_entries ledger (CAS content) that backs a slim
     *  ccr_json envelope — finish() hydrates the store from these rows. */
    addCcrEntries(rows: readonly CcrLedgerRow[]): void {
        this.ccrRows = rows;
    }

    /** #6785 step 7: the merged orphan journal (orphan_blocks table ∪
     *  legacy column, pre-merged by the caller). finish() merges these into
     *  blockContents INSTEAD of sessions.orphans_json once provided.
     *  undefined = not provided (callers without table access fall back to
     *  the column). */
    addOrphanViews(views: Record<string, { one: unknown; full: unknown }>): void {
        this.orphanViews = views;
    }

    finish(): LegacyView {
        const s = this.session;
        const tail = this.tail;
        this.applyStateFieldsRows();
        // #6785 step 7: the table-backed journal (addOrphanViews) wins over
        // the legacy orphans_json column; no views fed ⇒ column fallback.
        if (this.orphanViews !== undefined) {
            if (Object.keys(this.orphanViews).length > 0) mergeOrphanBlockContents(this.blockContents, JSON.stringify(this.orphanViews));
        } else {
            mergeOrphanBlockContents(this.blockContents, s.orphansJson);
        }
        // #4390: a tail pointer whose row is gone used to be silently filtered
        // out — the view shrank with no trace. Count the gaps so callers can
        // warn (persist logs them); the surviving members still load.
        let tailGaps = 0;
        const resolveSeqs = (seqs: number[]): CoreMessage[] => {
            const out: CoreMessage[] = [];
            for (const seq of seqs) {
                const m = this.messagesBySeq.get(seq);
                if (m === undefined) tailGaps++;
                else out.push(m);
            }
            return out;
        };
        const lastMessages = tail.tailSeqs ? resolveSeqs(tail.tailSeqs) : undefined;
        const pluginSnapshot = tail.pluginSnapshotSeqs ? resolveSeqs(tail.pluginSnapshotSeqs) : undefined;

        const out: LegacyView = {
            id: s.sessionId,
            createdAt: s.createdAt,
            lastSeen: s.updatedAt,
            tailGaps,
            meta: JSON.parse(s.metaJson),
            stats: JSON.parse(s.statsJson),
            metadata: JSON.parse(s.metadataJson),
            state: this.state,
            blockContents: this.blockContents,
            lastMessages,
            lastMessagesFolded: tail.tailFolded,
        };
        if (pluginSnapshot) out.pluginSnapshot = pluginSnapshot;
        out.contentStore = resolveCcrContentStore(s.ccrJson, this.ccrRows, s.sessionId);
        return out;
    }
}

/**
 * #6785 step 6: the ONE definition of "what does a sessions.ccr_json column
 * mean" — shared by the builder (finish), the verifier header and
 * loadLegacyView, so the slim/full/legacy degradation rule cannot drift
 * between legs. Slim envelope → hydrate from the CAS-backed ledger; a slim
 * row whose ledger is empty or still carries legacy NULL-orig rows is an
 * inconsistency: no store (the file lane still has it), never a partial one.
 * Full (pre-step-6) envelopes parse verbatim. Corrupt JSON → undefined.
 *
 * #7574: no longer a SILENT degradation. The one way this shape arises in
 * practice is a rollback: an older build (everything before the unified
 * storage) parses the slim column as if it were the old full envelope, so
 * its save rewrites the ledger rows to the bare `{ hash }` stubs it saw and
 * drops the link to the original text. Those texts cannot be linked back —
 * the session loads without its content store and the log says why (the
 * nine row-backed state fields DO come back, see applyStateFieldsRows).
 */
export function resolveCcrContentStore(
    ccrJson: string | null,
    ccrRows: readonly CcrLedgerRow[],
    sessionId = "?",
): LegacyView["contentStore"] {
    if (ccrJson === null) return undefined;
    try {
        const head = JSON.parse(ccrJson) as { ccrSlim?: number };
        if (head.ccrSlim === 1) {
            const store = hydrateSlimCcrStore(JSON.parse(ccrJson) as Parameters<typeof hydrateSlimCcrStore>[0], ccrRows);
            if (store === null && ccrRows.length > 0) {
                const linkDropped = ccrRows.some((r) => r.origContent === null);
                loggerLog("warn", `[storage] session=${sessionId}: the content store could not be rebuilt from its ${ccrRows.length} ledger row(s) (${linkDropped
                    ? "the rows carry no original text — this is what an older build leaves behind after it saved this session; those tool-output and file-read texts cannot be restored"
                    : "a body the content table no longer has, or a key the ledger no longer lists"}) — the session is loaded without it`);
            }
            return store ?? undefined;
        }
        return JSON.parse(ccrJson) as LegacyView["contentStore"];
    } catch {
        return undefined;
    }
}

/** Compatibility wrapper for callers that already hold all rows. */
export function loadLegacyView(rows: LegacyViewRows, ccrRows?: readonly CcrLedgerRow[], stateFieldsRows?: Record<string, string> | null, orphanViews?: Record<string, { one: unknown; full: unknown }>): LegacyView {
    const builder = new LegacyViewBuilder(rows.session, rows.refs, rows.deadRefs);
    builder.addBlocks(rows.blocks);
    builder.addMessages(rows.messages);
    if (ccrRows) builder.addCcrEntries(ccrRows);
    if (stateFieldsRows) builder.addStateFields(stateFieldsRows);
    if (orphanViews !== undefined) builder.addOrphanViews(orphanViews);
    return builder.finish();
}
