// bilibili.com server — 四协议 wire 转换器 registry（干净架构核心）。
//
// 用户定（m02177/m02186）：4 个 prepare-*.ts + 4 个 lane-adapter-*.ts 全删，转换收进
// 一个 registry。runLane(inbound, outbound, args) 只被 handle.ts 调一次：入站协议选
// toCore/conversationField/isTitleGen/compactionTrigger，出站协议选 toWire/buildTools/
// clampPath/renderStrategy/dialect/buildDecideSideBody/buildPreparedExtra/imageReserveWire。
// 当前 handle.ts 传 inbound==outbound（默认出=入），未来可配不同（跨协议）。
//
// 每个适配器 = 入站(toCore: wire→core+systemText) + 出站(toWire: core+system→wire) +
// 协议工具/决策/预算注入。无编排——编排在 lane-run.ts runLane 唯一一份。

import http from "node:http";
import type { CompressionCore, Config, PackSurface, Prompts, RenderStrategy } from "acp-kernel";
import { isRenderedSummaryMessage } from "acp-kernel";
import type {
    AnthropicRequestBody,
    AnthropicWireMessage,
    BiliMessage,
    GoogleContent,
    GoogleRequestBody,
    GoogleTool,
    OpenAIMessage,
    OpenAIRequestBody,
    OpenAITool,
    ResponseInputItem,
    ResponsesProjection,
    ResponsesRequestBody,
} from "acp-kernel/wire";
import {
    anthropicToCore,
    buildSystem,
    coreToAnthropic,
    coreToGoogle,
    coreToOpenai,
    coreToResponses,
    extractSystem,
    googleToCore,
    healAnthropicSystemPositions,
    injectOpenaiSystem,
    injectResponsesDeveloperMessage,
    insertBeforeTrailingSystemRun,
    normalizeGoogleUserPartOrder,
    openaiToCore,
} from "acp-kernel/wire";
import {
    ABSORB_TOOL_NAME,
    BILI_ACP_READONLY_TOOLS_RESPONSES,
    BILI_ACP_READONLY_TOOLS_RESPONSES_NO_RANGE,
    BILI_ACP_TOOLS_RESPONSES,
    BILI_ACP_TOOLS_RESPONSES_NO_RANGE,
    READ_ORIGINAL_IMAGE_TOOL,
    READ_ORIGINAL_IMAGE_TOOL_GOOGLE,
    READ_ORIGINAL_IMAGE_TOOL_OPENAI,
    READ_ORIGINAL_IMAGE_TOOL_RESPONSES,
    RULE_TOOL,
    RULE_TOOL_GOOGLE,
    RULE_TOOL_OPENAI,
    RULE_TOOL_RESPONSES,
    absorbToolsFor,
    blockOpsTools,
    retrieveToolsFor,
} from "../compress-tool.js";
import { ccrLoopConfig, contentStoreOf, retrieveToolName } from "../store.js";
import { egressPlaneGateOn, keepResponseId, renderNone as knobRenderNone } from "../knobs.js";
import { stripDecisionReasoningFields } from "../nudge-decide.js";
import { dedupeAdjacentOutputConfig } from "../dedupe-adjacent-output-config.js";
import { appendSystemText, hardenOpenaiAssistantContent, strippedResponseIdWarning, systemToUser } from "../util.js";
import { anthropicToolsCarryCacheControl, clientCacheControlsFromSidecars, computeAnthropicMessageMarks, countAnthropicSystemCacheControls, countAnthropicToolsCacheControls, pinClientMessageMarks, stampAnthropicSystemCacheControl } from "../loop/cache-control.js";
import type { WireProtocol } from "../util.js";
import { FORCE_TEXT_PROTOCOL, injectGoogleTool, injectOpenaiTool, injectResponsesTool, injectTool } from "./inject.js";
import {
    mergeAdjacentConfigurationUpdates,
    patchResponsesInputWithToolImages as patchResponsesInput,
    responsesToCoreWithToolImages as responsesToCore,
} from "../responses-tool-output.js";
import { repairResponsesAssistantOrdering } from "./responses-ordering.js";
import { joinResponsesSystemSections } from "../responses-system-sections.js";
import { hoistTrappedToolItems } from "../tool-pair-order.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { getStore } from "../persist.js";
import { stampEgressRids } from "./egress-lane-io.js";
import { codexCompactGate, codexCompactGatePre, codexCompactMode, hasCompactionTrigger, isCodexHost, mergeForgedSummaries, replaceBiliCompactionItems, stripBiliCompactionItems } from "../codex-compact.js";
import { applyAbsorbView } from "../absorb.js";
import { adoptContentStore } from "../store.js";
import { markDirty, snapshotMessages } from "../session.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD } from "../msgid-pin.js";
import { EgressFullTableLoadError, type EgressViewRow } from "../storage/egress-state.js";
import type { ConversationIdentity } from "../session-id.js";
import type { ProxyOptions } from "../config.js";
import { usageGradeInputBaseline, warnAnthropicThinkingPairs } from "../server.js";
import type { Prepared } from "../server.js";
import type { BuildToolsArgs, CacheMarksArgs, DecideSideBodyArgs, LanePreparedExtra, ToWireArgs, WireLaneAdapter } from "./lane-runtime.js";

