/**
 * Egress op-log recording — segment 3 of the op-log outbound view (proposal
 * discussions/7398, revised self-contained-bytes design discussions/7439
 * ruling 1, #6785 perf work). Each turn diffs the outbound conversation view
 * against the previous turn's and appends the sparse op batch to the dual
 * tables. Outbound bytes are served from the log only behind the serve key
 * (segment 4b). Gated by rollout key `egressPlane` (DEFAULT-ON since the
 * 2026-12-09 owner ruling — see knobs.ts egressPlaneGateOn).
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
 */

import { diffEgressView, upsertEgressRows, egressReplay, egressStructKeys, EgressStateCorruptError, EGRESS_SYSTEM_MSGID, EGRESS_H_ROOT_RE, EGRESS_R_ROOT_RE, EgressIdentityFaultError, EgressChainAnchorError, type EgressDirection, type EgressOp, type EgressViewRow } from "./egress-state.js";
import { buildEgressBlockSnapshots, diffBlockSet, serializeKstateResidual, EgressBlockCorruptError, type EgressBlockLedgerInput, type EgressBlockOp, type EgressBlockSnapshot } from "./egress-block.js";
import type { EgressFoldBlockWrite } from "./egress-fold.js";
import { log as loggerLog } from "../logger.js";
import { elementOfCore, renderCoreId } from "../msgid-pin.js";
import { FLOW_PLACEHOLDER_RE } from "acp-kernel/wire";
import { indexToRef, refToIndex } from "../../kernel/src/refs.js";
import { defaultCountTokens, thinkingTokenValue } from "../../kernel/src/tokenize.js";
import { acpTag, classifyType } from "../../kernel/src/render-refs.js";
import type { CoreMessage } from "../../kernel/src/types.js";
import { isDeepStrictEqual } from "node:util";

// #8908: fork children copy the parent's WHOLE flow (ruling 7439), so the
// parent tail past the fork point sits in the child's egress state. The normal
// per-row upsert emits NO D, so it cannot retire that tail; the child's FIRST
// turn must record as a re-anchor (diffEgressView force-retire) to drop it.
// The fork handler marks the child here; the record leg honours the mark only
// while the live egress_base_rid still equals the fork point (the first ack
// moves it on, so the mark is self-limiting and never deletes anything else).
// In-memory by design: a restart between fork and the child's first turn loses
// the mark — an accepted edge case (the child would then carry the tail, same
// as any un-reanchored round).
const forkReanchorPending = new Map<string, number>();

/** #8908: the fork handler calls this right after seeding the child's
 * egress_base_rid at the fork point, so the child's first record leg re-anchors
 * (force-retires the copied parent tail) instead of taking the no-D upsert. */
export function markForkReanchorPending(conversationId: string, forkPointRid: number): void {
    forkReanchorPending.set(conversationId, forkPointRid);
}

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

// #8098 (owner ruling 2026-12-02): the kernel content-hash id shape
// (EGRESS_H_ROOT_RE) and the 400-class EgressIdentityFaultError now live in
// egress-state.ts — the flow WRITE chokepoint throws them there (2026-12-09
// owner ruling: with the egress plane ON, ANY self-generated h_ id reaching
// an egress_flow write fails the whole request). Re-exported here so the
// existing importers (prepare-openai, egress-lane-io, tests) keep working.
export { EgressIdentityFaultError, EgressChainAnchorError } from "./egress-state.js";

/** #8098 (owner ruling 2026-12-02): 500-class fault — a ledger invariant the
 * record path must never produce (an update op on a non-system row; a ledger
 * row vanishing from the view without a fold or a reanchor). Firing means the
 * RECORD path itself regressed, or a client is deleting history it was told
 * to keep — fail the turn loudly (500) instead of silently corrupting the
 * ledger. */
export class EgressInvariantFaultError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EgressInvariantFaultError";
    }
}

// One warn per (session, element) for the D-gate's part-trim exemption
// (T1 review finding 9).
const EGRESS_PARTTRIM_LOGGED = new Set<string>();
// #8098: one warn per (session, element) for the D-gate's compress-exchange
// exemption — the kernel hides consumed compress calls once their fold
// materializes (hideConsumedCompressCalls, #3769); the call/receipt rows
// then D out of the recorded view. By design, not a deletion — but the
// exemption must stay visible (T1 review finding 9).
const EGRESS_COMPRESS_LOGGED = new Set<string>();
// #8098: one warn per (session, element) for the D-gate's summary-carrier
// exemption — carriers are the kernel's RENDERED projection of the block
// ledger (reserved msgid prefix, client-unforgeable); fold reconciliation
// re-derives the carrier set (a new fold supersedes/consolidates), so a
// retired carrier D's out of the view without its content ever leaving the
// ledger (flow is append-only, the block snapshot keeps the content).
const EGRESS_CARRIER_LOGGED = new Set<string>();
// #8439: one warn per (session, element) for the D-gate's hidden-compress-
// exchange RESIDUE exemption — when the kernel hides a consumed compress
// exchange (hideConsumedCompressCalls) the element's tool-call + receipt
// retire, but a SPLIT element's non-tool head (reasoning/text) survives as
// head-only residue (split→single is a structural shape change, so the diff
// re-mints it under a fresh rid). When that residue leaves the view later
// (#651 drops closed compress-turn reasoning; hosts trim volatile reasoning)
// it matches no exemption — the exchange it belonged to retired batches
// earlier. The exemption must stay visible (T1 review finding 9).
const EGRESS_RESIDUE_LOGGED = new Set<string>();
/** #8098: D-gate fault-path diagnostic log (one line per distinct deletion
 *  event; see the throw site in assertEgressOpsInvariants). */
const EGRESS_FAULT_DIAG_LOGGED = new Set<string>();

/** Parse a ledger row's bytes (normalized core JSON) — undefined on any
 *  parse failure (the row keeps its pre-#8098 behavior: no exemption). */
function egressRowCore(bytes: string): Record<string, unknown> | undefined {
    try {
        const o: unknown = JSON.parse(bytes);
        return typeof o === "object" && o !== null && !Array.isArray(o)
            ? (o as Record<string, unknown>)
            : undefined;
    } catch {
        return undefined;
    }
}

/** #4289/#4307/#4521: every compress tool-result the proxy mints starts
 *  with one of these — success ("[Compressed …") or the refused / errored /
 *  no-op family. No other tool or client content can carry this shape (the
 *  receipt is the proxy tool's own message), so the prefix IS the identity. */
const EGRESS_COMPRESS_RECEIPT_PREFIXES = [
    "[Compressed",
    "[Compression FAILED",
    "[Compression refused",
    "[Compression no-op",
] as const;

/** The compress-call half in any hosted dialect (#4289): the bare
 *  "compress" plus the MCP lanes' mcp__<server>__compress. Exported for the
 *  storage layer's flow probe (#8439) — the predicate must not drift. */
export function egressIsCompressCallName(toolName: unknown): boolean {
    return (
        typeof toolName === "string" &&
        (toolName === "compress" || /^mcp__[a-z0-9]+__compress$/i.test(toolName))
    );
}

/** Per-D-run scan of the compress exchange the kernel hid: the call
 *  element's msgid (its thinking/text part rows carry no toolName — only the
 *  tool-call part does, so the element's other rows are matched by msgid) +
 *  the call ids (to pair a receipt whose call row sits OUTSIDE the run —
 *  covered by the fold, not D'd here). */
function egressCompressExchangeOf(rows: readonly EgressViewRow[]): {
    callMsgids: Set<string>;
    callToolIds: Set<string>;
} {
    const callMsgids = new Set<string>();
    const callToolIds = new Set<string>();
    for (const r of rows) {
        const c = egressRowCore(r.bytes);
        if (!c) continue;
        if (c.contentType === "tool-call" && egressIsCompressCallName(c.toolName)) {
            callMsgids.add(r.msgid);
            if (typeof c.toolCallId === "string" && c.toolCallId) callToolIds.add(c.toolCallId);
        }
    }
    return { callMsgids, callToolIds };
}

/** True when the row is a hidden compress-exchange row: any row of the
 *  compress call element, or the receipt half (a receipt-prefix text, or a
 *  tool-result paired with a call id from the same run). */
function egressIsCompressExchangeRow(
    r: EgressViewRow,
    ex: { callMsgids: Set<string>; callToolIds: Set<string> },
): boolean {
    if (ex.callMsgids.has(r.msgid)) return true;
    const c = egressRowCore(r.bytes);
    if (!c || c.contentType !== "tool-result") return false;
    const text = c.text;
    if (typeof text === "string" && EGRESS_COMPRESS_RECEIPT_PREFIXES.some((p) => text.startsWith(p))) {
        return true;
    }
    return typeof c.toolCallId === "string" && ex.callToolIds.has(c.toolCallId);
}

/** #8098 (owner ruling 2026-12-02): the HARD ASSERTIONS on an armed turn's
 * op batch — every check runs BEFORE anything is written (the batch is
 * all-or-nothing; a fault throws and egressAppendTurn never runs):
 *
 *  U — retired as a CHECK here: recordEgressTurn's no-U drop (now
 *      unconditional after the #8767 freeze retirement) removes every
 *      non-system U before this gate runs, so there is nothing left to
 *      assert. The system row's U (the designed cache-anchor refresh) passes
 *      through untouched.
 *  D — a ledger row may vanish from the view ONLY under one of the eight
 *      designed shapes: (1) a fold covers its ELEMENT (any of the element's
 *      wire ids — the part-level #pN OR the bare msgid — sits in the
 *      in-memory kernel block set, active OR superseded this turn; the
 *      superseded block is still in the state on its supersede turn).
 *      Element granularity, not row granularity: the rendered carrier
 *      replaces the whole element, so a mid-element fold start retires the
 *      uncovered head/prefix parts too (#8152);
 *      (2) the turn is a reanchor (create = the client's fresh truth; the
 *      old rows retire by diff); (3) a FORK/BRANCH/TRUNCATE — the run
 *      reaches the end of the prev view (the client re-pointed the session
 *      at a branch point; everything after it retires as one suffix run,
 *      #7658 T2/T8); (4) a CLIENT-SIDE FOLD — the host folded its own state
 *      (pi compaction, src/plugin.ts:3714) and the new summary carrier is
 *      inserted exactly where the middle run retired (its I op's `after`
 *      points at the row just before the run, #7658 T5); (5) a COMPRESS
 *      EXCHANGE the kernel hid after its fold materialized
 *      (hideConsumedCompressCalls, #3769: the compress call message + its
 *      receipt D out uncovered by design — call element by msgid, receipt
 *      by the [Compressed / [Compression FAILED|refused|no-op prefixes
 *      #4289/#4307/#4521 or a toolCallId paired with the call in the same
 *      run; T3/T5 incidents, #8098); (6) a SUMMARY CARRIER row the kernel
 *      re-rendered away — the kernel renders block summaries as rows under
 *      its RESERVED msgid prefix (validateMsgIds rejects it, so a client
 *      can never mint or delete one); when fold reconciliation re-derives
 *      the carrier set (a new fold supersedes/consolidates), the retired
 *      carrier D's out of the view while its content stays in the ledger
 *      (flow is append-only, the block snapshot keeps it). The kernel's
 *      own invariant judge exempts carriers ("exempt carrier=N");
 *      (7) a RESIDUE of a compress exchange the kernel hid in an EARLIER
 *      batch (#8439: hideConsumedCompressCalls retired the call + receipt,
 *      but the element's non-tool head survived as head-only residue; when
 *      #651 or a client volatile-trim retires that head too, the exchange is
 *      NOT in this run, the element has no surviving siblings, and no fold
 *      block ever covered the caller — so (1)/(5) cannot fire. The element's
 *      OWN flow history proves it was a compress exchange (the store's
 *      egressCompressCallRecorded probe); a store without the probe keeps the
 *      pre-#8439 set and the residue faults loud, never silent). Content-
 *      derived h_
 *      rows are exempt too: they were recorded by a DEGRADED record-only
 *      turn (pin failure — the one sanctioned non-authority write) and
 *      retiring them when the host-id truth returns IS the designed
 *      convergence (without the exemption one bail turn would 500 forever:
 *      the h_ rows re-appear in prev every turn and can never re-enter the
 *      pinned view). Any other disappearance = a client deleting history it
 *      was told to keep → EgressInvariantFaultError (500).
 *  I — a content-derived h_ id entering a HOST-ID session is only an
 *      incident when it RE-MINTS an existing row: the h_ row's content
 *      deep-equals a prev row's content (modulo the id the kernel re-minted
 *      and the volatile sidecar) = the disconnect remint (#8098 incident 2)
 *      → EgressIdentityFaultError (400 → the client reanchors and the ledger
 *      keeps its host ids — the session is NOT re-based under hash ids).
 *      An h_ row with NO content twin in prev is a legitimate fold
 *      re-derivation (the fold changed the content — #7983 gate contract:
 *      "h_ rows appear ONLY where the fold compressed"). Pure h_ legacy
 *      sessions (no host id ever recorded) are exempt — the rollout gate is
 *      install-global, so generic clients keep working. */
