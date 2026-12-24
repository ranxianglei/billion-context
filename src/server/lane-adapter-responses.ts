import type { BiliMessage, ResponseInputItem, ResponsesProjection, ResponsesRequestBody } from "acp-kernel/wire";
import { injectResponsesDeveloperMessage, coreToResponses } from "acp-kernel/wire";
import { mergeAdjacentConfigurationUpdates, patchResponsesInputWithToolImages as patchResponsesInput, responsesToCoreWithToolImages as responsesToCore } from "../responses-tool-output.js";
import { repairResponsesAssistantOrdering } from "./responses-ordering.js";
import { joinResponsesSystemSections } from "../responses-system-sections.js";
import { hoistTrappedToolItems } from "../tool-pair-order.js";
import { ABSORB_TOOL_NAME, BILI_ACP_READONLY_TOOLS_RESPONSES, BILI_ACP_READONLY_TOOLS_RESPONSES_NO_RANGE, BILI_ACP_TOOLS_RESPONSES, BILI_ACP_TOOLS_RESPONSES_NO_RANGE, READ_ORIGINAL_IMAGE_TOOL_RESPONSES, RULE_TOOL_RESPONSES, absorbToolsFor, blockOpsTools, retrieveToolsFor } from "../compress-tool.js";
import { FORCE_TEXT_PROTOCOL, injectResponsesTool } from "./inject.js";
import { keepResponseId, renderNone as knobRenderNone } from "../knobs.js";
import { retrieveToolName } from "../store.js";
import { strippedResponseIdWarning } from "../util.js";
import type { BuildToolsArgs, DecideSideBodyArgs, LanePreparedExtra, ToWireArgs, WireLaneAdapter } from "./lane-runtime.js";

/**
 * The responses wire adapter — the pure conversions + the responses-specific
 * tool construction. The orchestration (kernel pass, egress record/serve,
 * nudge decision, clamp, stats, ack) lives in runLane (lane-run.ts), shared
 * with the other three lanes. Codex-specific compaction is intentionally NOT
 * here (removed per the clean-lane directive): the responses lane is a plain
 * protocol conversion now.
 *
 * toCore hands the full projection back through laneState so toWire can rebuild
 * the wire input from it (patchResponsesInput needs the projection; the
 * ordering repair needs the original wire core as its baseline).
 */

interface ResponsesLaneState {
    projection: ResponsesProjection;
    originalMessages: BiliMessage[];
}

