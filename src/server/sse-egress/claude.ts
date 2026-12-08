// Claude / Message-Threads response capture (sse-egress, claude lane). Drives
// the upstream Anthropic Messages SSE stream as bili is the SSE CLIENT: parses
// the response events and folds the assistant's text reply into ONE BiliMessage
// for the op log. The inbound side (inbound.ts, shared with the Interactions
// lane) is where bili is the SSE SERVER for the downstream client; the request
// side (prepare-claude-egress.ts) runs the kernel compression + op-log record.
//
// Anthropic wire facts (claude-incremental-protocol.md §4): the response SSE
// stream is `message_start` → per-block `content_block_start` +
// `content_block_delta`×N + `content_block_stop` → `message_delta` (cumulative
// usage) → `message_stop`, with `ping` / `error` anywhere. Text prose rides
// `content_block_delta` with `delta.type === "text_delta"` and `delta.text`.
// Some blocks arrive whole (redacted_thinking, server tool results) with no
// deltas; unknown event types are tolerated (ignored).
//
// bili MINTS NO IDENTITY: the reply id is content-derived (the canonical
// scheme), so it dedups against any re-send of the same reply across turns.

import {
    ClusterCounter,
    deriveCanonicalMessageId,
    type BiliMessage,
} from "acp-kernel/wire";
import { createSseFramer, sseEventData } from "../../sse-util.js";
import { captureEgressResponse, type EgressCaptureLog } from "./capture.js";

/** One parsed Anthropic response SSE event. `type` is the event discriminator
 *  (message_start / content_block_delta / ... ); the rest is the subset the
 *  capture leg needs. Unknown fields ride in `raw` untouched. */
export interface ClaudeStreamEvent {
    type: string;
    index?: number;
    /** content_block_delta payload: { type: "text_delta", text } | { type:
     *  "input_json_delta", partial_json } | { type: "thinking_delta", thinking }
     *  | { type: "signature_delta", signature } | ... */
    delta?: {
        type?: string;
        text?: string;
        thinking?: string;
        partial_json?: string;
        [key: string]: unknown;
    };
    message?: Record<string, unknown>;
    usage?: unknown;
    error?: { type?: string; message?: string };
    raw: Record<string, unknown>;
}

/** Parse one SSE frame's `data:` payload into a ClaudeStreamEvent. Returns null
 *  for frames with no JSON data (comments, keep-alives) or no `type`. The event
 *  name rides the SSE `event:` field AND the payload's own `type` key; the
 *  payload's `type` wins (it is always present on Anthropic events). */
export function parseClaudeStreamFrame(frame: string): ClaudeStreamEvent | null {
    const data = sseEventData(frame);
    if (data === null || data.trim() === "") return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(data);
    } catch {
        return null;
    }
    if (typeof parsed !== "object" || parsed === null) return null;
    const obj = parsed as Record<string, unknown>;
    let type = typeof obj["type"] === "string" ? (obj["type"] as string) : "";
    if (!type) {
        const eventLine = frame.split("\n").find((l) => l.startsWith("event:"));
        if (eventLine) type = eventLine.slice(6).trim();
    }
    if (!type) return null;
    const delta = typeof obj["delta"] === "object" && obj["delta"] !== null
        ? (obj["delta"] as ClaudeStreamEvent["delta"])
        : undefined;
    const message = typeof obj["message"] === "object" && obj["message"] !== null
        ? (obj["message"] as Record<string, unknown>)
        : undefined;
    return {
        type,
        index: typeof obj["index"] === "number" ? (obj["index"] as number) : undefined,
        delta,
        message,
        usage: obj["usage"],
        error: (typeof obj["error"] === "object" && obj["error"] !== null)
            ? (obj["error"] as ClaudeStreamEvent["error"])
            : undefined,
        raw: obj,
    };
}

