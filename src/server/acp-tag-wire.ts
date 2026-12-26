import { log as loggerLog } from "../logger.js";

/** Responses URL citation offsets refer to the text on the wire. */
export function shiftResponsesCitation(annotation: unknown, offset: number): boolean {
    if (!annotation || typeof annotation !== "object") return false;
    const citation = annotation as Record<string, unknown>;
    if (citation.type !== "url_citation" || typeof citation.start_index !== "number" || typeof citation.end_index !== "number") return false;
    citation.start_index += offset;
    citation.end_index += offset;
    return true;
}

export function prependResponsesTextTag(part: Record<string, unknown>, tag: string): void {
    part.text = tag + String(part.text);
    if (Array.isArray(part.annotations)) {
        for (const annotation of part.annotations) shiftResponsesCitation(annotation, tag.length);
    }
}

/**
 * #8920: splice the record-time acp tag onto the head of a non-streaming
 * response's text content so the client can read each message's rid off the
 * wire (#8915 positions messages by rid instead of branch length).
 *
 * The tag is the EXACT string minted into the flow-table row at record time
 * (stampEgressOpCitations — tag rid == flow-row rid), derived from the correct
 * record-time stamp, NOT a serve-time re-stamp (#8856's retired path). Per the
 * owner's decision it rides verbatim in the content (not a side field); the
 * host strips it when rendering.
 *
 * A tag the model may echo back from prior history is stripped by the adapter's
 * tag-echo filter BEFORE this record-time tag is stamped (symmetrically on the
 * record and wire paths), so the wire carries exactly one tag — this one. The
 * stamp never depends on what the model echoes; see tests #8920-7.
 *
 * Each protocol's wire shape is handled defensively: if the expected text field
 * is absent this is a no-op (the tag simply does not ride rather than corrupting
 * a frame the codec does not recognise). The streaming path does not use this —
 * it mints the rid on the first text chunk and prepends the tag there (see
 * core.ts emitTextFrameLive), so no end-of-turn buffer is involved.
 */
export function prependAcpTagToWire(json: Record<string, unknown>, protocol: string | undefined, tag: string): boolean {
    const asArray = (v: unknown): Array<Record<string, unknown>> | undefined =>
        Array.isArray(v) ? (v as Array<Record<string, unknown>>) : undefined;
    if (protocol === "openai") {
        const message = (json.choices as Array<Record<string, unknown>> | undefined)?.[0]?.message as Record<string, unknown> | undefined;
        if (!message) return false;
        if (typeof message.content === "string") {
            message.content = tag + message.content;
        } else {
            const parts = asArray(message.content);
            if (!parts) return false;
            const text = parts.find((p) => p.type === "text" && typeof p.text === "string");
            if (text) text.text = tag + (text.text as string);
            else parts.unshift({ type: "text", text: tag });
        }
    } else if (protocol === "anthropic") {
        const content = asArray(json.content);
        if (!content) return false;
        const text = content.find((b) => b.type === "text" && typeof b.text === "string");
        if (text) text.text = tag + (text.text as string);
        else content.unshift({ type: "text", text: tag });
    } else if (protocol === "responses") {
        const output = asArray(json.output);
        if (!output) return false;
        for (const item of output) {
            if (item.type !== "message" || item.role !== "assistant") continue;
            const parts = asArray(item.content);
            if (!parts) continue;
            const text = parts.find((p) => (p.type === "output_text" || p.type === "text") && typeof p.text === "string" && p.text.length > 0);
            if (text) { prependResponsesTextTag(text, tag); return true; }
        }
        output.unshift({ type: "message", role: "assistant", content: [{ type: "output_text", text: tag }] });
    } else if (protocol === "google") {
        const chunks: Record<string, unknown>[] = Array.isArray(json) ? json : [json];
        const parts = chunks.flatMap((chunk) => {
            const content = asArray(chunk?.candidates)?.[0]?.content as Record<string, unknown> | undefined;
            return asArray(content?.parts) ?? [];
        });
        const text = parts.find((p) => p?.thought !== true && typeof p?.text === "string" && p.text.length > 0);
        if (!text) return false;
        if (text?.thoughtSignature) return false;
        text.text = tag + (text.text as string);
    } else return false;
    return true;
}

