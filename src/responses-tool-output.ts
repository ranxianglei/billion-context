import type { CoreMessage } from "acp-kernel";
import { coreToResponses, patchResponsesInput, responsesToCore, type BiliMessage, type ResponseContentPart, type ResponseInputItem, type ResponsesProjection, type ResponsesRequestBody } from "acp-kernel/wire";
import { baseIdOf, isRenderedSummaryMessage } from "acp-kernel";
import { systemToUser } from "./util.js";
import { isProxyReceiptItem } from "./marker/engine.js";
import { rebuiltRowRid } from "./storage/egress-serve.js";
import { EGRESS_R_ROOT_RE } from "./storage/egress-state.js";
import { egressDeclaredRid } from "./storage/egress-view.js";

export function hasForeignWireData(row: BiliMessage): boolean {
    return row.rawAnthropicBlock !== undefined || row.rawAnthropicMessage !== undefined || row.anthropicThinking === true
        || row.thinkingSignature !== undefined || row.rawGoogleParts !== undefined || row.googleThoughtSignature !== undefined
        || row.rawOpenaiContent !== undefined || row.rawOpenaiContentParts !== undefined || row.reasoningContent !== undefined;
}

// #9718: an unsigned ledger reason can contain a display summary or a hash
// of an opaque item. Neither is assistant speech. Only suppress it at the
// wire boundary, after matching current items and counting the tail cut.
export function isVisibleResponsesMessage(message: BiliMessage): boolean {
    if (isProxyReceiptItem(message.rawResponsesItem)) return false;
    if (message.role !== "assistant" || message.contentType !== "reasoning"
        || message.rawResponsesItem != null || hasForeignWireData(message)) return true;
    return rebuiltRowRid(message) === undefined && !EGRESS_R_ROOT_RE.test(baseIdOf(message.id))
        && egressDeclaredRid(message.text ?? "") === undefined;
}

