/**
 * Egress op-log recording — segment 3 of the op-log outbound view (proposal
 * discussions/7398, revised self-contained-bytes design discussions/7439
 * ruling 1, #6785 perf work). Each turn diffs the outbound conversation view
 * against the previous turn's and appends the sparse op batch to the dual
 * tables. Outbound bytes are served from the log only behind the serve key
 * (segment 4b). Gated by rollout key `egressPlane` (default 0 = no recording
 * at all).
 *
 * SELF-CONTAINED BYTES (ruling 7439-1): each view row carries the message's
 * FINAL core JSON string directly (the system row carries the system text).
 * No hash references, no fingerprint fields, no content table — the content
 * identity of a row is the byte string itself (the diff keys on msgid and
 * compares bytes directly), so the op-log replays and serves with nothing
 * but the two egress tables.
 *
 * Identity contract (KDD#11/KDD#17): a view row's msgid is the message's
 * kernel-space id — host msgid in pinned 2×2 lanes (the pin restamps ids
 * position-for-position), content-hash mint otherwise (kernel mints are
 * never re-issued). Ephemeral rows (nudge, sysNotes) are EXCLUDED: they are
 * by-design transient (KDD#7 prefix-cache-anchor) and would churn +I/-D
 * every nudge cycle with no serving value; the leading system block IS a
 * row under the constant msgid "egress-system" (its byte stability is what
 * the cache anchor relies on, and a system change shows up as a +U on that
 * row — content identity is bytes, position/identity is the msgid).
 *
 * NUMBERING (2026-11-28 owner ruling, proposal discussions/7903 — replaces
 * the 2026-11-25 renumber): the row's `rid` IS the message number — dense
 * per session, one-shot, issued at I from the flow's MAX(rid) frontier
 * (diffEgressView allocates it). The model sees "m" + rid, derived at
 * render time (egress-block) and never stored. The old dual number
 * (kernel refs-ledger citation num + dense fallback, re-citable by a fold)
 * is GONE — it allowed a fold to re-cite a retired number onto a row that
 * collided with a live row's number, corrupting the whole log (the
 * 2026-11-28 incident). The kernel's refs ledger is rebuilt FROM the flow
 * (rebuildEgressKstateOverlay), so every consumer lines up on the rid by
 * construction. The first record pass of a session whose log is empty is
 * the ARM-TIME BACKFILL: it sees the whole conversation and I's every
 * pre-existing message with a fresh number, so the op log becomes the
 * complete history with no separate migration (a log that lost rows
 * re-I's whatever the diff sees missing — the same mechanism self-heals a
 * corrupted/truncated log).
 *
 * SERVER-OWNED LOG (2026-11-29 owner ruling — id-envelope rewrite, h_
 * incident): the egress view is a log THE SERVER OWNS, fed by two sources:
 * (1) the ingest turn — the conversation it is about to send, whose row
 * ids are RECONCILED against the ledger by bytes (reconcileEgressIdentity;
 * the client only sends its stable branch-id list — it never derives or
 * proves anything); (2) the turn end — the server's OWN response
 * (ownResponse), recorded under a server-minted temp id and ADOPTED to the
 * client's real id on the next ingest (a U carrying the new msgid — the
 * rid, and therefore the tag, never moves). Stamped sessions (a session
 * whose ledger carries a client-native id) NEVER fall back to content-hash
 * ids: a stamped session that arrives without ids its ledger cannot match
 * is rejected (400) under strict policy — the silent h_ fallback is the
 * churn source (unstable key → D+I → re-rid → re-tag → byte drift).
 */

import { diffEgressView, EgressStateCorruptError, EGRESS_SYSTEM_MSGID, isPlaceholderMsgid, rawTextOf, type EgressOp, type EgressViewRow } from "./egress-state.js";
import { buildEgressBlockSnapshots, diffBlockSet, serializeKstateResidual, type EgressBlockLedgerInput, type EgressBlockOp, type EgressBlockSnapshot } from "./egress-block.js";
import { log as loggerLog } from "../logger.js";
import { elementOfCore } from "../msgid-pin.js";

