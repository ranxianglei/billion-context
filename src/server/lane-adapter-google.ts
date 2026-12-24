import type { RenderStrategy } from "acp-kernel";
import type { BiliMessage, GoogleContent, GoogleRequestBody, GoogleTool } from "acp-kernel/wire";
import { coreToGoogle, googleToCore, normalizeGoogleUserPartOrder } from "acp-kernel/wire";
import { ABSORB_TOOL_NAME, READ_ORIGINAL_IMAGE_TOOL_GOOGLE, RULE_TOOL_GOOGLE, absorbToolsFor, blockOpsTools, retrieveToolsFor } from "../compress-tool.js";
import { retrieveToolName } from "../store.js";
import { renderNone as knobRenderNone } from "../knobs.js";
import { stripDecisionReasoningFields } from "../nudge-decide.js";
import { injectGoogleTool } from "./inject.js";
import type { BuildToolsArgs, DecideSideBodyArgs, LanePreparedExtra, ToWireArgs, WireLaneAdapter } from "./lane-runtime.js";

// #3159/#5390: Google needs strict role alternation and a functionResponse may not be the
// final part. Merge an appended instruction into the trailing USER turn and let the wire
// normaliser re-order the whole turn (functionResponse first, text last).
function appendGoogleNudge(contents: GoogleContent[], text: string, model?: string): GoogleContent[] {
  const last = contents[contents.length - 1];
  const role = last?.role ?? "user";
  if (role !== "model") {
    const parts = normalizeGoogleUserPartOrder(
      [...(last?.parts ?? []), { text }],
      { model },
    );
    return [...contents.slice(0, -1), { ...(last ?? { role }), parts }];
  }
  return [...contents, { role: "user", parts: [{ text }] }];
}

export const googleLaneAdapter: WireLaneAdapter = {
  protocol: "google",
  dialect: "function",
  imageReserveWire: "google",
  conversationField: "contents",
  renderStrategy: (): RenderStrategy => (knobRenderNone() ? "none" : "text-only"),
  isTitleGen: (parsed) => {
    const g = (parsed as GoogleRequestBody).generationConfig?.maxOutputTokens;
    return (typeof g === "number" ? g : 8192) <= 200;
  },
  toCore: (parsed, opts) => {
    const c = googleToCore(parsed as GoogleRequestBody, { egressPlaneOn: opts.egressPlaneOn });
    return { msgs: c.msgs, systemText: c.systemText };
  },
  toWire: (a: ToWireArgs) => {
    let contents: GoogleContent[] = coreToGoogle(a.core as BiliMessage[], { model: a.model });
    if (a.nudgeText !== undefined) contents = appendGoogleNudge(contents, a.nudgeText, a.model);
    const src = a.parsed as GoogleRequestBody;
    const extraParts = a.systemParts.slice(a.clientSystem ? 1 : 0);
    const systemInstruction = extraParts.length > 0
      ? { parts: a.systemParts.map((text) => ({ text })) }
      : src.systemInstruction;
    return { ...src, contents, tools: a.tools, systemInstruction };
  },
  buildTools: (a: BuildToolsArgs) => {
    const specs = [
      ...(a.absorbActive ? [absorbToolsFor((a.absorbBlock as { toolName?: string })?.toolName ?? ABSORB_TOOL_NAME).google] : []),
      ...(a.rulesActive ? [RULE_TOOL_GOOGLE] : []),
      ...(a.ccrOn ? [retrieveToolsFor(retrieveToolName(a.session)).google] : []),
      ...(a.imageRescaleArmed ? [READ_ORIGINAL_IMAGE_TOOL_GOOGLE] : []),
      ...(a.blockOpsActive ? blockOpsTools().google : []),
    ];
    return injectGoogleTool(a.tools as GoogleTool[] | undefined, specs, a.toolPrompts, a.ccrOn, a.externalOn) as unknown[];
  },
  buildDecideSideBody: (a: DecideSideBodyArgs) => {
    const src = a.parsed as GoogleRequestBody;
    const sideBody: Record<string, unknown> = {
      ...src,
      contents: [...(a.core as unknown as GoogleContent[]), { role: "user", parts: [{ text: a.promptText }] }],
      tools: a.tools,
      systemInstruction: a.systemText,
      generationConfig: { ...(src.generationConfig ?? {}), maxOutputTokens: a.maxTokens },
    };
    delete sideBody.prompt_cache_key;
    stripDecisionReasoningFields("google", sideBody);
    return sideBody;
  },
  buildPreparedExtra: (a: LanePreparedExtra) => ({
    google: { system: a.clientSystem, model: a.model },
    systemNotes: a.systemNotes,
    renderTags: a.renderStrategy,
  }),
};
