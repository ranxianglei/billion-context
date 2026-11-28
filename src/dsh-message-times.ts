// Private DSH event times for the most recent session-surface messages (#6070).
export const DSH_MESSAGE_TIMES_HEADER = "x-bili-dsh-message-times";
export const DSH_EVENT_TAIL = 16;
const MAX_HEADER = 2048;

export interface DshTimedSession {
    id?: unknown;
    surface?: { nodes?: readonly number[] };
    eventAt?: (seq: number) => { time?: unknown } | undefined;
    deriveEventMessage?: (event: { time?: unknown }) => { id?: unknown; role?: unknown } | null;
}

function isEventTime(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
}

/** Both sides of the join are from this dispatch's session. A sequence is a
 *  position on the surface, never a message id or an inferred timestamp. */
export function dshEventTimeHeader(session: DshTimedSession | undefined, sid: string, messages: unknown, ids: readonly string[]): string | undefined {
    if (session?.id !== sid || typeof session.eventAt !== "function" || typeof session.deriveEventMessage !== "function"
        || !Array.isArray(messages) || messages.length !== ids.length) return;
    const nodes = session.surface?.nodes;
    if (!Array.isArray(nodes)) return;
    const roles = new Map<string, unknown>();
    for (let i = Math.max(0, ids.length - DSH_EVENT_TAIL); i < ids.length; i++) roles.set(ids[i]!, messages[i]?.role);
    const times = new Map<string, number>();
    const seen = new Set<string>();
    for (const seq of nodes.slice(-DSH_EVENT_TAIL)) {
        const event = session.eventAt(seq);
        if (!event || !isEventTime(event.time)) continue;
        const m = session.deriveEventMessage(event);
        if (!m || typeof m.id !== "string" || typeof m.role !== "string" || roles.get(m.id) !== m.role) continue;
        if (seen.has(m.id)) times.delete(m.id); // ambiguous event ownership
        else times.set(m.id, event.time);
        seen.add(m.id);
    }
    if (times.size === 0) return;
    const encoded = encodeURIComponent(JSON.stringify([...times]));
    return encoded.length <= MAX_HEADER ? encoded : undefined;
}

export function readDshEventTimes(raw: string): Map<string, number> | undefined {
    if (raw.length === 0 || raw.length > MAX_HEADER) return;
    try {
        const pairs: unknown = JSON.parse(decodeURIComponent(raw));
        if (!Array.isArray(pairs) || pairs.length === 0 || pairs.length > DSH_EVENT_TAIL) return;
        const times = new Map<string, number>();
        for (const pair of pairs) {
            if (!Array.isArray(pair) || pair.length !== 2) return;
            const [id, ts] = pair;
            if (typeof id !== "string" || !isEventTime(ts) || times.has(id)) return;
            times.set(id, ts);
        }
        return times;
    } catch {
        return;
    }
}
