// Shared egress response-capture skeleton (sse-egress). The tee → drain →
// fold → record → fail-open structure is protocol-agnostic; the ONLY
// protocol-specific piece is turning the upstream SSE stream into the
// assistant's BiliMessage, which the caller injects as `reconstruct`. Both the
// Interactions lane (outbound.ts) and the Claude / Message-Threads lane
// (claude.ts) capture through this one skeleton, so the record / fail-open
// discipline lives in exactly one place — no copy-paste between lanes.
//
// Fail-open contract (owner ruling, docs/sse-egressplane.md §3.1): the client
// response is already on the wire, so a parse / record fault is logged and
// swallowed, never re-thrown. Records ONLY when the lane already recorded this
// turn's request (the op-log flow is non-empty) — starting a fresh log for a
// session the lane does not track would desync from the client's own core. The
// reply id is content-derived by the caller's `reconstruct` (the canonical
// scheme); bili mints no identity.

import type { BiliMessage } from "acp-kernel/wire";
import type { EgressOpLogStore } from "../../storage/egress-record.js";
import { recordEgressTurnSafely } from "../egress-lane-io.js";

export type EgressCaptureLog = (level: string, msg: string) => void;

export interface CaptureEgressResponseOpts {
    /** The egress op-log store (from getStore().egressOpLogStore()). */
    st: EgressOpLogStore;
    sessionId: string;
    /** The kernel's OUTPUT this turn — exactly what prepare recorded. */
    conversation: readonly BiliMessage[];
    /** The turn's system text (same value prepare recorded under). */
    systemText: string;
    /** The tee'd capture branch of the upstream SSE stream. */
    body: ReadableStream<Uint8Array> | null;
    log: EgressCaptureLog;
    /** Protocol-specific: drain the upstream SSE stream and fold the assistant
     *  reply into ONE BiliMessage, or return null when there is no textual
     *  reply to record (e.g. a pure tool-call turn). */
    reconstruct: (body: ReadableStream<Uint8Array> | null) => Promise<BiliMessage | null>;
}

/** Tee-side response capture shared by every sse-egress lane: parse the upstream
 *  SSE stream the client leg reads verbatim, fold the assistant reply via the
 *  caller's `reconstruct`, and append it to the session's op log so the log holds
 *  the FULL conversation (request + response). This is what makes a lane
 *  end-to-end — the NEXT turn's reconstructLiveView sees this reply even when the
 *  client advances by a delta reference rather than re-sending history.
 *
 *  Fail-open: every parse / record error is logged and swallowed — the client
 *  response is already on the wire and must never be affected. */
export async function captureEgressResponse(opts: CaptureEgressResponseOpts): Promise<void> {
    try {
        // Only append to a flow the lane already records (prepare recorded this
        // turn's request). An empty flow means the lane is not armed for this
        // session — starting one here would desync from the client's own core.
        const current = opts.st.egressStateView(opts.sessionId);
        if (!current || current.length === 0) return;
        const modelMsg = await opts.reconstruct(opts.body);
        if (!modelMsg) return;
        // prev=undefined → recordEgressTurn hydrates the current flow and diffs;
        // the request rows are unchanged, so this lands exactly one append (the
        // reply). recordEgressTurnSafely's identity / invariant faults throw, and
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
