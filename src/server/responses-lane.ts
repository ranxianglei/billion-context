// #9371/#9293: persistent position-based delta continuation for the responses WS lane.
//
// Replaces the retired transport-side byte-prefix checkpoint (ResponsesWsHistory.continuation,
// merged as PR #9297, reverted for this rewrite). That design compared the rendered request
// against an in-memory baseline BYTE-FOR-BYTE and failed two ways (#9371):
//   1. the baseline held the upstream's raw text while the live request carried bili's own
//      tracking markers (<acp dir="req">mNNNNN</acp>), so the comparison never matched and
//      every turn degraded to a full replay;
//   2. the checkpoint lived in process memory and died with the connection, so a restart lost
//      the anchor entirely.
//
// This module persists a tiny anchor in session_ext — { upstream response id, confirmed item
// count } — exactly the #9076 pattern (a small pointer in the extension namespace, never a
// second copy of the conversation, no double-write). The delta cut is a POSITION (slice the
// rendered input at the confirmed count), never a byte/text comparison, so injected markers are
// irrelevant and a restart keeps working. The anchor is stamped only when the upstream response
// actually COMPLETES (recordResponsesContinuation), so the id is never read mid-flight — the
// "ledger resid is one round slow" root cause from #9371 cannot recur.
//
// Per #9293 constraint (5) this is an external module imported by the adapter (toWire) and the
// transport; the run scheduling (runLane / handle / loop-core) is untouched. The anchor key is
// the request's resolved session id (currentAnchorKey), captured once inside the request's async
// scope and reused for the later completion record, so both sides key identically and the key
// survives a restart (derived from the session id, never from memory).

import { getStore } from "../persist.js";
import { currentSessionContext } from "../logger.js";

type JsonObject = Record<string, unknown>;
type AnchorLog = (level: "debug" | "info" | "warn", message: string) => void;

/** session_ext key holding the last committed upstream continuation anchor (#9371). */
export const RESPONSES_CONTINUATION_ANCHOR_KEY = "responses:continuationAnchor";

export interface ResponsesContinuationAnchor {
    /** upstream response id of the last COMPLETED response — the next turn's previous_response_id */
    responseId: string;
    /** rendered input items confirmed upstream so far (prior full input + prior output) */
    confirmedCount: number;
}

export interface ResponsesRelayDecision {
    mode: "create" | "continue";
    /** set when mode === "continue": the upstream response id to cite */
    previousResponseId?: string;
    /** set when mode === "continue": index into the rendered input where the confirmed prefix ends */
    tailFrom?: number;
}

/**
 * The anchor key for the current request: the resolved session id the pipeline tagged onto this
 * async flow (handle.ts enterSessionContext). Both toWire (read side) and the transport fetch
 * entry (record side) call this inside the request scope, so they key the anchor identically.
 */
export function currentAnchorKey(): string | undefined {
    return currentSessionContext();
}

function parseAnchor(raw: unknown): ResponsesContinuationAnchor | undefined {
    if (raw === undefined || raw === null || typeof raw !== "object") return undefined;
    const obj = raw as JsonObject;
    if (typeof obj.responseId !== "string" || obj.responseId.length === 0) return undefined;
    if (typeof obj.confirmedCount !== "number" || !Number.isInteger(obj.confirmedCount) || obj.confirmedCount < 0) return undefined;
    return { responseId: obj.responseId, confirmedCount: obj.confirmedCount };
}

