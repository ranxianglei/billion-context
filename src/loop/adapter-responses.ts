import { randomUUID } from "node:crypto";
import type { CoreMessage } from "acp-kernel";
import { injectResponsesDeveloperMessage, type ResponseInputItem, type ResponsesProjection } from "acp-kernel/wire";
import { keepResponseId as knobKeepResponseId } from "../knobs.js";
import { coreToResponsesWithToolImages as coreToResponses, patchResponsesInputWithToolImages as patchResponsesInput, mergeAdjacentConfigurationUpdates } from "../responses-tool-output.js";
import { buildVisibilityMarker } from "./core.js";
import { hoistTrappedToolItems } from "../tool-pair-order.js";
import { joinResponsesSystemSections } from "../responses-system-sections.js";
import { hashId, strippedResponseIdWarning } from "../util.js";
import { composeStreamFilters, createBiliArtifactFilter, createMarkerLineFilter, createTagEchoFilterGated, tagEchoStripArmed, stripResponsesText, containsBiliInternalText, containsMarkerLineText, containsRenderTagText, containsToolCallEmissionText, ACP_NAME_ALT } from "./tag-echo-filter.js";
import { degenerateTurnWarning } from "../degenerate-turn.js";
import { log as loggerLog } from "../logger.js";
import { createSseFramer, sseEventData, sseEventName } from "../sse-util.js";
import { isResponsesTerminal, isResponsesTerminalName } from "../stream-terminal.js";
import { prependResponsesTextTag, shiftResponsesCitation } from "../server/acp-tag-wire.js";
import { repairResponsesAssistantOrdering } from "../server/responses-ordering.js";
import { extractResponsesTextTriggers, PROXY_TOOL_NAMES, READ_ORIGINAL_IMAGE_TOOL_NAME } from "../compress-tool.js";
import type { BiliMessage } from "acp-kernel/wire";
import type {
    CompressLoopAdapter,
    EmitCompletionOpts,
    ParsedStreamEvent,
    ToolCallEmit,
} from "./core.js";

type WireObject = Record<string, unknown>;

// A null slot refers to the cleaned commentary already stored by the loop.
type ReasoningGroup = (WireObject | null)[];

interface ResponseFrame {
    type: string;
    obj: WireObject;
    raw?: Buffer;
}

interface OutputItem {
    id?: string;
    slot?: number;
    name?: string;
    type?: string;
    callId?: string;
    added?: WireObject;
    done?: boolean;
    pendingDone?: ResponseFrame;
    delayed?: ResponseFrame[];
    sentText?: boolean;
    args?: string;
    finalItem?: WireObject;
    clientIndex?: number;
    clientId?: string;
    clientCallId?: string;
    parts?: Map<number, { text: string; started?: boolean; textDone?: boolean; done?: boolean }>;
}

