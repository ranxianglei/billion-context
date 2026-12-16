// Plugin envelope (discussions/7978) — the CLIENT side of the single id
// protocol, extracted from the pi extension (src/agent/pi.ts) into its own
// module so the state machine is unit-testable (the pi extension itself is
// only reachable through a live pi process).
//
// The client ships its wire elements (one entry per non-system wire
// element; ids proven by the host's own id seam) in the body under
// `x_bili_env`; the server re-canonicalizes, aligns against the egress
// ledger and acks the tail in `x-bili-ack` ("<base_rid>").
//
// #8716 — the anchor is the SERVER-ISSUED message number (rid), not the
// client's msgid. The ack IS the rid of the LAST recorded element (dense,
// one-shot, never re-issued; #8753 ④ removed the element-count field — a
// server view observation the client only format-validated, never consumed).
// The client anchors its next append on that rid (universal: a client with no
// msgid of its own can still anchor) and cuts its tail at its OWN branch length
// at the ack (#8718; the client ships the full branch, the server records the
// tail). The legacy `anchorId` (a client msgid) still rides along for the
// stage-0 incremental-pin handoff, which is msgid-anchored; it degrades to
// "" for a client that has no msgid (the pin then append-all-falls, safe).
//
// Recovery (owner ruling 2026-12-04: the envelope is the ONLY id protocol
// — NO fallback to the legacy full-resend msgid stamp, NO permanent
// disable): a failed turn surfaces the fault through `lastError` so the host
// logs it loudly, and KEEPS the previous ack — the silent create-resend
// self-heal that used to forget the ack (re-sending `create` to converge the
// ledger) was removed on purpose (#8738), so a hard fault is visible instead
// of papered over by a quiet full-branch re-send.
//
// #8753 — the base lives on the SERVER (sessions.egress_base_rid, written on
// every ack) and the client no longer needs any host-side persistence to
// survive a restart: a client with NO ack sends its ENTIRE branch as cmd
// "base" and the server resolves the continuation point in that same request
// (empty ledger → it IS the session's create; otherwise the branch must start
// with the recorded prefix up to the stored base, and the remainder is
// appended). The client never sends `create` itself anymore — per the owner
// ruling 2026-12-15 ("封死") create is the FIRST-MESSAGE bootstrap ONLY and
// the server 400s it on a non-empty ledger; the "base" handshake is the one
// bootstrap that works before AND after a restart. On every 200 the client
// saves the acked base and echoes it back (`base`), so a restarted/forked
// client whose view diverged is fenced hard (400 `envelope_base_mismatch`)
// instead of silently re-converging.

export interface EnvEntry {
    id: string;
    msg: unknown;
}

export interface EnvPayload {
    v: 1;
    /** "base" (#8753 ③): the client's ENTIRE branch, sent when it has no ack
     *  — the server resolves the continuation point (create on an empty
     *  ledger, append of the remainder past the recorded prefix otherwise).
     *  "create"/"append": the server still accepts them (pre-upgrade clients,
     *  re-prepare replays); the client itself only ever emits "base" and
     *  "append" now. */
    cmd: "create" | "append" | "base";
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
    /** The base the client SAVED from the last response (owner ruling
     *  2026-12-16 m02371): the last-acked rid, echoed back so the server can
     *  prove the client's ledger view has not diverged (restart/fork). A
     *  mismatch with the server's current base is a hard 400
     *  `envelope_base_mismatch`. Undefined on a fresh session (no ack yet) —
     *  the server skips the check then. Equal to `anchorRid` on an append. */
    base?: number;
    /** create: the full branch. append: ONLY the entries after the anchor
     *  (the anchor row's bytes stay in the server's ledger, never re-sent). */
    entries: EnvEntry[];
}

export class EnvelopeClientState {
    /** sid -> the envelope tail the server last ACKED (#8716, #8718): `base` is
     *  the server-issued rid of the last acked element (the next append's
     *  anchor, echoed from the ack) and `count` is the CLIENT'S OWN branch
     *  length at that ack — the tail boundary the next append cuts at. `count`
     *  is deliberately the client's branch length, NOT a server view count
     *  (#8753 ④ removed that field from the wire): a fold collapses K covered
     *  elements into one summary carrier, so a server view count SHRINKS while
     *  the client's branch is untouched.
     *  Cutting at the server's count would re-ship the fold's tail as "new"
     *  (#8718 blocker — duplicate wire elements + duplicate ledger rows). The
     *  client's branch length is fold-immune: the server records exactly what
     *  the client ships, so after a 200 the server holds the client's first
     *  `count` elements and the next append ships `entries.slice(count)`. */
    private acks = new Map<string, { base: number; count: number }>();
    /** sid -> the branch length (entries.length) of the OUTBOUND request
     *  awaiting a response. A response only stamps state for a sid that actually
     *  sent one (a concurrent legacy response never touches it); on 200 the
     *  length is promoted to `acks.count` (the fold-immune tail boundary). */
    private sent = new Map<string, number>();

    constructor(private ackCap = 4096) {}

