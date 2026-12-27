import type { CoreMessage } from "acp-kernel";
import { coreToResponses, patchResponsesInput, responsesToCore, type BiliMessage, type ResponseContentPart, type ResponseInputItem, type ResponsesProjection, type ResponsesRequestBody } from "acp-kernel/wire";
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

export function responsesToCoreWithToolImages(body: ResponsesRequestBody, opts?: { egressPlaneOn?: boolean }): ResponsesProjection {
    const projection = responsesToCore(body, opts);
    // The layout supplies exact source ownership, including duplicate images.
    // Keep it on the core while it survives rendering; never guess ownership
    // later from text equality or the first image in a multipart carrier.
    // #9493: walk the layout POSITIONALLY, never by id. Under the egress plane
    // every codec row mints "" (#8949), so an id-keyed map collapses every slot
    // onto the last ""-row and mis-attributes the whole multipart binding to a
    // single row; the codec's invariant is that a slot's rows are the
    // contiguous msgs[before..before+produced.length) consumed for that item,
    // so a cursor over msgs is exact in BOTH id spaces (eg-off ids are unique
    // per the ClusterCounter, so the two walks agree there).
    let rowPtr = 0;
    for (const slot of projection.layout) {
        // eg-on mints coreId "" (a valid but falsy id) — test for presence, not
        // truthiness, or single-core slots are silently skipped and the layout walk
        // loses coverage (#9493).
        const ids = slot.coreIds ?? (slot.coreId !== undefined ? [slot.coreId] : []);
        const rows = projection.msgs.slice(rowPtr, rowPtr + ids.length) as PartBoundMessage[];
        rowPtr += ids.length;
        // Rule 0: the codec's invariant is that a slot's rows are exactly
        // ids.length contiguous messages. Array-end drift means the layout and
        // the core array disagree — fail at the divergence point, never skip.
        if (rows.length !== ids.length) {
            throw new Error("responsesToCoreWithToolImages: layout slot rows are misaligned with the core array (#9493)");
        }
        const source = slot.original;
        if (source.role !== "user" || !Array.isArray(source.content)) continue;
        const parts = source.content as ResponseContentPart[];
        if (!parts.every(part => part.type === "input_image" || part.type === "input_text" || part.type === "output_text")) continue;
        const emitted = parts.filter(part => part.type === "input_image" || (typeof part.text === "string" && part.text.length > 0));
        if (ids.length !== emitted.length) continue;
        for (let index = 0; index < ids.length; index++) {
            const message = rows[index]!;
            message[responsesPartBinding] = { source, part: emitted[index]!, sourceId: message.id };
        }
    }
    for (const message of projection.msgs) {
        const parts = responsesToolImageParts(message.rawResponsesItem);
        // Keep the codec's original content-derived id so persisted refs still
        // identify the same image-bearing message after the text-only repair.
        if (parts) message.text = outputText(parts);
    }
    return projection;
}

