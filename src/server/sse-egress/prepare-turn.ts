// Shared sse-egress prepare orchestration. Both the claude (Message-Threads) and
// the Interactions lanes route through here: inbound reconstruct + arm via the
// protocol-agnostic seam → kernel compression → op-log record under arming rule
// (b) → Prepared assembly. The lanes differ ONLY in the wire converter (msgs /
// systemText), the stream flag, the wire protocol, and the lane discriminator —
// keeping the orchestration in one place stops a fix (or a bug) in one lane from
// being copy-pasted into the other.

import type { CompressionCore, Config, PackSurface, Prompts } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { effectiveTokenCount, stripKernelSummaries, type Prepared } from "../../server.js";
import { adoptContentStore, ccrLoopConfig, contentStoreOf } from "../../store.js";
import type { Session } from "../../session.js";
import { getStore } from "../../persist.js";
import { egressPlaneGateOn } from "../../knobs.js";
import {
    egressBlockLedgerFor,
    recordEgressTurnSafely,
    stampEgressRids,
    type EgressAuthorityOutcome,
} from "../egress-lane-io.js";
import { resolveSseEgressTurn } from "./inbound.js";

/** Which sse-egress lane a prepare turn belongs to (sets the Prepared discriminator). */
export type SseEgressLane = "claude" | "interactions";

export interface SseEgressPrepareArgs {
    core: CompressionCore;
    session: Session;
    config: Config;
    prompts: Prompts;
    surface: PackSurface;
    log: (level: string, msg: string) => void;
    pluginMode: boolean;
    /** The lane's converted core view (from the lane's own wire converter). */
    msgs: BiliMessage[];
    systemText: string;
    stream: boolean;
    /** The wire protocol recorded on Prepared. */
    protocol: Prepared["protocol"];
    /** The client's request payload; serialized verbatim into Prepared.body. */
    parsed: unknown;
    lane: SseEgressLane;
}

export function runSseEgressPrepare(args: SseEgressPrepareArgs): Prepared {
    const { session, core, config, prompts, surface, log, pluginMode, msgs, systemText, stream, protocol, lane } = args;
    const sessionId = session.id;

    // Reconstruct the live view (op-log base ++ client tail) + arm + resolve via
    // the shared egress seam. Fail-open: an unreadable op log returns null and the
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
    // record; bili mints no identity (message ids are content-derived, stable
    // across turns so reconstructLiveView's id-dedup converges).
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

    const laneFlags: Partial<Pick<Prepared, "claudeEgressLane" | "claudeSystemText" | "interactionsLane" | "interactionsSystemText">> =
        lane === "claude"
            ? { claudeEgressLane: true, claudeSystemText: systemText }
            : { interactionsLane: true, interactionsSystemText: systemText };

    return {
        body: JSON.stringify(args.parsed),
        session,
        processedMessages,
        originalMessages: fullView,
        protocol,
        stream,
        compressInjected: false,
        pluginMode,
        nudge: undefined,
        prompts,
        surface,
        ...laneFlags,
    } as Prepared;
}