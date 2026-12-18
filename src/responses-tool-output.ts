import type { CoreMessage } from "acp-kernel";
import { coreToResponses, responsesToCore, type BiliMessage, type ResponseContentPart, type ResponseInputItem, type ResponsesProjection, type ResponsesRequestBody } from "acp-kernel/wire";
import { isRenderedSummaryMessage } from "acp-kernel";
import { systemToUser } from "./util.js";

const responsesPartBinding = Symbol("responsesPartBinding");
type PartBoundMessage = CoreMessage & {
    [responsesPartBinding]?: { source: ResponseInputItem; part: ResponseContentPart; sourceId: string };
};

export function responsesToolImageParts(item: unknown): ResponseContentPart[] | undefined {
    if (typeof item !== "object" || item === null) return undefined;
    const raw = item as Record<string, unknown>;
    if (raw.type !== "function_call_output" && raw.type !== "custom_tool_call_output") return undefined;
    if (!Array.isArray(raw.output)) return undefined;
    let hasImage = false;
    for (const part of raw.output) {
        if (typeof part !== "object" || part === null) return undefined;
        if (part.type === "input_text" && typeof part.text === "string") continue;
        if (part.type === "input_image" && typeof part.image_url === "string") {
            hasImage = true;
            continue;
        }
        return undefined;
    }
    return hasImage ? raw.output : undefined;
}

function outputText(parts: ResponseContentPart[]): string {
    return parts.filter((part) => part.type === "input_text").map((part) => part.text).join("\n");
}

export function responsesToCoreWithToolImages(body: ResponsesRequestBody): ResponsesProjection {
    const projection = responsesToCore(body);
    // The layout supplies exact source ownership, including duplicate images.
    // Keep it on the core while it survives rendering; never guess ownership
    // later from text equality or the first image in a multipart carrier.
    const byId = new Map(projection.msgs.map(message => [message.id, message]));
    for (const slot of projection.layout) {
        const source = slot.original;
        if (source.role !== "user" || !Array.isArray(source.content)) continue;
        const parts = source.content as ResponseContentPart[];
        if (!parts.every(part => part.type === "input_image" || part.type === "input_text" || part.type === "output_text")) continue;
        const emitted = parts.filter(part => part.type === "input_image" || (typeof part.text === "string" && part.text.length > 0));
        const ids = slot.coreIds ?? (slot.coreId ? [slot.coreId] : []);
        if (ids.length !== emitted.length) continue;
        ids.forEach((id, index) => {
            const message = byId.get(id) as PartBoundMessage | undefined;
            if (message) message[responsesPartBinding] = { source, part: emitted[index]!, sourceId: id };
        });
    }
    for (const message of projection.msgs) {
        const parts = responsesToolImageParts(message.rawResponsesItem);
        // Keep the codec's original content-derived id so persisted refs still
        // identify the same image-bearing message after the text-only repair.
        if (parts) message.text = outputText(parts);
    }
    return projection;
}

// #8523: the "text-plus-tool-result" render strategy prepends the rendered
// <acp> tag line to EVERY tool-result text view — including the text-only
// projection of structured (image-bearing) tool outputs. Structured
// screenshots must reach upstream byte-identical (the same raw-first posture
// as the anthropic wire's rawAnthropicBlock sidecar: kernel view carries the
// tag, the wire carries the client's original bytes). So strip ONE injected
// leading tag before comparing: when the remainder equals the original text
// view, emit RAW verbatim. When the text genuinely changed (fold/truncate/
// repair), write the untagged text into the parts — structured parts never
// carry our tag; the model locates them by the turn-level anchors + dense
// consecutive refs documented in the acpTags prompt. Hex-escaped per KDD #2;
// same idiom as ACP_TAG_RE in decompress-shared.ts, tightened to a bare ref.
const INJECTED_LEADING_TAG_RE = /^\x3cacp\s[^\x3e]*\x3em\d+\x3c\/acp\x3e\n?/;

