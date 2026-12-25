// #9293: read the upstream response id (resid) back out of the EGRESS LEDGER
// for the responses WS delta relay — the ledger-resident counterpart of Claude
// threads' continuation tail.
//
// Owner ruling (2026-12-24, #9293): the resid rides in the msgid field of the
// res row it belongs to, written AT INSERT TIME by the capture path
// (recordEgressGenerationOrphanEx peeks the per-session stash in resid-stash.ts
// and stamps it). rid allocation stays the system's (diffEgressView) — NO
// separate carrier row, NO pre-booked rid, NO acp_resp_ namespace.
//
// This module is imported by the adapters / transport only. It never patches
// the run mainline (runLane / handle / loop core).

import { getStore } from "../persist.js";

export { stashResponseAnchor, peekResponseAnchor, clearResponseAnchor } from "../resid-stash.js";

interface ResponseAnchor {
    /** The upstream response id carried in the res row's msgid. */
    resid: string;
    /** The ledger rid of that res row (the delta cut boundary). */
    anchorRid: number;
}

// A res row's msgid is the resid only when the capture path stamped one; every
// other res row keeps msgid "" (the orphan sentinel). So "the latest res row
// with a non-empty msgid" IS the chain's tail anchor. res rows are server-
// issued and never carry a client identity, so a non-empty msgid here can never
// be a host msgid (the host check excludes res rows — see egress-lane-io.ts
// ledgerIsHost and store.ts egressHasHostMsgid).
export function readResponseAnchor(sessionId: string): ResponseAnchor | undefined {
    if (sessionId === "") return undefined;
    // getStore() is the SessionStore facade; the ledger reader (egressStateView)
    // lives on the UnifiedStore behind egressOpLogStore() — same path
    // recordEgressReply uses (egress-lane-io.ts).
    const st = getStore()?.egressOpLogStore();
    if (st == null) return undefined;
    let view: ReturnType<typeof st.egressStateView>;
    try {
        view = st.egressStateView(sessionId);
    } catch {
        return undefined;
    }
    for (let i = view.length - 1; i >= 0; i--) {
        const r = view[i]!;
        if (r.direction !== "res") continue;
        if (typeof r.msgid !== "string" || r.msgid === "") continue;
        // Ledger rows always carry a rid — diffEgressView allocates it at insert
        // (EgressViewRow.rid is optional only for client-built diff inputs). A res
        // row without one cannot be the delta-cut boundary, so skip it.
        // A res row without a ledger rid is not addressable, so it cannot be
        // the delta-cut anchor; EgressViewRow.rid is typed optional only for
        // client-built diff inputs — live-ledger rows always carry one.
        if (typeof r.rid !== "number") continue;
        return { resid: r.msgid, anchorRid: r.rid };
    }
    return undefined;
}
