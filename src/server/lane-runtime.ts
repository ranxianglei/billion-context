// src/server/lane-runtime.ts — the shared request-pipeline orchestration (#9174 item-4).
//
// One spine for all four wire lanes. The protocol-specific bits (wire<->core
// conversion, body/system/nudge assembly, tool specs, wire-shaped keys) live in
// a WireLaneAdapter; everything protocol-agnostic (egress authority, snapshot,
// the kernel pass, record/serve, the error ladder, clamping, stats, the ack)
// runs ONCE here. prepare-<wire>.ts become thin adapters over runLane.
//
// The hooks below are the SEAMS where a lane's wire format diverges from the
// shared spine. Every hook is OPTIONAL: a lane that omits it gets the shared
// default (the google lane, transcribed first, implements only the required
// methods). A lane that overrides one (anthropic's prompt-cache marks, its
// injectSystem, its nudge observability) supplies its own — the divergence is
// then visible in exactly one adapter instead of being smeared through a
// 1000-line prepare file.

import type http from "node:http";
import type { CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts, RenderStrategy } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import type { ProxyOptions } from "../config.js";
import type { RawStripCounts } from "../marker/engine.js";
import type { PendingRetrieval, Session } from "../session.js";
import type { Prepared } from "../server.js";
import type { DecideConfig } from "../nudge-decide.js";
import type { IncrProbeHit } from "./egress-incremental.js";
import type { WireProtocol } from "../util.js";
import type { CompressReasoningConfig } from "../reasoning-drop.js";
import type { LaneDecisions } from "./lane-decisions.js";

/** The wire-specific surface a lane adapter supplies. Everything the shared
 *  orchestration cannot know without the wire format. */
export interface WireLaneAdapter {
    readonly protocol: WireProtocol;
    /** renderTags strategy handed to the kernel. google pins "text-only" (#8523)
     *  unless the knob flips it; anthropic/openai use "text-plus-tool-result";
     *  responses also honors the compaction-trigger passthrough — each lane
     *  computes its own. */
    renderStrategy(): RenderStrategy;
    /** Output-budget clamp for the rebuilt body, when the lane clamps at all.
     *  anthropic does NOT clamp its outgoing body; google
     *  (generationConfig.maxOutputTokens), openai (dynamic max_completion_tokens|max_tokens)
     *  and responses (max_output_tokens) do. Absent → runLane skips the clamp entirely. */
    clampOutput?(a: ClampOutputCtx): void;
    /** imageReserveFor's wire argument. */
    readonly imageReserveWire: string;
    /** ACP-tag dialect token ("function" for google; the other lanes differ). */
    readonly dialect: "function" | "hybrid";
    /** Title-generation detection is per-wire: google keys off
     *  generationConfig.maxOutputTokens (the runLane default), openai/anthropic key off
     *  max_tokens, and responses has no title-gen concept (it uses isCompactionTrigger).
     *  isTitleGen gates the egress arm, fold reconciliation, detectAndRebase and stats. */
    isTitleGen?(a: { parsed: unknown }): boolean;
    /** Whether tool injection is gated on title-gen. google/openai: yes (shouldInject =
     *  injectTool && !isTitleGen && !zedLane). anthropic/responses: no (shouldInject =
     *  injectTool && !zedLane — the tool surface is independent of the title-gen check).
     *  Defaults to true. */
    readonly gateToolInjectOnTitleGen?: boolean;