/** Volatile sidecar fields dropped by the h_ twin check (the record JSON's
 *  `id` plus the fields the kernel re-stamps per request — none of them is
 *  message content). */
const EGRESS_SIDEKEY_DROP = new Set(["id", "wireIndex", "ts", "ledgerSeq"]);
function egressStableStringify(v: unknown): string {
    if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
    if (Array.isArray(v)) return `[${v.map(egressStableStringify).join(",")}]`;
    const rec = v as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${egressStableStringify(rec[k])}`).join(",")}}`;
}
/** Canonical content key for the h_ twin check: parse the record JSON, drop
 *  the volatile id/sidecar fields, stable-stringify. Non-object bytes (the
 *  system row is raw text) have no key — they can never be an incident twin.
 *  Returns undefined when the bytes are not a parseable object record. */
function egressContentKey(bytes: string): string | undefined {
    if (typeof bytes !== "string" || bytes.length === 0 || bytes.charCodeAt(0) !== 123 /* '{' */) return undefined;
    let obj: unknown;
    try {
        obj = JSON.parse(bytes);
    } catch {
        return undefined;
    }
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return undefined;
    const rec = obj as Record<string, unknown>;
    for (const k of EGRESS_SIDEKEY_DROP) delete rec[k];
    return egressStableStringify(rec);
}
/** Pull the canonical content-hash id (`bytes.id`) out of a recorded row's
 *  bytes. Used by the identity-only reconcile pass (#8953): the bytes id is
 *  the row's identity handle — an `r<rid>` id binds an echoed row to its
 *  ledger row, an `h_` id is a hard fault (broken identity chain), and a
 *  missing id means the row carries no identity at all. Returns undefined for
 *  non-object bytes (the system row) or rows without a string id. */
function egressRowBytesId(bytes: string): string | undefined {
    if (typeof bytes !== "string" || bytes.length === 0 || bytes.charCodeAt(0) !== 123 /* '{' */) return undefined;
    let obj: unknown;
    try {
        obj = JSON.parse(bytes);
    } catch {
        return undefined;
    }
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return undefined;
    const id = (obj as Record<string, unknown>).id;
    return typeof id === "string" && id.length > 0 ? id : undefined;
}
/** #8953 (owner ruling 2026-12-19): identity-only absorption — no content
 *  guessing, no orphan pool. A resent entry is absorbed back onto its ledger
 *  row ONLY through a server identity channel: the leading rid tag
 *  (declaredRid) or a server-issued `r<rid>` bytes.id — content is used solely
 *  as a CONFIRMATION (drift → not absorbed). The three content-guessing
 *  fallbacks are retired:
 *   - the h_ fingerprint "orphan pool" and the h_ full-table content match: an
 *     h_ id in the echo stream means the identity chain broke (ingress stamps
 *     r<rid>, never h_) → hard fault, never a guess at which row it is;
 *   - the client-id absorption branch: a client id is not a server identity —
 *     such rows flow to the diff as ordinary entries.
 *  A row with NO identity at all (no rid tag, no bytes id) is a hard fault too:
 *  the ledger never receives a "looks successful" row it cannot locate. The
 *  matched row keeps the recorded direction — the diff emits no op for it, so
 *  a row's birth direction is never rewritten. Mutates `next` in place. */
function reconcileEchoedOrphans(sessionId: string, prev: EgressViewRow[], next: EgressViewRow[]): void {
    const prevByRid = new Map<number, EgressViewRow>();
    for (const row of prev) {
        if (typeof row.rid === "number" && row.rid >= 1 && !prevByRid.has(row.rid)) prevByRid.set(row.rid, row);
    }
    // Owner directive 2026-12-19 (no echo in the ledger): a row that comes back
    // declaring its rid in the leading tag — or an untagged full-resend row
    // whose content equals a live row once the tag layer and the server-managed
    // id are ignored — IS that live row. Adopt the recorded row's identity
    // (rid, msgid, direction) AND bytes, so the rid-only upsert sees an
    // identical row and emits nothing: the echoed prefix is cut away by rid,
    // only the fresh tail enters.
    const consumedPrev = new Set<number>();
    for (const row of next) {
        if (row.msgid === EGRESS_SYSTEM_MSGID) continue;
        if (row.declaredRid !== undefined) {
            const hit = prevByRid.get(row.declaredRid);
            if (hit === undefined || consumedPrev.has(hit.rid!) || hit.msgid === EGRESS_SYSTEM_MSGID) continue;
            // #8908 migration (review Finding 1): a res row recorded BEFORE the
            // `dir` attribute carries a dir-less tag; echoed back it computes
            // direction "req" (buildEgressViewRows), so the direction guard below
            // would reject it and re-record a duplicate res row. A row that
            // DECLARES a res ledger row's rid and content-matches it IS that res
            // row coming home — absorb it (adopt 'res'). A req migration's ledger
            // row is 'req', so it is NOT absorbed here and still reaches the diff
            // as a U op (#8781 convergence guarantee preserved).
            if (hit.direction === "res" && egressEchoContentEq(hit.bytes, row.bytes)) {
                row.rid = hit.rid;
                row.msgid = hit.msgid;
                row.direction = hit.direction;
                row.bytes = hit.bytes;
                consumedPrev.add(hit.rid!);
                continue;
            }
            if (hit.direction !== undefined && row.direction !== undefined && hit.direction !== row.direction) continue;
            // #8908: ONLY a res echo is absorbed here. A req row coming back
            // (including a legacy h_→r<rid> id migration) is a real event the
            // diff must handle (a U op, exempted by isServerIdMigrationU) — not
            // an echo to swallow. Absorbing req rows would erase the migration U
            // and break the #8781 convergence guarantee.
            if (row.direction !== "res") continue;
            if (!egressEchoContentEq(hit.bytes, row.bytes)) continue;
            row.rid = hit.rid;
            row.msgid = hit.msgid;
            row.direction = hit.direction ?? row.direction;
            row.bytes = hit.bytes;
            consumedPrev.add(hit.rid!);
            continue;
        }
        // #8953 (owner ruling 2026-12-19): identity is the ONLY absorption
        // channel — the three content-guessing fallbacks are gone.
        const bid = egressRowBytesId(row.bytes);
        // #8949: a row with NO identity at all (no rid tag, no bytes id, no
        // client msgid) is no longer a fault — the codec mints "" on the plane
        // (the retired acp_flow placeholder's role), and such a row is a BIRTH:
        // it flows to the diff as an ordinary new entry, numbered fresh above
        // the frontier. It is still never content-absorbed (absorption stays
        // rid-only: declaredRid above, r<rid> below) — #8953's no-guessing rule
        // is unchanged; only the "identity-less row is a hard fault" clause is
        // retired together with the placeholder it existed to catch.
        if (bid !== undefined && EGRESS_H_ROOT_RE.test(bid)) {
            // #8953 point 1: an h_ content-hash id in the echo stream means the
            // identity chain broke — ingress stamps r<rid>, never h_. Hard
            // fault; the retired "orphan pool" never guessed the row back.
            throw new EgressIdentityFaultError(
                `session ${sessionId}: echo row carries a content-hash id (${bid}) — row identity is the server-issued r<rid>; an h_ means the identity chain broke and there is no fingerprint fallback (#8953)`,
            );
        }
        // #8908 requirement 2.3 (server split-accept located BY RID, never
        // "一股脑全收"): a resend is absorbed ONLY when it carries a
        // server-issued `r<rid>` id, content used solely as confirmation. A
        // client id (u1), a flow placeholder (acp_flow), or any other id marks
        // a NEW message flowing to the diff; content-matching those would
        // swallow a fresh row that merely duplicates an existing line's text
        // (a user repeating "yes", re-reading the same file, an identical tool
        // result), corrupting it (old id + doubled tag) or silently dropping it
        // (ledger/host divergence → a later base handshake 400s the session).
        if (bid !== undefined && EGRESS_R_ROOT_RE.test(bid)) {
            // Server-issued r<rid>: bind to THAT exact ledger row by rid, confirm
            // by content (drift → not absorbed). Keeps the #8781 h_→r<rid> id
            // migration exemption (its incoming row carries r<rid>).
            const hit = prevByRid.get(Number(bid.slice(1)));
            if (hit !== undefined && hit.msgid !== EGRESS_SYSTEM_MSGID && !consumedPrev.has(hit.rid!) && egressEchoContentEq(hit.bytes, row.bytes)) {
                row.rid = hit.rid;
                row.msgid = hit.msgid;
                row.direction = hit.direction ?? row.direction;
                row.bytes = hit.bytes;
                consumedPrev.add(hit.rid!);
            }
        }
        // #8953 point 2: a client-id row (u1, a1, …) gets NO special absorption —
        // it flows to the diff as an ordinary entry (the per-row upsert binds by
        // rid; a fresh client-id row records fresh). A placeholder-id row
        // (acp_flow…) keeps its placeholder handle and also flows to the diff as
        // a new row (Finding 2: a genuinely new row duplicating existing text is
        // recorded fresh, never content-absorbed).
    }
}
function assertEgressOpsInvariants(
    sessionId: string,
    prev: EgressViewRow[],
    next: EgressViewRow[],
    ops: EgressOp[],
    reanchor: boolean,
    blockLedger: EgressBlockLedgerInput | undefined,
    /** #8439: probe — true when the element (msgid) has a compress tool-call
     *  row in the FLOW HISTORY (recorded in an earlier batch). Optional: a
     *  store without the probe keeps the pre-#8439 exemption set (a residue
     *  retirement then faults, loud rather than silent). */
    compressResidue?: (msgid: string) => boolean,
    /** #8921 (source-based): the set of ledger rids the KERNEL's own
     *  emergency-truncation latch declared it clipped this session. A non-system
     *  U on one of those rids is server-side rendering, not client drift. */
    truncatedRids?: ReadonlySet<number>,
): void {
    // Ruling 2026-12-18 (egress rid-only): a U row is an ERROR on armed lanes —
    // accepted rows are frozen; the only legitimate U is the system row (rid 0,
    // the designed cache-anchor refresh). recordEgressTurn now WRITES
    // diff-produced U ops (the unconditional drop is gone), so this gate rejects
    // a non-system U before anything is written. Record-only lanes skip this gate
    // and record the U. Restores the check #8767 removed.
    // Exemption: a PURE h_→r<rid> id migration (isServerIdMigrationU — bytes
    // identical apart from the server-managed id field) is NOT content drift.
    // The chain guard below already exempts it (#8781); this gate must agree or
    // a legacy idless row re-stamped after the upgrade would 500 in a permanent
    // loop — the client's faithful resend re-mints the same migration every turn.
    // Exemption #8921 (SOURCE-based): a U on a ledger row the KERNEL's own
    // emergency-truncation latch declared it clipped (truncatedRids). When the
    // context crosses the truncation threshold, kernel truncateLargeToolOutputs
    // clips an old large tool output; the latch re-clips identically every turn,
    // so a byte-shape gate would 500 in a permanent loop (issue #8921). The
    // exemption keys on the kernel's OWN declaration (the latch → rid set the
    // server passes down), NOT on a guess from the bytes — bytes can be forged
    // or reshaped, the kernel's latch cannot. Fail-closed: a rid the kernel
    // never declared stays a fault.
    for (const op of ops) {
        if (op.type === "U" && op.msgid !== EGRESS_SYSTEM_MSGID && !isServerIdMigrationU(op, prev)) {
            if (isKernelTruncationU(op, truncatedRids)) {
                // #8921 audit: log every exemption so the ledger stays auditable.
                loggerLog("info", `[egress] #8921 kernel-truncation U exempted (kernel latch provenance): session=${sessionId} rid=${op.rid} msgid=${op.msgid} bytes=${op.bytes.length}`);
            } else {
                throw new EgressInvariantFaultError(
                    `unauthorized update on ledger row rid ${op.rid} (msgid ${op.msgid}) — accepted bytes are frozen; the only U is the system row`,
                );
            }
        }
    }
    // #8908: the D-gate (old-state disappearance detection) is RETIRED. The
    // normal record path (upsertEgressRows) emits no D — per-row rid upsert —
    // and compress-produced D-runs are by design (#8896), so there is no
    // unexplained-drop class left to fault on. Client trimming history is no
    // longer intercepted (the issue's stated win). The armed U-check above
    // stays: accepted bytes are frozen except the system row (rid 0).
    // (Removed: fold-coverage / summary-carrier / compress-exchange / part-trim
    // / hidden-compress-residue exemptions + the EgressInvariantFaultError throw.)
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
    /** The wire message's tool-call array when it declared one. The
     *  tool-continuation exemption reads it to recognize a tool-form row whose
     *  contentType is not already "tool-call"/"tool-result" (role=tool). */
    tool_calls?: unknown;
    /** #7439 follow-up (C6): per-turn flow stamp (never recorded). */
    ledgerSeq?: number;
    /** Server-generated response recorded BEFORE the client echoes it back
     *  (the "record-at-generation" seam). The row is stored with an EMPTY
     *  msgid — the server-side message has no client identity yet, and the
     *  kernel's self-generated content-hash id (`h_…`) is forbidden on the op
     *  log (#8452). The canonical content-hash id lives in `bytes.id` ONLY,
     *  so the NEXT turn's reconcile pass (recordEgressTurn) can match the
     *  echoed row back to this orphan by content and blank its msgid — the
     *  structural-key match then keeps it a single row (no spurious U/I).
     *  Stripped from the recorded bytes, never serialized. */
    orphan?: boolean;
    /** #8774: the row's SOURCE DIRECTION, decided at record time by where
     *  the row came from — never inferred from a diff afterwards: 'req' =
     *  the client sent the row (its request conversation), 'res' = the
     *  server capture path generated it. Defaults: orphan rows are 'res',
     *  every other row 'req'. Like `orphan`, a recording hint — stripped
     *  from the recorded bytes, never serialized. */
    direction?: EgressDirection;
    /** #8949: this message's client cache breakpoint (the wire cache_control),
     *  carried on the message by the codec so it survives id stamping. A
     *  volatile per-request decoration — like ledgerSeq/orphan/direction, a
     *  recording hint: stripped from the recorded bytes, never serialized. If
     *  it rode into bytes, a moving breakpoint would rewrite old rows' bytes
     *  (a phantom whole-flow U) and pollute the content identity. The outbound
     *  map is rebuilt from the live messages' sidecars, not from these bytes. */
    cacheControl?: unknown;
}

