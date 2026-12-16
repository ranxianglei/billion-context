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

import { diffEgressView, egressReplay, egressStructKeys, EgressStateCorruptError, EGRESS_SYSTEM_MSGID, EGRESS_H_ROOT_RE, EgressIdentityFaultError, EgressChainAnchorError, type EgressDirection, type EgressOp, type EgressViewRow } from "./egress-state.js";
import { buildEgressBlockSnapshots, diffBlockSet, serializeKstateResidual, EgressBlockCorruptError, type EgressBlockLedgerInput, type EgressBlockOp, type EgressBlockSnapshot } from "./egress-block.js";
import type { EgressFoldBlockWrite } from "./egress-fold.js";
import { log as loggerLog } from "../logger.js";
import { elementOfCore, renderCoreId } from "../msgid-pin.js";
import { refToIndex } from "../../kernel/src/refs.js";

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
 * freeze semantics make impossible by construction (an update op on a
 * non-system row; a ledger row vanishing from the view without a fold or a
 * reanchor). Firing means the RECORD path itself regressed, or a client is
 * deleting history it was told to keep — fail the turn loudly (500) instead
 * of silently corrupting the ledger. */
export class EgressInvariantFaultError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EgressInvariantFaultError";
    }
}

/** #8098 (owner ruling 2026-12-02, "客户端实际上不应该做任何比对 直接发送
 * msgid"): the ledger FREEZE. Runs on EVERY recorded turn — armed (the
 * plugin lanes that promised the identity contract — pinned/envelope
 * clients) and record-only alike. 2026-12-16 owner ruling (the proxy U
 * work): a U row in the egress table is an ERROR, so record-only turns
 * freeze too — a generic client's copy may drift (its own edits, the host
 * re-serializing tool arguments, the kernel re-stamping sidecars between
 * generation and echo), the ledger's bytes win and the drift is dropped +
 * logged, never recorded as a U. What differs by mode is ONLY the
 * identity-reuse treatment: an armed turn 400s (EgressIdentityFaultError,
 * forcing a reanchor); a record-only turn must not brick a generic client
 * (the #8450 lesson), so the ledger's identity wins on the row instead
 * (logged). The owner model: once the server accepted a row, the row is
 * FROZEN — the client resends ids (not content) and may not change
 * accepted bytes, and only an explicit client update would produce a U
 * (envelope v1 has no update command — a non-system U is therefore
 * impossible by design). So:
 *
 *  - a next row that already exists in the ledger (matched on the FULL WIRE
 *    id — the element msgid, or its #pN part rendered from the INT part_num
 *    column, renderCoreId(msgid, partNum)), same (role, type), bytes drifted
 *    → the row is FROZEN: the ledger's bytes win and the client's drift is
 *    dropped. The next row is
 *    rewritten to the ledger bytes BEFORE the diff, so the diff sees equal
 *    bytes and emits no U — replay stays exact and the upstream prefix is
 *    byte-stable no matter how the client's copy drifted (a drifted client
 *    byte can never reach the model).
 *  - same wire id, same CONTENT, only the volatile sidecar drifted (the
 *    kernel restamps wireIndex/ts/ledgerSeq on every request and history
 *    positions shift on nudge/fold) → NOT client drift: the row is FROZEN
 *    to the ledger bytes (the sidecar is never consulted — freezing, not
 *    adopting: an adopted drift would surface as a U op and the U-gate
 *    would 500), so no warn fires (T1 review finding 3: a raw-byte
 *    comparison misdiagnosed server-side restamping as perpetual client
 *    freeze).
 *  - same wire id, DIFFERENT (role, type)        → EgressIdentityFaultError
 *    (400) on an armed turn: the id was REUSED for a different message (the
 *    #8098 f81c9761/995a1de2 shape — a tool result's id re-minted onto a new
 *    assistant message). Recording it would overwrite the live row and lose
 *    content; the 400 forces a reanchor instead. On a record-only turn the
 *    client must not be bricked (#8450): the row is synced to the LEDGER's
 *    (role, type, bytes) and the re-mint is logged once.
 *  - structural key moved but the element SURVIVES in the same
 *    (role, type, contentType) family             → reshape, not reuse: a
 *    volatile part drop (the host converter sends reasoning_content only for
 *    the LATEST turn) collapses a split element onto one row; the record
 *    emits D (part-trim-exempt) + I, append-only. Identity reuse ACROSS
 *    families (a tool result's id re-minted onto assistant text, a different
 *    contentType on a live ordinal) still faults on an armed turn (#8098); a
 *    record-only turn records it as D + I instead (append-only, nothing
 *    overwritten) — dropping the fault is what keeps generic clients alive.
 *
 * Rows absent from the ledger are left alone — the post-diff gates
 * (assertEgressOpsInvariants) check the ones that enter as I. */
