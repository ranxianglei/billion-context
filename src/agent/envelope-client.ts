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
// tail).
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

/** The rid an element's own leading acp tag declares: `<acp ... >mNNNNN</acp>`
 *  (the record-time tag stamped by the server — kernel render-refs acpTag).
 *  Also reports the tag's `dir` attribute so a response row (`dir="res"`) is
 *  recognised: the cut lands AFTER the last `dir="res"` element on the branch
 *  (the reply is never echoed back). */
const LEADING_TAG_RE = /^\x3cacp\b([^>]*)>([^\x3c]*)\x3c\/acp\x3e/;
const REF_RE = /^m0*(\d{1,7})$/;

function tagInfo(entry: EnvEntry | undefined): { rid: number; dir: "req" | "res" } | undefined {
    if (entry === undefined) return undefined;
    const msg = entry.msg as Record<string, unknown> | null | undefined;
    if (msg === null || typeof msg !== "object") return undefined;
    const text = extractText(msg);
    if (text === undefined) return undefined;
    const m = LEADING_TAG_RE.exec(text);
    if (m === null) return undefined;
    const ref = REF_RE.exec(m[2]!);
    if (ref === null) return undefined;
    const rid = Number(ref[1]);
    if (!Number.isInteger(rid) || rid < 1) return undefined;
    return { rid, dir: /\bdir="res"/.test(m[1]!) ? "res" : "req" };
}

/** The leading text of a wire entry message, across the four protocols. */
function extractText(msg: Record<string, unknown>): string | undefined {
    const content = msg.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        for (const block of content) {
            if (block !== null && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
                const b = block as { type?: unknown; text: string };
                if (b.type === undefined || b.type === "text" || b.type === "output_text" || b.type === "input_text") return b.text;
            }
        }
        return undefined;
    }
    const parts = msg.parts;
    if (Array.isArray(parts)) {
        for (const block of parts) {
            if (block !== null && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") return (block as { text: string }).text;
        }
    }
    if (msg.type === "function_call" || msg.type === "function_call_output") return undefined;
    return undefined;
}

/** The index of the LAST element of `conv` carrying the server's reply tag
 *  (`dir="res"`), or -1 when none does. This is the anchor for the client-side
 *  full→incremental conversion (#8994): the element it names — and everything
 *  after it — is shipped; the prefix before it stays in the server's ledger.
 *  The anchor lives IN the conversation (its acp tag), so a restarted client
 *  re-derives it from the conversation it already holds — no ack, no on-disk
 *  boundary state (idless, mirroring the proxy channel). */
export function findLastResTagIndex(conv: readonly unknown[]): number {
    for (let i = conv.length - 1; i >= 0; i--) {
        const el = conv[i];
        if (el === null || typeof el !== "object") continue;
        const info = tagInfo({ id: "", msg: el });
        if (info !== undefined && info.dir === "res") return i;
    }
    return -1;
}

export class EnvelopeClientState {
    /** sid -> the last server-confirmed rid (the `x-bili-ack` value). The next
     *  append anchors on it and echoes it as `base`. There is NO client-side
     *  branch count any more (#8915): the tail is cut by locating the rid in
     *  the branch, never by an observed length that a host compaction breaks. */
    private acks = new Map<string, number>();
    /** sid -> true while a request is in flight (a response only stamps state
     *  for a sid that actually sent one; a concurrent legacy response never
     *  touches it). */
    private sent = new Set<string>();

    constructor(private ackCap = 4096) {}

    /** Mark `sid` as in-flight so the next response stamps its state
     *  (#8994: the incremental body no longer rides an envelope, but the
     *  fault-observability seam — lastError — still keys off a real send). */
    markSent(sid: string): void {
        this.sent.add(sid);
    }

