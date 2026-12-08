// Claude / Message-Threads lane prepare path (sse-egress, claude lane). Routes
// an Anthropic Message-Threads request through the SHARED sse-egress orchestration
// (sse-egress/prepare-turn.ts): inbound reconstruct+arm → kernel compression →
// op-log record under arming rule (b). The response leg (tee the upstream Anthropic
// SSE stream verbatim to the client + capture the reply into the op log) is wired
// by the relay; `claudeEgressLane` is the discriminator.
//
// Lane selection: ONLY when the egress-plane gate is on AND the body is a
// Message-Threads payload (isThreadsBody). eg OFF → the request falls through to
// the legacy anthropic path (prepare-anthropic), whose session_ext threads mirror
// (#2926) is untouched. eg ON → this op-log lane, and the legacy mirror lane is
// bypassed. The two lanes are mutually exclusive per request.
//
// The request-side converter is the KERNEL's existing anthropicToCore (kernel/wire)
// — the claude lane adds NO new wire converter; it consumes the read-only wire
// exports exactly like prepare-anthropic does. The orchestration (seam, compression,
// record, Prepared) is shared with the Interactions lane — this file is only the
// lane-specific conversion + discriminator.
//
// LIMITATION (same as the Interactions lane): only the assistant's TEXT reply is
// captured into the op log (tool_use / thinking blocks are a follow-up), and the
// reforge / fold-on-response compaction stays a rollout-gated follow-up.

import http from "node:http";
import type { CompressionCore, Config, PackSurface, Prompts } from "acp-kernel";
import { anthropicToCore, extractSystem, type AnthropicRequestBody } from "acp-kernel/wire";
import type { ProxyOptions } from "../config.js";
import type { Prepared } from "../server.js";
import type { Session } from "../session.js";
import { runSseEgressPrepare } from "./sse-egress/prepare-turn.js";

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
    // The lane-specific part: convert with the KERNEL's existing anthropicToCore
    // (read-only reuse — no new wire converter). Everything else (seam, compression,
    // record, Prepared) is the shared orchestration.
    const { msgs } = anthropicToCore(parsed);
    return runSseEgressPrepare({
        core, session, config, prompts, surface, log, pluginMode,
        msgs,
        systemText: extractSystem(parsed.system),
        // Message-Threads is a streaming protocol in practice; the capture leg keys
        // on this flag, so a non-streaming request records the request side only.
        stream: parsed.stream === true,
        // The wire IS Anthropic, so the protocol is honest here (unlike the
        // Interactions lane's "openai" placeholder). The relay's anthropic-specific
        // request handling (thinking-posture, #3376 keepalive) is correct for this
        // wire; the response leg keys on `claudeEgressLane`, not the protocol.
        protocol: "anthropic",
        parsed,
        lane: "claude",
    });
}