// Plugin envelope (discussions/7978) — the CLIENT side of the egress
// incremental protocol, extracted from the pi extension (src/agent/pi.ts) into
// its own module so the helpers are unit-testable (the pi extension itself is
// only reachable through a live pi process).
//
// #8994 retired the `x_bili_env` envelope wire: the client now sends an
// ORDINARY body whose conversation envelope-attach.ts truncates to
// [anchor + delta]. The anchor is re-derived from the client's own
// conversation — idless, no ack, no on-disk boundary. Since #9041 the anchor
// is the server's wire anchor appended to the END of the last booked reply
// (findLastAnchorIndex below — a client-side mirror of
// src/server/egress-anchor.ts). The `dir="res"` tag fallback
// (findLastResTagIndex) is RETIRED (#9036, rule 0 — no silent fallback):
// pickCutIndex now cuts ONLY by the wire anchor, and a conversation carrying
// no anchor sends the full branch (fail closed, never a quiet stale-prefix
// re-send). This module keeps the pieces that survive that shift: the anchor
// finder (findLastAnchorIndex), pickCutIndex, and the fault-observability
// seam (markSent / noteResponse / lastError — a stuck-400 session is logged
// loudly by the host instead of papered over by a quiet full-branch re-send).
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

/** All text segments of a wire message across the four protocols: the anchor
 *  can ride ANY text segment of the element (openai/anthropic `{type:"text"}`
 *  blocks, responses `{type:"output_text"}`/`{type:"input_text"}` blocks,
 *  google bare `{text}` parts), and a string content is one segment.
 *  
 *  #9076: Also extracts tool_result content blocks (anthropic) and tool
 *  messages (openai) so compress receipt anchors embedded in tool results
 *  are visible to the cut-point finder.
 *  
 *  #9470: Also extracts the REASONING carriers — the wire anchor's new home
 *  (anthropic thinking blocks, openai message.reasoning_content, responses
 *  reasoning-item summaries, google thought parts — the last already covered
 *  by the bare-{text} part scan). */
