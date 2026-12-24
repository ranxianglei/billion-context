import http from "node:http";
import type { CompressionCore, Config, PackSurface, Prompts } from "acp-kernel";
import type { AnthropicRequestBody } from "acp-kernel/wire";
import type { ProxyOptions } from "../config.js";
import type { Prepared } from "../server.js";
import type { DecideConfig } from "../nudge-decide.js";
import type { Session } from "../session.js";
import type { IncrProbeHit } from "./egress-incremental.js";
import type { CompressReasoningConfig } from "../reasoning-drop.js";
import { runLane } from "./lane-run.js";
import { anthropicLaneAdapter } from "./lane-adapter-anthropic.js";

// The Anthropic Messages wire keeps its own surface (the #5604 trailing-user
// guard) importable from here for the egress-user-tail test; the helpers now
// live in the lane adapter.
export { ensureUserTail, TRAILING_ASSISTANT_NUDGE } from "./lane-adapter-anthropic.js";

/** Anthropic Messages wire (`POST /v1/messages`). The whole protocol-agnostic
 *  spine (egress authority, snapshot, the kernel pass, record/serve-from-log,
 *  the error ladder, stats, the ack) lives ONCE in runLane (#9174 item-4); this
 *  entry point only binds the anthropic wire adapter and forwards. The
 *  wire-specific assembly (the injectSystem system, the prompt-cache breakpoint
 *  management, the trailing-assistant guard, the msgid pin, the three inbound
 *  passthroughs) lives in anthropicLaneAdapter. */
export async function prepareAnthropic(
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
    internalFallback: boolean,
    upstreamOrigin: string,
    reasoning: CompressReasoningConfig | undefined,
    visibilityMarkers: boolean,
    resolvedModel?: string,
    decide?: DecideConfig,
    isReprepare = false,
    incrHit?: IncrProbeHit,
): Promise<Prepared> {
    return runLane(anthropicLaneAdapter, {
        parsed, req, opts, core, config, prompts, surface, log, session,
        pluginMode, internalFallback,
        // anthropic has no clampOutput hook, so the native window is unused; the
        // route's configured limit is the closest sane value.
        nativeWindow: opts.modelContextLimit ?? 0,
        model: resolvedModel ?? parsed.model,
        stream: parsed.stream === true,
        visibilityMarkers, upstreamOrigin, decide, isReprepare, incrHit,
        reasoning, resolvedModel,
    });
}