// ===========================================================================
// google
// ===========================================================================

// #3159/#5390: Google needs strict role alternation and a functionResponse may not be the
// final part. Merge an appended instruction into the trailing USER turn and let the wire
// normaliser re-order the whole turn (functionResponse first, text last).
function appendGoogleNudge(contents: GoogleContent[], text: string, model?: string): GoogleContent[] {
    const last = contents[contents.length - 1];
    const role = last?.role ?? "user";
    if (role !== "model") {
        const parts = normalizeGoogleUserPartOrder([...(last?.parts ?? []), { text }], { model });
        return [...contents.slice(0, -1), { ...(last ?? { role }), parts }];
    }
    return [...contents, { role: "user", parts: [{ text }] }];
}

const googleAdapter: WireLaneAdapter = {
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
        // #1876: system anchor notes merge into the trailing user turn.
        if (a.systemNotes.length > 0) contents = appendGoogleNudge(contents, a.systemNotes.join("\n\n---\n\n"), a.model);
        if (a.nudgeText !== undefined) contents = appendGoogleNudge(contents, a.nudgeText, a.model);
        const src = a.parsed as GoogleRequestBody;
        const extraParts = a.systemParts.slice(a.clientSystem ? 1 : 0);
        const systemInstruction = extraParts.length > 0 ? { parts: a.systemParts.map((text) => ({ text })) } : src.systemInstruction;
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
        // #9209 (same bug class as the anthropic lane): render the core into wire
        // shape with coreToGoogle — casting the core directly would put core fields
        // (contentType/text) on the wire and 400 the side call. The decision prompt
        // rides as a trailing user turn, matching the openai/responses lanes and the
        // pre-#9175 prepare-google side body (which used coreToGoogle output).
        const contents = coreToGoogle(a.core as BiliMessage[], { model: a.model });
        const sideBody: Record<string, unknown> = {
            ...src,
            contents: [...contents, { role: "user", parts: [{ text: a.promptText }] }],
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

/** `POST /v1beta/models/<model>:countTokens` — the fold-prune twin of
 *  prepareCountTokens (server.ts): the client measures the payload the proxy
 *  would actually forward. Gemini's endpoint reads `contents`/`systemInstruction`
 *  and answers `{totalTokens}`, so only the contents array is rewritten. This is
 *  the countTokens branch, NOT the runLane lane — it previews the kernel prune
 *  read-only and never adopts state. */
export function prepareGoogleCountTokens(
    parsed: GoogleRequestBody,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    session: import("../session.js").Session,
    model?: string,
): Prepared {
    const sessionId = session.id;
    try {
        const { msgs } = googleToCore(parsed, { egressPlaneOn: egressPlaneGateOn() });
        // Read-only preview: the store rides in so placeholder substitution is
        // counted, but nothing is adopted (state is discarded here too).
        // #8781 follow-up: the plane is ARMED here (egressPlaneOn), and an idless body
        // arrives as an h_ content hash, which the kernel's tripwire rejects. Stamp the
        // prospective r<rid> first so the preview counts what the plane would actually
        // serve. No-op when the plane is off.
        const stampedMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, msgs, undefined);
        const turn = core.processTurn({ messages: stampedMsgs, state: session.state, config: ccrLoopConfig(session, { ...config, egressPlaneOn: egressPlaneGateOn() }), tokenCount: usageGradeInputBaseline(session), renderTags: knobRenderNone() ? "none" : "text-only", contentStore: contentStoreOf(session) });
        const stripped = turn.messages; // #9176: no host-side strip (matches the main lane)
        const rebuilt: GoogleRequestBody = { ...parsed, contents: coreToGoogle(stripped as BiliMessage[], { model }) };
        delete (rebuilt as Record<string, unknown>).prompt_cache_key; // #9114: pck parity with the main lane
        log("info", `[${sessionId}] countTokens pruned: ${stampedMsgs.length} → ${stripped.length} msgs`);
        return {
            body: JSON.stringify(rebuilt),
            session,
            processedMessages: [],
            originalMessages: stampedMsgs,
            protocol: "google",
            stream: false,
            compressInjected: false,
        };
    } catch (err) {
        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        log("warn", `[${sessionId}] countTokens prune failed, forwarding unchanged: ${String(err)}`);
        return {
            body: JSON.stringify({ ...parsed }),
            session,
            processedMessages: [],
            originalMessages: [],
            protocol: "google",
            stream: false,
            compressInjected: false,
        };
    }
}

// ===========================================================================
// anthropic
// ===========================================================================

export const TRAILING_ASSISTANT_NUDGE = "[bili] Earlier context was compressed above. Continue the task.";

function lastNonSystemRole(messages: AnthropicWireMessage[]): string | undefined {
    return messages.findLast((m) => m.role !== "system")?.role;
}

export function ensureUserTail(messages: AnthropicWireMessage[], clientMessages: readonly AnthropicWireMessage[]): AnthropicWireMessage[] {
    if (lastNonSystemRole(messages) !== "assistant" || lastNonSystemRole(clientMessages as AnthropicWireMessage[]) === "assistant") return messages;
    return insertBeforeTrailingSystemRun(messages, [{ role: "user", content: TRAILING_ASSISTANT_NUDGE }]);
}

const anthropicAdapter: WireLaneAdapter = {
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
    // #1637/#6861: cumulative cache_control breakpoints. Client-managed
    // sessions (their own marks on message blocks or tools entries — WC-010's
    // combined budget) pass through untouched; otherwise bili computes its own
    // marks against the exact core toWire renders. Ephemeral tail count is 0:
    // the record leg no longer appends CCR injections (#9175 egress ruling).
    computeCacheMarks: (a: CacheMarksArgs) => {
        const src = a.parsed as AnthropicRequestBody;
        const clientControls = clientCacheControlsFromSidecars(a.core);
        const marks = clientControls.size > 0 || anthropicToolsCarryCacheControl(src.tools)
            ? undefined
            : computeAnthropicMessageMarks(a.core as { id?: string }[], 0, a.session);
        // #6861: a client-managed session's moving breakpoints are pinned
        // cumulatively (same discipline as our own marks) so the outbound
        // history stays append-stable. Proxy mode ONLY: in plugin mode the
        // host owns the rolling marks ("no accumulation" contract).
        if (marks === undefined && !a.pluginMode) {
            const messageCap = Math.max(0, 4 - countAnthropicSystemCacheControls(src.system) - countAnthropicToolsCacheControls(src.tools));
            const liveIds = new Set(a.core.map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0));
            return { marks, clientControls: pinClientMessageMarks(clientControls, liveIds, a.session, messageCap) };
        }
        return { marks, clientControls };
    },
    toWire: (a: ToWireArgs) => {
        const src = a.parsed as AnthropicRequestBody;
        const cm = a.cacheMarks;
        let messages: AnthropicWireMessage[] = coreToAnthropic(a.core as BiliMessage[], cm ? (cm.marks ?? cm.clientControls) : undefined);
        // #1876: system anchor notes ride as user messages before the trailing
        // run (the anchor-rewritten head itself goes out via `system` below).
        if (a.systemNotes.length > 0) {
            messages = insertBeforeTrailingSystemRun(messages, a.systemNotes.map((text) => ({ role: "user" as const, content: text })));
        }
        if (a.nudgeText !== undefined) {
            messages = insertBeforeTrailingSystemRun(messages, [{ role: "user", content: a.nudgeText }]);
        }
        messages = ensureUserTail(messages, (src.messages ?? []) as AnthropicWireMessage[]);
        // [#5688] fold reconstruction (or a client that sends the shape) can
        // leave two per-turn effort directives ({role:"system", content:[],
        // output_config}) adjacent — OpenRouter rejects that shape with a hard
        // 400 on every retry. Collapse to the latter before egress; the helper
        // returns the input array unchanged on the clean path.
        const deduped = dedupeAdjacentOutputConfig(messages);
        if (deduped !== messages) {
            a.log("warn", `[${a.session.id}] adjacent-output-config: collapsed duplicate effort directive(s) after fold reconstruction (#5688)`);
        }
        // #4570: notes, nudges and the tail nudge append AFTER coreToAnthropic's
        // internal heal, so the position rule is enforced again on the array
        // actually sent. This is the LAST transform: the rule is judged on the
        // exact array the upstream receives. The pass only re-voices illegal
        // systems in place (never reorders), so the trailing-user tail #5604
        // established stays last.
        messages = healAnthropicSystemPositions(deduped);
        // [#2864] diagnostic: a signed thinking pair lost between inbound and
        // outbound is a replayable-asset violation worth one warn per episode.
        warnAnthropicThinkingPairs((src.messages ?? []) as unknown[], messages, a.log, a.session.id);
        // #1876/#1085: the client's system head rides byte-exact (an array
        // stays an array — never flattened, never mutated); an anchor-rewritten
        // head collapses to one block carrying the client's cache_control;
        // bili's parts append as a trailing block.
        const fresh = extractSystem(src.system) ?? "";
        const head = a.clientSystem === fresh ? src.system : buildSystem(a.clientSystem, src.system);
        const biliParts = a.systemParts.length > 0 && a.clientSystem !== "" && a.systemParts[0] === a.clientSystem
            ? a.systemParts.slice(1)
            : a.systemParts;
        let system: AnthropicRequestBody["system"] = appendSystemText(biliParts.join("\n\n"), head);
        // #1637/#1876: stamp bili's fallback breakpoint — only when the client
        // does not manage its own caching (client marks win, never doubled).
        system = stampAnthropicSystemCacheControl(system, cm !== undefined && cm.marks !== undefined);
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
        // The side call shares the main request's upstream — the same egress
        // protections the main lane applies run here too (#5688 dedupe first:
        // un-deduped messages would 400 the decision too), then the decision
        // prompt inserted before any trailing system run (#5432), then #4570
        // heal on the array actually sent. coreToAnthropic renders the core
        // into wire shape — casting the core directly would put core fields
        // (contentType/text) on the wire and 400 the side call.
        const messages = healAnthropicSystemPositions(
            insertBeforeTrailingSystemRun(
                dedupeAdjacentOutputConfig(coreToAnthropic(a.core as BiliMessage[])),
                [{ role: "user", content: a.promptText }],
            ),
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
    buildPreparedExtra: (a: LanePreparedExtra) => {
        // #2499: the round-2 rebuild must see the SAME head toWire rendered —
        // an anchor-rewritten head collapses exactly like the outbound (the
        // spine must not mutate parsed, so recompute the same value).
        const raw = (a.parsed as AnthropicRequestBody).system;
        const fresh = extractSystem(raw) ?? "";
        return {
            anthropicSystem: a.clientSystem === fresh ? raw : buildSystem(a.clientSystem, raw),
            anthropicCacheMarks: a.cacheMarks?.marks,
            anthropicClientCacheControls: a.cacheMarks?.clientControls,
            systemNotes: a.systemNotes,
            renderTags: a.renderStrategy,
            reasoningBlank: a.reasoningBlank,
            attachedRetrievals: a.attachedRetrievals,
            attachedRetrievalNoteIds: a.attachedRetrievalNoteIds,
        };
    },
};

// ===========================================================================
// openai
// ===========================================================================

function maxTokenField(parsed: OpenAIRequestBody): "max_completion_tokens" | "max_tokens" {
    return typeof parsed.max_completion_tokens === "number" ? "max_completion_tokens" : "max_tokens";
}

const openaiAdapter: WireLaneAdapter = {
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
        // #1876: system anchor notes ride as trailing user messages.
        if (a.systemNotes.length > 0) messages = [...messages, ...a.systemNotes.map((text) => ({ role: "user" as const, content: text }))];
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

/** READ half (openai): rebuild the egress view into the exact elements the
 *  outbound renderer would have produced. Returns null when the view does not
 *  rebuild. Exported for the egress-serve conformance tests. */
export function serveOpenaiOutbound(view: readonly EgressViewRow[]): OpenAIMessage[] | null {
    const core = rebuildCoreFromLog(view);
    if (core === null) return null;
    return hardenOpenaiAssistantContent(coreToOpenai(systemToUser(core, (m: BiliMessage) => isRenderedSummaryMessage(m))));
}

// ===========================================================================
// responses
// ===========================================================================

interface ResponsesLaneState {
    projection: ResponsesProjection;
    originalMessages: BiliMessage[];
}

const responsesAdapter: WireLaneAdapter = {
    protocol: "responses",
    dialect: "function",
    imageReserveWire: "responses",
    conversationField: "input",
    renderStrategy: () => (knobRenderNone() ? "none" : "text-plus-tool-result"),
    // codex/responses sends NO max_output_tokens on a normal turn. isTitleGen must default to
    // FALSE (egressTinyBudget semantics: absent or 0 → not title-gen, src/server/egress-lane-io.ts:259),
    // else every codex turn is misread as title-gen and tool-injection + egress + stats all get skipped.
    // Base prepare-responses.ts:234 had no title-gen tool gate at all (tools always injected); the
    // egress side-request test was egressTinyBudget(parsed) (base :497). gateToolInjectOnTitleGen:false
    // mirrors the anthropic adapter for the same reason.
    gateToolInjectOnTitleGen: false,
    compactionTrigger: (p) => hasCompactionTrigger((p as ResponsesRequestBody).input),
    isTitleGen: (p) => {
        const v = (p as { max_output_tokens?: unknown }).max_output_tokens;
        return typeof v === "number" && v > 0 && v <= 200;
    },
    clampPath: (parsed) => ((parsed as Record<string, unknown>).max_output_tokens !== undefined ? "max_output_tokens" : undefined),

    toCore(parsed: unknown, opts: { egressPlaneOn: boolean }) {
        const body = parsed as ResponsesRequestBody;
        if (Array.isArray(body.input)) {
            const norm = replaceBiliCompactionItems(body.input);
            if (norm.replaced > 0 || norm.dropped > 0) {
                body.input = norm.items as ResponseInputItem[];
            }
        }
        const projection = responsesToCore(body, { egressPlaneOn: opts.egressPlaneOn });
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
        // developer message: the assembled system parts joined responses-style
        // and injected at the head role.
        const devParts = a.systemParts.filter((s) => s && s.length > 0);
        if (devParts.length > 0) {
            const devContent = joinResponsesSystemSections(devParts);
            rebuiltInput = injectResponsesDeveloperMessage(rebuiltInput as ResponseInputItem[], devContent, projection?.headRole ?? "developer");
        }
        // #1876: system anchor notes ride as trailing user messages.
        if (a.systemNotes.length > 0) {
            rebuiltInput = [...(rebuiltInput as ResponseInputItem[]), ...a.systemNotes.map((text) => ({ type: "message", role: "user", content: text } as ResponseInputItem))];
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
        const input = typeof base === "string" ? [promptItem] : [...base, promptItem];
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

// ===========================================================================
// helpers (non-lane; kept home for tests / handle.ts / server.ts)
// ===========================================================================

/** #7398 deferred body: preserve the wire key order (duplicate keys keep their
 *  first occurrence, exactly as JSON.parse does) and swap only the conversation
 *  array back in. Every OTHER field is carried over by reference, byte-identical.
 *  handle.ts calls this before the single runLane call when it deferred the parse. */
export function materializeDeferredBody(parsed: OpenAIRequestBody, wireOrder: Iterable<string>, messages: unknown): OpenAIRequestBody {
  const top = parsed as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of wireOrder) {
    if (key === "messages") out[key] = messages;
    else if (key in top) out[key] = top[key];
  }
  return out as unknown as OpenAIRequestBody;
}

/** The /responses/compact endpoint. Codex local compaction is removed (clean-lane
 *  directive), so this is now a verbatim passthrough: strip the msgid carriers
 *  (they must never ride the wire) and a bili-forged compaction sentinel (a
 *  no-op now that nothing forges one), then forward the body unchanged. */
export function prepareResponsesCompact(
    body: Buffer,
    parsed: ResponsesRequestBody,
    session: import("../session.js").Session,
    req: http.IncomingMessage,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
): Prepared {
    ++session.stats.requests;
    const hadMsgIdFields =
        Object.prototype.hasOwnProperty.call(parsed, MSG_IDS_BODY_FIELD) ||
        Object.prototype.hasOwnProperty.call(parsed, MSG_SEQS_BODY_FIELD);
    delete (parsed as unknown as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    delete (parsed as unknown as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
    const cleaned = Array.isArray(parsed.input) ? stripBiliCompactionItems(parsed.input) : parsed.input;
    const stripped = hadMsgIdFields || (Array.isArray(parsed.input) && cleaned.length !== parsed.input.length);
    const forgeBody: ResponsesRequestBody = { ...parsed, input: cleaned };
    const base: Prepared = {
        body: stripped ? Buffer.from(JSON.stringify(forgeBody)) : body,
        session,
        processedMessages: [],
        originalMessages: [],
        protocol: "responses",
        stream: parsed.stream === true,
        compressInjected: false,
        resetAfterSuccess: true,
    };
    const compactMode = String(codexCompactMode());
    const intercepts = compactMode === "intercept" || compactMode === "takeover";
    if (!intercepts || !isCodexHost(req.headers) || !Array.isArray(parsed.input)
        || (compactMode !== "takeover" && !codexCompactGatePre(session, config.modelContextLimit))) {
        return base;
    }
    const prevState = session.state;
    const prevStore = session.contentStore;
    const prevStoreDirty = session.contentStoreDirty === true;
    try {
        const projection = responsesToCore(forgeBody, { egressPlaneOn: egressPlaneGateOn() });
        const compactConfig = ccrLoopConfig(session, { ...config, absorb: undefined, egressPlaneOn: egressPlaneGateOn() });
        const stampedMsgs = stampEgressRids(getStore()?.egressOpLogStore(), session.id, projection.msgs, undefined);
        const turn = core.processTurn({
            messages: stampedMsgs,
            state: session.state,
            config: compactConfig,
            tokenCount: usageGradeInputBaseline(session),
            renderTags: knobRenderNone() ? "none" : "text-only",
            contentStore: contentStoreOf(session),
        });
        session.state = turn.state;
        adoptContentStore(session, turn.contentStore);
        if (compactMode === "takeover" && !session.state.blocks.some((b) => b.active)) {
            return {
                ...base,
                originalMessages: stampedMsgs,
                processedMessages: turn.messages,
            };
        }
        if (compactMode !== "takeover" && !codexCompactGate(session, config.modelContextLimit, true)) {
            session.state = prevState;
            session.contentStore = prevStore;
            session.contentStoreDirty = prevStoreDirty;
            return base;
        }
        const prevForged = session.metadata.codexForgedSummaries as string[] | undefined;
        const captured = mergeForgedSummaries(prevForged, session.state.blocks);
        if (captured.length !== (prevForged?.length ?? 0)) session.metadata.codexForgedSummaries = captured;
        const viewed = applyAbsorbView(turn.messages, turn.state, compactConfig, usageGradeInputBaseline(session));
        const processed = repairResponsesAssistantOrdering(viewed, stampedMsgs).messages;
        let output = patchResponsesInput(projection, processed);
        if (typeof output === "string") {
            session.state = prevState;
            session.contentStore = prevStore;
            session.contentStoreDirty = prevStoreDirty;
            return base;
        }
        output = mergeAdjacentConfigurationUpdates(hoistTrappedToolItems(output));
        snapshotMessages(session, projection.msgs);
        markDirty(session);
        log("info", `[${session.id}] codex compact intercepted (endpoint); forged history with ${output.length} item(s), upstream not contacted`);
        return { ...base, resetAfterSuccess: false, codexForge: { kind: "endpoint", body: JSON.stringify({ output }), contentType: "application/json" } };
    } catch (err) {
        session.state = prevState;
        session.contentStore = prevStore;
        session.contentStoreDirty = prevStoreDirty;
        if (err instanceof EgressFullTableLoadError) throw err;
        log("warn", `[${session.id}] codex compact forge failed (${String(err)}); passing through to upstream`);
        return base;
    }
}

// — routing / identity helpers (pure; consumed by server.ts routing + tests) —

export function isChatGptCodexUpstream(upstream: string | undefined): boolean {
    if (!upstream) return false;
    try {
        return new URL(upstream).hostname.toLowerCase() === "chatgpt.com";
    } catch {
        return false;
    }
}

export function isCodexResponsesLite(headers: http.IncomingHttpHeaders, _body: ResponsesRequestBody): boolean {
    // additional_tools is NOT a lite signal: codex always sends it and it coexists
    // with injected `tools` (verified end-to-end). Only the explicit header counts.
    if (headers["x-openai-internal-codex-responses-lite"] !== undefined) return true;
    return false;
}

export function shouldInjectPromptCacheKey(routing: ProxyOptions["promptCache"]["routing"], upstream: string | undefined): boolean {
    if (routing === "enabled") return true;
    if (routing === "disabled" || !upstream) return false;
    try {
        return new URL(upstream).hostname.toLowerCase() === "api.openai.com";
    } catch {
        return false;
    }
}

export function resolvePromptCacheKey(
    explicit: string | undefined,
    identity: ConversationIdentity,
    routing: ProxyOptions["promptCache"]["routing"],
    upstream: string | undefined,
    sessionId?: string,
): string | undefined {
    if (explicit?.trim()) {
        // #5079: a body key echoing the conversation id whose binding did NOT
        // come from that very field is bili's own emission — subject to the routing
        // switch. A key that IS the binding (promoted identity) is client-owned.
        const biliOwned = sessionId !== undefined && identity.source !== "prompt-cache-key" && explicit.trim() === sessionId;
        if (biliOwned && routing === "disabled") return undefined;
        return explicit;
    }
    if (!identity.clientProvided || !shouldInjectPromptCacheKey(routing, upstream)) return undefined;
    return identity.value;
}

// #2867: canonical incoming system/developer view of a Responses body.
export function canonicalResponsesSystem(body: ResponsesRequestBody): Array<{ role: string; text: string }> {
    const out: Array<{ role: string; text: string }> = [];
    if (typeof body.instructions === "string" && body.instructions.trim()) {
        out.push({ role: "instructions", text: body.instructions });
    }
    if (!Array.isArray(body.input)) return out;
    for (const rawItem of body.input) {
        const item = rawItem as { type?: unknown; role?: unknown; content?: unknown };
        if ((item.type === undefined || item.type === "message") && (item.role === "system" || item.role === "developer")) {
            out.push({ role: String(item.role), text: canonicalPartText(item.content) });
        }
    }
    return out;
}

function canonicalPartText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .map((part) => {
            const p = part as { type?: unknown; text?: unknown };
            return (p.type === "input_text" || p.type === "output_text") && typeof p.text === "string" ? p.text : "";
        })
        .join("\n");
}

// ===========================================================================
// registry
// ===========================================================================

export const CONVERTERS: Record<WireProtocol, WireLaneAdapter> = {
    google: googleAdapter,
    anthropic: anthropicAdapter,
    openai: openaiAdapter,
    responses: responsesAdapter,
};
