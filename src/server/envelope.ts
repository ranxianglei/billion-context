/**
 * Shared egress-id infrastructure (#8994: the plugin envelope is retired).
 *
 * The x_bili_env envelope (proposal discussions/7978) was the old single-id
 * protocol: the client shipped a minimal body with the conversation in an
 * `x_bili_env` field, the server spliced it into the wire and fenced it with
 * structural checks (anchor/base/replay/create-first). #8994 retired it — the
 * plugin lane now rides the SAME idless incremental flow as the proxy lane:
 * the client ships an ordinary body carrying only `[anchor + delta]` (the
 * last server-tagged `dir="res"` element plus the new tail), and the server's
 * rid-anchored incremental probe (egress-incremental.ts) rebuilds the prefix
 * from the egress ledger and records only the delta. No envelope field, no
 * structural fence, no `pluginEnvelope` gate.
 *
 * What remains here is the shared infrastructure the incremental flow and the
 * ack handshake still ride on:
 *   - the ack header (`x-bili-ack`) + fault header (`x-bili-env-fault`) and
 *     the reject class the lane funnel maps to a hard 400;
 *   - `buildAck` / `currentBaseRid`: the server-issued rid anchor the client
 *     echoes back — the incremental flow's anchor is this rid, not a re-sent
 *     element;
 *   - `rebuildAppendPrefix` / `restampTailCores`: rebuild the ledger prefix up
 *     to the anchor rid, byte-exact, for the lane's incremental assemble.
 *
 * The fault-value union on EnvelopeRejectError / reject keeps its historical
 * `envelope_*` members because they are wire-visible `x-bili-env-fault`
 * values (an older server may still emit them). The idless incremental flow
 * throws `egress_resend_in_flight`; `rebuildAppendPrefix` throws
 * `envelope_reanchor` when the anchor rid is no longer in the live ledger.
 */

import type { BiliMessage } from "acp-kernel/wire";
import { log as loggerLog } from "../logger.js";
import { wirePinGroups } from "../msgid-pin.js";
import { getStore } from "../persist.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import type { EgressBlockSnapshot } from "../storage/egress-block.js";
import { EgressFullTableLoadError } from "../storage/egress-state.js";

export const ENV_ACK_HEADER = "x-bili-ack";
export const ENV_FAULT_HEADER = "x-bili-env-fault";

/** RETIRED-PROTOCOL GUARD (#8994/#9011 retired the x-bili-env envelope wire
 *  protocol). Pure probe — returns the names (sorted) of any retired envelope
 *  surface a request still carries, so the request gate can reject it with a
 *  hard "retired" error instead of silently dropping the field. No gating, no
 *  I/O here.
 *
 *  Surface checked (the complete envelope footprint):
 *    - request headers `x-bili-ack` / `x-bili-env-fault` (both are RESPONSE
 *      headers — a request carrying them has no consumer);
 *    - body fields `x_bili_env` / `x_bili_system`.
 *  Other x-bili-* headers (plugin-lane markers, pf watermark, hop/tunnel, ...)
 *  are NOT part of the envelope and are never flagged here. */
export function inspectEnvelopeRetirement(
    headers: Record<string, string | string[] | undefined>,
    parsedBody: unknown,
): string[] {
    const found: string[] = [];
    for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (lower === ENV_ACK_HEADER || lower === ENV_FAULT_HEADER) found.push(lower);
    }
    if (parsedBody !== null && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
        const body = parsedBody as Record<string, unknown>;
        if ("x_bili_env" in body) found.push("x_bili_env");
        if ("x_bili_system" in body) found.push("x_bili_system");
    }
    return found.sort();
}

/** The reject class the lane catch rethrows and the server funnel maps to
 *  a hard 400 (x-bili-env-fault header). The `envelope_*` fault values are
 *  wire-visible and kept for compatibility (an older server may still emit
 *  them); the idless incremental flow throws `egress_resend_in_flight`, and
 *  `rebuildAppendPrefix` throws `envelope_reanchor` when the anchor rid is no
 *  longer in the live ledger (the session needs a new sid). */
export class EnvelopeRejectError extends Error {
    constructor(public sessionId: string, public fault: "envelope_reanchor" | "envelope_malformed" | "egress_identity" | "chain_anchor_unresolved" | "envelope_required" | "envelope_create_not_first" | "envelope_base_mismatch" | "egress_resend_in_flight", detail: string) {
        super(`${sessionId}: ${fault} — ${detail}`);
        this.name = "EnvelopeRejectError";
    }
}