/** #8774: the leading acp citation tag a message's text may carry — the
 *  rid tag stampEgressOpCitations mints from the row's server-issued rid at
 *  record time (#8759, #8856), or a kernel-assigned ref (refs.ts). Written
 *  with \x3c/\x3e escapes per the repo rule (XML tags never appear literally
 *  in source). */
export const LEADING_ACP_TAG_RE = /^\x3cacp\b[^>]*>([^\x3c]*)\x3c\/acp\x3e/;

/** #8774: the rid a message's text DECLARES in its own leading acp tag —
 *  undefined when untagged or the tag carries no parseable ref. The declared
 *  rid is the row's identity claim: diffEgressView's rid-first pass binds it
 *  to the live prev row with that rid BEFORE any content comparison —
 *  identity first, change detection second. The tag is the CLIENT-VISIBLE
 *  half of the rid contract (kernel/src/refs.ts: "assigned once and never
 *  re-minted — byte churn cannot renumber citations"). */
function egressDeclaredRid(text: string): number | undefined {
    const m = LEADING_ACP_TAG_RE.exec(text);
    if (m === null) return undefined;
    const rid = refToIndex(m[1]);
    return typeof rid === "number" && Number.isInteger(rid) && rid >= 1 ? rid : undefined;
}

/** Owner directive 2026-12-19: the leading acp tag carries the row's direction
 *  (`dir="res"` on server-captured response rows; absent / `dir="req"` on
 *  request rows). An echoed line that still carries its `dir="res"` tag is a
 *  response row coming back — the server reads the direction off the tag so
 *  the echo binds the res row instead of re-entering as a request row. */
