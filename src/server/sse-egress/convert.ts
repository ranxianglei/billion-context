// Interactions ↔ core conversion bridges for the SSE-egress lane.
//
// The kernel sees a protocol-agnostic core (BiliMessage[]). The Interactions
// lane needs two bridges:
//   - interactionsToCore: the client's Interactions request (steps) → core,
//     so the kernel can compress it.
//   - coreToInteractions: the (possibly compressed) core → an Interactions
//     CreateInteractionRequest, so the outbound adapter can drive the upstream.
//
// bili MINTS NO IDENTITY (owner ruling 2026-12-07): message ids are
// content-derived via the SAME canonical scheme every other codec uses
// (deriveCanonicalMessageId + ClusterCounter), never invented. The client's
// interaction_id chain is carried through untouched by the adapters.
//
// WIRE SHAPES (agreed 2026-12-08 after a protocol audit against the agy 1.5.25
// binary's embedded FileDescriptorProtos + the public Google Interactions docs +
// the glaforge SDK): a genai.Step is a pure proto `oneof type`, so proto-JSON
// serializes the chosen member MEMBER-AS-KEY — `{ tool_call: { id, function_call:
// { name, arguments } } }` — with NO scalar `type` field. Earlier bili builds
// (and our mock) used a flat `{ type: "tool_call", content, response }` tag.
// stepKind/resolveStep below accept BOTH, so the lane reads the real wire and
// stays backward-compatible. Tool name/arguments live under
// `function_call{name,arguments}` (proto) or `content{name,text}` (flat); the
// tool result under `function_result{name,is_error,result}` (proto) or `response`
// (flat). `initial_steps` may be the bare step array (flat) or the
// `InitialSteps{steps:[...]}` wrapper (proto, steps.proto InitialSteps.steps=1).
//
// LIMITATION (follow-up, needs a kernel change): BiliMessage has no
// Interactions sidecar, so the signed-step bytes (signature) and unknown step
// shapes are NOT preserved losslessly through the core. The reforge path that
// replays signed steps byte-exact therefore cannot ride this bridge yet. The
// OUTBOUND side (coreToStep) still emits the flat shape; emitting proto-JSON
// (with signatures) for reforge is part of that same follow-up.

import {
    ClusterCounter,
    deriveCanonicalMessageId,
    type BiliMessage,
} from "acp-kernel/wire";
import type { CreateInteractionRequest, InteractionStep } from "./wire.js";

interface InteractionsCore {
    msgs: BiliMessage[];
    systemText: string;
}

/** Extract a text rendering from an Interactions step `content` (unknown).
 *  Tolerates every shape the wire carries — a bare string, a list of parts, a
 *  part object with a `text` field, or the proto-JSON wrappers (UserInputStep's
 *  `content_string` / `content_list`, ContentList's `contents`, ModelOutputStep /
 *  SystemInputStep / ContentStep's `content`, ThoughtStep's `summary`, and a
 *  nested `TextContent{text:{text}}`). Anything else degrades to "" rather than
 *  throwing — a malformed step must not brick the turn. */
function contentText(content: unknown): string {
    if (typeof content === "string") return content;
    if (content == null) return "";
    if (Array.isArray(content)) {
        return content.map(contentText).filter((t) => t.length > 0).join("\n");
    }
    if (typeof content === "object") {
        const obj = content as Record<string, unknown>;
        // Flat part / proto TextContent: { text: string } or { text: { text } }.
        if (typeof obj["text"] === "string") return obj["text"];
        if (obj["text"] !== null && typeof obj["text"] === "object") {
            const t = contentText(obj["text"]);
            if (t.length > 0) return t;
        }
        // UserInputStep: content_string (bare) or content_list { contents: [...] }.
        if (typeof obj["content_string"] === "string") return obj["content_string"];
        if (obj["content_list"] !== undefined) {
            const t = contentText(obj["content_list"]);
            if (t.length > 0) return t;
        }
        // ContentList: { contents: [...] }.
        if (obj["contents"] !== undefined) {
            const t = contentText(obj["contents"]);
            if (t.length > 0) return t;
        }
        // ModelOutputStep / SystemInputStep / ContentStep: { content: ... }.
        if (obj["content"] !== undefined) {
            const t = contentText(obj["content"]);
            if (t.length > 0) return t;
        }
        // ThoughtStep: { summary: [...] }.
        if (obj["summary"] !== undefined) {
            const t = contentText(obj["summary"]);
            if (t.length > 0) return t;
        }
    }
    return "";
}

/** Best-effort tool name for a tool_call step (the wire does not pin the shape;
 *  tolerate a `{name}` object or a string). Reads the FLAT `content.name`; the
 *  proto shape's `function_call.name` is handled separately in stepToCore. */
