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
// msgid of its own can still anchor).
//
// Recovery (owner ruling 2026-12-04: the envelope is the ONLY id protocol —
// NO fallback to the legacy full-resend msgid stamp, NO permanent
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
//
// #8915 + #8923 — the tail boundary is the last message the server RECORDED,
// located by the acp tag the server now stamps onto every response (#8923):
// each response's content carries the record-time acp tag (`<acp …>mNNNNN
// </acp>`, tag rid == the flow row's rid), the host stores it as returned and
// replays it in the next request's history. The client reads that tag off the
// branch messages and cuts its tail after the LAST tagged message (the last
// recorded response) — positioning by the SERVER's rid, NOT by the branch
// length (a host compaction restructures it and a length boundary reads every
// compaction as a shrunken branch → base handshake → 400 `envelope_base_mismatch`,
// spending the session) and NOT by the client's own memory of a host message
// id (a compaction folds it away, and an idless "" tool result carries no
// identity to remember). When NO branch message carries a tag — host
// compaction folded the recorded response into a summary — the client ships
// the branch's LAST entry as an ordinary new append: the anchor rid is still
// alive in the append-only ledger, the server appends the last entry and
// re-acks, the model keeps the full ledger and the session survives (the
// compression result rides as an ordinary new message).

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
    /** append only (#8716, anchor) — the SERVER-ISSUED message
     *  number (rid) of the last-acked element, echoed from the ack. The
     *  server reconciles the ledger against THIS (a rid a client with no
     *  msgid of its own can still anchor; it survives every fold because it
     *  is dispatched once and never re-issued). */
    anchorRid?: number;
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

// #8923 — every response the server records carries the record-time acp tag at
// the head of its content (`<acp tokens="…" type="…">mNNNNN</acp>`; the tag's
// rid IS the flow row's rid — stamped at record time by stampEgressOpCitations,
// never recomputed at serve time). The host stores the response as returned and
// replays it in the next request's history, so the client reads each message's
// rid off the tag and positions by it instead of remembering a host message id.
// Source rule: a literal <acp / </acp> is written with \x3c / \x3e escapes.
const ACP_TAG_RE = /^\x3cacp\b[^>]*>([^\x3c]*)\x3c\/acp\x3e/;
const ACP_REF_RE = /^m0*(\d{1,7})$/;

/** The first text a wire message carries — a string `content`, or the first
 *  `text` of a `content`/`parts` array (openai/anthropic `content`, google
 *  `parts`). null when the message has no text to read a tag off (tool
 *  results, system rows, exotic shapes) — those simply carry no rid. */
function leadingTextOf(msg: unknown): string | null {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) return null;
    const m = msg as Record<string, unknown>;
    const content = m["content"];
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        for (const part of content) {
            if (part !== null && typeof part === "object" && !Array.isArray(part)) {
                const t = (part as Record<string, unknown>)["text"];
                if (typeof t === "string") return t;
            }
        }
    }
    const parts = m["parts"];
    if (Array.isArray(parts)) {
        for (const part of parts) {
            if (part !== null && typeof part === "object" && !Array.isArray(part)) {
                const t = (part as Record<string, unknown>)["text"];
                if (typeof t === "string") return t;
            }
        }
    }
    return null;
}

/** The rid declared by the message's LEADING acp tag, or null when it carries
 *  none. This is the server's message number for the message — the position
 *  key #8915 cuts the tail at. Only a response the server recorded (and the
 *  host replayed) carries one; a request message never does. */
function readAcpTagRid(msg: unknown): number | null {
    const text = leadingTextOf(msg);
    if (text === null) return null;
    const tag = ACP_TAG_RE.exec(text);
    if (tag === null) return null;
    const ref = ACP_REF_RE.exec(tag[1].trim().toLowerCase());
    if (ref === null) return null;
    const rid = Number(ref[1]);
    return Number.isInteger(rid) && rid > 0 ? rid : null;
}

