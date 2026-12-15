// Plugin envelope (discussions/7978) — the CLIENT side of the single id
// protocol, extracted from the pi extension (src/agent/pi.ts) into its own
// module so the state machine is unit-testable (the pi extension itself is
// only reachable through a live pi process).
//
// The client ships its wire elements (one entry per non-system wire
// element; ids proven by the host's own id seam) in the body under
// `x_bili_env`; the server re-canonicalizes, aligns against the egress
// ledger and acks the tail in `x-bili-ack` ("<op_seq>,<element count>").
//
// Recovery (owner ruling 2026-12-04: the envelope is the ONLY id protocol
// — NO fallback to the legacy full-resend msgid stamp, NO permanent
// disable): after any failed turn the previous ack is FORGOTTEN (next turn
// re-sends `create`, which converges the ledger). A 400 +
// `x-bili-env-fault: envelope_malformed` (payload unacceptable — client/
// server version skew, an uncarriable shape) is NOT silently escaped to a
// legacy lane: the ack is forgotten (the next create retries the protocol)
// AND the fault is surfaced through `lastError` so the host logs it loudly
// — a session stuck 400ing is now visible by construction instead of
// hiding on a legacy lane it cannot reach. `envelope_reanchor` is likewise
// recoverable (ledger drift, a fresh create re-anchors).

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
     * acked id vanished from the branch).
     *
     * The anchor resolves to the LAST entry sharing `ack.lastId`
     * (lastIndexOf, not findIndex): the ack records the id of the LAST entry
     * sent, and a whole tool group — the assistant plus its N tool results —
     * shares one msgid (owner ruling 2026-12-15, #8696 follow-up). The server
     * spans its append prefix "to the anchor's LAST occurrence"
     * (rebuildAppendPrefix), so the client must cut the tail at the same
     * occurrence or it would re-send group members the ledger already owns.
     * For unique ids lastIndexOf === findIndex, so this only changes the
     * tool-group case.
     *
     * #8696 follow-up: a "" ack anchor is now a hard error, not a silent
     * create. §14 made "" a legal ENTRY id, and #8695 fell back to create
     * when the last-acked entry was "" (a turn ending on a tool result). With
     * whole-group inheritance that fallback is dead — a tool result always
     * carries the issuing assistant's msgid, so the anchor is never "" in a
     * well-formed conversation. A "" anchor here means inheritance failed (a
     * tool result whose call id matched no assistant) or a new "" id source
     * appeared: surface it instead of hiding it behind a re-create. If a
     * legitimate ""-anchor case is ever found, whitelist it here (owner
     * ruling 2026-12-15: forbid first, open a whitelist when a real case shows
     * up). */
    shape(sid: string, entries: EnvEntry[]): EnvPayload | undefined {
        if (!sid || entries.length === 0) return undefined;
        const ack = this.acks.get(sid);
        if (ack !== undefined && ack.lastId === "") {
            throw new Error(
                `envelope anchor is "" for sid ${sid} — whole-tool-group id inheritance (#8696 follow-up) ` +
                `should keep the anchor a real msgid; refusing to silently re-create. ` +
                `Whitelist a legitimate ""-anchor case here if one is ever proven.`,
            );
        }
        // LAST occurrence of the anchor id (a tool group shares one msgid;
        // the ack names the LAST entry sent — see the method doc). Manual
        // reverse scan: findLastIndex is ES2023 and this targets es2022.
        let at = -1;
        if (ack !== undefined) {
            for (let i = entries.length - 1; i >= 0; i--) {
                if (entries[i].id === ack.lastId) { at = i; break; }
            }
        }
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

    /** The last response fault observed for a sid (status + fault header),
     *  cleared on the next 200 — host observability: the no-fallback ruling
     *  (2026-12-04) makes a stuck-400 session RECUR every turn, so the host
     *  must see it once per fault instead of guessing. "" = none/healthy. */
    lastError = "";

    /** Record (or reset) the ack from a response. Only consulted for the
     *  sid that just sent an envelope — a concurrent legacy response never
     *  stamps the state. 200 + well-formed ack → remember; anything else →
     *  FORGET the previous ack (the next turn re-sends `create`, which
     *  converges the ledger). Forgetting matters: a stale anchor kept after
     *  a hard 400 would re-append into the same `envelope_reanchor` and
     *  loop forever — create is the ONLY recovery path. 2026-12-04 ruling:
     *  a 400 `envelope_malformed` no longer permanently disables the sid —
     *  it is surfaced via `lastError` and the protocol is retried (no
     *  legacy escape hatch exists anymore). */
    noteResponse(sid: string, status: unknown, headers: Record<string, unknown> | undefined): void {
        const lastId = this.lastSent.get(sid);
        if (!this.sent.delete(sid) || lastId === undefined) return;
        if (status !== 200) {
            const fault = typeof headers?.["x-bili-env-fault"] === "string" ? headers["x-bili-env-fault"] : "";
            this.lastError = `status=${String(status)}${fault ? ` fault=${fault}` : ""}`;
            this.acks.delete(sid); // any failure → create mode (incl. reanchor — the only recovery)
            return;
        }
        const ack = headers?.["x-bili-ack"];
        if (typeof ack !== "string" || !/^\d+,\d+$/.test(ack)) { this.acks.delete(sid); return; } // gate off / record skipped → create mode
        const seq = Number(ack.split(",")[0]);
        if (!Number.isInteger(seq) || seq <= 0) { this.acks.delete(sid); return; }
        this.acks.set(sid, { seq, lastId });
        this.lastError = "";
        if (this.acks.size > this.ackCap) {
            const oldest = this.acks.keys().next().value;
            if (oldest !== undefined) this.acks.delete(oldest);
        }
    }
}