/**
 * #9036: append the wire anchor to a non-streaming response —
 * the append-side twin of prependAcpTagToWire. The anchor marks the reply's
 * LAST booked ledger row (ANY content type), so the client's echoed body gives
 * the incremental probe a fork point that tracks the ledger even when the
 * reply ends on a tool-call / reasoning part. #9470: the anchor rides the
 * REASONING channel on every wire (openai message.reasoning_content,
 * anthropic unsigned thinking block, responses reasoning summary item,
 * google thought part) — a text block renders as a separate visible entry
 * interleaving with the tool calls and breaks the host's auto-fold/grouping;
 * the reasoning channel renders folded. Same defensive contract: a carrier
 * field this codec does not recognise is a no-op (the anchor simply does not
 * ride rather than corrupting the frame). The streaming path does not use
 * this — it emits the anchor as its own reasoning frame (core.ts round-end).
 */
export function appendAnchorToWire(json: Record<string, unknown>, protocol: string | undefined, anchor: string, stripped = false): boolean {
    const asArray = (v: unknown): Array<Record<string, unknown>> | undefined =>
        Array.isArray(v) ? (v as Array<Record<string, unknown>>) : undefined;
    if (protocol === "openai") {
        const message = (json.choices as Array<Record<string, unknown>> | undefined)?.[0]?.message as Record<string, unknown> | undefined;
        if (!message) return false;
        // #9475: a stripped session rides the anchor on the TEXT carrier
        // (message.content), which such clients keep on echo — the reasoning
        // carrier (reasoning_content) is exactly what they drop. The detector
        // fires only for a client OBSERVED stripping the reasoning channel (see
        // EGRESS_ANCHOR_STRIPPED_KEY): an anchor-keeping host like OpenCode
        // echoes the reasoning anchor and never reaches this branch, so the
        // anchor's visibility here cannot trip the #9470 auto-fold regression.
        if (stripped) {
            const c = message.content;
            // #9482 §3: the anchor rides EVERY content shape. A tool-call-only
            // reply carries content:null/"" and MUST still get its anchor —
            // without it the next probe has no fork point for this reply, and
            // the old give-up fed the #9301 reconcile a bogus "delivery lost"
            // on every text-reply -> tool-call-only turn (the reply HAD been
            // delivered — the client echoed it; only the anchor was missing).
            // The #9470 MAJOR-1 empty-field rule does NOT apply to CONTENT:
            // the kernel parser builds a text row only for TRUTHY text
            // (kernel/src/wire/openai.ts), so an anchor-only content echoes
            // back, is stripped to "" by the full-parse walk
            // (src/marker/engine.ts), and produces NO row — matching the
            // booked tool-call row. reasoning_content IS different: its key
            // presence is the row's reasoningPresent signal, so an empty-field
            // merge there diverges from the frozen row and hard-500s (see the
            // non-stripped branch below). An anchor-only text PART in array
            // content is spliced whole on echo (engine.ts #9475 text-part
            // walk), so pushing one here is symmetric too.
            if (typeof c === "string") { message.content = c + anchor; return true; }
            if (c === null || c === undefined) { message.content = anchor; return true; }
            const parts = asArray(c);
            if (parts) { parts.push({ type: "text", text: anchor }); return true; }
            // Unexpected content shape (number/boolean/object): rule-0 — a
            // LOUD give-up, never a silent one.
            loggerLog("error", `[acp-tag-wire] appendAnchorToWire: openai stripped reply carries unexpected message.content shape (${typeof c}) — anchor does not ride; the next probe falls back to full parse`);
            return false;
        }
        // #9470: reasoning_content — the chat wire's reasoning carrier. A
        // tool-call-only reply carries reasoning_content:null/absent — the
        // anchor must still ride: it marks the tool-call row the ledger just
        // booked, and without it the next turn's probe has no fork point for
        // this reply and 500s on the stale-anchor guard (the exact #9036
        // failure). null/absent -> string is valid on the OpenAI wire.
        const rc = message.reasoning_content;
        if (typeof rc === "string") {
            // #9470-review MAJOR-1: never merge into an EMPTY string. A booked
            // reply whose kernel render carries reasoning_content:"" (blankEcho
            // provenance — the kernel re-emits the key for strict-echo thinking
            // models, which reject the key's absence, not its emptiness) would
            // collapse into an anchor-only field; the full-parse strip walk
            // cannot then tell "anchor-only from an absent field" from "was
            // empty, anchor merged in" and deletes it — the echo loses
            // reasoningPresent:true, diverges from the frozen ledger row, and
            // the armed U-gate hard-500s the turn. Skip the append instead: an
            // anchor-less reply degrades to the tested anchor-less full-parse
            // path (rule-0 degradation — never a merge that corrupts the
            // ledger). The streaming lanes are NOT affected: their booked rows
            // never carry reasoningPresent (appendReply only runs on
            // v.length > 0 deltas), so an empty-accumulation merge cannot
            // diverge from a frozen row.
            if (rc.length === 0) return false;
            message.reasoning_content = rc + anchor;
        } else if (rc === null || rc === undefined) {
            message.reasoning_content = anchor;
        } else return false;
    } else if (protocol === "anthropic") {
        const content = asArray(json.content);
        if (!content) return false;
        // #9470: an UNSIGNED thinking block (no signature — bili's own
        // artifact, never upstream-signed bytes; KDD #10 covers signed blocks
        // only). The kernel re-emits unsigned thinking blocks verbatim
        // (kernel/src/wire/anthropic.ts coreToAnthropic), and the full-parse
        // strip walk (src/marker/engine.ts) removes this block when the anchor
        // was all it carried — "到不了模型" holds.
        // #9475: stripped session -> TEXT block (kept on echo); anchor-keeping host -> thinking block.
        content.push(stripped ? { type: "text", text: anchor } : { type: "thinking", thinking: anchor });
    } else if (protocol === "responses") {
        const output = asArray(json.output);
        if (!output) return false;
        // #9470: a reasoning summary item — the responses wire's reasoning
        // carrier (summary_text parts; the kernel reads them via
        // kernel/src/wire/responses.ts reasoningText). The rs_bili-anchor_ id
        // prefix mimics the provider rs_* form.
        // #9475: stripped session -> message item (kept on echo); anchor-keeping host -> reasoning item.
        output.push(stripped
            ? { type: "message", id: `msg_bili-anchor_${Date.now()}`, role: "assistant", content: [{ type: "output_text", text: anchor }] }
            : { type: "reasoning", id: `rs_bili-anchor_${Date.now()}`, summary: [{ type: "summary_text", text: anchor }] });
    } else if (protocol === "google") {
        const chunks: Record<string, unknown>[] = Array.isArray(json) ? json : [json];
        let parts: Array<Record<string, unknown>> | undefined;
        for (const chunk of chunks) {
            const content = asArray(chunk?.candidates)?.[0]?.content as Record<string, unknown> | undefined;
            const p = asArray(content?.parts);
            if (p) parts = p;
        }
        if (!parts) return false;
        // #9470: a thought part WITHOUT thoughtSignature (bili's own artifact;
        // signed thought parts ride byte-for-byte, KDD #10/#1960).
        // #9475: stripped session -> text part WITHOUT thought (the thought part IS the reasoning channel they strip); anchor-keeping host -> thought part.
        parts.push(stripped ? { text: anchor } : { text: anchor, thought: true });
    } else return false;
    return true;
}
