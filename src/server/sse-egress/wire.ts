// Interactions API wire types (Google `learning/genai/api/interactions/proto`).
// Field numbers and enums are taken from the FileDescriptorProbes embedded in
// the agy 1.5.25 binary (see interactions-api-spec.md) cross-checked against
// the public Google docs. Owner ruling 2026-12-07: **Interactions only** —
// the cloudcode/CCPA path is out of scope for the SSE egress plane.
//
// bili MINTS NOTHING here (owner ruling 2026-12-07): `interaction_id` is the
// ORIGINAL CLIENT's proposal; bili passes it through byte-exact and records
// the client's id chain into the op log. The server's own ids (when it mints)
// are treated as opaque evidence, never as an identity bili invents.

/** genai.Interaction.Status (proto enum). */
export const InteractionStatus = {
    UNSPECIFIED: 0,
    IN_PROGRESS: 2,
    COMPLETED: 3,
    FAILED: 4,
    CANCELLED: 10,
    REQUIRES_ACTION: 5,
    INCOMPLETE: 11,
    BUDGET_EXCEEDED: 12,
    IDLE: 14,
    REQUIRES_CONTINUATION: 17,
} as const;
export type InteractionStatus = (typeof InteractionStatus)[keyof typeof InteractionStatus];

export const STATUS_NAMES: Record<number, string> = {
    0: "unspecified",
    2: "in_progress",
    3: "completed",
    4: "failed",
    5: "requires_action",
    10: "cancelled",
    11: "incomplete",
    12: "budget_exceeded",
    14: "idle",
    17: "requires_continuation",
};

/** A reference to a prior interaction, used for forking server state at a step
 *  boundary (Interaction.forked_interaction = 29). This is the reforge
 *  primitive: when bili folds, it forks a NEW interaction whose initial_steps
 *  carry the compressed history instead of mutating a live server-side chain. */
export interface InteractionReference {
    interaction_id: string;
    step_filter?: { max_step_index?: number };
}

/** genai.Step — the per-step union. bili only needs to recognize the shapes it
 *  must carry losslessly through the op log; unknown steps ride as `raw`. */
export interface InteractionStep {
    /** Discriminant mirroring the genai.Step `type` oneof (field numbers from
     *  steps.proto): user_input=1, model_output=2, tool_call=4, tool_result=5,
     *  thought=3, compaction=11, harness_message=29. */
    type: string;
    /** tool_call: the server/client-minted call id (8-char random). */
    id?: string;
    /** tool_call / tool_result / thought / compaction: the cryptographic
     *  signature bytes binding the step to the model turn. Rewriting a signed
     *  step invalidates it, so bili carries these byte-exact. */
    signature?: string;
    /** tool_result: references the tool_call this answers. */
    call_id?: string;
    /** tool_result: the result payload / error. */
    response?: unknown;
    error?: unknown;
    /** The step's content (user_input text / model_output / thought summary). */
    content?: unknown;
    /** Raw step passthrough for shapes bili does not model. */
    raw?: unknown;
}

/** Client → bili (or → upstream) interaction-creation request. `interaction_id`
 *  is the CLIENT's proposal — bili does not mint or overwrite it. */
export interface CreateInteractionRequest {
    /** Client-proposed interaction id. Opaque; bili passes it through. */
    interaction_id?: string;
    /** Chain to a prior interaction (history-only; tools/system/generation_config
     *  are interaction-scoped and resent every turn). */
    previous_interaction_id?: string;
    /** Reforge primitive (docs/sse-egressplane.md §3.1): fork a PRIOR interaction's
     *  server state at a step boundary into a fresh interaction, instead of mutating
     *  the live chain. Paired with `initial_steps` carrying the folded prefix. The
     *  exact combine-with-initial_steps semantics are a flagged runtime uncertainty
     *  (§5.2); the mock models "seed from the fork source". */
    forked_interaction?: InteractionReference;
    /** Server-stateful (default true) vs stateless full-resend. */
    store?: boolean;
    background?: boolean;
    /** Stateless-mode full history (initial_steps=27 / inputs=6 / step_list=53);
     *  incompatible with background=true and previous_interaction_id. */
    initial_steps?: InteractionStep[];
    inputs?: unknown[];
    step_list?: InteractionStep[];
    /** Interaction-scoped config resent every turn. */
    system_instruction?: unknown;
    tools?: unknown[];
    generation_config?: unknown;
    [key: string]: unknown;
}

/** SSE event names on the wire (sse_events.proto, new naming). Legacy aliases
 *  (interaction.start → created, content.* → step.*) are normalized on parse. */
export const StreamEventName = {
    INTERACTION_CREATED: "interaction.created",
    INTERACTION_COMPLETED: "interaction.completed",
    STATUS_UPDATE: "interaction.status_update",
    STEP_START: "step.start",
    STEP_DELTA: "step.delta",
    STEP_STOP: "step.stop",
    CONTENT_START: "content.start",
    CONTENT_DELTA: "content.delta",
    CONTENT_STOP: "content.stop",
    ERROR: "error",
} as const;

/** A parsed SSE event from the upstream Interactions stream. */
export interface StreamEvent {
    event: string;
    /** SSE `id:` — the per-event sequence id (Last-Event-ID resume anchor). */
    id?: string;
    /** interaction.status_update payload. */
    interaction_id?: string;
    status?: InteractionStatus;
    /** Opaque, bound to the upstream interaction; passed byte-exact. */
    continuation_token?: string;
    /** step.start / step.delta / step.stop index. */
    index?: number;
    step?: InteractionStep;
    delta?: unknown;
    usage?: unknown;
    error?: unknown;
    raw?: unknown;
}

/** True when `parsed` looks like an Interactions creation request (REST body or
 *  the `interaction` key of a bidi client-event batch). Detection only — the
 *  caller decides what to do with it. */
export function isInteractionsRequest(parsed: unknown): boolean {
    if (typeof parsed !== "object" || parsed === null) return false;
    const obj = parsed as Record<string, unknown>;
    // REST body: a steps/inputs payload or an explicit interaction create.
    if (obj["previous_interaction_id"] !== undefined || obj["initial_steps"] !== undefined
        || obj["step_list"] !== undefined || obj["interaction_id"] !== undefined) {
        return true;
    }
    // Bidi client-event batch wrapper.
    const inner = obj["interaction"];
    if (typeof inner === "object" && inner !== null) {
        const t = (inner as Record<string, unknown>)["type"];
        return t === "create" || t === "continue";
    }
    return false;
}

/** Normalize a legacy SSE event name to the new one (sse_events.proto renamed
 *  interaction.start→created and content.*→step.*). */
export function normalizeEventName(name: string): string {
    switch (name) {
        case "interaction.start": return StreamEventName.INTERACTION_CREATED;
        case "interaction.complete": return StreamEventName.INTERACTION_COMPLETED;
        case "content.start": return StreamEventName.CONTENT_START;
        case "content.delta": return StreamEventName.CONTENT_DELTA;
        case "content.stop": return StreamEventName.CONTENT_STOP;
        default: return name;
    }
}