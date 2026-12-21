// Plugin envelope (discussions/7978) — the CLIENT side of the egress
// incremental protocol, extracted from the pi extension (src/agent/pi.ts) into
// its own module so the helpers are unit-testable (the pi extension itself is
// only reachable through a live pi process).
//
// #8994 retired the `x_bili_env` envelope wire: the client now sends an
// ORDINARY body whose conversation envelope-attach.ts truncates to
// [anchor + delta]. The anchor is re-derived from the client's own
// conversation — idless, no ack, no on-disk boundary. Since #9041 the primary
// anchor is the server's wire anchor appended to the END of the last booked
// reply (findLastAnchorIndex below — a client-side mirror of
// src/server/egress-anchor.ts); the `dir="res"` tag element
// (findLastResTagIndex) is the fallback for rows that booked without an
// anchor, and the LATER of the two wins — exactly the choice the server's
// probe makes (pickCutIndex). This module keeps the pieces that survive that
// shift: the anchor finders (tagInfo / findLastResTagIndex / extractText /
// findLastAnchorIndex / pickCutIndex) and the fault-observability seam
// (markSent / noteResponse / lastError — a stuck-400 session is logged loudly
// by the host instead of papered over by a quiet full-branch re-send).
//
// The retired x_bili_env create/append/base state machine (shape / EnvPayload /
// the acks map) is GONE (#8994): attach() cuts by in-conversation anchor, not
// by ack, so the client no longer builds or tracks envelope payloads. What
// remains is the anchor finders and the fault-observability seam below.

import type { WireFormat } from "acp-kernel/wire";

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
 *  (`dir="res"`), or -1 when none does. The FALLBACK anchor for the client-side
 *  full→incremental conversion (#8994): when the conversation carries no wire
 *  anchor, or the res tag sits LATER than the last anchor (an interrupted
 *  immediate-path row that booked without one), the element it names — and
 *  everything after it — is shipped; the prefix before it stays in the
 *  server's ledger. The tag lives IN the conversation (its acp tag), so a
 *  restarted client re-derives it from the conversation it already holds — no
 *  ack, no on-disk boundary state (idless, mirroring the proxy channel). */
export function findLastResTagIndex(conv: readonly unknown[]): number {
    for (let i = conv.length - 1; i >= 0; i--) {
        const el = conv[i];
        if (el === null || typeof el !== "object") continue;
        const info = tagInfo({ id: "", msg: el });
        if (info !== undefined && info.dir === "res") return i;
    }
    return -1;
}

// ── #9041 wire anchor — client-side mirror of src/server/egress-anchor.ts ──
//
// Since #9041 the server appends a wire anchor (the strict rendered form
// `<bili-anchor rid="N">` + close tag) to the END of every booked reply —
// the streaming kernel loop and the non-streaming JSON path alike — so the
// incremental probe can fork at the ledger's REAL last row whatever the
// reply's content type (#9036: a reply ending on a tool-call / reasoning part
// carries no res tag, and the fork point used to stick on the last TEXT row
// while every resend re-sent the stale prefix). The client must cut at the
// same anchor or its cut goes stale exactly the same way.
//
// KEEP IN SYNC with src/server/egress-anchor.ts (renderAnchorTag /
// ANCHOR_ATTR_RE / ANCHOR_TAG_STRIP_RE) — the host bundle must not import
// server modules, so the form is duplicated here, the same way
// incremental-client.ts duplicates INCREMENTAL_TURN_MARKER_HEADER. The one
// deliberate difference: this module scans PARSED conversation text, where
// quotes are never escaped — only the unescaped rendered form is valid, and
// an escaped `rid=\"N\"` here is a quoted-into-content look-alike that must
// NOT match (fail closed, like the server's role/uniqueness gates).

const ANCHOR_FORM_RE = /\x3cbili-anchor rid="\d{1,15}"\x3e\x3c\/bili-anchor\x3e/;
// rid="0" note: the server never mints rid 0 (rids are 1-based across the chain
// and scanAnchorTags rejects 0), so the width accepted here cannot diverge from
// the server — a forged rid="0" fails the server probe and falls back to the
// legacy path (fail closed, like every other look-alike).
//

/** All text segments of a wire message across the four protocols — the twin
 *  of extractText (which returns only the LEADING segment): the anchor can
 *  ride ANY text segment of the element (openai/anthropic `{type:"text"}`
 *  blocks, responses `{type:"output_text"}`/`{type:"input_text"}` blocks,
 *  google bare `{text}` parts), and a string content is one segment. */
function extractAllText(msg: Record<string, unknown>): string[] {
    const out: string[] = [];
    const content = msg.content;
    if (typeof content === "string") {
        out.push(content);
    } else if (Array.isArray(content)) {
        for (const block of content) {
            if (typeof block === "string") { out.push(block); continue; }
            if (block !== null && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
                const b = block as { type?: unknown; text: string };
                if (b.type === undefined || b.type === "text" || b.type === "output_text" || b.type === "input_text") out.push(b.text);
            }
        }
    } else {
        const parts = msg.parts;
        if (Array.isArray(parts)) {
            for (const block of parts) {
                if (block !== null && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
                    out.push((block as { text: string }).text);
                }
            }
        }
    }
    return out;
}

/**
 * The index of the LAST element of `conv` carrying the server's #9041 wire
 * anchor (`<bili-anchor rid="N">` at the end of a booked reply), or -1 when
 * none qualifies. Client-side twin of the probe's anchor selection
 * (src/server/egress-incremental.ts probeFromScan):
 *
 *  - role gate: the anchor must ride on a SERVER-REPLY element (`role ===
 *    "assistant"`; google `role === "model"`) — a copy quoted into a user
 *    message or a tool result is plain text, never an anchor (mirrors
 *    anchorElementIsServerReply).
 *  - strict rendered form only: partial / foreign-attr / look-alike
 *    fragments are plain text and never a cut point.
 *  - last wins: the newest anchor element IS the ledger's real last booked
 *    row (the anchor is minted from what save() just booked).
 *
 * Uniqueness is deliberately NOT re-checked here: the server re-validates
 * whatever body arrives (probeFromScan), and a rejected cut degrades to the
 * existing legacy path exactly like today's res-tag rejections — the client
 * decides WHERE to cut, never whether the server accepts.
 */
export function findLastAnchorIndex(conv: readonly unknown[], wire: WireFormat): number {
    const serverRole = wire === "google" ? "model" : "assistant";
    for (let i = conv.length - 1; i >= 0; i--) {
        const el = conv[i];
        if (el === null || typeof el !== "object") continue;
        const msg = el as Record<string, unknown>;
        if (msg.role !== serverRole) continue;
        for (const text of extractAllText(msg)) {
            if (ANCHOR_FORM_RE.test(text)) return i;
        }
    }
    return -1;
}

/**
 * The cut index for the client-side full→incremental truncation (#8994 +
 * #9041): the LATER of the last wire-anchor element and the last res-tag
 * element, ties to the anchor (the same element — a text reply carries the
 * res tag at its head and the anchor at its tail). This is the exact choice
 * the server's probe makes (probeFromScan: `lastAnchor.pos >= lastTag.pos →
 * anchor set, else the tag set`), so the client's cut and the server's fork
 * point never disagree. -1 (neither present: first turn, or compaction
 * rewrote history) = ship the FULL conversation.
 */
export function pickCutIndex(conv: readonly unknown[], wire: WireFormat): number {
    const anchor = findLastAnchorIndex(conv, wire);
    const tag = findLastResTagIndex(conv);
    return anchor >= tag ? anchor : tag;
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