/** #6785 ruling 7439-5: a pinned (server-authoritative) session whose op-log
 * has NO healthy point must FAIL the turn — never run on client bytes, never
 * degrade to legacy. Thrown by the egress-authority seam and rethrown into
 * the server funnel by the lane catch (like FoundationRejectError) so the
 * generic "kernel transform failed, forwarding unchanged" path — which
 * would forward the client's own bytes — can never swallow it. */
export class EgressAuthorityRejectError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EgressAuthorityRejectError";
    }
}

/** Constant msgid of the system block row (no hash — identity is the
 * role, not the content; a system change is a +U carrying the new bytes).
 * Defined in egress-state.js (the replay validation names it); re-exported
 * here for the historical import path. */
export { EGRESS_SYSTEM_MSGID } from "./egress-state.js";

/** 2026-11-28 (owner ruling, discussions/7903): the refs-ledger citation
 * machinery is retired — the rid IS the message number (see the module
 * header's NUMBERING paragraph). Kept as an empty marker type only for the
 * import path; nothing reads it any more. */
interface EgressRefMap {
    byRaw?: Record<string, string>;
}

/** Minimal structural shape — accepts both BiliMessage (wire sidecar) and
 * bare kernel CoreMessage (the degraded-path originalMessages). Exported:
 * prepare-openai names the source array it hands to recordEgressTurn. */
export interface EgressSourceMsg {
    id: string;
    role: string;
    contentType?: unknown;
    text?: unknown;
    /** #7439 follow-up (C6): per-turn flow stamp (never recorded). */
    ledgerSeq?: number;
}

/** Build this turn's view rows: [system?] + one row per conversation
 * message. Deterministic over (ids, roles, texts): same inputs → same rows
 * (byte-equal), which is what makes the next diff sparse. `tokens` is a
 * chars/4 estimate (it only needs to be stable while the content is
 * unchanged); `bytes` is the FINAL core JSON of the message — the same
 * bytes the serve path rebuilds from. 2026-11-28 (discussions/7903): the
 * rows carry NO number field — the rid (= the message number, the
 * model-visible "m" + rid tag) is allocated by diffEgressView from the
 * flow's frontier; there is no refs-ledger stamping any more. */