function applyEgressFreeze(sessionId: string, prev: EgressViewRow[], next: EgressViewRow[], faults: boolean): void {
    if (prev.length === 0) return;
    // #8351: match rows by STRUCTURAL identity (msgid + toolCallId, or msgid +
    // element shape + contentType), NOT the positional (msgid, partNum). A
    // positional key shifts every following part's ordinal when a volatile
    // part (reasoning) is dropped, so a compress-call row matched the TEXT
    // row's key and had its bytes overwritten with the text's — the call then
    // mismatched in the diff and was retired as a D. Structural matching keeps
    // each row aligned to its own ledger row across a re-shift (the diff's
    // spine keys with the same egressStructKeys).
    const prevKeys = egressStructKeys(prev);
    // Rows in one group share a structural key (a split element's head and
    // #pN siblings) — pair them by ARRIVAL ORDER within the group (the diff's
    // spine pairs the same group by occurrence), not first-wins: first-wins
    // froze every sibling onto the group's first ledger row — the sibling's
    // bytes were replaced with the head's, and the diff then saw a byte-drift
    // U (or, on a single→split reshape, an unmatched key landing on a live
    // (msgid, partNum) and a spurious identity 400).
    const ledgerByKey = new Map<string, EgressViewRow[]>();
    const ledgerByWirePosition = new Map<string, EgressViewRow[]>();
    const ledgerByElement = new Map<string, Array<{ row: EgressViewRow; key: string }>>();
    for (let i = 0; i < prev.length; i++) {
        const row = prev[i];
        const group = ledgerByKey.get(prevKeys[i]);
        if (group) group.push(row);
        else ledgerByKey.set(prevKeys[i], [row]);
        if (row.msgid !== EGRESS_SYSTEM_MSGID) {
            const positionKey = `${row.msgid}\u0000${row.partNum ?? 0}`;
            const existing = ledgerByWirePosition.get(positionKey);
            if (existing) existing.push(row);
            else ledgerByWirePosition.set(positionKey, [row]);
            const entries = ledgerByElement.get(row.msgid);
            if (entries) entries.push({ row, key: prevKeys[i]! });
            else ledgerByElement.set(row.msgid, [{ row, key: prevKeys[i]! }]);
        }
    }
    const ledgerCursor = new Map<string, number>();
    const nextKeys = egressStructKeys(next);
    for (let i = 0; i < next.length; i++) {
        const row = next[i];
        // The system row is the ONE designed exception: its byte change is
        // the cache-anchor refresh (a +U carrying the new system text —
        // owner-confirmed 2026-12-02). Freeze only client-message rows.
        if (row.msgid === EGRESS_SYSTEM_MSGID) continue;
        let led: EgressViewRow | undefined;
        const group = ledgerByKey.get(nextKeys[i]);
        if (group) {
            const occ = ledgerCursor.get(nextKeys[i]) ?? 0;
            if (occ < group.length) {
                led = group[occ];
                ledgerCursor.set(nextKeys[i], occ + 1);
            }
        }
        if (led === undefined) {
            // Structural identity may legitimately change (a volatile part is
            // removed and the following `#pN` ordinals shift). But when an
            // UNMATCHED incoming row lands on the same element+ordinal as an
            // accepted row with a different structural key, the host reused an
            // identity rather than reshaping the element (#8098 collision).
            const candidates = ledgerByWirePosition.get(`${row.msgid}\u0000${row.partNum ?? 0}`);
            // "" is the SERVER-ISSUED placeholder identity, not a client-supplied
            // wire id: several messages legitimately share it (every distinct tool
            // result of an idless lane carries it; the real identity is the
            // dispatched rid + structural key). The #8098 gate only speaks to a
            // host REUSING ITS OWN id, so it must not fire on "" rows — otherwise
            // the second tool result of any multi-tool turn 400s. The diff's
            // structural-key + occurrence matching records those rows correctly.
            if (row.msgid !== "" && candidates && candidates.length > 0) {
                // Before faulting: is this a LEGITIMATE RESHAPE of the element?
                // The host's converter drops volatile parts on re-send (pi sends
                // reasoning_content only for the LATEST assistant turn — the
                // D-gate's part-trim carve-out documents the same wire quirk),
                // collapsing a split element onto one row: the structural key
                // moves (split→single) so the occurrence queue cannot pair it,
                // but the incoming row is still the element's own message — the
                // same (role, type, contentType) family as a ledger row. That is
                // a reshape, not a reuse: the record emits D (part-trim-exempt)
                // + I, append-only, nothing overwritten; the incoming
                // kernel-canonical bytes stand (freezing to the retired part's
                // bytes would stamp a stale #pN id onto the single row). A reuse
                // ACROSS families (tool result → assistant text, a different
                // contentType on a live ordinal) still faults (#8098).
                const entries = ledgerByElement.get(row.msgid);
                const nextKey = nextKeys[i]!;
                const nextKeyCt = nextKey.slice(nextKey.lastIndexOf("\u0000") + 1);
                const reshape =
                    entries !== undefined &&
                    entries.some(
                        (e) =>
                            e.row.role === row.role &&
                            e.row.type === row.type &&
                            e.key.slice(e.key.lastIndexOf("\u0000") + 1) === nextKeyCt,
                    );
                if (!reshape && faults) {
                    const candidate = candidates[0]!;
                    throw new EgressIdentityFaultError(
                        `wire id "${renderCoreId(row.msgid, row.partNum ?? 0)}" was reused for a different message (ledger row: ${candidate.role}/${candidate.type}, incoming: ${row.role}/${row.type}) — refusing to overwrite the live row (400 → reanchor)`,
                    );
                }
            }
            continue;
        }
        if (led.bytes === row.bytes) continue;
        if (led.role !== row.role || led.type !== row.type) {
            if (!faults) {
                // Record-only: the ledger's identity wins. Sync the row to the
                // ledger (role/type/bytes) and log once — adopting the client's
                // copy would emit a non-system U (forbidden: 2026-12-16 owner
                // ruling, U in the table is an error), and 400-ing would brick
                // the generic client (the #8450 lesson).
                row.role = led.role;
                row.type = led.type;
                row.bytes = led.bytes;
                const rk = `${sessionId}\u0000${renderCoreId(row.msgid, row.partNum ?? 0)}`;
                if (!EGRESS_DRIFT_LOGGED.has(rk)) {
                    if (EGRESS_DRIFT_LOGGED.size >= 4096) EGRESS_DRIFT_LOGGED.clear();
                    EGRESS_DRIFT_LOGGED.add(rk);
                    loggerLog("warn", `[storage] egress session=${sessionId}: wire id "${renderCoreId(row.msgid, row.partNum ?? 0)}" was re-minted onto a different message (ledger: ${led.role}/${led.type}, incoming row dropped) — FROZEN to the ledger identity (record-only; no fault, no U)`);
                }
                continue;
            }
            throw new EgressIdentityFaultError(
                `wire id "${renderCoreId(row.msgid, row.partNum ?? 0)}" was reused for a different message (ledger row: ${led.role}/${led.type}, incoming: ${row.role}/${row.type}) — refusing to overwrite the live row (400 → reanchor)`,
            );
        }
        // Sidecar-only drift (wireIndex/ts/ledgerSeq restamped, content
        // identical) is the kernel's own doing — the kernel re-stamps these
        // on EVERY request (wirePinGroups, the P4 fix), so the stored value
        // is never consulted: freeze it without warning. (Freezing, not
        // adopting: an adopted drift would surface as a U op, and the U-gate
        // correctly 500s on any non-system byte change — the sidecar must
        // not be the reason a folded session dies.)
        const ckLed = egressContentKey(led.bytes);
        const ckNext = egressContentKey(row.bytes);
        if (ckLed !== undefined && ckLed === ckNext) {
            row.bytes = led.bytes;
            continue;
        }
        row.bytes = led.bytes; // frozen: ledger bytes win, client drift dropped
        if (!EGRESS_DRIFT_LOGGED.has(`${sessionId}\u0000${renderCoreId(row.msgid, row.partNum ?? 0)}`)) {
            if (EGRESS_DRIFT_LOGGED.size >= 4096) EGRESS_DRIFT_LOGGED.clear();
            EGRESS_DRIFT_LOGGED.add(`${sessionId}\u0000${renderCoreId(row.msgid, row.partNum ?? 0)}`);
            loggerLog("warn", `[storage] egress session=${sessionId}: wire id "${renderCoreId(row.msgid, row.partNum ?? 0)}" drifted from the accepted ledger bytes — FROZEN (ledger bytes win; the client's copy can no longer corrupt the ledger or the upstream prefix)`);
        }
    }
}