    /** The `x_bili_env` body field for the OUTBOUND request of `sid`, or
     *  undefined when there is nothing to send (no entries).
     *
     *  With an ack: cmd "append", anchorRid = base = the acked rid. The tail is
     *  every entry AFTER the last entry carrying the server's tag — normally
     *  the reply the server just recorded (`dir="res"`), so the tail is the
     *  entries after the reply and the reply itself is not shipped back (no
     *  echo). A tagged entry that is itself the last one → empty tail append
     *  (the server re-asks and re-acks the same boundary). When the tagged
     *  reply is no longer on the branch (compaction rewrote it), only the
     *  branch's last entry is shipped — the server holds the history; it
     *  accepts what is new by rid.
     *
     *  Without an ack (fresh process after a restart): cmd "base" with the
     *  entire branch — the server resolves the continuation point by rid. */
    shape(sid: string, entries: EnvEntry[]): EnvPayload | undefined {
        if (!sid || entries.length === 0) return undefined;
        this.sent.add(sid);
        const base = this.acks.get(sid);
        if (base === undefined || base <= 0) return { v: 1, cmd: "base", entries };
        // Cut by rid: the reply the server just recorded carries its tag
        // (dir="res") or, failing a dir attribute (older rows), the acked rid.
        let cut = -1;
        for (let i = entries.length - 1; i >= 0; i--) {
            const t = tagInfo(entries[i]);
            if (t === undefined) continue;
            if (t.dir === "res") { cut = i; break; }
            if (t.rid === base) { cut = i; break; }
        }
        if (cut === -1) {
            // The tagged reply is gone from the branch (compaction). Ship the
            // last entry only; the server splits accepted vs fresh by rid.
            return { v: 1, cmd: "append", anchorRid: base, base, entries: entries.slice(-1) };
        }
        return { v: 1, cmd: "append", anchorRid: base, base, entries: entries.slice(cut + 1) };
    }

    /** The last response fault observed for a sid (status + fault header),
     *  cleared on the next 200 + well-formed ack — host observability: the
     *  no-fallback ruling (2026-12-04) makes a stuck-400 session RECUR every
     *  turn, so the host must see it once per fault instead of guessing.
     *  "" = none/healthy. */
    lastError = "";

    /** Record the ack from a response. Only consulted for the sid that just
     *  sent an envelope — a concurrent legacy response never stamps the state.
     *  200 + well-formed ack → remember the rid. A non-200 surfaces the fault
     *  via `lastError`; a malformed/missing ack (or a malformed base) on a 200
     *  leaves the prior ack UNTOUCHED WITHOUT a `lastError` (a swallowed write
     *  or concurrent response is not a fault). The silent create-resend
     *  self-heal was removed on purpose (#8738). The ONE exception where the
     *  ack is dropped is `envelope_base_mismatch` (#8753, review F2): the
     *  stored base moved past our ack, so the next turn rides a "base"
     *  handshake instead. */
    noteResponse(sid: string, status: unknown, headers: Record<string, unknown> | undefined): void {
        if (!this.sent.has(sid)) return;
        if (status !== 200) {
            this.sent.delete(sid);
            const fault = typeof headers?.["x-bili-env-fault"] === "string" ? headers["x-bili-env-fault"] : "";
            this.lastError = `status=${String(status)}${fault ? ` fault=${fault}` : ""}`;
            if (fault === "envelope_base_mismatch") {
                this.acks.delete(sid);
            }
            return;
        }
        const ack = headers?.["x-bili-ack"];
        if (typeof ack !== "string" || !/^\d+$/.test(ack)) {
            // 200 WITHOUT a well-formed ack (swallowed write, or a concurrent
            // aux response): keep `sent` so the acked response still lands; the
            // prior ack stays.
            return;
        }
        const base = Number(ack);
        if (!Number.isInteger(base) || base <= 0) {
            this.sent.delete(sid);
            return;
        }
        this.sent.delete(sid);
        this.acks.set(sid, base);
        this.lastError = "";
        if (this.acks.size > this.ackCap) {
            const oldest = this.acks.keys().next().value;
            if (oldest !== undefined) this.acks.delete(oldest);
        }
    }
}