export function buildEgressViewRows(
    conversation: readonly EgressSourceMsg[],
    systemText: string | undefined,
): EgressViewRow[] {
    const rows: EgressViewRow[] = [];
    if (systemText !== undefined && systemText.length > 0) {
        rows.push({
            msgid: EGRESS_SYSTEM_MSGID,
            tokens: Math.max(1, Math.ceil(systemText.length / 4)),
            type: "system",
            role: "system",
            bytes: systemText,
            rawText: systemText,
        });
    }
    for (const m of conversation) {
        const text = typeof m.text === "string" ? m.text : "";
        // #7439 follow-up (C6): the kernel-visible core may carry a flow
        // stamp (ledgerSeq — egress-on sequence authority). The RECORDED
        // bytes are the lane-neutral canonical core: strip the stamp so a
        // stamped round-trip never rewrites the row's bytes (a one-shot
        // whole-flow U drift). The stamp is per-process, per-turn state —
        // re-derived from the flow on every request; the identity hash
        // already ignores it (identity.ts strips ledgerSeq).
        const record = m.ledgerSeq === undefined ? m : Object.assign({}, m, { ledgerSeq: undefined });
        delete (record as { ledgerSeq?: number }).ledgerSeq;
        // Path A (discussions/7836): the STORED msgid is the element id — the
        // client-facing identity, one per message — not the per-core #pN id.
        // The kernel core KEEPS its #pN id (compression/CCR need per-core
        // uniqueness); this coarsens the op-log msgid so storage aligns with
        // the protocol (the client resends element ids) and shares one msgid
        // across a message's parts. The shared msgid is safe because
        // addressing is by rid and the diff is occurrence-aware (#7849/#7851).
        // 2026-11-28: no num/ref stamping — every part row gets its own rid
        // (its own message number) exactly like the head part.
        // 2026-11-29 (owner ruling — "clearly flagged p1 p2"): the wire id is
        // stored EXPLICITLY in the part_id column when it differs from the
        // element id (no implicit parsing of the bytes). The kernel looks its
        // ref map up by the wire id; the cold-load overlay keys BOTH the
        // element and the part id, or a part-suffixed message re-mints its
        // number on every restart (every restart became a byte-changing U).
        // rawText (id-envelope rewrite): the TAG-NORMALIZED pairing key —
        // the raw content text reconciliation aligns rows by. The recorded
        // bytes differ from turn to turn only in the rendered tag (m+rid /
        // tokens / first-seen time); rawText-equality is the restart-proof
        // pairing, bytes-equality the steady-state one.
        const elementId = elementOfCore(m.id).element;
        rows.push({
            msgid: elementId,
            ...(m.id !== elementId ? { partId: m.id } : {}),
            tokens: Math.max(1, Math.ceil(text.length / 4)),
            type: m.id.startsWith("acp_summary") ? "acp_summary" : m.role === "tool" ? "tool" : "text",
            role: m.role,
            bytes: JSON.stringify(record),
            rawText: text,
        });
    }
    return rows;
}

/** 2026-11-29 (id-envelope rewrite, P1/P3): reconcile this turn's ids
 * against the ledger BEFORE the upstream call — the decision the lane
 * acts on (reject 400 under strict policy, loud fallback under the
 * escape hatch). Pure over its inputs:
 *
 * - `stamped` = the ledger already carries a client-NATIVE id somewhere in
 *   the live view (the flow is append-only, so a session stamped once
 *   stays stamped; the caller may OR in a persisted latch for folded-away
 *   natives). A stamped session whose ids the ledger cannot match this
 *   turn is a P1 violation: `stamped-session-without-ids`.
 * - `identity-anomaly`: a NEXT row whose raw content is UNIQUE in both
 *   views (exactly one occurrence each side — ambiguity is never an
 *   anomaly) matches a prev row that carries a NATIVE msgid DIFFERENT
 *   from the next row's. The client re-minted the id of a message the
 *   server already owns — a guessed/stale id list. (Placeholder prev rows
 *   are NOT anomalies: they adopt by design — the diff's swap pass.)
 * - `newCount`: next rows that enter the log fresh (I ops) — the ids the
 *   client's branch list must have covered.
 */
export interface ReconcileIdentityInput {
    prev: readonly EgressViewRow[];
    conversation: readonly EgressSourceMsg[];
    systemText: string | undefined;
    /** The client's branch-id list (P2: collected + sent, never proven). */
    branchIds?: string[];
    /** The client sent usable ids this turn (body biliMsgIds, the pf-tail-ids
     *  header, or the branch-ids header). A stamped session that arrives
     *  WITHOUT any of them is the stamped-session-without-ids violation —
     *  exactly the incident (the client's resolver dropped the list and the
     *  ledger silently re-stamped h_ every turn). */
    clientSentIds: boolean;
}

export interface ReconcileIdentityResult {
    stamped: boolean;
    /** Set → the lane must reject (strict) or loudly fall back (escape). */
    reject?: "stamped-session-without-ids" | "identity-anomaly";
    newCount: number;
}