// #9493: re-key a projection's identity to the egress plane's stamped r<rid>
// space. Under the egress plane the codec mints every row "" (#8949) and the
// host stamps r<rid> AFTER conversion (ingressEgressRows). Everything that joins
// the projection back to kernel rows on core id — patchResponsesInput's
// sourceById/nextById, boundProjection's sources map,
// repairResponsesAssistantOrdering — then misses on every row and the wire
// DUPLICATES every layout slot (the phantom copies of #9493). This re-keys, in
// place, the identity carriers the codec left behind — row ids, layout slot
// coreId/coreIds, stringInput.coreId, and every part-binding's sourceId — using
// the exact positional correspondence the spine holds:
//   originalCore[i] --(swap, positional)--> swapped[i] --(view)--> view[j]
//     --(stamp, positional)--> stamped[j].id
// Every arrow is 1:1 same-order (the spine guarantees it); any violation is a
// structural fault and throws (rule 0 — never silently duplicate or guess a
// missing rid). An already-stamped (non-"") row is simply outside this
// projection's identity space (eg-off codec ids) and is skipped.
export function restampProjectionRids(
    projection: ResponsesProjection,
    args: {
        originalCore: readonly BiliMessage[];
        swapped: readonly BiliMessage[] | null;
        view: readonly BiliMessage[];
        stamped: readonly BiliMessage[];
    },
): void {
    const { originalCore, swapped, view, stamped } = args;
    // The caller must hand back the SAME array the projection was built from —
    // a different array means the projection was rebuilt and its identity is
    // unknowable here; refuse rather than re-key the wrong rows.
    if (originalCore !== projection.msgs) {
        throw new Error("restampProjectionRids: originalCore is not the projection's own msgs array (#9493)");
    }
    if (swapped !== null && swapped.length !== originalCore.length) {
        throw new Error(`restampProjectionRids: swap broke 1:1 row correspondence (${swapped.length} vs ${originalCore.length}) (#9493)`);
    }
    if (stamped.length !== view.length) {
        throw new Error(`restampProjectionRids: stamp broke 1:1 row correspondence (${stamped.length} vs ${view.length}) (#9493)`);
    }
    const viewIndex = new Map<BiliMessage, number>();
    for (let i = 0; i < view.length; i++) viewIndex.set(view[i]!, i);
    // Re-key each core row to its stamped id (and the bound part's sourceId).
    for (let i = 0; i < originalCore.length; i++) {
        const coreRow = originalCore[i]!;
        // Under swap the spine's view is built from the SWAPPED array, so the row
        // to look up is the swap output; otherwise it is the codec row itself.
        const target = swapped !== null ? swapped[i]! : coreRow;
        const j = viewIndex.get(target);
        if (j === undefined) {
            // A codec-minted "" row with no stamped counterpart means the view
            // replaced it (e.g. snapshot-render swapped the prefix for transcript
            // rows) — its rid is unknowable and the join below would duplicate it.
            // Fail loud; an already-stamped (non-"") row is outside this
            // projection's identity space and is skipped.
            if (coreRow.id === "") {
                throw new Error("restampProjectionRids: an egress-plane row lost its stamp correspondence — the view replaced it (#9493). snapshotRender rewrites codec rows into transcript rows, which carry a different id space and cannot be re-keyed to r<rid>; disable the snapshotRender rollout (percent 0) for egress-plane sessions, or file an issue.");
            }
            continue;
        }
        const row = coreRow as PartBoundMessage;
        const nextId = stamped[j]!.id;
        row.id = nextId;
        const binding = row[responsesPartBinding];
        if (binding) binding.sourceId = nextId;
    }
    // The string-input form carries a single row and an empty layout.
    if (projection.stringInput) {
        if (projection.msgs.length !== 1 || projection.layout.length !== 0) {
            throw new Error("restampProjectionRids: stringInput projection is not the single-row form (#9493)");
        }
        projection.stringInput.coreId = projection.msgs[0]!.id;
        return;
    }
    // Re-key the layout slots positionally: slot k consumed the contiguous rows
    // [rowPtr, rowPtr+ids.length) of the original core (the codec's invariant —
    // a slot's rows are exactly the messages produced for its wire item).
    let rowPtr = 0;
    for (const slot of projection.layout) {
        // eg-on mints coreId "" (a valid but falsy id) — test for presence, not
        // truthiness, or single-core slots are silently skipped and the layout walk
        // loses coverage (#9493).
        const ids = slot.coreIds ?? (slot.coreId !== undefined ? [slot.coreId] : []);
        if (ids.length === 0) continue;
        const rows = projection.msgs.slice(rowPtr, rowPtr + ids.length);
        rowPtr += ids.length;
        if (rows.length !== ids.length) {
            throw new Error("restampProjectionRids: layout slot rows are misaligned with the core array (#9493)");
        }
        slot.coreId = rows[0]!.id;
        if (slot.coreIds) slot.coreIds = rows.map((r) => r.id);
    }
    if (rowPtr !== projection.msgs.length) {
        throw new Error(`restampProjectionRids: layout consumed ${rowPtr} of ${projection.msgs.length} core rows (#9493)`);
    }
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
    const parts = responsesToolImageParts(raw);
    if (!raw || !parts) return undefined;
    const text = (message.text ?? "").replace(INJECTED_LEADING_TAG_RE, "");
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

function boundProjection(projection: ResponsesProjection, messages: CoreMessage[]): ResponsesProjection {
    const runs = new Map<ResponseInputItem, PartBoundMessage[][]>();
    let previous: PartBoundMessage | undefined;
    for (const message of messages) {
        const bound = message as PartBoundMessage;
        const binding = bound[responsesPartBinding];
        if (!binding || message.role !== "user" || isRenderedSummaryMessage(message)) {
            previous = undefined;
            continue;
        }
        const groups = runs.get(binding.source) ?? [];
        if (previous?.[responsesPartBinding]?.source === binding.source) groups.at(-1)!.push(bound);
        else groups.push([bound]);
        runs.set(binding.source, groups);
        previous = bound;
    }
    const sources = new Map(projection.msgs.map(message => [message.id, message]));
    const replaced = new Set<string>();
    const rebound: BiliMessage[] = [];
    const layout = projection.layout.flatMap(slot => {
        const groups = runs.get(slot.original);
        if (!groups) return [slot];
        // #9493: presence test, not truthiness — an eg-on coreId can be "" (falsy
        // but valid) until restamp re-keys it. Post-restamp this is r<rid> or
        // undefined, so the behavior is identical today; !== undefined closes the
        // latent trap for any future path that patches an un-restamped projection.
        for (const id of slot.coreIds ?? (slot.coreId !== undefined ? [slot.coreId] : [])) replaced.add(id);
        return groups.map(group => {
            for (const message of group) {
                const source = sources.get(message[responsesPartBinding]!.sourceId);
                if (source) rebound.push({ ...source, id: message.id, text: message.text });
            }
            const ids = group.map(message => message.id);
            return { original: boundCarrier(group), coreId: ids[0], ...(ids.length > 1 ? { coreIds: ids } : {}) };
        });
    });
    // The virtual layout retains untracked wire items, but gives each surviving
    // part its actual current ID. Separate runs leave an insertion anchor for
    // a block summary between parts from the same original carrier.
    return { ...projection, layout, msgs: [...projection.msgs.filter(message => !replaced.has(message.id)), ...rebound] };
}

export function patchResponsesInputWithToolImages(projection: ResponsesProjection, messages: CoreMessage[]): string | ResponseInputItem[] {
    const voiced = systemToUser(messages, (m) => isRenderedSummaryMessage(m));
    const input = patchResponsesInput(boundProjection(projection, voiced), voiced);
    if (typeof input === "string") return input;
    const byOriginal = new Map<unknown, ResponseInputItem>();
    const byCall = new Map<string, ResponseInputItem>();
    for (const message of voiced) {
        const rebuilt = rebuildToolImages(message);
        if (!rebuilt) continue;
        byOriginal.set((message as BiliMessage).rawResponsesItem, rebuilt);
        byCall.set(`${rebuilt.type}:${message.toolCallId ?? ""}`, rebuilt);
    }
    return mergeAdjacentConfigurationUpdates(input.map((item) => byOriginal.get(item) ?? byCall.get(`${item.type}:${item.call_id ?? ""}`) ?? item));
}

// #1999: same pre-codec re-voicing as patchResponsesInputWithToolImages above.
// #4166: carriers only — client-origin mid system/developer stays verbatim.
export function coreToResponsesWithToolImages(messages: CoreMessage[], customToolCallIds: Set<string> = new Set()): ResponseInputItem[] {
    const out: ResponseInputItem[] = [];
    let pending: PartBoundMessage[] = [];
    const flush = (): void => {
        if (pending.length === 0) return;
        out.push(boundCarrier(pending));
        pending = [];
    };
    for (const message of systemToUser(messages, (m) => isRenderedSummaryMessage(m))) {
        const bound = message as PartBoundMessage;
        if (bound[responsesPartBinding] && message.role === "user" && !isRenderedSummaryMessage(message)) {
            if (pending.length && pending[0]![responsesPartBinding]!.source !== bound[responsesPartBinding].source) flush();
            pending.push(bound);
            continue;
        }
        flush();
        const rebuilt = rebuildToolImages(message);
        out.push(...(rebuilt ? [rebuilt] : coreToResponses([message], customToolCallIds)));
    }
    flush();
    return out;
}
