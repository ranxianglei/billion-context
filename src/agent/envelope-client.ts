// Plugin envelope (discussions/7978) — the CLIENT side of the single id
// protocol, extracted from the pi extension (src/agent/pi.ts) into its own
// module so the state machine is unit-testable (the pi extension itself is
// only reachable through a live pi process).
//
// The client ships its wire elements (one entry per non-system wire
// element; ids proven by the host's own id seam) in the body under
// `x_bili_env`; the server re-canonicalizes, aligns against the egress
// ledger and acks the tail in `x-bili-ack` ("<base_rid>,<element count>").
//
// #8716 — the anchor is the SERVER-ISSUED message number (rid), not the
// client's msgid. The ack's first field is the rid of the LAST recorded
// element (dense, one-shot, never re-issued); the second is the element
// count. The client anchors its next append on that rid (universal: a
// client with no msgid of its own can still anchor) and cuts its tail at the
// acked element count (the client ships the full branch; the server records
// the tail). The legacy `anchorId` (a client msgid) still rides along for the
// stage-0 incremental-pin handoff, which is msgid-anchored; it degrades to
// "" for a client that has no msgid (the pin then append-all-falls, safe).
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
    /** append only (#8716, PREFERRED anchor) — the SERVER-ISSUED message
     *  number (rid) of the last-acked element, echoed from the ack. The
     *  server reconciles the ledger against THIS (a rid a client with no
     *  msgid of its own can still anchor; it survives every fold because it
     *  is dispatched once and never re-issued). */
    anchorRid?: number;
    /** append only (LEGACY anchor, kept for the stage-0 incremental-pin
     *  handoff, which is msgid-anchored) — the client msgid of the
     *  last-acked element, or "" when the client has no msgid for it. */
    anchorId?: string;
    /** create: the full branch. append: ONLY the entries after the anchor
     *  (the anchor row's bytes stay in the server's ledger, never re-sent). */
    entries: EnvEntry[];
}

export class EnvelopeClientState {
    /** sid -> the envelope tail the server last ACKED (#8716): `base` is the
     *  server-issued rid of the last acked element (the next append's anchor,
     *  echoed from the ack) and `count` is the number of acked elements (the
     *  tail boundary — the next append ships `entries.slice(count)`). */
    private acks = new Map<string, { base: number; count: number }>();
    /** sids that have an envelope attached to the OUTBOUND request awaiting a
     *  response — a response only stamps state for a sid that actually sent
     *  one (a concurrent legacy response never touches it). */
    private sent = new Set<string>();

    constructor(private ackCap = 4096) {}

    /** The `x_bili_env` body field for the OUTBOUND request of `sid`, or
     *  undefined when there is nothing to send (no entries).
     *
     * append when the acked element count is a real prefix of the branch and
     * there are newer entries (anchorRid = the acked rid, the tail = the
     * entries after the acked count); create otherwise (fresh session, the
     * branch shrank to/below the acked prefix — compaction/fork — or no ack
     * yet). The anchor is the server-issued rid (#8716), so this works for a
     * client that has no msgid of its own; the legacy msgid `anchorId` rides
     * along only for the stage-0 pin handoff and is "" when unavailable. */
    shape(sid: string, entries: EnvEntry[]): EnvPayload | undefined {
        if (!sid || entries.length === 0) return undefined;
        const ack = this.acks.get(sid);
        if (ack !== undefined && ack.base > 0 && ack.count > 0 && ack.count < entries.length) {
            const tail = entries.slice(ack.count);
            // The last acked element is entries[ack.count-1]; its rid is the
            // anchor and its msgid (when it has one) rides along for the pin.
            const anchorId = entries[ack.count - 1]?.id ?? "";
            this.sent.add(sid);
            return { v: 1, cmd: "append", anchorRid: ack.base, anchorId, entries: tail };
        }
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
        if (!this.sent.delete(sid)) return;
        if (status !== 200) {
            const fault = typeof headers?.["x-bili-env-fault"] === "string" ? headers["x-bili-env-fault"] : "";
            this.lastError = `status=${String(status)}${fault ? ` fault=${fault}` : ""}`;
            this.acks.delete(sid); // any failure → create mode (incl. reanchor — the only recovery)
            return;
        }
        const ack = headers?.["x-bili-ack"];
        if (typeof ack !== "string" || !/^\d+,\d+$/.test(ack)) { this.acks.delete(sid); return; } // gate off / record skipped → create mode
        const base = Number(ack.split(",")[0]);
        const count = Number(ack.split(",")[1]);
        if (!Number.isInteger(base) || base <= 0 || !Number.isInteger(count) || count < 0) { this.acks.delete(sid); return; }
        this.acks.set(sid, { base, count });
        this.lastError = "";
        if (this.acks.size > this.ackCap) {
            const oldest = this.acks.keys().next().value;
            if (oldest !== undefined) this.acks.delete(oldest);
        }
    }
}