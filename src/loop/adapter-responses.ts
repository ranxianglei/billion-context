import type { CoreMessage } from "acp-kernel";
import { injectResponsesDeveloperMessage, type ResponseInputItem, type ResponsesProjection } from "acp-kernel/wire";
import { keepResponseId as knobKeepResponseId } from "../knobs.js";
import { coreToResponsesWithToolImages as coreToResponses, patchResponsesInputWithToolImages as patchResponsesInput, mergeAdjacentConfigurationUpdates } from "../responses-tool-output.js";
import { buildVisibilityMarker } from "./core.js";
import { hoistTrappedToolItems } from "../tool-pair-order.js";
import { joinResponsesSystemSections } from "../responses-system-sections.js";
import { hashId, strippedResponseIdWarning } from "../util.js";
import { composeStreamFilters, createBiliArtifactFilter, createIdentityStreamFilter, createMarkerLineFilter, createTagEchoFilterGated, tagEchoStripArmed, stripResponsesText, containsBiliInternalText, containsMarkerLineText, containsRenderTagText, containsToolCallEmissionText, ACP_NAME_ALT, type TagEchoFilter } from "./tag-echo-filter.js";
import { degenerateTurnWarning } from "../degenerate-turn.js";
import { log as loggerLog } from "../logger.js";
import { createSseFramer, sseEventData } from "../sse-util.js";
import { prependResponsesTextTag, shiftResponsesCitation } from "../server/acp-tag-wire.js";
import { extractResponsesTextTriggers, PROXY_TOOL_NAMES } from "../compress-tool.js";
import type { BiliMessage } from "acp-kernel/wire";
import type {
    CompressLoopAdapter,
    EmitCompletionOpts,
    ParsedStreamEvent,
    ToolCallEmit,
} from "./core.js";