function egressDeclaredDirection(text: string): "req" | "res" | undefined {
    const m = LEADING_ACP_TAG_RE.exec(text);
    if (m === null) return undefined;
    return /\bdir="res"/.test(m[0]) ? "res" : /\bdir="req"/.test(m[0]) ? "req" : undefined;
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
        // `orphan` (record-at-generation marker) is likewise a recording
        // hint, never part of the recorded bytes — strip it from a COPY so
        // the caller's message array is never mutated.
        const record = (m.ledgerSeq !== undefined || m.orphan || m.direction !== undefined || m.cacheControl !== undefined) ? Object.assign({}, m) : m;
        delete (record as { ledgerSeq?: number }).ledgerSeq;
        delete (record as { orphan?: boolean }).orphan;
        // #8774: direction is a RECORDING hint like orphan/ledgerSeq — the
        // recorded bytes must stay byte-identical to what the serve path
        // rebuilds, so it never rides into bytes.
        delete (record as { direction?: string }).direction;
        // #8949: cache_control is a volatile per-request decoration (the codec
        // rides it on the message so it survives stamping). Stripped from the
        // recorded bytes like ledgerSeq/orphan/direction — a moving breakpoint
        // must never rewrite a row's bytes (phantom U) nor pollute the content
        // identity. The outbound map is rebuilt from the live messages'
        // sidecars (clientCacheControlsFromSidecars), not from these bytes.
        delete (record as { cacheControl?: unknown }).cacheControl;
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
        // stored EXPLICITLY as the INT part_num ordinal when the row is a
        // #pN part of the element (no implicit parsing of the bytes). The kernel looks its
        // ref map up by the wire id; the cold-load overlay keys BOTH the
        // element and the part id, or a part-suffixed message re-mints its
        // number on every restart (every restart became a byte-changing U).
        const { element: elementId, ordinal } = elementOfCore(m.id);
        // 2026-12-10 (owner task — server-issued identity): the kernel
        // content-hash id is a FINGERPRINT, not an identity. A conversation
        // without stable client ids (pure proxy / MCP / idless lanes) records
        // with msgid "" — "no client identity": the row's identity is the
        // SERVER-ISSUED rid diffEgressView allocates (the number in the ACP
        // tag). msgid is demoted to a second, optional identity: present when
        // the client has one, never load-bearing for a server-issued row —
        // matching falls back to the structural key + occurrence order, and
        // the rid is the number that survives every restart. Host/client ids
        // pass through unchanged. #8804 retired the recordEgressTurn pre-check
        // that used to 400 a degraded turn on a host-id ledger: row identity
        // is the rid alone, so there is no second identity left to re-base.
        // #8949: on the egress plane the codec mints NO id ("" — the retired
        // #8781 acp_flow placeholder's role); an "" element demotes to "" the
        // natural way (msgid = elementId = ""). The legacy arms stay for
        // pre-retirement stored bytes: a legacy placeholder, an h_ root, and
        // the server-issued r<rid> element all demote to "" explicitly
        // (stampEgressRids rewrites placeholder/h_ to r<rid>, and that r<rid>
        // is never a client msgid either).
        const msgid =
            EGRESS_H_ROOT_RE.test(elementId) || EGRESS_R_ROOT_RE.test(elementId) || FLOW_PLACEHOLDER_RE.test(elementId)
                ? ""
                : elementId;
        // #8908: recover the SERVER-ISSUED rid from an `r<rid>` element id so a
        // row the client echoes back (or the kernel output, already stamped by
        // the ingress leg) carries its number on the row itself. This is what
        // lets BOTH the ingress leg (ingressEgressRows) and the record leg
        // (upsertEgressRows) bind a row to its live counterpart BY RID ALONE —
        // the per-row replacement for diffEgressView's full structural pass.
        // Only an exact `r<digits>` root matches (EGRESS_R_ROOT_RE), so a client
        // id, an h_ fingerprint, or an acp_flow placeholder leave rid unset and
        // enter fresh. partNum (`#pN`) is already split off by elementOfCore.
        const serverRid = EGRESS_R_ROOT_RE.test(elementId) ? Number(elementId.slice(1)) : undefined;
        const declaredRid = egressDeclaredRid(text);
        const declaredDir = egressDeclaredDirection(text);
        // Owner directive 2026-12-19 (#8908): ONLY a res row's bytes id is
        // canonicalized to `r<rid>` (a res row's identity is its rid, never a
        // content hash). A req row keeps the id the client/kernel gave it — a
        // legacy h_ fingerprint must survive so the #8781 h_→r<rid> id
        // migration still records as a U (exempted, not faulted).
        if (declaredRid !== undefined && msgid === "" && !m.orphan && declaredDir === "res") {
            (record as { id?: unknown }).id = `r${declaredRid}`;
        }
        rows.push({
            // Record-at-generation orphans carry NO msgid (the client has not
            // echoed them yet; the `h_…` self-hash is forbidden on the log by
            // #8452). The canonical id stays in bytes.id for the reconcile
            // pass to match the echoed row back to this orphan. Non-orphans use
            // the server-issued identity mapping above (#8514): h_ ids demote to
            // "" (the server-issued rid is the identity), host ids pass through.
            msgid: m.orphan ? "" : msgid,
            ...(serverRid !== undefined ? { rid: serverRid } : {}),
            ...(ordinal > 0 ? { partNum: ordinal } : {}),
            tokens: Math.max(1, Math.ceil(text.length / 4)),
            type: m.id.startsWith("acp_summary") ? "acp_summary" : m.role === "tool" ? "tool" : "text",
            role: m.role,
            // #8774: the row's source direction, decided HERE at record time
            // by where the row came from — never inferred from a diff, never
            // from the msgid "" sentinel (that sentinel means only "no client
            // identity"): the server capture path (orphan) produces 'res',
            // everything the client sent is 'req'.
            direction: m.direction ?? (m.orphan ? "res" : declaredDir ?? "req"),
            // #8774: the rid this row's text DECLARES in its own leading acp
            // tag (the tag stampEgressOpCitations mints from the row's rid at
            // record time — #8759, #8856). Transient — never recorded: the
            // diff's rid-first pass reads it before any content comparison.
            declaredRid,
            bytes: JSON.stringify(record),
        });
    }
    return rows;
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
    /** #8514 defense (sticky tier): did this session EVER hold a real,
     *  client-issued msgid (any `egress_flow` row whose msgid is neither the
     *  empty idless sentinel nor `egress-system`)? Append-only op log → once
     *  proven, always proven (only an operator reset clears it). Used by the
     *  host-id guard so a FOLD that retires the host-id rows cannot demote a
     *  host session back to idless (the view-based check forgets them). */
    egressHasHostMsgid?(sessionId: string): boolean;
    /** #8439: does the element (msgid) have a compress tool-call row in the
     *  flow HISTORY (an I row recorded in any earlier batch)? The D-gate's
     *  residue exemption probes this to tell "head of an exchange the kernel
     *  hid earlier" from "arbitrary row vanished". Optional: a store without
     *  it keeps the pre-#8439 exemption set (a residue retirement then
     *  faults — loud, never silent). The production UnifiedStore implements
     *  it. */
    egressCompressCallRecorded?(sessionId: string, msgid: string): boolean;
    /** 2026-11-27 (row ids): highest rid issued in the flow (0 = none) —
     *  the allocator a turn's diff continues from. Optional: a shim without
     *  rid support diffs from 0 (a single-writer test store). */
    egressStateMaxRid?(sessionId: string): number;
    /** #8716: the msgid a message number (rid) was issued for. rid is one-shot
     *  and the flow is append-only (never physically deleted), so the mapping
     *  is durable even after a fold retires the row from the live view. Lets
     *  the envelope's rid anchor resolve through a fold: rid → msgid → the
     *  block's summary carrier. Returns null when the rid was never issued.
     *  Optional: a shim without it keeps the rid anchor resolving against the
     *  live view only (a retired rid then re-anchors — safe, never a false
     *  resolution); the production UnifiedStore implements it. */
    egressFlowMsgidByRid?(sessionId: string, rid: number): string | null;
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
    /** discussions/8312 (the table-as-input-domain flip): the FOLD write —
      *  the message batch and the block batch in ONE transaction (either
      *  both commit or neither does). Optional: a shim without it keeps the
      *  two-transaction legacy path (flow append, then best-effort block
      *  ledger); the production UnifiedStore implements it. */
    egressAppendFold?(sessionId: string, ops: EgressOp[], baseSeq: number, nowMs: number, block: EgressFoldBlockWrite | null): EgressViewRow[];
    /** KDD #25 (discussions/7735): the minimal identity row for an
     *  egress-on session — landed from the egress seam on every armed turn
     *  (idempotent upsert; self-heals a deleted row on the next turn).
     *  Optional: test shims without it keep running; the production
     *  UnifiedStore implements it (identity row + arm-turn l1 cleanup in
     *  one transaction). */
    ensureEgressIdentity?(input: EgressIdentityInput): void;
    /** #8841: the STORED egress base rid (sessions.egress_base_rid), written on
     *  every envelope ack by buildAck. The fork path seeds a mid-history child's
     *  base at its fork point so the child's first append-protocol turn re-anchors
     *  there instead of falling back to the inherited flow's last rid; resolveEgressAuthority
     *  then caps its swap base at that rid (a diverged child must not pair its fresh
     *  tail onto a parent row past the fork). Optional: a shim without it keeps
     *  running (the cap no-ops); the production UnifiedStore implements it. */
    getEgressBaseRid?(sessionId: string): number | null;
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

/** #8781 (owner task — server-issued row identity): a U op that is a PURE
 *  h_→r<rid> id migration is NOT a chain-anchor corruption. The chain guard
 *  (recordEgressTurn, below) faults when a declared chain turn's record would
 *  "rewrite or retire existing ledger rows" — the client's view diverged from
 *  the ledger under an anchor the server cannot verify. An id migration is the
 *  opposite case: the row's CONTENT is byte-identical and only the
 *  server-managed id field changed (stampEgressRids rewrote the kernel's
 *  content hash h_ to the flow row id r<rid> — the very identity unification
 *  #8781 mandates). Exempting it keeps an idless chain client working across
 *  the upgrade instead of faulting 400 on every legacy row. Genuine content
 *  drift (bytes differ beyond the id) and client-id changes (the old bytes.id
 *  is not an h_ root) still fault exactly as the 2026-12-10 ruling demands.
 *  #8856: the comparison IGNORES the citation-tag layer — the ledger row
 *  carries its record-time tag while the client's resend rides the clean
 *  wire, so a leading-tag asymmetry is server metadata, never drift (same
 *  rule the swap layer's egressRowsEquivalent applies). */
