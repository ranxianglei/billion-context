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

// Fold-guard flag key (#9214 M1): when a fold retires the ledger base, the
// next threads turn must re-anchor (CREATE) instead of continuing the stale
// upstream thread. The flag is stamped by the fold writer (plugin.ts) and
// cleared by the egress commit seam (handoff-response.ts) after a successful
// CREATE turn lands.
export const THREADS_REANCHOR_KEY = "threads:reanchorPending";
