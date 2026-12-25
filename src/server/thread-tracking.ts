import type { Session } from "../session.js";

// #2701/#9214: Anthropic Threads tail bookkeeping. A threads-continue request
// carries ONLY the turn's delta messages — the conversation lives server-side,
// keyed by `thread.previous_message_id`. The proxy remembers the response ids
// it has observed on the wire (message_start of every round) so the outbound
// thread field can reference the current tail.
//
// The old inbound retargeting (rewriteInboundThreadContinue) that repaired stale
// continue targets is RETIRED — #9214 relay rendering ignores the client's
// thread reference entirely and renders its own chain from the ledger, so a
// stale inbound target can never reach the wire.

const THREAD_TAIL_KEY = "anthropicThreadTail";
const CONSUMED_CAP = 20;

interface ThreadTailTracking {
    /** Latest response id observed on the wire — the real thread tail. */
    tail: string;
    /** Ids already continued past (superseded by later rounds), oldest first. */
    consumed: string[];
}

export function readThreadTail(session: Session): ThreadTailTracking | undefined {
    const v = session.metadata[THREAD_TAIL_KEY];
    if (!v || typeof v !== "object") return undefined;
    const t = v as { tail?: unknown; consumed?: unknown };
    if (typeof t.tail !== "string") return undefined;
    const consumed = Array.isArray(t.consumed)
        ? t.consumed.filter((x): x is string => typeof x === "string")
        : [];
    return { tail: t.tail, consumed };
}

/**
 * Record a response id observed on the wire, in observe order. The first id
 * of a turn rolls the previous tail into the consumed set (this turn's round-1
 * request continued past it); later ids are bili's internal rounds rolling the
 * tail forward.
 */
export function recordThreadTail(session: Session, id: string): void {
    const prev = readThreadTail(session);
    if (prev && prev.tail === id) return;
    if (prev) {
        const consumed = [...prev.consumed.filter((x) => x !== prev.tail && x !== id), prev.tail];
        while (consumed.length > CONSUMED_CAP) consumed.shift();
        session.metadata[THREAD_TAIL_KEY] = { tail: id, consumed };
    } else {
        session.metadata[THREAD_TAIL_KEY] = { tail: id, consumed: [] };
    }
}

export function resetThreadTailTracking(session: Session): void {
    delete session.metadata[THREAD_TAIL_KEY];
}
