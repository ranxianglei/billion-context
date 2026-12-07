// SSE-egress outbound client (owner ruling 2026-12-07, docs/sse-egressplane.md
// §4/§5). Drives the UPSTREAM Interactions API over Server-Sent Events:
// `CreateInteractionStream` (REST `:streamCreate`) or the bidi
// `CreateInteractionBidiStream`. bili is the SSE CLIENT here (the inbound side,
// `inbound.ts`, is where bili is the SSE SERVER for the downstream client).
//
// bili MINTS NO IDENTITY (owner ruling 2026-12-07): the `interaction_id` in the
// request is the ORIGINAL CLIENT's proposal, passed through byte-exact. The
// upstream's own ids (and the `continuation_token`) are opaque evidence bili
// carries, never identities bili invents.
//
// Interactions ONLY (owner ruling 2026-12-07): the cloudcode/CCPA path is out
// of scope. If a client cannot speak Interactions, it does not take this lane.

import { createSseFramer, sseEventData } from "../../sse-util.js";
import {
    InteractionStatus,
    STATUS_NAMES,
    normalizeEventName,
    type CreateInteractionRequest,
    type InteractionReference,
    type InteractionStep,
    type StreamEvent,
} from "./wire.js";

type LaneLog = (level: string, msg: string) => void;

export interface InteractionsClientOpts {
    /** Upstream base URL, e.g. `https://aiplatform.googleapis.com`. The stream
     *  path is appended by the caller's route resolution; `streamPath` here is
     *  the Interactions stream endpoint relative to the base. */
    streamPath: string;
    /** Auth header value (e.g. `Bearer <token>`); omitted for unauth tests. */
    authorization?: string;
    /** Injected fetch for tests; defaults to global fetch. */
    fetchImpl?: typeof fetch;
    log?: LaneLog;
    /** Abort signal threaded to the upstream fetch. */
    signal?: AbortSignal;
}

/** The terminal state of one upstream interaction turn. */
export interface InteractionTurnResult {
    /** The interaction id the upstream settled on (client-proposed or its own). */
    interactionId?: string;
    /** Terminal status (COMPLETED / FAILED / CANCELLED / ...). */
    status?: InteractionStatus;
    /** True when the stream ended in REQUIRES_CONTINUATION (decode-token limit
     *  hit). The caller resumes by re-creating with `continuation_token`. */
    requiresContinuation: boolean;
    /** Opaque continuation token from the last status_update (byte-exact). */
    continuationToken?: string;
    /** Every event the stream yielded, in order (for the op-log / reforge). */
    events: StreamEvent[];
}

/** Parse one SSE frame's `data:` payload into a StreamEvent. Returns null for
 *  frames with no JSON data (comments, keep-alives). */
export function parseStreamFrame(frame: string): StreamEvent | null {
    const data = sseEventData(frame);
    if (data === null || data.trim() === "") return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(data);
    } catch {
        return null;
    }
    if (typeof parsed !== "object" || parsed === null) return null;
    const obj = parsed as Record<string, unknown>;
    // The event name rides either the SSE `event:` field or the payload's own
    // `event`/`name` key (the proto's InteractionStreamingEvent oneof carries a
    // `event` discriminator on some deployments).
    let name = "";
    const eventLine = frame.split("\n").find((l) => l.startsWith("event:"));
    if (eventLine) name = eventLine.slice(6).trim();
    if (!name && typeof obj["event"] === "string") name = obj["event"];
    if (!name && typeof obj["name"] === "string") name = obj["name"];
    name = normalizeEventName(name);
    const status = typeof obj["status"] === "number" ? (obj["status"] as InteractionStatus) : undefined;
    const index = typeof obj["index"] === "number" ? (obj["index"] as number) : undefined;
    return {
        event: name,
        id: typeof obj["id"] === "string" ? (obj["id"] as string) : undefined,
        interaction_id: typeof obj["interaction_id"] === "string" ? (obj["interaction_id"] as string) : undefined,
        status,
        continuation_token: typeof obj["continuation_token"] === "string" ? (obj["continuation_token"] as string) : undefined,
        index,
        step: (obj["step"] as StreamEvent["step"]) ?? undefined,
        delta: obj["delta"],
        usage: obj["usage"],
        error: obj["error"],
        raw: obj,
    };
}

/** Drive one upstream interaction turn, yielding every SSE event in order.
 *  The generator ends when the stream closes or a terminal status arrives. */