interface FunctionCallBuffer {
    itemId: string;
    callId: string;
    name: string;
    arguments: string;
    // #6056: positional identity of the item within this response. Copilot
    // rotates function_call item ids across lifecycle events (added vs done);
    // output_index stays stable, so it is the fallback correlation key.
    outputIndex?: number;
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

interface MappedItem {
    id: string;
    index: number;
}

function rewriteItemEvent(type: string, obj: Record<string, unknown>, mapped: MappedItem): Buffer {
    const item = { ...((obj.item as Record<string, unknown>) ?? {}), id: mapped.id };
    return Buffer.from(`event: ${type}\ndata: ${JSON.stringify({ ...obj, output_index: mapped.index, item })}\n\n`, "utf8");
}

function rewriteRefEvent(type: string, obj: Record<string, unknown>, mapped: MappedItem): Buffer {
    return Buffer.from(`event: ${type}\ndata: ${JSON.stringify({ ...obj, item_id: mapped.id, output_index: mapped.index })}\n\n`, "utf8");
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

async function* iterSseEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const framer = createSseFramer();
    try {
        while (true) {
            let done: boolean;
            let value: Uint8Array | undefined;
            try {
                ({ done, value } = await reader.read());
            } catch {
                break;
            }
            if (done) break;
            for (const raw of framer.push(decoder.decode(value, { stream: true }))) {
                if (raw.trim().length > 0) yield raw;
            }
        }
        for (const raw of framer.finish()) {
            if (raw.trim().length > 0) yield raw;
        }
    } finally {
        reader.releaseLock();
    }
}

function extractEventType(rawEvent: string): string | null {
    for (const l of rawEvent.split("\n")) {
        if (l.startsWith("event:")) return l.slice(6).trim();
    }
    return null;
}

function extractDataLine(rawEvent: string): string | null {
    const parts: string[] = [];
    for (const l of rawEvent.split("\n")) {
        if (l.startsWith("data:")) {
            let v = l.slice(5);
            if (v.startsWith(" ")) v = v.slice(1);
            parts.push(v);
        }
    }
    return parts.length ? parts.join("\n") : null;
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
    let responseObj: Record<string, unknown> | null = null;
    let citedText: { tag: string; itemId: unknown; outputIndex: number; contentIndex: number } | undefined;
    let terminalRaw: Buffer | null = null;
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
            const pending = new Map<string, FunctionCallBuffer>();
            // #10024: proxy calls withheld from the client's item stream are still
            // listed in the terminal frame's response.output verbatim — that echo
            // surfaces bili's own call to the client (KDD #7). Collect every
            // withheld proxy identity so terminal frames drop exactly those items.
            const withheldProxyIds = new Set<string>();
            const withholdProxyCall = (itemId: unknown, callId: unknown): void => {
                if (typeof itemId === "string" && itemId.length > 0) withheldProxyIds.add(itemId);
                if (typeof callId === "string" && callId.length > 0) withheldProxyIds.add(callId);
            };
            const isWithheldProxyItem = (item: unknown): boolean => {
                if (typeof item !== "object" || item === null) return false;
                const rec = item as Record<string, unknown>;
                if (typeof rec.id === "string" && rec.id.length > 0 && withheldProxyIds.has(rec.id)) return true;
                if (typeof rec.call_id === "string" && rec.call_id.length > 0 && withheldProxyIds.has(rec.call_id)) return true;
                return rec.type === "function_call"
                    && typeof rec.name === "string"
                    && (PROXY_TOOL_NAMES.has(rec.name) || rec.name === absorbName);
            };
            const dropWithheldProxyItems = (resp: Record<string, unknown> | null): Record<string, unknown> | null => {
                if (!resp || !Array.isArray(resp.output)) return resp;
                const kept = resp.output.filter((item) => !isWithheldProxyItem(item));
                return kept.length === resp.output.length ? resp : { ...resp, output: kept };
            };
            const filterTerminalFrame = (frameType: string, frameObj: Record<string, unknown>, raw: Buffer): Buffer => {
                const resp = frameObj.response as Record<string, unknown> | undefined;
                if (!resp || !Array.isArray(resp.output) || !resp.output.some(isWithheldProxyItem)) return raw;
                return rebuildResponsesEvent(frameType, {
                    ...frameObj,
                    response: { ...resp, output: resp.output.filter((item) => !isWithheldProxyItem(item)) },
                });
            };
            // #6056: resolve a buffered ACP function_call by its event identifiers.
            // The primary key is the item id, but Copilot rotates function_call item
            // ids across lifecycle events (added vs done) while call_id and
            // output_index stay stable — a direct id lookup misses and the proxy-owned
            // ACP call would leak into the client's native dispatcher. Fall back to
            // those stable keys before giving up. `pending` holds only concurrent
            // in-flight ACP calls, so a linear scan is cheap.
            const resolvePending = (itemId: string, callId?: string, outputIndex?: number): FunctionCallBuffer | undefined => {
                if (itemId) {
                    const direct = pending.get(itemId);
                    if (direct) return direct;
                }
                for (const buf of pending.values()) {
                    if (outputIndex !== undefined && buf.outputIndex === outputIndex) return buf;
                    if (callId && buf.callId && buf.callId === callId) return buf;
                }
                return undefined;
            };
            // #1501 option C: nameless function_call items fall into raw replay
            // below — their bytes reach the client untouched (#1039). Track them
            // so the round-end settle can emit one diag warn (#1484 class); the
            // observed rate settles the drop-vs-keep policy without surgery.
            const namelessFc = new Map<string, { callId: string; argsLen: number; frags: number }>();
            const settleNamelessDiag = function* (): Generator<ParsedStreamEvent> {
                if (namelessFc.size === 0) return;
                const parts = [...namelessFc.entries()].map(([itemId, fc]) => `item=${itemId || "-"}${fc.callId ? ` id=${fc.callId}` : ""} argsLen=${fc.argsLen} frags=${fc.frags}`);
                yield { kind: "diag", level: "warn", message: `[acp-responses] round ${round}: ${parts.length} nameless function_call(s) forwarded verbatim: ${parts.join(" | ")} (#1501 observe-only)` } as ParsedStreamEvent;
                namelessFc.clear();
            };
            const remapped = new Map<string, MappedItem>();
            // #206: render-tag echo filter — deltas stream through the filter;
            // full-text events (.done / output_item.done / completed response)
            // are stripped wholesale via stripResponsesText. #1881: reasoning
            // summaries stream through their own per-summary filters — the old
            // generic raw passthrough leaked model-emitted tags on this wire.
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
            // Unified ACP invariant: reasoning summaries are the thinking channel —
            // identity filters, byte-verbatim (never rewritten; matches the
            // openai adapter's reasoning_filter and #1960/KDD#10).
            const reasoningFilters = new Map<string, { filter: TagEchoFilter; ref: { itemId: string; outputIndex: number; summaryIndex: number } }>();
            let lastTextRef: { itemId: string; outputIndex: number; contentIndex: unknown } | null = null;
            const flushFilter = function* (): Generator<ParsedStreamEvent> {
                const tail = tagFilter.flush();
                if (tail.length > 0) {
                    const raw = lastTextRef
                        ? rebuildResponsesEvent("response.output_text.delta", { type: "response.output_text.delta", item_id: lastTextRef.itemId, output_index: lastTextRef.outputIndex, content_index: lastTextRef.contentIndex, delta: tail })
                        : undefined;
                    yield { kind: "text", delta: tail, ...(raw ? { raw } : {}) } as ParsedStreamEvent;
                }
                for (const entry of reasoningFilters.values()) {
                    const rtail = entry.filter.flush();
                    if (rtail.length > 0) {
                        yield {
                            kind: "meta",
                            chunk: rebuildResponsesEvent("response.reasoning_summary_text.delta", {
                                type: "response.reasoning_summary_text.delta",
                                item_id: entry.ref.itemId,
                                output_index: entry.ref.outputIndex,
                                summary_index: entry.ref.summaryIndex,
                                delta: rtail,
                            }),
                            firstRoundOnly: true,
                        } as ParsedStreamEvent;
                    }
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
            for await (const eventStr of iterSseEvents(upstream)) {
                const explicitType = extractEventType(eventStr);
                const dataLine = extractDataLine(eventStr);
                if (!dataLine) continue;
                let obj: Record<string, unknown>;
                try {
                    obj = JSON.parse(dataLine);
                } catch {
                    continue;
                }
                // #549: `event:` is optional per the WHATWG SSE spec (defaults to
                // "message"); many OpenAI-compatible gateways emit pure data: frames.
                // Responses payloads carry a `type` equal to the event name — fall
                // back to it when no event: line is present (explicit line still wins).
                const type = explicitType ?? (typeof obj.type === "string" ? obj.type : null);
                if (!type) continue;
                if (type.startsWith("response.reasoning")) sawReasoning = true;
                const rawBuf = Buffer.from(eventStr + "\n\n", "utf8");
                if (round === 1 && typeof obj.output_index === "number") {
                    outputIndex = Math.max(outputIndex, obj.output_index + 1);
                }

                if (type === "response.created" || type === "response.in_progress") {
                    if (type === "response.created") {
                        const resp = obj.response as Record<string, unknown> | undefined;
                        if (resp && typeof resp.id === "string") {
                            createdRespId = resp.id;
                            wireResponseIds.push(resp.id);
                        }
                        if (round === 1) createdForwarded = true;
                    }
                    yield { kind: "meta", chunk: rawBuf, firstRoundOnly: true } as ParsedStreamEvent;
                } else if (type === "response.output_item.added") {
                    const item = obj.item as Record<string, unknown> | undefined;
                    if (item?.type === "function_call") {
                        const fcName = typeof item.name === "string" ? item.name : "";
                        // absorb is deliberately outside PROXY_TOOL_NAMES (kernel ACP_TOOL_NAMES);
                        // without absorbName it would be raw-replayed as a real call and never executed.
                        if (PROXY_TOOL_NAMES.has(fcName) || fcName === absorbName) {
                            const itemId = typeof item.id === "string" ? item.id : "";
                            const callId = typeof item.call_id === "string" ? item.call_id : "";
                            withholdProxyCall(itemId, callId);
                            pending.set(itemId, {
                                itemId,
                                callId,
                                name: fcName,
                                arguments: "",
                                outputIndex: typeof obj.output_index === "number" ? obj.output_index : undefined,
                            });
                        } else {
                            if (fcName.length === 0) {
                                namelessFc.set(typeof item.id === "string" ? item.id : "", { callId: typeof item.call_id === "string" ? item.call_id : "", argsLen: 0, frags: 1 });
                            }
                            yield { kind: "meta", chunk: rawBuf, firstRoundOnly: false } as ParsedStreamEvent;
                        }
                    } else if (item?.type === "custom_tool_call") {
                        yield { kind: "meta", chunk: rawBuf, firstRoundOnly: false } as ParsedStreamEvent;
                    } else if (item?.type === "message" && round > 1 && !suppressTextLifecycle) {
                        const origId = typeof item.id === "string" ? item.id : "";
                        const mapped = { id: `${PROXY_MESSAGE_ID_PREFIX}${round}-${hashId(origId || String(outputIndex))}`, index: outputIndex++ };
                        if (origId) remapped.set(origId, mapped);
                        yield { kind: "meta", chunk: rewriteItemEvent(type, obj, mapped), firstRoundOnly: false } as ParsedStreamEvent;
                    } else if (item?.type !== "message" || !suppressTextLifecycle) {
                        // #1881: reasoning items carry whole-text summaries in
                        // this fallthrough — strip on detection like the message
                        // branches above (stripResponsesText never touches tool
                        // argument fields).
                        // #9484: shape machine gated — disarmed ⇒ exact-grammar
                        // channels only (marker lines / bili artifacts), streaming parity.
                        const stripArmed = tagEchoStripArmed();
                        const chunk = ((stripArmed && (containsRenderTagText(eventStr) || containsMarkerLineText(eventStr) || containsBiliInternalText(eventStr) || (absorbArmedLocal && containsToolCallEmissionText(eventStr)))) || (!stripArmed && (containsMarkerLineText(eventStr) || containsBiliInternalText(eventStr)))) ? rebuildResponsesEvent(type, stripResponsesText(obj, absorbArmedLocal, shippedRequestText, !stripArmed)) : rawBuf;
                        yield { kind: "meta", chunk, firstRoundOnly: true } as ParsedStreamEvent;
                    }
                } else if (
                    type === "response.content_part.added" ||
                    type === "response.content_part.done" ||
                    type === "response.output_text.done"
                ) {
                    const mapped = remapped.get(typeof obj.item_id === "string" ? obj.item_id : "");
                    if (mapped) {
                        yield { kind: "meta", chunk: rewriteRefEvent(type, stripResponsesText(obj, false, undefined, !tagEchoStripArmed()), mapped), firstRoundOnly: false } as ParsedStreamEvent;
                    } else if (!suppressTextLifecycle) {
                        // #9484: shape machine gated — disarmed ⇒ exact-grammar
                        // channels only (marker lines / bili artifacts), streaming parity.
                        const stripArmed = tagEchoStripArmed();
                        const chunk = ((stripArmed && (containsRenderTagText(eventStr) || containsMarkerLineText(eventStr) || containsBiliInternalText(eventStr) || (absorbArmedLocal && containsToolCallEmissionText(eventStr)))) || (!stripArmed && (containsMarkerLineText(eventStr) || containsBiliInternalText(eventStr)))) ? rebuildResponsesEvent(type, stripResponsesText(obj, absorbArmedLocal, shippedRequestText, !stripArmed)) : rawBuf;
                        yield { kind: "meta", chunk, firstRoundOnly: true } as ParsedStreamEvent;
                    }
                } else if (type === "response.output_text.delta") {
                    const delta = typeof obj.delta === "string" ? obj.delta : "";
                    if (delta.length > 0) {
                        const itemId = typeof obj.item_id === "string" ? obj.item_id : "";
                        const outputIndex = typeof obj.output_index === "number" ? obj.output_index : 0;
                        const mapped = remapped.get(itemId);
                        lastTextRef = { itemId: mapped ? mapped.id : itemId, outputIndex: mapped ? mapped.index : outputIndex, contentIndex: obj.content_index };
                        const clean = tagFilter.push(delta);
                        if (clean.length > 0) {
                            if (mapped) {
                                yield { kind: "text", delta: clean, raw: rewriteRefEvent(type, { ...obj, delta: clean }, mapped) } as ParsedStreamEvent;
                            } else if (round === 1) {
                                const raw = clean === delta ? rawBuf : rebuildResponsesEvent(type, { ...obj, delta: clean });
                                yield { kind: "text", delta: clean, raw } as ParsedStreamEvent;
                            } else {
                                yield { kind: "text", delta: clean } as ParsedStreamEvent;
                            }
                        }
                    }
                } else if (type === "response.function_call_arguments.delta") {
                    const itemId = typeof obj.item_id === "string" ? obj.item_id : "";
                    const delta = typeof obj.delta === "string" ? obj.delta : "";
                    // #6056: correlate by item id first, then the stable output_index —
                    // Copilot rotates function_call item ids across lifecycle events, so a
                    // direct lookup misses and the ACP argument bytes would leak to the client.
                    const fc = resolvePending(itemId, undefined, typeof obj.output_index === "number" ? obj.output_index : undefined);
                    if (fc) fc.arguments += delta;
                    else {
                        const nf = namelessFc.get(itemId);
                        if (nf) { nf.argsLen += delta.length; nf.frags++; }
                        yield { kind: "meta", chunk: rawBuf, firstRoundOnly: false } as ParsedStreamEvent;
                    }
                } else if (type === "response.function_call_arguments.done") {
                    const itemId = typeof obj.item_id === "string" ? obj.item_id : "";
                    const args = typeof obj.arguments === "string" ? obj.arguments : "";
                    const fc = resolvePending(itemId, undefined, typeof obj.output_index === "number" ? obj.output_index : undefined);
                    if (fc && args) fc.arguments = args;
                    else {
                        const nf = namelessFc.get(itemId);
                        if (nf && args) { nf.argsLen = args.length; nf.frags++; }
                        yield { kind: "meta", chunk: rawBuf, firstRoundOnly: false } as ParsedStreamEvent;
                    }
                } else if (type === "response.custom_tool_call_input.delta" || type === "response.custom_tool_call_input.done") {
                    // #1864: forward every round like the function_call_arguments siblings (the catch-all drops them in re-request rounds).
                    yield { kind: "meta", chunk: rawBuf, firstRoundOnly: false } as ParsedStreamEvent;
                } else if (type === "response.output_item.done") {
                    const item = obj.item as Record<string, unknown> | undefined;
                    if (item?.type === "function_call") {
                        const itemId = typeof item.id === "string" ? item.id : "";
                        const doneName = typeof item.name === "string" ? item.name : "";
                        const doneCallId = typeof item.call_id === "string" ? item.call_id : "";
                        // #6056: resolve by item id first, then the stable call_id /
                        // output_index — Copilot rotates function_call item ids across
                        // lifecycle events, so a direct lookup misses and the proxy-owned
                        // ACP call would leak into the client's native dispatcher (the
                        // reported "Tool ... not found").
                        const fc = resolvePending(itemId, doneCallId || undefined, typeof obj.output_index === "number" ? obj.output_index : undefined);
                        if (fc) {
                            withholdProxyCall(fc.itemId, fc.callId);
                            withholdProxyCall(itemId, doneCallId);
                            if (typeof item.arguments === "string" && item.arguments) fc.arguments = item.arguments;
                            // Delete by the BUFFERED id, not the done event's (possibly rotated) id.
                            pending.delete(fc.itemId);
                            toolCallsEmitted++;
                            // #1039 invariant: arguments are user intent, verbatim — see tag-echo-filter.ts header.
                            yield {
                                kind: "tool_call",
                                name: fc.name,
                                callId: fc.callId,
                                arguments: fc.arguments,
                            } as ParsedStreamEvent;
                        } else if (doneName.length > 0 && (PROXY_TOOL_NAMES.has(doneName) || doneName === absorbName)) {
                            // #6056 safety net: an ACP-named call that was never buffered
                            // (nameless or otherwise uncorrelatable added event). It is bili's
                            // own surface — intercept it server-side and NEVER forward the raw
                            // done to the client dispatcher. Consistent with the tracking
                            // decision at added time, so no legitimate native tool is caught.
                            withholdProxyCall(itemId, doneCallId);
                            toolCallsEmitted++;
                            yield {
                                kind: "tool_call",
                                name: doneName,
                                callId: doneCallId,
                                arguments: typeof item.arguments === "string" ? item.arguments : "",
                            } as ParsedStreamEvent;
                        } else {
                            if (doneName.length === 0) {
                                const nf = namelessFc.get(itemId) ?? { callId: "", argsLen: 0, frags: 0 };
                                nf.callId = doneCallId || nf.callId;
                                if (typeof item.arguments === "string") nf.argsLen = item.arguments.length;
                                nf.frags++;
                                namelessFc.set(itemId, nf);
                            }
                            yield { kind: "meta", chunk: rawBuf, firstRoundOnly: false } as ParsedStreamEvent;
                            toolCallsEmitted++;
                            yield {
                                kind: "tool_call",
                                name: doneName,
                                callId: doneCallId,
                                arguments: typeof item.arguments === "string" ? item.arguments : "",
                                passthrough: true,
                            } as ParsedStreamEvent;
                        }
                    } else if (item?.type === "custom_tool_call") {
                        yield { kind: "meta", chunk: rawBuf, firstRoundOnly: false } as ParsedStreamEvent;
                        // #1862: a completed custom tool call IS executable output — count it
                        // like function_call so the degenerate-retry gate (calls.length === 0)
                        // does not treat a reasoning+custom-tool turn as an empty turn and
                        // re-issue the request (duplicating the action). Passthrough: the wire
                        // bytes already reached the client verbatim above, so the loop must not
                        // re-emit it via emitToolCall. `input` is the custom-tool argument field.
                        toolCallsEmitted++;
                        yield {
                            kind: "tool_call",
                            name: typeof item.name === "string" ? item.name : "",
                            callId: typeof item.call_id === "string" ? item.call_id : "",
                            arguments: typeof item.input === "string" ? item.input : "",
                            passthrough: true,
                        } as ParsedStreamEvent;
                    } else if (item?.type === "message") {
                        const origId = typeof item.id === "string" ? item.id : "";
                        const mapped = remapped.get(origId);
                        if (mapped) {
                            remapped.delete(origId);
                            yield { kind: "meta", chunk: rewriteItemEvent(type, stripResponsesText(obj, false, undefined, !tagEchoStripArmed()), mapped), firstRoundOnly: false } as ParsedStreamEvent;
                        } else if (!suppressTextLifecycle) {
                            // #9484: shape machine gated — disarmed ⇒ exact-grammar
                            // channels only (marker lines / bili artifacts), streaming parity.
                            const stripArmed = tagEchoStripArmed();
                            const chunk = ((stripArmed && (containsRenderTagText(eventStr) || containsMarkerLineText(eventStr) || containsBiliInternalText(eventStr) || (absorbArmedLocal && containsToolCallEmissionText(eventStr)))) || (!stripArmed && (containsMarkerLineText(eventStr) || containsBiliInternalText(eventStr)))) ? rebuildResponsesEvent(type, stripResponsesText(obj, absorbArmedLocal, shippedRequestText, !stripArmed)) : rawBuf;
                            yield { kind: "meta", chunk, firstRoundOnly: true } as ParsedStreamEvent;
                        }
                    } else if (item?.type !== "message" || !suppressTextLifecycle) {
                        // #1881: reasoning items carry whole-text summaries in
                        // this fallthrough — strip on detection like the message
                        // branches above (stripResponsesText never touches tool
                        // argument fields).
                        // #9484: shape machine gated — disarmed ⇒ exact-grammar
                        // channels only (marker lines / bili artifacts), streaming parity.
                        const stripArmed = tagEchoStripArmed();
                        const chunk = ((stripArmed && (containsRenderTagText(eventStr) || containsMarkerLineText(eventStr) || containsBiliInternalText(eventStr) || (absorbArmedLocal && containsToolCallEmissionText(eventStr)))) || (!stripArmed && (containsMarkerLineText(eventStr) || containsBiliInternalText(eventStr)))) ? rebuildResponsesEvent(type, stripResponsesText(obj, absorbArmedLocal, shippedRequestText, !stripArmed)) : rawBuf;
                        yield { kind: "meta", chunk, firstRoundOnly: true } as ParsedStreamEvent;
                    }
                } else if (type === "response.completed") {
                    yield* flushFilter();
                    yield* settleNamelessDiag();
                    // #9484: shape machine gated — disarmed ⇒ exact-grammar channels only.
                    responseObj = dropWithheldProxyItems(stripResponsesText((obj.response as Record<string, unknown>) ?? null, absorbArmedLocal, shippedRequestText, !tagEchoStripArmed()));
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
                } else if (type === "response.incomplete") {
                    yield* flushFilter();
                    yield* settleNamelessDiag();
                    terminalKind = "incomplete";
                    terminalRaw = filterTerminalFrame(type, obj, rawBuf);
                    // #2904: a max-output truncation that left nothing visible is
                    // degenerate too (budget spent on reasoning before any
                    // prose/tool call). The completed branch already warns; the
                    // incomplete one did not — that gap is why #2904's
                    // reasoning-only length turns logged no degenerate signal.
                    const incDetails = (obj.response as Record<string, unknown> | undefined)?.incomplete_details as Record<string, unknown> | undefined;
                    maybeWarnDegenerate(typeof incDetails?.reason === "string" ? incDetails.reason : "incomplete");
                    yield { kind: "done", finishReason: "incomplete" } as ParsedStreamEvent;
                } else if (type === "response.failed" || type === "response.error") {
                    yield* flushFilter();
                    yield* settleNamelessDiag();
                    terminalKind = "failed";
                    terminalRaw = filterTerminalFrame(type, obj, rawBuf);
                    yield { kind: "done", finishReason: "failed" } as ParsedStreamEvent;
                } else if (type.startsWith("response.reasoning")) {
                    // #1881: reasoning prose (summaries) streams through its own
                    // per-summary filter instead of the raw passthrough this
                    // used to fall into. firstRoundOnly keeps multi-round
                    // forwarding semantics unchanged — only the bytes are cleaned.
                    const rsDelta = typeof obj.delta === "string" ? obj.delta : "";
                    if (rsDelta.length > 0) {
                        const key = `${typeof obj.item_id === "string" ? obj.item_id : ""}:${typeof obj.summary_index === "number" ? obj.summary_index : 0}`;
                        let entry = reasoningFilters.get(key);
                        if (!entry) {
                            entry = {
                                filter: createIdentityStreamFilter(),
                                ref: {
                                    itemId: typeof obj.item_id === "string" ? obj.item_id : "",
                                    outputIndex: typeof obj.output_index === "number" ? obj.output_index : 0,
                                    summaryIndex: typeof obj.summary_index === "number" ? obj.summary_index : 0,
                                },
                            };
                            reasoningFilters.set(key, entry);
                        }
                        const clean = entry.filter.push(rsDelta);
                        if (clean.length > 0) {
                            const chunk = clean === rsDelta ? rawBuf : rebuildResponsesEvent(type, { ...obj, delta: clean });
                            yield { kind: "meta", chunk, firstRoundOnly: true } as ParsedStreamEvent;
                        }
                    } else {
                        // Unified ACP invariant: non-delta reasoning-summary
                        // events (.done with whole text) are thinking channel —
                        // byte-verbatim, no strip pass.
                        yield { kind: "meta", chunk: rawBuf, firstRoundOnly: true } as ParsedStreamEvent;
                    }
                } else {
                    yield { kind: "meta", chunk: rawBuf, firstRoundOnly: true } as ParsedStreamEvent;
                }
            }
            if (!terminalKind) {
                yield* settleNamelessDiag();
                yield { kind: "done", finishReason: "failed", truncated: true } as ParsedStreamEvent;
            }
        },

        emitText(delta) {
            return buildMessageItemSequence(proxyMessageItemId(outputIndex), outputIndex++, delta);
        },
        // #9470: the #9036 wire anchor rides the reasoning channel (a folded
        // thinking pane), never a text block — see buildReasoningItemSequence.
        emitReasoning(delta) {
            return buildReasoningItemSequence(proxyReasoningItemId(outputIndex), outputIndex++, delta);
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
            const buf = buildFunctionCallEvents(call, `fc-proxy-${Date.now()}-${outputIndex}`, outputIndex);
            outputIndex += 1;
            return buf;
        },

        emitMarker(toolName, result) {
            return buildMessageItemSequence(
                proxyMessageItemId(outputIndex),
                outputIndex++,
                buildVisibilityMarker(toolName, result),
            );
        },

        emitCompletion(opts?: EmitCompletionOpts) {
            if (terminalRaw && (terminalKind === "failed" || terminalKind === "incomplete")) {
                return terminalRaw;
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
                ? ({ ...responseObj } as Record<string, unknown>)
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
            return extractResponsesTextTriggers(text);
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
    };
}