/** The wire message with its LEADING acp tag removed. #8915/#8923: the tag is
 *  a server-side positioning artifact — the client reads the rid off it to cut
 *  the tail, but must never SHIP it back. The host stores the reply as
 *  returned (tag included — it does not strip; envelope-attach keeps the wire
 *  element verbatim) and replays it in the next request's history, so without
 *  this strip every later request would re-ship a stale tag — one pointing at
 *  the response's rid — into the ledger as if the client had authored it. Only
 *  the LEADING tag is removed (a tag the model echoed mid-text belongs to the
 *  echo filter, not here). Recurses into the three text carriers: string
 *  `content`, `content` array parts, google `parts` array. Returns the SAME
 *  object when there is no leading tag, so untouched entries are not copied. */
function stripAcpTag(msg: unknown): unknown {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) return msg;
    const m = msg as Record<string, unknown>;
    // ACP_TAG_RE is ^-anchored, so replace() drops only the leading tag; the
    // record-time stamp glues exactly one "\n" after it (egress-record.ts:957),
    // so drop that one newline (/^\n/, not +: a reply that legitimately starts
    // with a newline keeps it — Review A nit, #8916). Deliberate asymmetry with
    // the boundary scan: strip removes ANY leading tag-shaped text — a malformed
    // tag must never ride into the ledger — while the scan honours only a VALID
    // rid on a response role as a boundary, so a garbage tag is cleaned off but
    // never cuts (the safe direction, Review A/B #8916).
    const strip = (s: string): string => s.replace(ACP_TAG_RE, "").replace(/^\n/, "");
    const content = m["content"];
    if (typeof content === "string") {
        const next = strip(content);
        return next === content ? m : { ...m, content: next };
    }
    if (Array.isArray(content)) {
        let changed = false;
        const parts = content.map((part) => {
            // A bare string part (non-standard, but cheap to honour) carries
            // text directly — strip it like an object part's `.text` (Review B
            // F2, #8916): a stale tag must not survive in a string part.
            if (typeof part === "string") {
                const next = strip(part);
                if (next !== part) { changed = true; return next; }
                return part;
            }
            if (part !== null && typeof part === "object" && !Array.isArray(part)) {
                const t = (part as Record<string, unknown>)["text"];
                if (typeof t === "string") {
                    const next = strip(t);
                    if (next !== t) { changed = true; return { ...part, text: next }; }
                }
            }
            return part;
        });
        return changed ? { ...m, content: parts } : m;
    }
    const parts = m["parts"];
    if (Array.isArray(parts)) {
        let changed = false;
        const next = parts.map((part) => {
            if (part !== null && typeof part === "object" && !Array.isArray(part)) {
                const t = (part as Record<string, unknown>)["text"];
                if (typeof t === "string") {
                    const stripped = strip(t);
                    if (stripped !== t) { changed = true; return { ...part, text: stripped }; }
                }
            }
            return part;
        });
        return changed ? { ...m, parts: next } : m;
    }
    return m;
}

/** Strip the positioning tag off every entry the payload will carry. The
 *  boundary scan reads tags off the ORIGINAL branch (before this runs), so the
 *  cut is unaffected; this only cleans what is shipped back, so a stale echoed
 *  tag never re-enters the ledger. Entries without a leading tag are returned
 *  by reference (stripAcpTag is identity on them). */
function shipEntries(entries: EnvEntry[]): EnvEntry[] {
    return entries.map((e) => {
        const msg = stripAcpTag(e.msg);
        return msg === e.msg ? e : { id: e.id, msg };
    });
}

/** The wire message's `role`, or null. The boundary rule (BOTH the tagged scan
 *  and the no-tag fallback) recognises a response message by role — openai /
 *  anthropic say "assistant", google says "model" — so a tag only marks a
 *  boundary when the message is ALSO a response (a tool result / user message
 *  that merely starts with tag-shaped text is not one — Review B F1, #8916),
 *  and when no tag is present the last response-ROLE message is the boundary.
 *  Both vocabularies are accepted. */