export async function* streamInteractionTurn(
    req: CreateInteractionRequest,
    opts: InteractionsClientOpts,
): AsyncGenerator<StreamEvent, InteractionTurnResult> {
    const doFetch = opts.fetchImpl ?? fetch;
    const body = JSON.stringify(req);
    const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
    };
    if (opts.authorization) headers["authorization"] = opts.authorization;
    const upstream = await doFetch(opts.streamPath, {
        method: "POST",
        headers,
        body,
        signal: opts.signal,
    });
    if (!upstream.ok && !upstream.body) {
        throw new Error(`[sse-egress] upstream stream create failed: HTTP ${upstream.status}`);
    }
    const reader = upstream.body?.getReader();
    if (!reader) throw new Error("[sse-egress] upstream returned no body");
    const decoder = new TextDecoder();
    const framer = createSseFramer();
    const events: StreamEvent[] = [];
    let result: InteractionTurnResult = {
        interactionId: req.interaction_id,
        requiresContinuation: false,
        events,
    };
    try {
        let text = "";
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
            for (const frame of framer.push(text)) {
                text = "";
                const ev = parseStreamFrame(frame);
                if (!ev) continue;
                events.push(ev);
                if (ev.interaction_id) result.interactionId = ev.interaction_id;
                if (ev.continuation_token !== undefined) result.continuationToken = ev.continuation_token;
                if (ev.status !== undefined) {
                    result.status = ev.status;
                    if (ev.status === InteractionStatus.REQUIRES_CONTINUATION) result.requiresContinuation = true;
                }
                // Terminal statuses end the turn; a completed/failed/cancelled
                // interaction will not emit further events.
                if (ev.status === InteractionStatus.COMPLETED
                    || ev.status === InteractionStatus.FAILED
                    || ev.status === InteractionStatus.CANCELLED) {
                    yield ev;
                    return result;
                }
                yield ev;
            }
        }
        // Drain any residual frame the framer held.
        const residual = decoder.decode();
        if (residual) text += residual;
        for (const frame of framer.finish()) {
            const ev = parseStreamFrame(frame);
            if (ev) {
                events.push(ev);
                if (ev.interaction_id) result.interactionId = ev.interaction_id;
                if (ev.continuation_token !== undefined) result.continuationToken = ev.continuation_token;
                if (ev.status !== undefined) result.status = ev.status;
                yield ev;
            }
        }
    } finally {
        reader.releaseLock();
    }
    return result;
}

/** Convenience: run a turn to completion and return the aggregate result plus
 *  every event (no incremental consumption). Used by tests + the reforge path. */
export async function runInteractionTurn(
    req: CreateInteractionRequest,
    opts: InteractionsClientOpts,
): Promise<InteractionTurnResult> {
    const gen = streamInteractionTurn(req, opts);
    let step = await gen.next();
    while (!step.done) step = await gen.next();
    return step.value;
}

/** Build a reforge request for a stateful upstream (docs/sse-egressplane.md
 *  §3.1 — the universal compression primitive: "不压缩的时候增量转发,压缩的时候
 *  create"). Forks the PRIOR interaction's server state at a step boundary into a
 *  fresh interaction and carries the folded prefix + verbatim tail + new delta as
 *  the opening `initial_steps`. The live upstream chain is never mutated.
 *
 *  bili MINTS NO IDENTITY (owner ruling 2026-12-07): `interactionId` is the
 *  caller's/client's proposal for the NEW interaction (omit → upstream mints its
 *  own). The `prior` reference and the folded `steps` are carried byte-exact. */
export function buildReforgeRequest(opts: {
    /** Prior interaction to fork (server state), at a step boundary. */
    prior: InteractionReference;
    /** Client-proposed id for the NEW interaction (omit → upstream mints). */
    interactionId?: string;
    /** Opening payload: folded-prefix summary … verbatim tail … new delta. */
    steps: InteractionStep[];
    /** Interaction-scoped config (resent every turn). */
    systemInstruction?: unknown;
    tools?: unknown[];
    generationConfig?: unknown;
}): CreateInteractionRequest {
    return {
        interaction_id: opts.interactionId,
        forked_interaction: opts.prior,
        initial_steps: opts.steps,
        system_instruction: opts.systemInstruction,
        tools: opts.tools,
        generation_config: opts.generationConfig,
    };
}

/** Human-readable status name for logs (falls back to the numeric value). */
export function statusName(status?: InteractionStatus): string {
    if (status === undefined) return "-";
    return STATUS_NAMES[status] ?? String(status);
}