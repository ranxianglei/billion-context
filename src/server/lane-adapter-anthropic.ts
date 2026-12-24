import type { AnthropicRequestBody, AnthropicWireMessage, BiliMessage } from "acp-kernel/wire";
import { anthropicToCore, coreToAnthropic, extractSystem, insertBeforeTrailingSystemRun } from "acp-kernel/wire";
import { ABSORB_TOOL_NAME, READ_ORIGINAL_IMAGE_TOOL, RULE_TOOL, absorbToolsFor, blockOpsTools, retrieveToolsFor } from "../compress-tool.js";
import { retrieveToolName } from "../store.js";
import { renderNone as knobRenderNone } from "../knobs.js";
import { stripDecisionReasoningFields } from "../nudge-decide.js";
import { injectTool } from "./inject.js";
import type { BuildToolsArgs, DecideSideBodyArgs, LanePreparedExtra, ToWireArgs, WireLaneAdapter } from "./lane-runtime.js";

export const TRAILING_ASSISTANT_NUDGE = "[bili] Earlier context was compressed above. Continue the task.";

function lastNonSystemRole(messages: AnthropicWireMessage[]): string | undefined {
  return messages.findLast((m) => m.role !== "system")?.role;
}

export function ensureUserTail(messages: AnthropicWireMessage[], clientMessages: readonly AnthropicWireMessage[]): AnthropicWireMessage[] {
  if (lastNonSystemRole(messages) !== "assistant" || lastNonSystemRole(clientMessages as AnthropicWireMessage[]) === "assistant") return messages;
  return insertBeforeTrailingSystemRun(messages, [{ role: "user", content: TRAILING_ASSISTANT_NUDGE }]);
}

export const anthropicLaneAdapter: WireLaneAdapter = {
  protocol: "anthropic",
  dialect: "function",
  imageReserveWire: "anthropic",
  conversationField: "messages",
  // Anthropic gates the model/tool surface on plugin mode, not on title-gen (the old
  // lane used modelSurfaceOn without the !isTitleGen clause the openai/google lanes have).
  gateToolInjectOnTitleGen: false,
  renderStrategy: () => (knobRenderNone() ? "none" : "text-plus-tool-result"),
  toCore: (parsed, opts) => {
    const body = parsed as AnthropicRequestBody;
    const c = anthropicToCore(body, { egressPlaneOn: opts.egressPlaneOn });
    return { msgs: c.msgs, systemText: extractSystem(body.system) ?? "" };
  },
  toWire: (a: ToWireArgs) => {
    const src = a.parsed as AnthropicRequestBody;
    let messages: AnthropicWireMessage[] = coreToAnthropic(a.core as BiliMessage[]);
    if (a.nudgeText !== undefined) {
      messages = insertBeforeTrailingSystemRun(messages, [{ role: "user", content: a.nudgeText }]);
    }
    messages = ensureUserTail(messages, (src.messages ?? []) as AnthropicWireMessage[]);
    const system = a.systemParts.length > 0 ? a.systemParts.join("\n\n") : a.clientSystem;
    const body: Record<string, unknown> = { ...src, messages, system, tools: a.tools };
    delete body.prompt_cache_key;
    return body;
  },
  buildTools: (a: BuildToolsArgs) => {
    const specs = [
      ...(a.absorbActive ? [absorbToolsFor((a.absorbBlock as { toolName?: string })?.toolName ?? ABSORB_TOOL_NAME).anthropic] : []),
      ...(a.rulesActive ? [RULE_TOOL] : []),
      ...(a.ccrOn ? [retrieveToolsFor(retrieveToolName(a.session)).anthropic] : []),
      ...(a.imageRescaleArmed ? [READ_ORIGINAL_IMAGE_TOOL] : []),
      ...(a.blockOpsActive ? blockOpsTools().anthropic : []),
    ];
    return injectTool(a.tools as unknown[] | undefined, specs, a.toolPrompts, a.ccrOn, a.externalOn) as unknown[];
  },
  buildDecideSideBody: (a: DecideSideBodyArgs) => {
    const src = a.parsed as AnthropicRequestBody;
    const messages = insertBeforeTrailingSystemRun(
      (a.core as unknown as AnthropicWireMessage[]).map((m) => ({ ...m })),
      [{ role: "user", content: a.promptText }],
    );
    const sideBody: Record<string, unknown> = {
      ...src,
      messages,
      system: a.systemText,
      tools: a.tools,
      stream: false,
      max_tokens: a.maxTokens,
    };
    delete sideBody.prompt_cache_key;
    stripDecisionReasoningFields("anthropic", sideBody);
    return sideBody;
  },
  buildPreparedExtra: (a: LanePreparedExtra) => ({
    anthropicSystem: (a.parsed as AnthropicRequestBody).system,
    systemNotes: a.systemNotes,
    renderTags: a.renderStrategy,
    reasoningBlank: a.reasoningBlank,
    attachedRetrievals: a.attachedRetrievals,
    attachedRetrievalNoteIds: a.attachedRetrievalNoteIds,
  }),
};