    /** wire body -> core messages + the client's system text. */
    toCore(parsed: unknown, opts: { egressPlaneOn: boolean }): { msgs: BiliMessage[]; systemText: string };
    /** core messages -> the wire's conversation array (google contents / anthropic+openai messages / responses input).
     *  state carries the lane's post-kernel render state (e.g. anthropic's prompt-cache marks). */
    coreToWire(core: readonly BiliMessage[], opts: { model?: string; state?: LaneRenderState }): unknown;
    /** append a text block to the wire conversation (google merges into the trailing user turn; the others push). */
    appendNudge(contents: unknown, text: string, model?: string): unknown;
    /** assemble the outbound system from the ordered sysParts (+ keep the client's original object byte-stable when nothing was added).
     *  Used ONLY when assembleSystem is absent (the google lane's systemInstruction assembly).
     *  Lanes with assembleSystem (anthropic/openai/responses) omit this. */
    buildSystem?(a: { sysParts: string[]; clientSystem: string; parsed: Record<string, unknown> }): unknown;
    /** assemble the outbound request body from the rebuilt conversation + tools + system.
     *  log/sessionId are for the lane's diagnostic warns (anthropic's trailing-assistant /
     *  duplicate-output / thinking-pair warnings); lanes that do not warn ignore them. */
    buildBody(a: { parsed: unknown; contents: unknown; tools: unknown; system: unknown; log: (level: string, msg: string) => void; sessionId: string }): Record<string, unknown>;
    /** the tier-1 nudge-decision side request body (the model is asked whether to compress). */
    buildDecideSideBody(a: { parsed: unknown; contents: unknown; tools: unknown; system: unknown; promptText: string; maxTokens: number }): Record<string, unknown>;
    /** strip echoed ACP panels / marker reports off the inbound body (wire-specific walk). */
    stripMarkers(parsed: unknown): RawStripCounts;
    /** inject the model-side compress tool set into the wire tools array. */
    injectTools(a: { tools: unknown; specs: { name: string }[]; toolPrompts: unknown; ccrOn: boolean; externalOn: boolean }): unknown;
    /** the wire-shaped key identifying this request's conversation tail (resend detection). */
    egressTailKey(parsed: unknown): string;
    /** how many conversation elements the inbound body carries (fold reconcile input). */
    inboundMessageCount(parsed: unknown): number;
    /** the wire-specific tool name set for the active surface flags. */
    toolSpecs(a: { session: Session; absorbBlock: unknown; absorbActive: boolean; rulesActive: boolean; ccrOn: boolean; imageRescaleArmed: boolean; blockOpsActive: boolean }): { name: string }[];
    /** the wire's inbound conversation array (for the F-C re-decode and contents init). */
    inboundConversation(body: unknown): unknown;
    /** the protocol-specific extras merged into the returned Prepared. */
    buildPreparedExtra(a: LanePreparedExtra): Partial<Prepared>;

    // ---- optional seams: a lane overrides these when its wire diverges ----