// One warn per (session, wire id) — a chronically drifting client must not
// log-spam; the SET is the signal that drift happened at all.
const EGRESS_DRIFT_LOGGED = new Set<string>();
// One warn per (session, rid) for the record-only U drop (the freeze/diff
// pairing divergence) — round-4 review F4: a session-keyed warn hid a
// recurrence (run3: 17 divergences collapsed into ONE line); per-rid keys
// keep repeats visible while still bounding the log.
const EGRESS_U_DROP_LOGGED = new Set<string>();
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
 *  U — a non-system update can no longer exist (the freeze drops every
 *      non-system byte drift before the diff; envelope v1 has no update
 *      command). One firing = the record path itself regressed →
 *      EgressInvariantFaultError (500). The system row is EXEMPT (its byte
 *      change is the designed cache-anchor refresh — owner-confirmed).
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
 *  bytes. Used by the record-at-generation reconcile pass: an orphan row is
 *  stored with an EMPTY msgid but its canonical id in bytes.id, so when the
 *  client echoes the row back the kernel-minted `h_…` msgid can be matched
 *  against this value and blanked. Returns undefined for non-object bytes
 *  (the system row) or rows without a string id. */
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
/** The ClusterCounter-suffix-free BASE of a kernel h_ id: `h_<16hex>[_N]` →
 *  `h_<16hex>`. The generation-side orphan records the BASE id (baseIdOfCore),
 *  while the echoed row's msgid carries whatever `_<N>` ordinal the next
 *  converter pass assigned over the WHOLE resent conversation — the two counts
 *  need not agree, so the reconcile compares BASES. The base is a content
 *  hash, so base-matching is content-exact (distinct content → distinct base);
 *  the `_<N>` suffix only ever disambiguates duplicate content. */
const EGRESS_H_BASE_RE = /^(h_[0-9a-f]{16})(?:_\d+)?$/;
function egressHBase(id: string): string {
    const m = EGRESS_H_BASE_RE.exec(id);
    return m !== null ? m[1]! : id;
}
/** Record-at-generation reconcile pass. An assistant response recorded the
 *  moment it was generated (before the client ever sees it) is stored with an
 *  EMPTY msgid — the server has no client identity for it yet, and the
 *  kernel's self-generated `h_…` content-hash id is forbidden on the op log
 *  (#8452). When the NEXT turn echoes that row back, the kernel mints its
 *  `h_…` id from the content and the client sends it as the row's msgid. This
 *  pass blanks that echoed msgid WHEN — and ONLY when — it equals the
 *  bytes.id of a recorded empty-msgid orphan: the structural-key match then
 *  treats the echoed row as the SAME row (no spurious U/I), and the `h_…` id
 *  never reaches the log. Narrow by construction: an echoed `h_…` with no
 *  recorded orphan counterpart is left untouched, so the #8098-7/-8 hard
 *  fault (a degraded/disconnected turn's self-hash with nothing to reconcile
 *  against) still fires downstream.
 * 2026-12-16 (#8774): the `direction` column now carries the req/res meaning
 * EXPLICITLY — the msgid "" sentinel means only "no client identity" (a
 * server-generated orphan AND an idless client row alike). This pass stays
 * exactly as narrow as before: an idless lane's rows never carry a rid tag,
 * so bytes.id remains the only handle that recognizes an echoed row — and it
 * must keep matching BOTH kinds (narrowing it to 'res' rows would fault every
 * idless session's echo with a 400). The matched row keeps the orphan's
 * recorded direction ('res') — the diff emits no op for it, so a row's birth
 * direction is never rewritten. Mutates `next` in place. */
