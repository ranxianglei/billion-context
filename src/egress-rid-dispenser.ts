// Egress rid reservation dispenser (#9927 / #9886 residual) — one source of
// truth for "rids already issued but not yet landed".
//
// WHY: in a text-before-compress turn the proxy hands out a speculative res
// wire-tag rid at the first text frame (mintEarlyDeferred), then the fold books
// its carrier, and save() lands the res row last. The one-shot frontier check
// (egressAppendTurnBody in src/storage/egress-state.ts) only sees the DISK max —
// once the carrier lands above the reserved rid, the frontier has moved past it
// and the res row can no longer land on the rid it already shipped on the wire
// (double-tag / misalignment). This dispenser is the shared memory of "issued
// but not yet landed" rids that the frontier check consults, so the reservation
// (reserve) and the check (isEgressRidHeld) are ONE logic — exactly the
// unification #9927 asked for.
//
// WHAT: held = per-session set of rids issued but not yet landed.
//   reserveEgressRid(sessionId, rid)  — mark a rid issued-but-not-landed.
//   releaseEgressRid(sessionId, rid)  — the rid landed (or the turn died before
//                                       landing); drop it.
//   isEgressRidHeld(sessionId, rid)   — is this rid currently reserved? (the
//                                       frontier check lets it through.)
//   heldEgressRids(sessionId)         — every currently reserved rid (the
//                                       carrier floor must clear all of them).
//
// IN-MEMORY by design: a proxy restart loses "issued but not yet landed"
// reservations. That is correct — the in-flight turns that issued them are dead
// in the same restart, and their rows are re-recorded by the next turn's echo,
// so nothing needs the reservation to survive a restart. The disk (MAX(rid) of
// egress_flow) is the durable max; the dispenser only holds the ephemeral delta
// above it. No empty rows on disk, no U-backfill: the res row lands once, with
// content, on the reserved rid.
//
// ONE-SHOT IS PRESERVED: the frontier check still rejects any rid <= disk max
// that is NOT held. Only a rid this dispenser reserved (and the flow has not
// landed yet) may land out of strict disk-max order.
//
// CONCURRENT TURNS — NOT fully converged, tracked as a #9927 follow-up: held is
// a per-session Set with no owner / refcount. Two turns in one session can in
// principle reserve the same speculative rid (both read the same frontier), and
// releaseEgressRid on a shared rid is idempotent — so one turn's release can
// clear the other's reservation, and a later U-op could then overwrite a row.
// That corner is a PRE-EXISTING failure mode of the text-before-compress edge
// (before this fix it was a fresh-rid double-tag; un-converged it would surface
// as a U-overwrite instead) and needs an owner-scoped reservation or a per-turn
// collision re-mint — NOT solved here. The single-turn case (#9886's actual
// bug) is exact: reserve frontier+1, carrier floor clears it, res lands on it.
//
// The store layer imports this module upward (src/storage -> src/); the store
// already does this (see egress-record.ts importing from ../), so the direction
// is established.
const held = new Map<string, Set<number>>();

/** Mark `rid` issued-but-not-landed for `sessionId`. A non-rid is a bug, not a
 *  state to swallow: the frontier is always a valid integer, so a bad rid here
 *  would hide a real defect — throw instead of silently dropping the
 *  reservation (rule 0). */
export function reserveEgressRid(sessionId: string, rid: number): void {
    if (!Number.isInteger(rid) || rid < 1) {
        throw new Error(`reserveEgressRid: rid must be a positive integer, got ${rid} (session ${sessionId})`);
    }
    let s = held.get(sessionId);
    if (!s) { s = new Set(); held.set(sessionId, s); }
    s.add(rid);
}

/** The rid landed (or the turn died before landing). Drop it; when the set
 *  empties, remove the session entry so the map cannot grow without bound. */
export function releaseEgressRid(sessionId: string, rid: number): void {
    const s = held.get(sessionId);
    if (!s) return;
    s.delete(rid);
    if (s.size === 0) held.delete(sessionId);
}

/** Is `rid` currently reserved (issued but not landed) for `sessionId`? The
 *  frontier check lets it through even when rid <= disk max. */
export function isEgressRidHeld(sessionId: string, rid: number): boolean {
    return held.get(sessionId)?.has(rid) ?? false;
}

/** Every currently reserved rid for `sessionId` (snapshot). The carrier floor
 *  must clear all of them so it never lands on a rid already shipped on the
 *  wire as a res tag. */
export function heldEgressRids(sessionId: string): number[] {
    const s = held.get(sessionId);
    return s ? [...s] : [];
}
