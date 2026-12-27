// src/server/lane-runtime.ts — the shared request-pipeline contract (#9174 item-4).
//
// ONE spine (lane-run.ts runLane) for all four wire lanes. A lane adapter is
// TWO conversions plus minimal metadata:
//   toCore(parsed)            wire -> core   (input conversion)
//   toWire({core, ...})       core -> wire   (output conversion; produces the
//                                             COMPLETE body — system/tools/nudge
//                                             placement is the lane's own)
// Everything protocol-agnostic — the kernel pass, egress authority, system-prompt
// assembly, the nudge decision, clamping, stats, the error ladder, the ack —
// runs ONCE in runLane. The four prepare-<wire>.ts files collapse to thin
// shells over runLane.

import type http from "node:http";
import type { CompressionCore, Config, CoreMessage, PackSurface, Prompts, RenderStrategy, ToolPrompts } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import type { ProxyOptions } from "../config.js";
import type { Session } from "../session.js";
import type { Prepared } from "../server.js";
import type { DecideConfig } from "../nudge-decide.js";
import type { IncrAssembledView, IncrProbeHit } from "./egress-incremental.js";
import type { EgressPendingTurn } from "./egress-pending.js";
import type { WireProtocol } from "../util.js";
import type { CompressReasoningConfig } from "../reasoning-drop.js";
import type { LaneDecisions } from "./lane-decisions.js";
import type { OutputBudgetField } from "./budget.js";
import type { ConversationIdentity } from "../session-id.js";

/** Per-request inputs to runLane. */
export interface LaneArgs {
    parsed: unknown;
    req: http.IncomingMessage;
    opts: ProxyOptions;
    core: CompressionCore;
    config: Config;
    prompts: Prompts;
    surface: PackSurface | undefined;
    log: (level: string, msg: string) => void;
    session: Session;
    pluginMode: boolean;
    internalFallback: boolean;
    nativeWindow: number;
    model: string | undefined;
    stream: boolean;
    visibilityMarkers: boolean;
    upstreamOrigin: string;
    billingUpstream?: string;
    decide?: DecideConfig;
    isReprepare: boolean;
    incrHit?: IncrProbeHit;
    reasoning?: CompressReasoningConfig;
    resolvedModel?: string;
    /** #2218 restoration: the ingress-computed conversation identity for this
     *  request (responses lane only — the outbound pck gate consults it for
     *  the stateless-codex injection; undefined for every other lane). */
    identity?: ConversationIdentity;
    /** #9389: the client-compaction form detected at the client entry
     *  (trigger/prompt), protocol-neutral: a compaction turn skips the
     *  compaction archive and the plugin-fold reconcile because its history
     *  is about to be replaced by the forge, not folded into. Undefined for
     *  every ordinary turn. */
    compactionForm?: "trigger" | "prompt";
    /** zed cloud-wire lane: tool-injection suppression is a CLIENT-ENTRY fact (the zed lane
     *  rides NDJSON byte-passthrough — its model-side compress surface is off):
     *  the client entry (handle.ts) resolves the wire family and publishes the
     *  fact here, so the spine never reads a client marker header. Undefined
     *  for every ordinary client. */
    noToolInject?: boolean;
}

/** #1637/#6861: protocol-specific cache-control mark computation. Only the
 *  anthropic wire carries cache_control breakpoints; the other lanes leave
 *  computeCacheMarks undefined. `marks` = bili's cumulative breakpoints;
 *  `clientControls` = the client's own harvested map (pinned in proxy mode).
 *  marks === undefined ⇒ client-managed: the client's controls win, bili
 *  adds no breakpoints (WC-010's combined budget). */
export interface CacheMarksArgs {
    /** the exact core toWire will render (marks are keyed by message id). */
    core: BiliMessage[];
    parsed: Record<string, unknown>;
    session: Session;
    pluginMode: boolean;
}
export interface CacheMarksOutcome {
    marks: Map<string, { type: "ephemeral" }> | undefined;
    clientControls: Map<string, unknown>;
}