function reconcileEchoedOrphans(prev: EgressViewRow[], next: EgressViewRow[]): void {
    const orphanIds = new Set<string>();
    for (const row of prev) {
        if (row.msgid === "") {
            const bid = egressRowBytesId(row.bytes);
            if (bid !== undefined) orphanIds.add(egressHBase(bid));
        }
    }
    if (orphanIds.size === 0) return;
    for (const row of next) {
        if (row.msgid !== EGRESS_SYSTEM_MSGID && EGRESS_H_ROOT_RE.test(row.msgid) && orphanIds.has(egressHBase(row.msgid))) {
            row.msgid = "";
        }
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
): void {
    for (const op of ops) {
        if (op.type === "U" && op.msgid !== EGRESS_SYSTEM_MSGID) {
            throw new EgressInvariantFaultError(
                `unauthorized update on ledger row rid ${op.rid} (msgid ${op.msgid}) — accepted bytes are frozen; the only U is the system row`,
            );
        }
    }
    const hostIds = prev.some((r) => r.msgid !== EGRESS_SYSTEM_MSGID && !EGRESS_H_ROOT_RE.test(r.msgid));
    if (hostIds) {
        // #8098 (T1 review finding 7): a content key shared by TWO prev rows
        // (two "ok" user messages → h_x, h_x_1) is AMBIGUOUS — last-wins
        // would 400 a third identical message's remint against the wrong
        // twin (self-heals via reanchor, but burns a round). Track the
        // count and skip the twin check for ambiguous keys.
        const prevByKey = new Map<string, string>(); // content key → prev row msgid
        const keyCount = new Map<string, number>();
        for (const r of prev) {
            if (r.msgid === EGRESS_SYSTEM_MSGID) continue;
            const key = egressContentKey(r.bytes);
            if (!key) continue;
            const n = (keyCount.get(key) ?? 0) + 1;
            keyCount.set(key, n);
            if (n === 1) prevByKey.set(key, r.msgid);
            else prevByKey.delete(key); // ambiguous — never trust a twin here
        }
        for (const op of ops) {
            if (op.type !== "I" || !EGRESS_H_ROOT_RE.test(op.msgid)) continue;
            const key = egressContentKey(op.bytes);
            const twin = key ? prevByKey.get(key) : undefined;
            if (twin !== undefined && twin !== op.msgid) {
                throw new EgressIdentityFaultError(
                    `content-derived id ${op.msgid} re-minted over ledger row ${twin} (identical content, new hash id) — the request lost its envelope ids and the session is about to re-base under hash ids (400 → reanchor; bytes were not recorded)`,
                );
            }
        }
    }
    if (reanchor) return;
    // Fold coverage: every wire id any in-memory block covers (full wire-id
    // space — element msgid or #pN part id; the ledger rows store the same
    // space rendered, renderCoreId(msgid, part_num)).
    const covered = new Set<string>();
    if (blockLedger) {
        for (const b of blockLedger.state.blocks) {
            for (const id of b.effectiveMessageIds) {
                covered.add(id);
                // Tolerate either representation: a block list may carry the
                // part-level wire id (elem#pN) OR the bare element id — add
                // both so a fold covering a multi-part message covers every
                // row of it.
                const hash = id.lastIndexOf("#");
                if (hash > 0) covered.add(id.slice(0, hash));
            }
        }
    }
    // #7658 shapes (the fork e2e T2/T5/T8) — two more legitimate D sources
    // besides fold/reanchor:
    //  a) FORK / BRANCH / TRUNCATE: the run reaches the END of the prev view
    //     (the client re-pointed the session at a branch point — a forked
    //     child's first turn, pi branch selection, a host-side truncate);
    //     everything after the point retires as one suffix run.
    //  b) CLIENT-SIDE FOLD: a MIDDLE run the host folded itself (the plugin
    //     lane runs the fold host-side — pi compacts its own state and
    //     re-sends, src/plugin.ts:3714; the proxy only records). The new
    //     summary carrier is inserted EXACTLY where the run retired: its I
    //     op's `after` points at the prev row just before the run. A buggy
    //     client that silently drops a middle range and appends a fresh
    //     message does NOT flank the run (its insertion sits at the tail)
    //     → still a fault.
    const lastPrevRid = prev.length > 0 ? prev[prev.length - 1]!.rid : undefined;
    const insertAfter = new Set<number>();
    for (const op of ops) if (op.type === "I") insertAfter.add(op.after ?? -1);
    // #8098 wire-fidelity gap: a client may TRIM VOLATILE PARTS of a message
    // without deleting the message — empirically pi's openai-completions
    // converter sends reasoning_content only for the LATEST assistant turn
    // (older thinking blocks exist in the journal but never ride the wire).
    // The ledger recorded such a part as a full row (it WAS in the view when
    // minted); the next request's view lacks it → D. That is not a deletion
    // of history the client was told to keep — the message itself survives.
    // Exemption: the D'd row's ELEMENT (msgid) still has live sibling rows in
    // the next view. A whole element disappearing has no siblings → still 500.
    const nextMsgidCount = new Map<string, number>();
    for (const r of next) nextMsgidCount.set(r.msgid, (nextMsgidCount.get(r.msgid) ?? 0) + 1);
    for (const op of ops) {
        if (op.type !== "D") continue;
        if (op.end === lastPrevRid) continue; // (a) suffix run: fork/branch/truncate
        const iStart = prev.findIndex((r) => r.rid === op.start);
        if (iStart >= 0) {
            const anchorRid = iStart > 0 ? (prev[iStart - 1]!.rid ?? 0) : 0;
            if (insertAfter.has(anchorRid)) continue; // (b) flanked by the fold carrier
        }
        // The run is a contiguous slice of the prev view in VIEW order —
        // slice by index, not by numeric rid range: rids are one-shot and
        // unique but a moved row can scramble view order, where a numeric
        // range would blind-spot (start>end) or false-fire (a survivor's rid
        // between the run's endpoints).
        const iEnd = prev.findIndex((r) => r.rid === op.end);
        const rows = iStart >= 0 && iEnd >= iStart ? prev.slice(iStart, iEnd + 1) : [];
        const compressEx = egressCompressExchangeOf(rows);
        for (const r of rows) {
            if (typeof r.rid !== "number" || r.msgid === EGRESS_SYSTEM_MSGID) continue;
            if (EGRESS_H_ROOT_RE.test(r.msgid)) continue; // degraded-turn rows: free to retire
            if (r.msgid.startsWith("acp_summary_")) {
                // (e) SUMMARY CARRIER: kernel-minted row under the reserved
                // msgid prefix (validateMsgIds rejects the prefix — a client
                // can never mint or delete a carrier). Carriers are the
                // kernel's rendered projection of the block ledger; fold
                // reconciliation re-derives the carrier set (a new fold
                // supersedes/consolidates), so the retired carrier D's out
                // of the view WITHOUT its content leaving the ledger (flow
                // is append-only, the block snapshot keeps the summary).
                // The kernel's own invariant judge exempts carriers
                // ("exempt carrier=N"). One warn per (session, element):
                // T1 review finding 9 — the exemption must stay visible.
                if (!EGRESS_CARRIER_LOGGED.has(`${sessionId}\u0000${r.msgid}`)) {
                    if (EGRESS_CARRIER_LOGGED.size >= 4096) EGRESS_CARRIER_LOGGED.clear();
                    EGRESS_CARRIER_LOGGED.add(`${sessionId}\u0000${r.msgid}`);
                    loggerLog(
                        "warn",
                        `[storage] egress session=${sessionId}: ledger row rid ${r.rid} (msgid ${r.msgid}) retired — kernel summary carrier re-rendered away by fold reconciliation; NOT a client deletion`,
                    );
                }
                continue;
            }
            // (1) fold coverage — match the part-level rendered id OR the
            // bare element id: the kernel's fold rendering replaces a WHOLE
            // element with its block carrier when ANY row of it is covered,
            // so the uncovered prefix rows of a mid-element fold start (the
            // head + the parts before the range) retire with the rest.
            // #8152: fold m00023–m00075 started at 1090ecc9#p2 — the head
            // (rid 21) passed via the part→bare add below, but p1 (rid 22)
            // queried "1090ecc9#p1", missed, and faulted; the identical D
            // shape re-fires on every retry, a permanent 500 brick. `covered`
            // holds the bare id for every covered part id, so the bare check
            // below covers every row of a fold-touched element — including
            // the excluded-but-folded-siblings rows (a "protected" head whose
            // parts were folded retires with the element too).
            if (covered.has(renderCoreId(r.msgid, r.partNum ?? 0)) || covered.has(r.msgid)) continue;
            if (egressIsCompressExchangeRow(r, compressEx)) {
                // (d) COMPRESS EXCHANGE the kernel hid after its fold
                // materialized (hideConsumedCompressCalls, #3769): the
                // compress call message + its receipt leave the model view —
                // by design, not a client deletion. One warn per (session,
                // element): T1 review finding 9 — the exemption must not be
                // invisible (T3/T5 incidents, #8098).
                if (!EGRESS_COMPRESS_LOGGED.has(`${sessionId}\u0000${r.msgid}`)) {
                    if (EGRESS_COMPRESS_LOGGED.size >= 4096) EGRESS_COMPRESS_LOGGED.clear();
                    EGRESS_COMPRESS_LOGGED.add(`${sessionId}\u0000${r.msgid}`);
                    loggerLog(
                        "warn",
                        `[storage] egress session=${sessionId}: ledger row rid ${r.rid} (msgid ${r.msgid}) retired — compress-exchange row hidden by the fold (kernel hide-consumed); NOT a client deletion`,
                    );
                }
                continue;
            }
            if ((nextMsgidCount.get(r.msgid) ?? 0) > 0) {
                // (c) part-trim: the element's siblings survive — the client
                // trimmed volatile parts (pi's openai-completions converter
                // re-sends reasoning_content only for the LATEST assistant
                // turn; an earlier turn's reasoning row retires on the next
                // request). Not a message deletion — the element is still
                // alive. One warn per (session, element): T1 review finding
                // 9 — the exemption must not be invisible.
                if (!EGRESS_PARTTRIM_LOGGED.has(`${sessionId}\u0000${r.msgid}`)) {
                    if (EGRESS_PARTTRIM_LOGGED.size >= 4096) EGRESS_PARTTRIM_LOGGED.clear();
                    EGRESS_PARTTRIM_LOGGED.add(`${sessionId}\u0000${r.msgid}`);
                    loggerLog("warn", `[storage] egress session=${sessionId}: ledger row rid ${r.rid} (msgid ${r.msgid}) retired by part-trim — its element's other rows survive (volatile-part trimming, e.g. a stale reasoning row; NOT a message deletion)`);
                }
                continue;
            }
            if (compressResidue?.(r.msgid)) {
                // (f) HIDDEN-COMPRESS-EXCHANGE RESIDUE (#8439): the element's
                // compress tool-call was recorded in an EARLIER batch and has
                // since retired with the fold (exemption (d) fired then; the
                // flow is append-only, so the call row is still there to
                // prove it). The element's non-tool head survived that
                // retirement as head-only residue (split→single is a
                // structural shape change — the diff re-mints the head under
                // a fresh rid), and NOW the residue leaves the view too:
                // #651 drops closed compress-turn reasoning, or the host
                // trims volatile reasoning. Both ends are designed; neither
                // matches (a)-(e) — the exchange is not in THIS run, the
                // element has no surviving siblings, no fold block ever
                // covered the CALLER (it is outside every folded range), and
                // no carrier flanks it. Exempt: the element's whole lifecycle
                // was the compress exchange the kernel owns.
                if (!EGRESS_RESIDUE_LOGGED.has(`${sessionId}\u0000${r.msgid}`)) {
                    if (EGRESS_RESIDUE_LOGGED.size >= 4096) EGRESS_RESIDUE_LOGGED.clear();
                    EGRESS_RESIDUE_LOGGED.add(`${sessionId}\u0000${r.msgid}`);
                    loggerLog(
                        "warn",
                        `[storage] egress session=${sessionId}: ledger row rid ${r.rid} (msgid ${r.msgid}) retired — residue of a compress exchange the kernel hid earlier (its call row is in the flow history); the head survived the hide, now #651/client trimming retires it too; NOT a client deletion`,
                    );
                }
                continue;
            }
            // #8098 fault-path diagnostics: one line per distinct deletion
            // event so an unclassified drop shape is classifiable from the
            // log alone (the T3 e07d0ff8 incident dropped an element the six
            // exemptions did not cover; this dump is what makes the next such
            // event diagnosable without re-arming the session).
            if (!EGRESS_FAULT_DIAG_LOGGED.has(`${sessionId}\u0001${r.rid}:${r.msgid}`)) {
                if (EGRESS_FAULT_DIAG_LOGGED.size > 4096) EGRESS_FAULT_DIAG_LOGGED.clear();
                EGRESS_FAULT_DIAG_LOGGED.add(`${sessionId}\u0001${r.rid}:${r.msgid}`);
                loggerLog(
                    "warn",
                    `[diag] D-gate fault session=${sessionId} row=${r.rid ?? "?"}:${r.msgid}${r.partNum ? `#p${r.partNum}` : ""} | next-view=[${next.map((n) => `${n.rid ?? "?"}:${n.msgid}${n.partNum ? "#p" + n.partNum : ""}`).join(", ")}] | run=[${rows.map((x) => `${x.rid}:${x.msgid}`).join(", ")}]`,
                );
            }
            throw new EgressInvariantFaultError(
                `ledger row rid ${r.rid} (msgid ${r.msgid}) disappeared from the view with its whole element — not covered by a fold, not a reanchor, not a fork/branch, not flanked by a fold carrier, not a hidden compress exchange, not a kernel summary carrier${compressResidue === undefined ? ", and the residue exemption is unavailable (this store provides no egressCompressCallRecorded probe — a residue row faults here by design)" : ""} (the client deleted history it was told to keep)`,
            );
        }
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
}

/** #8774: the leading acp citation tag a message's text may carry — the
 *  rid tag stampEgressCitations mints from the row's server-issued rid
 *  (#8759), or a kernel-assigned ref (refs.ts). Written with \x3c/\x3e
 *  escapes per the repo rule (XML tags never appear literally in source). */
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
        const record = (m.ledgerSeq !== undefined || m.orphan || m.direction !== undefined) ? Object.assign({}, m) : m;
        delete (record as { ledgerSeq?: number }).ledgerSeq;
        delete (record as { orphan?: boolean }).orphan;
        // #8774: direction is a RECORDING hint like orphan/ledgerSeq — the
        // recorded bytes must stay byte-identical to what the serve path
        // rebuilds, so it never rides into bytes.
        delete (record as { direction?: string }).direction;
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
        // pass through unchanged; a host-id ledger stays protected from
        // re-basing under hash ids by the recordEgressTurn pre-check (a
        // degraded turn there is a 400, not a re-base).
        const msgid = EGRESS_H_ROOT_RE.test(elementId) ? "" : elementId;
        rows.push({
            // Record-at-generation orphans carry NO msgid (the client has not
            // echoed them yet; the `h_…` self-hash is forbidden on the log by
            // #8452). The canonical id stays in bytes.id for the reconcile
            // pass to match the echoed row back to this orphan. Non-orphans use
            // the server-issued identity mapping above (#8514): h_ ids demote to
            // "" (the server-issued rid is the identity), host ids pass through.
            msgid: m.orphan ? "" : msgid,
            ...(ordinal > 0 ? { partNum: ordinal } : {}),
            tokens: Math.max(1, Math.ceil(text.length / 4)),
            type: m.id.startsWith("acp_summary") ? "acp_summary" : m.role === "tool" ? "tool" : "text",
            role: m.role,
            // #8774: the row's source direction, decided HERE at record time
            // by where the row came from — never inferred from a diff, never
            // from the msgid "" sentinel (that sentinel means only "no client
            // identity"): the server capture path (orphan) produces 'res',
            // everything the client sent is 'req'.
            direction: m.direction ?? (m.orphan ? "res" : "req"),
            // #8774: the rid this row's text DECLARES in its own leading acp
            // tag (the tag stampEgressCitations mints from the row's rid,
            // #8759). Transient — never recorded: the diff's rid-first pass
            // reads it before any content comparison.
            declaredRid: egressDeclaredRid(text),
            bytes: JSON.stringify(record),
        });
    }
    return rows;
}

