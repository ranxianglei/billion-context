// [#9382] responses delta lane — incremental continuation anchored on the
// egress ledger. Mirrors the claude threads lane (threads-lane.ts +
// thread-tracking.ts) for the Responses protocol, as an INDEPENDENT new
// protocol layered on the existing full responses protocol: the old full
// protocol (non-egress / fallback) is untouched; this delta lane only engages
// under the egress plane, when the inbound assembled an anchored delta view
// (the ACP resend arm in egress-incremental.ts).
//
// Design (the #9382 rework of the rejected #9371 "session_ext + count items"
// attempt), per the owner's four points:
//   1. CONTENT truth source = the egress ledger (egress_flow). The continuation
//      cut point is the ledger rid (the seedCount assembleIncrementalView hands
//      back) — NOT counting rendered items, NOT comparing item text byte-for-byte.
//      It survives restarts (the ledger is persisted), and it is immune to the
//      marker/text drift and the off-by-one that sank #9371.
//   2. WIRE reference (previous_response_id) = the response id observed on the
//      wire, tracked per-turn thread-tracking-style and PERSISTED in session_ext
//      (#9392: the owner requires the checkpoint to survive restarts — an
//      in-memory tail died with the process and forced the next turn to CREATE
//      even when the upstream chain was still alive). The ledger does NOT manage
//      this wire reference (egress_state / egress_flow carry no response_id
//      column). When the persisted tail points at a chain the upstream no longer
//      knows (upstream restart, id expiry), the relay detects the rejection and
//      self-heals WITHIN the request: it clears the tail and re-sends a full
//      CREATE (isContinuationRejection + the continuationRefold hook in
//      handle.ts / relay.ts) — no bili restart needed.
//   3. Fold re-anchor: when a fold retires the ledger base, the fold writer
//      stamps RESPONSES_REANCHOR_KEY; the next turn forces CREATE (re-upload the
//      folded view) instead of CONTINUEing a stale upstream chain. The relay
//      clears the flag at the CREATE's res-done (handoff-response.ts).
//   4. The decision is a pure read (like resolveThreadsRelay); the fold flag is
//      cleared later, by whoever owns the pending batch.

import { getStore } from "../persist.js";
import { log as loggerLog } from "../logger.js";
import type { Session } from "../session.js";

// ---------------------------------------------------------------------------
// Fold re-anchor flag (session_ext) — mirrors threads-lane.ts
// THREADS_REANCHOR_KEY. Stamped true by the fold writer (plugin.ts); cleared by
// the egress commit seam (handoff-response.ts) after a successful CREATE turn
// lands. A failed forward leaves it set (the next turn keeps forcing re-CREATE).
// ---------------------------------------------------------------------------
const responsesReanchorParts = ["responses", "reanchorPending"];
export const RESPONSES_REANCHOR_KEY = responsesReanchorParts.join(":");

// ---------------------------------------------------------------------------
// Wire tail tracking (session_ext, #9392) — mirrors thread-tracking.ts, but the
// record is PERSISTED: under the egress plane the sessions metadata row holds
// only identity keys, so an in-memory tail died with the process and the next
// turn fell back to CREATE even when the upstream chain was still alive. The
// session_ext namespace (like RESPONSES_REANCHOR_KEY) survives restarts. This
// is the WIRE reference only; the CONTENT cut point lives in the ledger
// (point 1 above).
// ---------------------------------------------------------------------------
const responsesWireTailParts = ["responses", "wireTail"];
export const RESPONSES_WIRE_TAIL_KEY = responsesWireTailParts.join(":");
const CONSUMED_CAP = 20;

interface ResponsesWireTailTracking {
    /** Latest response id observed on the wire — the real wire tail. */
    tail: string;
    /** Ids already continued past (superseded by later rounds), oldest first. */
    consumed: string[];
}

/** #9636 follow-up: a session_ext read must not 502 the request when the
 *  unified store is unavailable (persistence disabled / sidecar closed —
 *  liveShadow() throws when replicasAvailable() is false). Degrade to
 *  "absent" and log loudly (rule 0: observable degradation, reply path stays
 *  alive) — mirrors readLastAnchorRid's best-effort session_ext read. */
