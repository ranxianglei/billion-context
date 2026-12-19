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