export function reconcileEgressIdentity(args: ReconcileIdentityInput): ReconcileIdentityResult {
    const { prev, conversation, systemText, branchIds, clientSentIds } = args;
    const next = buildEgressViewRows(conversation, systemText);
    const ledgerNative = prev.some(
        (r) => r.msgid !== EGRESS_SYSTEM_MSGID && !isPlaceholderMsgid(r.msgid),
    );
    // An EMPTY ledger is never stamped: turn 1 issues ids fresh — the pin may
    // legitimately not have matched yet (nothing to match), and the h_ rows it
    // leaves get adopt-swapped to native on the next byte match. Rejecting
    // turn 1 of every new client would make the strict policy useless.
    const stamped = prev.length > 0 && (ledgerNative || branchIds !== undefined);
    let reject: ReconcileIdentityResult["reject"];
    if (stamped && !clientSentIds && branchIds === undefined) {
        // P1: a stamped session that arrives WITHOUT ANY ids. The silent h_
        // fallback is the incident (unstable key → D+I → re-rid → re-tag →
        // byte drift → the permanent U storm).
        reject = "stamped-session-without-ids";
    } else {
        // identity-anomaly scan: 1:1 raw matches only (ambiguity is never
        // an anomaly — the diff's monotonic pairing owns ambiguous raws).
        // A next row arriving as a PLACEHOLDER while the ledger owns the
        // same raw under a native id is NOT an anomaly — it is the client's
        // positional ids missing for one turn (the incident shape); the
        // diff's INHERIT rule keeps the ledger's identity. Only a next row
        // that CLAIMS a different NATIVE id for the same raw is the fault.
        const rawCount = (rows: readonly EgressViewRow[]): Map<string, number> => {
            const c = new Map<string, number>();
            for (const r of rows) {
                if (r.msgid === EGRESS_SYSTEM_MSGID) continue;
                const raw = rawTextOf(r);
                if (raw.length === 0) continue;
                c.set(raw, (c.get(raw) ?? 0) + 1);
            }
            return c;
        };
        const prevRaw = rawCount(prev);
        const nextRaw = rawCount(next);
        outer: for (const r of next) {
            if (r.msgid === EGRESS_SYSTEM_MSGID) continue;
            if (isPlaceholderMsgid(r.msgid)) continue; // placeholder arrival: INHERIT territory
            const raw = rawTextOf(r);
            if (raw.length === 0) continue;
            if ((prevRaw.get(raw) ?? 0) !== 1 || (nextRaw.get(raw) ?? 0) !== 1) continue;
            const match = prev.find((q) => q.msgid !== EGRESS_SYSTEM_MSGID && rawTextOf(q) === raw);
            if (match !== undefined && match.msgid !== r.msgid && !isPlaceholderMsgid(match.msgid)) {
                reject = "identity-anomaly";
                break outer;
            }
        }
    }
    // newCount: next rows that enter fresh (no prev row with the same
    // msgid at or before... occurrence-wise: count by surplus occurrences).
    let newCount = 0;
    {
        const prevOcc = new Map<string, number>();
        for (const r of prev) prevOcc.set(r.msgid, (prevOcc.get(r.msgid) ?? 0) + 1);
        const nextOcc = new Map<string, number>();
        for (const r of next) {
            if (r.msgid === EGRESS_SYSTEM_MSGID) continue;
            const n = (nextOcc.get(r.msgid) ?? 0) + 1;
            nextOcc.set(r.msgid, n);
            if (n > (prevOcc.get(r.msgid) ?? 0)) newCount++;
        }
    }
    return { stamped, ...(reject !== undefined ? { reject } : {}), newCount };
}