/** Parse an upstream Anthropic Messages SSE stream, yielding every event in
 *  order. This is the server-side parse shared by the response-capture path; the
 *  client leg still reads the bytes verbatim. The stream ends at `message_stop`
 *  (the terminal event) or `error`; an unterminated stream simply ends when the
 *  upstream closes. bili MINTS NO IDENTITY — upstream message ids are carried
 *  byte-exact in `raw`, never rewritten. */
export async function* parseClaudeStream(
    body: ReadableStream<Uint8Array> | null,
): AsyncGenerator<ClaudeStreamEvent> {
    if (!body) return;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const framer = createSseFramer();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            // Feed ONLY the newly decoded chunk. The framer is stateful and holds
            // the unfinished event across calls (sse-util.ts createSseFramer);
            // re-feeding an accumulated buffer duplicates the held partial line
            // and corrupts any frame split across reads (silent event loss).
            for (const frame of framer.push(decoder.decode(value, { stream: true }))) {
                const ev = parseClaudeStreamFrame(frame);
                if (!ev) continue;
                yield ev;
                // message_stop is the terminal event; error ends the turn too.
                // A completed message will not emit further events.
                if (ev.type === "message_stop" || ev.type === "error") return;
            }
        }
        // Flush the decoder's tail into the framer, then drain everything the
        // framer still holds (a partial event at EOF).
        const tail = decoder.decode();
        const frames = tail ? framer.push(tail) : [];
        for (const frame of [...frames, ...framer.finish()]) {
            const ev = parseClaudeStreamFrame(frame);
            if (ev) yield ev;
        }
    } finally {
        reader.releaseLock();
    }
}

/** Reconstruct the assistant's text reply from a parsed Claude stream. Model
 *  prose rides `content_block_delta` events with `delta.type === "text_delta"`;
 *  this concatenates them into ONE assistant message with a content-derived id
 *  (the same scheme outbound.ts uses, so the id dedups against any re-send of
 *  the same reply). Returns null when the turn produced no text — e.g. a pure
 *  tool-use response — and the caller then records nothing (fail-open).
 *
 *  LIMITATION: only text deltas are reconstructed. tool_use / thinking blocks
 *  are a follow-up; the op log would carry the prose, not the calls. */
export function reconstructClaudeMessage(events: ClaudeStreamEvent[]): BiliMessage | null {
    let text = "";
    for (const ev of events) {
        if (ev.type !== "content_block_delta") continue;
        const d = ev.delta;
        if (!d || d.type !== "text_delta") continue;
        if (typeof d.text === "string") text += d.text;
    }
    if (text === "") return null;
    return {
        id: new ClusterCounter().next(deriveCanonicalMessageId("assistant", "text", text)),
        role: "assistant",
        contentType: "text",
        text,
    };
}

/** Tee-side response capture for the Claude lane: parse the upstream Anthropic
 *  SSE stream the client leg is reading verbatim, and append the assistant's
 *  reply to the session's op log so the log holds the FULL conversation. Shares
 *  the record / fail-open skeleton with the Interactions lane via
 *  captureEgressResponse (capture.ts) — only the stream parse + fold differ. */
export async function captureClaudeResponse(opts: {
    /** The egress op-log store (from getStore().egressOpLogStore()). */
    st: import("../../storage/egress-record.js").EgressOpLogStore;
    sessionId: string;
    /** The kernel's OUTPUT this turn — exactly what prepare recorded. */
    conversation: readonly BiliMessage[];
    /** The turn's system text (same value prepare recorded under). */
    systemText: string;
    /** The tee'd capture branch of the upstream SSE stream. */
    body: ReadableStream<Uint8Array> | null;
    log: EgressCaptureLog;
}): Promise<void> {
    await captureEgressResponse({
        ...opts,
        reconstruct: async (body) => {
            const events: ClaudeStreamEvent[] = [];
            for await (const ev of parseClaudeStream(body)) events.push(ev);
            return reconstructClaudeMessage(events);
        },
    });
}