export const responsesLaneAdapter: WireLaneAdapter = {
    protocol: "responses",
    dialect: "function",
    imageReserveWire: "responses",
    conversationField: "input",
    renderStrategy: () => (knobRenderNone() ? "none" : "text-plus-tool-result"),
    isTitleGen: (p) => Number((p as { max_output_tokens?: number }).max_output_tokens ?? 0) <= 200,
    clampPath: (parsed) => ((parsed as Record<string, unknown>).max_output_tokens !== undefined ? "max_output_tokens" : undefined),

    toCore(parsed: unknown, opts: { egressPlaneOn: boolean }) {
        const projection = responsesToCore(parsed as ResponsesRequestBody, { egressPlaneOn: opts.egressPlaneOn });
        return {
            msgs: projection.msgs as BiliMessage[],
            systemText: projection.systemParts.join("\n\n"),
            laneState: { projection, originalMessages: projection.msgs as BiliMessage[] } satisfies ResponsesLaneState,
        };
    },

    toWire(a: ToWireArgs): Record<string, unknown> {
        const laneState = a.laneState as ResponsesLaneState | undefined;
        const projection = laneState?.projection;
        const src = a.parsed as Record<string, unknown>;
        // #9121 ordering repair: re-mint the OUTBOUND-ONLY turn separators
        // against the original wire core (the record leg booked the pre-repair
        // core, so the separators live only on the wire view).
        let core = a.core;
        if (laneState?.originalMessages) {
            core = repairResponsesAssistantOrdering(a.core, laneState.originalMessages).messages;
        }
        // core -> responses wire input (projection rebuild, or the bare form).
        let rebuiltInput: string | ResponseInputItem[] = projection
            ? patchResponsesInput(projection, core)
            : coreToResponses(core, new Set<string>());
        if (typeof rebuiltInput === "string") {
            rebuiltInput = [{ type: "message", role: "user", content: rebuiltInput }];
        }
        rebuiltInput = mergeAdjacentConfigurationUpdates(hoistTrappedToolItems(rebuiltInput));
        // developer message: the assembled system parts (client system + prompts
        // + generation boundary + absorb/block-ops notes) joined responses-style
        // and injected at the head role.
        const devParts = a.systemParts.filter((s) => s && s.length > 0);
        if (devParts.length > 0) {
            const devContent = joinResponsesSystemSections(devParts);
            rebuiltInput = injectResponsesDeveloperMessage(rebuiltInput as ResponseInputItem[], devContent, projection?.headRole ?? "developer");
        }
        // nudge (decided by runLane, appended to the wire as a user turn).
        if (a.nudgeText) {
            rebuiltInput = [...(rebuiltInput as ResponseInputItem[]), { type: "message", role: "user", content: a.nudgeText } as ResponseInputItem];
        }
        const body: Record<string, unknown> = { ...src, input: rebuiltInput };
        if (a.tools !== undefined) body.tools = a.tools;
        if (!keepResponseId()) {
            const chainWarn = strippedResponseIdWarning(body.previous_response_id);
            if (chainWarn) a.log("warn", `[${a.session.id}] ${chainWarn}`);
            delete body.previous_response_id;
        }
        delete body.instructions;
        return body;
    },

    buildTools(a: BuildToolsArgs): unknown[] | undefined {
        const responsesTextProtocol = FORCE_TEXT_PROTOCOL;
        const ccrOn = a.ccrOn;
        const blockOps = blockOpsTools();
        const respExtra = [
            ...(a.absorbActive ? [absorbToolsFor((a.absorbBlock as { toolName?: string })?.toolName ?? ABSORB_TOOL_NAME).responses] : []),
            ...(a.rulesActive ? [RULE_TOOL_RESPONSES] : []),
            ...(ccrOn ? [retrieveToolsFor(retrieveToolName(a.session)).responses] : []),
            ...(a.imageRescaleArmed ? [READ_ORIGINAL_IMAGE_TOOL_RESPONSES] : []),
            ...(a.blockOpsActive ? blockOps.responses : []),
        ];
        return responsesTextProtocol
            ? injectResponsesTool(a.tools as unknown[] | undefined, [...(ccrOn ? BILI_ACP_READONLY_TOOLS_RESPONSES : BILI_ACP_READONLY_TOOLS_RESPONSES_NO_RANGE), ...(a.blockOpsActive ? blockOps.responses : [])], a.toolPrompts, a.externalOn)
            : injectResponsesTool(a.tools as unknown[] | undefined, respExtra.length > 0 ? [...(ccrOn ? BILI_ACP_TOOLS_RESPONSES : BILI_ACP_TOOLS_RESPONSES_NO_RANGE), ...respExtra] : (ccrOn ? BILI_ACP_TOOLS_RESPONSES : BILI_ACP_TOOLS_RESPONSES_NO_RANGE), a.toolPrompts, a.externalOn);
    },

    buildDecideSideBody(a: DecideSideBodyArgs): Record<string, unknown> {
        const src = a.parsed as Record<string, unknown>;
        const base = coreToResponses(a.core, new Set<string>());
        const promptItem = { type: "message", role: "user", content: a.promptText } as ResponseInputItem;
        const input = typeof base === "string"
            ? [promptItem]
            : [...base, promptItem];
        const sideBody: Record<string, unknown> = { ...src, input, tools: a.tools, stream: false, max_output_tokens: a.maxTokens };
        delete sideBody.previous_response_id;
        delete sideBody.instructions;
        return sideBody;
    },

    buildPreparedExtra(a: LanePreparedExtra) {
        return {
            systemNotes: a.systemNotes,
            renderTags: a.renderStrategy,
            reasoningBlank: a.reasoningBlank,
        };
    },
};
