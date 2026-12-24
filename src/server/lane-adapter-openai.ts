import type { RenderStrategy } from "acp-kernel";
import { isRenderedSummaryMessage } from "acp-kernel";
import type { BiliMessage, OpenAIMessage, OpenAIRequestBody, OpenAITool } from "acp-kernel/wire";
import { coreToOpenai, injectOpenaiSystem, openaiToCore } from "acp-kernel/wire";
import { ABSORB_TOOL_NAME, READ_ORIGINAL_IMAGE_TOOL_OPENAI, RULE_TOOL_OPENAI, absorbToolsFor, blockOpsTools, retrieveToolsFor } from "../compress-tool.js";
import { retrieveToolName } from "../store.js";
import { renderNone as knobRenderNone } from "../knobs.js";
import { stripDecisionReasoningFields } from "../nudge-decide.js";
import { systemToUser } from "../util.js";
import { hardenOpenaiAssistantContent } from "../util.js";
import { injectOpenaiTool } from "./inject.js";
import type { BuildToolsArgs, DecideSideBodyArgs, LanePreparedExtra, ToWireArgs, WireLaneAdapter } from "./lane-runtime.js";

function maxTokenField(parsed: OpenAIRequestBody): "max_completion_tokens" | "max_tokens" {
  return typeof parsed.max_completion_tokens === "number" ? "max_completion_tokens" : "max_tokens";
}

export const openaiLaneAdapter: WireLaneAdapter = {
  protocol: "openai",
  dialect: "function",
  imageReserveWire: "openai",
  conversationField: "messages",
  renderStrategy: (): RenderStrategy => (knobRenderNone() ? "none" : "text-plus-tool-result"),
  clampPath: (parsed) => maxTokenField(parsed as OpenAIRequestBody),
  toCore: (parsed, opts) => {
    const body = parsed as OpenAIRequestBody;
    const c = openaiToCore(body, { egressPlaneOn: opts.egressPlaneOn });
    return { msgs: c.msgs, systemText: c.systemText ?? "" };
  },
  toWire: (a: ToWireArgs) => {
    const src = a.parsed as OpenAIRequestBody;
    let messages: OpenAIMessage[] = coreToOpenai(systemToUser(a.core as BiliMessage[], (m) => isRenderedSummaryMessage(m)));
    messages = injectOpenaiSystem(messages, a.systemParts);
    if (a.nudgeText !== undefined) messages = [...messages, { role: "user", content: a.nudgeText }];
    messages = hardenOpenaiAssistantContent(messages);
    const body: Record<string, unknown> = { ...src, messages, tools: a.tools };
    delete body.prompt_cache_retention;
    return body;
  },
  buildTools: (a: BuildToolsArgs) => {
    const specs = [
      ...(a.absorbActive ? [absorbToolsFor((a.absorbBlock as { toolName?: string })?.toolName ?? ABSORB_TOOL_NAME).openai] : []),
      ...(a.rulesActive ? [RULE_TOOL_OPENAI] : []),
      ...(a.ccrOn ? [retrieveToolsFor(retrieveToolName(a.session)).openai] : []),
      ...(a.imageRescaleArmed ? [READ_ORIGINAL_IMAGE_TOOL_OPENAI] : []),
      ...(a.blockOpsActive ? blockOpsTools().openai : []),
    ];
    return injectOpenaiTool(a.tools as OpenAITool[] | undefined, specs, a.toolPrompts, a.ccrOn, a.externalOn) as unknown[];
  },
  buildDecideSideBody: (a: DecideSideBodyArgs) => {
    const src = a.parsed as OpenAIRequestBody;
    const messages = coreToOpenai(a.core as BiliMessage[]);
    const sideBody: Record<string, unknown> = {
      ...src,
      messages: [...messages, { role: "user", content: a.promptText }],
      tools: a.tools,
      stream: false,
    };
    sideBody[maxTokenField(src)] = a.maxTokens;
    delete sideBody.prompt_cache_retention;
    stripDecisionReasoningFields("openai", sideBody);
    return sideBody;
  },
  buildPreparedExtra: (a: LanePreparedExtra) => ({
    openaiSystemText: a.clientSystem,
    systemNotes: a.systemNotes,
    renderTags: a.renderStrategy,
    reasoningBlank: a.reasoningBlank,
  }),
};
