// Claude / Message-Threads lane prepare path (sse-egress, claude lane). Routes
// an Anthropic Message-Threads request through the SSE-egress adapters: inbound
// reconstruct+arm → kernel compression → op-log record under arming rule (b).
// The response leg (tee the upstream Anthropic SSE stream verbatim to the client
// + capture the reply into the op log) is wired by the relay; `claudeEgressLane`
// is the discriminator.
//
// Lane selection: ONLY when the egress-plane gate is on AND the body is a
// Message-Threads payload (isThreadsBody). eg OFF → the request falls through to
// the legacy anthropic path (prepare-anthropic), whose session_ext threads mirror
// (#2926) is untouched. eg ON → this op-log lane, and the legacy mirror lane is
// bypassed. The two lanes are mutually exclusive per request.
//
// The request-side converter is the KERNEL's existing anthropicToCore (kernel/wire)
// — the claude lane adds NO new wire converter; it consumes the read-only wire
// exports exactly like prepare-anthropic does. bili MINTS NO IDENTITY: message
// ids are content-derived (the canonical scheme), stable across turns so
// reconstructLiveView's id-dedup converges.
//
// LIMITATION (same as the Interactions lane): only the assistant's TEXT reply is
// captured into the op log (tool_use / thinking blocks are a follow-up), and the
// reforge / fold-on-response compaction stays a rollout-gated follow-up.

import http from "node:http";
import type { CompressionCore, Config, PackSurface, Prompts } from "acp-kernel";
import {
    anthropicToCore,
    extractSystem,
    type AnthropicRequestBody,
    type BiliMessage,
} from "acp-kernel/wire";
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
import { resolveSseEgressTurn } from "./sse-egress/inbound.js";

export async function prepareClaudeEgress(
    parsed: AnthropicRequestBody,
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
    // Message-Threads is a streaming protocol in practice; the capture leg keys
    // on this flag, so a non-streaming request records the request side only.
    const stream = parsed.stream === true;

    // Convert the client's Anthropic payload into the kernel's core view with the
    // EXISTING kernel wire converter (no new converter — read-only reuse).
    const { msgs } = anthropicToCore(parsed);
    const systemText = extractSystem(parsed.system);

    // Reconstruct the live view (op-log base ++ client tail) + arm + resolve via
    // the shared egress seam — the SAME protocol-agnostic inbound used by the
    // Interactions lane. Fail-open: an unreadable op log returns null and the
    // turn proceeds on the client's payload alone (record-only posture).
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
                // client) — matching the prepare-interactions posture.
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
    // record; bili mints nothing.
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
        // The wire IS Anthropic, so the protocol is honest here (unlike the
        // Interactions lane's "openai" placeholder). The relay's anthropic-specific
        // request handling (thinking-posture, #3376 keepalive) is correct for this
        // wire; the response leg keys on `claudeEgressLane`, not the protocol.
        protocol: "anthropic",
        stream,
        compressInjected: false,
        pluginMode,
        nudge: undefined,
        prompts,
        surface,
        claudeEgressLane: true,
        claudeSystemText: systemText,
    } as Prepared;

    return prepared;
}