    /** BEFORE anything else (before the msgid strip). Returns a Prepared to
     *  short-circuit the whole spine (anthropic's auto-mode classifier / Threads /
     *  global-scope passthroughs), or undefined to continue — and may mutate
     *  the inbound body in place first (anthropic's rewriteInboundThreadContinue). */
    preSpine?(a: LaneArgs): Prepared | undefined;
    /** override the kernel-pass options that differ per wire (anthropic's
     *  detectRewrite witness + retrievals arm + modelForDiag + foldWarnSuppressed).
     *  The shared default is detectRewrite { shouldRun: true, dshWitness: false },
     *  modelForDiag = model, foldWarnSuppressed = isTitleGen, no retrievals. */
    kernelOptions?(a: LaneArgs & { dshRebased: boolean }): { detectRewrite: { shouldRun: boolean; dshWitness: boolean }; retrievals?: boolean; modelForDiag?: string; foldWarnSuppressed?: boolean };
    /** assemble the outbound system when the lane does NOT use the shared
     *  sysParts assembly (anthropic's injectSystem, openai's injectOpenaiSystem).
     *  Returns the body system field, the outbound system TEXT (record/stats), and
     *  (for openai) the sysParts to inject into the wire conversation. */
    assembleSystem?(a: SystemAssemblyCtx): { systemOut: unknown; outboundSystem: string; sysParts?: string[]; sysNotes?: string[] };
    /** inject the system into the wire conversation AFTER coreToWire (openai: the
     *  system is a leading message, not a body field). */
    injectSystemIntoWire?(contents: unknown, sysParts: string[]): unknown;
    /** append the reconciled system notes (anthropic: insertBeforeTrailingSystemRun,
     *  only when the ledger did NOT serve; the shared default joins into the tail
     *  user turn via appendNudge). */
    appendSystemNotes?(a: AppendSystemNotesCtx): unknown;
    /** the lane's prompt-cache / cache-control marks (anthropic #1637/#8949).
     *  computeOn runs after the kernel pass (non-incremental) or after the
     *  ledger serve (incremental); stampSystem rewrites the body system field. */
    cacheMarks?: { computeOn(a: CacheMarksCtx): LaneCacheState; stampSystem(systemOut: unknown, state: LaneCacheState | undefined): unknown };
    /** observability after a nudge is injected (anthropic/openai emitNudgeInjected
     *  + nudgeDebugMeta). */
    nudgePostInject?(a: NudgePostInjectCtx): void;
    /** an extra wrap layer applied to the nudge text between withFirstSightDrain
     *  and withMarkerIntegrityNote (anthropic's withSummaryBudgetNote). Default:
     *  identity (the google lane applies no budget note). */
    nudgeBudgetNote?(a: { text: string; externalOn: boolean }): string;
    /** render + attach the retrieval notes after the nudge block (anthropic/openai). */
    retrievalNotes?(a: RetrievalNotesCtx): { contents: unknown; attachedRetrievalNoteIds: string[] };
    /** the lane's billed-caliber stats (anthropic/openai/responses carry the
     *  upper-bound local-input estimate + probe membership; the shared default is
     *  the google text-estimate). */
    recordStats?(a: StatsCtx): void;
    /** the msgid pin block (anthropic #4491/#4316/#6785: inline pin + seq stamps
     *  + observation + incremental fallback + mode header). Returns the (possibly
     *  re-pinned) messages and the mode headers. The hook owns its OWN gate order
     *  (anthropic checks pluginMode before the rollout flag before the egress gate). */
    msgidPin?(a: MsgidPinCtx): { msgs: BiliMessage[]; msgidModeHeaders: Record<string, string> | undefined };
    /** the value noteSystemPromptFingerprint hashes (#1921). Most lanes hash the
     *  toCore systemText; anthropic hashes the RAW client system object. Default: systemText. */
    fingerprintSystem?(a: { parsed: Record<string, unknown>; systemText: string; clientSystem: string }): unknown;
    /** #3222 reasoning-drop config, computed on the rendered view BEFORE the kernel
     *  pass (anthropic/openai/responses; google omits — it has no reasoning blocks). */
    computeReasoningBlank?(a: { renderMsgs: CoreMessage[]; reasoning: CompressReasoningConfig | undefined; session: Session; upstreamOrigin: string; parsed: Record<string, unknown> }): { enabled: boolean; threshold: number; tail: boolean } | undefined;
    /** openai/responses watermark fastpath (#5403/#8966): runs right after the
     *  msgid strip + isTitleGen, BEFORE the inbound-count/contents reads. May swap
     *  the (materialized) body, override the inbound count, short-circuit with a
     *  Prepared, or throw (DeltaReanchorError). The returned opaque `state` is
     *  handed to responseHeaders at the end. google/anthropic omit this. */
    preprocess?(a: PreprocessCtx): { parsed?: unknown; inboundMessageCount?: number; state?: unknown; earlyReturn?: Prepared } | void;
    /** the lane's final response headers beyond the egress ack (openai's watermark
     *  finalize: finalizeWatermarkTurn + the #6785 msgid-mode header). Seeds
     *  responseExtraHeaders (the egress ack rides over it). google/anthropic omit
     *  (anthropic's mode header rides the msgidPin hook instead). */
    responseHeaders?(a: ResponseHeadersCtx): Record<string, string> | undefined;
}

/** Context for the msgidPin hook. */
export interface MsgidPinCtx {
    msgs: BiliMessage[];
    incomingMsgIds: unknown;
    incomingMsgSeqs: unknown;
    sessionId: string;
    session: Session;
    log: (level: string, msg: string) => void;
    pluginMode: boolean;
    /** true when the egress plane is on (the pin is removed under egress, #8804). */
    egressPlaneOn: boolean;
    parsed: Record<string, unknown>;
}

