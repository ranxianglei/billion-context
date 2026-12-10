/** A retry is a transaction until any meaningful output has been published.
 * The buffer holds ALREADY FILTERED wire frames, not raw model output. */
export class ResponsesRetryPrelude {
    private frames: string[] = [];
    private bytes = 0;
    private published: boolean;
    private readonly maxBytes: number;
    constructor(enabled: boolean, maxBytes = 1024 * 1024) {
        this.maxBytes = maxBytes;
        this.published = !enabled;
    }
    get committed(): boolean { return this.published; }
    push(frame: string, commitNow = false): string {
        if (this.published) return frame;
        const size = Buffer.byteLength(frame, "utf8");
        if (commitNow || this.bytes + size > this.maxBytes) return this.commit() + frame;
        if (frame.length > 0) { this.frames.push(frame); this.bytes += size; }
        return "";
    }
    commit(): string {
        this.published = true;
        const wire = this.frames.join("");
        this.frames = [];
        this.bytes = 0;
        return wire;
    }
    replace(canRetryAgain: boolean): void {
        if (this.published) throw new Error("cannot replace a committed Responses stream");
        this.frames = [];
        this.bytes = 0;
        this.published = !canRetryAgain;
    }
}

const object = (v: unknown): Record<string, unknown> | undefined =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const reasoningPart = (v: unknown): boolean => {
    const t = object(v)?.type;
    return t === "reasoning" || t === "reasoning_text" || t === "reasoning_summary_text" || t === "summary_text";
};
/** Conservative classification: unknown items, refusal, all tool families and
 * annotations commit immediately. Never infer that an arbitrary event is empty. */
export function speculativeResponsesEvent(ev: Record<string, unknown>): boolean {
    const t = ev.type;
    if (typeof t !== "string") return false;
    if (t.startsWith("response.reasoning")) return true;
    switch (t) {
        case "response.created": case "response.in_progress": case "response.queued":
        case "response.output_text.delta": case "response.output_text.done":
        case "response.completed": case "response.failed": case "response.incomplete":
            return true;
        case "response.output_item.added": case "response.output_item.done": {
            const it = object(ev.item);
            if (it?.type === "reasoning") return true;
            if (it?.type !== "message") return false;
            if (it.content === undefined) return true;
            if (!Array.isArray(it.content)) return false;
            return it.content.every(p => {
                const part = object(p);
                if (reasoningPart(part)) return true;
                if (part?.type !== "output_text") return false;
                if (Array.isArray(part.annotations) && part.annotations.length > 0) return false;
                return t === "response.output_item.done" || part.text === "" || part.text === undefined;
            });
        }
        case "response.content_part.added": case "response.content_part.done": {
            const p = object(ev.part);
            if (reasoningPart(p)) return true;
            if (p?.type !== "output_text") return false;
            if (Array.isArray(p.annotations) && p.annotations.length > 0) return false;
            return t === "response.content_part.done" || p.text === "" || p.text === undefined;
        }
        default: return false;
    }
}

/** Inspect the terminal output AFTER normal tag stripping. A provider may put
 * content exclusively in its final event. Such a response must not be lost. */
export function terminalHasNonemptyOutput(ev: Record<string, unknown>): boolean {
    const response = object(ev.response);
    if (!Array.isArray(response?.output)) return false;
    return response.output.some(value => {
        const item = object(value);
        if (item?.type === "reasoning") return false;
        if (item?.type !== "message") return true;
        if (item.content === undefined) return false;
        if (!Array.isArray(item.content)) return true;
        return item.content.some(v => {
            const part = object(v);
            if (reasoningPart(part)) return false;
            if (part?.type !== "output_text") return true;
            return typeof part.text !== "string" || part.text.trim().length > 0 ||
                (Array.isArray(part.annotations) && part.annotations.length > 0);
        });
    });
}
