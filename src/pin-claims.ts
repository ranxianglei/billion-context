// #8631: the full-list pin is the ONLY pin form that can hand the ledger a
// msg_id it already holds (every other form refuses a reused id first). A
// reuse is legal only when the live rows under that id all speak for the
// same identity — the incoming core's (role, contentType). One mismatching
// pair means the pin would append a second LIVE row for one msg_id (ingest
// keys on (session_id, msg_id, content_hash)) and split that identity across
// two messages. The screen therefore DEGRADES the whole field to
// content-derived ids — never a partial pin, never a 400: identity drift is
// a degrade, not a client fault (KDD #22).
//
// Null claims (unified store unavailable / egress authority / 7-table
// install) skip the screen: those lanes either cannot answer or already
// refuse reuse at their own write chokepoint (applyEgressFreeze).
import type { BiliMessage } from "acp-kernel/wire";
import { screenPinClaims, type PinClaimConflict, type WirePinGroups } from "./msgid-pin.js";
import { getStore } from "./persist.js";

/** #8631: conflicts between this turn's full-list pin and the ledger's live
 *  identity claims. Empty = safe to pin. `wire` follows the pin form:
 *  non-null = wire-element form, null = per-core form. */
export function pinClaimConflicts(
    sessionId: string,
    msgs: readonly BiliMessage[],
    ids: readonly string[],
    wire: WirePinGroups | null,
): PinClaimConflict[] {
    let claims: Map<string, Set<string>> | null;
    try {
        claims = getStore()?.snapPinClaims(sessionId, ids) ?? null;
    } catch {
        // A store fault must not open a degrade path: unknown = skip.
        claims = null;
    }
    if (claims === null) return [];
    return screenPinClaims(msgs, ids, wire, claims);
}

/** #8631: bounded, greppable evidence for the degrade warning (the full list
 *  can carry the whole conversation — never dump it into one log line). */
export function claimConflictSummary(conflicts: readonly PinClaimConflict[], maxIds = 5): string {
    const head = conflicts
        .slice(0, maxIds)
        .map((c) => `${c.id}(${c.claimed.join("|").replaceAll("\u0000", "/")} != ${c.wanted.replaceAll("\u0000", "/")})`);
    const tail = conflicts.length > maxIds ? ` +${conflicts.length - maxIds} more` : "";
    return `${conflicts.length} id(s): ${head.join(", ")}${tail}`;
}
