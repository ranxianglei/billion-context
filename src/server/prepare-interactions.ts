// Interactions lane prepare path (sse-egress #8401). Routes an Interactions
// creation request through the SSE-egress adapters: inbound reconstruct+arm →
// kernel core → (outbound stream, wired by the relay leg). Selected ONLY when
// the egress-plane gate is on; the four legacy lanes never reach here, so they
// stay byte-identical.
//
// bili MINTS NO IDENTITY (owner ruling 2026-12-07): the client's interaction_id
// chain is the identity; this path records it into the op log and never
// invents an id. Message ids are content-derived (the canonical scheme), stable
// across turns so reconstructLiveView's id-dedup converges.

import http from "node:http";
import type { CompressionCore, Config, PackSurface, Prompts } from "acp-kernel";
import type { ProxyOptions } from "../config.js";
import type { Prepared } from "../server.js";
import type { Session } from "../session.js";
import { getStore } from "../persist.js";
import { egressPlaneGateOn } from "../knobs.js";
import { interactionsToCore } from "./sse-egress/convert.js";
import { resolveSseEgressTurn } from "./sse-egress/inbound.js";
import type { CreateInteractionRequest } from "./sse-egress/wire.js";

export async function prepareInteractions(
    parsed: CreateInteractionRequest,
    req: http.IncomingMessage,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    prompts: Prompts,
    surface: PackSurface,
    log: (level: string, msg: string) => void,
    session: Session,
    pluginMode: boolean,
    upstreamOrigin: string,
): Promise<Prepared> {
    const sessionId = session.id;
    // Interactions is an SSE protocol (CreateInteractionStream).
    const stream = true;

    // Convert the client's Interactions payload into the kernel's core view.
    const { msgs } = interactionsToCore(parsed);

    // Reconstruct the live view (op-log base ++ client tail) + arm + resolve via
    // the shared egress seam. Fail-open: an unreadable op log returns null and
    // the turn proceeds on the client's payload alone (record-only posture).
    let fullView = msgs;
    if (egressPlaneGateOn()) {
        const st = getStore().egressOpLogStore();
        if (st) {
            const result = resolveSseEgressTurn({ session, st, sessionId, core: msgs, log });
            if (result) fullView = result.fullView;
        }
    }

    const prepared: Prepared = {
        body: JSON.stringify(parsed),
        session,
        processedMessages: fullView,
        originalMessages: fullView,
        // Placeholder protocol: the Interactions outbound leg drives the
        // upstream SSE stream via sse-egress/outbound.ts, not the plain relay;
        // `interactionsLane` is the discriminator the relay/handle keys on.
        protocol: "openai",
        stream,
        compressInjected: false,
        pluginMode,
        nudge: undefined,
        prompts,
        surface,
        interactionsLane: true,
    } as Prepared;

    return prepared;
}