// src/server/lane-runtime.ts — the shared request-pipeline orchestration (#9174 item-4).
//
// One spine for all four wire lanes. The protocol-specific bits (wire<->core
// conversion, body/system/nudge assembly, tool specs, wire-shaped keys) live in
// a WireLaneAdapter; everything protocol-agnostic (egress authority, snapshot,
// the kernel pass, record/serve, the error ladder, clamping, stats, the ack)
// runs ONCE here. prepare-<wire>.ts become thin adapters over runLane.

import type http from "node:http";
import type { CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, Prompts, RenderStrategy } from "acp-kernel";
import type { OutputBudgetField } from "./budget.js";
import type { BiliMessage } from "acp-kernel/wire";
import type { ProxyOptions } from "../config.js";
import type { RawStripCounts } from "../marker/engine.js";
import type { Session } from "../session.js";
import type { Prepared } from "../server.js";
import type { DecideConfig } from "../nudge-decide.js";
import type { IncrProbeHit } from "./egress-incremental.js";
import type { WireProtocol } from "../util.js";

/** The wire-specific surface a lane adapter supplies. Everything the shared
 *  orchestration cannot know without the wire format. */
export interface WireLaneAdapter {
    readonly protocol: WireProtocol;
    /** renderTags strategy handed to the kernel. google pins "text-only" (#8523)
     *  unless the knob flips it; anthropic/openai use "text-plus-tool-result";
     *  responses also honors the compaction-trigger passthrough — each lane
     *  computes its own. */
    renderStrategy(): RenderStrategy;
    /** dotted path clampOutgoingOutput writes the output ceiling to. */
    readonly clampPath: OutputBudgetField;
    /** imageReserveFor's wire argument. */
    readonly imageReserveWire: string;
    /** ACP-tag dialect token ("function" for google; the other lanes differ). */
    readonly dialect: "function" | "hybrid";
    /** wire body -> core messages + the client's system text. */
    toCore(parsed: unknown, opts: { egressPlaneOn: boolean }): { msgs: BiliMessage[]; systemText: string };
    /** core messages -> the wire's conversation array (google contents / anthropic+openai messages / responses input). */
    coreToWire(core: readonly BiliMessage[], opts: { model?: string }): unknown;
    /** append a text block to the wire conversation (google merges into the trailing user turn; the others push). */
    appendNudge(contents: unknown, text: string, model?: string): unknown;
    /** assemble the outbound system from the ordered sysParts (+ keep the client's original object byte-stable when nothing was added). */
    buildSystem(a: { sysParts: string[]; clientSystem: string; parsed: Record<string, unknown> }): unknown;
    /** assemble the outbound request body from the rebuilt conversation + tools + system. */
    buildBody(a: { parsed: unknown; contents: unknown; tools: unknown; system: unknown }): Record<string, unknown>;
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
    req: http.IncomingMessage;
    decide?: DecideConfig;
    isReprepare: boolean;
    incrHit?: IncrProbeHit;
}
