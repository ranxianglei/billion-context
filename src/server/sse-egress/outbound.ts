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

import {
    ClusterCounter,
    deriveCanonicalMessageId,
    type BiliMessage,
} from "acp-kernel/wire";
import { createSseFramer, sseEventData } from "../../sse-util.js";
import { recordEgressTurnSafely } from "../egress-lane-io.js";
import type { EgressOpLogStore } from "../../storage/egress-record.js";
import {
    InteractionStatus,
    STATUS_NAMES,
    StreamEventName,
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

/** Parse an upstream Interactions SSE stream, yielding every event in order and
 *  aggregating the turn result (interaction id, continuation token, terminal
 *  status). This is the server-side parse shared by the drive path
 *  (`streamInteractionTurn`) and the response-capture path
 *  (`captureInteractionsResponse`): the client leg still reads the bytes
 *  verbatim, while bili parses the SAME stream to drive the turn and to record
 *  the reply. bili MINTS NO IDENTITY — upstream ids and the continuation_token
 *  are carried byte-exact. */
export async function* parseInteractionStream(
    body: ReadableStream<Uint8Array> | null,
    seed: { interactionId?: string },
): AsyncGenerator<StreamEvent, InteractionTurnResult> {
    const events: StreamEvent[] = [];
    const result: InteractionTurnResult = {
        interactionId: seed.interactionId,
        requiresContinuation: false,
        events,
    };
    if (!body) return result;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const framer = createSseFramer();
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
    if (!upstream.body) throw new Error("[sse-egress] upstream returned no body");
    return yield* parseInteractionStream(upstream.body, { interactionId: req.interaction_id });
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

/** Reconstruct the assistant's text reply from a parsed Interactions stream.
 *  Model prose rides the delta events (`step.delta` / `content.delta`; the mock
 *  and aiplatform send `{text}`); this concatenates them into ONE assistant
 *  message with a content-derived id (the same scheme convert.ts uses, so the id
 *  dedups against any re-send of the same reply). Returns null when the turn
 *  produced no text — e.g. a pure tool-call response — and the caller then
 *  records nothing (fail-open).
 *
 *  LIMITATION: only text deltas are reconstructed. tool_call / tool_result
 *  responses are a follow-up; the op log would carry the prose, not the calls.
 */
export function reconstructModelMessage(events: StreamEvent[]): BiliMessage | null {
    let text = "";
    for (const ev of events) {
        if (ev.event !== StreamEventName.STEP_DELTA && ev.event !== StreamEventName.CONTENT_DELTA) continue;
        const d = ev.delta;
        if (typeof d === "string") {
            text += d;
        } else if (typeof d === "object" && d !== null) {
            // Flat shape: { text: string }. Proto shape (StepDeltaData.text = 1
            // [TextDelta{text=1}]): { text: { text: string } }.
            const t = (d as { text?: unknown }).text;
            if (typeof t === "string") {
                text += t;
            } else if (typeof t === "object" && t !== null) {
                const inner = (t as { text?: unknown }).text;
                if (typeof inner === "string") text += inner;
            }
        }
    }
    if (text === "") return null;
    return {
        id: new ClusterCounter().next(deriveCanonicalMessageId("assistant", "text", text)),
        role: "assistant",
        contentType: "text",
        text,
    };
}

/** Tee-side response capture: parse the upstream SSE stream the client leg is
 *  reading verbatim, and append the assistant's reply to the session's op log so
 *  the log holds the FULL conversation (request + response). This is what makes
 *  the Interactions lane end-to-end: the NEXT turn's reconstructLiveView sees
 *  this reply even when the client advances by `previous_interaction_id` (a
 *  delta) rather than re-sending history.
 *
 *  Fail-open: every parse/record error is logged and swallowed — the client
 *  response is already on the wire and must never be affected. Records ONLY when
 *  the lane already recorded this turn's request (the op-log flow is non-empty),
 *  so a session the lane does not track is never given a fresh log. The reply id
 *  is content-derived (reconstructModelMessage); bili mints no identity.
 *
 *  `st` + `sessionId` + the kernel-output `conversation` + `systemText` come from
 *  the Prepared the inbound leg built (prepare-interactions.ts). */
export async function captureInteractionsResponse(opts: {
    /** The egress op-log store (from getStore().egressOpLogStore()). */
    st: EgressOpLogStore;
    sessionId: string;
    /** The kernel's OUTPUT this turn — exactly what prepare recorded. */
    conversation: readonly BiliMessage[];
    /** The interaction's system text (same value prepare recorded under). */
    systemText: string;
    /** The tee'd capture branch of the upstream SSE stream. */
    body: ReadableStream<Uint8Array> | null;
    log: LaneLog;
}): Promise<void> {
    try {
        // Only append to a flow the lane already records (prepare recorded this
        // turn's request). An empty flow means the lane is not armed for this
        // session — starting one here would desync from the client's own core.
        const current = opts.st.egressStateView(opts.sessionId);
        if (!current || current.length === 0) return;
        const events: StreamEvent[] = [];
        const gen = parseInteractionStream(opts.body, {});
        let step = await gen.next();
        while (!step.done) {
            events.push(step.value);
            step = await gen.next();
        }
        const modelMsg = reconstructModelMessage(events);
        if (!modelMsg) return;
        // prev=undefined → recordEgressTurn hydrates the current flow and diffs;
        // the request rows are unchanged, so this lands exactly one append (the
        // reply). recordEgressTurnSafely's identity/invariant faults throw, and
        // the catch below keeps them off the wire.
        recordEgressTurnSafely(opts.st, opts.sessionId, {
            prev: undefined,
            baseSeq: 0,
            conversation: [...opts.conversation, modelMsg],
            systemText: opts.systemText,
            log: opts.log,
        });
    } catch (err) {
        opts.log("warn", `[sse-egress] response capture failed (client response unaffected): ${err instanceof Error ? err.message : String(err)}`);
    }
}

/** Human-readable status name for logs (falls back to the numeric value). */
export function statusName(status?: InteractionStatus): string {
    if (status === undefined) return "-";
    return STATUS_NAMES[status] ?? String(status);
}