/** The storage seam (UnifiedStore today; keeps the recorder testable). */
export interface EgressOpLogStore {
    /** Record one turn: guarded, validated, appended, applied to the
     *  materialized live view — in ONE transaction (see egressAppendTurn).
     *  Throws EgressConcurrentWriteError when the log moved past `baseSeq`
     *  (nothing written) and EgressStateCorruptError when the log or the
     *  batch does not replay. Returns the stamped view the tables now hold. */
    egressAppendTurn(sessionId: string, ops: EgressOp[], baseSeq: number, nowMs: number): EgressViewRow[];
    egressStateView(sessionId: string): EgressViewRow[];
    /** Rollback reconstruction at any op_seq (full history from 0 — there
     *  is no base row). */
    egressStateViewAt(sessionId: string, opSeq: number): EgressViewRow[];
    /** Highest op_seq in the flow (0 = no rows). */
    egressStateMaxSeq(sessionId: string): number;
    /** 2026-11-27 (row ids): highest rid issued in the flow (0 = none) —
     *  the allocator a turn's diff continues from. Optional: a shim without
     *  rid support diffs from 0 (a single-writer test store). */
    egressStateMaxRid?(sessionId: string): number;
    /** 7773 walk-back: one O(n) pass over the flow's FULL history returning
     *  the newest healthy NON-EMPTY prefix (seq + view), or null when no
     *  non-empty healthy prefix exists (corruption reaching the floor).
     *  The flow is append-only — there is no base row to anchor to, so the
     *  walk has no fixed distance bound. */
    egressFlowWalkBack(sessionId: string): { seq: number; view: EgressViewRow[] } | null;
    /** Renumber (2026-11-25): the client's raw system (A) from the latest
     *  system row's sysIn (null = not egress-recorded / no A). Optional:
     *  shims without it keep the legacy ext read. */
    egressSystemInput?(sessionId: string): string | null;
    /** Recovery (ruling 7439-5): delete rows past `opSeq` in BOTH tables —
     *  rows beyond a corrupt point are unusable by definition (no replay can
     *  ever include them), so recovery = flow back to the last healthy point.
     *  Append-only covers HEALTHY history only. Returns rows removed. */
    egressStateTruncateAfter(sessionId: string, opSeq: number): number;
    /** #7664 (PR-A): the block-lifecycle ledger (dual-clock tables). Optional
     *  — a store without block tables (test shims) skips ledgering entirely;
     *  the production UnifiedStore implements both. */
    egressBlockView?(sessionId: string): Map<string, EgressBlockSnapshot>;
    egressBlockAppendOps?(sessionId: string, ops: EgressBlockOp[], kstateJson: string | null, nowMs: number): number[];
    /** KDD #25 (discussions/7735): the minimal identity row for an
     *  egress-on session — landed from the egress seam on every armed turn
     *  (idempotent upsert; self-heals a deleted row on the next turn).
     *  Optional: test shims without it keep running; the production
     *  UnifiedStore implements it (identity row + arm-turn l1 cleanup in
     *  one transaction). */
    ensureEgressIdentity?(input: EgressIdentityInput): void;
}

/** Input to EgressOpLogStore.ensureEgressIdentity — the column mapping the
 *  lane seam derives from the live Session (mirrors the ingest session-row
 *  mapping in src/storage/ingest.ts:627-655 — the two must not drift). */
export interface EgressIdentityInput {
    sessionId: string;
    /** parent_session_id: the point-fork origin (metadata.derivedFromSessionId); null otherwise. fork_point_seq is never written here (fork path only). */
    parentSessionId: string | null;
    protocol: string | null;
    label: string | null;
    title: string | null;
    hostTitle: string | null;
    /** namespace: the plugin agent (metadata.pluginAgent), 'proxy' otherwise. */
    namespace: string;
    origin: string | null;
    createdAt: number;
    updatedAt: number;
    /** meta_json: the typed identity fields (protocol/label/title/hostTitle/origin + pack fields). */
    metaJson: string;
    /** metadata_json: the sanitized identity keys (see EGRESS_IDENTITY_METADATA_KEYS) — never the full runtime bag. */
    metadataJson: string;
}