// fix-2 (#8856 dual-review, HIGH-#2): a migration id may carry the `#pN`
// part suffix of a multi-part split element — store.ts persists that form
// (EGRESS_MINTED_PIN_ID_RE accepts `#p\d+`). The shared EGRESS_H_ROOT_RE /
// EGRESS_R_ROOT_RE are base-shape only and are relied on with that narrower
// meaning at six other call sites, so accept the part form here instead of
// widening the shared regexes. Without this a legitimate h_…#p1 → r<rid>#p1
// migration is not exempted and the armed U check faults 500 on every resend.
const MIGRATION_H_ID_RE = /^h_[0-9a-f]{16}(?:_\d+)?(?:#p\d+)?$/;
const MIGRATION_R_ID_RE = /^r[1-9]\d*(?:#p\d+)?$/;
// #8781: on the egress plane the kernel used to mint the transient flow
// placeholder (`acp_flow`) instead of an h_ content hash, and that placeholder
// migrates to the flow row id r<rid> exactly like a legacy h_ row. Accept the
// `#pN` part suffix here (same reason as MIGRATION_H_ID_RE above) so a
// multi-part placeholder row is exempt too; the base FLOW_PLACEHOLDER_RE has
// no #pN arm. #8949: legacy — post-retirement rows carry "" or r<rid>; the arm
// stays for placeholder-era ledger rows (see isServerIdMigrationU).
const MIGRATION_PLACEHOLDER_ID_RE = /^acp_flow(?:_\d+)?(?:#p\d+)?$/;

function isServerIdMigrationU(op: EgressOp, prev: readonly EgressViewRow[]): boolean {
    if (op.type !== "U") return false;
    const prevRow = prev.find((r) => r.rid === op.rid);
    if (prevRow === undefined) return false;
    let oldObj: unknown;
    let newObj: unknown;
    try {
        oldObj = JSON.parse(prevRow.bytes);
        newObj = JSON.parse(op.bytes);
    } catch {
        return false;
    }
    if (typeof oldObj !== "object" || oldObj === null || typeof newObj !== "object" || newObj === null) return false;
    const oldId = (oldObj as { id?: unknown }).id;
    const newId = (newObj as { id?: unknown }).id;
    // #8781: the old id may be a kernel h_ content hash (legacy rows) OR a
    // transient flow placeholder (`acp_flow*`) recorded before the rewrite —
    // BOTH are server-minted identities migrating to the flow row id r<rid>.
    // A placeholder→rid rewrite is the same identity unification #8781 mandates,
    // so it must be exempt exactly like h_→rid; otherwise a placeholder-era row
    // faults every armed turn after it (permanent 500, no self-heal).
    // #8949: "" (the post-retirement birth handle, where the placeholder used
    // to sit) gets the same exemption — a ""→r<rid> change is a row receiving
    // its server identity for the first time, the same identity-only change
    // class; without it a leaked ""-era row faults every armed turn after it.
    if (typeof oldId !== "string" || (oldId !== "" && !MIGRATION_H_ID_RE.test(oldId) && !MIGRATION_PLACEHOLDER_ID_RE.test(oldId))) return false;
    if (typeof newId !== "string" || !MIGRATION_R_ID_RE.test(newId)) return false;
    const oldRest = { ...(oldObj as Record<string, unknown>) };
    const newRest = { ...(newObj as Record<string, unknown>) };
    delete oldRest.id;
    delete newRest.id;
    const stripTagLayer = (rec: Record<string, unknown>): Record<string, unknown> => {
        const t = rec.text;
        if (typeof t === "string") rec.text = egressStripLeadingTagText(t);
        return rec;
    };
    return isDeepStrictEqual(stripTagLayer(oldRest), stripTagLayer(newRest));
}

// #8921 (SOURCE-based): a U op on a ledger row the KERNEL's own emergency
// truncation latch declared it clipped. The kernel records every message it
// clipped into CompressionState.emergencyTruncateLatch ({ref, text}); the server
// maps those refs to rids and passes them down as `truncatedRids`. This check is
// PROVENANCE, not shape — it never inspects the U's bytes (bytes can be forged or
// reshaped; the kernel's latch cannot). A rid the kernel never declared returns
// false → the armed gate faults (fail-closed). Writing the exempt U lets the
// ledger row converge to the clipped bytes: next turn the latch re-clips
// identically and no diff is emitted, so the session self-heals instead of 500-ing.
function isKernelTruncationU(op: EgressOp, truncatedRids: ReadonlySet<number> | undefined): boolean {
    if (op.type !== "U") return false;
    if (truncatedRids === undefined || op.rid === undefined) return false;
    return truncatedRids.has(op.rid);
}

// #8856: a U op whose bytes differ from its ledger row ONLY in the
// citation-tag layer is server-metadata asymmetry, not client content
// drift — the ledger row was stamped at record time (#8759), the client
// echo carries the same content with a different (or absent) tag. The
// no-U drop loop discards these anyway; the chain guard must not fault on
// them (a chain-declaring resend against a tagged ledger would otherwise
// fault 400 on every echoed row). Id equality is required: an id change is
// isServerIdMigrationU's business (or a genuine fault). Unparseable bytes
// are NOT exempt (egressRecordBytesContentEq returns false) — a corrupt
// resend still faults loudly.
function isTagOnlyU(op: EgressOp, prev: readonly EgressViewRow[]): boolean {
    if (op.type !== "U") return false;
    const prevRow = prev.find((r) => r.rid === op.rid);
    if (prevRow === undefined) return false;
    if (prevRow.msgid !== op.msgid) return false;
    return egressRecordBytesContentEq(prevRow.bytes, op.bytes);
}

// #8856 (owner ruling 2026-12-18): the acp citation tag is minted into the
// RECORDED bytes at record time, from the SAME diff that issued the row's rid
// — tag rid and row rid are one number by construction. This retires the
// serve-time stamper (egress-lane-io stampEgressCitations): it tagged from a
// look-ahead ledgerSeq that a later-inserted turn separator could shift (the
// issue's rid-29/30 off-by-one), exempted every idless row (after #8804 ALL
// rows are idless — the stamping was dead), and never ran on the res paths
// (recordEgressReply / recordEgressGenerationOrphan). The record layer sees
// every lane and every direction.
//
// PREPEND semantics (the retired stamper's R5 rule, kept): the canonical tag
// goes IN FRONT; a foreign leading tag (the model's own imitation, a drift
// window's look-ahead tag) SURVIVES inside the content — content is never
// rewritten, and the FIRST leading tag is the contract (LEADING_ACP_TAG_RE /
// egressDeclaredRid read the first match; stripLeadingRefTag at the swap layer
// loops over the run for exactly this reason).
//
// The system row (sentinel rid 0, raw text bytes, not an addressable message —
// the kernel never mints a citation for it) is exempt, as are D ops (no bytes).

/** Parse an op's bytes as the recorded message object. Anything that is not a
 *  JSON object throws EgressInvariantFaultError — a record path whose bytes
 *  cannot carry the tag contract must fail loudly, never write an untagged
 *  row (owner assertion: a missing tag is a hard error). */
function egressParseOpRecord(sessionId: string, op: Extract<EgressOp, { type: "I" | "U" }>): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(op.bytes);
    } catch {
        throw new EgressInvariantFaultError(
            `egress session=${sessionId}: ${op.type} op on rid ${op.rid} carries bytes that are not JSON — the citation-tag invariant cannot be evaluated (${op.bytes.slice(0, 120)})`,
        );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new EgressInvariantFaultError(
            `egress session=${sessionId}: ${op.type} op on rid ${op.rid} carries bytes that are not a JSON object — the citation-tag invariant cannot be evaluated`,
        );
    }
    return parsed as Record<string, unknown>;
}

/** Strip EVERY leading citation tag (plus one optional newline after each)
 *  from a text — the content underneath. Deliberately never applied to
 *  recorded bytes (the tag layer is additive, R5): used for tag-aware
 *  comparisons only (orphan retry idempotency, the U-drop's echo silence). */
function egressStripLeadingTagText(text: string): string {
    let rest = text;
    for (;;) {
        const m = LEADING_ACP_TAG_RE.exec(rest);
        if (m === null) return rest;
        const after = m.index + m[0].length;
        rest = rest[after] === "\n" ? rest.slice(after + 1) : rest.slice(after);
    }
}

/** Echo comparison: content-equal ignoring the tag layer AND the server-managed
 *  id (h_ / acp_flow / r<rid>) — an echoed line re-hashed by the kernel differs
 *  from the ledger row only in that transient fingerprint (a res row's id is
 *  r<rid>; the echo's is whatever the kernel minted). */
function egressEchoContentEq(a: string, b: string): boolean {
    const normalize = (raw: string): string | undefined => {
        let p: unknown;
        try { p = JSON.parse(raw); } catch { return undefined; }
        if (typeof p !== "object" || p === null || Array.isArray(p)) return undefined;
        const rec = { ...(p as Record<string, unknown>) };
        const id = rec.id;
        if (typeof id === "string" && (EGRESS_H_ROOT_RE.test(elementOfCore(id).element) || EGRESS_R_ROOT_RE.test(elementOfCore(id).element) || FLOW_PLACEHOLDER_RE.test(elementOfCore(id).element))) delete rec.id;
        const t = rec.text;
        if (typeof t === "string") rec.text = egressStripLeadingTagText(t);
        return JSON.stringify(rec);
    };
    const na = normalize(a);
    const nb = normalize(b);
    return na !== undefined && nb !== undefined && na === nb;
}

/** Two recorded rows' bytes are CONTENT-equal when their JSON objects agree
 *  after every leading citation tag is stripped from the text — the tag layer
 *  (additive, record-time, this server's own) never counts as content drift.
 *  A parse failure on either side is NOT equality (fail the comparison, not
 *  the row). */
function egressRecordBytesContentEq(a: string, b: string): boolean {
    if (a === b) return true;
    let pa: unknown;
    let pb: unknown;
    try {
        pa = JSON.parse(a);
        pb = JSON.parse(b);
    } catch {
        return false;
    }
    if (typeof pa !== "object" || pa === null || Array.isArray(pa)) return false;
    if (typeof pb !== "object" || pb === null || Array.isArray(pb)) return false;
    const normalize = (rec: Record<string, unknown>): Record<string, unknown> => {
        const out = { ...rec };
        const t = out.text;
        if (typeof t === "string") out.text = egressStripLeadingTagText(t);
        return out;
    };
    return isDeepStrictEqual(normalize(pa as Record<string, unknown>), normalize(pb as Record<string, unknown>));
}

/** #8856 (owner ruling 2026-12-18): mint the acp citation tag into every
 *  addressable op's recorded bytes BEFORE the append. Owner assertion 1 (the
 *  flow-table bytes carry a tag) and owner assertion 2 (the tag's rid IS the
 *  row's rid) both hold by construction: the ref derives from op.rid — the
 *  number THIS diff just issued, the same diffEgressView that minted it.
 *  Idempotent: an op whose first leading tag already declares its own rid is
 *  left byte-identical. Tokens are recomputed with buildEgressViewRows' own
 *  chars/4 estimate so the payload's token count matches the stamped bytes.
 *  Exemptions: the rid-0 system row (not addressable) and tool-call rows (their
 *  text IS the wire arguments — tagging would corrupt them on rebuild).
 *  Throws EgressInvariantFaultError on bytes that cannot carry a tag — the
 *  record path never writes an untagged row. */
export function stampEgressOpCitations(sessionId: string, ops: readonly EgressOp[]): void {
    for (const op of ops) {
        if (op.type === "D") continue;
        if (op.msgid === EGRESS_SYSTEM_MSGID) continue;
        if (!Number.isInteger(op.rid) || op.rid < 1) {
            throw new EgressInvariantFaultError(
                `egress session=${sessionId}: ${op.type} op on a non-system row carries non-addressable rid ${op.rid} — every recorded row lands with a citation tag`,
            );
        }
        const rec = egressParseOpRecord(sessionId, op);
        // Owner directive (2026-12-19): a res row's identity is the server
        // rid (`r<rid>`), never a content hash — the h_ fingerprint the
        // reply capture used to carry in bytes.id is rewritten here, the one
        // place where the row's rid is known.
        const dir: "req" | "res" = op.type === "I" && op.direction === "res" ? "res" : "req";
        let resIdRewritten = false;
        if (dir === "res" && typeof rec.id === "string" && rec.id !== `r${op.rid}`) {
            rec.id = `r${op.rid}`;
            resIdRewritten = true;
        }
        // #8856 exemption: a tool-call core's text IS its wire arguments —
        // every wire parser sets it that way (kernel/src/wire/openai.ts emits
        // `arguments: m.text`; the responses/anthropic/google parsers do the
        // same), so tagging it would corrupt the arguments on every
        // serve-from-log rebuild. The kernel's own renderTags policy
        // ("text-plus-tool-result") never tags tool-call cores either. These
        // rows are exempt from owner assertion #1 — called out in the #8856 PR.
        if (rec.contentType === "tool-call") continue;
        const text = typeof rec.text === "string" ? rec.text : "";
        const leading = LEADING_ACP_TAG_RE.exec(text);
        // Already canonical: same rid and the right direction. A req tag without
        // a dir attribute (rows recorded before the dir attribute existed) is
        // still canonical — never restamp a frozen row (that would be a U).
        if (leading !== null && refToIndex(leading[1]!) === op.rid && (dir === "req" || leading[0].includes(`dir="res"`))) {
            // #8970: a deferred save pre-stamps the speculative wire tag
            // BEFORE the row exists in the flow -- the canonical-skip keeps
            // the bytes frozen, but the res row's IDENTITY is its rid (2026-
            // 12-19 owner directive): persist the id rewrite even on the skip
            // path, or the pre-stamped row keeps its content-hash id and an
            // echo of it hard-faults (#8953). Text stays byte-identical.
            if (resIdRewritten) op.bytes = JSON.stringify(rec);
            continue;
        }
        const body = leading !== null && refToIndex(leading[1]!) === op.rid ? text.slice(leading[0].length) : text;
        const ref = indexToRef(op.rid);
        const tokens = defaultCountTokens(body) + thinkingTokenValue(rec.thinkingTokens as number | undefined);
        const stampedText = `${acpTag(ref, tokens, classifyType(rec as unknown as CoreMessage), undefined, dir)}\n${body}`;
        op.bytes = JSON.stringify({ ...rec, text: stampedText });
        if (op.type === "I") op.tokens = Math.max(1, Math.ceil(stampedText.length / 4));
    }
}

/** #8856 owner assertion, both halves, checked AFTER the stamp and BEFORE any
 *  write: every addressable op's recorded bytes carry a leading acp tag AND
 *  the tag's rid equals the row's rid. Any violation is a hard error — the
 *  record path regressed or the stamp was bypassed; fail the turn loudly
 *  (500), never write the row. */
export function assertEgressCitationInvariant(sessionId: string, ops: readonly EgressOp[]): void {
    for (const op of ops) {
        if (op.type === "D") continue;
        if (op.msgid === EGRESS_SYSTEM_MSGID) continue;
        const rec = egressParseOpRecord(sessionId, op);
        if (rec.contentType === "tool-call") continue; // arguments payload, not citable text (see stampEgressOpCitations)
        const text = typeof rec.text === "string" ? rec.text : "";
        const leading = LEADING_ACP_TAG_RE.exec(text);
        const declared = leading === null ? undefined : refToIndex(leading[1]!);
        if (declared !== op.rid) {
            throw new EgressInvariantFaultError(
                `egress session=${sessionId}: ${op.type} op on rid ${op.rid} violates the citation-tag invariant (owner assertion, issue #8856: the flow-table bytes must carry an acp tag whose rid equals the row's rid) — declared rid ${declared === undefined ? "NONE" : declared} ≠ row rid ${op.rid}`,
            );
        }
    }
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
    /** #7664 (PR-A): when present (the egress-on latch is set), the
     *  in-memory kernel block set is diffed into the block ledger AFTER the
     *  flow append — the unified-leg recorder's twin, which egress-on
     *  sessions never run (their unified ingest is frozen). */
    blockLedger?: EgressBlockLedgerInput;
    /** #8098 (owner ruling 2026-12-02): the HARD gates run ONLY for armed turns.
     *  Since the #8880 single-channel flip only the plugin lane arms (plane on,
     *  not a side request). #8908: the structural diff is gone — every normal
     *  turn (armed or not) records via the per-row rid upsert (no D), so the
     *  ONLY hard gate left is the armed U-check (accepted bytes frozen except
     *  the system row). Side requests, the anonymous proxy/idless lane and the
     *  internal fallback lanes stay unarmed → they skip that U-check and record
     *  the U; the rollout gate is install-global and must not brick them.
     *  (#8908 item-4: the old "permissive diff" fallback for these lanes is
     *  retired — there is no separate idle-lane diff branch left to clear.) */
    armed?: boolean;
    /** #8098: this turn is a REANCHOR (envelope cmd=create — the client's
     *  fresh truth after a reanchor/retry). #8908: keeps diffEgressView's
     *  force-retire (the create retires the prior round's rows and re-enters
     *  fresh — one of the two legitimate D sources besides the compress fold);
     *  a fork child's first turn also re-anchors (see forkReanchorPending). */
    reanchor?: boolean;
    /** #8908 pt 3: this record is the COMPRESS FOLD booking (plugin.ts books the
     *  fold into the flow at compress time, atomically with the eg block
     *  ledger). The fold is the ONE writer that retires rows, so it keeps
     *  diffEgressView's full diff — the D-run (retired cells) + the fresh summary
     *  I — instead of the normal path's no-D per-row upsert. U is never produced
     *  by the fold (only a bytes change turns an I into a U, and compress re-renders
     *  the summary carrier, it does not rewrite live rows). */
    fold?: boolean;
    /** 2026-12-10 (owner ruling — previous_response_id as identity anchor): the
     *  caller declares this turn a CHAIN turn — the responses lane passes it
     *  when the body carries a non-empty previous_response_id, i.e. the client
     *  states the turn continues a response this server cannot resolve (no
     *  response-id registry exists; upstream resp ids are never persisted).
     *  When such a turn's diff would rewrite or retire existing rows
     *  (non-system U / any D), the declaration is unverifiable AND the record
     *  corrupts the ledger (tail-only vs full history — the permissive diff
     *  cannot tell "append" from "my history is now only this tail"): throw
     *  EgressChainAnchorError before any write. Clean full resends (I-only
     *  diffs, system-text churn) are unaffected. */
    chainDeclared?: boolean;
    /** #8921 (source-based): the set of ledger rids the KERNEL's own
     *  emergency-truncation latch (session.state.emergencyTruncateLatch)
     *  declared it clipped this session. The server maps the latch refs
     *  (m<ledgerSeq> = m<rid> on the egress plane) to rids and passes them in.
     *  A non-system U on one of those rids is server-side rendering, not client
     *  drift, and is exempt from the armed U-gate — by PROVENANCE (the kernel
     *  said it clipped this row), never by inspecting the bytes. Fail-closed:
     *  a rid the kernel never declared stays a fault. */
    truncatedRids?: ReadonlySet<number>;
    /** #8970 (deferred req booking — the issue's final rule: book the req
     *  only at res done): when present (and the turn is not a compress fold),
     *  the append does NOT run at prepare time. The fully-computed batch
     *  (ops + CAS baseSeq + diff base) is handed to the callback — the caller
     *  buffers it as the session's pending turn (src/server/egress-pending.ts)
     *  — and the PROJECTED view (the replay the append would have produced)
     *  is returned in its place, so the outbound rebuild consumes it exactly
     *  like a stamped view. The batch lands in the flow when the turn's res
     *  reaches done (the caller flushes from save()); an interrupted turn
     *  never lands, and a restart drops the in-memory buffer with the
     *  process. The compress fold (fold:true) is never deferred: the
     *  compression already happened and its booking must not be rollbackable. */
    deferTo?: (batch: {
        ops: EgressOp[];
        baseSeq: number | undefined;
        nowMs: number;
        prev: EgressViewRow[];
        ledger: EgressBlockLedgerInput | undefined;
        projected: EgressViewRow[];
    }) => void;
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
    // #8804: the #8098/#8514 re-base guard (h_ 400 on a host-id ledger) is
    // retired with the pin mechanism — it protected the dual-identity system
    // (client msgid pinned onto rows vs server rid). Row identity is the rid
    // alone now; buildEgressViewRows demotes hash ids to the "" sentinel.
    const next = buildEgressViewRows(conversation, systemText);
    // #8953 identity-only reconcile: absorb a resend onto its ledger row by rid
    // ONLY (leading rid tag or r<rid> bytes.id, content as confirmation). An h_
    // id or an identity-less row is a hard fault — no content-guessing fallback.
    reconcileEchoedOrphans(sessionId, prev, next);
    // #8767 (owner ruling 2026-12-17): the ledger freeze (applyEgressFreeze)
    // is retired — row identity is the rid alone. The diff's rid-first pass
    // (#8774) + structural matching locate the rows; the no-U contract below
    // drops any non-system U a drifted resend would produce. Nothing is
    // paired or frozen before the diff anymore.
    // ridHighWater: row ids (2026-11-28: = message numbers) continue from
    // the flow's MAX(rid) — ids never reuse, a retired row's rid stays
    // spent forever, and an I takes a FRESH number above every number ever
    // issued — the old cited-number collision class is impossible.
    // #8774: rid-first identity. A reanchor (create) turn that declares NO row
    // identities retires every existing row and enters the create's rows fresh;
    // a turn whose rows carry rid tags keeps their identity (tagged rows keep
    // their rid, rows the create does not cite retire via the D-run).
    // #8908: the record leg's per-row upsert REPLACES diffEgressView's full
    // structural diff on the NORMAL (non-reanchor) path. Each next row binds to
    // its prev counterpart BY RID ALONE (the leading acp tag's declared rid,
    // else the server-issued r<rid> the ingress leg stamped onto the row); a
    // bound row whose bytes changed emits U, an unbound row enters fresh (I)
    // above the frontier with a dense/monotonic/never-reused rid. NO D is ever
    // emitted here — a row the client trimmed simply leaves the next view and
    // is NEVER traversed, so the old D-gate's "the client deleted history it
    // was told to keep" fault (#8098) is retired with it (issue #8908 pt 5).
    // Retirement (D) is produced ONLY by the compress fold (#8896). The rid
    // allocation + the three binding guards (msgid agreement, #8841 direction,
    // #8841 fork cutoff) mirror diffEgressView exactly, so the number the
    // ingress leg handed the kernel IS the number this leg claims.
    //
    // The REANCHOR (envelope cmd=create) path keeps diffEgressView's
    // force-retire: a create round re-anchors the session, retiring the prior
    // round's rows (D-run) and re-entering the create's rows fresh. The upsert
    // emits no D, so it cannot express a re-anchor; reanchor rounds are rare
    // (create-bootstrap re-prepare only) and keep the well-tested diff.
    // #8908: a fork child's FIRST turn also re-anchors — it copies the parent's
    // whole flow (ruling 7439), so the parent tail past the fork point must be
    // force-retired. The mark is honoured only while the live egress_base_rid is
    // still the fork point (the first ack moves it on → self-limiting).
    const forkPointRid = forkReanchorPending.get(sessionId);
    const forkFirstTurn = forkPointRid !== undefined && store.getEgressBaseRid?.(sessionId) === forkPointRid;
    const reanchor = args.reanchor === true || forkFirstTurn;
    // #8908 pt 3: the COMPRESS FOLD booking is the ONE writer that retires rows, so
    // it keeps the full diff (D-run + summary I); every other round uses the no-D
    // per-row upsert. reanchor (create) also keeps the diff — its force-retire cannot
    // be expressed by an upsert.
    const useDiff = reanchor || args.fold === true;
    // #8908: the #8841 fork cutoff (sessions.egress_base_rid = the client ack
    // watermark) guards CLIENT binds — a fork child must never bind a fresh row onto
    // a post-fork-point occurrence. The COMPRESS FOLD BOOKING is not a client bind:
    // it is the server re-recording the session's OWN folded view, binding the
    // survivors (head/tail) by rid and retiring the covered cells. Applying the ack
    // cutoff here would reject any survivor whose rid sits above the ack (the tail,
    // after a fold) and re-mint it to a fresh rid — which the snapshot filter then
    // drops, losing the tail. So the fold binds by rid ALONE, with no cutoff.
    const matchCutoffRid = args.fold === true ? undefined : (store.getEgressBaseRid?.(sessionId) ?? undefined);
    const ops = useDiff
        ? diffEgressView(prev, next, store.egressStateMaxRid?.(sessionId) ?? 0, { reanchor, matchCutoffRid })
        : upsertEgressRows(prev, next, store.egressStateMaxRid?.(sessionId) ?? 0, { matchCutoffRid });
    // 2026-12-10 (owner ruling — previous_response_id as identity anchor): the chain
    // anchor guard. A declared chain turn whose record diff would rewrite or
    // retire existing rows fails HERE — atomically, before any write, nothing
    // recorded — with the same 400-class treatment as the re-base guard above
    // (recovery: resend the full input without previous_response_id; the WS
    // lane's existing contract). The system row is exempt: its U is a
    // controlled update (the armed gate's only allowed U), never corruption.
    // Precedes the armed gate: this precise 400-class fault supersedes the
    // invariant assertion's 500 for the chain-declaration case.
    // #8774 (review B Minor-1): a REANCHOR turn is exempt. reanchor=true
    // means the diff is a server-side re-anchor, not a client-driven
    // tail-only chain record. The reanchor kind that reaches record with a
    // non-empty prev is the create bootstrap's internal re-prepare rounds
    // (the create fence serializes genuine creates under the session lock,
    // and a mid-session create faults envelope_create_not_first before
    // record). Round 1 of such a turn was never served, so retiring its
    // rows cannot break the client's chain view — and the guard's recovery
    // ("resend without previous_response_id") is unactionable on a create
    // anyway (the fence rejects the resend). Pre-fix, a create carrying
    // previous_response_id whose payload needed a preflight fold faulted 400
    // chain_anchor_unresolved on the in-pipeline re-prepare's force-retire
    // D-run — a false positive this PR introduced. The reachable re-prepare
    // is runPrepare(true) (the #5974 corrective probe / fold rebuild in
    // src/server.ts — isReprepare=true bypasses the create fence); since
    // #8784 the overflow-refold re-run carries isReprepare=true too (the
    // runPreparedPipeline thread in src/server/handle.ts), re-injecting its
    // envelope so record sees the client id channel — pre-fix the re-run ran
    // envelope-less and faulted envelope_required at record (the create fence
    // was never the blocker; with env undefined the fence block is skipped).
    // Client-driven chain
    // turns (reanchor=false) still fault exactly as the 2026-12-10 ruling
    // demands. #8921: the kernel's own emergency-truncation clip is exempt
    // from the U clause here exactly as it is at the armed gate below —
    // server-side rendering, not client drift; blocking it would reproduce
    // the permanent-500 loop on chain-declared sessions (the guard's
    // recovery advice does not stop the latch from re-clipping next turn).
    if (
        args.chainDeclared === true
        && args.reanchor !== true
        && ops.some((op) => op.type === "D" || (op.type === "U" && op.msgid !== EGRESS_SYSTEM_MSGID && !isServerIdMigrationU(op, prev) && !isTagOnlyU(op, prev) && !isKernelTruncationU(op, args.truncatedRids)))
    ) {
        throw new EgressChainAnchorError(
            `previous_response_id chain declaration unverifiable (no response-id registry exists server-side) and recording this turn would rewrite or retire existing ledger rows (session ${sessionId}) — the ledger is NOT re-based on a chain tail; nothing was recorded, recovery is to resend the full input without previous_response_id`,
        );
    }
    // Non-system U handling (ruling 2026-12-18, egress rid-only): the
    // unconditional drop is GONE — a diff-produced U is WRITTEN like any other
    // op. Armed lanes reject a non-system U upstream (assertEgressOpsInvariants
    // throws EgressInvariantFaultError: accepted bytes are frozen); record-only
    // lanes record it. The system row (rid 0) is the designed cache-anchor
    // refresh and is never an error.
    // #8856 echo shape: a U whose bytes are CONTENT-equal to the ledger row —
    // only the tag layer differs (the client echoes the clean wire; the ledger
    // row carries its record-time citation tag) — is the EXPECTED echo shape,
    // not drift. Writing it is a pure no-op (stampEgressOpCitations below
    // re-mints the same tag), so it is dropped here to keep the batch clean and
    // to keep it from tripping the armed U-check. Real content drift is NOT
    // dropped: it reaches the armed gate (throw) or record-only (written), per
    // ruling ①. A pure h_→r<rid> id migration is also not content-equal, so it
    // survives to the armed gate, where isServerIdMigrationU exempts it.
    ops.splice(0, ops.length, ...ops.filter((op) => !isTagOnlyU(op, prev)));
    // #8856 (owner ruling 2026-12-18): mint the citation tag into the batch's
    // recorded bytes and assert the owner's two invariants BEFORE any write —
    // the tag's rid IS this diff's rid (the issue's stamped-vs-recorded
    // off-by-one is impossible by construction), and every addressable row
    // lands tagged (req, res, orphans, separators alike). Both fault paths
    // throw before egressAppendTurn runs — nothing is written.
    stampEgressOpCitations(sessionId, ops);
    assertEgressCitationInvariant(sessionId, ops);
    // #8098: armed turns hard-assert the op batch BEFORE anything is written
    // (a non-system U is rejected — the restored U check at the top of
    // assertEgressOpsInvariants; D only fold-or-reanchor / h_ never into a
    // host-id session). A fault throws here and egressAppendTurn never runs.
    if (args.armed) {
        // #8439: memoized lazy probe for the D-gate's residue exemption —
        // only built when the store can answer; the flow is static during
        // the assertion (the batch has not been appended yet), so memoizing
        // is safe. The call goes through `store` (never a detached method
        // reference — the store method reads `this.db`).
        const compressResidue = store.egressCompressCallRecorded
            ? (() => {
                const cache = new Map<string, boolean>();
                return (msgid: string): boolean => {
                    const hit = cache.get(msgid);
                    if (hit !== undefined) return hit;
                    const value = store.egressCompressCallRecorded!(sessionId, msgid);
                    cache.set(msgid, value);
                    return value;
                };
            })()
            : undefined;
        assertEgressOpsInvariants(sessionId, prev, next, ops, args.reanchor === true, args.blockLedger, compressResidue, args.truncatedRids);
    }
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
    // #8970 (deferred req booking): when the caller armed a defer (and this
    // is not a compress fold — the fold's booking must never be rollbackable,
    // the compression already happened), the append does NOT run: the
    // fully-computed, fully-stamped batch is handed to the callback (buffered
    // as the session's pending turn — src/server/egress-pending.ts) and the
    // PROJECTED view — the replay the append would have produced — is returned
    // in its place, so the outbound rebuild consumes it exactly like a stamped
    // view. The batch lands in the flow at res-done (the caller flushes it
    // from save()); an interrupted turn never lands, and a restart drops the
    // in-memory buffer with the process.
    if (args.deferTo !== undefined && args.fold !== true) {
        const projected = ops.length === 0 ? prev : egressReplay(prev, ops, sessionId);
        args.deferTo({ ops, baseSeq, nowMs, prev, ledger: args.blockLedger, projected });
        return projected;
    }
    return appendEgressTurnBatch({ store, sessionId, ops, baseSeq, nowMs, prev, ledger: args.blockLedger });
}

/**
 * #8970: the append half of recordEgressTurn, extracted verbatim so the
 * deferred flush (save() at res-done) runs the IDENTICAL write path — same
 * CAS guard, same fold write, same block-corrupt degradation ladder. The
 * deferred path buffers the batch instead of calling this at prepare time;
 * save() calls it when the turn's res reaches done.
 */
export function appendEgressTurnBatch(args: {
    store: EgressOpLogStore;
    sessionId: string;
    ops: EgressOp[];
    /** op_seq the ops were diffed against (the CAS guard); undefined = guard off. */
    baseSeq: number | undefined;
    nowMs: number;
    /** The view the ops were diffed against (replay base). */
    prev: EgressViewRow[];
    ledger: EgressBlockLedgerInput | undefined;
}): EgressViewRow[] {
    const { store, sessionId, ops, nowMs, prev } = args;
    // discussions/8312 (the table-as-input-domain flip): with a block ledger
    // present AND a store that supports the fold write, the message batch and
    // the block batch land in ONE transaction — a fold is all-or-nothing (no
    // half-fold where the flow D'd the covered rows but the block ledger lags
    // a turn behind). A store without fold support (test shims) keeps the
    // legacy two-phase path byte-for-byte.
    const ledger = args.ledger;
    const appendFold = store.egressAppendFold;
    if (
        ledger === undefined ||
        typeof appendFold !== "function" ||
        typeof store.egressBlockView !== "function" ||
        typeof store.egressBlockAppendOps !== "function"
    ) {
        let stamped: EgressViewRow[];
        if (ops.length === 0) {
            stamped = prev;
        } else {
            stamped = store.egressAppendTurn(sessionId, ops, args.baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs);
        }
        if (ledger) ledgerEgressBlocks(store, sessionId, ledger, stamped, prev, nowMs);
        return stamped;
    }
    // The block batch is computed BEFORE the write (its coordinates resolve
    // against the stamped view the fold is about to produce — the same pure
    // replay egressAppendTurnBody runs internally, so plan and write cannot
    // diverge).
    const stampedPreview = ops.length === 0 ? prev : egressReplay(prev, ops, sessionId);
    const foldPlan = computeFoldBlockPlan(store, sessionId, ledger, stampedPreview, prev);
    if (ops.length === 0 && foldPlan === null) return prev;
    if (foldPlan === undefined) {
        // Block plane unreadable: the message batch still lands (a corrupt
        // block table must not brick the message plane); the ledger re-diffs
        // from the stored replica next turn — the warn already fired in the
        // plan computation.
        if (ops.length === 0) return prev;
        return store.egressAppendTurn(sessionId, ops, args.baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs);
    }
    try {
        return appendFold.call(store, sessionId, ops, args.baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs, foldPlan);
    } catch (err) {
        if (foldPlan !== null && err instanceof EgressBlockCorruptError) {
            // The block batch itself is corrupt (duplicate I / U·D on a
            // missing target): the whole fold transaction rolled back —
            // retry the message batch alone (the guard still passes: nothing
            // moved). The block plane self-heals next turn's diff, exactly
            // as the legacy best-effort path did.
            loggerLog(
                "warn",
                `[storage] egress session=${sessionId}: fold degraded to message-plane-only (block batch rejected; self-heals next turn): ${String(err)}`,
            );
            if (ops.length === 0) return prev;
            return store.egressAppendTurn(sessionId, ops, args.baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs);
        }
        throw err;
    }
}

/** Record-at-generation seam: persist a server-generated assistant response
 *  into the egress flow the moment it is minted — before the client echoes it
 *  back. The row lands with an empty msgid (the kernel `h_…` self-hash is
 *  forbidden on the log by #8452); the stamp pass canonicalizes its bytes.id
 *  to the server-issued `r<rid>`, so the next turn's echo comes back carrying
 *  that rid and `reconcileEchoedOrphans` binds it BY RID (content as
 *  confirmation only, #8953) — the response never faults on the identity
 *  guard and never duplicates a row.
 *
 *  Appends a single row on top of the current flow view; it deliberately does
 *  NOT run the turn invariants (the row is new and an empty msgid already
 *  passes #8452). Idempotency is the stamp pass's content-equality check (a
 *  re-save of the same reply is skipped), not this function's. Throws only on
 *  a genuine storage fault; callers wrap in try/catch so a recording failure
 *  never breaks the response path. */
export function recordEgressGenerationOrphanEx(args: {
    store: EgressOpLogStore;
    sessionId: string;
    /** The generated message. `id` should already be the canonical base id
     *  (baseIdOfCore); the caller sets `orphan` so buildEgressViewRows emits
     *  an empty-msgid row with this id in bytes. */
    message: EgressSourceMsg;
    nowMs: number;
    /** A new response occurrence needs its own RID, even for identical prose. */
    distinctGeneration?: boolean;
    /** Preserve projection order when an earlier part arrives after this RID was published. */
    beforeRid?: number;
}): { rid: number; tag: string | null } | null {
    const prev = args.store.egressStateView(args.sessionId);
    const built = buildEgressViewRows([{ ...args.message, orphan: true }], undefined);
    const orphanRow = built[0];
    if (orphanRow === undefined) return null;
    // Idempotent: a retry of save() must not duplicate the row. If this exact
    // orphan (same canonical id + content bytes) is already in the flow, skip.
    // #8856: tag-aware — the ledger's copy carries its record-time citation
    // tag, the retry's freshly-built row does not; equality ignores the tag
    // layer. The id needle keeps the scan cheap (string includes over the
    // view); content equality only runs on id-matching rows.
    // The stored row's id was rewritten to `r<rid>` at stamp time (owner
    // directive 2026-12-19: a res row's identity is its rid), so the retry's
    // content compare ignores the server-managed id (egressEchoContentEq).
    // distinctGeneration (#8944): a new response occurrence needs its own RID
    // even for identical prose — skip the idempotency skip then.
    if (!args.distinctGeneration &&
        prev.some((r) => r.bytes === orphanRow.bytes || egressEchoContentEq(r.bytes, orphanRow.bytes))) {
        return null;
    }
    const before = args.beforeRid === undefined ? prev.length : prev.findIndex((row) => row.rid === args.beforeRid);
    if (before < 0) return null;
    const next = [...prev.slice(0, before), orphanRow, ...prev.slice(before)];
    const ops = diffEgressView(prev, next, args.store.egressStateMaxRid?.(args.sessionId) ?? 0);
    if (ops.length === 0) return null;
    // #8856: mint the citation tag into the batch and assert the owner's two
    // invariants before any write — the res row lands tagged with its own rid
    // like every addressable row (issue 1: the res paths were the untagged
    // ones). Throws before the append; save()'s caller catches (best-effort).
    stampEgressOpCitations(args.sessionId, ops);
    assertEgressCitationInvariant(args.sessionId, ops);
    for (const op of ops) {
        if (op.type === "I" && op.ts === undefined) op.ts = args.nowMs;
    }
    args.store.egressAppendTurn(args.sessionId, ops, args.store.egressStateMaxSeq(args.sessionId), args.nowMs);
    // #8759/#8920: the rid this capture mints into the flow-table row (the row's
    // op-log identity), plus the record-time acp tag now stamped into that row's
    // bytes. #8920 surfaces the tag so the res wire can carry it back to the
    // client — the client reads each message's rid off the response instead of
    // the flow table. The tag is EXTRACTED from the stamped bytes, not recomputed,
    // so the wire tag is byte-identical to the row's tag. On the #8920
    // early-mint streaming path, folding the full reply keeps that first tag.
    // Returned so save() can tell whether the reply was captured (the
    // response-time recordEgressReply fallback fires only when this is null).
    // null when nothing was recorded (idempotent skip / empty row).
    for (const op of ops) {
        if (op.type === "I" && op.rid > 0) {
            let tag: string | null = null;
            try {
                const rec = JSON.parse(op.bytes) as { text?: unknown };
                if (typeof rec.text === "string") {
                    const m = LEADING_ACP_TAG_RE.exec(rec.text);
                    if (m !== null) tag = m[0];
                }
            } catch {
                // tag extraction is best-effort; the rid is the contract.
            }
            return { rid: op.rid, tag };
        }
    }
    return null;
}

/** The established #8759/#8856 contract: record the generated reply as an
 *  empty-msgid orphan and return the rid it was minted with, or `null` when
 *  nothing was recorded (idempotent skip / empty row). #8920 callers that also
 *  need the record-time acp tag for the res wire use
 *  `recordEgressGenerationOrphanEx` (same call, richer return); this wrapper
 *  keeps the original `number | null` signature intact. */
export function recordEgressGenerationOrphan(args: {
    store: EgressOpLogStore;
    sessionId: string;
    message: EgressSourceMsg;
    nowMs: number;
}): number | null {
    const recorded = recordEgressGenerationOrphanEx(args);
    return recorded === null ? null : recorded.rid;
}

/**
 * #8970 (deferred booking): mint the res wire tag for a SPECULATIVE rid without
 * booking anything. mintEarly on a deferred turn must put a tag on the wire at
 * the FIRST text chunk (the client reads the res rid from the response —
 * #8920), but the row itself only lands at save() together with the req batch.
 * The tag is computed with the EXACT formula stampEgressOpCitations uses for a
 * res I row (same tokens, same classifyType, same acpTag arguments), so when
 * save() pre-stamps the message text with this tag, the stamp pass's
 * canonical-skip (declared rid === op.rid && dir="res") keeps it byte-identical
 * to what the row would have been minted with — the wire tag and the stored
 * row tag can never drift.
 *
 * Returns null when the message produces no view row (the caller then mints no
 * tag — the response carries no res rid, same as a failed early mint).
 */
export function mintEgressResTag(message: EgressSourceMsg, rid: number): string | null {
    const built = buildEgressViewRows([{ ...message, orphan: true }], undefined);
    const row = built[0];
    if (row === undefined) return null;
    let rec: Record<string, unknown>;
    try {
        rec = JSON.parse(row.bytes) as Record<string, unknown>;
    } catch {
        return null;
    }
    const text = typeof rec.text === "string" ? rec.text : "";
    const tokens = defaultCountTokens(text) + thinkingTokenValue(typeof rec.thinkingTokens === "number" ? rec.thinkingTokens : undefined);
    return acpTag(indexToRef(rid), tokens, classifyType(rec as unknown as CoreMessage), undefined, "res");
}

/**
 * #8920 (early mint — the skeleton's "update回来" half): REWRITE an existing
 * orphan row's bytes IN PLACE, the counterpart to recordEgressGenerationOrphanEx
 * for the streaming path. When the reply's rid is minted at the FIRST text chunk
 * (mintEarly records a PARTIAL row so the wire can prepend the tag in real time
 * instead of buffering the whole turn), the end-of-turn save() must fold the
 * FULL reply into that SAME row. Appending would NOT do it: the RID-only diff
 * (egress-state.ts 2026-12-18) binds a row by the rid its leading tag declares,
 * so an appended full row (same declared rid) finds the early row already bound
 * and enters FRESH under a NEW rid — the wire tag would then point at the
 * partial early row while the full text landed on a different rid. This
 * function instead REPLACES the row identified by `rid` (keeping its rid and
 * msgid) so diffEgressView emits ONE U (rid unchanged, bytes partial→full).
 * Preserve the original citation prefix, including its mint-time token count.
 *
 * Returns true when the row was rewritten (or its bytes were already current),
 * false when no live row carries `rid` (the caller then falls back to a plain
 * append). Best-effort like the orphan recorder: a storage fault may propagate
 * EITHER as an EgressInvariantFaultError (the owner's citation assertion) OR as
 * a plain error (transient DB faults such as SQLite BUSY / disk-full). Callers
 * wrap in try/catch — EIF is logged loudly (and rethrown on the save path per
 * the #8856 policy), non-invariant faults are logged at warn — so a recording
 * failure never breaks the response path.
 */
export function updateEgressOrphanRowBytes(args: {
    store: EgressOpLogStore;
    sessionId: string;
    rid: number;
    message: EgressSourceMsg;
    nowMs: number;
}): boolean {
    const prev = args.store.egressStateView(args.sessionId);
    const built = buildEgressViewRows([{ ...args.message, id: `r${args.rid}`, orphan: true }], undefined);
    const fullRow = built[0];
    if (fullRow === undefined) return false;
    let found = false;
    const next = prev.map((r) => {
        if (r.rid === args.rid && !found) {
            found = true;
            // Keep the early row's rid + msgid (the identity the wire tag already
            // points at); replace only the recorded bytes with the full reply.
            const old = JSON.parse(r.bytes) as { text?: string };
            const tag = args.message.contentType === "tool-call" ? undefined : LEADING_ACP_TAG_RE.exec(old.text ?? "")?.[0];
            // The first SSE frame already published this exact tag. In
            // particular its token count describes the record at mint time.
            const bytes = tag === undefined ? fullRow.bytes : JSON.stringify({
                ...JSON.parse(fullRow.bytes), text: `${tag}\n${args.message.text ?? ""}`,
            });
            return { ...fullRow, bytes, rid: args.rid, msgid: r.msgid };
        }
        return r;
    });
    if (!found) return false;
    const maxRid = typeof args.store.egressStateMaxRid === "function" ? args.store.egressStateMaxRid(args.sessionId) : 0;
    const ops = diffEgressView(prev, next, maxRid);
    if (ops.length === 0) return true; // bytes already current — nothing to fold
    stampEgressOpCitations(args.sessionId, ops);
    assertEgressCitationInvariant(args.sessionId, ops);
    args.store.egressAppendTurn(args.sessionId, ops, args.store.egressStateMaxSeq(args.sessionId), args.nowMs);
    return true;
}

/** The block-plane half of a fold write (discussions/8312), computed BEFORE
 *  the write: the diff between the stored block replica and the snapshots
 *  the stamped view implies. `undefined` = the block plane is unreadable
 *  (warned; the caller still lands the message batch — a corrupt block
 *  table must not brick the message plane; the ledger re-diffs from the
 *  stored replica next turn). `null` = nothing to write. Otherwise the
 *  ready-to-append batch plus its kstate residual sidecar. */
function computeFoldBlockPlan(
    store: EgressOpLogStore,
    sessionId: string,
    ledger: EgressBlockLedgerInput,
    view: EgressViewRow[],
    prevView: EgressViewRow[],
): EgressFoldBlockWrite | null | undefined {
    if (typeof store.egressBlockView !== "function") return undefined;
    try {
        // 2026-12-04 (#8242, owner ruling: coords computed ONCE at birth) —
        // an existing block CARRIES its stored startSeq/endSeq forward; only
        // a fresh block (I) resolves against the flow views. Re-resolving
        // every turn collapses the coords to 0/0 once the covered rids are
        // D-retired (they are one-shot), emitting a spurious U per turn and
        // clobbering the birth coords in the materialized state.
        const prev = store.egressBlockView(sessionId);
        const current = buildEgressBlockSnapshots(ledger, view, prevView, prev);
        const ops = diffBlockSet(prev, current);
        if (ops.length === 0) return null;
        return { ops, kstateJson: serializeKstateResidual(ledger.state) };
    } catch (err) {
        loggerLog(
            "warn",
            `[storage] egress session=${sessionId}: block ledger unreadable this turn (message plane still recorded; self-heals next turn): ${String(err)}`,
        );
        return undefined;
    }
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
    /** #8098: the pre-turn live view — ids D-retired by THIS turn (the fold
     *  shape) still resolve their one-shot rids against it, so the block
     *  plane's seq bounds join the flow clock instead of staying 0/0. */
    prevView: EgressViewRow[],
    nowMs: number,
): void {
    if (typeof store.egressBlockView !== "function" || typeof store.egressBlockAppendOps !== "function") return;
    try {
        // 2026-12-04 (#8242, owner ruling: coords computed ONCE at birth) —
        // an existing block CARRIES its stored startSeq/endSeq forward; only
        // a fresh block (I) resolves against the flow views. Re-resolving
        // every turn collapses the coords to 0/0 once the covered rids are
        // D-retired (they are one-shot), emitting a spurious U per turn and
        // clobbering the birth coords in the materialized state.
        const prev = store.egressBlockView(sessionId);
        const current = buildEgressBlockSnapshots(ledger, view, prevView, prev);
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