/** Everything toWire (the output conversion) needs to produce the COMPLETE wire
 *  body. The nudge text is the protocol-agnostic decision runLane already made;
 *  the lane only places it (google merges the trailing user turn, the rest append). */
export interface ToWireArgs {
    core: BiliMessage[];
    /** #9229/#9376 flow-authority: the ONE system head for this turn, as a
     *  string — the flow table's system row when the table served the turn
     *  (the lane renders it as the whole system head; the table is the
     *  authority, nothing is re-stitched), otherwise the turn's own assembled
     *  head (egress off / title-gen / record gate). ALWAYS defined (#9376):
     *  no undefined ⇒ no legacy client-head assembly, no dynamic fallback.
     *  "" means the table's truth: this session has no system. */
    flowSystem: string;
    /** #1637/#6861: cache-control mark outcome (anthropic only). Undefined
     *  when the lane manages no marks or the kernel pass failed (the body
     *  forwards unchanged — no marks, no stamping). */
    cacheMarks?: CacheMarksOutcome;
    nudgeText: string | undefined;
    model: string | undefined;
    tools: unknown;
    parsed: Record<string, unknown>;
    session: Session;
    stream: boolean;
    opts: ProxyOptions;
    config: Config;
    upstreamOrigin: string;
    /** #2218 wire-finalization inputs: the prompt_cache_key policy lives in the
     *  OUTBOUND adapters (the spine never names a protocol), so the adapters
     *  need the request headers + billing upstream + identity to resolve it.
     *  Optional so direct-toWire unit tests stay valid; the spine always
     *  passes all three. */
    headers?: http.IncomingHttpHeaders;
    billingUpstream?: string;
    identity?: ConversationIdentity;
    /** #762/#9436: the strict-echo decision, resolved ONCE per turn by the
     *  spine (lane-run) and handed down — the same resolved fact the decide
     *  side-body receives via DecideSideBodyArgs. Adapters consume it; they
     *  never re-derive it (single source of truth: one evaluation of
     *  isStrictReasoningEcho per turn, not one per adapter). */
    strictEchoArmed: boolean;
    log: (level: string, msg: string) => void;
    /**
     * Protocol-specific state produced by `toCore` and handed back to
     * `toWire` (the responses lane carries its full projection + original
     * messages here for the wire rebuild + ordering repair). Opaque to the
     * orchestrator; the other lanes leave it undefined.
     */
    laneState?: unknown;
    /**
     * #9214/#9382: the outbound relay decision for THIS turn, as resolved by
     * the outbound adapter's relayOutbound hook (anthropic: threads;
     * responses: delta lane). Opaque plumbing: the spine carries it through
     * untouched and names no arm; each adapter reads only its own. Undefined
     * for every non-relay turn.
     */
    relay?: Pick<LaneRelayDecision, "threads" | "tailDelta">;
}

/** Protocol-specific tool construction (the tool OBJECTS differ per wire). */
export interface BuildToolsArgs {
    tools: unknown;
    session: Session;
    absorbBlock: { toolName?: string } | undefined;
    absorbActive: boolean;
    rulesActive: boolean;
    imageRescaleArmed: boolean;
    blockOpsActive: boolean;
    toolPrompts: ToolPrompts | undefined;
    externalOn: boolean;
}

/** The nudge-decide side request body (protocol-specific shape). */
export interface DecideSideBodyArgs {
    parsed: Record<string, unknown>;
    core: BiliMessage[];
    tools: unknown;
    systemText: string;
    promptText: string;
    maxTokens: number;
    // #9209: the google lane's side-body render needs the target model to keep
    // Claude-family targets responses-first (see normalizeGoogleUserPartOrder).
    model: string | undefined;
    // #762/#1479 strict-echo repair inputs (#9436 reconnect): the decide side
    // call shares the main request's upstream, so the openai/responses builders
    // apply the SAME conversation-array repair the outbound toWire path applies.
    // This struct carries no session/upstreamOrigin to derive the criterion
    // from, so the orchestrator passes the resolved fact (evaluated once per
    // turn in lane-run) plus the log sink for the repair's diagnostic line.
    strictEchoArmed: boolean;
    log: (level: string, msg: string) => void;
    sessionId: string;
}