function toolNameOf(step: InteractionStep): string | undefined {
    const content = step.content;
    if (typeof content === "object" && content !== null) {
        const obj = content as Record<string, unknown>;
        if (typeof obj["name"] === "string") return obj["name"];
    }
    return undefined;
}

function asObj(v: unknown): Record<string, unknown> | null {
    return v !== null && typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : null;
}

function str(v: unknown): string | undefined {
    return typeof v === "string" ? v : undefined;
}

/** Render a structured tool payload (proto `arguments` / `result` is a Struct,
 *  flat is a string) to text for the id seed + display. Deterministic for the
 *  same input, so content-derived ids stay stable. */
function renderPayload(v: unknown): string {
    if (typeof v === "string") return v;
    if (v == null) return "";
    try {
        return JSON.stringify(v);
    } catch {
        return String(v);
    }
}

/** The genai.Step `oneof type` member names we model (steps.proto field numbers:
 *  user_input=1, model_output=2, thought=3, tool_call=4, tool_result=5,
 *  compaction=11, system_input=28, harness_message=29). */
const STEP_KINDS = [
    "user_input", "model_output", "thought", "tool_call", "tool_result",
    "system_input", "compaction", "harness_message",
] as const;

/** Resolve a Step's kind + the object to read its fields from, across BOTH wire
 *  shapes:
 *   - flat (`{ type: "tool_call", ... }`): kind = `type`, payload = the step.
 *   - proto-JSON (`{ tool_call: { ... } }`): kind = the member key present,
 *     payload = that member's object.
 *  Returns kind "unknown" for shapes bili does not model (they are dropped). */
function resolveStep(step: InteractionStep): { kind: string; payload: Record<string, unknown> } {
    const rec = step as Record<string, unknown>;
    // Flat shape: an explicit `type` string tag.
    if (typeof rec["type"] === "string") return { kind: rec["type"], payload: rec };
    // Proto-JSON shape: the oneof member is a key carrying the payload object.
    for (const k of STEP_KINDS) {
        const v = rec[k];
        if (v !== undefined) {
            const payload = asObj(v);
            return { kind: k, payload: payload ?? {} };
        }
    }
    return { kind: "unknown", payload: rec };
}

/** Read the step list off a create request across BOTH wire shapes: the bare
 *  array (flat `initial_steps` / `step_list`) or the proto `InitialSteps`
 *  wrapper `{ steps: [...] }` (steps.proto InitialSteps.steps=1). */
function stepsOf(request: CreateInteractionRequest): InteractionStep[] {
    const raw: unknown = request.initial_steps ?? request.step_list;
    if (raw === undefined || raw === null) return [];
    if (Array.isArray(raw)) return raw as InteractionStep[];
    if (typeof raw === "object") {
        const inner = (raw as Record<string, unknown>)["steps"];
        if (Array.isArray(inner)) return inner as InteractionStep[];
    }
    return [];
}

/** The current turn's input steps, on top of the client-side history that
 *  `stepsOf` reads. A genai.Step list reaches the server three ways:
 *   - Connect `inputs` (events.proto field 6, repeated Step) — the NEW input
 *     steps for this turn;
 *   - REST `input` — a bare string (the simple create the docs show), a list of
 *     steps (`InteractionsInput.ofSteps`), or a content object;
 *   - (the history lives in `initial_steps` / `step_list`, handled by `stepsOf`).
 *  A server-state (default) request chains via `previous_interaction_id` and
 *  sends only `inputs`, so without this the kernel would never see the new user
 *  message — the single most common shape after the first turn. */
function currentStepsOf(request: CreateInteractionRequest): InteractionStep[] {
    const out: InteractionStep[] = [];
    if (Array.isArray(request.inputs)) out.push(...(request.inputs as InteractionStep[]));
    const input = request["input"];
    if (typeof input === "string") {
        out.push({ type: "user_input", text: input });
    } else if (Array.isArray(input)) {
        out.push(...(input as InteractionStep[]));
    } else if (input !== null && typeof input === "object") {
        const rec = input as Record<string, unknown>;
        const inner = rec["steps"];
        if (Array.isArray(inner)) out.push(...(inner as InteractionStep[]));
        else {
            const text = contentText(input);
            if (text.length > 0) out.push({ type: "user_input", text });
        }
    }
    return out;
}

/** Convert an Interactions creation request into the kernel's core view. */
export function interactionsToCore(request: CreateInteractionRequest): InteractionsCore {
    const msgs: BiliMessage[] = [];
    const clusters = new ClusterCounter();
    const systemText = contentText(request.system_instruction);
    // Client-side history first, then this turn's new input (history ++ current).
    const steps = [...stepsOf(request), ...currentStepsOf(request)];
    // Backfill toolName onto tool_result steps from their paired tool_call —
    // kernel guards are name-based. Not part of the identity seed.
    const toolNames = new Map<string, string>();
    for (const step of steps) {
        const mapped = stepToCore(step, clusters, toolNames);
        if (mapped) msgs.push(mapped);
    }
    return { msgs, systemText };
}