function readAnchor(key: string, log: AnchorLog): ResponsesContinuationAnchor | undefined {
    try {
        return parseAnchor(getStore()?.getSessionExt(key, RESPONSES_CONTINUATION_ANCHOR_KEY));
    } catch (error) {
        // #9270: a session_ext read failure must not kill the turn — degrade to "create" (full
        // replay) loudly. Never silent (rule 0).
        log("warn", `responses continuation anchor read failed: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
    }
}

function writeAnchor(key: string, anchor: ResponsesContinuationAnchor, log: AnchorLog): void {
    try {
        getStore()?.setSessionExt(key, RESPONSES_CONTINUATION_ANCHOR_KEY, anchor);
    } catch (error) {
        // #9270: no unified sidecar (persistence off / proven-corrupt boot) throws here. The
        // anchor simply is not persisted — the next turn degrades to "create" (full replay).
        // Loud, never fatal, never silent (rule 0).
        log("warn", `responses continuation anchor write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/** Drop the anchor for a session (stale / upstream rejected the cited response id). */
export function clearResponsesAnchor(key: string | undefined, log: AnchorLog): void {
    if (key === undefined) return;
    try {
        getStore()?.deleteSessionExt?.(key, RESPONSES_CONTINUATION_ANCHOR_KEY);
    } catch (error) {
        log("warn", `responses continuation anchor clear failed: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/**
 * Decide create vs continue for the outbound responses request (called from toWire, inside the
 * request scope).
 *
 * Position-based: the rendered input is sliced at the anchor's confirmed count. Never compares
 * item bytes, so injected ACP markers and upstream id reshaping are irrelevant (#9371 hard fail 1).
 * A stale anchor (confirmed count beyond the rendered input — a fold shrank the conversation)
 * degrades to "create" and drops the anchor, so the next turn re-anchors fresh.
 */
export function resolveResponsesRelay(key: string | undefined, rebuiltInput: unknown[], log: AnchorLog): ResponsesRelayDecision {
    if (key === undefined) return { mode: "create" };
    const anchor = readAnchor(key, log);
    if (anchor === undefined) return { mode: "create" };
    if (anchor.confirmedCount === 0) return { mode: "create" };
    if (anchor.confirmedCount > rebuiltInput.length) {
        // The conversation shrank under the anchor (fold / reset / rewind). Full replay, drop it.
        clearResponsesAnchor(key, log);
        log("debug", `responses continuation anchor stale (confirmed ${anchor.confirmedCount} > rendered ${rebuiltInput.length}) — full replay`);
        return { mode: "create" };
    }
    return { mode: "continue", previousResponseId: anchor.responseId, tailFrom: anchor.confirmedCount };
}

/**
 * Resolve the request to actually send upstream: the full rendered body when there is no usable
 * anchor (create / full replay), or a position-sliced delta carrying the anchor's response id when
 * the anchor is fresh.
 *
 * The caller keeps the FULL body — only the outgoing frame is sliced — so a continuation-rejected
 * (the upstream lost the cited response, e.g. after an upstream restart) can still resend the full
 * conversation. The cut is by position (the anchor's confirmed count), never by byte/text, so
 * injected ACP markers and upstream id reshaping are irrelevant (#9371 hard fail 1).
 */
export function resolveUpstreamRequest(key: string | undefined, body: JsonObject, log: AnchorLog): JsonObject {
    const input = Array.isArray(body.input) ? body.input : undefined;
    if (input === undefined) return body;
    const relay = resolveResponsesRelay(key, input, log);
    if (relay.mode !== "continue" || relay.tailFrom === undefined || relay.previousResponseId === undefined) return body;
    return { ...body, input: input.slice(relay.tailFrom), previous_response_id: relay.previousResponseId };
}

/**
 * Stamp the anchor after a response COMPLETES (called from the transport commit point with the
 * key captured at fetch entry).
 *
 * confirmedCount = the confirmed prefix this request carried + this request's new input items +
 * this response's output items. The prefix is recovered from the anchor this request cited (when
 * body.previous_response_id matches it), else zero (a full/create request carries the whole
 * conversation). The id is read only here — at completion — so it is never mid-flight (#9371).
 */
export function recordResponsesContinuation(key: string | undefined, body: JsonObject, completed: JsonObject | undefined, log: AnchorLog): void {
    if (key === undefined) {
        log("warn", "responses continuation anchor not recorded: no session context at completion");
        return;
    }
    // #9371: a terminal that did NOT complete cleanly (failed / incomplete / error / malformed)
    // leaves the upstream state uncertain. Drop the anchor so the next turn restarts (create) —
    // this mirrors the retired in-memory checkpoint's reset-on-interruption semantics, which is
    // what makes "explicit retry from last successful response" a FULL request again.
    if (completed === undefined || completed === null || typeof completed !== "object") { clearResponsesAnchor(key, log); return; }
    const responseId = completed.id;
    if (typeof responseId !== "string" || responseId.length === 0) { clearResponsesAnchor(key, log); return; }
    if (completed.status !== undefined && completed.status !== "completed") { clearResponsesAnchor(key, log); return; }
    const outputCount = Array.isArray(completed.output) ? completed.output.length : 0;
    const inputCount = Array.isArray(body.input) ? body.input.length : 0;
    const cited = typeof body.previous_response_id === "string" ? body.previous_response_id : undefined;
    const prev = cited === undefined ? undefined : readAnchor(key, log);
    const base = prev !== undefined && prev.responseId === cited ? prev.confirmedCount : 0;
    const confirmedCount = base + inputCount + outputCount;
    writeAnchor(key, { responseId, confirmedCount }, log);
    log("debug", `responses continuation anchor stamped response=${responseId} confirmed=${confirmedCount} (base=${base} input=${inputCount} output=${outputCount})`);
}