/**
 * #8789 — a fold retires ONE core of a split element (the volatile reasoning
 * part) while the element's other cores stay live. The next request
 * re-presents the element and the view reconstruction re-emits the retired
 * reasoning; the pin re-numbers the element's cores 0..n-1 (filling the
 * retired ordinal's gap) and the swap leaves an unmatched re-emission at its
 * view ordinal, so the re-emitted core can land on a LIVE ledger ordinal of a
 * DIFFERENT family — e.g. the element's tool-result is recorded at #p3 while
 * the reasoning arrives as assistant/text at #p3. The identity gate then sees
 * one wire id carrying two different messages and 400s; the session bricks and
 * stays bricked because the same re-emission replays on every retry.
 *
 * This reconciliation runs BEFORE the gate and moves a re-emitted VOLATILE
 * core (reasoning only) onto a FREE ordinal of the same element — its own
 * retired ordinal when there is one — so it reactivates as its own row instead
 * of colliding with a live sibling. This is the ordinal derivation the view
 * reconstruction owes the ledger after a fold, NOT a bypass: the gate still
 * 400s on a CONTENT part that reuses a live ordinal (#8098), and a re-emitted
 * core whose family is already live is a drift the gate owns (left untouched).
 */
function reconcileReEmittedVolatileCores(prev: EgressViewRow[], next: EgressViewRow[]): void {
    const liveFamily = new Set(egressStructKeys(prev));
    const nextKeys = egressStructKeys(next);
    const liveSeat = new Map<string, Set<number>>();
    const claimedSeat = new Map<string, Set<number>>();
    const take = (map: Map<string, Set<number>>, msgid: string, part: number): void => {
        const seats = map.get(msgid);
        if (seats) seats.add(part);
        else map.set(msgid, new Set([part]));
    };
    for (const row of prev) {
        if (row.msgid === "" || row.msgid === EGRESS_SYSTEM_MSGID) continue;
        take(liveSeat, row.msgid, row.partNum ?? 0);
    }
    for (const row of next) {
        if (row.msgid === "" || row.msgid === EGRESS_SYSTEM_MSGID) continue;
        take(claimedSeat, row.msgid, row.partNum ?? 0);
    }
    for (let i = 0; i < next.length; i++) {
        const row = next[i]!;
        if (row.msgid === "" || row.msgid === EGRESS_SYSTEM_MSGID) continue;
        const part = row.partNum ?? 0;
        if (!liveSeat.get(row.msgid)?.has(part)) continue;  // no collision with a live ordinal
        if (liveFamily.has(nextKeys[i]!)) continue;         // family already live → drift the gate owns
        if (!egressRowIsReasoning(row)) continue;           // only the volatile reasoning core is reconciled; content parts stay gated (#8098)
        const seats = liveSeat.get(row.msgid)!;
        const claimed = claimedSeat.get(row.msgid)!;
        let free = 0;
        while (seats.has(free) || claimed.has(free)) free++;
        row.partNum = free > 0 ? free : undefined;
        row.bytes = egressRowReId(row.bytes, renderCoreId(row.msgid, free));
        claimed.add(free);
        loggerLog("info", `egress-record: re-emitted volatile core of ${row.msgid} moved off the live ordinal (was #p${part}) onto a free ordinal (#p${free}) to avoid an identity collision (#8789)`);
    }
}

