// 2026-11-29 (id-envelope rewrite, PRINCIPLE P2): branch-id COLLECTION —
// the "collect + send, zero proof" half of the rewrite.
//
// The churn incident (#7884-class): the proof walker (pi-msgids.ts) walked
// the outgoing wire against the session branch in lockstep and, on the FIRST
// unprovable shape (a pure-thinking degenerate turn is the known trigger),
// refused the WHOLE list — all-or-nothing. The turn then arrived id-less,
// the server stamped it with content-hash (h_) ids, the client (which will
// never send those ids back) left the ledger renumbered, and every later
// turn re-derived h_ ids that no longer matched — a permanent D+I/U storm
// for that session, invisible to any per-turn check.
//
// P2 removes the all-or-nothing: the client COLLECTS the stable ids of its
// branch message entries (the host's own identity — randomUUID-8 for
// pi, host UUIDs for dsh) and sends them as a plain list. It does NOT
// prove that any wire line up with any entry: the SERVER aligns the list
// against its egress ledger by bytes (P3) — it knows exactly what it
// injected (nudges, system rows), and the ids absent from the ledger are
// the fresh tail's, in order. A collection miss costs ONE re-identification
// round; it can never strand the session in the h_ baseline again.
//
// Scope: pi-family branches (SessionEntry shape). The collector is a PURE
// reader — no state, no wire knowledge, never throws.
import { entryFingerprint } from "./pi-msgids.js";

/** The stable message ids of the branch, in branch order.
 *
 *  * message / custom_message entries that are VISIBLE on the wire
 *    (non-empty fingerprint — the same visibility test the proof walker
 *    uses) contribute their `id`;
 *  * control entries (thinking_level_change, model_change, label, ...) and
 *    compaction / branch_summary markers carry no wire id of their own —
 *    skipped (the server aligns by bytes; only message ids travel);
 *  * malformed entries are skipped individually — one bad entry must never
 *    drop the rest (that was the incident).
 *
 *  Returns undefined when the branch is unusable (not an array) or yields
 *  no ids at all — the caller treats that as "no list this turn". */
export function collectBranchMsgIds(branch: unknown): string[] | undefined {
    if (!Array.isArray(branch)) return undefined;
    const ids: string[] = [];
    for (const raw of branch) {
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
        const entry = raw as Record<string, unknown>;
        if (typeof entry.type !== "string") continue;
        if (entry.type !== "message") continue; // control/summary/custom entries
        // carry no wire-visible message id (custom entries are context-silent)
        const parts = entryFingerprint(entry);
        if (parts === undefined || parts.length === 0) continue; // invisible on the wire
        if (typeof entry.id !== "string" || entry.id.length === 0) continue;
        ids.push(entry.id);
    }
    return ids.length > 0 ? ids : undefined;
}
