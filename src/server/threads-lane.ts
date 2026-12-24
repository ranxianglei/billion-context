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
// Thread tail bookkeeping (#9293): the tail is the upstream response id, stored
// in the LEDGER as the res row's msgid (stashed at message_start by the adapter,
// stamped by the egress recording path). resolveThreadsRelay reads it back via
// readResponseAnchor. No session.metadata tail — the ledger is the single truth.

import { getStore } from "../persist.js";
import type { Session } from "../session.js";
import { readResponseAnchor } from "./responses-thread-anchor.js";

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

// ---------------------------------------------------------------------------
// #9214 outbound relay decision — the OUTBOUND half of the threads protocol.
//
// The ledger (egress_flow) is the single source of truth and the inbound side
// already assembled the client delta onto it (egress-incremental.ts). What is
// left here is the outbound question: what `thread` field do we render for the
// upstream? The rule the owner set: a pure append (only I rows) is a CONTINUE
// that references the tail the upstream last confirmed; anything else (a fold
// re-anchored the ledger, or we never saw a tail) is a CREATE that re-uploads
// the full view. The decision is pure (reads only) — the fold flag is cleared
// later, at the res-done commit, by whoever owns the pending batch.
// ---------------------------------------------------------------------------

interface ThreadsRelayDecision {
    /** What `thread` field to render upstream. */
    mode: "create" | "continue";
    /** For a continue: the upstream message id to reference (the recorded tail). */
    previousMessageId?: string;
    /** True when this turn forces a CREATE because a fold re-anchor is pending
     *  (the res-done commit must clear THREADS_REANCHOR_KEY once the forward lands). */
    reanchored: boolean;
}

export function resolveThreadsRelay(session: Session, parsed: unknown): ThreadsRelayDecision | undefined {
    if (!isThreadsBody(parsed)) return undefined;
    const threadType = (parsed as { thread?: { type?: string } }).thread?.type;
    // A client CREATE always re-uploads the full history; nothing to re-anchor.
    if (threadType === "create") return { mode: "create", reanchored: false };
    // A continue: re-anchor (CREATE) when a fold is pending or we never saw the
    // upstream tail; otherwise CONTINUE referencing the recorded tail.
    const foldPending = getStore()?.getSessionExt(session.id, THREADS_REANCHOR_KEY) === true;
    const tailRef = readResponseAnchor(session.id)?.resid;
    if (!foldPending && tailRef !== undefined) {
        return { mode: "continue", previousMessageId: tailRef, reanchored: false };
    }
    return { mode: "create", reanchored: foldPending };
}