/** Protocol-specific kernel-pass options the shared spine cannot guess. */
interface KernelOptionsArgs {
    dshRebased: boolean;
    isCompactionTrigger: boolean;
    model: string | undefined;
    resolvedModel: string | undefined;
    parsed: Record<string, unknown>;
    reasoning: CompressReasoningConfig | undefined;
    renderMsgs: BiliMessage[];
    session: Session;
    upstreamOrigin: string;
    isTitleGen: boolean;
}
interface KernelOptions {
    detectRewrite?: { shouldRun: boolean; dshWitness: boolean };
    retrievals?: boolean;
    modelForDiag?: string;
    compactionTrigger?: boolean;
    foldWarnSuppressed?: boolean;
    reasoningBlank?: { enabled: boolean; threshold: number; tail: boolean };
}

/** Extra Prepared fields a lane contributes (relay.ts reads these per wire). */
export interface LanePreparedExtra {
    sessionId: string;
    processedMessages: CoreMessage[];
    originalMessages: CoreMessage[];
    judgeBaseline: readonly CoreMessage[] | undefined;
    stream: boolean;
    compressInjected: boolean;
    pluginMode: boolean;
    laneDecisions: LaneDecisions;
    renderStrategy: RenderStrategy;
    clientSystem: string;
    model: string | undefined;
    parsed: Record<string, unknown>;
    reasoningBlank: { enabled: boolean; threshold: number; tail: boolean } | undefined;
    /** #1637/#6861/#2499: the cache-mark outcome handed to relay for the
     *  round-2 compress-loop rebuild (anthropic only). */
    cacheMarks?: CacheMarksOutcome;
    /** #9443: protocol-specific state carried from toCore (responses has the
     *  wire projection here); lets buildPreparedExtra surface it onto Prepared
     *  without the spine naming a protocol. Undefined on the other lanes. */
    laneState?: unknown;
    /** #9441: opts + upstreamOrigin let the OUTBOUND adapter resolve the compress
     *  protocol (marker vs tools) for its own text-coalescing decision, so the
     *  spine never names a protocol (#9461 lane-spine hygiene). */
    opts: ProxyOptions;
    upstreamOrigin: string;
}

/** #9214/#9382: the outbound relay decision inputs (incremental-resend turns). */
export interface RelayOutboundArgs {
    session: Session;
    parsed: Record<string, unknown>;
    view: IncrAssembledView;
}

/** #9214/#9382: the outbound relay decision — resolved by the OUTBOUND adapter
 *  (relayOutbound); the spine never names a relay protocol. commitReanchor lets
 *  the adapter set its own fold-flag clear on the pending egress handle at the
 *  res-done commit (the handle carries the intent so a failed forward leaves
 *  the flag set and the retry re-CREATEs). */
export interface LaneRelayDecision {
    threads?: { mode: "create" | "continue"; previousMessageId?: string; tailFrom?: number };
    tailDelta?: { mode: "create" | "continue"; previousResponseId?: string; tailFrom?: number };
    reanchored: boolean;
    commitReanchor?: (handle: EgressPendingTurn) => void;
}

/** #9493: egress-plane identity restamp hook. Under the egress plane the
 *  kernel's id space is r<rid> — ingressEgressRows stamps every row BEFORE the
 *  kernel sees it — while a lane's inbound conversion mints id-less rows
 *  (#8949, egressPlaneOn). Lane state whose OUTBOUND reconstruction joins on
 *  core ids (the responses projection <-> kernel-row joins in
 *  patchResponsesInput / boundProjection / repairResponsesAssistantOrdering)
 *  must re-key itself to the stamped view, or every join misses and the wire
 *  DUPLICATES every layout slot (the phantom copies of #9493). The spine
 *  supplies exactly the positional correspondences it holds — pre-swap core,
 *  swap output, pre-stamp view, stamped view — and stays protocol-neutral: it
 *  never names what the lane re-keys, and a lane whose outbound does not join
 *  on ids simply does not implement this. Every arrow the spine hands over is
 *  1:1 same-order; a lane that cannot honour a row's correspondence must fail
 *  loud rather than silently duplicate (rule 0). */
