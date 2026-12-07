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
// LIMITATION (follow-up, needs a kernel change): BiliMessage has no
// Interactions sidecar, so the signed-step bytes (signature) and unknown step
// shapes are NOT preserved losslessly through the core. The reforge path that
// replays signed steps byte-exact therefore cannot ride this bridge yet.

import {
    ClusterCounter,
    deriveCanonicalMessageId,
    type BiliMessage,
} from "acp-kernel/wire";
import type { CreateInteractionRequest, InteractionStep } from "./wire.js";

export interface InteractionsCore {
    msgs: BiliMessage[];
    systemText: string;
}

/** Extract a text rendering from an Interactions step `content` (unknown).
 *  Tolerates the shapes the wire carries: a bare string, a list of parts, or a
 *  single part object with a `text` field. Anything else degrades to "" rather
 *  than throwing — a malformed step must not brick the turn. */
function contentText(content: unknown): string {
    if (typeof content === "string") return content;
    if (content == null) return "";
    if (Array.isArray(content)) {
        return content.map(contentText).filter((t) => t.length > 0).join("\n");
    }
    if (typeof content === "object") {
        const obj = content as Record<string, unknown>;
        if (typeof obj["text"] === "string") return obj["text"];
    }
    return "";
}

/** Best-effort tool name for a tool_call step (the wire does not pin the shape;
 *  tolerate a `{name}` object or a string). */
function toolNameOf(step: InteractionStep): string | undefined {
    const content = step.content;
    if (typeof content === "object" && content !== null) {
        const obj = content as Record<string, unknown>;
        if (typeof obj["name"] === "string") return obj["name"];
    }
    return undefined;
}

/** Convert an Interactions creation request into the kernel's core view. */
export function interactionsToCore(request: CreateInteractionRequest): InteractionsCore {
    const msgs: BiliMessage[] = [];
    const clusters = new ClusterCounter();
    const systemText = contentText(request.system_instruction);
    const steps = request.initial_steps ?? request.step_list ?? [];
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
    switch (step.type) {
        case "user_input": {
            const text = contentText(step.content);
            const base = deriveCanonicalMessageId("user", "text", text);
            return { id: clusters.next(base), role: "user", contentType: "text", text };
        }
        case "model_output": {
            const text = contentText(step.content);
            const base = deriveCanonicalMessageId("assistant", "text", text);
            return { id: clusters.next(base), role: "assistant", contentType: "text", text };
        }
        case "thought": {
            const text = contentText(step.content);
            const base = deriveCanonicalMessageId("assistant", "reasoning", text);
            return { id: clusters.next(base), role: "assistant", contentType: "reasoning", text };
        }
        case "tool_call": {
            const callId = step.id ?? "";
            const text = contentText(step.content);
            const name = toolNameOf(step);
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
            const callId = step.call_id ?? "";
            const text = contentText(step.response);
            const name = toolNames.get(callId);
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
 *  the caller's (client-proposed) ids — bili never mints them. */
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