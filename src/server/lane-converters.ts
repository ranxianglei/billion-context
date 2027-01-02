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
    BILI_ACP_TOOLS_RESPONSES,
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
} from "../compress-tool.js";
import { egressPlaneGateOn, keepResponseId, renderNone as knobRenderNone } from "../knobs.js";
import { stripDecisionReasoningFields } from "../nudge-decide.js";
import { isStrictReasoningEcho, modelIdOf, normalizeStrictEchoReasoning, normalizeStrictEchoResponsesInput } from "../strict-echo.js";
import { dedupeAdjacentOutputConfig } from "../dedupe-adjacent-output-config.js";
import { hardenOpenaiAssistantContent, strippedResponseIdWarning, systemToUser } from "../util.js";
import { anthropicToolsCarryCacheControl, clientCacheControlsFromSidecars, computeAnthropicMessageMarks, countAnthropicSystemCacheControls, countAnthropicToolsCacheControls, pinClientMessageMarks, stampAnthropicSystemCacheControl } from "../loop/cache-control.js";
import type { WireProtocol } from "../util.js";
import { FORCE_TEXT_PROTOCOL, injectGoogleTool, injectOpenaiTool, injectResponsesTool, injectTool } from "./inject.js";
import {
    mergeAdjacentConfigurationUpdates,
    patchResponsesInputWithToolImages as patchResponsesInput,
    responsesToCoreWithToolImages as responsesToCore,
} from "../responses-tool-output.js";
import { repairResponsesAssistantOrdering } from "./responses-ordering.js";
import { hoistTrappedToolItems } from "../tool-pair-order.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { getStore } from "../persist.js";
import { egressAuthorityArmed, egressSwapConsume, resolveEgressAuthority, stampEgressRids } from "./egress-lane-io.js";
import { codexCompactGate, codexCompactGatePre, codexCompactMode, hasCompactionTrigger, isCodexHost, stripBiliCompactionItems } from "../codex-compact.js";
import { filterAbsentSummaries, markCodexForgeReanchor, readCodexHeadSections } from "./codex-forge.js";
import { joinResponsesSystemSections } from "../responses-system-sections.js";
import { applyAbsorbView } from "../absorb.js";
import { markDirty, snapshotMessages, type Session } from "../session.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD, elementOfCore } from "../msgid-pin.js";
import { EgressFullTableLoadError, type EgressViewRow } from "../storage/egress-state.js";
import { EgressAuthorityRejectError, EgressIdentityFaultError, EgressStoreMissingError, egressStoreMissingMessage } from "../storage/egress-record.js";
import type { ConversationIdentity } from "../session-id.js";
import { conversationHeaderSource, resolveRelayAffinityPck } from "../session-id.js";
import type { ProxyOptions } from "../config.js";
import { effectivePromptCacheRouting, resolveCompressProtocol } from "../config.js";
import { pckKeyAbated } from "../pck-probe.js";
import { resolveThreadsRelay } from "./threads-lane.js";
import { resolveResponsesRelay, resolveResponsesDelta } from "./responses-delta-lane.js";
import { usageGradeInputBaseline, warnAnthropicThinkingPairs, warnReasoningPairs, warnResponsesReasoningPairs } from "../server.js";
import type { Prepared } from "../server.js";
import type { BuildToolsArgs, CacheMarksArgs, DecideSideBodyArgs, LanePreparedExtra, LaneRelayDecision, RelayOutboundArgs, ToWireArgs, WireLaneAdapter } from "./lane-runtime.js";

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
        if (a.nudgeText !== undefined) contents = appendGoogleNudge(contents, a.nudgeText, a.model);
        const src = a.parsed as GoogleRequestBody;
        // #9229/#9376: flow-table authority — the system head renders as-is;
        // "" (the table's truth: no system) renders NO instruction. The
        // request's own instruction is never a source (#9376: no fallback) —
        // every reachable "" state coincides with an absent instruction (a
        // client-sent system books a table row before the render).
        const systemInstruction = a.flowSystem.length > 0 ? { parts: [{ text: a.flowSystem }] } : undefined;
        const body: Record<string, unknown> = { ...src, contents, tools: a.tools, systemInstruction };
        // The google wire's OWN pck stripper: the spine's unconditional delete
        // (≡ the retired prepare-google.ts:591) is gone — the google wire owns
        // this field now (#9114). Do not remove: the anthropic pck stamp (the
        // omp plugin's identity, #268) would otherwise leak onto the wire.
        delete body.prompt_cache_key;
        return body;
    },
    buildTools: (a: BuildToolsArgs) => {
        const specs = [
            ...(a.absorbActive ? [absorbToolsFor((a.absorbBlock as { toolName?: string })?.toolName ?? ABSORB_TOOL_NAME).google] : []),
            ...(a.rulesActive ? [RULE_TOOL_GOOGLE] : []),
            ...(a.imageRescaleArmed ? [READ_ORIGINAL_IMAGE_TOOL_GOOGLE] : []),
            ...(a.blockOpsActive ? blockOpsTools().google : []),
        ];
        return injectGoogleTool(a.tools as GoogleTool[] | undefined, specs, a.toolPrompts, a.externalOn) as unknown[];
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
        google: { model: a.model },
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
        // #9434 MINOR-1: a read-only preview must not answer over a broken identity
        // model while the main lane refuses the same session. Gate ON + no store →
        // refuse loudly, consistent with the lane (this guard makes the
        // egressPlaneGateOn() reads below equivalent to the lane's plane-active).
        if (egressPlaneGateOn() && getStore().egressOpLogStore() === null) {
            throw new EgressStoreMissingError(egressStoreMissingMessage(sessionId, "count_tokens preview", getStore().sidecarDownReason()));
        }
        const { msgs } = googleToCore(parsed, { egressPlaneOn: egressPlaneGateOn() });
        // Read-only preview: the store rides in so placeholder substitution is
        // counted, but nothing is adopted (state is discarded here too).
        // #8781 follow-up: the plane is ARMED here (egressPlaneOn), and an idless body
        // arrives as an h_ content hash, which the kernel's tripwire rejects. Stamp the
        // prospective r<rid> first so the preview counts what the plane would actually
        // serve. No-op when the plane is off.
        const stampedMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, msgs, undefined);
        const turn = core.processTurn({ messages: stampedMsgs, state: session.state, config: { ...config, egressPlaneOn: egressPlaneGateOn() }, tokenCount: usageGradeInputBaseline(session), renderTags: knobRenderNone() ? "none" : "text-only" });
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
            flowSystem: "",
        };
    } catch (err) {
        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        // #9434 MINOR-1: the store-missing refusal is a hard fault too — propagate,
        // never forward a preview computed over a broken identity model.
        if (err instanceof EgressStoreMissingError) throw err;
        log("warn", `[${sessionId}] countTokens prune failed, forwarding unchanged: ${String(err)}`);
        return {
            body: JSON.stringify({ ...parsed }),
            session,
            processedMessages: [],
            originalMessages: [],
            protocol: "google",
            stream: false,
            compressInjected: false,
            flowSystem: "",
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
    // The anthropic wire's budget field (the spine's former default served
    // this wire: max_tokens, absent = 8192 → not title-gen).
    isTitleGen: (p) => (typeof (p as { max_tokens?: unknown }).max_tokens === "number" ? (p as { max_tokens: number }).max_tokens : 8192) <= 200,
    toCore: (parsed, opts) => {
        const body = parsed as AnthropicRequestBody;
        const c = anthropicToCore(body, { egressPlaneOn: opts.egressPlaneOn });
        return { msgs: c.msgs, systemText: extractSystem(body.system) ?? "" };
    },
    // #1637/#6861: cumulative cache_control breakpoints. Client-managed
    // sessions (their own marks on message blocks or tools entries — WC-010's
    // combined budget) pass through untouched; otherwise bili computes its own
    // marks against the exact core toWire renders. Ephemeral tail count is 0:
    // the record leg no longer appends store-side injections (#9175 egress ruling).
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
        // #9214: threads relay — a continue sends only the delta (the ledger
        // seed prefix is already upstream and referenced by previous_message_id);
        // a create re-uploads the full view. The tail slice skips the cache marks
        // (they are computed for the full view and would misalign on the tail).
        const threads = a.relay?.threads;
        const renderCore = threads?.mode === "continue" && threads.tailFrom !== undefined
            ? (a.core as BiliMessage[]).slice(threads.tailFrom)
            : (a.core as BiliMessage[]);
        let messages: AnthropicWireMessage[] = coreToAnthropic(renderCore, threads?.mode === "continue" ? undefined : (cm ? (cm.marks ?? cm.clientControls) : undefined));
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
        // #9229/#9376: flow-table authority — the system head (the table's row
        // when the table served the turn, else this turn's assembled head)
        // renders as-is. The head is ONE flat string, so a client array head
        // collapses to a single text block carrying the FIRST client
        // cache_control (later blocks' breakpoints are not preserved —
        // inherent to "render what the table says"). "" (the table's truth:
        // no system) renders no system.
        let system: AnthropicRequestBody["system"] = buildSystem(a.flowSystem, src.system);
        // #1637/#1876: stamp bili's fallback breakpoint — only when the client
        // does not manage its own caching (client marks win, never doubled).
        system = stampAnthropicSystemCacheControl(system, cm !== undefined && cm.marks !== undefined);
        const body: Record<string, unknown> = { ...src, messages, system, tools: a.tools };
        delete body.prompt_cache_key;
        // #9214: render the threads `thread` field. The relay decision (create vs
        // continue + the recorded tail) comes from the orchestrator; a non-threads
        // turn leaves the client's own `thread` field (if any) in `...src`.
        if (threads !== undefined) {
            if (threads.mode === "continue") {
                body.thread = { type: "continue", previous_message_id: threads.previousMessageId };
                // #9214: the Anthropic message-threads API fixes `system` AND `tools`
                // at thread creation — a continue carries ONLY the delta messages
                // (upstream rejects a continue carrying either with
                // `thread_unsupported_request: system` / `: tools`). The thread already
                // holds the system + tool surface from its create turn, so strip bili's
                // assembled system and injected tools from a continue.
                delete body.system;
                delete body.tools;
            } else {
                body.thread = { type: "create" };
            }
        }
        return body;
    },
    // #9214: the threads relay decision is the anthropic wire's OWN (the spine
    // never names a relay protocol): only an inbound assembled threads-continue
    // view carries a relay; the fold-flag clear defers to the res-done commit
    // through commitReanchor (the pending handle carries the intent so a failed
    // forward leaves the flag set and the retry re-CREATEs).
    relayOutbound: (args: RelayOutboundArgs): LaneRelayDecision | undefined => {
        if (args.view.threads === undefined) return undefined;
        const relay = resolveThreadsRelay(args.session, args.parsed);
        if (relay === undefined) return undefined;
        return {
            threads: { mode: relay.mode, previousMessageId: relay.previousMessageId, tailFrom: relay.mode === "continue" ? args.view.seedCount : undefined },
            reanchored: relay.reanchored,
            commitReanchor: (handle) => { handle.threadsReanchorClear = true; },
        };
    },
    buildTools: (a: BuildToolsArgs) => {
        const specs = [
            ...(a.absorbActive ? [absorbToolsFor((a.absorbBlock as { toolName?: string })?.toolName ?? ABSORB_TOOL_NAME).anthropic] : []),
            ...(a.rulesActive ? [RULE_TOOL] : []),
            ...(a.imageRescaleArmed ? [READ_ORIGINAL_IMAGE_TOOL] : []),
            ...(a.blockOpsActive ? blockOpsTools().anthropic : []),
        ];
        return injectTool(a.tools as unknown[] | undefined, specs, a.toolPrompts, a.externalOn) as unknown[];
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
        // #2499: the round-2 rebuild must see the SAME client head toWire
        // rendered (the spine must not mutate parsed, so recompute the same
        // value from the raw client system).
        const raw = (a.parsed as AnthropicRequestBody).system;
        const fresh = extractSystem(raw) ?? "";
        return {
            anthropicSystem: a.clientSystem === fresh ? raw : buildSystem(a.clientSystem, raw),
            anthropicCacheMarks: a.cacheMarks?.marks,
            anthropicClientCacheControls: a.cacheMarks?.clientControls,
            renderTags: a.renderStrategy,
            reasoningBlank: a.reasoningBlank,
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
    // The openai wire's budget field (the spine's former default served this
    // wire: max_tokens, absent = 8192 → not title-gen).
    isTitleGen: (p) => (typeof (p as { max_tokens?: unknown }).max_tokens === "number" ? (p as { max_tokens: number }).max_tokens : 8192) <= 200,
    clampPath: (parsed) => maxTokenField(parsed as OpenAIRequestBody),
    toCore: (parsed, opts) => {
        const body = parsed as OpenAIRequestBody;
        const c = openaiToCore(body, { egressPlaneOn: opts.egressPlaneOn });
        return { msgs: c.msgs, systemText: c.systemText ?? "" };
    },
    toWire: (a: ToWireArgs) => {
        const src = a.parsed as OpenAIRequestBody;
        let messages: OpenAIMessage[] = coreToOpenai(systemToUser(a.core as BiliMessage[], (m) => isRenderedSummaryMessage(m)));
        // #9229/#9376: flow-table authority — the system head is ONE part.
        // "" (the table's truth: no system) injects nothing.
        messages = injectOpenaiSystem(messages, a.flowSystem.length > 0 ? [a.flowSystem] : []);
        if (a.nudgeText !== undefined) messages = [...messages, { role: "user", content: a.nudgeText }];
        messages = hardenOpenaiAssistantContent(messages);
        // #762 strict-echo repair (reconnect #9436): the kernel round-trip drops
        // blank reasoning echoes, so a rebuild can ship assistant tool-call turns
        // with reasoning_content ABSENT — strict-echo upstreams reject that with
        // 400 ("The `reasoning_content` in the thinking mode must be passed back
        // to the API."). Repair BEFORE the sentinel sees the array — a normalized
        // body must not fire its own canary. The criterion is the spine's
        // once-per-turn resolution handed down via ToWireArgs (single source of
        // truth — the same value the decide side-body gets; no re-derivation).
        // Pinning tests: tests/loop-strict-echo.test.ts,
        // tests/reasoning-echo-400.test.ts, tests/strict-echo-model-criterion.test.ts.
        messages = normalizeStrictEchoReasoning(messages, a.strictEchoArmed, a.log, a.session.id);
        warnReasoningPairs(messages as unknown[], a.log, a.session.id);
        const body: Record<string, unknown> = { ...src, messages, tools: a.tools };
        delete body.prompt_cache_retention;
        // #2218/#2645/#5079/#3813: prompt_cache_key policy is the openai wire's
        // OWN (the spine never names a protocol). Body-only relay affinity for
        // plugin hosts (dsh): stamping writes the conversation id into
        // prompt_cache_key. #5079 gated the stamp behind promptCache.routing
        // (default DISABLED — most upstreams neither use nor tolerate the
        // field): auto/enabled keep the #2645 default-on behavior with the
        // egress 400 A/B seam as the rejection backstop; disabled never emits
        // a bili-owned key but still forwards genuine client keys verbatim
        // (and still honors an A/B ablation against them).
        const pckDecision = resolveRelayAffinityPck(
            conversationHeaderSource(a.headers ?? {})?.name,
            (a.parsed as Record<string, unknown>).prompt_cache_key,
            a.billingUpstream,
            a.upstreamOrigin,
            effectivePromptCacheRouting(a.opts.promptCache),
            a.session.id,
            modelIdOf(a.parsed),
        );
        if (pckDecision === "stamp") {
            body.prompt_cache_key = a.session.id;
        } else if (pckDecision === "drop") {
            delete (body as Record<string, unknown>).prompt_cache_key;
        }
        // keep-client: the client's own key rides through the ...src spread untouched.
        return body;
    },
    buildTools: (a: BuildToolsArgs) => {
        const specs = [
            ...(a.absorbActive ? [absorbToolsFor((a.absorbBlock as { toolName?: string })?.toolName ?? ABSORB_TOOL_NAME).openai] : []),
            ...(a.rulesActive ? [RULE_TOOL_OPENAI] : []),
            ...(a.imageRescaleArmed ? [READ_ORIGINAL_IMAGE_TOOL_OPENAI] : []),
            ...(a.blockOpsActive ? blockOpsTools().openai : []),
        ];
        return injectOpenaiTool(a.tools as OpenAITool[] | undefined, specs, a.toolPrompts, a.externalOn) as unknown[];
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
        // #762 mirror (reconnect #9436): the side call shares the main request's
        // upstream — apply the same repair the main toWire path applies, on the
        // side body's conversation array, so the decision call cannot eat the 400
        // the main request proved.
        sideBody.messages = normalizeStrictEchoReasoning(sideBody.messages as OpenAIMessage[], a.strictEchoArmed, a.log, a.sessionId);
        stripDecisionReasoningFields("openai", sideBody);
        return sideBody;
    },
    buildPreparedExtra: (a: LanePreparedExtra) => ({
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
    renderStrategy: ({ isCompactionTrigger }) => (knobRenderNone() || isCompactionTrigger ? "none" : "text-plus-tool-result"),
    // codex/responses sends NO max_output_tokens on a normal turn. isTitleGen must default to
    // FALSE (egressTinyBudget semantics: absent or 0 → not title-gen, src/server/egress-lane-io.ts:259),
    // else every codex turn is misread as title-gen and tool-injection + egress + stats all get skipped.
    // Base prepare-responses.ts:234 had no title-gen tool gate at all (tools always injected); the
    // egress side-request test was egressTinyBudget(parsed) (base :497). gateToolInjectOnTitleGen:false
    // mirrors the anthropic adapter for the same reason.
    gateToolInjectOnTitleGen: false,
    isTitleGen: (p) => {
        const v = (p as { max_output_tokens?: unknown }).max_output_tokens;
        return typeof v === "number" && v > 0 && v <= 200;
    },
    clampPath: (parsed) => ((parsed as Record<string, unknown>).max_output_tokens !== undefined ? "max_output_tokens" : undefined),
    // #2372/#9174: the two codex compaction forms ride the same lane as any
    // other turn; without this the kernel treats a compaction turn as ordinary
    // history. The compaction FORM itself is protocol-neutral — the client
    // entry publishes it as LaneArgs.compactionForm and the spine never names
    // a client; the adapter reports the trigger fact and the fold-warning
    // suppression it implies.
    compactionTrigger: (parsed) => hasCompactionTrigger((parsed as { input?: unknown }).input),
    // #9382: the responses delta-lane decision is the responses wire's OWN (the
    // spine never names a relay protocol): any non-threads view rides the delta
    // lane; a reconcile turn forces CREATE (review C1 — see resolveResponsesDelta).
    // The fold-flag clear defers to the res-done commit through commitReanchor,
    // mirroring the anthropic threads relay.
    relayOutbound: (args: RelayOutboundArgs): LaneRelayDecision | undefined => {
        if (args.view.threads !== undefined) return undefined;
        const relay = resolveResponsesRelay(args.session);
        return {
            tailDelta: resolveResponsesDelta(args.view.reconcile, relay, args.view.seedCount),
            reanchored: relay.reanchored,
            commitReanchor: (handle) => { handle.responsesReanchorClear = true; },
        };
    },
    kernelOptions: ({ isCompactionTrigger }) => ({
        compactionTrigger: isCompactionTrigger,
        // The unconditional form (9397) would turn the spine's
        // `?? isTitleGen` fallback off for EVERY other turn — title-gen lost
        // its fold-warning suppression; undefined keeps master's behavior.
        foldWarnSuppressed: isCompactionTrigger ? true : undefined,
    }),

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
        // #9382: responses delta lane — on CONTINUE, render only the
        // ledger-derived delta (the new items past the seed) and reference the
        // observed upstream response id (previous_response_id). The conversation
        // is chained upstream, so the system context (developer message) was
        // established at CREATE and is NOT re-injected per delta (it would
        // accumulate in the chain). The ordering repair is a full-view concern;
        // the delta is appended verbatim. Undefined tailDelta = the existing
        // full protocol (untouched).
        // #9389 client entry: captured forged-summary sections ride the head
        // developer item (AFTER the flow-table row) on a codex turn whose
        // history no longer echoes the forged handoff. The stash is written by
        // the client entry on every codex responses turn (echo-suppressed);
        // filtering against the outbound core drops any section the history
        // already carries. Fresh sections force CREATE: a delta CONTINUE body
        // carries no head at all, and the upstream chain cannot hold a digest
        // it has never seen.
        const sections = filterAbsentSummaries(readCodexHeadSections(a.session), a.core);
        const delta = sections.length > 0 ? undefined : a.relay?.tailDelta;
        const isContinue = delta?.mode === "continue" && delta.tailFrom !== undefined;
        // #9121 ordering repair: re-mint the OUTBOUND-ONLY turn separators
        // against the original wire core (the record leg booked the pre-repair
        // core, so the separators live only on the wire view).
        let core = a.core;
        if (isContinue) {
            core = (a.core as BiliMessage[]).slice(delta!.tailFrom);
        } else if (laneState?.originalMessages) {
            core = repairResponsesAssistantOrdering(a.core, laneState.originalMessages).messages;
        }
        // core -> responses wire input (projection rebuild, or the bare form).
        // #9438: when the egress plane is on, responsesToCore was built with
        // egressPlaneOn=true, so deriveCanonicalMessageId returned "" for every
        // projection message (the flow owns the ids, not the client body).
        // patchResponsesInput then cannot match the egress-stamped core
        // (r<rid>) against the idless projection and emits the conversation
        // TWICE — the inserted core plus the layout slots. The doubled body
        // scrambles the ref order the client reads back and breaks fold. Detect
        // the idless projection and render straight from core (the flow
        // authority) instead of patching a projection that cannot align.
        const idlessProjection = projection != null
            && projection.msgs.length > 0
            && projection.msgs.every((m) => !m.id);
        // #9556: the egress-plane path renders straight from core (no
        // projection), and a summary carrier/anchor is a role:"system" core
        // message. coreToResponses would render a mid-history system message as
        // a mid-history developer item, which a strict upstream rejects (system/
        // developer must lead). Re-voice the rendered summary carrier to user
        // first — the same policy the chat wire applies via systemToUser after
        // coreToOpenai, and the gate-OFF path applies inside
        // patchResponsesInputWithToolImages — so the carrier rides legally.
        // isRenderedSummaryMessage matches ONLY our own acp_summary carriers,
        // never a client's own system/developer message.
        let rebuiltInput: string | ResponseInputItem[] = projection && !idlessProjection
            ? patchResponsesInput(projection, core)
            : coreToResponses(systemToUser(core, (m) => isRenderedSummaryMessage(m)), new Set<string>());
        if (typeof rebuiltInput === "string") {
            rebuiltInput = [{ type: "message", role: "user", content: rebuiltInput }];
        }
        rebuiltInput = mergeAdjacentConfigurationUpdates(hoistTrappedToolItems(rebuiltInput));
        // #9801: re-emit the client's wire-only leading additional_tools
        // declarations from the authoritative tools head row. The idless-
        // projection egress path renders straight from core (coreToResponses),
        // which drops the input[].additional_tools preamble the client sent;
        // the flow booked that declaration, so serve it back at input[0].
        // injectResponsesDeveloperMessage skips the leading additional_tools
        // run and inserts the developer head AFTER it, preserving the order.
        // Gated like the developer head: a delta CONTINUE tail carries no head.
        if (!isContinue && a.storedToolsInput !== undefined && a.storedToolsInput.length > 0) {
            const decl = JSON.parse(a.storedToolsInput) as ResponseInputItem[];
            if (Array.isArray(decl) && decl.length > 0) {
                // The non-idless patchResponsesInput path preserves the client's
                // leading additional_tools run via slot.original; strip that run
                // first so the authoritative head-row declaration is emitted
                // exactly once at input[0] — never duplicated (#9801 review-B).
                const body = rebuiltInput as ResponseInputItem[];
                let lead = 0;
                while (lead < body.length && (body[lead] as { type?: string }).type === "additional_tools") lead++;
                rebuiltInput = [...decl, ...body.slice(lead)];
            }
        }
        // developer message: the system head injected at the head role.
        // #9229/#9376: the flow-table system row renders as-is when the table
        // served the turn. "" (the table's truth: no system) injects nothing.
        // #9382: skip on a delta CONTINUE — the chained conversation already
        // carries the system context from CREATE; re-injecting it per delta
        // would accumulate. (Anthropic's threads lane strips BOTH `system` and
        // `tools` on continue because the threads API fixes them at create
        // time; here only the system/developer context is skipped — `tools`
        // declarations are stateless in the responses API with no
        // thread_unsupported_request equivalent, so they are kept.)
        // #2372 echo: the captured summary sections render INSIDE the head
        // developer message, right after the flow-table row. Order differs from
        // aa89b88^:prepare-responses.ts deliberately: there the digest sat
        // BEFORE the bili prompts ([systemParts, summaries, compress prompt]),
        // here it trails them — the flow-table row is the stable head (#9376)
        // and a per-turn digest cannot be booked into it; outboundSystem already
        // carries the prompts. Round 2 of the compress loop rebuilds the same
        // bytes through the shared join.
        // One head item, never a second developer message, and the divider comes
        // from the shared module (#6922).
        const headSections = [a.flowSystem, ...sections].filter((s) => s.length > 0);
        if (headSections.length > 0 && !isContinue) {
            rebuiltInput = injectResponsesDeveloperMessage(rebuiltInput as ResponseInputItem[], joinResponsesSystemSections(headSections), projection?.headRole ?? "developer");
        }
        // nudge (decided by runLane, appended to the wire as a user turn).
        if (a.nudgeText) {
            rebuiltInput = [...(rebuiltInput as ResponseInputItem[]), { type: "message", role: "user", content: a.nudgeText } as ResponseInputItem];
        }
        // #1479/#2169 strict-echo repair — the responses-wire twin of the openai
        // lane's #762 repair (reconnect #9436): a rebuilt tool-call run with no
        // reasoning item (or whitespace-only reasoning text) is rejected 400 by
        // strict-echo upstreams. Repair BEFORE the sentinel sees the array. The
        // criterion is the spine's once-per-turn resolution handed down via
        // ToWireArgs (single source of truth). Pinning test:
        // tests/loop-strict-echo-responses.test.ts.
        // The repair runs on CONTINUE tails too (ungated, unlike the sentinel
        // below): a tail that starts mid-run still needs its leading blank echo
        // re-inserted — necessary under tail-only validation, harmless-but-
        // redundant under merged-chain validation, and the record leg books the
        // pre-repair core, so no ledger pollution.
        rebuiltInput = normalizeStrictEchoResponsesInput(rebuiltInput as ResponseInputItem[], a.strictEchoArmed, a.log, a.session.id);
        // A delta CONTINUE tail legitimately starts mid-run (the reasoning item
        // lives in the upstream chain seed), so an "orphan" run there is not a
        // violation — the sentinel watches the full view only.
        if (!isContinue) warnResponsesReasoningPairs(rebuiltInput as unknown[], a.log, a.session.id);
        const body: Record<string, unknown> = { ...src, input: rebuiltInput };
        if (a.tools !== undefined) body.tools = a.tools;
        // #9382: on a delta CONTINUE the wire reference is the observed upstream
        // response id (the relay's recorded tail), overriding whatever the client
        // sent. When the delta lane is ACTIVE the relay owns previous_response_id
        // outright: CONTINUE carries the observed tail, CREATE means a fresh chain
        // and must never carry one — the client's stale id (which survives the wire
        // under ACP_KEEP_RESPONSE_ID) would nullify the relay's CREATE decision and
        // chain onto a response the proxy just decided to abandon. So the
        // ACP_KEEP_RESPONSE_ID knob does NOT apply to delta-lane turns; it only
        // governs the full protocol (delta lane inactive).
        if (delta !== undefined) {
            if (isContinue && delta.previousResponseId !== undefined) {
                body.previous_response_id = delta.previousResponseId;
            } else {
                delete body.previous_response_id;
            }
        } else if (!keepResponseId()) {
            const chainWarn = strippedResponseIdWarning(body.previous_response_id);
            if (chainWarn) a.log("warn", `[${a.session.id}] ${chainWarn}`);
            delete body.previous_response_id;
        }
        // #9382: under the egress plane the responses protocol may chain via
        // previous_response_id (the delta lane), which requires the upstream to
        // persist the referenced response. Clients that send store=false (e.g.
        // codex) would 404 on the chain ("Response with id ... not found").
        // Force store=true so the response a later delta CONTINUE references is
        // persisted. The client receives its response unchanged; only upstream
        // storage is enabled.
        if (egressPlaneGateOn()) body.store = true;
        delete body.instructions;
        // #286/#3813: prompt_cache_key policy is the responses wire's OWN (the
        // spine never names a protocol). Stateless codex clients: inject the
        // identity's stable key when the upstream actually uses pck (#286:
        // route with the origin THIS request goes to). #3813: once an egress
        // origin+model is A/B-confirmed to reject prompt_cache_key, drop it
        // (client-supplied or injected) so each turn stops re-paying a 400 +
        // retry.
        const promptCacheKey = a.identity !== undefined
            ? resolvePromptCacheKey(
                  typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : undefined,
                  a.identity,
                  effectivePromptCacheRouting(a.opts.promptCache),
                  a.upstreamOrigin,
                  a.session.id,
              )
            : undefined;
        if (promptCacheKey && !body.prompt_cache_key) body.prompt_cache_key = promptCacheKey;
        if (pckKeyAbated(a.billingUpstream, a.upstreamOrigin, modelIdOf(a.parsed))) delete (body as Record<string, unknown>).prompt_cache_key;
        return body;
    },

    buildTools(a: BuildToolsArgs): unknown[] | undefined {
        const responsesTextProtocol = FORCE_TEXT_PROTOCOL;
        const blockOps = blockOpsTools();
        const respExtra = [
            ...(a.absorbActive ? [absorbToolsFor((a.absorbBlock as { toolName?: string })?.toolName ?? ABSORB_TOOL_NAME).responses] : []),
            ...(a.rulesActive ? [RULE_TOOL_RESPONSES] : []),
            ...(a.imageRescaleArmed ? [READ_ORIGINAL_IMAGE_TOOL_RESPONSES] : []),
            ...(a.blockOpsActive ? blockOps.responses : []),
        ];
        return responsesTextProtocol
            ? injectResponsesTool(a.tools as unknown[] | undefined, [...BILI_ACP_READONLY_TOOLS_RESPONSES, ...(a.blockOpsActive ? blockOps.responses : [])], a.toolPrompts, a.externalOn)
            : injectResponsesTool(a.tools as unknown[] | undefined, respExtra.length > 0 ? [...BILI_ACP_TOOLS_RESPONSES, ...respExtra] : BILI_ACP_TOOLS_RESPONSES, a.toolPrompts, a.externalOn);
    },

    buildDecideSideBody(a: DecideSideBodyArgs): Record<string, unknown> {
        const src = a.parsed as Record<string, unknown>;
        const base = coreToResponses(a.core, new Set<string>());
        const promptItem = { type: "message", role: "user", content: a.promptText } as ResponseInputItem;
        const input = typeof base === "string" ? [promptItem] : [...base, promptItem];
        const sideBody: Record<string, unknown> = { ...src, input, tools: a.tools, stream: false, max_output_tokens: a.maxTokens };
        delete sideBody.previous_response_id;
        delete sideBody.instructions;
        // #1479 mirror (reconnect #9436): the side call shares the main request's
        // upstream — apply the same repair the main toWire path applies, on the
        // side body's input array. (Order vs the strip below is immaterial: the
        // repair touches the input array, the strip only top-level knobs.)
        sideBody.input = normalizeStrictEchoResponsesInput(sideBody.input as ResponseInputItem[], a.strictEchoArmed, a.log, a.sessionId);
        // #9436: reconnect the #3004 strip the old prepare-responses carried — the
        // side call rides {...parsed}, so a host top-level `reasoning` knob would
        // burn the decision's tiny output budget on reasoning mass and kill the
        // round with an empty verdict. google/anthropic/openai strip at :158/:375/
        // :446; responses was missed in the #9174 rewrite.
        stripDecisionReasoningFields("responses", sideBody);
        return sideBody;
    },

    buildPreparedExtra(a: LanePreparedExtra) {
        return {
            renderTags: a.renderStrategy,
            reasoningBlank: a.reasoningBlank,
            // #9441: the marker wire coalesces assistant text into a single delta
            // (the compress-loop rebuild needs one complete text); native streams
            // stay per-delta. Resolved here in the adapter from the route's declared
            // compressProtocol so the spine never names a protocol (#9461).
            responsesTextProtocol: FORCE_TEXT_PROTOCOL || resolveCompressProtocol(a.opts.routes, a.upstreamOrigin) === "marker",
            // #9443: surface the wire projection toCore computed (carried on
            // laneState) onto Prepared so the responses preflight meter, the
            // image-reserve measure, and pickAdapter can read it. After #9174
            // deleted the only assigner, image-bearing responses turns lost
            // their foldability evidence and preflight 413'd them (#857-C).
            responsesProjection: (a.laneState as ResponsesLaneState | undefined)?.projection,
        };
    },
};

// ===========================================================================
// helpers (non-lane; kept home for tests / handle.ts / server.ts)
// ===========================================================================

/** The /responses/compact endpoint. #2372/#332: the endpoint form of codex's
 *  native compaction — when the gate passes, run the same fold pipeline as a
 *  normal turn and forge the compacted history as {"output": [...]}; otherwise
 *  forward the body verbatim (still stripped of msgid carriers and of any
 *  bili-forged compaction sentinel, neither of which may ride the wire). */
/** #10090: the /responses/compact endpoint reconciles a misaligned resend to
 *  the ledger's served view. The projection layout is rebuilt from the served
 *  rows (the client's pre-fold slots no longer describe the served history);
 *  opaque head slots (no core) survive verbatim. */
function applyServedViewProjection(projection: ResponsesProjection, served: readonly BiliMessage[]): void {
    const layout: ResponsesProjection["layout"] = [];
    for (const slot of projection.layout) {
        if (slot.coreId === undefined && slot.coreIds === undefined) layout.push(slot);
    }
    const voiced = systemToUser(served.map((m) => ({ ...m })), (m) => isRenderedSummaryMessage(m));
    let i = 0;
    while (i < voiced.length) {
        const element = elementOfCore(voiced[i]!.id).element;
        let end = i + 1;
        while (end < voiced.length && elementOfCore(voiced[end]!.id).element === element) end++;
        const group = voiced.slice(i, end);
        const original = coreToResponses(group, projection.customToolCallIds)[0];
        if (original === undefined) {
            throw new Error(`#10090: served-view row ${group[0]!.id} produced no Responses wire item`);
        }
        const ids = served.slice(i, end).map((m) => m.id);
        layout.push({ original, coreId: ids[0]!, ...(ids.length > 1 ? { coreIds: ids } : {}) });
        i = end;
    }
    projection.msgs = served.map((m) => ({ ...m }));
    projection.layout = layout;
}

export function prepareResponsesCompact(
    body: Buffer,
    parsed: ResponsesRequestBody,
    session: Session,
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
        flowSystem: "",
        resetAfterSuccess: true,
    };
    // #332: gate preconditions BEFORE the transform — when they fail the
    // request passes through verbatim without running processTurn (no state
    // mutation as a side effect of a compact that will not be intercepted).
    // #3686: host policy, not wire profile — declared plugin hosts are exempt.
    if (codexCompactMode() !== "intercept" || !isCodexHost(req.headers) || !Array.isArray(parsed.input) || !codexCompactGatePre(session, config.modelContextLimit)) {
        return base;
    }
    // #9434 "no store, no plane" (rule 0 — fail loud, never degrade): the forged
    // compact's identity/ref machinery (responsesToCore egress ids, stampEgressRids,
    // kernel assignRefs) requires the op-log store. When the gate is ON but no store
    // is available, forging would mint "" ids that assignRefs skips, committing
    // zero-ref state (dead compress/fold, #8082). Degrading to off-plane identity is
    // a silent fallback that hides the misconfiguration, so per rule 0 we refuse
    // BEFORE the forge — the #332 pass-through in the catch below is for forge-time
    // failures, not a detectable precondition. When a store IS present this is
    // identical to the old behavior — no change on the normal path.
    const egressOpLog = getStore().egressOpLogStore();
    if (egressPlaneGateOn() && egressOpLog === null) {
        throw new EgressStoreMissingError(egressStoreMissingMessage(session.id, "codex compact", getStore().sidecarDownReason()));
    }
    const egressPlaneActive = egressPlaneGateOn() && egressOpLog !== null;
    // The state commit below is all-or-nothing: every non-forge path restores
    // the pre-turn state so a passthrough compact is not raced against a
    // half-applied fold.
    const prevState = session.state;
    try {
        const projection = responsesToCore(forgeBody, { egressPlaneOn: egressPlaneActive });
        if (egressPlaneActive) {
            const armed = egressAuthorityArmed({ sideRequest: false, internalFallback: false });
            const auth = resolveEgressAuthority({ session, st: egressOpLog!, sessionId: session.id, core: projection.msgs, log, armed, compactEndpoint: true });
            if (armed && auth.swappedCore !== null) {
                if (auth.servedViewReconciled === true) {
                    applyServedViewProjection(projection, auth.swappedCore);
                } else {
                    const swap = egressSwapConsume({ swappedCore: auth.swappedCore, tailFrom: auth.tailFrom, incrActive: false, incrSeedCount: -1, msgs: projection.msgs });
                    if (swap.consumed) projection.msgs = swap.msgs;
                }
            }
        }
        // The forged handoff is one-shot with no tool channel: strip absorb so
        // no [ACP absorb] instruction bakes into the forged history, and run
        // the absorb view so absorbed pairs stay hidden in it (wire parity).
        const compactConfig: Config = { ...config, absorb: undefined, egressPlaneOn: egressPlaneActive };
        // #8949: codex is idless — the forged handoff must carry server-issued
        // r<rid> identity before the ARMED kernel (egressPlaneOn) sees it.
        const stampedMsgs = stampEgressRids(getStore()?.egressOpLogStore(), session.id, projection.msgs, undefined);
        // #9493: flow the stamped r<rid> ids back into the projection in place
        // (the stamp is a positional 1:1 map over projection.msgs) — the same
        // sync lane-run does for the main path. Without it the projection keeps
        // the codec's "" markers while the kernel output carries r<rid>, so the
        // patchResponsesInput below reconciles projection↔core BY ID, every entry
        // misses, and the forged handoff re-sends each client message (image
        // copies amplified — worse than the duplication being removed). Id-only,
        // in place; stampedMsgs are the objects the kernel mutates, so identity
        // must not leak between the two views.
        for (let i = 0; i < projection.msgs.length && i < stampedMsgs.length; i++) {
            if (projection.msgs[i]!.id !== stampedMsgs[i]!.id) projection.msgs[i]!.id = stampedMsgs[i]!.id;
        }
        const turn = core.processTurn({ messages: stampedMsgs, state: session.state, config: compactConfig, tokenCount: usageGradeInputBaseline(session), renderTags: knobRenderNone() ? "none" : "text-only" });
        session.state = turn.state;
        // Re-judge the gate on the REAL fold size (#332: pre-flight count is a
        // lower bound; only a post-turn armed fold may answer locally).
        if (!codexCompactGate(session, config.modelContextLimit, true)) {
            session.state = prevState;
            return base;
        }
        const viewed = applyAbsorbView(turn.messages, turn.state, compactConfig, usageGradeInputBaseline(session));
        const processed = repairResponsesAssistantOrdering(viewed, stampedMsgs).messages;
        let output = patchResponsesInput(projection, processed);
        if (typeof output === "string") {
            session.state = prevState;
            return base;
        }
        output = mergeAdjacentConfigurationUpdates(hoistTrappedToolItems(output));
        snapshotMessages(session, projection.msgs);
        markDirty(session);
        log("info", `[${session.id}] codex compact intercepted (endpoint); forged history with ${output.length} item(s), upstream not contacted`);
        // #9389 review: the endpoint answer also rewrites the client's history
        // without touching the upstream wire tail — force the next turn CREATE.
        markCodexForgeReanchor(session, log);
        return { ...base, codexForge: { kind: "endpoint", body: JSON.stringify({ output }), contentType: "application/json" } };
    } catch (err) {
        // All-or-nothing: a forge that did not complete leaves no partial state.
        session.state = prevState;
        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        // #10090 ruling: typed egress hard faults propagate; rule 0 forbids swallowing them into the #332 pass-through.
        if (err instanceof EgressAuthorityRejectError || err instanceof EgressIdentityFaultError) throw err;
        // #332 contract, NOT a rule-0 fallback: a compaction we cannot answer
        // locally must reach upstream verbatim rather than be half-applied or
        // crash the turn. The forge is a pure local derivation over an already
        // validated request — if it throws, the request is still well-formed and
        // upstream can still answer it. State rolls back above, the hard-fault
        // case re-throws, and the failure is logged loudly here, so this is a
        // documented pass-through, not a silent error-swallow. (9397 design,
        // reviewed twice; same loud-log+rollback shape as markCodexForgeReanchor.)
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
