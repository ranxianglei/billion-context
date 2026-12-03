// Plugin envelope (discussions/7978) — the CLIENT side of the single id
// protocol, extracted from the pi extension (src/agent/pi.ts) into its own
// module so the state machine is unit-testable (the pi extension itself is
// only reachable through a live pi process).
//
// The client ships its wire elements (one entry per non-system wire
// element; ids proven by the lane walker in pi.ts) in the body under
// `x_bili_env`; the server re-canonicalizes, aligns against the egress
// ledger and acks the tail in `x-bili-ack` ("<op_seq>,<element count>").
//
// Recovery: after any failed turn the previous ack is FORGOTTEN (next turn
// re-sends `create`, which converges the ledger). ONE escape from that
// loop: a 400 + `x-bili-env-fault: envelope_malformed` means the PAYLOAD
// ITSELF is unacceptable (client/server version skew, an uncarriable
// shape) — re-creating would 400 forever (the 2026-11-30 field livelock),
// so the session is permanently disabled for the envelope and falls to the
// legacy full-resend. `envelope_reanchor` stays recoverable (ledger drift,
// a fresh create re-anchors).

export interface EnvEntry {
    id: string;
    msg: unknown;
}

export interface EnvPayload {
    v: 1;
    cmd: "create" | "append";
    /** append only — the id of the last entry the server last ACKED (the
     *  anchor is an id, not a re-sent row: the server looks it up in its
     *  own live ledger — owner ruling 2026-11-30). */
    anchorId?: string;
    /** create: the full branch. append: ONLY the entries after the anchor
     *  (the anchor row's bytes stay in the server's ledger, never re-sent). */
    entries: EnvEntry[];
}

export class EnvelopeClientState {
    /** sid -> the envelope tail the server last ACKED: the seq (server
     *  observation, log/dbg only — the client never echoes it) and the id
     *  of the last entry covered by the ack (the next append's ANCHOR). */
    private acks = new Map<string, { seq: number; lastId: string }>();
    private sent = new Set<string>();
    /** sid -> id of the LAST entry of the envelope just attached — promoted
     *  to the ack anchor only when the response comes back 200 + x-bili-ack. */
    private lastSent = new Map<string, string>();
    /** sids the server rejected as `envelope_malformed` — permanently on
     *  the legacy path for this process (a re-create would 400 forever).
     *  Capped like the other maps. */
    private disabled = new Set<string>();

    constructor(private ackCap = 4096) {}

    /** lastSent is capped like acks: a sid whose response never comes back
     *  (crash, network drop) must not grow the map forever. */
    private rememberLastSent(sid: string, id: string): void {
        this.lastSent.set(sid, id);
        if (this.lastSent.size > this.ackCap) {
            const oldest = this.lastSent.keys().next().value;
            if (oldest !== undefined) this.lastSent.delete(oldest);
        }
    }

    /** The `x_bili_env` body field for the OUTBOUND request of `sid`, or
     *  undefined when there is nothing to send (no entries).
     *
     * append when the last-acked id is still in the branch and is NOT the
     * last entry (anchorId + only the newer entries); create otherwise
     * (fresh session, branch shrank — compaction/fork — no ack yet, or the
     * acked id vanished from the branch). */
    shape(sid: string, entries: EnvEntry[]): EnvPayload | undefined {
        if (!sid || entries.length === 0) return undefined;
        if (this.disabled.has(sid)) return undefined; // malformed 400 — legacy full-resend, permanently
        const ack = this.acks.get(sid);
        const at = ack !== undefined ? entries.findIndex((e) => e.id === ack.lastId) : -1;
        if (ack !== undefined && at > 0 && at < entries.length - 1) {
            const tail = entries.slice(at + 1);
            this.rememberLastSent(sid, tail[tail.length - 1].id);
            this.sent.add(sid);
            return { v: 1, cmd: "append", anchorId: ack.lastId, entries: tail };
        }
        this.rememberLastSent(sid, entries[entries.length - 1].id);
        this.sent.add(sid);
        return { v: 1, cmd: "create", entries };
    }

    /** Record (or reset) the ack from a response. Only consulted for the
     *  sid that just sent an envelope — a concurrent legacy response never
     *  stamps the state. 200 + well-formed ack → remember; anything else →
     *  FORGET the previous ack (the next turn re-sends `create`, which
     *  converges the ledger). Forgetting matters: a stale anchor kept after
     *  a hard 400 would re-append into the same `envelope_reanchor` and
     *  loop forever — create is the ONLY recovery path. EXCEPT a
     *  400 + x-bili-env-fault: envelope_malformed, where even re-creating
     *  loops (the payload itself is unacceptable — version skew,
     *  uncarriable shape): the sid is disabled, the session stays on the
     *  legacy path. */
    noteResponse(sid: string, status: unknown, headers: Record<string, unknown> | undefined): void {
        const lastId = this.lastSent.get(sid);
        if (!this.sent.delete(sid) || lastId === undefined) return;
        if (status !== 200) {
            if (status === 400 && headers?.["x-bili-env-fault"] === "envelope_malformed") {
                this.disabled.add(sid);
                if (this.disabled.size > this.ackCap) {
                    const oldest = this.disabled.keys().next().value;
                    if (oldest !== undefined) this.disabled.delete(oldest);
                }
            }
            this.acks.delete(sid); // 400 envelope_reanchor / any failure → create mode
            return;
        }
        const ack = headers?.["x-bili-ack"];
        if (typeof ack !== "string" || !/^\d+,\d+$/.test(ack)) { this.acks.delete(sid); return; } // gate off / record skipped → create mode
        const seq = Number(ack.split(",")[0]);
        if (!Number.isInteger(seq) || seq <= 0) { this.acks.delete(sid); return; }
        this.acks.set(sid, { seq, lastId });
        if (this.acks.size > this.ackCap) {
            const oldest = this.acks.keys().next().value;
            if (oldest !== undefined) this.acks.delete(oldest);
        }
    }
}