    /** The `x_bili_env` body field for the OUTBOUND request of `sid`, or
     *  undefined when there is nothing to send (no entries).
     *
     * append when the acked element count is a real prefix of the branch and
     * there are newer entries (anchorRid = the acked rid, the tail = the
     * entries after the acked count, `base` = the acked rid echoed back for
     * the server's divergence fence); "base" (#8753 ③) otherwise — the
     * client's ENTIRE branch, no ack yet (fresh process after a restart, or
     * first contact): the server resolves it in one request (empty ledger →
     * the session's create; otherwise the branch must start with the
     * recorded prefix up to the stored base and the remainder is appended).
     * The client never emits `create` itself — per the owner ruling
     * 2026-12-15 ("封死") create is the FIRST-MESSAGE bootstrap ONLY and the
     * server 400s it on a non-empty ledger; the "base" handshake is the one
     * bootstrap that works before AND after a restart, so a restart no
     * longer spends the session. A branch that SHRANK past the acked
     * boundary (compaction/fork) also rides "base": the server's prefix scan
     * detects the divergence and 400s `envelope_base_mismatch` — surfaced
     * visibly through `lastError`, never silently re-converged.
     * The anchor is the server-issued rid (#8716), so this works for a
     * client that has no msgid of its own; the legacy msgid `anchorId` rides
     * along only for the stage-0 pin handoff and is "" when unavailable. */
    shape(sid: string, entries: EnvEntry[]): EnvPayload | undefined {
        if (!sid || entries.length === 0) return undefined;
        // Remember this request's branch length; on 200 it becomes the next
        // append's tail boundary — the client's own fold-immune count (#8718),
        // never the server's (possibly folded) view count.
        this.sent.set(sid, entries.length);
        const ack = this.acks.get(sid);
        if (ack !== undefined && ack.base > 0 && ack.count > 0) {
            // The last acked element is entries[ack.count-1]; its msgid (when it
            // has one) rides along for the stage-0 pin handoff. The anchor the
            // server reconciles by is `base` (the server-issued rid).
            const anchorId = entries[ack.count - 1]?.id ?? "";
            if (ack.count < entries.length) {
                // The branch GREW: ship the entries after the acked boundary.
                const tail = entries.slice(ack.count);
                return { v: 1, cmd: "append", anchorRid: ack.base, anchorId, base: ack.base, entries: tail };
            }
            if (ack.count === entries.length) {
                // The branch did NOT grow — a retry after an empty/partial model
                // response (the host re-asks with the same context, e.g. dsh's
                // per-step loop after a 0-token completion). Ship an EMPTY-TAIL
                // append: the server rebuilds the acked prefix, re-asks the
                // model, records NOTHING and re-acks the same boundary. This is
                // the no-growth path the 2026-12-15 create fence makes
                // MANDATORY — a `create` here would 400 `envelope_create_not_first`
                // on the live ledger and spend the session (owner ruling: create
                // is the first-message bootstrap only). The boundary is unchanged
                // (noteResponse promotes count = sentLen = the same length).
                return { v: 1, cmd: "append", anchorRid: ack.base, anchorId, base: ack.base, entries: [] };
            }
            // ack.count > entries.length — the branch SHRANK (client-side
            // compaction / fork): it is no longer a prefix-extension of the
            // acked boundary, so it cannot be appended. It rides the "base"
            // handshake below: the server's prefix scan sees the divergence
            // and 400s `envelope_base_mismatch` — the session is spent, a new
            // sid is needed, and the fault is visible (no silent re-seed).
        }
        return { v: 1, cmd: "base", entries };
    }

    /** The last response fault observed for a sid (status + fault header),
     *  cleared on the next 200 + well-formed ack — host observability: the
     *  no-fallback ruling (2026-12-04) makes a stuck-400 session RECUR every
     *  turn, so the host must see it once per fault instead of guessing.
     *  "" = none/healthy. */
    lastError = "";

