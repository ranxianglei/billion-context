export { runCompressLoop, executeProxyTool, MAX_LOOP_ROUNDS, failedCallSignature } from "./core.js";
export type {
    LoopCtx,
    RequestOptions,
    ParsedStreamEvent,
    CompressLoopAdapter,
    EmitCompletionOpts,
    ToolCallEmit,
    ExtractedTextTriggers,
} from "./core.js";
export { createResponsesAdapter } from "./adapter-responses.js";
export { createOpenaiAdapter } from "./adapter-openai.js";
export { createAnthropicAdapter } from "./adapter-anthropic.js";
export { createGoogleAdapter } from "./adapter-google.js";
import { createResponsesAdapter } from "./adapter-responses.js";
import { createOpenaiAdapter } from "./adapter-openai.js";
import { createAnthropicAdapter } from "./adapter-anthropic.js";
import { createGoogleAdapter } from "./adapter-google.js";
import type { CompressLoopAdapter } from "./core.js";
import type { ResponsesProjection } from "acp-kernel/wire";
import type { AnthropicRequestBody } from "acp-kernel/wire";

export function pickAdapter(
    protocol: "responses" | "openai" | "anthropic" | "google",
    requestBody: Record<string, unknown>,
    textProtocol?: boolean,
    responsesProjection?: ResponsesProjection,
    anthropicSystem?: AnthropicRequestBody["system"],
    absorbName?: string,
    google?: { model?: string },
    streamErrorShape?: "protocol" | "completion",
    anthropicCacheMarks?: Map<string, { type: "ephemeral" }>,
    anthropicClientCacheControls?: Map<string, unknown>,
    absorbArmed?: boolean,
    flowSystem: string = "",
    /** #9389: forged summary sections appended INSIDE the responses head. */
    responsesExtraDeveloperSections?: readonly string[],
): CompressLoopAdapter {
    // #1455: how upstream stream failures are presented to the client —
    // protocol-native error frames (default) or legacy synthesized completion.
    const shape = streamErrorShape ?? "protocol";
    if (protocol === "responses") return createResponsesAdapter(textProtocol, responsesProjection, absorbName, flowSystem, responsesExtraDeveloperSections);
    if (protocol === "openai") return createOpenaiAdapter(requestBody, absorbName, shape, flowSystem);
    if (protocol === "anthropic") return createAnthropicAdapter(requestBody, anthropicSystem, shape, anthropicCacheMarks, anthropicClientCacheControls, absorbArmed, flowSystem);
    if (protocol === "google") return createGoogleAdapter(requestBody, absorbName, google?.model, flowSystem);
    throw new Error(`[acp-loop] unknown protocol: ${protocol}`);
}