function safeGetSessionExt(sessionId: string, key: string): unknown {
    try {
        return getStore()?.getSessionExt(sessionId, key);
    } catch (err) {
        loggerLog("warn", `[responses] session_ext read ${key} failed (session=${sessionId}) — treating as absent: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
    }
}

export function readResponsesWireTail(session: Session): ResponsesWireTailTracking | undefined {
    const v = safeGetSessionExt(session.id, RESPONSES_WIRE_TAIL_KEY);
    if (!v || typeof v !== "object") return undefined;
    const t = v as { tail?: unknown; consumed?: unknown };
    if (typeof t.tail !== "string") return undefined;
    const consumed = Array.isArray(t.consumed)
        ? t.consumed.filter((x): x is string => typeof x === "string")
        : [];
    return { tail: t.tail, consumed };
}

/**
 * Record a response id observed on the wire, in observe order. The first id of
 * a turn rolls the previous tail into the consumed set (this turn's request
 * continued past it); later ids roll the tail forward. Mirrors recordThreadTail.
 * Persisted via session_ext (#9392) so a bili restart keeps the chain reference.
 */
export function recordResponsesWireTail(session: Session, id: string): void {
    const prev = readResponsesWireTail(session);
    if (prev && prev.tail === id) return;
    const consumed = prev
        ? [...prev.consumed.filter((x) => x !== prev.tail && x !== id), prev.tail]
        : [];
    while (consumed.length > CONSUMED_CAP) consumed.shift();
    getStore()?.setSessionExt(session.id, RESPONSES_WIRE_TAIL_KEY, { tail: id, consumed });
}

/** Clears the recorded wire tail (session_ext). Wired to the #9392 continuation-
 *  rejection self-heal: the relay detects an upstream "response not found"
 *  rejection of a delta CONTINUE and the continuationRefold hook (handle.ts)
 *  calls this before re-preparing, so the re-render is a full CREATE that
 *  re-anchors the upstream chain — within the same request, no bili restart. */
export function resetResponsesWireTail(session: Session): void {
    getStore()?.deleteSessionExt(session.id, RESPONSES_WIRE_TAIL_KEY);
}

// ---------------------------------------------------------------------------
// #9392 continuation-rejection detection — the upstream responses chain dies
// when the upstream process restarts or an id expires; the rejection shapes
// across providers (pinned here so the relay self-heal and the WS transport
// agree on what counts):
//   - OpenAI:   400 {"error":{"code":"previous_response_not_found",...}}
//   - sglang:   404 {"error":{"code":404,"param":"response_id",
//              "message":"Response with id '...' not found."}}
//   - x.ai WS:  {"error":{"message":"gRPC error: Response with id=<id> not
//              found","type":"api_error"}}
// Shape-based (any of the three signatures), not provider-specific.
// ---------------------------------------------------------------------------
export const RESPONSE_NOT_FOUND_RE = /Response with id.{0,80}?not found/i;

export function isContinuationRejection(bodyText: string): boolean {
    let parsed: unknown;
    try {
        parsed = JSON.parse(bodyText);
    } catch {
        return false;
    }
    if (!parsed || typeof parsed !== "object") return false;
    const err = (parsed as { error?: unknown }).error;
    if (!err || typeof err !== "object") return false;
    const e = err as { code?: unknown; param?: unknown; message?: unknown };
    if (e.code === "previous_response_not_found") return true;
    if (e.param === "response_id") return true;
    const message = e.message;
    return typeof message === "string" && RESPONSE_NOT_FOUND_RE.test(message);
}

// ---------------------------------------------------------------------------
// #9382 outbound relay decision — the OUTBOUND half of the responses delta
// protocol. The ledger is the CONTENT truth source and the inbound side already
// assembled the client delta onto it. What is left here is the outbound
// question: render CREATE (full re-upload) or CONTINUE (delta +
// previous_response_id) upstream? The rule, mirroring #9214 threads:
//   - a fold re-anchor is pending, or we never observed an upstream response id
//     → CREATE (re-upload the full view; the upstream chain is stale or absent).
//   - otherwise → CONTINUE referencing the observed wire tail.
// Pure (reads only) — the fold flag is cleared later, at the res-done commit, by
// whoever owns the pending batch.
// ---------------------------------------------------------------------------

export interface ResponsesRelayDecision {
    /** What to render upstream: CREATE (full) or CONTINUE (delta). */
    mode: "create" | "continue";
    /** For a continue: the upstream response id to reference (the recorded tail). */
    previousResponseId?: string;
    /** True when this turn forces a CREATE because a fold re-anchor is pending
     *  (the res-done commit must clear RESPONSES_REANCHOR_KEY once the forward lands). */
    reanchored: boolean;
}

export function resolveResponsesRelay(session: Session): ResponsesRelayDecision {
    // Re-anchor (CREATE) when a fold is pending or we never saw the upstream
    // tail; otherwise CONTINUE referencing the recorded tail.
    const foldPending = safeGetSessionExt(session.id, RESPONSES_REANCHOR_KEY) === true;
    const wireTail = readResponsesWireTail(session)?.tail;
    if (!foldPending && wireTail !== undefined) {
        return { mode: "continue", previousResponseId: wireTail, reanchored: false };
    }
    return { mode: "create", reanchored: foldPending };
}

/** The outbound delta-lane rendering decision, derived from the relay decision.
 *  Extracted from lane-run so the reconcile override (#9382 review C1) and the
 *  tailFrom wiring are unit-testable in isolation.
 *
 *  #9382 review C1: a reconcile turn (#9301) means the client's anchor fell
 *  behind (a reply's delivery was lost) and the record leg retired the orphan
 *  rows — the ledger says those replies do not exist. The wire tail was recorded
 *  at GENERATION time (core.ts finally), regardless of whether the reply ever
 *  reached the client, so the relay may still report CONTINUE on a tail the
 *  ledger has retired. Chaining the delta after such a response would permanently
 *  diverge the upstream chain from the ledger (the content source of truth). A
 *  reconcile turn therefore forces CREATE so the full rebuild re-anchors the
 *  upstream chain root to the ledger. */
export function resolveResponsesDelta(
    reconcile: boolean | undefined,
    relay: ResponsesRelayDecision,
    seedCount: number,
): { mode: "create" | "continue"; previousResponseId?: string; tailFrom?: number } {
    const mode = reconcile ? "create" : relay.mode;
    return {
        mode,
        previousResponseId: mode === "continue" ? relay.previousResponseId : undefined,
        tailFrom: mode === "continue" ? seedCount : undefined,
    };
}