function rebuildToolImages(message: CoreMessage): ResponseInputItem | undefined {
    if (message.role !== "tool" || message.contentType !== "tool-result") return undefined;
    const raw = (message as BiliMessage).rawResponsesItem as ResponseInputItem | undefined;
    if (!raw) return undefined;
    const text = (message.text ?? "").replace(INJECTED_LEADING_TAG_RE, "");
    const parts = responsesToolImageParts(raw);
    if (parts) {
        if (text === outputText(parts) && message.toolCallId === raw.call_id) return raw;
        let written = false;
        const output = parts.map((part) => {
            if (part.type !== "input_text") return part;
            const next = { ...part, text: written ? "" : text };
            written = true;
            return next;
        });
        if (!written && text) output.unshift({ type: "input_text", text });
        return { ...raw, call_id: message.toolCallId ?? raw.call_id, output };
    }
    // #8888: raw-first for EVERY other structured (non-string) output. The
    // kernel text view can only carry such an output as JSON.stringify — lossy
    // for wire fidelity (and a JSON payload with an injected tag line is not
    // valid JSON at all). Untouched text view → re-emit the client's original
    // bytes; genuinely changed text (fold/truncate/edit) → the new text, raw
    // identity preserved.
    const rawOutput = (raw as { output?: unknown }).output;
    if (rawOutput !== undefined && typeof rawOutput !== "string") {
        if (text === JSON.stringify(rawOutput) && message.toolCallId === raw.call_id) return raw;
        return { ...raw, call_id: message.toolCallId ?? raw.call_id, output: text } as ResponseInputItem;
    }
    return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function foldConfigurationFields(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(overlay)) {
        if (isPlainRecord(out[key]) && isPlainRecord(value)) out[key] = foldConfigurationFields(out[key], value);
        else out[key] = value;
    }
    return out;
}

// #1733 — upstream rejects consecutive configuration_update items (HTTP 400
// unsupported_value). History compression prunes the messages that separated
// them (untracked layout slots survive verbatim) and hoistTrappedToolItems can
// batch them together too. Fold each adjacent run into one item with
// sequential-assignment semantics: later updates win at the leaf, distinct
// fields from both survive. No-op (byte-stable) when nothing is adjacent.
export function mergeAdjacentConfigurationUpdates(items: readonly ResponseInputItem[]): ResponseInputItem[] {
    const out: ResponseInputItem[] = [];
    for (const item of items) {
        const prev = out[out.length - 1];
        if (item.type === "configuration_update" && prev !== undefined && prev.type === "configuration_update") {
            const base: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(prev)) base[key] = value;
            out[out.length - 1] = foldConfigurationFields(base, item) as ResponseInputItem;
        } else {
            out.push(item);
        }
    }
    return out;
}

// #1999 (same bug class as #377/#428 on the chat wire): the kernel renders each
// compressed block's summary as role:"system" anchored mid-history, and
// coreToResponses projects that to a `developer` item AT ITS POSITION — strict
// single-system backends (Qwen3-family "system-first" chat templates) 400 the
// whole session after any fold. Re-voice surviving summary-carrier core
// messages as user BEFORE the codec so they ride mid-history exactly like the
// chat wire's systemToUser does; the head system prompt is untouched (it rides
// instructions / the injected leading developer item, never this path). No-op
// (same array) when nothing needs converting. Covers BOTH compression modes: in
// plugin mode stripKernelSummaries removes the anchor when the compress pair
// rides inbound history, but pruned or line-form echoes leave it behind — this
// re-voicing is what keeps the wire legal then.
// #4166: the re-voicing is narrowed to bili's OWN carriers
// (isRenderedSummaryMessage) — client-origin mid system/developer cores are
// conversation data and re-emit verbatim through their rawResponsesItem
// sidecar; they are NOT rewritten here.
function boundCarrier(messages: PartBoundMessage[]): ResponseInputItem {
    const source = messages[0]![responsesPartBinding]!.source;
    const parts = messages.map(message => {
        const part = message[responsesPartBinding]!.part;
        return part.type === "input_image" || part.text === message.text ? part : { ...part, text: message.text ?? "" };
    });
    const original = source.content;
    const unchanged = Array.isArray(original) && original.length === parts.length
        && parts.every((part, index) => part === original[index]);
    return unchanged ? source : { type: "message", role: "user", content: parts };
}