function reject(sessionId: string, fault: "envelope_reanchor" | "envelope_malformed" | "egress_identity" | "chain_anchor_unresolved" | "envelope_required" | "envelope_create_not_first" | "envelope_base_mismatch", detail: string): never {
    throw new EnvelopeRejectError(sessionId, fault, detail);
}

/** Resolve an anchor msgid to its position in the live view. A live row
 *  matches directly; a fold may have retired it into a block, in which case
 *  the anchor maps to that block's summary carrier position. Returns the view
 *  index, or -1 when genuinely absent (never a false resolution). */
function resolveAnchorIndex(
    st: { egressBlockView?: (sessionId: string) => Map<string, EgressBlockSnapshot> } | null | undefined,
    sessionId: string,
    view: readonly { msgid: string }[],
    anchorId: string,
): number {
    let idx = -1;
    for (let i = 0; i < view.length; i++) if (view[i]!.msgid === anchorId) idx = i;
    if (idx >= 0) return idx;
    // Not a live row: it may have been folded into a block. Resolve the anchor
    // to that block's summary carrier position in the live view.
    if (!st || typeof st.egressBlockView !== "function") return idx;
    let blocks: Map<string, EgressBlockSnapshot>;
    try {
        blocks = st.egressBlockView(sessionId);
    } catch {
        return idx;
    }
    for (const [blockId, snap] of blocks) {
        if (snap.effectiveMessageIds?.includes(anchorId)) {
            const summaryId = `acp_summary_${blockId}`;
            for (let i = view.length - 1; i >= 0; i--) {
                if (view[i]!.msgid === summaryId) return i;
            }
        }
    }
    return idx;
}

/** #8716: resolve an append anchor by its SERVER-ISSUED message number (rid).
 *  A live row carries the rid directly; a fold may have retired it, in which
 *  case the append-only flow log still holds the rid→msgid I-row, and that
 *  msgid resolves to the block's summary carrier exactly like the msgid path.
 *  Returns the view index, or -1 when genuinely absent (caller faults
 *  envelope_reanchor). A store without the rid lookup degrades to the direct
 *  answer — never a false resolution. */
function resolveAnchorIndexByRid(
    st: { egressBlockView?: (sessionId: string) => Map<string, EgressBlockSnapshot>; egressFlowMsgidByRid?: (sessionId: string, rid: number) => string | null } | null | undefined,
    sessionId: string,
    view: readonly { msgid: string; rid?: number }[],
    baseRid: number,
): number {
    let idx = -1;
    for (let i = 0; i < view.length; i++) if (view[i]!.rid === baseRid) idx = i;
    if (idx >= 0) return idx;
    // Not a live row: a fold may have retired it into a block. The flow log is
    // append-only (retired rows' I-ops persist), so the rid→msgid mapping is
    // durable; then reuse the msgid resolver's fold→carrier logic.
    if (!st || typeof st.egressFlowMsgidByRid !== "function") return idx;
    let msgid: string | null;
    try {
        msgid = st.egressFlowMsgidByRid(sessionId, baseRid);
    } catch {
        return idx;
    }
    if (msgid === null || msgid.length === 0) return idx;
    return resolveAnchorIndex(st, sessionId, view, msgid);
}

/** Walk an egress view in view order and return the last non-system `req`
 *  row's rid (0 when none). KDD #27 (#8718 / #8908): never take max(rid) — a
 *  fold carrier or mid-view insert carries a higher rid at an earlier view
 *  position, and anchoring on it moves the fork cutoff mid-conversation and
 *  forces every subsequent row to re-mint. */
export function lastReqRidInView(
    view: readonly { msgid: string; rid?: number; direction?: "req" | "res" }[],
): number {
    for (let i = view.length - 1; i >= 0; i--) {
        const r = view[i]!;
        if (r.msgid === "egress-system" || r.direction === "res") continue;
        if (typeof r.rid === "number" && r.rid > 0) return r.rid;
    }
    return 0;
}

/** #8908: the ack anchor is the last CLIENT cell (direction "req"), NEVER a
 *  transient reply row (direction "res"). Reply rows are server-capture
 *  artifacts that a compress fold retires (they are not part of the client's
 *  addressable branch), so anchoring on one makes the next append's anchor
 *  unresolvable the moment a fold spans it (#8908 T9/T10). Walk the view in
 *  order and take the last "req" row's rid. */