function hasId(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

// These actions require a client response. Server-side searches do not.
export function isClientAction(item: WireObject): boolean {
    return item.type === "local_shell_call" || item.type === "apply_patch_call" ||
        item.type === "computer_call" || item.type === "shell_call";
}

/** Snapshots can accompany any response envelope, including errors. Opaque
 * reasoning belongs to a following public action until a new group starts. */
export function visibleResponsesOutput(output: WireObject[], isPrivate: (item: WireObject) => boolean) {
    const hidden = new Set<WireObject>();
    const opaque: WireObject[] = [];
    let privateOnly = false;
    for (const item of output) {
        if (!item) continue;
        if (isPrivate(item)) {
            hidden.add(item);
            privateOnly = true;
            continue;
        }
        if (item.type === "reasoning") {
            if (privateOnly) {
                for (const prior of opaque) hidden.add(prior);
                opaque.length = 0;
            }
            if ((Array.isArray(item.summary) && item.summary.length) ||
                (Array.isArray(item.content) && item.content.length)) opaque.length = 0;
            else opaque.push(item);
        } else opaque.length = 0;
        privateOnly = false;
    }
    if (privateOnly) for (const prior of opaque) hidden.add(prior);
    return hidden.size ? output.filter(item => !hidden.has(item)) : output;
}

// #6056: Copilot rotates item ids. Correlate by call_id or the stable slot
// when ids arrive late, but never join two tools just because a slot was reused.
function createOutputTracker() {
    const byItem = new Map<string, OutputItem>();
    const byCall = new Map<string, OutputItem>();
    const bySlot = new Map<number, OutputItem>();
    return (obj: WireObject, anonymous?: Set<OutputItem>): OutputItem => {
        const item = obj.item as WireObject | undefined;
        const id = item?.id ?? obj.item_id;
        const callId = item?.call_id;
        const slot = typeof obj.output_index === "number" ? obj.output_index : undefined;
        const compatible = (candidate?: OutputItem) => candidate &&
            !(item?.type && candidate.type && item.type !== candidate.type) &&
            !(item?.name && candidate.name && item.name !== candidate.name);
        let state = hasId(id) ? byItem.get(id) : undefined;
        // A terminal snapshot may insert reasoning ahead of live calls and
        // assign their first item IDs. Match closed anonymous calls once,
        // before a shifted slot can select a sibling with the same call ID.
        if (!state && anonymous && hasId(callId)) {
            for (const prior of anonymous) {
                if (compatible(prior) && prior.callId === callId && prior.finalItem?.arguments === item?.arguments) {
                    state = prior;
                    break;
                }
            }
        }
        if (!compatible(state) && slot !== undefined) {
            state = bySlot.get(slot);
            if (item && state && ((hasId(id) && state.id && id !== state.id && (!hasId(callId) || callId !== state.callId)) ||
                (hasId(callId) && state.callId && callId !== state.callId))) state = undefined;
        }
        if (!compatible(state) && hasId(callId)) {
            state = byCall.get(callId);
            // Parallel items can reuse a call_id even when both omit their id.
            if (state?.slot !== undefined && slot !== undefined && state.slot !== slot &&
                (!state.done || hasId(id) || bySlot.get(state.slot) === state)) state = undefined;
        }
        if (!state || !compatible(state)) state = {};
        if (hasId(id)) {
            state.id ??= id;
            byItem.set(id, state);
        }
        if (hasId(callId)) {
            state.callId = callId;
            byCall.set(callId, state);
        }
        if (slot !== undefined) {
            state.slot ??= slot;
            bySlot.set(slot, state);
        }
        if (typeof item?.type === "string") state.type = item.type;
        if (hasId(item?.name)) state.name = item.name;
        return state;
    };
}

function recoverTool(item: WireObject, state: OutputItem): WireObject {
    const field = item.type === "custom_tool_call" ? "input" : "arguments";
    const args = state.args || state.added?.[field];
    return {
        ...item,
        ...(!item.name && state.name ? { name: state.name } : {}),
        ...(!item.id && state.id ? { id: state.id } : {}),
        ...(!hasId(item.call_id) && state.callId ? { call_id: state.callId } : {}),
        ...(!item[field] && args ? { [field]: args } : {}),
    };
}

function observePart({ type, obj }: ResponseFrame, state: OutputItem) {
    const index = typeof obj.content_index === "number" ? obj.content_index : 0;
    state.parts ??= new Map();
    const part = state.parts.get(index) ?? { text: "" };
    if (type === "response.content_part.added") part.started = true;
    if (type === "response.output_text.delta" && typeof obj.delta === "string") part.text += obj.delta;
    if (type === "response.output_text.done") part.textDone = true;
    if (type === "response.content_part.done") part.done = true;
    state.parts.set(index, part);
}

// Some providers ship a complete snapshot but omit a subset of the stream.
// Route missing frames through the same classifier and text filters as live ones.
function* missingFrames(item: WireObject, output_index: number, state: OutputItem): Generator<ResponseFrame> {
    const frame = (type: string, fields: WireObject) => ({ type, obj: { type, output_index, ...fields } });
    if (state.pendingDone) {
        const last = state.pendingDone.obj;
        const merged = { ...item, ...(last.item as WireObject) };
        const field = item.type === "custom_tool_call" ? "input" : "arguments";
        if (!merged[field] && item[field]) merged[field] = item[field];
        if (hasId(item.call_id)) merged.call_id = item.call_id;
        if (item.status !== undefined) merged.status = item.status;
        yield frame("response.output_item.done", { ...last, item: merged });
        return;
    }
    if (!state.added) {
        const head = { ...item };
        if (item.type === "message") head.content = [];
        if (item.type === "function_call") head.arguments = "";
        if (item.type === "custom_tool_call") head.input = "";
        yield frame("response.output_item.added", { item: head });
    }
    if (item.type === "message" && Array.isArray(item.content)) {
        for (const [content_index, part] of item.content.entries()) {
            if (part?.type !== "output_text" || typeof part.text !== "string") continue;
            const prior = state.parts?.get(content_index);
            if (prior?.done) continue;
            const ref = { content_index, item_id: state.id };
            if (!prior?.started && !prior?.text && !prior?.textDone) {
                yield frame("response.content_part.added", { ...ref, part: { ...part, text: "" } });
            }
            if (!prior?.textDone) {
                const prefix = prior?.text ?? "";
                if (part.text.startsWith(prefix) && part.text.length > prefix.length) {
                    yield frame("response.output_text.delta", { ...ref, delta: part.text.slice(prefix.length) });
                }
                yield frame("response.output_text.done", { ...ref, text: part.text });
            }
            yield frame("response.content_part.done", { ...ref, part });
        }
    }
    yield frame("response.output_item.done", { item });
}

function replayReasoning(messages: CoreMessage[], groups: Map<string, { name: string; parts: ReasoningGroup }>) {
    if (!groups.size) return messages;
    const output: CoreMessage[] = [];
    for (const call of messages) {
        const group = call.contentType === "tool-call" && call.toolCallId ? groups.get(call.toolCallId) : undefined;
        if (group && group.name === call.toolName) {
            const run: CoreMessage[] = [];
            for (const part of group.parts.toReversed()) {
                const previous = output.at(-1);
                if (part) {
                    const reasoning: BiliMessage = {
                        id: `${call.id}_reasoning_${run.length}`, role: "assistant", contentType: "reasoning",
                        rawResponsesItem: part,
                    };
                    run.push(reasoning);
                } else if (previous?.role === "assistant" && previous.contentType === "text") {
                    run.push(previous);
                    output.pop();
                }
            }
            // #564 applies to the newly generated assistant run as well.
            run.reverse();
            output.push(...repairResponsesAssistantOrdering(run, run).messages);
        }
        output.push(call);
    }
    return output;
}

// Upstream rejects Responses input item ids longer than 64 chars. All
// proxy-synthesized ids stay well below this cap (#242).
const RESPONSES_ITEM_ID_MAX = 64;

// Client-visible message ids bili mints. The upstream requires message item
// ids to begin with "msg" (WC-015), so every message item — visibility
// markers included — is minted under this one prefix.
const PROXY_MESSAGE_ID_PREFIX = "msg-proxy-";
// Minted for visibility markers by releases before WC-015. Recognized only so
// rollouts those versions already poisoned heal at ingress instead of 400ing
// on every subsequent request.
const LEGACY_MARKER_MESSAGE_ID_PREFIX = "marker-";

function proxyMessageItemId(outputIndex: number): string {
    return `${PROXY_MESSAGE_ID_PREFIX}${Date.now()}-${outputIndex}`;
}

// #9470: reasoning-item ids bili mints. The provider form is `rs_*` (opaque
// provider-issued ids, adapter header #242), so locally minted reasoning
// items ride the same `rs_` prefix — the Codex backend's id validation is
// prefix-shaped (WC-015/#2374: message ids must begin with "msg"), and an
// upstream-shaped `rs_` prefix is the safe analogue for reasoning items.
const PROXY_REASONING_ID_PREFIX = "rs_proxy_";

function proxyReasoningItemId(outputIndex: number): string {
    return `${PROXY_REASONING_ID_PREFIX}${Date.now()}_${outputIndex}`;
}

function isBiliMessageId(id: unknown): id is string {
    return typeof id === "string"
        && (id.startsWith(PROXY_MESSAGE_ID_PREFIX) || id.startsWith(LEGACY_MARKER_MESSAGE_ID_PREFIX));
}

export function normalizeResponsesMessageItems(input: unknown): number {
    if (!Array.isArray(input)) return 0;
    let typed = 0;
    for (const item of input) {
        if (typeof item !== "object" || item === null) continue;
        const rec = item as Record<string, unknown>;
        if (rec["type"] !== undefined) continue;
        if (rec["role"] !== "user" && rec["role"] !== "assistant") continue;
        if (rec["content"] === undefined) continue;
        // omp (pi-ai) sends user items without the spec-required "type" field;
        // responsesToCore switches on item.type and silently drops type-less
        // items, so user prompts never enter the kernel (no refs, never
        // compressible, invisible to nudge/preflight). Stamp the standard
        // type at ingress.
        rec["type"] = "message";
        typed++;
    }
    return typed;
}

/**
 * Heal client rollouts already poisoned with Bili-generated ids (they 400
 * every request otherwise). Only the namespaces bili owns are touched — in
 * place and deterministically, so repeated requests keep referencing the same
 * replacement id (#242). Provider-issued opaque ids (reasoning rs_*,
 * function_call fc_*, ...) validate against their owner's shape rules and
 * carry replay correspondence, so they must reach the upstream byte-identical
 * (#1474).
 */
export function sanitizeResponsesInputIds(input: unknown): void {
    if (!Array.isArray(input)) return;
    for (const item of input) {
        const rec = item as Record<string, unknown>;
        // Client-visible proxy ids are not upstream item identities; replay the full message instead.
        if (rec?.type === "message" && rec.role === "assistant"
            && isBiliMessageId(rec.id)
            && (typeof rec.content === "string" || Array.isArray(rec.content))) {
            delete rec.id;
            continue;
        }
        if (typeof rec?.id === "string" && rec.id.startsWith(PROXY_MESSAGE_ID_PREFIX)
            && rec.id.length > RESPONSES_ITEM_ID_MAX) {
            rec.id = `msg-fix-${hashId(rec.id)}`;
        }
    }
}

function whitespaceDroppableIndices(input: unknown): number[] {
    const dropped: number[] = [];
    if (!Array.isArray(input)) return dropped;
    for (let i = input.length - 1; i >= 0; i--) {
        const rec = input[i] as Record<string, unknown>;
        if (rec === null || typeof rec !== "object") continue;
        const type = rec.type;
        // message items carry type "message"; omp's user items omit the field
        // entirely (role + content only) — treat those as messages too.
        if (type !== "message" && type !== undefined) continue;
        const role = rec.role;
        if (role !== "user" && role !== "assistant") continue;
        const content = rec.content;
        let text: string | undefined;
        if (typeof content === "string") text = content;
        else if (Array.isArray(content)) {
            let mixed = false;
            let joined = "";
            for (const part of content) {
                const p = part as Record<string, unknown>;
                // Malformed parts (non-objects) make emptiness unknowable —
                // treat as mixed and preserve the item.
                if (p === null || typeof p !== "object") {
                    mixed = true;
                    break;
                }
                const pt = p.type;
                if (pt !== undefined && pt !== "input_text" && pt !== "output_text" && pt !== "text") {
                    mixed = true;
                    break;
                }
                if (typeof p.text === "string") joined += p.text;
            }
            if (!mixed) text = joined;
        }
        // Replay stickiness: an originally-whitespace message comes back on
        // every later request carrying the render tag a previous turn
        // stamped onto it (tag + whitespace, still semantically empty). A
        // tag wrapping a real ref over real content keeps the message alive;
        // only tag-over-nothing is droppable.
        if (text !== undefined && stripRenderTags(text).trim() === "") {
            dropped.push(i);
        }
    }
    return dropped.reverse();
}

/**
 * Responses input flattens a mixed assistant turn (text + tool calls) into
 * separate items, so the whitespace-only text deltas SGLang/vllm-class models
 * emit before tool calls land as standalone 1-2 token message items (omp
 * serializes exactly this shape). Left alone, every one gets an acp render
 * tag — a 42-token wrapper around pure whitespace — and burns a message ref
 * the model later has to reason about. Content-free by definition, so drop
 * them before projection; deterministic per request, keeping refs stable.
 */
export function dropWhitespaceResponsesMessages(input: unknown): number {
    if (!Array.isArray(input)) return 0;
    const dropped = whitespaceDroppableIndices(input);
    for (let i = dropped.length - 1; i >= 0; i--) input.splice(dropped[i], 1);
    return dropped.length;
}

/**
 * Same decision as dropWhitespaceResponsesMessages, but reports the dropped
 * item indices (ascending) WITHOUT mutating — callers that carry a PARALLEL
 * per-item array (the msgid envelope, src/msgid-pin.ts) must shrink it in
 * lockstep: the responses lane pins ids positionally, so a dropped item
 * whose id survives desynchronizes the two arrays and the FULL-form check
 * in runStage0 re-classifies the request as a TAIL delta — every id after
 * the hole mis-pins and the fold anchor row loses its identity downstream.
 */
export function dropWhitespaceResponsesMessageIndices(input: unknown): number[] {
    return whitespaceDroppableIndices(input);
}

/** Shrink a POSITIONAL per-item id array in lockstep with dropped items:
 *  the responses lane pins msgids by index (src/msgid-pin.ts applyMsgIdPin),
 *  so every dropped item index must remove exactly the id at that position —
 *  an id array that outlives its item desynchronizes the two arrays and the
 *  FULL-form check in runStage0 (declaredIds.length === msgs.length) then
 *  misreads the request as a TAIL delta, mis-pinning every id after the hole.
 *  Pure: the input array is never mutated. */
export function shrinkParallelMsgIds(ids: readonly unknown[], droppedIdx: readonly number[]): unknown[] {
    const drop = new Set(droppedIdx);
    return ids.filter((_item, i) => !drop.has(i));
}

const RENDER_TAG_RE = new RegExp("\x3c" + ACP_NAME_ALT + "\\s[^\x3e]*\x3e[^\x3c]*\x3c\\/" + ACP_NAME_ALT + "\x3e|\x3c" + ACP_NAME_ALT + "\\s[^\x3e]*\\/\x3e", "g");

function stripRenderTags(text: string): string {
    return text.replace(RENDER_TAG_RE, "");
}

function rebuildResponsesEvent(type: string, obj: Record<string, unknown>): Buffer {
    return Buffer.from(`event: ${type}\ndata: ${JSON.stringify(obj)}\n\n`, "utf8");
}

function mapResponsesCitationFrames(frame: Buffer, edit: (obj: Record<string, unknown>) => boolean): Buffer {
    let changed = false;
    const output = frame.toString("utf8").replace(/[^]*?(?:\r?\n){2}/g, (event) => {
        const data = sseEventData(event);
        if (data === null) return event;
        let obj: Record<string, unknown>;
        try {
            obj = JSON.parse(data);
        } catch {
            return event;
        }
        if (typeof obj?.type !== "string" || !edit(obj)) return event;
        changed = true;
        return rebuildResponsesEvent(obj.type, obj).toString("utf8");
    });
    return changed ? Buffer.from(output) : frame;
}

async function* iterSseEvents(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<string> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const framer = createSseFramer();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
        while (!signal?.aborted) {
            let packet;
            try {
                packet = await reader.read();
            } catch {
                // Only a clean EOF may supply an unterminated final frame.
                // A reset mid-event cannot authorize a tool call.
                return;
            }
            if (packet.done) break;
            for (const raw of framer.push(decoder.decode(packet.value, { stream: true }))) {
                if (signal?.aborted) return;
                if (raw.trim().length > 0) yield raw;
            }
        }
        if (signal?.aborted) return;
        for (const raw of framer.finish()) {
            if (raw.trim().length > 0) yield raw;
        }
    } finally {
        signal?.removeEventListener("abort", cancel);
        cancel();
        reader.releaseLock();
    }
}