// #8888: the responses wire input is rebuilt DIRECTLY from the server-side
// kernel view — no client "draft" is patched into place. This puts the
// responses lane on the same rule as the other three protocols (openai /
// anthropic / google all rebuild via coreTo<Protocol>): untouched messages
// ride byte-identical through the codec's rawResponsesItem sidecar, changed
// ones rebuild from the text view. The draft's id-keyed patch layer (h_ vs
// r<rid> split, #8847) and its swap-regression surface (#8858) are retired
// with it: the kernel view is the one id space and the one source of truth.
//
// Preamble contract (kernel codec docs + #8888 review P0-B): the preamble
// bucket holds two kinds of item with OPPOSITE position contracts. Head
// declarations (additional_tools / mcp_list_tools, and untracked items with
// no position contract) are protocol-level, not conversation history —
// they ride re-prepended at input[0..] (position inside history is
// intentionally not modeled). The trailing marker compaction_trigger must
// stay the FINAL input item: the upstream rejects a forwarded body whose
// trigger is not last (400 "The 'compaction_trigger' item must be the
// final input item.", #280 — tests/compaction-trigger-finality.test.ts),
// so it is re-appended after the rebuilt history, never prepended.
// String input stays a string: a single user text core unchanged from the
// decoded original rides as the original string (#8354 contract); changed
// text rides as the new text.
export function rebuildResponsesInput(projection: ResponsesProjection, messages: CoreMessage[]): string | ResponseInputItem[] {
    const si = projection.stringInput;
    if (si && messages.length === 1 && messages[0]!.role === "user" && messages[0]!.contentType === "text") {
        const text = messages[0]!.text ?? "";
        return text === si.original ? si.original : text;
    }
    const rebuilt = coreToResponsesWithToolImages(messages, projection.customToolCallIds);
    if (projection.preamble.length === 0) return rebuilt;
    const head: ResponseInputItem[] = [];
    const tail: ResponseInputItem[] = [];
    for (const item of projection.preamble) {
        if (item.type === "compaction_trigger") tail.push(item);
        else head.push(item);
    }
    return [...head, ...rebuilt, ...tail];
}

// #1999: pre-codec re-voicing of bili's own summary carriers (systemToUser)
// so mid-history fold summaries ride as user items, never as a second system
// head; #4166: carriers only — client-origin mid system/developer stays
// verbatim through its rawResponsesItem sidecar. #7824: part-bound multipart
// carriers rebuild through their exact source parts.
// #8888: consecutive unbound cores are handed to the codec AS ONE RUN —
// multipart items decode to several cores (text parts carry no sidecar, the
// image part carries the source item) and must re-merge into a single wire
// item, exactly like the whole-array coreTo<Protocol> rebuild the other three
// lanes use. One-at-a-time decoding flattened every split item (and dropped
// the source id/status on the text-only core). Cores whose structured tool
// output carries images still ride rebuildToolImages (#8523) — they are never
// user-run members, so batching cannot change their output.
export function coreToResponsesWithToolImages(messages: CoreMessage[], customToolCallIds: Set<string> = new Set()): ResponseInputItem[] {
    const out: ResponseInputItem[] = [];
    let pending: PartBoundMessage[] = [];
    let run: CoreMessage[] = [];
    const flush = (): void => {
        if (pending.length === 0) return;
        out.push(boundCarrier(pending));
        pending = [];
    };
    const flushRun = (): void => {
        if (run.length === 0) return;
        // #8888: push one at a time — a long history makes `run` huge (the
        // #5220 250k-message pin), and spreading it into a call blows the
        // argument limit (RangeError: Maximum call stack size exceeded).
        for (const item of coreToResponses(run, customToolCallIds)) out.push(item);
        run = [];
    };
    for (const message of systemToUser(messages, (m) => isRenderedSummaryMessage(m))) {
        const bound = message as PartBoundMessage;
        if (bound[responsesPartBinding] && message.role === "user" && !isRenderedSummaryMessage(message)) {
            flushRun();
            if (pending.length && pending[0]![responsesPartBinding]!.source !== bound[responsesPartBinding].source) flush();
            pending.push(bound);
            continue;
        }
        if (pending.length) flush();
        const rebuilt = rebuildToolImages(message);
        if (rebuilt) {
            flushRun();
            out.push(rebuilt);
            continue;
        }
        run.push(message);
    }
    flush();
    flushRun();
    return out;
}
