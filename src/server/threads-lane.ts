// [#2926/#9214] anthropic Threads lane — recognition predicates.
//
// The old mirror/budget/reforge machinery is RETIRED (#9214): under the egress
// plane the ledger (egress_flow) is the single source of truth, so the threads
// lane no longer keeps a second copy of the history in `session_ext`. What
// remains here are the two predicates the live paths still use:
//   - isThreadsBody: does this request body carry a `thread` field (create/
//     continue)? The relay-rendering lane uses it to recognise a threads turn
//     and set the threads-mode flag.
//   - threadsBetaToDecline: for a Claude Code session bili compresses (its bili
//     MCP tools are on the wire), return the message-threads beta token to
//     decline — Claude Code answers the unknown-beta 400 by dropping threading
//     for the session and retrying with the full history (#2701).
//
// Thread tail bookkeeping (recordThreadTail/readThreadTail/resetThreadTailTracking)
// lives in thread-tracking.ts and is unchanged.

import type { EgressViewRow } from "../storage/egress-state.js";

// [#9214] session_ext key — the out-of-band compress fold writer (plugin.ts) stamps
// this true when it retires ledger rows mid-turn. The threads relay decision (lane-run)
// reads it to force a CREATE re-anchor on the next turn: a fold absorbed into the base
// would otherwise read as a pure append and CONTINUE a stale upstream thread (permanent
// divergence). Cleared once a CREATE re-anchors upstream to the folded ledger. It lives
// in session_ext (not session.metadata) because the folding turn never reaches save().
export const THREADS_REANCHOR_KEY = "threads:reanchorPending";

/** Does this request body carry an anthropic Threads `thread` field? */
export function isThreadsBody(parsed: unknown): boolean {
    const thread = (parsed as { thread?: unknown } | null)?.thread;
    if (typeof thread !== "object" || thread === null) return false;
    const type = (thread as { type?: unknown }).type;
    return type === "create" || type === "continue";
}

/** The message-threads token of an `anthropic-beta` header, when bili should decline it:
 *  the body is a threads turn of a Claude Code session bili compresses (its bili MCP tools
 *  are on the wire, or its MCP server registered the session). A continue carries only the
 *  new messages, so bili could neither nudge nor fold it (#2701). Claude Code answers the
 *  unknown-beta 400 by dropping the header and threading for the session and retrying with
 *  the full history. */
export function threadsBetaToDecline(parsed: unknown, betaHeader: string | string[] | undefined, biliToolsDeclared: boolean): string | undefined {
    if (!biliToolsDeclared || !isThreadsBody(parsed)) return undefined;
    const raw = Array.isArray(betaHeader) ? betaHeader.join(",") : betaHeader ?? "";
    return raw.split(",").map((s) => s.trim()).find((s) => s.startsWith("message-threads-"));
}

/** [#9214] Is the post-turn ledger a PURE APPEND of the pre-turn ledger?
 *  Every pre-turn message row (the rid-0 system sentinel excluded) survives at
 *  the head of the post-turn view with the same rid AND the same bytes; only
 *  brand-new rows follow. This is the structural form of the "all-I → continue"
 *  rule: a fold (a D-run retires rows) or a content edit (a U changes bytes)
 *  breaks the prefix and forces a create re-anchor, because upstream's thread
 *  no longer matches what bili is about to send. */
export function ledgerPureAppend(base: readonly EgressViewRow[], next: readonly EgressViewRow[]): boolean {
    const baseMsgs = base.filter((r) => r.rid !== 0 && r.rid !== undefined);
    const nextMsgs = next.filter((r) => r.rid !== 0 && r.rid !== undefined);
    if (nextMsgs.length < baseMsgs.length) return false;
    for (let i = 0; i < baseMsgs.length; i++) {
        if (baseMsgs[i].rid !== nextMsgs[i].rid) return false;
        if (baseMsgs[i].bytes !== nextMsgs[i].bytes) return false;
    }
    return true;
}