/** The per-request render state the spine threads to coreToWire (anthropic's
 *  prompt-cache marks). google leaves it undefined. */
export interface LaneRenderState {
    cacheMarks?: Map<string, { type: "ephemeral" }>;
    clientCacheControls?: Map<string, unknown>;
}

/** What the cacheMarks hook computes (anthropic's computeMarksOn result). */
export interface LaneCacheState {
    marks?: Map<string, { type: "ephemeral" }>;
    clientCacheControls?: Map<string, unknown>;
}

/** Context for the cacheMarks.computeOn hook (everything the anthropic
 *  computeMarksOn closure captures). */
export interface CacheMarksCtx {
    view: CoreMessage[];
    attachedRetrievals: PendingRetrieval[];
    session: Session;
    parsed: Record<string, unknown>;
    pluginMode: boolean;
}

/** Context for the assembleSystem hook (everything injectSystem / injectOpenaiSystem need). */
export interface SystemAssemblyCtx {
    clientSystem: string;
    prompts: Prompts;
    surface: PackSurface;
    config: Config;
    /** the ccr-adjusted loop config (anthropic feeds this to injectSystem as its config). */
    loopConfig: Config;
    laneDecisions: LaneDecisions;
    renderStrategy: RenderStrategy;
    processedMessages: CoreMessage[];
    parsed: Record<string, unknown>;
    visibilityMarkers: boolean;
    isTitleGen: boolean;
    pluginMode: boolean;
    session: Session;
    log: (level: string, msg: string) => void;
    sessionId: string;
    upstreamOrigin: string;
    model: string | undefined;
    opts: ProxyOptions;
}

/** Context for appendSystemNotes. */
export interface AppendSystemNotesCtx {
    contents: unknown;
    sysNotes: string[];
    model: string | undefined;
    /** true when serveFromLedger returned null (the kernel output is the outbound). */
    servedFromLedger: boolean;
}

/** Context for nudgePostInject (observability after a successful nudge append). */
export interface NudgePostInjectCtx {
    kind: "fallback" | "decide" | "legacy";
    text: string;
    nudge: NudgeDecision;
    contents: unknown;
    /** the conversation BEFORE the nudge was appended — anthropic's
     *  nudgeDebugMeta computes the turnKey from the pre-nudge array so it stays
     *  stable across the turn's re-injections (#326 parity). */
    preContents: unknown;
    sessionId: string;
}

/** Context for retrievalNotes. */
export interface RetrievalNotesCtx {
    contents: unknown;
    sessionId: string;
    session: Session;
}

/** Context for recordStats (the lane's billed-caliber stats). */
export interface StatsCtx {
    sessionId: string;
    processedMessages: CoreMessage[];
    originalMessages: CoreMessage[];
    systemOut: unknown;
    outboundSystem: string | undefined;
    toolsOut: unknown;
    rebuilt: Record<string, unknown>;
    opts: ProxyOptions;
    upstreamOrigin: string;
    isTitleGen: boolean;
    incomingMsgIds: unknown;
    session: Session;
    model: string | undefined;
}

/** Context handed to buildPreparedExtra so each lane can stamp its own fields. */
export interface LanePreparedExtra {
    sessionId: string;
    processedMessages: CoreMessage[];
    originalMessages: CoreMessage[];
    judgeBaseline: readonly CoreMessage[] | undefined;
    stream: boolean;
    compressInjected: boolean;
    pluginMode: boolean;
    mcpDialectNote: boolean;
    nudge: NudgeDecision | undefined;
    nudgeOutcome: Prepared["nudgeOutcome"];
    nudgeStampsBefore: Prepared["nudgeStampsBefore"];
    prompts: Prompts;
    surface: PackSurface;
    systemNotes: string[];
    renderStrategy: RenderStrategy;
    clientSystem: string;
    model: string | undefined;
    /** the parsed wire body (anthropic reads .system for the anthropicSystem passthrough). */
    parsed: Record<string, unknown>;
    /** the resolved lane decisions (anthropic reads .billingBlockWanted for the billing block). */
    laneDecisions: LaneDecisions;
    /** the kernel's attached retrievals (anthropic/openai retrieval surface). */
    attachedRetrievals?: PendingRetrieval[];
    /** the retrieval-note ids attached to the outbound (retrievalNotes hook). */
    attachedRetrievalNoteIds?: string[];
    /** the lane's prompt-cache marks (anthropic). */
    cacheMarks?: Map<string, { type: "ephemeral" }>;
    /** the lane's client-side cache controls (anthropic). */
    clientCacheControls?: Map<string, unknown>;
    /** #3222: the reasoning-drop config computed on the rendered view. */
    reasoningBlank?: { enabled: boolean; threshold: number; tail: boolean };
    /** #6785: the msgid-mode header (anthropic). */
    msgidModeHeaders?: Record<string, string>;
}