export function buildMessageItemSequence(itemId: string, outputIndex: number, text: string): Buffer {
    const item = { type: "message", id: itemId, role: "assistant", content: [] as unknown[] };
    const part = { type: "output_text", text: "" };
    const doneItem = {
        type: "message",
        id: itemId,
        role: "assistant",
        content: [{ type: "output_text", text }],
    };
    return Buffer.from(
        [
            `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: outputIndex, item })}\n\n`,
            `event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: itemId, output_index: outputIndex, content_index: 0, part })}\n\n`,
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: itemId, output_index: outputIndex, content_index: 0, delta: text })}\n\n`,
            `event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", item_id: itemId, output_index: outputIndex, content_index: 0, text })}\n\n`,
            `event: response.content_part.done\ndata: ${JSON.stringify({ type: "response.content_part.done", item_id: itemId, output_index: outputIndex, content_index: 0, part: { type: "output_text", text } })}\n\n`,
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: outputIndex, item: doneItem })}\n\n`,
        ].join(""),
        "utf8",
    );
}

// #9470: the reasoning-channel twin of buildMessageItemSequence. The #9036
// wire anchor rides a reasoning item (OpenCode renders reasoning items folded
// — a text block interleaves with the tool-call grouping), so the anchor's
// SSE sequence is the reasoning-summary lifecycle: item added (empty summary)
// -> summary part added -> summary text delta/done -> part done -> item done
// (whole summary carried). Same six-event shape as a message item, with the
// reasoning item's summary carrier (summary_text parts) instead of a message
// item's content carrier (output_text parts).
export function buildReasoningItemSequence(itemId: string, outputIndex: number, text: string): Buffer {
    const item = { type: "reasoning", id: itemId, summary: [] as unknown[] };
    const part = { type: "summary_text", text: "" };
    const doneItem = {
        type: "reasoning",
        id: itemId,
        summary: [{ type: "summary_text", text }],
    };
    return Buffer.from(
        [
            `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: outputIndex, item })}\n\n`,
            `event: response.reasoning_summary_part.added\ndata: ${JSON.stringify({ type: "response.reasoning_summary_part.added", item_id: itemId, output_index: outputIndex, summary_index: 0, part })}\n\n`,
            `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", item_id: itemId, output_index: outputIndex, summary_index: 0, delta: text })}\n\n`,
            `event: response.reasoning_summary_text.done\ndata: ${JSON.stringify({ type: "response.reasoning_summary_text.done", item_id: itemId, output_index: outputIndex, summary_index: 0, text })}\n\n`,
            `event: response.reasoning_summary_part.done\ndata: ${JSON.stringify({ type: "response.reasoning_summary_part.done", item_id: itemId, output_index: outputIndex, summary_index: 0, part: { type: "summary_text", text } })}\n\n`,
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: outputIndex, item: doneItem })}\n\n`,
        ].join(""),
        "utf8",
    );
}

function buildFunctionCallEvents(fc: ToolCallEmit, itemId: string, outputIndex: number): Buffer {
    const args = fc.arguments;
    return Buffer.from(
        [
            `event: response.output_item.added\ndata: ${JSON.stringify({
                type: "response.output_item.added",
                output_index: outputIndex,
                item: { type: "function_call", id: itemId, call_id: fc.callId, name: fc.name, arguments: "" },
            })}\n\n`,
            `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
                type: "response.function_call_arguments.delta",
                item_id: itemId,
                delta: args,
            })}\n\n`,
            `event: response.function_call_arguments.done\ndata: ${JSON.stringify({
                type: "response.function_call_arguments.done",
                item_id: itemId,
                arguments: args,
            })}\n\n`,
            `event: response.output_item.done\ndata: ${JSON.stringify({
                type: "response.output_item.done",
                output_index: outputIndex,
                item: { type: "function_call", id: itemId, call_id: fc.callId, name: fc.name, arguments: args },
            })}\n\n`,
        ].join(""),
        "utf8",
    );
}

function buildCompleted(responseObj: Record<string, unknown> | null): Buffer {
    const resp = responseObj ?? { id: `resp-proxy-${Date.now()}`, status: "completed", output: [] };
    return Buffer.from(
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: resp })}\n\n`,
        "utf8",
    );
}