    /** Record the ack from a response. Only consulted for the sid that just
     *  sent an envelope — a concurrent legacy response never stamps the state.
     *  200 + well-formed ack → remember (base = the server-issued rid; count =
     *  the client's branch length at send time, the fold-immune tail boundary).
     *  A non-200 surfaces the fault via `lastError`; a malformed/missing ack
     *  (or a malformed base) on a 200 leaves the prior ack UNTOUCHED WITHOUT a
     *  `lastError` (a swallowed write or concurrent response is not a fault).
     *  The silent create-resend
     *  self-heal that used to forget the ack on failure was removed on
     *  purpose (#8738): a hard fault must surface to the host, not be papered
     *  over by a quiet full-branch re-send. The 2026-12-15 "封死" ruling
     *  fenced `create` on a live ledger, so for most faults keeping the
     *  boundary and re-appending is the only convergence path. The ONE
     *  exception is `envelope_base_mismatch` (#8753, review F2): the stored
     *  base moved past our ack (the server records before dispatching
     *  upstream, so a post-record upstream failure desyncs the two), and a
     *  kept ack can never converge — the ack is dropped there and the next
     *  turn rides a "base" handshake instead. A 400 `envelope_malformed` /
     *  `envelope_reanchor` recurs visibly through `lastError` (no legacy
     *  escape hatch exists). */
    noteResponse(sid: string, status: unknown, headers: Record<string, unknown> | undefined): void {
        const sentLen = this.sent.get(sid);
        if (sentLen === undefined) return;
        if (status !== 200) {
            this.sent.delete(sid);
            const fault = typeof headers?.["x-bili-env-fault"] === "string" ? headers["x-bili-env-fault"] : "";
            this.lastError = `status=${String(status)}${fault ? ` fault=${fault}` : ""}`;
            if (fault === "envelope_base_mismatch") {
                // #8753 (review F2): the server's stored base moved past ours
                // — the ONLY 400 where keeping the boundary can never
                // converge. The server records the turn BEFORE dispatching
                // upstream, so an upstream failure (529/timeout/reset) after
                // the record leaves stored base ahead of our last ack; a
                // kept ack would re-echo the stale base and 400 forever.
                // Drop the ack instead: the next turn rides a "base"
                // handshake, and the server's prefix scan decides — a healthy
                // desync re-aligns (continuation), a genuine fork/restart
                // diverges and 400s again, visibly (the fence itself is
                // unchanged).
                this.acks.delete(sid);
                return;
            }
            // KEEP the ack for every OTHER fault (#8738): a failed turn must
            // not reset the boundary — the 2026-12-15 "封死" fence rejects a
            // create on a live ledger (`envelope_create_not_first`), so the
            // only convergence path is to re-append from the last good
            // boundary. A stale anchor after a hard 400 makes `envelope_reanchor`
            // recur visibly through `lastError` — by design: a stuck session
            // stays visible instead of silently re-seeding.
            return;
        }
        const ack = headers?.["x-bili-ack"];
        if (typeof ack !== "string" || !/^\d+$/.test(ack)) {
            // 200 WITHOUT a well-formed ack. Two cases share this shape and we
            // must NOT consume `sent` for either:
            //  (a) #8718 swallowed write — the turn was served but its record
            //      was skipped; KEEP the ack so the boundary does not advance
            //      past unrecorded elements (create is fenced on a live ledger,
            //      so re-shipping the same tail as an append is the only
            //      convergence path left).
            //  (b) a CONCURRENT / duplicate response on the shared session
            //      (observed live 2026-12-16, dsh stub cell): the proxy emits a
            //      no-ack 200 for one dispatch — e.g. an aux session-title
            //      request sharing the conversation id — while the acked 200
            //      for the SAME sid is still in flight. Consuming `sent` here
            //      would discard the real ack that lands a moment later,
            //      forcing the next request into a `create` the fence then
            //      rejects — spending a healthy session. Leaving `sent` in
            //      place lets the acked response record the boundary; a
            //      genuinely swallowed write is simply overwritten by the next
            //      shape() for this sid.
            return;
        }
        const base = Number(ack);
        // The ack is the bare base rid (#8753 ④ removed the element-count
        // field — a server view observation the client never consumed). The
        // boundary is the client's own branch length at this ack (`sentLen`),
        // which a fold cannot shrink (#8718).
        if (!Number.isInteger(base) || base <= 0) {
            // Well-formed envelope response with a malformed base: this WAS the
            // envelope dispatch, so consume `sent` — but KEEP the ack (#8738:
            // no silent create reset).
            this.sent.delete(sid);
            return;
        }
        this.sent.delete(sid);
        this.acks.set(sid, { base, count: sentLen });
        this.lastError = "";
        if (this.acks.size > this.ackCap) {
            const oldest = this.acks.keys().next().value;
            if (oldest !== undefined) this.acks.delete(oldest);
        }
    }

    /** Seed one sid's ack boundary from a HOST-OWNED persistence store — an
     *  OPTIONAL optimization, NOT a requirement (#8753). A per-turn host that
     *  persists the boundary can resume with an append instead of re-sending
     *  its whole branch as a `base` handshake. The handshake is the universal
     *  fallback: a stale or missing boundary self-heals through it (a stale echo
     *  is rejected with `envelope_base_mismatch`, the client drops the ack, and
     *  the next request re-handshakes), so persistence is never required for
     *  correctness. No-op when the sid already has a live ack (the live state
     *  wins) or the boundary is malformed. */
    hydrate(sid: string, boundary: { base: number; count: number } | undefined): void {
        if (!sid || boundary === undefined) return;
        if (!Number.isInteger(boundary.base) || boundary.base <= 0) return;
        if (!Number.isInteger(boundary.count) || boundary.count <= 0) return;
        if (!this.acks.has(sid)) this.acks.set(sid, { base: boundary.base, count: boundary.count });
    }

    /** The current ack boundary for `sid` (undefined when none) — the value a
     *  persisting host writes back after each acked response. */
    boundary(sid: string): { base: number; count: number } | undefined {
        const a = this.acks.get(sid);
        return a === undefined ? undefined : { base: a.base, count: a.count };
    }
}