/** Context for the optional per-lane output-budget clamp (clampOutput hook). */
export interface ClampOutputCtx {
    rebuilt: Record<string, unknown>;
    req: http.IncomingMessage;
    parsed: unknown;
    opts: ProxyOptions;
    config: Config;
    session: Session;
    /** lane-specific system text the clamp prices. google/openai price the CLIENT system
     *  (googleClientSystem / openaiSystemText); responses prices its projection systemParts.
     *  Each adapter picks; runLane also hands over the raw clientSystem for the client-pricing lanes. */
    systemText: string;
    /** the client's own system text (runLane clientSystem == googleClientSystem / openaiSystemText),
     *  for the lanes whose clamp prices the client system rather than the outbound join. */
    clientSystem: string;
    toolsOut: unknown;
    processedMessages: CoreMessage[];
    nativeWindow: number;
    upstreamOrigin: string | undefined;
    /** openai/responses billing upstream (billingUpstream ?? upstreamOrigin); absent for google/anthropic. */
    billingUpstream?: string;
    model: string | undefined;
    sessionId: string;
    log: (level: string, msg: string) => void;
}

/** The arguments every prepare-<wire> entry point receives (identical across lanes). */
export interface LaneArgs {
    parsed: unknown;
    opts: ProxyOptions;
    core: CompressionCore;
    config: Config;
    prompts: Prompts;
    surface: PackSurface;
    log: (level: string, msg: string) => void;
    session: Session;
    pluginMode: boolean;
    internalFallback: boolean;
    nativeWindow: number;
    model: string | undefined;
    stream: boolean;
    visibilityMarkers: boolean;
    upstreamOrigin: string;
    /** openai/responses billing upstream (billingUpstream ?? upstreamOrigin); absent for google/anthropic. */
    billingUpstream?: string;
    req: http.IncomingMessage;
    decide?: DecideConfig;
    isReprepare: boolean;
    incrHit?: IncrProbeHit;
    /** #3222 reasoning-drop config (anthropic/openai/responses; google omits). */
    reasoning?: CompressReasoningConfig;
    /** the resolved model id for diagnostics (anthropic passes resolvedModel). */
    resolvedModel?: string;
    /** openai/responses: the raw request body text. The watermark fastpath
     *  (#5403/#8966) decodes from here when the deferred-parse gate left the
     *  conversation array as a null marker. Absent for google/anthropic. */
    bodyText?: string;
    /** openai/responses: true when the deferred-parse gate skipped the full
     *  JSON.parse (the conversation array is a null marker, not yet materialized). */
    bodyParseDeferred?: boolean;
}

/** Context for the preprocess hook (openai/responses watermark fastpath). Runs
 *  after the msgid strip + isTitleGen; may materialize the deferred body. */
export interface PreprocessCtx {
    parsed: unknown;
    req: http.IncomingMessage;
    opts: ProxyOptions;
    session: Session;
    pluginMode: boolean;
    upstreamOrigin: string;
    isTitleGen: boolean;
    bodyText: string | undefined;
    bodyParseDeferred: boolean;
}

/** Context for the responseHeaders hook (openai watermark finalize). */
export interface ResponseHeadersCtx {
    /** the opaque state the preprocess hook returned (the watermark outcome). */
    state: unknown;
    sessionId: string;
}
