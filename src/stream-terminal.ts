import { createSseFramer, sseEventData, sseEventName } from "./sse-util.js";

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isResponsesTerminalName(type: unknown): type is "response.completed" | "response.failed" | "response.incomplete" | "response.error" | "error" {
    return type === "response.completed" || type === "response.failed" || type === "response.incomplete" || type === "response.error" || type === "error";
}

/** A terminal authorizes closing the transport and, on success, dispatching
 * buffered calls. Neither an event line alone nor a conflicting status does. */
export function isResponsesTerminal(type: unknown, event: unknown): boolean {
    if (!isResponsesTerminalName(type) || !isObject(event)) return false;
    if (event.type !== undefined && event.type !== type) return false;
    const response = event.response;
    if (type === "error" || type === "response.error") {
        return isObject(event.error) || (isObject(response) && isObject(response.error)) || typeof event.message === "string";
    }
    if (!isObject(response)) return false;
    if (type === "response.completed" && (event.error != null || event.incomplete_details != null ||
        response.error != null || response.incomplete_details != null)) return false;
    return response.status === undefined || response.status === type.slice("response.".length);
}

// A gateway may send usage and [DONE] in subsequent packets, then keep the
// transport open. Allow a bounded tail even behind a slow tee consumer. Never
// extend the deadline on heartbeats or duplicate terminals.
const TAIL_MS = 250;
const TAIL_BYTES = 64 * 1024;

/** End the raw wire before dumps, buffers and passthrough readers fork. The
 * parsed loop stops directly on a typed terminal and needs no grace period. */
export function boundResponsesBody(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const framer = createSseFramer();
    let closed = false;
    let timer: NodeJS.Timeout | undefined;
    let deadline = 0;
    let remaining = TAIL_BYTES;

    function release(cancel: boolean, reason?: unknown) {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        // Cancelling one branch of a tee can wait indefinitely for its peer.
        if (cancel) void reader.cancel(reason).catch(() => {});
        reader.releaseLock();
    }

    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            const finish = () => {
                if (closed) return;
                release(true);
                controller.close();
            };
            try {
                do {
                    const { done, value } = await reader.read();
                    if (closed) return;
                    if (done) {
                        release(false);
                        controller.close();
                        return;
                    }
                    controller.enqueue(value);
                    if (timer) remaining -= value.byteLength;
                    for (const frame of framer.push(decoder.decode(value, { stream: true }))) {
                        if (!/\[DONE\]|response\.(?:completed|failed|incomplete)|error|\\u/.test(frame)) continue;
                        const data = sseEventData(frame)?.trim();
                        const sentinel = data === "[DONE]";
                        if (!sentinel) {
                            if (!data || timer) continue;
                            let event;
                            try { event = JSON.parse(data); } catch { continue; }
                            if (!isResponsesTerminal(sseEventName(frame) ?? event?.type, event)) continue;
                        }
                        if (!timer) {
                            deadline = performance.now() + TAIL_MS;
                            timer = setTimeout(finish, TAIL_MS);
                        }
                        if (sentinel) {
                            // A split CRLF must stay byte-exact on the raw wire.
                            if (value.at(-1) === 13) {
                                const next = await reader.read();
                                if (!closed && next.value?.[0] === 10) controller.enqueue(next.value.subarray(0, 1));
                            }
                            finish();
                            return;
                        }
                    }
                    if (timer && performance.now() >= deadline) finish();
                    // Limit speculative reads. A consumer can still pull trailing
                    // usage and [DONE] before the same absolute deadline.
                } while (timer && !closed && remaining > 0);
            } catch (error) {
                if (closed) return;
                release(false);
                if (timer) controller.close();
                else controller.error(error);
            }
        },
        cancel(reason) { release(true, reason); },
    });
}

// #321 PR-C: terminal-state observer for native-compaction responses. The
// rebase marker may only fire on "completed": a failed/incomplete/truncated
// stream means the client kept its history, and rebasing on a compaction that
// never happened discards valid blocks (#249). "unknown" is the safe default
// (no rebase; the next request self-heals via kernel message-id deactivation).

type TerminalState = "completed" | "failed" | "unknown";

const SUCCEEDED = "response.completed";
const FAILED_EVENTS = new Set(["response.failed", "response.incomplete"]);
const MAX_JSON_BYTES = 16 << 20;

export async function observeResponsesTerminalState(stream: ReadableStream<Uint8Array>, isStream: boolean): Promise<TerminalState> {
    return isStream ? observeSseTerminalState(stream) : observeJsonTerminalState(stream);
}

function terminalFromSseFrame(frame: string): TerminalState | null {
    let event = "";
    const data: string[] = [];
    for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.charAt(5) === " " ? line.slice(6) : line.slice(5));
    }
    if (data.length === 0) return null;
    let body: unknown;
    try {
        body = JSON.parse(data.join("\n"));
    } catch {
        return null;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
    const type = (body as { type?: unknown }).type;
    if (FAILED_EVENTS.has(event) || (typeof type === "string" && FAILED_EVENTS.has(type))) return "failed";
    if (event === SUCCEEDED || type === SUCCEEDED) return "completed";
    return null;
}

async function observeSseTerminalState(stream: ReadableStream<Uint8Array>): Promise<TerminalState> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let lineParts: string[] = [];
    let frameLines: string[] = [];
    let skipLeadingLf = false;
    let state: TerminalState = "unknown";
    // A response.completed event can contain the entire compacted response.
    // Scan each decoded chunk once and join each line/frame once, rather than
    // re-normalizing and searching an ever-growing multi-MiB prefix per chunk.
    const consumeText = (text: string) => {
        let start = 0;
        for (let index = 0; index < text.length; index++) {
            const code = text.charCodeAt(index);
            if (skipLeadingLf) {
                skipLeadingLf = false;
                if (code === 10) { start = index + 1; continue; }
            }
            if (code !== 10 && code !== 13) continue;
            lineParts.push(text.slice(start, index));
            const line = lineParts.join("");
            lineParts = [];
            if (line.length === 0) {
                const next = terminalFromSseFrame(frameLines.join("\n"));
                frameLines = [];
                if (next !== null) { state = next; return; }
            } else frameLines.push(line);
            skipLeadingLf = code === 13;
            start = index + 1;
        }
        if (start < text.length) lineParts.push(text.slice(start));
    };
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                consumeText(decoder.decode());
                break;
            }
            consumeText(decoder.decode(value, { stream: true }));
            if (state !== "unknown") {
                // Release this tee branch; the client branch keeps draining the source.
                void reader.cancel().catch(() => {});
                break;
            }
        }
    } catch {
        return "unknown";
    } finally {
        reader.releaseLock();
    }
    return state;
}

async function observeJsonTerminalState(stream: ReadableStream<Uint8Array>): Promise<TerminalState> {
    const reader = stream.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!overflow) {
                size += value.length;
                if (size <= MAX_JSON_BYTES) {
                    chunks.push(Buffer.from(value));
                } else {
                    overflow = true;
                }
            }
        }
    } catch {
        return "unknown";
    } finally {
        reader.releaseLock();
    }
    if (overflow) return "unknown";
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return "unknown";
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        return "unknown";
    }
    if (typeof body !== "object" || body === null) return "unknown";
    const rec = body as Record<string, unknown>;
    if (rec.error != null || rec.incomplete_details != null) return "failed";
    if (rec.status === "failed" || rec.status === "incomplete" || rec.status === "cancelled") return "failed";
    if (rec.status !== undefined && rec.status !== "completed") return "unknown";
    if (Array.isArray(rec.output)) return "completed";
    return "unknown";
}
