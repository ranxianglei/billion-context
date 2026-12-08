// Interactions lane prepare path (sse-egress #8401). Routes an Interactions
// creation request through the SHARED sse-egress orchestration (sse-egress/
// prepare-turn.ts): inbound reconstruct+arm → kernel compression → op-log record
// under arming rule (b). The outbound leg (drive CreateInteractionStream via
// sse-egress/outbound.ts) is wired by the relay; `interactionsLane` is the
// discriminator. Selected ONLY when the egress-plane gate is on; the four legacy
// lanes never reach here, so they stay byte-identical.
//
// bili MINTS NO IDENTITY (owner ruling 2026-12-07): the client's interaction_id
// chain is the identity; this path records it into the op log and never invents
// an id. Message ids are content-derived (the canonical scheme), stable across
// turns so reconstructLiveView's id-dedup converges. The orchestration (seam,
// compression, record, Prepared) is shared with the claude lane — this file is
// only the lane-specific conversion + discriminator.

import http from "node:http";
import type { CompressionCore, Config, PackSurface, Prompts } from "acp-kernel";
import type { ProxyOptions } from "../config.js";
import type { Prepared } from "../server.js";
import type { Session } from "../session.js";
import { interactionsToCore } from "./sse-egress/convert.js";
import { runSseEgressPrepare } from "./sse-egress/prepare-turn.js";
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
    // The lane-specific part: convert with interactionsToCore. Everything else
    // (seam, compression, record, Prepared) is the shared orchestration.
    const { msgs, systemText } = interactionsToCore(parsed);
    return runSseEgressPrepare({
        core, session, config, prompts, surface, log, pluginMode,
        msgs,
        systemText,
        // Interactions is an SSE protocol (CreateInteractionStream).
        stream: true,
        // Placeholder protocol: the Interactions outbound leg drives the upstream
        // SSE stream via sse-egress/outbound.ts, not the plain relay;
        // `interactionsLane` is the discriminator the relay/handle keys on.
        protocol: "openai",
        parsed,
        lane: "interactions",
    });
}