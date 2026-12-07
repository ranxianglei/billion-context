// SSE-egress inbound adapter (owner ruling 2026-12-07, docs/sse-egressplane.md
// §6/§7). A stateful-incremental client — Anthropic threads `create`/`continue`,
// Google Interactions `previous_interaction_id` — sends only the delta. bili
// reconstructs the live view from the session's OWN op-log frontier + the fresh
// tail (the "table view + new tail" of #8312), then records the turn under
// arming rule (b): `pluginMode || reliableIncrementalIdentity`.
//
// bili MINTS NO IDENTITY (owner ruling 2026-12-07): the client's message-id /
// interaction-id chain IS the identity. bili records it and never invents an id.
//
// The EXISTING threads lane + its `session_ext` mirror are untouched: this is a
// NEW parallel path, selected by the eg gate. eg off → the old mirror path runs
// exactly as before; eg on → this path carries the turn into the op log.

import type { BiliMessage } from "acp-kernel/wire";
import { recoverEgressBase, type EgressOpLogStore } from "../../storage/egress-record.js";
import { rebuildCoreFromLog } from "../../storage/egress-serve.js";
import { egressAuthorityArmed, resolveEgressAuthority, type EgressAuthorityOutcome } from "../egress-lane-io.js";
import type { Session } from "../../session.js";

type LaneLog = (level: string, msg: string) => void;

export interface SseInboundResult {
    /** The full live view (op-log base + client tail) the kernel must process.
     *  For a delta turn this is base ++ tail; for a `create`/bootstrap turn it
     *  is just the client's full payload. */
    fullView: BiliMessage[];
    /** The authority outcome the caller feeds to the kernel + record step. */
    outcome: EgressAuthorityOutcome;
    armed: boolean;
    /** True when the op-log was empty (turn-1 bootstrap: client bytes recorded
     *  once as the content source). */
    bootstrapping: boolean;
}

/** Reconstruct the full live view for a turn: the op-log's existing rows
 *  (server authority) followed by the client's fresh tail. Returns null when the
 *  op-log is unreadable — the caller then degrades to record-only / passthrough
 *  (fail-open, matching the threads lane's posture). */
export function reconstructLiveView(
    st: EgressOpLogStore,
    sessionId: string,
    tail: readonly BiliMessage[],
): BiliMessage[] | null {
    const base0 = recoverEgressBase(st, sessionId, { walk: true });
    if (base0 === null) return null;
    const baseCore = rebuildCoreFromLog(base0.view) ?? [];
    // A `create` (full payload) already contains the whole conversation; a
    // `continue` / `previous_interaction_id` carries only the delta. Either way
    // the live view is the op-log base followed by what the client just sent.
    // De-dup on id keeps a create that re-sends known rows from double-counting.
    const seen = new Set<string>();
    const out: BiliMessage[] = [];
    for (const m of [...baseCore, ...tail]) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(m);
    }
    return out;
}

/** Resolve the egress authority for a stateful-incremental turn.
 *  Arming uses rule (b): `reliableIncrementalIdentity: true` — the client's id
 *  chain is stable and append-only, so the op log may serve it even though the
 *  client never sent `x-bili-plugin`. `pinned` is true because the reconstruct
 *  bound the client's ids to the op-log frontier (an unreadable log returns
 *  null before we get here). The caller passes the client's TAIL (or full
 *  `create` payload) as `core`; this returns the FULL live view + outcome. */
export function resolveSseEgressTurn(args: {
    session: Session;
    st: EgressOpLogStore;
    sessionId: string;
    /** The client's payload for this turn: a `continue`/`previous_interaction_id`
     *  delta, or a `create`/full-history payload. */
    core: readonly BiliMessage[];
    log: LaneLog;
}): SseInboundResult | null {
    const fullView = reconstructLiveView(args.st, args.sessionId, args.core);
    if (fullView === null) return null;
    const armed = egressAuthorityArmed({
        pluginMode: false,
        pinned: true,
        sideRequest: false,
        reliableIncrementalIdentity: true,
    });
    const outcome = resolveEgressAuthority({
        session: args.session,
        st: args.st,
        sessionId: args.sessionId,
        core: fullView,
        log: args.log,
        armed,
    });
    return { fullView, outcome, armed, bootstrapping: outcome.bootstrapping };
}