export interface LaneRidRestamp {
    restampRids(args: {
        /** The core array the lane handed the spine out of toCore (the lane's
         *  id-minting conversion output; for responses this is projection.msgs
         *  itself, the same array reference). */
        originalCore: readonly BiliMessage[];
        /** The egress-authority swap output when one was consumed (positionally
         *  1:1 with originalCore — every input row yields exactly one output
         *  row), else null. */
        swapped: readonly BiliMessage[] | null;
        /** The exact array passed into stampEgressRids (post-swap,
         *  post-snapshot-view). */
        view: readonly BiliMessage[];
        /** The stampEgressRids output (positionally 1:1 with view). */
        stamped: readonly BiliMessage[];
    }): void;
}

/** The wire adapter = the PLUGIN surface: TWO conversions (toCore in, toWire
 *  out) + minimal metadata + per-wire hooks. A protocol is added ONLY by
 *  registering a new adapter in the CONVERTERS registry — the spine
 *  (lane-run.ts) contains no protocol branch and no client branch: every
 *  wire-specific judgment (title-gen budget, prompt_cache_key policy, relay
 *  shaping, compaction trigger) is resolved by the adapter itself, and every
 *  client-specific fact (zed byte-passthrough) is published by the client
 *  entry as a LaneArgs field. No orchestration lives here — that is runLane's
 *  single job. */
export interface WireLaneAdapter {
    readonly protocol: WireProtocol;
    /** prompt dialect for buildAcpTagsOnlyPrompt / buildBlockOpsSystemPrompt. */
    readonly dialect: "function" | "hybrid";
    readonly imageReserveWire: WireProtocol;
    /** the wire's conversation field — runLane derives the inbound conversation,
     *  the message count, and the egress tail key from it. */
    readonly conversationField: "messages" | "contents" | "input";
    /** renderTags strategy handed to the kernel. */
    renderStrategy(a: { isCompactionTrigger: boolean }): RenderStrategy;
    /** responses-only: whether this request is a compaction trigger. */
    compactionTrigger?(parsed: unknown): boolean;
    /** title-gen detection — EVERY adapter owns its wire's budget field
     *  (openai/anthropic: max_tokens<=200; google: generationConfig;
     *  responses: max_output_tokens). Required: the spine never defaults a
     *  wire shape. */
    isTitleGen(parsed: unknown): boolean;
    /** whether tool injection gates on !isTitleGen (defaults true). */
    readonly gateToolInjectOnTitleGen?: boolean;
    /** output-budget clamp field (omitted = the lane never clamps, e.g. anthropic). */
    clampPath?(parsed: unknown): OutputBudgetField | undefined;
    /** protocol-specific kernel-pass options. */
    kernelOptions?(a: KernelOptionsArgs): KernelOptions;
    /** cache-control marks (anthropic only — the wire with cache_control
     *  breakpoints; the other lanes leave it undefined). */
    computeCacheMarks?(a: CacheMarksArgs): CacheMarksOutcome;
    /** #9214/#9382: the outbound relay decision for incremental-resend turns
     *  (anthropic: threads; responses: delta lane). The spine calls it when an
     *  incrView exists and forwards the result to toWire; adapters that own no
     *  relay leave it undefined. */
    relayOutbound?(a: RelayOutboundArgs): LaneRelayDecision | undefined;
    // — the two conversions —
    toCore(parsed: unknown, opts: { egressPlaneOn: boolean }): { msgs: BiliMessage[]; systemText: string; laneState?: unknown };
    toWire(a: ToWireArgs): Record<string, unknown>;
    // — protocol-specific construction (not orchestration) —
    buildTools(a: BuildToolsArgs): unknown[] | undefined;
    buildDecideSideBody?(a: DecideSideBodyArgs): Record<string, unknown>;
    buildPreparedExtra(a: LanePreparedExtra): Partial<Prepared>;
}