/** The only metadata keys the identity row's metadata_json carries. The
 *  rest of the runtime bag is recomputed per request (effectiveConfig,
 *  cacheLedger, outputBudgetHighWater, publicSnapshot*) or is conversation
 *  content that lives in the op log — most notably the #6947 turn-final
 *  reply stashes handoffReply/handoffResponse, each capped at
 *  HANDOFF_REPLY_MAX_BYTES (1.5 MB): those must never land in the identity
 *  row (KDD #25; owner ruling 2026-11-26: the sessions table holds identity
 *  only). */
export const EGRESS_IDENTITY_METADATA_KEYS: readonly string[] = [
    "egressAuthority",
    "pluginAgent",
    "derivedFromSessionId",
    "egressFlowUnreadable",
    "lastModel",
];

/** Reduce a live session metadata bag to the identity-row whitelist:
 *  egressAuthority is always true; whitelisted keys pass through when
 *  defined; everything else is dropped. */
export function sanitizeEgressIdentityMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { egressAuthority: true };
    for (const k of EGRESS_IDENTITY_METADATA_KEYS) {
        if (k === "egressAuthority") continue;
        const v = metadata[k];
        if (v !== undefined) out[k] = v;
    }
    return out;
}

/** Record this turn's outbound conversation view as sparse ops. `prev` is
 * this turn's starting point — the previous turn's view when present,
 * otherwise a one-shot hydrate from the tables (owner ruling 7439-3: the
 * tables are the only state; there is no long-lived in-memory view cache).
 * The append, the in-place apply to the materialized live view (7773 —
 * there is no compaction step: the flow keeps every row forever) and the
 * guard against a log that moved since `baseSeq` was read are ONE
 * transaction (egressAppendTurn). Any EgressStateCorruptError /
 * EgressConcurrentWriteError propagates — the caller handles it per the
 * degrade ladder (no fuzzy fallback, KDD discipline).
 *
 * Returns the STAMPED view — the replay of the log as the tables now hold
 * it, whose rows carry their rids (2026-11-28: the rids ARE the message
 * numbers — the model-visible tag is "m" + rid, derived at render time;
 * nothing numbers a message anywhere else). The client-built `next` is
 * diff input only. `baseSeq` belongs with a caller-supplied `prev` (the
 * op_seq that view was read at); without it the guard is off
 * (single-writer callers). */