function extractAllText(msg: Record<string, unknown>): string[] {
    const out: string[] = [];
    const content = msg.content;
    if (typeof content === "string") {
        out.push(content);
    } else if (Array.isArray(content)) {
        for (const block of content) {
            if (typeof block === "string") { out.push(block); continue; }
            if (block === null || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            // Standard text blocks
            if (typeof b.text === "string") {
                const t = b.type;
                if (t === undefined || t === "text" || t === "output_text" || t === "input_text") out.push(b.text as string);
            }
            // #9470: anthropic thinking block — the wire anchor's anthropic
            // carrier (`.thinking`, never `.text`). Read-only scanning:
            // signed blocks never legitimately carry the anchor form, and a
            // look-alike fails ANCHOR_FORM_RE's strict match exactly like in
            // any other slot.
            else if (b.type === "thinking" && typeof b.thinking === "string") {
                out.push(b.thinking as string);
            }
            // #9076: tool_result content (anthropic) - extract text from content array
            else if (b.type === "tool_result" && Array.isArray(b.content)) {
                for (const sub of b.content) {
                    if (typeof sub === "string") { out.push(sub); continue; }
                    if (sub !== null && typeof sub === "object" && typeof (sub as { text?: unknown }).text === "string") {
                        out.push((sub as { text: string }).text);
                    }
                }
            }
            // #9076: tool_result content as string (anthropic simplified form)
            else if (b.type === "tool_result" && typeof b.content === "string") {
                out.push(b.content as string);
            }
        }
    } else {
        const parts = msg.parts;
        if (Array.isArray(parts)) {
            for (const block of parts) {
                if (block === null || typeof block !== "object") continue;
                const b = block as Record<string, unknown>;
                // google bare text part
                if (typeof b.text === "string") {
                    out.push(b.text as string);
                    continue;
                }
                // #9076: google functionResponse part - the compress receipt
                // anchor rides the tool-result text. jsonValue() wraps a plain
                // (non-JSON) result as {output: text} and the kernel unwraps the
                // single-key {output} form (kernel/src/wire/google.ts), so the anchor sits
                // in response.output; a string response is the raw form.
                const fr = b.functionResponse;
                if (fr !== null && typeof fr === "object") {
                    const resp = (fr as { response?: unknown }).response;
                    if (typeof resp === "string") {
                        out.push(resp);
                    } else if (resp !== null && typeof resp === "object" && !Array.isArray(resp)) {
                        const keys = Object.keys(resp);
                        if (keys.length === 1 && typeof (resp as { output?: unknown }).output === "string") {
                            out.push((resp as { output: string }).output);
                        }
                    }
                }
            }
        }
    }
    // #9076: responses function_call_output / custom_tool_call_output - the
    // compress receipt anchor rides `output` (wire/responses.ts projects a tool
    // message's text straight into output; the item has no content/parts/role).
    if (
        (msg.type === "function_call_output" || msg.type === "custom_tool_call_output") &&
        typeof msg.output === "string"
    ) {
        out.push(msg.output as string);
    }
    // #9470: openai message-level reasoning_content — the chat wire's
    // reasoning carrier (the anchor's openai home).
    if (typeof msg.reasoning_content === "string") {
        out.push(msg.reasoning_content as string);
    }
    // #9470: responses reasoning item — the wire's reasoning carrier (the
    // anchor's responses home). summary[] carries summary_text parts;
    // content[] the reasoning_text form.
    if (msg.type === "reasoning") {
        for (const key of ["summary", "content"] as const) {
            const arr = msg[key];
            if (!Array.isArray(arr)) continue;
            for (const part of arr) {
                if (part !== null && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
                    out.push((part as { text: string }).text);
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
 *    "assistant"`; google `role === "model"`) OR a tool_result element that
 *    carries the compress receipt anchor (#9076). A copy quoted into a user
 *    message is plain text, never an anchor.
 *  - strict rendered form only: partial / foreign-attr / look-alike
 *    fragments are plain text and never a cut point.
 *  - last wins: the newest anchor element IS the ledger's real last booked
 *    row (the anchor is minted from what save() just booked, or from the
 *    compress tool receipt after a fold).
 *
 * Uniqueness is deliberately NOT re-checked here: the server re-validates
 * whatever body arrives (probeFromScan). #9072-H1: a rejected cut is now a
 * LOUD 500 (IncrementalResendError), NOT a silent degrade to the legacy path —
 * the server must not full-parse a body that carries an anchor, because such a
 * body may be a client-truncated [anchor+delta] whose prefix lives only in the
 * server ledger. The client decides WHERE to cut, never whether the server
 * accepts.
 */
export function findLastAnchorIndex(conv: readonly unknown[], wire: WireFormat): number {
    const serverRole = wire === "google" ? "model" : "assistant";
    for (let i = conv.length - 1; i >= 0; i--) {
        const el = conv[i];
        if (el === null || typeof el !== "object") continue;
        const msg = el as Record<string, unknown>;
        // #9076: accept both server replies (assistant/model) AND tool_result
        // elements carrying the compress receipt anchor. Tool results are
        // identified by role="tool" (openai) or content blocks with
        // type="tool_result" (anthropic).
        const isServerReply = msg.role === serverRole;
        const isToolResult = msg.role === "tool" || 
            (Array.isArray(msg.content) && msg.content.some((block: unknown) => 
                block !== null && typeof block === "object" && (block as { type?: unknown }).type === "tool_result"
            )) ||
            // #9076: google functionResponse part - a tool-result carrier on the
            // user side (role "user", parts not content), so the role/content
            // gate above misses it; the receipt anchor rides response.output.
            (Array.isArray(msg.parts) && msg.parts.some((p: unknown) =>
                p !== null && typeof p === "object" && (p as { functionResponse?: unknown }).functionResponse !== undefined
            )) ||
            // #9076: responses function_call_output / custom_tool_call_output -
            // a typed item with no role; the receipt anchor rides `output`.
            (msg.type === "function_call_output" || msg.type === "custom_tool_call_output");
        // #9470: responses reasoning item — the #9036 wire anchor rides a bare
        // reasoning item (no role); mirrors the server's
        // anchorElementIsServerReply. A user quote rides a message item,
        // never a bare reasoning item.
        const isReasoningItem = msg.type === "reasoning";
        if (!isServerReply && !isToolResult && !isReasoningItem) continue;
        for (const text of extractAllText(msg)) {
            if (ANCHOR_FORM_RE.test(text)) return i;
        }
    }
    return -1;
}

/**
 * The cut index for the client-side full→incremental truncation (#8994 +
 * #9041 + rule 0): the LAST wire-anchor element — the ONLY cut point. Since
 * #9041 the server appends a wire anchor (`<bili-anchor rid="N">`) to the END
 * of every booked reply whatever its content type, so the anchor names the
 * ledger's real last row and the client cuts there. The res-tag fallback is
 * RETIRED (rule 0: no fallback, no proof, no retreat) — a reply ending on a
 * tool-call / reasoning part carries no res tag, and cutting at one re-sent
 * the stale prefix (#9036). -1 (no anchor: first turn, or compaction rewrote
 * history) = ship the FULL conversation.
 */
export function pickCutIndex(conv: readonly unknown[], wire: WireFormat): number {
    return findLastAnchorIndex(conv, wire);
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