export function currentBaseRid(sessionId: string): number {
    const st = getStore()?.egressOpLogStore();
    if (!st) return 0;
    let view: readonly { msgid: string; rid?: number; direction?: "req" | "res" }[];
    try { view = st.egressStateView(sessionId); } catch (err) { if (err instanceof EgressFullTableLoadError) throw err; return 0; }
    return lastReqRidInView(view);
}

/** Build the ack (`x-bili-ack: <base_rid>`) the client echoes back as its
 *  next anchor. #8970: with deferred req booking this turn's rows are NOT in
 *  the live view yet — they land at the res-done flush. When the caller passes
 *  the pending batch's projected last req rid (view order, NOT max(op.rid)),
 *  use it directly rather than max-ing with an unflushed view; otherwise walk
 *  the live view. #8753 ①: persist the base on every successful ack — the
 *  stored column (sessions.egress_base_rid) is the single source of truth. */
export function buildAck(sessionId: string, pendingBaseRid?: number): string | undefined {
    const st = getStore()?.egressOpLogStore();
    if (!st) return undefined;
    const baseRid = pendingBaseRid !== undefined && pendingBaseRid > 0
        ? pendingBaseRid
        : currentBaseRid(sessionId);
    if (baseRid <= 0) return undefined;
    try {
        st.setEgressBaseRid(sessionId, baseRid);
    } catch (err) {
        loggerLog("warn", `[egress-id][${sessionId}] persisting the acked base rid ${baseRid} failed: ${err instanceof Error ? err.message : String(err)} — the ack falls back to the live view walk until it succeeds`);
    }
    return `${baseRid}`;
}

/** Rebuild the ledger prefix up to and including the anchor rid, byte-exact,
 *  for the lane's incremental assemble (#8994: the plugin lane and the proxy
 *  lane both rebuild from here). #8716: the rid anchor (echoed from the ack)
 *  is the anchor. Faults `envelope_reanchor` when the anchor is not in the
 *  live ledger (never recorded, or retired by a fold with no flow-log row) —
 *  the session's anchor is spent and a new sid is needed. */
export function rebuildAppendPrefix(sessionId: string, anchorRid: number | undefined): { prefix: BiliMessage[] } {
    const st = getStore()?.egressOpLogStore();
    const view = st?.egressStateView(sessionId);
    let anchorLast = -1;
    if (view !== undefined && anchorRid !== undefined) {
        anchorLast = resolveAnchorIndexByRid(st, sessionId, view, anchorRid);
    }
    if (view === undefined || anchorLast < 0) {
        reject(sessionId, "envelope_reanchor", "incremental append: anchor not found in the live ledger — the session's anchor is spent (a new sid is needed)");
    }
    let prefix = rebuildCoreFromLog(view.slice(0, anchorLast + 1));
    if (prefix === null) {
        reject(sessionId, "envelope_reanchor", "incremental append: ledger prefix not byte-exact — the session's anchor is spent (a new sid is needed)");
    }
    if (wirePinGroups(prefix) === null) {
        const restampedPrefix: BiliMessage[] = [];
        let idx = 0;
        let prevKey: string | null = null;
        let noneSeq = 0;
        for (const m of prefix) {
            const key = typeof m.wireIndex === "number" ? `w${m.wireIndex}` : `n${++noneSeq}`;
            if (key !== prevKey) {
                idx += 1;
                prevKey = key;
            }
            restampedPrefix.push({ ...m, wireIndex: idx });
        }
        prefix = restampedPrefix;
    }
    return { prefix };
}

/** Re-stamp a tail's wireIndex CONTIGUOUSLY starting at `base`, per ELEMENT
 *  (the lane converter shares one wireIndex across a split element's
 *  sibling cores — per-core stamping would fan one agentic entry out into
 *  separate elements and break the tail count). Mutates + returns. */
export function restampTailCores(tail: BiliMessage[], base: number): BiliMessage[] {
    const restamped = new Map<number, number>();
    for (const m of tail) {
        const wi = typeof m.wireIndex === "number" ? m.wireIndex : 0;
        if (!restamped.has(wi)) restamped.set(wi, base + restamped.size);
        m.wireIndex = restamped.get(wi);
    }
    return tail;
}