function entryRole(msg: unknown): string | null {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) return null;
    const role = (msg as Record<string, unknown>)["role"];
    return typeof role === "string" ? role : null;
}

export class EnvelopeClientState {
    /** sid -> the envelope tail the server last ACKED: `base` is the
     *  server-issued rid of the last acked element — the next append's anchor
     *  and base, echoed from the ack. The tail boundary itself is NOT stored
     *  here anymore: #8915/#8923 locate it by reading the acp tag rid off the
     *  branch messages (the last tagged message that is ALSO a response IS the
     *  boundary — a tag-shaped text on a tool result / user message does not
     *  cut), so there is no host message id / branch length to remember and no
     *  idless-"" sentinel to position around. */
    private acks = new Map<string, { base: number }>();
    /** sid -> a request whose envelope this client shaped is in flight. A
     *  response only stamps state for a sid that actually sent one (a
     *  concurrent legacy response never touches it). */
    private sent = new Set<string>();

    constructor(private ackCap = 4096) {}

    /** The `x_bili_env` body field for the OUTBOUND request of `sid`, or
     *  undefined when there is nothing to send (no entries).
     *
     * With an ack (#8915/#8923): "append" — anchorRid/base = the acked rid
     * (the server reconciles by rid), the tail = everything after the LAST
     * recorded RESPONSE. A response is located by ONE rule shared by both
     * scans — "the last response, by tag when it carries one": (1) the last
     * branch message carrying an acp tag AND a response role (assistant /
     * model); the tag is part of the stored message, so compaction cannot move
     * it, and a tag-shaped text on a tool result / user message does NOT cut
     * (it is not a response — Review B F1, #8916). (2) When NO branch message
     * carries a tag (host compaction folded the recorded response into a
     * summary), the last response-ROLE message is the boundary and everything
     * after it ships (a multi-entry tail keeps its siblings — Review B,
     * #8916); when no response message is present at all, the branch's LAST
     * entry rides as an ordinary new append. An empty tail is the legal
     * no-growth re-ask. The anchor rid is still alive in the append-only
     * ledger, the server appends the tail and re-acks, and the session survives
     * instead of riding the base handshake that 400s.
     * Without an ack: "base" (#8753 ③) — the client's ENTIRE branch, no ack
     * yet (fresh process after a restart, or first contact): the server
     * resolves it in one request (empty ledger → the session's create;
     * otherwise the branch must start with the recorded prefix up to the
     * stored base and the remainder is appended). The client never emits
     * `create` itself — per the owner ruling 2026-12-15 ("封死") create is
     * the FIRST-MESSAGE bootstrap ONLY and the server 400s it on a non-empty
     * ledger; the "base" handshake is the one bootstrap that works before AND
     * after a restart. The anchor is the server-issued rid (#8716), so this
     * works for a client that has no msgid of its own. */
    shape(sid: string, entries: EnvEntry[]): EnvPayload | undefined {
        if (!sid || entries.length === 0) return undefined;
        // Mark this sid in flight; on 200 the ack's rid is promoted into the
        // ack (the tail boundary needs no memory — it is read off the branch).
        this.sent.add(sid);
        const ack = this.acks.get(sid);
        if (ack !== undefined && ack.base > 0) {
            // The anchor the server reconciles by is `base` (the server-issued
            // rid) — unchanged. #8915/#8923 redefine only the TAIL: cut it at
            // the last recorded RESPONSE. Scan from the tail — the boundary is
            // the most recent one known. A tag is part of the stored message,
            // so host compaction cannot move it the way a length / host-id
            // boundary could.
            //
            // A tag alone does NOT mark a boundary (Review A/B, #8916): a
            // request-side message can genuinely start with tag-shaped text — a
            // tool result echoing history, a user quoting a tag — and treating
            // it as the boundary would silently drop every new entry between the
            // real response and the impostor. So a tag counts only when the
            // message is ALSO a response (assistant / model), mirroring the
            // no-tag fallback below. Both scans then share ONE rule: "the last
            // response, by tag when it carries one."
            let pos = -1;
            for (let i = entries.length - 1; i >= 0; i--) {
                const msg = entries[i]!.msg;
                if (readAcpTagRid(msg) === null) continue;
                const role = entryRole(msg);
                if (role === "assistant" || role === "model") { pos = i; break; }
            }
            if (pos >= 0) {
                // Normal: ship everything after the last recorded response (an
                // empty tail is the no-growth re-ask — the server rebuilds the
                // acked prefix, re-asks the model, records nothing).
                const tail = entries.slice(pos + 1);
                return { v: 1, cmd: "append", anchorRid: ack.base, base: ack.base, entries: shipEntries(tail) };
            }
            // NO branch message carries a tag — host compaction folded the
            // recorded response into a summary and restructured the branch
            // (#8915). Do NOT ride the base handshake: its prefix scan cannot
            // match a restructured branch against the append-only ledger and
            // 400s `envelope_base_mismatch`, spending the session.
            //
            // Read the boundary off the branch BY ROLE. When a response message
            // (assistant / model) IS present, the last one is the last thing the
            // server recorded and everything after it is new request content
            // (a user turn, parallel tool results) — ship ALL of it so a
            // multi-entry tail does not drop its siblings (Review B, #8916).
            // When NO response message is present (compaction folded the whole
            // branch into a summary), there is no recorded response to cut
            // after, so ship the branch's LAST entry as an ordinary new append
            // — the issue's "把最后一条消息当普通新消息发过去": the anchor rid is
            // still alive (append-only), the server appends it and re-acks, and
            // the model keeps the full ledger. (Shipping the WHOLE branch here
            // would re-ship already-recorded entries; the summary is a
            // client-side artifact the model does not need — its context is the
            // server's append-only ledger.)
            let boundary = -1;
            for (let i = entries.length - 1; i >= 0; i--) {
                const role = entryRole(entries[i]!.msg);
                if (role === "assistant" || role === "model") { boundary = i; break; }
            }
            const tail = boundary >= 0 ? entries.slice(boundary + 1) : entries.slice(entries.length - 1);
            return { v: 1, cmd: "append", anchorRid: ack.base, base: ack.base, entries: shipEntries(tail) };
        }
        return { v: 1, cmd: "base", entries: shipEntries(entries) };
    }

