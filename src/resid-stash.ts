// #9293: per-session ephemeral conduit for the upstream response id (resid).
//
// The WS transport stashes the resid when the upstream response is observed;
// the egress recording path (recordEgressGenerationOrphanEx) peeks it when it
// records the res row and stamps it as that row's msgid (the ledger-resident
// chain tail — see responses-thread-anchor.ts readResponseAnchor).
//
// This module is deliberately dependency-free (no getStore, no kernel) so BOTH
// the storage layer and the server layer can import it without a cycle. The
// stash is in-memory / per-process; the PERSISTENT record is the res row's
// msgid in the ledger, so this is a same-turn conduit, never a second truth.

const pendingResid = new Map<string, string>();

export function stashResponseAnchor(sessionId: string, resid: string): void {
    if (sessionId === "" || resid === "") return;
    pendingResid.set(sessionId, resid);
}

export function peekResponseAnchor(sessionId: string): string | undefined {
    const resid = pendingResid.get(sessionId);
    return resid && resid !== "" ? resid : undefined;
}

export function clearResponseAnchor(sessionId: string): void {
    pendingResid.delete(sessionId);
}
