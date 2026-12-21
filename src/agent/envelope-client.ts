// Plugin envelope (discussions/7978) — the CLIENT side of the egress
// incremental protocol, extracted from the pi extension (src/agent/pi.ts) into
// its own module so the helpers are unit-testable (the pi extension itself is
// only reachable through a live pi process).
//
// #8994 retired the `x_bili_env` envelope wire: the client now sends an
// ORDINARY body whose conversation envelope-attach.ts truncates to
// [anchor + delta]. The anchor is the conversation's last `dir="res"` tag
// element (findLastResTagIndex below), re-derived from the client's own
// conversation — idless, no ack, no on-disk boundary. This module keeps the
// pieces that survive that shift: the res-tag anchor finder (tagInfo /
// findLastResTagIndex / extractText) and the fault-observability seam
// (markSent / noteResponse / lastError — a stuck-400 session is logged loudly
// by the host instead of papered over by a quiet full-branch re-send).
//
// The retired x_bili_env create/append/base state machine (shape / EnvPayload /
// the acks map) is GONE (#8994): attach() cuts by res-tag, not by ack, so the
// client no longer builds or tracks envelope payloads. What remains is the
// res-tag anchor finder and the fault-observability seam below.

export interface EnvEntry {
    id: string;
    msg: unknown;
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
    /** sid -> true while a request is in flight (a response only stamps state
     *  for a sid that actually sent one; a concurrent legacy response never
     *  touches it). */
    private sent = new Set<string>();

    /** Mark `sid` as in-flight so the next response stamps its state
     *  (#8994: the incremental body no longer rides an envelope, but the
     *  fault-observability seam — lastError — still keys off a real send). */
    markSent(sid: string): void {
        this.sent.add(sid);
    }

    /** The last response fault observed for a sid (status + fault header),
     *  cleared on the next 200 + well-formed ack — host observability: the
     *  no-fallback ruling (2026-12-04) makes a stuck-400 session RECUR every
     *  turn, so the host must see it once per fault instead of guessing.
     *  "" = none/healthy. */
    lastError = "";

    /** Fault observability for a sent session (#8994: the envelope ack is gone,
     *  so this no longer records a rid — it only surfaces the last fault and
     *  gates on a real send). Only consulted for the sid that just sent
     *  (markSent); a concurrent legacy response never touches the state. A
     *  non-200 records the fault (status + the `x-bili-env-fault` header) in
     *  `lastError`; a 200 with a well-formed ack clears `lastError`. A missing
     *  or malformed ack on a 200 is not a fault (a swallowed write or a
     *  concurrent response) — the in-flight marker is kept so the real response
     *  still lands. */
    noteResponse(sid: string, status: unknown, headers: Record<string, unknown> | undefined): void {
        if (!this.sent.has(sid)) return;
        if (status !== 200) {
            this.sent.delete(sid);
            const fault = typeof headers?.["x-bili-env-fault"] === "string" ? headers["x-bili-env-fault"] : "";
            this.lastError = `status=${String(status)}${fault ? ` fault=${fault}` : ""}`;
            return;
        }
        const ack = headers?.["x-bili-ack"];
        if (typeof ack !== "string" || !/^\d+$/.test(ack)) {
            // 200 WITHOUT a well-formed ack (swallowed write, or a concurrent
            // aux response): keep the in-flight marker so the real response
            // still lands.
            return;
        }
        const base = Number(ack);
        if (!Number.isInteger(base) || base <= 0) {
            this.sent.delete(sid);
            return;
        }
        this.sent.delete(sid);
        this.lastError = "";
    }
}
