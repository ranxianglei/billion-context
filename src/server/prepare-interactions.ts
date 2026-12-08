// Interactions lane prepare path (sse-egress #8401). Routes an Interactions
// creation request through the SSE-egress adapters: inbound reconstruct+arm →
// kernel compression → op-log record under arming rule (b). The outbound leg
// (drive CreateInteractionStream via sse-egress/outbound.ts) is wired by the
// relay; `interactionsLane` is the discriminator. Selected ONLY when the
// egress-plane gate is on; the four legacy lanes never reach here, so they stay
// byte-identical.
//
// bili MINTS NO IDENTITY (owner ruling 2026-12-07): the client's interaction_id
// chain is the identity; this path records it into the op log and never invents
// an id. Message ids are content-derived (the canonical scheme), stable across
// turns so reconstructLiveView's id-dedup converges.

import http from "node:http";
import type { CompressionCore, Config, PackSurface, Prompts } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import type { ProxyOptions } from "../config.js";
import { effectiveTokenCount, stripKernelSummaries, type Prepared } from "../server.js";
import { adoptContentStore, ccrLoopConfig, contentStoreOf } from "../store.js";
import type { Session } from "../session.js";
import { getStore } from "../persist.js";
import { egressPlaneGateOn } from "../knobs.js";
import {
    egressBlockLedgerFor,
    recordEgressTurnSafely,
    stampEgressRids,
    type EgressAuthorityOutcome,
} from "./egress-lane-io.js";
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
    const { msgs, systemText } = interactionsToCore(parsed);

    // Reconstruct the live view (op-log base ++ client tail) + arm + resolve via
    // the shared egress seam. Fail-open: an unreadable op log returns null and
    // the turn proceeds on the client's payload alone (record-only posture).
    let fullView: BiliMessage[] = msgs;
    let sseArmed = false;
    let sseOutcome: EgressAuthorityOutcome | null = null;
    if (egressPlaneGateOn()) {
        const st = getStore().egressOpLogStore();
        if (st) {
            const result = resolveSseEgressTurn({ session, st, sessionId, core: msgs, log });
            if (result) {
                fullView = result.fullView;
                sseArmed = result.armed;
                sseOutcome = result.outcome;
                // The kernel processes the log-served view when the seam swapped
                // (existing rows served from the op log, new rows kept from the
                // client) — matching the prepare-anthropic/google posture.
                if (result.armed && result.outcome.swappedCore !== null) {
                    fullView = result.outcome.swappedCore;
                }
            }
        }
    }

    // Kernel compression — the same processTurn pass every prepare lane runs.
    const st = getStore().egressOpLogStore();
    const renderMsgs = stampEgressRids(st, sessionId, fullView, undefined);
    const { tokens: tokenCount, source: tokenCountSource } = effectiveTokenCount(session, renderMsgs);
    const loopConfig = ccrLoopConfig(session, { ...config });
    const turn = core.processTurn({
        messages: renderMsgs,
        state: session.state,
        config: loopConfig,
        tokenCount,
        tokenCountSource,
        renderTags: "text-plus-tool-result",
        contentStore: contentStoreOf(session),
    });
    session.state = turn.state;
    adoptContentStore(session, turn.contentStore);
    const processedMessages = stripKernelSummaries(turn.messages, turn.state);

    // Record the turn into the op log under arming rule (b). recordEgressTurnSafely
    // is a no-op (returns null) when the gate is off or the seam declined to
    // record; the client's interaction_id chain is the recorded identity (bili
    // mints nothing).
    if (egressPlaneGateOn() && st && sseArmed && sseOutcome) {
        recordEgressTurnSafely(st, sessionId, {
            prev: sseOutcome.base.length > 0 ? sseOutcome.base : undefined,
            baseSeq: sseOutcome.baseSeq,
            conversation: processedMessages,
            systemText,
            log,
            blockLedger: egressBlockLedgerFor(session),
            armed: true,
        });
    }

    const prepared: Prepared = {
        body: JSON.stringify(parsed),
        session,
        processedMessages,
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
        interactionsSystemText: systemText,
    } as Prepared;

    return prepared;
}