/** #8789: the recorded content type is the volatile `reasoning` part — the one
 *  kind of core a fold retires and the view re-emits. */
function egressRowIsReasoning(row: EgressViewRow): boolean {
    try {
        const value: unknown = JSON.parse(row.bytes);
        return typeof value === "object" && value !== null
            && (value as { contentType?: unknown }).contentType === "reasoning";
    } catch {
        return false;
    }
}

/** #8789: rewrite a recorded row's bytes `id` to the wire id the ordinal
 *  derivation now assigns; unparseable bytes are left untouched. */
function egressRowReId(bytes: string, newId: string): string {
    try {
        const value: unknown = JSON.parse(bytes);
        if (value && typeof value === "object" && !Array.isArray(value)) {
            (value as { id?: unknown }).id = newId;
            return JSON.stringify(value as object);
        }
    } catch { /* leave unparseable bytes alone */ }
    return bytes;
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
    /** #7664 (PR-A): when present (the egress-on latch is set), the
     *  in-memory kernel block set is diffed into the block ledger AFTER the
     *  flow append — the unified-leg recorder's twin, which egress-on
     *  sessions never run (their unified ingest is frozen). */
    blockLedger?: EgressBlockLedgerInput;
    /** #8098 (owner ruling 2026-12-02): the HARD gates (ledger freeze + the
     *  U/D/I invariants) run ONLY for armed turns — the pinned plugin lanes
     *  that promised the identity contract. Record-only turns keep the
     *  permissive diff (generic clients may edit their own history; the
     *  rollout gate is install-global and must not brick them). */
    armed?: boolean;
    /** #8098: this turn is a REANCHOR (envelope cmd=create — the client's
     *  fresh truth after a reanchor/retry); the D gate's reanchor branch. */
    reanchor?: boolean;
    /** #8514 defense (capability tier): the client DECLARES msgid capability
     *  (pluginMode / x-bili-plugin) → it is held to real ids from its FIRST
     *  turn; a self-generated content-hash on such a turn is a lost-id bug,
     *  not a legitimate idless client, so the host-id guard fires even before
     *  any msgid row exists (the sticky `everProven` tier alone would wait). */
    capabilityDeclared?: boolean;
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
    // 2026-12-10 (owner task — server-issued identity): the re-base guard.
    // buildEgressViewRows now maps kernel content-hash ids to the
    // server-issued "" identity — correct for an IDLESS ledger (the proxy /
    // MCP lanes this task exists for), but a ledger that already carries
    // host/client ids must NEVER be re-based under hash ids: that turn is a
    // degraded request (the client lost its envelope) and the permanent
    // identity loss it would cause is exactly what the 2026-12-09 flow-write
    // gate existed to prevent. Fail it here — before the diff, atomically,
    // nothing recorded — with the same 400-class fault the gate threw
    // (recovery: the client re-anchors with a fresh create).
    // Server-issued REPLIES are reconcilable here, not exempt: since #8751 the
    // record-at-generation pass lands the captured reply as an empty-msgid
    // orphan (bytes.id = canonical base hash) BEFORE any re-base can see it, so
    // the reply's h_ id matches orphanBases below and demotes to "" — the echo
    // shape #8452 always allowed. An h_ id with NO recorded orphan counterpart
    // (a degraded turn's self-hash) still faults atomically — the #8098 bottom
    // line is unchanged.
    // Server-issued ids are NOT client proof (see egressHasHostMsgid): the
    // fold's acp_summary_<blockId> carrier AND the Responses ordering repair's
    // acp_turn_sep_<n> separator (turn-separator.ts, #2627) are both minted by
    // the SERVER, so neither may arm this gate on a session that never carried a
    // client id, or a pure idless / record-only session bricks after its first
    // fold (or the first ordering repair). Same exclusion as the sticky op-log
    // query.
    const ledgerHasHostIds = prev.some((r) => r.msgid !== EGRESS_SYSTEM_MSGID && r.msgid !== "" && !r.msgid.startsWith("acp_summary_") && !r.msgid.startsWith("acp_turn_sep_"));
    const hasHashId = conversation.some((m) => EGRESS_H_ROOT_RE.test(elementOfCore(m.id).element));
    if (hasHashId) {
        // #8514 defense: two tiers fire the host-id guard, not just the
        // view-based check (a fold retires host-id rows → the view looks
        // idless and the old guard demoted the session) and not waiting for a
        // msgid to exist (a capable client's first-turn h_ would slip through):
        //   everProven — sticky: the session EVER held a real msgid (op-log
        //                query survives a fold; only an operator reset clears).
        //   capabilityDeclared — the client declares msgid capability from
        //                turn 1 (pluginMode / x-bili-plugin).
        // An idless client that declares nothing and never proved a msgid is
        // the #8514 target and still records under "" (server-issued rid).
        const everProven = store.egressHasHostMsgid?.(sessionId) ?? ledgerHasHostIds;
        if (everProven || args.capabilityDeclared === true) {
            // Orphan-aware (#8469/#8514 merge): a server-generated reply is
            // recorded the instant it is minted as an empty-msgid orphan
            // (bytes.id carries the canonical base hash). When the NEXT turn
            // echoes that row back, the kernel re-mints the same h_ id — an
            // EXPECTED echo that reconcileEchoedOrphans blanks below, NOT a
            // degraded re-base. Fault only when an h_ id has NO recorded
            // orphan counterpart (the #8098-7/-8 shape: a degraded turn's
            // self-hash with nothing to reconcile against). The h_ bottom line
            // holds — an unreconciled h_ still faults atomically (nothing
            // recorded); a reconciled echo demotes to "" so the self-hash never
            // reaches the op log.
            const orphanBases = new Set<string>();
            for (const row of prev) {
                if (row.msgid === "") {
                    const bid = egressRowBytesId(row.bytes);
                    if (bid !== undefined) orphanBases.add(egressHBase(bid));
                }
            }
            const isUnreconciledHash = (m: EgressSourceMsg): boolean => {
                const el = elementOfCore(m.id).element;
                return EGRESS_H_ROOT_RE.test(el) && !orphanBases.has(egressHBase(el));
            };
            const unreconciledHashMsgs = conversation.filter(isUnreconciledHash);
            const hasUnreconciledHash = unreconciledHashMsgs.length > 0;
            // Tool-continuation exemption (2026-12-10, owner ruling "use the
            // server-issued rid instead of h_"): on a fold / continuation turn
            // the NEW tool-call / tool-result messages legitimately arrive with
            // no client msgid (the host's per-turn id harvest is stale —
            // opencode V1 messages.transform does not re-fire on a tool
            // continuation; the pi walker is all-or-nothing), so the kernel
            // mints content-hash h_ for them. These are NEW messages (structurally
            // unmatched in the op-log — resolveEgressAuthority already restored
            // every matched prefix row to its recorded id), NOT a degraded re-send
            // of existing rows. Demote them to the server-issued identity
            // (buildEgressViewRows maps h_ → "" msgid; diffEgressView allocates a
            // fresh rid) — the same treatment #8514 gives an idless session —
            // instead of faulting. Gated tightly so the #8452 bottom line holds:
            //   (a) EVERY unreconciled h_ is tool-form (tool-call / tool-result /
            //       role=tool / carries tool_calls) — a degraded re-send is a
            //       user/assistant TEXT row, and those still fault;
            //   (b) they form the contiguous TAIL of the conversation (no recorded
            //       msgid row sits after the first one) — continuations append at
            //       the tail, a lost mid-history id does not.
            // Everything else (#8098-7/-8 shape: a proven session's h_ with no
            // reconcilable counterpart that is not a tail tool continuation) still
            // faults atomically — nothing recorded.
            const isToolForm = (m: EgressSourceMsg): boolean => {
                const ct = m.contentType;
                if (ct === "tool-call" || ct === "tool-result") return true;
                if (m.role === "tool") return true;
                const tc = m.tool_calls;
                return Array.isArray(tc) && tc.length > 0;
            };
            let toolContinuation = false;
            if (hasUnreconciledHash && unreconciledHashMsgs.every(isToolForm)) {
                const firstIdx = conversation.findIndex(isUnreconciledHash);
                const contiguousTail = conversation
                    .slice(firstIdx)
                    .every((m) => EGRESS_H_ROOT_RE.test(elementOfCore(m.id).element));
                // (c) interleaved tool RESULTS: a full re-send (create / re-anchor)
                // of a tool-use session echoes the WHOLE conversation, and the tool
                // RESULTS legitimately carry no client msgid — the host never
                // assigns one, so they ride as kernel h_ — INTERLEAVED with the
                // id-bearing assistants/users. They are therefore NOT a contiguous
                // tail, yet every h_ is a legitimate id-less tool result (the same
                // #8514 idless treatment). Exempt them and demote to the server-
                // issued rid. Condition (a) still holds (EVERY unreconciled h_ is
                // tool-form), and a tool CALL (assistant) or TEXT h_ that is not a
                // tail is still a lost id and faults — the contiguous-tail branch
                // above is what catches a genuine tail continuation.
                const allToolResults = unreconciledHashMsgs.every((m) => m.role === "tool");
                toolContinuation = contiguousTail || allToolResults;
            }
            if (hasUnreconciledHash && !toolContinuation) {
                throw new EgressIdentityFaultError(
                    `self-generated content-hash id reached a host-id ledger (session ${sessionId}): the request lost its client ids — the ledger is NOT re-based under hash ids (that is the permanent identity loss the gate prevents); nothing was recorded, the client recovers by re-anchoring`,
                );
            }
        }
    }
    const next = buildEgressViewRows(conversation, systemText);
    // Record-at-generation reconcile: blank an echoed `h_…` msgid that matches
    // a previously recorded empty-msgid orphan (bytes.id) so it stays the same
    // row and the self-hash never reaches the op log (#8452). Narrow — only
    // rows with a recorded orphan counterpart; #8098-7/-8 still fault.
    reconcileEchoedOrphans(prev, next);
    // #8789: a fold retires ONE core of a split message (the volatile reasoning
    // part) while the element's other cores stay live. The next request re-
    // presents the element and the view reconstruction re-emits the retired
    // reasoning; the pin re-numbers the element's cores 0..n-1, so it can land
    // on a LIVE ledger ordinal. Move a re-emitted volatile core onto a free
    // ordinal BEFORE the identity gate: two live rows sharing one wire id would
    // corrupt the ledger (diffEgressView emits a second I at that ordinal), and
    // the gate's 400 is the only thing catching that — bricking the session.
    // Content-part id reuse (#8098) is untouched and still faults.
    reconcileReEmittedVolatileCores(prev, next);
    // #8098: the freeze runs on EVERY turn (2026-12-16 owner ruling: a U row
    // in the table is an error — accepted rows are frozen and drift is
    // dropped, on armed AND record-only turns alike). Armed turns still 400
    // on an id reused for a different message (BEFORE any write); record-only
    // turns drop the drift / sync to the ledger identity instead of bricking
    // the generic client (#8450).
    applyEgressFreeze(sessionId, prev, next, args.armed === true);
    // ridHighWater: row ids (2026-11-28: = message numbers) continue from
    // the flow's MAX(rid) — ids never reuse, a retired row's rid stays
    // spent forever, and an I takes a FRESH number above every number ever
    // issued — the old cited-number collision class is impossible.
    // #8774: rid-first identity. A reanchor (create) turn that declares NO row
    // identities retires every existing row and enters the create's rows fresh;
    // a turn whose rows carry rid tags keeps their identity (tagged rows keep
    // their rid, rows the create does not cite retire via the D-run).
    const ops = diffEgressView(prev, next, store.egressStateMaxRid?.(sessionId) ?? 0, { reanchor: args.reanchor === true });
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
    // means the diff is the server-driven create bootstrap, not a
    // client-driven tail-only chain record: the only reanchor turns that
    // reach record with a non-empty prev are the internal re-prepare rounds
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
    // demands.
    if (
        args.chainDeclared === true
        && args.reanchor !== true
        && ops.some((op) => op.type === "D" || (op.type === "U" && op.msgid !== EGRESS_SYSTEM_MSGID))
    ) {
        throw new EgressChainAnchorError(
            `previous_response_id chain declaration unverifiable (no response-id registry exists server-side) and recording this turn would rewrite or retire existing ledger rows (session ${sessionId}) — the ledger is NOT re-based on a chain tail; nothing was recorded, recovery is to resend the full input without previous_response_id`,
        );
    }
    // Record-only U handling (2026-12-16 owner ruling: a U row in the egress
    // table is an error). The freeze above is SUPPOSED to drop every
    // non-system byte drift before the diff, but the freeze pairs rows by
    // structural-key arrival cursor while the diff pairs by its own two-pass
    // spine (global monotone pointer + unmatched-bytes exclusion); the two
    // pairings can diverge and a U survives (run3: 17 such turns, all on an
    // idless session where every non-tool row shares one structural key).
    // #8774 closed the two known divergence classes — the rank guard keeps a
    // rid-declared binding out of freeze's arrival pairing, and the
    // composite-spine repair drops crossing bindings — so this drop is now
    // the RESIDUAL safety net for any PASS-2 divergence, not the primary
    // defense.
    // The old tripwire THREW here, and run3 measured the cost: the whole
    // record batch died, the request failed open ("forwarding unchanged"),
    // and every user / tool-result I row of the turn was silently lost while
    // the reply path kept recording. Under the no-U contract a surviving
    // non-system U is spurious by definition (the ledger's bytes win), so
    // DROP the U ops, keep the rest of the batch, and warn per (session, rid)
    // — round-4 review F4: a session-keyed warn hid the recurrence, and the
    // batch op-shape counts let forensics tell a pairing divergence apart
    // from a freeze-normalization bug.
    // The system row is exempt: its U is the designed cache-anchor refresh.
    if (args.armed !== true) {
        const isStrayU = (op: EgressOp): op is Extract<EgressOp, { type: "U" }> =>
            op.type === "U" && op.msgid !== EGRESS_SYSTEM_MSGID;
        const strayUs = ops.filter(isStrayU);
        if (strayUs.length > 0) {
            const nD = ops.filter((op) => op.type === "D").length;
            const nI = ops.filter((op) => op.type === "I").length;
            ops.splice(0, ops.length, ...ops.filter((op) => !isStrayU(op)));
            for (const u of strayUs) {
                const key = `${sessionId}\u0000${u.rid}`;
                if (EGRESS_U_DROP_LOGGED.has(key)) continue;
                if (EGRESS_U_DROP_LOGGED.size >= 4096) EGRESS_U_DROP_LOGGED.clear();
                EGRESS_U_DROP_LOGGED.add(key);
                loggerLog(
                    "warn",
                    `[storage] egress session=${sessionId}: record-only diff produced a non-system U op (rid ${u.rid}) — the freeze/diff pairing diverged (residual: #8774's rank guard + composite-spine repair close the known classes); batch was nD=${nD}/nI=${nI}/nU=${strayUs.length} before the drop; U was DROPPED (no-U contract, 2026-12-16 ruling: the ledger's bytes win) and the rest of the batch was recorded`,
                );
            }
        }
    }
    // #8098: armed turns hard-assert the op batch BEFORE anything is written
    // (U never non-system / D only fold-or-reanchor / h_ never into a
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
        assertEgressOpsInvariants(sessionId, prev, next, ops, args.reanchor === true, args.blockLedger, compressResidue);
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
    // discussions/8312 (the table-as-input-domain flip): with a block ledger
    // present AND a store that supports the fold write, the message batch and
    // the block batch land in ONE transaction — a fold is all-or-nothing (no
    // half-fold where the flow D'd the covered rows but the block ledger lags
    // a turn behind). A store without fold support (test shims) keeps the
    // legacy two-phase path byte-for-byte.
    const ledger = args.blockLedger;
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
            stamped = store.egressAppendTurn(sessionId, ops, baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs);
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
        return store.egressAppendTurn(sessionId, ops, baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs);
    }
    try {
        return appendFold.call(store, sessionId, ops, baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs, foldPlan);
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
            return store.egressAppendTurn(sessionId, ops, baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs);
        }
        throw err;
    }
}