export function recordEgressTurn(args: {
    store: EgressOpLogStore;
    sessionId: string;
    prev: EgressViewRow[] | undefined;
    /** op_seq `prev` was read at (enables the moved-log guard). */
    baseSeq?: number;
    conversation: readonly EgressSourceMsg[];
    systemText: string | undefined;
    nowMs: number;
    refMap?: EgressRefMap;
    /** 2026-11-29 (id-envelope rewrite, P2): the client's collected branch-id
     * list (x-bili-branch-ids, no proof). Threads into diffEgressView's
     * assignment pass: unmatched fresh rows that the pin left as h_ take
     * the branch's fresh ids in order — the incident shape (one dropped
     * wire element → every later fresh row h_) can no longer churn. */
    branchIds?: readonly string[];
    /** 2026-11-29 (id-envelope rewrite, P4): the server's OWN response for
     * this turn — recorded UNDER A SERVER-MINTED TEMP ID (the caller mints
     * one from the flow's op_seq, e.g. `temp_<opSeq>`), appended to the
     * view as the turn's last row. The client never sees the temp id: on
     * the NEXT ingest its conversation carries the response under the
     * client's real (native) id, and the diff's adopt pass swaps the row's
     * identity in place (U with swapFrom — the rid, and therefore the
     * m+rid tag, never moves). Without this the ledger lags the live
     * conversation by one turn and every post-restart renumber class is
     * back on the table. `raw` is the model-visible response TEXT (no tag,
     * no sidecar fields — it becomes the row's rawText pairing key); empty
     * raw (a tool-calls-only response) records NOTHING (the client's own
     * ids cover those cores on ingest; nothing to adopt). */
    ownResponse?: { raw: string; tempId: string } | null;
    /** #7664 (PR-A): when present (the egress-on latch is set), the
     *  in-memory kernel block set is diffed into the block ledger AFTER the
     *  flow append — the unified-leg recorder's twin, which egress-on
     *  sessions never run (their unified ingest is frozen). */
    blockLedger?: EgressBlockLedgerInput;
}): EgressViewRow[] {
    const { store, sessionId, conversation, systemText, nowMs } = args;
    let prev = args.prev;
    let baseSeq = args.baseSeq;
    if (prev === undefined) {
        // Cursor first, view second: a writer landing in between makes the
        // guard refuse this turn instead of stacking ops on a moved log.
        baseSeq = store.egressStateMaxSeq(sessionId);
        prev = store.egressStateView(sessionId);
    }
    const next = buildEgressViewRows(conversation, systemText);
    if (args.ownResponse && args.ownResponse.raw.length > 0) {
        // P4 turn-end record: the server appends its own response as the
        // view's last row under the temp mint (the diff sees it as a
        // plain fresh I — nothing else references the temp id).
        next.push({
            msgid: args.ownResponse.tempId,
            tokens: Math.max(1, Math.ceil(args.ownResponse.raw.length / 4)),
            type: "text",
            role: "assistant",
            bytes: JSON.stringify({ id: args.ownResponse.tempId, role: "assistant", text: args.ownResponse.raw }),
            rawText: args.ownResponse.raw,
        });
    }
    // ridHighWater: row ids (2026-11-28: = message numbers) continue from
    // the flow's MAX(rid) — ids never reuse, a retired row's rid stays
    // spent forever, and an I takes a FRESH number above every number ever
    // issued — the old cited-number collision class is impossible.
    const ops = diffEgressView(prev, next, args.branchIds, store.egressStateMaxRid?.(sessionId) ?? 0);
    let stamped: EgressViewRow[];
    if (ops.length === 0) {
        stamped = prev;
    } else {
        // #7577 D3: stamp the first-observed wall clock on each I row BEFORE the
        // append — writeOps persists op.ts into the I row's payload. A msgid is
        // inserted exactly once (kernel ids are one-shot), so the I row IS the
        // message's birth: ts is fixed at first observation and spine rows inherit
        // it through the replay. This is what lets tsStamps be derived from a
        // flow replay (keyed by the I row's msgid = the kernel raw id) instead of
        // persisted as a kstate map.
        for (const op of ops) if (op.type === "I" && op.ts === undefined) op.ts = nowMs;
        // Renumber (2026-11-25): the system row carries the client's raw
        // system (A) alongside the assembled outbound (A+B, its `bytes`) —
        // the incremental lane's sticky input stops living in the
        // inc:system ext column for egress-on sessions.
        if (systemText) for (const op of ops) if ((op.type === "I" || op.type === "U") && op.msgid === EGRESS_SYSTEM_MSGID) op.sysIn = systemText;
        stamped = store.egressAppendTurn(sessionId, ops, baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs);
    }
    if (args.blockLedger) ledgerEgressBlocks(store, sessionId, args.blockLedger, stamped, nowMs);
    return stamped;
}

/** #7664 (PR-A): the egress-on twin of the unified-leg block recorder
 *  (store.ts ingest, gate `metadata.egressAuthority`). Runs AFTER the flow
 *  append (or on a zero-op turn — a block created out-of-band, e.g. by the
 *  /tool compress endpoint, is picked up on the next successful pass). The
 *  block tables number themselves (dual clocks) and their flow watermark is
 *  read inside their own write transaction, so a row landed after a zero-op
 *  turn points at the flow's current high water — consistent. Best-effort:
 *  a failure must NOT fail the turn (the flow already advanced); it warns
 *  and the next turn re-diffs from the stored state replica (the ledger
 *  self-heals one turn late — same discipline as the message log's
 *  corrupt-point self-heal). */