const responsesPartBinding = Symbol("responsesPartBinding");
type PartBoundMessage = CoreMessage & {
    [responsesPartBinding]?: { source: ResponseInputItem; part: ResponseContentPart; sourceId: string; egressPlaneOn: boolean };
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
    // #9493: address the produced msgs POSITIONALLY, never by id. On the
    // egress plane the codec mints no ids (KDD #28) — every projection msg
    // carries the "" marker, so an id-keyed map collapses every slot's
    // bindings onto one message. The codec emits each slot's produced msgs
    // contiguously in msgs order, so a cursor over the layout, advanced by
    // the slot's produced count (coreIds/coreId — exact even when the ids
    // themselves are unusable), addresses them exactly.
    let cursor = 0;
    for (const slot of projection.layout) {
        const produced = slot.coreIds ? slot.coreIds.length : ("coreId" in slot ? 1 : 0);
        if (produced === 0) continue;
        const source = slot.original;
        const ids = slot.coreIds ?? (slot.coreId ? [slot.coreId] : []);
        if (source.role === "user" && Array.isArray(source.content) && ids.length === produced) {
            const parts = source.content as ResponseContentPart[];
            if (parts.every(part => part.type === "input_image" || part.type === "input_text" || part.type === "output_text")) {
                const emitted = parts.filter(part => part.type === "input_image" || (typeof part.text === "string" && part.text.length > 0));
                if (ids.length === emitted.length) {
                    ids.forEach((id, index) => {
                        const message = projection.msgs[cursor + index] as PartBoundMessage | undefined;
                        // The codec emits each slot's produced msgs contiguously, so
                        // the cursor must always land on a real message. A miss means
                        // the codec's layout/msgs invariant broke — fail loudly rather
                        // than silently drop the binding (No-Fallback Discipline).
                        if (!message) throw new Error(`#9493: layout cursor invariant violated — expected a projection msg at index ${cursor + index}`);
                        message[responsesPartBinding] = { source, part: emitted[index]!, sourceId: id, egressPlaneOn: opts?.egressPlaneOn === true };
                    });
                }
            }
        }
        cursor += produced;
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
        for (const id of slot.coreIds ?? (slot.coreId ? [slot.coreId] : [])) replaced.add(id);
        return groups.map(group => {
            for (const message of group) {
                // #9556/#9637: resolve the carrier's identity BY PLANE, not by
                // fallback. Each plane has exactly one stable key, and which one
                // is a property of the plane (stamped on the binding), not
                // something to guess by trying keys in order:
                //   - egress plane: the codec mints no ids (KDD #28) — sourceId
                //     stays "" (a no-id marker, never a usable map key; an id-keyed
                //     map of ""-messages collapses onto one entry). The lane-run
                //     syncs the stamped r<rid> id into projection.msgs in place
                //     (#9493), so the CURRENT id is the only usable key.
                //   - off-plane: sourceId is the codec-era h_ id and sources is keyed
                //     by it; the kernel may re-mint the current id (#1476 identical
                //     re-instances get _N suffixes; hosts may re-key), so only
                //     sourceId is stable.
                // Branching on the plane flag keeps each lookup auditable — a
                // diverged key misses LOUDLY instead of silently resolving under
                // the other identity (No-Fallback Discipline; a silently dropped
                // rebound loses the slot and the kernel re-sends the whole
                // original item — the #9556 duplication). egress-off is being
                // retired; the off-plane branch goes with it.
                const binding = message[responsesPartBinding]!;
                const key = binding.egressPlaneOn ? message.id : binding.sourceId;
                const source = sources.get(key);
                if (!source) {
                    throw new Error(`#9556: bound message "${message.id}" (codec-era "${binding.sourceId}", ${binding.egressPlaneOn ? "egress" : "off"}-plane key "${key}") does not resolve — projection and kernel view diverged`);
                }
                rebound.push({ ...source, id: message.id, text: message.text });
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

// #9493: lane-run syncs the stamped r<rid> ids into projection.msgs in place
// (the stamp is a positional 1:1 map over its input), but the layout slots
// still point at codec-era ids — the "" marker on the egress plane. A split
// slot whose coreIds never match cannot reconcile: every entry misses
// sourceById and nextById, and the kernel drops the slot — silently losing
// the client message (worse than the duplication this fix removed). Re-key
// the layout positionally instead: each slot's produced msgs are the
// contiguous run the codec emitted for it, and the synced ids now live on
// those msgs. Idempotent off-plane (the ids already match) and a no-op when
// the msgs still carry codec-era ids (authority swap, snapshot corner).
function rekeyProjectionLayout(projection: ResponsesProjection): ResponsesProjection {
    let cursor = 0;
    const layout = projection.layout.map(slot => {
        const produced = slot.coreIds ? slot.coreIds.length : ("coreId" in slot ? 1 : 0);
        if (produced === 0) return slot;
        const ids = projection.msgs.slice(cursor, cursor + produced).map(m => m.id);
        // The codec emits each slot's produced msgs as one contiguous run, so a
        // short run means the layout/msgs invariant broke. Fail loudly instead
        // of re-keying a partial slot — ids[0] would be undefined and the slot
        // would silently downgrade to a verbatim push (No-Fallback Discipline,
        // same stance as the binding cursor above).
        if (ids.length !== produced) {
            throw new Error(`#9493: rekey layout cursor invariant violated — slot at cursor ${cursor} expected ${produced} msgs, got ${ids.length}`);
        }
        cursor += produced;
        return { ...slot, coreId: ids[0]!, ...(slot.coreIds ? { coreIds: ids } : {}) };
    });
    return { ...projection, layout };
}

export function patchResponsesInputWithToolImages(projection: ResponsesProjection, messages: CoreMessage[]): string | ResponseInputItem[] {
    // A swapped prefix can be idless while the suffix already has server
    // ids. Patching that layout would replay the old slots a second time,
    // including folded rows, on a round-2 request.
    if (projection.msgs.some(message => !message.id)) return coreToResponsesWithToolImages(messages);
    const visible = messages.filter(isVisibleResponsesMessage);
    const voiced = systemToUser(visible, (m) => isRenderedSummaryMessage(m));
    const input = patchResponsesInput(boundProjection(rekeyProjectionLayout(projection), voiced), voiced);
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

// The bare kernel codec flattens assistant annotations and infers result
// type from a global call-id set. Prefer the matching occurrence's own item
// when available, including if another turn reused the same call id.
function replayAssistantOrResult(message: BiliMessage): ResponseInputItem | undefined {
    const raw = message.rawResponsesItem as ResponseInputItem | undefined;
    if (!raw) return undefined;
    if (message.role === "assistant" && message.contentType === "text" && raw.role === "assistant") {
        const text = Array.isArray(raw.content) ? raw.content.map(part => part.text ?? "").join("\n") : raw.content;
        return text === message.text ? raw : undefined;
    }
    if (message.role !== "tool" || raw.call_id !== message.toolCallId
        || (raw.type !== "function_call_output" && raw.type !== "custom_tool_call_output")) return undefined;
    const text = typeof raw.output === "string" ? raw.output : JSON.stringify(raw.output);
    return text === message.text ? raw : { ...raw, output: message.text ?? "" };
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
        if (!isVisibleResponsesMessage(message)) continue;
        const bound = message as PartBoundMessage;
        if (bound[responsesPartBinding] && message.role === "user" && !isRenderedSummaryMessage(message)) {
            if (pending.length && pending[0]![responsesPartBinding]!.source !== bound[responsesPartBinding].source) flush();
            pending.push(bound);
            continue;
        }
        flush();
        const rebuilt = rebuildToolImages(message) ?? replayAssistantOrResult(message);
        out.push(...(rebuilt ? [rebuilt] : coreToResponses([message], customToolCallIds)));
    }
    flush();
    return out;
}