/** Record-at-generation seam: persist a server-generated assistant response
 *  into the egress flow the moment it is minted — before the client echoes it
 *  back. The row lands with an empty msgid (the kernel `h_…` self-hash is
 *  forbidden on the log by #8452), the canonical content hash living only in
 *  `bytes.id`. The next turn's `reconcileEchoedOrphans` matches the echoed
 *  `h_…` row to this orphan by content and blanks it, so the response never
 *  faults on the identity guard and never duplicates a row.
 *
 *  Appends a single row on top of the current flow view; it deliberately does
 *  NOT run the turn freeze/invariants (there is nothing to freeze — the row is
 *  new and an empty msgid already passes #8452). Idempotency is the reconcile's
 *  job (the echoed row matches this orphan), not this function's. Throws only
 *  on a genuine storage fault; callers wrap in try/catch so a recording failure
 *  never breaks the response path. */
export function recordEgressGenerationOrphan(args: {
    store: EgressOpLogStore;
    sessionId: string;
    /** The generated message. `id` should already be the canonical base id
     *  (baseIdOfCore); the caller sets `orphan` so buildEgressViewRows emits
     *  an empty-msgid row with this id in bytes. */
    message: EgressSourceMsg;
    nowMs: number;
}): number | null {
    const prev = args.store.egressStateView(args.sessionId);
    const built = buildEgressViewRows([{ ...args.message, orphan: true }], undefined);
    const orphanRow = built[0];
    if (orphanRow === undefined) return null;
    // Idempotent: a retry of save() must not duplicate the row. If this exact
    // orphan (same canonical id + content bytes) is already in the flow, skip.
    if (prev.some((r) => r.bytes === orphanRow.bytes)) return null;
    const ops = diffEgressView(prev, prev.concat(orphanRow), args.store.egressStateMaxRid?.(args.sessionId) ?? 0);
    if (ops.length === 0) return null;
    for (const op of ops) {
        if (op.type === "I" && op.ts === undefined) op.ts = args.nowMs;
    }
    args.store.egressAppendTurn(args.sessionId, ops, args.store.egressStateMaxSeq(args.sessionId), args.nowMs);
    // #8759: the rid this capture mints into the flow-table row (the row's
    // op-log identity). The wire reply stays clean — #8751's serve-time tag stamp
    // is retired; echoes are matched by req/res structure, not read off the wire.
    // Returned so save() can tell whether the reply was captured (the
    // response-time recordEgressReply fallback fires only when this is null).
    // null when nothing was recorded (idempotent skip / empty row).
    for (const op of ops) {
        if (op.type === "I" && op.rid > 0) return op.rid;
    }
    return null;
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
