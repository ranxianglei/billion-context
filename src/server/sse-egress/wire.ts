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
 *  must carry losslessly through the op log; unknown steps ride as `raw`.
 *
 *  TWO wire shapes exist and convert.ts resolves both (stepKind):
 *   - flat (legacy bili builds + our mock): `{ type: "tool_call", id, content }`.
 *   - proto-JSON (the REAL wire): genai.Step is a pure `oneof type` with no
 *     scalar `type` field, so proto-JSON serializes the chosen member
 *     member-as-key — `{ tool_call: { id, function_call: { name, arguments } } }`.
 *     `type` is therefore OPTIONAL here and the index signature lets bili read
 *     the oneof member payload (`step["function_call"]`, `step["user_input"]`, …)
 *     without a cast at every access. */
export interface InteractionStep {
    /** Discriminant mirroring the genai.Step `type` oneof (field numbers from
     *  steps.proto): user_input=1, model_output=2, thought=3, tool_call=4,
     *  tool_result=5, compaction=11, system_input=28, harness_message=29.
     *  Present only on the FLAT shape; the proto-JSON shape carries the kind as
     *  the member key instead (see the interface note above). */
    type?: string;
    /** tool_call: the server/client-minted call id (8-char random). */
    id?: string;
    /** tool_call / tool_result / thought / compaction: the cryptographic
     *  signature bytes binding the step to the model turn. Rewriting a signed
     *  step invalidates it, so bili carries these byte-exact. */
    signature?: string;
    /** tool_result: references the tool_call this answers. */
    call_id?: string;
    /** tool_result: the result payload / error (FLAT shape; the proto shape nests
     *  it under `function_result.result`). */
    response?: unknown;
    error?: unknown;
    /** The step's content (user_input text / model_output / thought summary).
     *  FLAT shape only; the proto shape nests content under the oneof member. */
    content?: unknown;
    /** Raw step passthrough for shapes bili does not model. */
    raw?: unknown;
    /** proto-JSON oneof members (tool_call / user_input / model_output /
     *  function_call / function_result / system_input / …) — read by convert.ts
     *  stepKind/resolveStep. Typed `unknown` so any member key is readable. */
    [key: string]: unknown;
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

/** True when `parsed` (a request body) — optionally with its request `urlPath` —
 *  looks like an Interactions creation request. Detection only; the caller
 *  (handle.ts) routes to prepareInteractions when this AND the egress gate are
 *  true.
 *
 *  Three wire shapes are recognized:
 *   1. Connect / REST stateful+stateless: a body carrying
 *      `previous_interaction_id`, `initial_steps`, the current-turn `inputs`,
 *      `step_list`, a client-proposed `interaction_id`, or a Connect `config`
 *      oneof member (`model_interaction` / `agent_interaction`).
 *   2. gRPC/Connect bidi client-event batch: `create_interaction` /
 *      `reconnect_interaction` (events.proto ClientEventBatch oneof members),
 *      plus the legacy `{ interaction: { type: "create" | "continue" } }` wrapper.
 *   3. Bare REST create `{ model, input }` — ONLY when `urlPath` confirms the
 *      Interactions surface (`.../interactions`). `input` alone is ambiguous
 *      with the OpenAI Responses protocol, so a bare `{ model, input }` body is
 *      NOT claimed without path confirmation (keeps the Responses lane safe). */
export function isInteractionsRequest(parsed: unknown, urlPath?: string): boolean {
    if (typeof parsed !== "object" || parsed === null) return false;
    const obj = parsed as Record<string, unknown>;
    // (1) REST/Connect body: a steps/inputs payload, an explicit interaction id,
    //     or a Connect `config` oneof member. Every Connect create carries a
    //     `model_interaction` or `agent_interaction`, and the current-turn field
    //     is the plural `inputs`; none of these keys appears in the OpenAI /
    //     Anthropic / Google wire families (Responses uses the singular `input`),
    //     so this never mis-routes them.
    if (obj["previous_interaction_id"] !== undefined || obj["initial_steps"] !== undefined
        || obj["inputs"] !== undefined || obj["step_list"] !== undefined
        || obj["interaction_id"] !== undefined || obj["model_interaction"] !== undefined
        || obj["agent_interaction"] !== undefined) {
        return true;
    }
    // (2) Bidi client-event batch. The real framing (events.proto
    //     ClientEventBatch) uses the create_interaction / reconnect_interaction
    //     oneof members.
    if (obj["create_interaction"] !== undefined || obj["reconnect_interaction"] !== undefined) {
        return true;
    }
    // Legacy bidi wrapper: { interaction: { type: "create" | "continue" } }.
    const inner = obj["interaction"];
    if (typeof inner === "object" && inner !== null) {
        const t = (inner as Record<string, unknown>)["type"];
        if (t === "create" || t === "continue") return true;
    }
    // (3) Bare REST create { model, input } — only with a confirmed Interactions
    //     path (input alone collides with the OpenAI Responses protocol).
    if (urlPath !== undefined && isInteractionsPath(urlPath)
        && obj["model"] !== undefined && obj["input"] !== undefined) {
        return true;
    }
    return false;
}

/** The Interactions REST surface: `.../interactions`, `.../interactions:streamCreate`,
 *  `/v1beta/interactions`, etc. Requires "interactions" to be a full path segment
 *  (followed by `/`, `:`, or end-of-string), so a longer segment like
 *  `/myinteractions` does not match. */
export function isInteractionsPath(urlPath: string): boolean {
    return /\/interactions(?=[/:]|$)/.test(urlPath);
}

/** Normalize a legacy SSE event name to the new one (sse_events.proto renamed
 *  interaction.start→created and content.*→step.* in the May-2026 schema change;
 *  the legacy names were removed 2026-06-08). Normalizing to the canonical
 *  step.* names means downstream consumers see one shape regardless of which
 *  schema the upstream speaks. reconstructModelMessage still accepts CONTENT_*
 *  directly (for raw/unnormalized events in tests), so this is a normalization,
 *  not a hard requirement. */
export function normalizeEventName(name: string): string {
    switch (name) {
        case "interaction.start": return StreamEventName.INTERACTION_CREATED;
        case "interaction.complete": return StreamEventName.INTERACTION_COMPLETED;
        case "content.start": return StreamEventName.STEP_START;
        case "content.delta": return StreamEventName.STEP_DELTA;
        case "content.stop": return StreamEventName.STEP_STOP;
        default: return name;
    }
}