function stepToCore(
    step: InteractionStep,
    clusters: ClusterCounter,
    toolNames: Map<string, string>,
): BiliMessage | null {
    const { kind, payload } = resolveStep(step);
    switch (kind) {
        case "user_input": {
            const text = contentText(payload);
            const base = deriveCanonicalMessageId("user", "text", text);
            return { id: clusters.next(base), role: "user", contentType: "text", text };
        }
        case "model_output": {
            const text = contentText(payload);
            const base = deriveCanonicalMessageId("assistant", "text", text);
            return { id: clusters.next(base), role: "assistant", contentType: "text", text };
        }
        case "thought": {
            const text = contentText(payload);
            const base = deriveCanonicalMessageId("assistant", "reasoning", text);
            return { id: clusters.next(base), role: "assistant", contentType: "reasoning", text };
        }
        case "system_input": {
            // genai Step.system_input (28) [SystemInputStep{content, added_tools,
            // removed_tools}]: a mid-conversation system-instruction change. The
            // kernel core supports role:"system" (MessageRole), so map it to a
            // system text message rather than dropping it (protocol audit E).
            const text = contentText(payload);
            const base = deriveCanonicalMessageId("system", "text", text);
            return { id: clusters.next(base), role: "system", contentType: "text", text };
        }
        case "tool_call": {
            // Proto: payload = { id, signature, function_call:{ name, arguments } }.
            // Flat:  payload = the step = { type, id, content:{ name, text } }.
            const fc = asObj(payload["function_call"]);
            const callId = str(payload["id"]) ?? "";
            const name = str(fc?.["name"]) ?? toolNameOf(step);
            const text = fc && fc["arguments"] !== undefined
                ? renderPayload(fc["arguments"])
                : contentText(payload["content"]);
            if (name) toolNames.set(callId, name);
            const base = deriveCanonicalMessageId("assistant", "tool-call", text, { toolName: name });
            return {
                id: clusters.next(base),
                role: "assistant",
                contentType: "tool-call",
                ...(name ? { toolName: name } : {}),
                toolCallId: callId,
                text,
            };
        }
        case "tool_result": {
            // Proto: payload = { call_id, signature, function_result:{ name, is_error, result } }.
            // Flat:  payload = the step = { type, call_id, response }.
            const fr = asObj(payload["function_result"]);
            const callId = str(payload["call_id"]) ?? "";
            const text = fr && fr["result"] !== undefined
                ? renderPayload(fr["result"])
                : contentText(payload["response"]);
            const name = str(fr?.["name"]) ?? toolNames.get(callId);
            const base = deriveCanonicalMessageId("tool", "tool-result", text, { toolName: name });
            return {
                id: clusters.next(base),
                role: "tool",
                contentType: "tool-result",
                toolCallId: callId,
                text,
                ...(name ? { toolName: name } : {}),
            };
        }
        default:
            // compaction / harness_message / unknown shapes: not modelled yet.
            return null;
    }
}

/** Convert a core view back into an Interactions creation request. Used for the
 *  reforge/fork path: the (possibly compressed) core becomes the new
 *  interaction's initial_steps. `interactionId` / `previousInteractionId` are
 *  the caller's (client-proposed) ids — bili never mints them.
 *
 *  Emits the FLAT step shape (see the file-header LIMITATION): signatures and
 *  proto-JSON nesting are a kernel-side follow-up before this rides reforge. */
export function coreToInteractions(
    msgs: readonly BiliMessage[],
    opts?: { interactionId?: string; previousInteractionId?: string },
): CreateInteractionRequest {
    const steps: InteractionStep[] = [];
    for (const m of msgs) {
        const step = coreToStep(m);
        if (step) steps.push(step);
    }
    const req: CreateInteractionRequest = { initial_steps: steps };
    if (opts?.interactionId) req.interaction_id = opts.interactionId;
    if (opts?.previousInteractionId) req.previous_interaction_id = opts.previousInteractionId;
    return req;
}

function coreToStep(m: BiliMessage): InteractionStep | null {
    switch (m.contentType) {
        case "text":
            if (m.role === "user") return { type: "user_input", content: m.text ?? "" };
            if (m.role === "assistant") return { type: "model_output", content: m.text ?? "" };
            if (m.role === "system") return { type: "system_input", content: m.text ?? "" };
            return null;
        case "reasoning":
            return { type: "thought", content: m.text ?? "" };
        case "tool-call":
            return { type: "tool_call", id: m.toolCallId ?? "", content: m.text ?? "" };
        case "tool-result":
            return { type: "tool_result", call_id: m.toolCallId ?? "", response: m.text ?? "" };
        default:
            return null;
    }
}