export function createResponsesAdapter(textProtocol?: boolean, projection?: ResponsesProjection, absorbName?: string, flowSystem: string = "", extraDeveloperSections: readonly string[] = []): CompressLoopAdapter {
    const suppressTextLifecycle = !!textProtocol;
    let outputIndex = 0;
    const issuedIds = new Set<string>();
    const replay = new Map<string, { name: string; parts: ReasoningGroup }>();
    let textReasoning: ReasoningGroup = [];
    // The client sees a single output namespace across all continuation rounds.
    // Allocate slots on publication only. Internal tools never reserve one.
    const visible: WireObject[] = [];
    const terminalReasoning = new Map<number, WireObject[]>();
    let changedLayout = false;
    const publishMessage = (text: string) => {
        const id = proxyMessageItemId(outputIndex);
        visible[outputIndex] = { type: "message", id, role: "assistant", content: [{ type: "output_text", text }] };
        changedLayout = true;
        return buildMessageItemSequence(id, outputIndex++, text);
    };
    const clientResponse = (response: WireObject) => changedLayout
        ? { ...response, output: visible.flatMap((item, index) => {
            const prior = terminalReasoning.get(index);
            return prior ? [...prior, item] : item;
        }) }
        : response;
    let responseObj: Record<string, unknown> | null = null;
    let citedText: { tag: string; itemId: unknown; outputIndex: number; contentIndex: number } | undefined;
    let terminalRaw: Buffer | (() => Buffer) | null = null;
    let terminalKind: string | null = null;
    // #440: response.failed with no preceding response.created is an orphan that
    // crashes strict clients (codex) — same class as the anthropic gap (#413).
    let createdForwarded = false;
    let createdRespId: string | null = null;
    // #9382: wire response-id tracking for the responses delta lane. Each
    // upstream `response.created` carries the server-minted response id; the
    // last one of a turn is what the next client turn CONTINUEs from
    // (previous_response_id). Collected ONLY from real upstream events — the
    // ensureCreated() fallback id (resp-proxy-*) is never a valid wire tail.
    const wireResponseIds: string[] = [];
    // Private results only reach the upstream in an internal re-request.
    // Keep the previous tail blocked until that request earns a new wire ID.
    let unanswerableWireCalls = false;
    // m00885: the client request bytes as shipped (user messages included,
    // kernel prompt section excluded) — buildRequest runs before parseStream,
    // so the filters below can echo-check an emission-shaped span against it.
    let shippedRequestText: string | undefined;
    const ensureCreated = (): Buffer | null => {
        if (createdForwarded) return null;
        createdForwarded = true;
        if (!createdRespId) createdRespId = `resp-proxy-${Date.now()}`;
        return Buffer.from(
            `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: createdRespId, status: "in_progress", output: [] } })}\n\n`,
            "utf8",
        );
    };

    return {
        buildRequest(coreMessages, requestBody) {
            coreMessages = replayReasoning(coreMessages, replay);
            shippedRequestText = JSON.stringify(requestBody);
            const customToolCallIds = new Set<string>();
            for (const m of coreMessages) {
                const bm = m as BiliMessage;
                const raw = bm?.rawResponsesItem as Record<string, unknown> | undefined;
                if (raw && (raw.type === "custom_tool_call" || raw.type === "custom_tool_call_output")) {
                    const id = typeof raw.call_id === "string" ? raw.call_id : (typeof raw.id === "string" ? raw.id : "");
                    if (id) customToolCallIds.add(id);
                }
            }
            let inputItems: ResponseInputItem[];
            if (projection) {
                const rebuiltInput = patchResponsesInput(projection, coreMessages);
                inputItems = typeof rebuiltInput === "string"
                    ? [{ type: "message", role: "user", content: rebuiltInput }]
                    : rebuiltInput;
            } else {
                inputItems = coreToResponses(coreMessages, customToolCallIds);
            }
            inputItems = mergeAdjacentConfigurationUpdates(hoistTrappedToolItems(inputItems));
            // #9229/#9376: flow-table authority — the system head renders as
            // the single developer section the steady wire sent (byte-identical
            // head across main and fold round, #6922 seam parity). No dynamic
            // fallback: "" (the table's truth: no system) injects nothing.
            // #9389: the forged summaries ride INSIDE the same head section the
            // steady wire sent (head bytes first, digest after), so the round-2
            // render stays byte-identical to prepare (#6922 seam parity).
            const headSections = [flowSystem, ...extraDeveloperSections].filter((s) => s.length > 0);
            const withDev = headSections.length > 0
                ? injectResponsesDeveloperMessage(inputItems, joinResponsesSystemSections(headSections), projection?.headRole ?? "developer")
                : inputItems;
            const rebuilt: Record<string, unknown> = { ...requestBody, input: withDev };
            // #1954: same as the HTTP path — warn when we strip a non-empty
            // chain ref, since a delta continuation then loses its history silently.
            if (!knobKeepResponseId()) {
                const chainWarn = strippedResponseIdWarning(rebuilt.previous_response_id);
                if (chainWarn) loggerLog("warn", `[acp-responses] ${chainWarn}`);
                delete rebuilt.previous_response_id;
            }
            delete rebuilt.instructions;
            return rebuilt;
        },

        async *parseStream(upstream, round, opts) {
            // The adapter is shared across retries. Each attempt must earn
            // its own completion, including attempts with no bytes at all.
            terminalKind = null;
            terminalRaw = null;
            responseObj = null;
            textReasoning = [];
            const track = createOutputTracker();
            const items = new Set<OutputItem>();
            const stateOf = (obj: WireObject, anonymous?: Set<OutputItem>) => {
                const state = track(obj, anonymous);
                items.add(state);
                return state;
            };
            const privateName = opts?.isProxyTool ?? ((name: string) =>
                PROXY_TOOL_NAMES.has(name) || name === READ_ORIGINAL_IMAGE_TOOL_NAME || name === absorbName);
            const isPrivate = (item: WireObject) => item.type === "function_call" && hasId(item.name) && privateName(item.name);
            const pendingTools = new Set<OutputItem>();
            const nameless: string[] = [];
            const opaque: { frame: ResponseFrame; state: OutputItem }[] = [];
            let proxyOnly = false;
            let crossedGap = false;
            // m00885: whole-field absorb-emission drop is armed only when this
            // request instructed the model about absorb (server-side provenance
            // — the absorb section exists on this request's wire iff absorbName
            // was resolved for it).
            const absorbArmedLocal = absorbName !== undefined;
            const makeFilter = () => composeStreamFilters(
                composeStreamFilters(
                    createTagEchoFilterGated((snippet, duringDrain) => {
                        const what = duringDrain === true ? "held head dropped during drain" : "stripped model-emitted render tag";
                        loggerLog("warn", `[tag-echo] ${what}: ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
                    }, (snippet) => {
                        // #2190: residue audit — log-only, see plugin.ts twins.
                        loggerLog("warn", `[tag-echo] filter released echo-residue-shaped bytes (#2190): ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
                    }, absorbArmedLocal, shippedRequestText),
                    createMarkerLineFilter((snippet) => {
                        loggerLog("warn", `[marker-echo] stripped model-emitted ACP confirmation marker: ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
                    }),
                ),
                createBiliArtifactFilter((snippet) => {
                    loggerLog("warn", `[bili-artifact] stripped model-emitted internal artifact: ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
                }),
            );
            const tagFilter = makeFilter();
            let lastTextRef: { itemId: string; outputIndex: number; contentIndex: unknown } | null = null;
            const flushFilter = function* (): Generator<ParsedStreamEvent> {
                const tail = tagFilter.flush();
                if (tail.length > 0) {
                    const raw = lastTextRef
                        ? rebuildResponsesEvent("response.output_text.delta", { type: "response.output_text.delta", item_id: lastTextRef.itemId, output_index: lastTextRef.outputIndex, content_index: lastTextRef.contentIndex, delta: tail })
                        : undefined;
                    yield { kind: "text", delta: tail, ...(raw ? { raw } : {}) } as ParsedStreamEvent;
                }
            };
            let sawReasoning = false;
            let toolCallsEmitted = 0;
            let degenerateWarned = false;
            const maybeWarnDegenerate = (reason: string | undefined) => {
                if (degenerateWarned) return;
                // #1881: the gate reads the TEXT channel only — reasoning
                // presence reaches it via sawReasoning, and counting reasoning
                // chars as visible output would silence a tag-echo-only turn.
                const msg = degenerateTurnWarning({ reason, terminalReason: "completed", toolCalls: toolCallsEmitted, text: tagFilter.stats(), sawThinking: sawReasoning, wire: "responses" });
                if (msg) {
                    degenerateWarned = true;
                    loggerLog("warn", msg);
                }
            };
            // #2405(c): per-response strip total — see plugin.ts twin. n==1 is
            // covered by its one-shot detail line, so stay silent there.
            let stripSummarized = false;
            const maybeSummarizeStrips = () => {
                if (stripSummarized) return;
                stripSummarized = true;
                const total = tagFilter.stats().dropCount;
                if (total > 1) loggerLog("warn", `[tag-echo] stripped ${total} occurrence(s) total in this response`);
            };
            function mapFrame({ type, obj, raw }: ResponseFrame, state: OutputItem): ResponseFrame {
                if (obj.item || typeof obj.output_index === "number" || state.added) state.clientIndex ??= outputIndex++;
                let mapped = obj;
                if (state.clientIndex !== undefined && state.clientIndex !== obj.output_index) {
                    mapped = { ...obj, output_index: state.clientIndex };
                    changedLayout = true;
                }
                // A public call is identified by the first ID the client saw.
                // Keep tracking upstream aliases separately for later frames.
                const item = obj.item as WireObject | undefined;
                if (item && hasId(item.call_id)) {
                    state.clientCallId ??= item.call_id;
                    if (state.clientCallId !== item.call_id) {
                        mapped = { ...mapped, item: { ...item, call_id: state.clientCallId } };
                        changedLayout = true;
                    }
                }
                if (state.type === "message" && round > 1 && state.clientIndex !== undefined) {
                    state.clientId ??= PROXY_MESSAGE_ID_PREFIX + round + "-" + hashId(state.id || String(state.clientIndex));
                    mapped = obj.item ? { ...mapped, item: { ...(obj.item as WireObject), id: state.clientId } }
                        : { ...mapped, item_id: state.clientId };
                    changedLayout = true;
                }
                return { type, obj: mapped, raw: mapped === obj ? raw : undefined };
            }
            function publish(frame: ResponseFrame, state: OutputItem): ParsedStreamEvent {
                const { type, obj, raw } = mapFrame(frame, state);
                if (type === "response.output_item.done" && state.clientIndex !== undefined) {
                    visible[state.clientIndex] = obj.item as WireObject;
                }
                return { kind: "meta", chunk: raw ?? rebuildResponsesEvent(type, obj), firstRoundOnly: false };
            }
            function* flushReasoning(): Generator<ParsedStreamEvent> {
                // A missing slot could start a new group after a private call.
                if (proxyOnly && crossedGap) return;
                for (const { frame, state } of opaque) {
                    const item = state.finalItem;
                    if (frame.type === "response.output_item.done" && item && item !== frame.obj.item) {
                        yield publish({ type: frame.type, obj: { ...frame.obj, item } }, state);
                    } else yield publish(frame, state);
                }
                opaque.length = 0;
                proxyOnly = false;
            }
            function* toolFrame(frame: ResponseFrame, state: OutputItem, settle: boolean): Generator<ParsedStreamEvent> {
                const { type, obj } = frame;
                const item = obj.item as WireObject | undefined;
                const custom = state.type === "custom_tool_call" || type.startsWith("response.custom_tool_call_input.");
                const field = custom ? "input" : "arguments";
                const name = state.name ?? "";
                const intercepted = !custom && privateName(name);
                if (typeof obj.delta === "string") state.args = (state.args ?? "") + obj.delta;
                if (typeof obj[field] === "string" && obj[field]) state.args = obj[field];
                if (intercepted) {
                    unanswerableWireCalls = true;
                    proxyOnly = true;
                    changedLayout = true;
                }
                if (type !== "response.output_item.done") {
                    if (intercepted) return;
                    // A nameless function may later turn out to be private. Hold both
                    // its envelope and arguments until the name becomes definitive.
                    if (!custom && !name) {
                        pendingTools.add(state);
                        (state.delayed ??= []).push(frame);
                        return;
                    }
                    yield* flushReasoning();
                    yield publish(frame, state);
                    return;
                }
                if (!item) return;
                // A delta is only a prefix. An empty done field can still be
                // completed by the terminal snapshot, even after several deltas.
                if (!settle && ((!name && !custom) || !state.callId || !item[field])) {
                    state.pendingDone = frame;
                    pendingTools.add(state);
                    return;
                }
                state.done = true;
                pendingTools.delete(state);
                const recovered = recoverTool(item, state);
                state.finalItem = recovered;
                if (intercepted) return;
                const args = typeof recovered[field] === "string" ? recovered[field] : "";
                yield* flushReasoning();
                if (!name && !custom) {
                    nameless.push(`item=${state.id || "-"} id=${state.callId || "-"} argsLen=${args.length} frags=${(state.delayed?.length ?? 0) + 1}`);
                }
                for (const delayed of state.delayed ?? []) {
                    if (delayed.obj.item && name) {
                        const head: WireObject = { ...(delayed.obj.item as WireObject), name };
                        const item = { ...head, id: head.id ?? recovered.id, call_id: head.call_id ?? recovered.call_id };
                        yield publish({ type: delayed.type, obj: { ...delayed.obj, item } }, state);
                    } else yield publish(delayed, state);
                }
                const repaired = item.name !== recovered.name || item.id !== recovered.id ||
                    item.call_id !== recovered.call_id || item[field] !== recovered[field];
                // The snapshot can omit even an ID that was present in both
                // live events. The published call is the client's authority.
                changedLayout = true;
                yield publish(repaired ? { type, obj: { ...obj, item: recovered } } : frame, state);
            }
            function* route(frame: ResponseFrame, state: OutputItem, settle = false): Generator<ParsedStreamEvent> {
                if (state.done) return;
                const { type, obj } = frame;
                const item = obj.item as WireObject | undefined;
                if (type === "response.output_item.added") {
                    if (state.added) return;
                    state.added = item;
                }
                if (state.type === "function_call" || state.type === "custom_tool_call" ||
                    type.startsWith("response.function_call_arguments.") || type.startsWith("response.custom_tool_call_input.")) {
                    yield* toolFrame(frame, state, settle);
                    return;
                }
                if (type === "response.output_item.done" && item) {
                    if (!settle && item.type === "message" && !state.added && !state.parts) {
                        for (const created of missingFrames(item, state.slot ?? 0, state)) yield* route(created, state, true);
                        return;
                    }
                    state.done = true;
                    state.finalItem = item;
                }
                if (state.type === "reasoning" || type.startsWith("response.reasoning")) {
                    sawReasoning = true;
                    // Hold only opaque envelopes until we know who owns the action.
                    // Summary events are user-visible and always stream verbatim.
                    if (proxyOnly) opaque.length = 0;
                    proxyOnly = false;
                    opaque.push({ frame, state });
                    if (!item || state.clientIndex !== undefined || (Array.isArray(item.summary) && item.summary.length) ||
                        (Array.isArray(item.content) && item.content.length)) yield* flushReasoning();
                    return;
                }
                yield* flushReasoning();
                const message = state.type === "message" || type.startsWith("response.output_text.") || type.startsWith("response.content_part.");
                if (!message) {
                    yield publish(frame, state);
                    return;
                }
                if (!item) observePart(frame, state);
                if (suppressTextLifecycle) changedLayout = true;
                if (type === "response.output_text.delta") {
                    const delta = typeof obj.delta === "string" ? obj.delta : "";
                    if (!delta) return;
                    const mapped = suppressTextLifecycle ? frame : mapFrame(frame, state);
                    lastTextRef = { itemId: typeof mapped.obj.item_id === "string" ? mapped.obj.item_id : "",
                        outputIndex: state.clientIndex ?? 0, contentIndex: obj.content_index };
                    const clean = tagFilter.push(delta);
                    if (!clean) return;
                    const raw = clean === delta && mapped.raw ? mapped.raw : rebuildResponsesEvent(type, { ...mapped.obj, delta: clean });
                    yield { kind: "text", delta: clean, raw, startMessage: !state.sentText };
                    state.sentText = true;
                } else if (!suppressTextLifecycle) {
                    const raw = frame.raw?.toString("utf8");
                    const armed = tagEchoStripArmed();
                    // #9484: stripResponsesText mutates its argument. Rebuild the
                    // frame when gated on, retaining exact bytes for clean traffic.
                    const strip = !raw || containsMarkerLineText(raw) || containsBiliInternalText(raw) ||
                        (armed && (containsRenderTagText(raw) || (absorbArmedLocal && containsToolCallEmissionText(raw))));
                    if (strip) {
                        const clean = stripResponsesText(obj, absorbArmedLocal, shippedRequestText, !armed);
                        yield publish({ type, obj: clean }, state);
                    } else yield publish(frame, state);
                }
            }
            // Keep public frames live. Private actions wait for the terminal,
            // which can supply an ID or encrypted reasoning after item.done.
            function* orderedCalls(): Generator<ParsedStreamEvent> {
                let group: ReasoningGroup = [];
                const ordered = [...items].sort((a, b) => (a.slot ?? Infinity) - (b.slot ?? Infinity));
                for (const state of ordered) {
                    const item = state.finalItem;
                    if (!item) continue;
                    if (item.type === "reasoning") {
                        group.push(item);
                        continue;
                    }
                    if (item.type === "message") {
                        if (group.length && state.sentText) group.push(null);
                        continue;
                    }
                    if (isPrivate(item)) {
                        if (item.status !== undefined && item.status !== "completed") {
                            group = [];
                            continue;
                        }
                        const name = String(item.name);
                        const callId = state.callId && !issuedIds.has(state.callId) && !opts?.historyCallIds?.has(state.callId)
                            ? state.callId : "call_" + randomUUID();
                        issuedIds.add(callId);
                        if (group.length) replay.set(callId, { name, parts: group });
                        toolCallsEmitted++;
                        yield { kind: "tool_call", name, callId, arguments: typeof item.arguments === "string" ? item.arguments : "" };
                    } else if (item.type === "function_call" || item.type === "custom_tool_call" || isClientAction(item)) {
                        // A terminal snapshot can rename an already-published call.
                        // Only the first ID is available to the client and ledger.
                        if (state.callId !== state.clientCallId) unanswerableWireCalls = true;
                        // #1862: custom calls and native actions belong to the
                        // client even if their name matches a private function.
                        const args = item.type === "custom_tool_call" ? item.input : item.arguments;
                        const name = state.name ?? (isClientAction(item) ? String(item.type) : "");
                        toolCallsEmitted++;
                        yield { kind: "tool_call", name, callId: state.clientCallId ?? "", arguments: typeof args === "string" ? args : "", passthrough: true };
                    }
                    group = [];
                }
                textReasoning = group;
            }
            // A missing slot may be opaque reasoning that must precede the next
            // public action. Hold only sparse envelopes. Deltas always stream,
            // and a large or malformed gap cannot buffer the rest of the turn.
            const sparse = new Map<number, (ResponseFrame & { raw: Buffer })[]>();
            let sparseBytes = 0;
            let nextSlot = 0;
            function* releaseSlot(slot: number): Generator<ParsedStreamEvent> {
                const frames = sparse.get(slot);
                if (!frames) return;
                sparse.delete(slot);
                for (const frame of frames) {
                    sparseBytes -= frame.raw.length;
                    yield* route(frame, stateOf(frame.obj));
                }
            }
            function* releaseSparse(): Generator<ParsedStreamEvent> {
                for (const slot of [...sparse.keys()].sort((a, b) => a - b)) {
                    nextSlot = Math.max(nextSlot, slot + 1);
                    yield* releaseSlot(slot);
                }
            }
            function* settleItems(response?: WireObject, completed = false): Generator<ParsedStreamEvent> {
                if (completed && Array.isArray(response?.output)) {
                    crossedGap = false;
                    const anonymous = new Set([...items].filter(state => state.done && !state.id &&
                        state.callId && state.finalItem && isPrivate(state.finalItem)));
                    for (const [output_index, item] of response.output.entries()) {
                        yield* releaseSlot(output_index);
                        if (typeof item?.type !== "string") continue;
                        const state = stateOf({ item, output_index }, anonymous);
                        anonymous.delete(state);
                        state.slot = output_index;
                        // A delta may have already published this action. Its
                        // index is fixed, so repair only the completed snapshot.
                        if (state.clientIndex !== undefined && item.type !== "reasoning" && opaque.length &&
                            opaque.every(entry => (entry.state.slot ?? Infinity) < output_index)) {
                            const prior = opaque.flatMap(({ frame, state }) =>
                                frame.type === "response.output_item.done" && state.finalItem ? [state.finalItem] : []);
                            terminalReasoning.set(state.clientIndex, prior);
                            opaque.length = 0;
                            proxyOnly = false;
                            changedLayout = true;
                        }
                        if (state.done) {
                            if (state.finalItem && item.type === "reasoning") {
                                const finalItem: WireObject = { ...state.finalItem, ...item };
                                state.finalItem = finalItem;
                                if (state.clientIndex !== undefined) visible[state.clientIndex] = finalItem;
                            }
                            if (state.finalItem && isPrivate(item)) {
                                if (item.status !== undefined) state.finalItem.status = item.status;
                                proxyOnly = true;
                            }
                            continue;
                        }
                        for (const frame of missingFrames(item, output_index, state)) yield* route(frame, state, true);
                    }
                }
                if (sparse.size) {
                    crossedGap = true;
                    yield* releaseSparse();
                }
                for (const state of pendingTools) {
                    if (state.pendingDone) yield* toolFrame(state.pendingDone, state, true);
                    else if (!state.name) {
                        for (const frame of state.delayed ?? []) yield publish(frame, state);
                        nameless.push(`item=${state.id || "-"} argsLen=${state.args?.length ?? 0} frags=${state.delayed?.length ?? 0}`);
                    }
                }
                if (!proxyOnly) yield* flushReasoning();
                if (completed || !response) yield* orderedCalls();
                if (nameless.length) {
                    yield { kind: "diag", level: "warn", message: `[acp-responses] round ${round}: ${nameless.length} nameless function_call(s) forwarded verbatim: ${nameless.join(" | ")} (#1501 observe-only)` };
                }
            }

            function snapshot(type: string, obj: WireObject, raw: Buffer, failed = false): Buffer {
                const response = obj.response as WireObject | undefined;
                if (!response || !Array.isArray(response.output)) return raw;
                const output = visibleResponsesOutput(response.output, isPrivate);
                if (failed && changedLayout) {
                    // In text mode core emits cleaned messages after parsing the
                    // terminal. Retain any unfinished public items beside them.
                    const merged = visible.slice();
                    const keep = new Set(output);
                    for (const [output_index, item] of response.output.entries()) {
                        if (!item || !keep.has(item)) continue;
                        const state = stateOf({ output_index, item });
                        if (state.done || (state.type === "function_call" && state.name && privateName(state.name))) continue;
                        merged[state.clientIndex ?? merged.length] = state.clientId ? { ...item, id: state.clientId } : item;
                    }
                    return rebuildResponsesEvent(type, { ...obj, response: { ...response, output: merged.filter(Boolean) } });
                }
                return output === response.output ? raw : rebuildResponsesEvent(type, { ...obj, response: { ...response, output } });
            }

            for await (const eventStr of iterSseEvents(upstream, opts?.signal)) {
                const explicitType = sseEventName(eventStr);
                const dataLine = sseEventData(eventStr);
                if (!dataLine) continue;
                if (dataLine.trim() === "[DONE]") break;
                let obj: Record<string, unknown>;
                try {
                    obj = JSON.parse(dataLine);
                } catch {
                    continue;
                }
                if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
                // #549: `event:` is optional per the WHATWG SSE spec (defaults to
                // "message"); many OpenAI-compatible gateways emit pure data: frames.
                // Responses payloads carry a `type` equal to the event name — fall
                // back to it when no event: line is present (explicit line still wins).
                const type = explicitType ?? (typeof obj.type === "string" ? obj.type : null);
                if (!type) continue;
                const rawBuf = Buffer.from(eventStr + "\n\n", "utf8");
                const response = obj.response as WireObject | undefined;
                if (isResponsesTerminalName(type) && !isResponsesTerminal(type, obj)) continue;
                if (type === "response.created" || type === "response.in_progress") {
                    if (type === "response.created") {
                        const resp = obj.response as Record<string, unknown> | undefined;
                        if (resp && hasId(resp.id)) {
                            createdRespId = resp.id;
                            wireResponseIds.push(resp.id);
                            unanswerableWireCalls = false;
                        }
                        if (round === 1) createdForwarded = true;
                    }
                    yield { kind: "meta", chunk: snapshot(type, obj, rawBuf), firstRoundOnly: true } as ParsedStreamEvent;
                } else if (type === "response.completed") {
                    yield* settleItems(response, true);
                    yield* flushFilter();
                    // #9484: shape machine gated — disarmed ⇒ exact-grammar channels only.
                    responseObj = stripResponsesText((obj.response as Record<string, unknown>) ?? null, absorbArmedLocal, shippedRequestText, !tagEchoStripArmed());
                    terminalKind = "completed";
                    terminalRaw = null;
                    const respUsage = (responseObj as Record<string, unknown> | null)?.usage as
                        | Record<string, unknown>
                        | undefined;
                    const pd = respUsage?.input_tokens_details as Record<string, unknown> | undefined;
                    yield {
                        kind: "usage",
                        inputTokens: typeof respUsage?.input_tokens === "number" ? respUsage.input_tokens : undefined,
                        outputTokens: typeof respUsage?.output_tokens === "number" ? respUsage.output_tokens : undefined,
                        cachedTokens: typeof pd?.cached_tokens === "number" ? pd.cached_tokens : undefined,
                    } as ParsedStreamEvent;
                    maybeWarnDegenerate("completed");
                    maybeSummarizeStrips();
                    yield { kind: "done", finishReason: "completed", thinking: sawReasoning } as ParsedStreamEvent;
                    break;
                } else if (type === "response.incomplete") {
                    yield* settleItems(response);
                    yield* flushFilter();
                    terminalKind = "incomplete";
                    terminalRaw = () => snapshot(type, obj, rawBuf, true);
                    // #2904: a max-output truncation that left nothing visible is
                    // degenerate too (budget spent on reasoning before any
                    // prose/tool call). The completed branch already warns; the
                    // incomplete one did not — that gap is why #2904's
                    // reasoning-only length turns logged no degenerate signal.
                    const incDetails = (obj.response as Record<string, unknown> | undefined)?.incomplete_details as Record<string, unknown> | undefined;
                    maybeWarnDegenerate(typeof incDetails?.reason === "string" ? incDetails.reason : "incomplete");
                    yield { kind: "done", finishReason: "incomplete" } as ParsedStreamEvent;
                    break;
                } else if (type === "response.failed" || type === "response.error" || type === "error") {
                    yield* settleItems(response);
                    yield* flushFilter();
                    terminalKind = "failed";
                    terminalRaw = () => snapshot(type, obj, rawBuf, true);
                    yield { kind: "done", finishReason: "failed" } as ParsedStreamEvent;
                    break;
                } else if (obj.item || obj.item_id !== undefined || obj.output_index !== undefined ||
                    type.startsWith("response.reasoning") || type.startsWith("response.output_text.") ||
                    type.startsWith("response.content_part.") || type.startsWith("response.function_call_arguments.") ||
                    type.startsWith("response.custom_tool_call_input.")) {
                    const frame = { type, obj, raw: rawBuf };
                    const slot = obj.output_index;
                    const envelope = type === "response.output_item.added" || type === "response.output_item.done";
                    const gap = typeof slot === "number" && Number.isSafeInteger(slot) && slot > nextSlot;
                    if (gap && envelope && sparseBytes + rawBuf.length <= 64 * 1024) {
                        const frames = sparse.get(slot) ?? [];
                        frames.push(frame);
                        sparse.set(slot, frames);
                        sparseBytes += rawBuf.length;
                        continue;
                    }
                    if (gap || (sparse.size && !envelope)) {
                        crossedGap = true;
                        yield* releaseSparse();
                        if (gap) nextSlot = Math.max(nextSlot, slot + 1);
                    }
                    yield* route(frame, stateOf(obj));
                    if (slot === nextSlot) {
                        nextSlot++;
                        while (sparse.has(nextSlot)) yield* releaseSlot(nextSlot++);
                    }
                } else {
                    yield { kind: "meta", chunk: rawBuf, firstRoundOnly: true } as ParsedStreamEvent;
                }
            }
            if (!terminalKind) {
                yield* settleItems();
                yield { kind: "done", finishReason: "failed", truncated: true } as ParsedStreamEvent;
            }
        },

        emitText(delta) {
            return publishMessage(delta);
        },
        // #9470: the #9036 wire anchor rides the reasoning channel (a folded
        // thinking pane), never a text block — see buildReasoningItemSequence.
        emitReasoning(delta) {
            const id = proxyReasoningItemId(outputIndex);
            visible[outputIndex] = { type: "reasoning", id, summary: [{ type: "summary_text", text: delta }] };
            changedLayout = true;
            return buildReasoningItemSequence(id, outputIndex++, delta);
        },
        // #8920: splice the record-time acp tag into the first output_text.delta so it
        // leads the item. Responses assembles content by output_index, so a separate
        // emitText(tag) item would render AFTER the text (see core.ts flushOut).
        spliceTagIntoFirstText(tag, frame) {
            let edited = false;
            const result = mapResponsesCitationFrames(frame, (obj) => {
                if (edited || obj.type !== "response.output_text.delta" || typeof obj.delta !== "string" || !obj.delta) return false;
                citedText = { tag, itemId: obj.item_id, outputIndex: Number(obj.output_index ?? 0), contentIndex: Number(obj.content_index ?? 0) };
                obj.delta = tag + obj.delta;
                edited = true;
                return true;
            });
            return edited ? this.citeTextSnapshot!(result) : null;
        },
        citeTextSnapshot(frame) {
            const anchor = citedText;
            if (!anchor) return frame;
            return mapResponsesCitationFrames(frame, (obj) => {
                const cite = (part: Record<string, unknown> | undefined, id: unknown, index: number, content: number) => {
                    const same = anchor.itemId !== undefined && id !== undefined ? anchor.itemId === id : anchor.outputIndex === index;
                    if (!same || anchor.contentIndex !== content || typeof part?.text !== "string" || !part.text) return false;
                    prependResponsesTextTag(part, anchor.tag);
                    return true;
                };
                const citeItem = (item: Record<string, unknown> | undefined, index: number) => item?.type === "message" &&
                    Array.isArray(item.content) && item.content.some((part, content) => part?.type === "output_text" && cite(part, item.id, index, content));
                const index = Number(obj.output_index ?? 0);
                const content = Number(obj.content_index ?? 0);
                if (obj.type === "response.output_text.annotation.added") {
                    const same = anchor.itemId !== undefined && obj.item_id !== undefined ? anchor.itemId === obj.item_id : anchor.outputIndex === index;
                    return same && anchor.contentIndex === content && shiftResponsesCitation(obj.annotation, anchor.tag.length);
                }
                if (obj.type === "response.output_text.done") return cite(obj, obj.item_id, index, content);
                if (obj.type === "response.content_part.done") {
                    const part = obj.part as Record<string, unknown> | undefined;
                    return part?.type === "output_text" && cite(part, obj.item_id, index, content);
                }
                if (obj.type === "response.output_item.done") return citeItem(obj.item as Record<string, unknown> | undefined, index);
                if (obj.type === "response.completed") {
                    const response = obj.response as { output?: unknown } | undefined;
                    return Array.isArray(response?.output) && response.output.some(citeItem);
                }
                return false;
            });
        },

        emitToolCall(call) {
            const id = `fc-proxy-${Date.now()}-${outputIndex}`;
            visible[outputIndex] = { type: "function_call", id, call_id: call.callId, name: call.name, arguments: call.arguments };
            changedLayout = true;
            return buildFunctionCallEvents(call, id, outputIndex++);
        },

        emitMarker(toolName, result) {
            return publishMessage(buildVisibilityMarker(toolName, result));
        },

        emitCompletion(opts?: EmitCompletionOpts) {
            if (terminalRaw && (terminalKind === "failed" || terminalKind === "incomplete")) {
                return typeof terminalRaw === "function" ? terminalRaw() : terminalRaw;
            }
            if (!responseObj && opts?.finishReason === "failed") {
                const parts: Buffer[] = [];
                const created = ensureCreated();
                if (created) parts.push(created);
                const failed = {
                    id: createdRespId ?? `resp-error-${Date.now()}`,
                    status: "failed",
                    error: { code: "server_error", message: "upstream returned no response" },
                };
                parts.push(Buffer.from(
                    `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: failed })}\n\n`,
                    "utf8",
                ));
                return Buffer.concat(parts);
            }
            let resp = responseObj
                ? clientResponse(responseObj)
                : { id: `resp-proxy-${Date.now()}`, status: "completed", output: [] };
            if (opts?.usage) {
                const usage: Record<string, unknown> = {
                    ...(typeof (resp as Record<string, unknown>).usage === "object"
                        ? ((resp as Record<string, unknown>).usage as Record<string, unknown>)
                        : {}),
                };
                if (typeof opts.usage.inputTokens === "number") usage.input_tokens = opts.usage.inputTokens;
                if (typeof opts.usage.outputTokens === "number") usage.output_tokens = opts.usage.outputTokens;
                if (typeof opts.usage.cachedTokens === "number") {
                    usage.input_tokens_details = {
                        ...((usage.input_tokens_details as Record<string, unknown>) ?? {}),
                        cached_tokens: opts.usage.cachedTokens,
                    };
                }
                resp = { ...resp, usage };
            }
            return buildCompleted(resp);
        },

        emitError(message) {
            const parts: Buffer[] = [];
            const created = ensureCreated();
            if (created) parts.push(created);
            const resp = {
                id: createdRespId ?? `resp-error-${Date.now()}`,
                status: "failed",
                error: { code: "server_error", message },
            };
            parts.push(Buffer.from(
                `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: resp })}\n\n`,
                "utf8",
            ));
            return Buffer.concat(parts);
        },

        extractTextTriggers(text) {
            const extracted = extractResponsesTextTriggers(text);
            const first = extracted.calls[0];
            if (first && textReasoning.length) {
                replay.set(first.callId, { name: first.name, parts: textReasoning });
            }
            return extracted;
        },

        // #9382: wire response-id tracking for the responses delta lane (mirrors
        // the anthropic adapter's threadTailId/threadResponseIds). The proxy
        // records the last observed upstream response id as the session wire
        // tail; the next client turn's CONTINUE references it via
        // previous_response_id. Only real upstream ids (see wireResponseIds).
        threadTailId() {
            return wireResponseIds.length > 0 ? wireResponseIds[wireResponseIds.length - 1] : undefined;
        },
        threadResponseIds() {
            return [...wireResponseIds];
        },
        hasUnanswerableWireCalls() {
            return unanswerableWireCalls;
        },
    };
}