    /** The last response fault observed for a sid (status + fault header),
     *  cleared on the next 200 + well-formed ack — host observability: the
     *  no-fallback ruling (2026-12-04) makes a stuck-400 session RECUR every
     *  turn, so the host must see it once per fault instead of guessing.
     *  "" = none/healthy. */
    lastError = "";

    /** Record the ack from a response. Only consulted for the sid that just
     *  sent an envelope — a concurrent legacy response never stamps the state.
     *  200 + well-formed ack → remember (base = the server-issued rid of the
     *  last acked element; the #8915/#8923 tail boundary is read off the
     *  branch tags, not stored).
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
        if (!this.sent.has(sid)) return;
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
        // #8915/#8923 tail boundary is read off the branch's acp tags next
        // turn, so only the rid is promoted here.
        if (!Number.isInteger(base) || base <= 0) {
            // Well-formed envelope response with a malformed base: this WAS the
            // envelope dispatch, so consume `sent` — but KEEP the ack (#8738:
            // no silent create reset).
            this.sent.delete(sid);
            return;
        }
        this.sent.delete(sid);
        this.acks.set(sid, { base });
        this.lastError = "";
        if (this.acks.size > this.ackCap) {
            const oldest = this.acks.keys().next().value;
            if (oldest !== undefined) this.acks.delete(oldest);
        }
    }
}