function ledgerEgressBlocks(
    store: EgressOpLogStore,
    sessionId: string,
    ledger: EgressBlockLedgerInput,
    view: EgressViewRow[],
    nowMs: number,
): void {
    if (typeof store.egressBlockView !== "function" || typeof store.egressBlockAppendOps !== "function") return;
    try {
        const current = buildEgressBlockSnapshots(ledger, view);
        const prev = store.egressBlockView(sessionId);
        const ops = diffBlockSet(prev, current);
        if (ops.length === 0) return;
        store.egressBlockAppendOps(sessionId, ops, serializeKstateResidual(ledger.state), nowMs);
    } catch (err) {
        loggerLog(
            "warn",
            `[storage] egress session=${sessionId}: block ledger not recorded this turn (self-heals next turn): ${String(err)}`,
        );
    }
}


/** Ruling 7439-5 degrade ladder — hydrate the flow's CURRENT point; when
 * the log cannot replay (a corrupt row), WALK BACK (7773: one O(n) pass
 * over the flow's FULL history — it is append-only, there is no base row to
 * anchor to, so there is no fixed distance bound) to the NEWEST healthy
 * op_seq and TRUNCATE past it: rows beyond a corrupt point are unusable by
 * definition (no replay can ever include them), so recovery means flowing
 * back to the last healthy point in the tables themselves — never to the
 * client's bytes. Returns null = no healthy NON-EMPTY point: a session that
 * HAS rows but none that replay is whole-flow-unreadable, and the caller
 * hard-fails the turn instead of falling back to client bytes (ruling
 * 7439-5). The only legitimate empty flow is a ROW-LESS session, which the
 * try path above returns as seq 0 / degraded=false (the turn-1 bootstrap).
 * The truncated count is observability for the warn log. */
export function recoverEgressBase(
    store: EgressOpLogStore,
    sessionId: string,
    options: { walk?: boolean } = {},
): { view: EgressViewRow[]; seq: number; degraded: boolean; truncated: number } | null {
    const maxSeq = store.egressStateMaxSeq(sessionId);
    let damage: string;
    try {
        const view = store.egressStateView(sessionId);
        return { view, seq: maxSeq, degraded: false, truncated: 0 };
    } catch (err) {
        // #7574: only a log that does not replay is corruption. Any other
        // failure (busy, locked, I/O) is rethrown and the rows stay as they
        // are — this ladder's next step DELETES rows, so it must never run
        // on a guess. It used to start on every error.
        if (!(err instanceof EgressStateCorruptError)) throw err;
        damage = err.reason;
    }
    // #7574: a session whose log is only a mirror (no authority) never
    // loses rows over it — no walk-back, no truncation. The turn is served
    // unrecorded until an operator resets the log (POST /__bili/egress/reset).
    if (options.walk === false) return null;
    // 7773: single-pass full-history walk-back. The flow is append-only, so
    // every healthy point is a prefix from 0; the first row that does not
    // apply delimits the newest healthy prefix (a prefix that includes a bad
    // row can never replay). A walk-back that itself reports the flow as
    // whole-unreadable is "no healthy point" (null → the caller hard-fails
    // the turn); any other failure still rethrows — the next step DELETES
    // rows, so it must never run on a guess.
    let healthy: { seq: number; view: EgressViewRow[] } | null;
    try {
        healthy = store.egressFlowWalkBack(sessionId);
    } catch (err) {
        if (!(err instanceof EgressStateCorruptError)) throw err;
        healthy = null;
    }
    if (healthy === null) return null;
    const truncated = store.egressStateTruncateAfter(sessionId, healthy.seq);
    loggerLog(
        "error",
        `[storage] egress session=${sessionId}: the outbound log did not replay (${damage}) — ${truncated} row(s) after op_seq ${healthy.seq} were removed and the session continues from op_seq ${healthy.seq} (${healthy.view.length} rows)`,
    );
    return { view: healthy.view, seq: healthy.seq, degraded: true, truncated };
}
