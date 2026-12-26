import { ACP_RETIRE_TOOL_NAME, ACP_RESTORE_TOOL_NAME, ACP_REWRITE_TOOL_NAME, BLOCKED_REF, BLOCK_OP_TOOL_NAMES, COMPRESS_TOOL_NAME, type CompressionCore, type Config, type CoreMessage, type NudgeDecision, type ToolPrompts, applyAcpToolOverrides, countMessageTokens, indexToRef, isRenderedSummaryMessage, prune } from "acp-kernel";
import { egressPlaneGateOn, imageRescaleEnabled, publicSnapshotCapBytes } from "./knobs.js";
import { buildStatusPanel } from "acp-kernel/panel";
import { fileURLToPath } from "node:url";
import type { ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { CORRUPT_SIBLING_CAP, getStore, pruneCorruptSiblings, storageStatusLabel, kvStore } from "./persist.js";
import { rebuildCoreFromLog } from "./storage/egress-serve.js";
import { EgressInvariantFaultError, recordEgressFoldDelta, EGRESS_SYSTEM_MSGID, isEgressRecordingFault } from "./storage/egress-record.js";
import { THREADS_REANCHOR_KEY } from "./server/threads-lane.js";
import { RESPONSES_REANCHOR_KEY } from "./server/responses-delta-lane.js";
import { EgressFullTableLoadError, EgressStateCorruptError } from "./storage/egress-state.js";
import { stampFlowNumbers, egressBlockLedgerFor, egressTruncationRids, foldReasoningReclaimRids } from "./server/egress-lane-io.js";
import { renderAnchorTag } from "./server/egress-anchor.js";
import { EGRESS_LAST_ANCHOR_KEY } from "./server/egress-incremental.js";
import { acquireInFlight, createSession, getSessionAsync, publishForkSession, diagnoseSuccessWithoutUsage, effectiveConfig, findSessionByCanonicalId, listSessions, markCompactionBoundary, markDirty, noteAbortedTurn, noteTruncatedUpstream, peekSession, releaseInFlight, releaseNudgeHold, statusInputBaseline, syncCarrierRidsFromLedger, withSessionLock, type Session } from "./session.js";
import { isResponsesTurnSeparatorId } from "./turn-separator.js";
import { clientConversationHeader } from "./session-id.js";
import { buildContextView } from "./context-view.js";
import { ABSORB_TOOL_NAME, BILI_ACP_TOOLS_ANTHROPIC, BILI_ACP_TOOLS_OPENAI, BILI_ACP_TOOLS_RESPONSES, PROXY_TOOL_NAMES, READ_ORIGINAL_IMAGE_TOOL, READ_ORIGINAL_IMAGE_TOOL_NAME, READ_ORIGINAL_IMAGE_TOOL_OPENAI, READ_ORIGINAL_IMAGE_TOOL_RESPONSES, RULE_TOOL, RULE_TOOL_NAME, RULE_TOOL_OPENAI, RULE_TOOL_RESPONSES, SEARCH_CONTEXT_TOOL_NAME, absorbToolsFor, blockOpsTools, withAcpNotes, withAcpNotesOpenAI } from "./compress-tool.js";
import { blockOpsEnabled, effectiveBlockOpsConfig } from "./acp-block-ops.js";
import { externalSummaryEnabled, externalSummaryMaxToolDurationMs, withExternalSummaryTools } from "./external-summary-surface.js";
import { salvageCompressArgs } from "./plugin-compress-salvage.js";
import { absorbEnabled, effectiveAbsorbConfig, isProxyToolFor } from "./absorb.js";
import { effectiveRulesEnabled, rulesEnabled } from "./rules-feature.js";
import { executeProxyToolAsync } from "./loop/core.js";
import { buildMessageItemSequence, buildReasoningItemSequence } from "./loop/adapter-responses.js";
import type { ProxyToolResult } from "./proxy-tool-result.js";
import { normalizeSseLineEndings, finalizeSseLineEndings } from "./sse-util.js";
import { composeStreamFilters, containsBiliInternalText, containsEchoResidue, containsMarkerLineText, containsRenderTagText, containsToolCallEmissionText, containsToolCallXmlFragment, createBiliArtifactFilter, createIdentityStreamFilter, createMarkerLineFilter, createTagEchoFilterGated, isOrphanMarkupText, mayStartBiliInternal, mayStartDegenerateRenderTag, mayStartMarkerLine, mayStartRenderTag, mayStartToolCallEmission, stripAcpTags, stripAnthropicText, stripOpenaiChatText, stripResponsesText, tagEchoStripArmed, type TagEchoFilter } from "./loop/tag-echo-filter.js";
import { log as loggerLog } from "./logger.js";
import { scanModelOutputForPhantomAttachments } from "./phantom-attachment.js";
import { formatProtectedMass, uncoveredAudit, type ProtectedMassLedger } from "./uncovered.js";
import { emitStreamError, emitUpstreamTruncation } from "./stream-error.js";
import type { TruncationDiag } from "./stream-error.js";
import { recordAttributionReport } from "./server/attribution-status.js";
import type { HandoffReply } from "./server/handoff-response.js";
import { captureHandoffJson, HANDOFF_REPLY_MAX_BYTES } from "./server/handoff-response.js";
import { appendAnchorToWire, prependAcpTagToWire, prependResponsesTextTag, shiftResponsesCitation } from "./server/acp-tag-wire.js";

/** #2328 Q2: what the pipes know about the upstream HTTP response whose body
 *  they are piping — threaded in by server.ts so the truncation diag can cite
 *  status/content-type without the pipes holding the Response object. */
export interface UpstreamMeta {
    status?: number;
    contentType?: string;
    requestId?: string;
    opencodeLogId?: string;
    cfRay?: string;
}

/** #2328 Q4: does the dangling partial event left at a cut carry the opening
 *  bytes of the wire's own terminal? Factual byte evidence only — this never
 *  guesses about frames that parsed but were classified otherwise. */
function tailLooksTerminal(tail: string, protocol: WireProtocol | "responses"): boolean {
    // [DONE] torn anywhere past `data: [DO` is still recognizable as the
    // terminal byte arriving.
    if (/^data: \[DO/.test(tail)) return true;
    if (protocol === "anthropic") return /event: message_stop/.test(tail.slice(0, 64)) || /"type"\s*:\s*"message_stop"/.test(tail);
    if (protocol === "openai") {
        // `"finish_reason":null` rides EVERY chat chunk — only a quoted
        // (non-null) value counts, which is the final chunk's signature.
        return /"finish_reason"\s*:\s*"/.test(tail);
    }
    if (protocol === "google") {
        // finishReason only ever appears on Gemini's terminal chunk.
        return /"finishReason"\s*:\s*"/.test(tail);
    }
    // responses: the completion-family event is the terminal.
    return /event: response\.(?:completed|failed|incomplete)/.test(tail.slice(0, 64)) ||
        /"type"\s*:\s*"response\.(?:completed|failed|incomplete)"/.test(tail);
}
import { degenerateTurnWarning, endsWithAnnouncement, endsWithDraftClose, requestExpectsProseSummary } from "./degenerate-turn.js";
import { noteZeroOutputTurn, clearZeroOutputTurn } from "./session-self-heal.js";
import { getChangelog, latestChangelog, warmChangelogOnce } from "./web/changelog.js";
import { warmBlogRefreshOnce } from "./web/blog-refresh.js";
import { PANEL_BOX_FOOTER } from "./acp-panel.js";
import { excludeDeadRefRanges } from "./acp-status.js";
import { describeAdvisory, getAdvisoryState } from "./advisory.js";
import { describeUpdateReady, getUpdateVisibility } from "./update-notes.js";
import { warnCacheCollapse } from "./cache-warn.js";
import { currentContextObservation, recordContextObservation, settleUsageReport } from "./cache-ledger.js";
import { billOutputUsage } from "./billing.js";
import { promptInputTotal, declaredInclusiveFromUsage, lastIterationContext, type WireProtocol } from "./util.js";
import { stateDir } from "./paths.js";
import { lookupToolUseIdSession, lookupToolWitness, normalizeToolName, recordToolUseId, recordToolWitness } from "./tool-ring.js";
import { awaitDrain } from "./server/stream-io.js";
import { incomingCoreMessages, seedTimestampsFromParent } from "./fork-adoption.js";
import { BUILD_COMMIT } from "./version.js";
import { isExternalSummaryBlock } from "./external-summary-marker.js";

// The proxy's own version, read from package.json at runtime (works in both dev
// via tsx and bundled via tsup). Shown in the /acp panel header, aligned with
// billion-context-pi's `billion-context-pi@<version>` format.
const PROXY_VERSION = (() => {
    // #8131 / KDD #26: chunk-safe — from dist/chunks/*.js the package root
    // is two (not one) levels up; try each depth in turn.
    const here = fileURLToPath(import.meta.url);
    for (const rel of ["..", "../..", "../../.."]) {
        try {
            return (JSON.parse(fs.readFileSync(path.join(path.dirname(here), rel, "package.json"), "utf8")).version as string) ?? "dev";
        } catch {
            // next depth, then "dev"
        }
    }
    return "dev";
})();

// Cooperative plugin protocol ("内外呼应", issue #1): an agent-side plugin
// registers the ACP tools NATIVELY with its agent and runs the agent's own
// tool loop, while the proxy stays the single compression authority (state,
// history folding, philosophy prompt, nudges). The plugin:
//   1. GETs /__bili/plugin/manifest and registers the served tool schemas
//      natively (single source of truth — zero schema drift between proxy
//      and plugin),
//   2. sends x-bili-plugin: <agent> + x-bili-plugin-conversation: <id> on
//      every model request. The proxy then suppresses wire-level tool
//      injection for that session (tools are native) and stops intercepting
//      proxy-named tool calls — the model's compress call flows back to the
//      agent untouched, the plugin forwards it to (3),
//   3. executes tools via POST /__bili/plugin/tool {conversationId, tool,
//      args}, under the session lock, against the same executeProxyTool the
//      wire-mode compress loop uses.

const PLUGIN_AGENT_HEADER = "x-bili-plugin";
const PLUGIN_CONVERSATION_HEADER = "x-bili-plugin-conversation";
/** #920: legacy-lane marker. Set by the absorbed opencode-acp wrapper for
 *  sessions that still run through the legacy DCP machinery — the proxy
 *  forwards such requests VERBATIM (no wire injection, no session binding,
 *  no compress loop): the legacy extension owns compression for them. */
const PLUGIN_BYPASS_HEADER = "x-bili-plugin-bypass";
const PLUGIN_CONTEXT_WINDOW_HEADER = "x-bili-plugin-context-window";
const PLUGIN_MAX_OUTPUT_HEADER = "x-bili-plugin-max-output";
const PLUGIN_MODEL_HEADER = "x-bili-plugin-model";
/** #4855: per-request compression-channel override, only honored from an announced plugin
 *  (same gate as window/model above). A host that registers the ACP tools natively but keeps them
 *  OUT of the outgoing request — Hermes defers every plugin toolset behind tool_search — still
 *  needs its identity and budget bound to the plugin conversation. Stamping "proxy" says exactly
 *  that: keep the plugin identity, but serve compression through the proxy's wire channel (inject
 *  the tools, execute compress server-side) instead of suppressing injection for a caller that
 *  cannot run the tools. Without it the request falls back to anonymous proxy mode (pfa-* fork id,
 *  default window, no /acp binding), which is the defect it exists for. */
const PLUGIN_COMPRESSION_HEADER = "x-bili-plugin-compression";
/** #1102/#1106: stamped "1" by plugins whose host mints one conversation id per
 *  persona (opencode: subagents get their own child session ids). Since the
 *  instructions fingerprint became an allowlist (#1106 — exempt is the
 *  default for every non-codex/non-claude signal), this declaration is
 *  vestigial: hosts keep stamping it for protocol compatibility with older
 *  proxies, but current proxies key verbatim regardless. */
const PLUGIN_INSTRUCTIONS_MUTABLE_HEADER = "x-bili-plugin-instructions-mutable";
/** #1699: the host's per-request persona/agent id (opencode v2 stamps its own
 *  taxonomy — "title", "build", "plan", ...). Carries INTENT the request body
 *  cannot express: opencode v2 title-gen requests carry NO max_tokens (options
 *  {} for kind==="title"), so the output-budget side-request heuristic (#388)
 *  can never see them — they were misclassified as main turns and got the full
 *  compress prompt + tool injected into the title model. Known side-request
 *  agents route by intent (side-request.ts SIDE_REQUEST_AGENTS); explicit "main"
 *  vetoes side heuristics, while other persona ids remain inert telemetry. */
const PLUGIN_REQUEST_AGENT_HEADER = "x-bili-plugin-agent";
/** #6880: the host's declared PURPOSE for the dispatch (dsh stamps
 *  GenerateOptions.purpose verbatim — "session-title", "compaction",
 *  "auto-review", "timeline-report", ...; its contract: ordinary
 *  conversation requests leave it unset). Carries the side/main intent
 *  that content-guessing used to approximate: a PLUGIN-ANNOUNCED request
 *  with a non-empty purpose is a side request by declaration, no per-feature
 *  template matching needed (the content recognizers stay as the fallback
 *  for pre-#6880 plugin installs). Honored only behind the x-bili-plugin
 *  marker, same trust discipline as the conversation header: an unannounced
 *  client's purpose header is inert telemetry. */
const PLUGIN_PURPOSE_HEADER = "x-bili-plugin-purpose";
/** #6880 v2 wire: the post-#6883 dsh plugin stamps this sentinel for MAIN
 *  turns (dsh leaves GenerateOptions.purpose unset for ordinary conversation,
 *  so no real dsh purpose can collide with it). PRESENCE of the header in any
 *  value is the declaration that this conversation's plugin announces every
 *  dispatch's purpose — main traffic then keys the raw session id directly
 *  (dsh mints one UUID per session, ids never recycle) instead of routing
 *  through the persona-order ladder, and its auxiliary traffic is a declared
 *  side request by the header alone. The sentinel itself is NOT a side:
 *  handle.ts normalizes it back to "absent" before the side classification. */
export const PLUGIN_PURPOSE_CONVERSATION = "conversation";

const PLUGIN_PROTOCOL_VERSION = 1;

/** #1567: legacy callers without a native tool-call id get a synthetic id.
 *  Their resent compress pair is recognized by range as a summary carrier. */
const PLUGIN_FOLD_CALLID_PREFIX = "plugin_";
export function isPluginFoldCallId(callId: string | undefined): boolean {
    return typeof callId === "string" && callId.startsWith(PLUGIN_FOLD_CALLID_PREFIX);
}

/** #9373: in plugin mode the `acp_summary` carrier row is a SECOND copy of a
 *  summary that already rides the wire on the client's compress tool-call pair
 *  (reconcilePluginFoldCallIds binds the block's compressCallId to the client's
 *  toolCallId, and prune's #4311 exemption then keeps the kernel anchor out of
 *  every render), so booking it into the flow as well stores the same summary
 *  twice. The model lane stamps the decided channel into
 *  `sessions.metadata.compressChannel` every turn; ONLY an explicit "plugin"
 *  decision drops the carrier. Proxy — and any session that predates the stamp
 *  and never decided — keeps booking it: in proxy mode the carrier is the
 *  summary's ONLY landing point, so this is the conservative path that never
 *  loses a summary. The D-run, U ops, and the block ledger are booked either
 *  way (#8887: the fold must stay visible to the flow). Structural generic so
 *  the caller's FoldDeltaInsertion[] flows through untouched. */
export function dropRedundantFoldCarriers<T extends { message: { id: string } }>(
    inserted: T[],
    compressChannel: unknown,
): T[] {
    return compressChannel === "plugin"
        ? inserted.filter((ins) => !ins.message.id.startsWith("acp_summary_"))
        : inserted;
}

// #7497: line-format compress args header — "m00150–m0220 optional topic" per
// the kernel COMPRESS_TOOL contract. Mirrored from the kernel's parseLineEntry
// acceptance surface (kernel/src/parse-compress-input.ts REF_PAIR_IN_LINE +
// normalizeLineRef): anchored at line start, m/b refs, the separator set the
// kernel accepts, m-refs padded to 5 digits. Mirrored, not imported: the host
// already mirrors kernel rules at its seams (#17 discipline). The `m` flag
// makes `^` match the start of EACH line (the kernel applies it to one entry's
// head at a time; here we scan the whole content string for all range blocks).
const LINE_REF_PAIR = /^([mb]\d{1,7})\s*(?:[-\u2013\u2014\u2026~\u2212\uFF0D]|\.{2,3}|to)\s*([mb]\d{1,7})\b/gim;
function normalizeLineRef(raw: string): string {
    const lower = raw.toLowerCase();
    const digits = lower.slice(1);
    return lower[0] === "b" ? `b${digits}` : `m${digits.padStart(5, "0")}`;
}

/** Reconnect legacy plugin blocks before the kernel mistakes their live carriers for orphans. */
export function reconcilePluginFoldCallIds(session: Session, messages: CoreMessage[]): number {
    const blocks = new Map<string, typeof session.state.blocks>();
    for (const block of session.state.blocks) {
        if (!block.active || !block.startRef || !block.endRef) continue;
        const key = JSON.stringify([block.startRef, block.endRef]);
        const sameRange = blocks.get(key) ?? [];
        sameRange.push(block);
        blocks.set(key, sameRange);
    }
    const calls = new Map<string, Set<string>>();
    const results = new Map(messages.filter((m) => m.contentType === "tool-result" && m.toolCallId).map((m) => [m.toolCallId!, m.text ?? ""]));
    for (const message of messages) {
        if (message.contentType !== "tool-call" || !message.toolCallId || normalizeToolName(message.toolName ?? "") !== COMPRESS_TOOL_NAME) continue;
        try {
            const args = JSON.parse(message.text ?? "") as { content?: unknown; startId?: unknown; endId?: unknown };
            const ranges: Array<{ startId: string; endId: string }> = [];
            if (Array.isArray(args?.content)) {
                for (const range of args.content) {
                    if (range && typeof range.startId === "string" && typeof range.endId === "string") {
                        ranges.push({ startId: range.startId, endId: range.endId });
                    }
                }
            } else if (typeof args?.content === "string") {
                // #7497: line format — content is a plain string of line blocks
                // ("m00150–m0220 topic\n<summary>…"). Extract the range from each
                // header line (aligned with the kernel's parseLineEntry surface).
                // Previously this fell through to the flat {startId,endId} branch
                // and matched nothing, so line-format plugin_ blocks were never
                // reconciled and the kernel judged their re-sent carriers orphans.
                for (const m of args.content.matchAll(LINE_REF_PAIR)) {
                    ranges.push({ startId: normalizeLineRef(m[1]!), endId: normalizeLineRef(m[2]!) });
                }
            } else if (typeof args?.startId === "string" && typeof args?.endId === "string") {
                ranges.push({ startId: args.startId, endId: args.endId });
            }
            for (const range of ranges) {
                const key = JSON.stringify([range.startId, range.endId]);
                if (!blocks.has(key)) continue;
                const ids = calls.get(key) ?? new Set<string>();
                ids.add(message.toolCallId);
                calls.set(key, ids);
            }
        } catch { /* Invalid historical arguments cannot establish ownership. */ }
    }
    let changed = 0;
    for (const [key, sameRange] of blocks) {
        const block = sameRange[0]!;
        const ids = calls.get(key);
        if (sameRange.length !== 1 || !isPluginFoldCallId(block.compressCallId) || ids?.size !== 1) continue;
        const id = ids.values().next().value!;
        const receipt = results.get(id);
        if (!receipt?.startsWith("[Compressed ") || !receipt.split("\n").some((line) => line.startsWith(` · ${block.blockId} full summary `))) continue;
        block.compressCallId = id;
        changed++;
    }
    if (changed > 0) markDirty(session);
    return changed;
}

const VERSION = (() => {
    // #8131 / KDD #26: chunk-safe, same depth ladder as PROXY_VERSION above.
    const here = fileURLToPath(import.meta.url);
    for (const rel of ["..", "../..", "../../.."]) {
        try {
            return (JSON.parse(fs.readFileSync(path.join(path.dirname(here), rel, "package.json"), "utf8")).version as string) ?? "dev";
        } catch {
            // next depth, then "dev"
        }
    }
    return "dev";
})();

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
    const v = headers[name];
    const s = typeof v === "string" ? v : Array.isArray(v) ? v[0] : undefined;
    const t = s?.trim();
    return t && t.length > 0 ? t : undefined;
}

export function pluginPurposeHeader(headers: Record<string, string | string[] | undefined>): string | undefined {
    // #6880: purpose is a protocol-internal steering signal — honoring it
    // without the plugin announcement would let any client that can reach
    // the endpoint opt its traffic out of the session pipeline. A real
    // plugin sends the marker and the purpose together.
    return pluginAgentHeader(headers) !== undefined ? headerValue(headers, PLUGIN_PURPOSE_HEADER) : undefined;
}

export function pluginAgentHeader(headers: Record<string, string | string[] | undefined>): string | undefined {
    return headerValue(headers, PLUGIN_AGENT_HEADER);
}

export function pluginConversationHeader(headers: Record<string, string | string[] | undefined>): string | undefined {
    return headerValue(headers, PLUGIN_CONVERSATION_HEADER);
}

/** The plugin reports its agent's own model context window (what the agent
 *  configured, e.g. a pinned/overridden contextWindow). It replaces the
 *  native-window source (built-in table / models.dev registry) in the config
 *  cascade — operator tuning (compress.modelContextLimit) still outranks it. */
function pluginContextWindowHeader(headers: Record<string, string | string[] | undefined>): number | undefined {
    const raw = headerValue(headers, PLUGIN_CONTEXT_WINDOW_HEADER);
    if (raw === undefined) return undefined;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** The reported window is honored ONLY from a request that also announces
 *  itself as a plugin (x-bili-plugin). This header is protocol-internal:
 *  honoring it from a plain (non-plugin) client would let anyone who can
 *  reach the endpoint rewrite the nudge denominator. A real plugin sends
 *  both headers together (see the manifest's `headers` block). */
export function pluginReportedContextWindow(headers: Record<string, string | string[] | undefined>): number | undefined {
    return pluginAgentHeader(headers) !== undefined ? pluginContextWindowHeader(headers) : undefined;
}

/** Configured max output tokens (runtime-info protocol #955). Same gate as
 *  the window header: a plain client must not be able to move the proxy's
 *  output-headroom reservation by name. Used only when the request body
 *  carries no max_tokens of its own — the wire value always wins. */
export function pluginReportedMaxOutput(headers: Record<string, string | string[] | undefined>): number | undefined {
    const raw = pluginAgentHeader(headers) === undefined ? undefined : headerValue(headers, PLUGIN_MAX_OUTPUT_HEADER);
    if (raw === undefined) return undefined;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Current model id (runtime-info protocol #955). Informational + lets the
 *  proxy correlate the per-agent runtime table with the request's model
 *  before trusting the table's window. Same plugin gate. */
export function pluginReportedModel(headers: Record<string, string | string[] | undefined>): string | undefined {
    if (pluginAgentHeader(headers) === undefined) return undefined;
    const raw = headerValue(headers, PLUGIN_MODEL_HEADER);
    return raw !== undefined && /^\S{1,256}$/.test(raw) ? raw : undefined;
}

/** #1699: per-request persona id, honored ONLY from an announced plugin (same
 *  gate as window/model): a plain client must not be able to change request
 *  classification by name. A real plugin stamps both headers. */
export function pluginRequestAgentHeader(headers: Record<string, string | string[] | undefined>): string | undefined {
    if (pluginAgentHeader(headers) === undefined) return undefined;
    return headerValue(headers, PLUGIN_REQUEST_AGENT_HEADER);
}

/** #4855: the plugin asks the proxy to serve compression on this request (identity + budget stay
 *  plugin-bound). Gated on the agent marker so a plain client cannot flip the channel by name. */
export function pluginCompressionProxyHeader(headers: Record<string, string | string[] | undefined>): boolean {
    if (pluginAgentHeader(headers) === undefined) return false;
    return headerValue(headers, PLUGIN_COMPRESSION_HEADER) === "proxy";
}

/** #956 hardening: per-request plugin window/max-output headers describe the
 *  model the plugin CONFIGURED — when the request body carries a different
 *  model (mid-switch race, or a provider-model composite like
 *  "provider/model"), those headers must not size this request. Match is
 *  exact or on the last path segment (openai-compatible bodies use
 *  "provider/model" while plugins stamp the bare model id). A missing model
 *  header keeps the pre-#956 trust (window-only reporters still work). */
export function pluginHeadersMatchModel(headers: Record<string, string | string[] | undefined>, bodyModel: string | undefined): boolean {
    const reported = pluginReportedModel(headers);
    if (reported === undefined || bodyModel === undefined) return true;
    if (reported === bodyModel) return true;
    return bodyModel.split("/").pop() === reported;
}

type ConversationEntry = { sessionId: string; lastSeen: number };

const MAX_PLUGIN_CONVERSATIONS = 1024;

// #5753: the routing table rides the UNIFIED storage (kv_store namespace
// "plugin-conversations", single row "table" holding id→{sessionId,lastSeen})
// under the #5548 carrier rules: kv primary once hydrated, the legacy file
// kept as pre-hydration fallback + sole carrier on instances without a unified store,
// one-time migration on first hydration. Side benefit vs the file: sqlite
// atomicity removes the torn-write class that spawned the .corrupt backups.
const CONV_NS = "plugin-conversations";
const CONV_KEY = "table";
let convKvReady = false;
let convChain: Promise<void> = Promise.resolve();
let convWarned = false;

function convWarnOnce(tag: string, err: unknown): void {
    if (convWarned) return;
    convWarned = true;
    loggerLog("warn", `[plugin] ${tag} failed — the conversation table stays on the legacy file for this process (${err instanceof Error ? err.message : String(err)})`);
}

/** Validate a persisted table map; null unusable. Entries must carry a
 *  non-empty sessionId and a numeric lastSeen (the LRU clock depends on it). */
function parseConvTable(value: unknown): Record<string, ConversationEntry> | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const out: Record<string, ConversationEntry> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (!v || typeof v !== "object") continue;
        const e = v as ConversationEntry;
        if (typeof e.sessionId !== "string" || e.sessionId.length === 0) continue;
        if (typeof e.lastSeen !== "number") continue;
        out[k] = { sessionId: e.sessionId, lastSeen: e.lastSeen };
    }
    return out;
}

const conversations = new Map<string, ConversationEntry>();

// #1158: one-shot "no model requests arrived" warnings, keyed by conversation
// id. A tool call proves the model already answered, so an id with ZERO model
// requests means its traffic never reached this proxy (SDK-injected fetch,
// e.g. dsh llm-pi-ai under a bare profile install) or is stale after a host
// resume — warn once per conversation instead of on every rejected tool call.
const warnedNoModelRequests = new Set<string>();
const WARNED_NO_MODEL_REQUESTS_CAP = 4096;
/** #1685 freshness window for single-active arbitration — same scale as the
 *  tool-witness TTL in tool-ring.ts. */
const WITNESS_TTL_MS_PLUGIN = 10 * 60 * 1000;

// The conversationId → session mapping is in-memory. Persist it so a resumed
// or restarted proxy can still resolve /acp + tool calls to the (persisted)
// session without waiting for a fresh model request. Best-effort: a crash
// before the debounced write just means the next model request repopulates it.
const conversationsFile = () => path.join(stateDir(), "plugin-conversations.json");
let conversationsSaveTimer: NodeJS.Timeout | undefined;
let conversationsDirty = false;

function writeConversationsFile(): void {
    if (!conversationsDirty) return;
    // KDD #25 (discussions/7735): an egress-on instance does NOT persist the
    // conversationId→session route table (56 KB kv blob + legacy file) — the
    // in-memory table keeps serving THIS process; after a restart,
    // self-binding clients (cid == sid, e.g. pi) re-resolve via their native
    // session id and the rest re-bind on their next model request
    // ("有问题再说" — owner ruling 2026-11-25).
    if (egressPlaneGateOn()) return;
    try {
        const obj: Record<string, ConversationEntry> = {};
        for (const [k, v] of conversations) obj[k] = v;
        // #5753: unified instances persist to kv_store — SQLite's atomic commit
        // replaces the pid-tmp + fsync + rename dance below.
        const store = kvStore();
        if (convKvReady && store !== null) {
            convChain = convChain.then(
                () => store.setKvAsync(CONV_NS, CONV_KEY, obj),
            ).catch((err) => {
                convWarnOnce("persist", err);
                // #5757 review fix: a failed write DEMOTES this process back
                // onto the legacy file path (the rescheduled save below takes
                // it), instead of retrying a dead store on every 300ms save.
                convKvReady = false;
                conversationsDirty = true;
                scheduleSaveConversations();
            });
            conversationsDirty = false;
            return;
        }
        fs.mkdirSync(stateDir(), { recursive: true });
        // #406: the only state file that used to be written in place — a
        // torn write or a dying dual instance must not zero every route.
        const filePath = conversationsFile();
        const draft = `${filePath}.${process.pid}.bili-tmp`;
        // fsync before rename: a crash between write and rename otherwise leaves
        // a size-correct, VDL=0 zero file (#3157).
        const fd = fs.openSync(draft, "w");
        try {
            fs.writeFileSync(fd, JSON.stringify(obj));
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(draft, filePath);
        conversationsDirty = false;
    } catch {
        // best-effort persistence; ignore write failures
    }
}

function scheduleSaveConversations(): void {
    if (conversationsSaveTimer) clearTimeout(conversationsSaveTimer);
    conversationsSaveTimer = setTimeout(() => {
        conversationsSaveTimer = undefined;
        writeConversationsFile();
    }, 300);
}

/** Flush the conversation map immediately (called on shutdown). Awaits queued
 *  unified-store writes so a graceful exit loses nothing. */
export async function flushConversations(): Promise<void> {
    if (conversationsSaveTimer) {
        clearTimeout(conversationsSaveTimer);
        conversationsSaveTimer = undefined;
    }
    if (convKvReady && kvStore() !== null) {
        if (conversationsDirty) writeConversationsFile(); // enqueue the queued table
        await convChain;
    } else {
        writeConversationsFile();
    }
}

/** Restore the persisted conversationId → session map. Called at startup,
 *  AFTER initSessions so the referenced sessions are already loaded. */
export function loadConversations(): void {
    let raw: string;
    try {
        raw = fs.readFileSync(conversationsFile(), "utf8");
    } catch {
        return;
    }
    try {
        const obj = JSON.parse(raw) as Record<string, ConversationEntry>;
        for (const [k, v] of Object.entries(obj)) {
            if (v && typeof v.sessionId === "string" && v.sessionId.length > 0) {
                conversations.set(k, { sessionId: v.sessionId, lastSeen: typeof v.lastSeen === "number" ? v.lastSeen : Date.now() });
            }
        }
    } catch {
        // #406: preserve the corrupt bytes for forensics instead of
        // silently zeroing every route on the next debounced write.
        // #5779: bound the forensic retention like the session store does.
        let removedCopies = 0;
        try {
            const backup = `${conversationsFile()}.corrupt-${Date.now()}`;
            fs.renameSync(conversationsFile(), backup);
            removedCopies = pruneCorruptSiblings(conversationsFile(), backup).removed;
        } catch {}
        const capNote = removedCopies > 0 ? `; removed ${removedCopies} older forensic cop${removedCopies === 1 ? "y" : "ies"} (cap ${CORRUPT_SIBLING_CAP})` : "";
        loggerLog("warn", `[plugin] plugin-conversations.json is corrupt — backed up beside the original, starting an empty routing table${capNote}`);
    }
    conversationsDirty = false;
}

/** Once per process (wired right after loadConversations at server start):
 *  layer the kv table over what loadConversations loaded (fresher lastSeen
 *  wins per id; oldest-first re-insertion restores the LRU clock), then
 *  migrate file-only rows into the store exactly once. Never throws. */
export async function hydratePluginConversationsUnified(): Promise<void> {
    const store = kvStore();
    if (convKvReady || !store) return;
    // KDD #25 (discussions/7735): in egress mode the routing table stays
    // memory-only — the plugin lane is one-to-one and a restart simply waits
    // for the next model request to repopulate (its existing miss behavior).
    // Skipping the store entirely keeps the retired blob out of an eg
    // database (writeConversationsFile is gated the same way).
    if (egressPlaneGateOn()) return;
    try {
        let raw: unknown;
        try {
            raw = await store.getKvAsync(CONV_NS, CONV_KEY);
        } catch {
            raw = undefined;
        }
        const hadRow = raw !== undefined && raw !== null;
        const kvTable = hadRow ? (parseConvTable(raw) ?? {}) : {};
        // kv ∪ file-loaded memory rows, fresher lastSeen wins per id…
        const byKey = new Map<string, ConversationEntry>([...conversations]);
        for (const [k, v] of Object.entries(kvTable)) {
            const cur = byKey.get(k);
            byKey.set(k, !cur || v.lastSeen >= cur.lastSeen ? v : cur);
        }
        // …re-insert oldest-first so the Map tail is most-recently-used again,
        // then re-apply the cap from the front (oldest) like recordPluginSession.
        const merged = [...byKey.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen);
        conversations.clear();
        for (const [k, v] of merged) conversations.set(k, v);
        while (conversations.size > MAX_PLUGIN_CONVERSATIONS) {
            const oldest = conversations.keys().next().value;
            if (oldest === undefined) break;
            conversations.delete(oldest);
        }
        // One-time migration: rows loaded from the legacy file travel up once.
        const missing = [...conversations.keys()].filter((k) => !(k in kvTable));
        if (!hadRow || missing.length > 0) {
            const payload: Record<string, ConversationEntry> = {};
            for (const [k, v] of conversations) payload[k] = v;
            await store.setKvAsync(CONV_NS, CONV_KEY, payload);
            if (missing.length > 0) loggerLog("info", `[plugin] migrated ${missing.length} conversation route(s) from the legacy JSON file into unified storage (#5753)`);
        }
        convKvReady = true;
        conversationsDirty = false;
    } catch (err) {
        convWarnOnce("hydrate", err);
    }
}

/** Test seam: drop the unified caches; the next hydrate re-reads the volume. */
export function _resetPluginConversationsUnifiedForTest(): void {
    convKvReady = false;
    convChain = Promise.resolve();
    convWarned = false;
}

/** Index a plugin session by its conversation id (the key the plugin uses on
 *  the tool API). Re-inserting moves the entry to the end so plain Map
 *  insertion order doubles as an LRU clock. Keys that name a resident session
 *  — or already carry a self-binding — are reserved: binding them to another
 *  session is forced back to the self-binding (#1895). */
export function recordPluginSession(conversationId: string, sessionId: string): void {
    if (conversationId !== sessionId && (peekSession(conversationId) || conversations.get(conversationId)?.sessionId === conversationId)) {
        sessionId = conversationId;
    }
    conversations.delete(conversationId);
    conversations.set(conversationId, { sessionId, lastSeen: Date.now() });
    conversationsDirty = true;
    // remembered[sessionId] is intentionally left alone here: this runs OUTSIDE
    // the session lock. rememberPluginMessages() rewrites it under the lock
    // after forward(), and the tool API reads it under the lock — so no
    // out-of-lock mutation that could leave a concurrent tool call on a stale
    // (empty) snapshot.
    if (conversations.size > MAX_PLUGIN_CONVERSATIONS) {
        const oldest = conversations.keys().next().value;
        if (oldest !== undefined) conversations.delete(oldest);
    }
    scheduleSaveConversations();
}

interface PluginWireMetadata {
    wireHash: string;
    textComparable: boolean;
}

/** Capture the raw request's snapshot evidence before prepare mutates its
 *  parsed view. Only these scalars need to survive forwarding. */
export function preparePluginWireMetadata(rawWire: Buffer, parsedWire: unknown, precomputedWireHash?: string, deferredComparable?: boolean): PluginWireMetadata {
    let textComparable = false;
    try {
        if (parsedWire !== null && typeof parsedWire === "object") {
            const wire = parsedWire as Record<string, unknown>;
            const marker = wire.messages ?? wire.input ?? wire.contents;
            // #8966 deferred incremental arm: the conversation marker is absent
            // (the synth body carries a null marker), so comparability cannot be
            // read off `parsed` — the caller (handle.ts) computes the verdict from
            // the real wire's delta element spans and hands it over here. Legacy
            // full parse: the marker is present, read it directly (byte-identical
            // to the pre-#8966 behaviour).
            // #9044: a null marker (google `contents: null` synth — the last ?? operand, so null survives) means the deferred arm just like an absent marker; comparableHistory(null) is vacuously true and would silently ignore the delta verdict.
            textComparable = marker === undefined || marker === null ? (deferredComparable ?? false) : comparableHistory(marker);
        }
    } catch {
        textComparable = false;
    }
    return { wireHash: precomputedWireHash ?? createHash("sha256").update(rawWire).digest("hex"), textComparable };
}

/** Keep the last prepare()'s view for a plugin session so tool-API execution
 *  sees the exact refs the model was shown (mirrors the wire-mode loop, which
 *  runs executeProxyTool against prepared.processedMessages). */
export function rememberPluginMessages(sessionId: string, processed: CoreMessage[], original: CoreMessage[], nudge?: NudgeDecision, rawWire?: Buffer | PluginWireMetadata): void {
    // #1307: auxiliary requests (auto-review / classifier prompts) bound to the
    // same session key can carry a normal output budget and any message count,
    // so both the ≤200 heuristic and size-based guards are proxies that a new
    // host shape walks through. The causal signal is IDENTITY: a main turn
    // RESENDS the conversation, so it always carries messages the previous
    // snapshot already holds (content-hash ids are stable); an auxiliary
    // prompt shares NOTHING with it by construction. A zero-overlap view that
    // is also smaller than the snapshot is therefore not a continuation —
    // refuse to evict (the tool API anchors compress ranges from this
    // snapshot; losing it dangles every long-session ref). Known cost: a
    // genuine restart on the same session id keeps the stale snapshot for one
    // round; the next resending turn self-heals. Fresh sessions and larger or
    // overlapping views always write.
    const incoming = processed.length > 0 ? processed : original;
    const session = peekSession(sessionId);
    if (!session) return;
    const transient = session.transient ??= {};
    const previous = transient.pluginMessages;
    if (previous) {
        const previousView = previous.processed.length > 0 ? previous.processed : previous.original;
        if (previousView.length > incoming.length) {
            const knownIds = new Set(previousView.map((m) => m.id));
            if (!incoming.some((m) => knownIds.has(m.id))) return;
        }
    }
    transient.pluginMessages = { processed, original, nudge };
    if (typeof session.metadata.pluginAgent === "string" && original.length > 0) {
        // #2077: copy-on-write snapshot maintenance. A raw id is a SHA-256 of
        // the message identity plus a deterministic within-conversation
        // duplicate-cluster index (acp-kernel wire/message-id.ts), but ids
        // alone do NOT name the bytes: adapters attach wire flags outside the
        // CoreMessage interface (toolIsError — see forkToolIsError), so the
        // walk below compares full views (sameSnapshotView: exactly the field
        // set forkMessageIdentityHash digests, plus id). Steady state costs a
        // field scan instead of clone + serialize: a pure extension clones
        // only its tail and extends the tracked byte count rather than
        // re-cloning and re-serializing the whole history every request.
        const cap = publicSnapshotCapBytes();
        const dropOverCap = () => {
            session.pluginSnapshot = undefined;
            session.metadata.publicSnapshotCapped = true;
            delete session.metadata.publicSnapshotBytes;
        };
        let changed = false;
        const prev = session.pluginSnapshot;
        if (!prev || session.metadata.publicSnapshotCapped === true) {
            // First write (fresh session, lazy-persist restore gap) or recovery
            // after a cap-drop. Measure BEFORE cloning so an over-cap history
            // pays one serialize, not clone + serialize.
            const bytes = stableJson(original).length;
            if (cap > 0 && bytes > cap) dropOverCap();
            else {
                session.pluginSnapshot = structuredClone(original);
                session.metadata.publicSnapshotBytes = bytes;
                delete session.metadata.publicSnapshotCapped;
            }
            changed = true;
        } else {
            const n = original.length;
            let k = 0;
            while (k < prev.length && k < n && sameSnapshotView(prev[k], original[k])) k++;
            if (k === n && n === prev.length) {
                // Identical view (e.g. an upstream retry re-forwarding the
                // same body): snapshot, byte count and refs list stay valid,
                // and skipping markDirty keeps the revision cache warm so
                // status polls stay O(1). The cap is still enforced from the
                // tracked count on every request, and legacy records predate
                // the count — measure them once into it.
                const trackedBytes = typeof session.metadata.publicSnapshotBytes === "number" ? session.metadata.publicSnapshotBytes : undefined;
                const bytes = trackedBytes ?? stableJson(prev).length;
                if (trackedBytes === undefined) session.metadata.publicSnapshotBytes = bytes;
                if (cap > 0 && bytes > cap) dropOverCap();
                if (trackedBytes === undefined || cap > 0 && bytes > cap) changed = true;
            } else if (k === prev.length) {
                // Pure extension: append the tail (per-element clones keep the
                // snapshot independent of the request's live arrays) and extend
                // the byte count incrementally — appending an element e to an
                // array A grows len(sj(A)) by len(sj(e)) + 1 (its serialization
                // plus one separating comma), so no re-serialization is needed.
                let bytes = typeof session.metadata.publicSnapshotBytes === "number"
                    ? session.metadata.publicSnapshotBytes
                    : stableJson(prev).length;
                for (let i = k; i < n; i++) bytes += stableJson(original[i]).length + 1;
                if (cap > 0 && bytes > cap) dropOverCap();
                else {
                    for (let i = k; i < n; i++) prev.push(structuredClone(original[i]));
                    session.metadata.publicSnapshotBytes = bytes;
                    delete session.metadata.publicSnapshotCapped;
                }
                changed = true;
            } else {
                // Replacement (compression rewrote the history, restart
                // divergence): full rebuild, measured before cloning as above.
                const bytes = stableJson(original).length;
                if (cap > 0 && bytes > cap) dropOverCap();
                else {
                    session.pluginSnapshot = structuredClone(original);
                    session.metadata.publicSnapshotBytes = bytes;
                    delete session.metadata.publicSnapshotCapped;
                }
                changed = true;
            }
        }
        if (rawWire !== undefined) {
            // The handler captures this evidence before forwarding so it need
            // not retain the raw body. Buffer callers keep the hash-gated parse.
            const wireHash = Buffer.isBuffer(rawWire)
                ? createHash("sha256").update(rawWire).digest("hex")
                : rawWire.wireHash;
            if (session.metadata.publicSnapshotWireHash !== wireHash) {
                let comparable: boolean;
                if (Buffer.isBuffer(rawWire)) {
                    try {
                        const wire = JSON.parse(rawWire.toString("utf8")) as Record<string, unknown>;
                        comparable = comparableHistory(wire.messages ?? wire.input ?? wire.contents);
                    } catch {
                        comparable = false;
                    }
                } else {
                    comparable = rawWire.textComparable;
                }
                // #9044: false is sticky. An incremental [anchor+delta] verdict judges
                // only the delta tail; the pre-anchor head is the already-booked ledger
                // prefix whose comparability was vetted when it arrived as a tail. A clean
                // delta must NOT flip a previously-recorded non-comparable session back to
                // true — the fork snapshot still contains the opaque head. AND with the
                // persisted flag so false, once seen, sticks (over-conservative,
                // fail-closed; #4266). Turn 1 is always a full parse (whole-view verdict)
                // and fork children init true with a clean prefix, so the induction holds.
                comparable = comparable && session.metadata.publicSnapshotTextComparable !== false;
                session.metadata.publicSnapshotWireHash = wireHash;
                if (session.metadata.publicSnapshotTextComparable !== comparable) {
                    session.metadata.publicSnapshotTextComparable = comparable;
                    changed = true;
                }
            }
        }
        if (changed) markDirty(session);
    }
}

// Launcher mode (#162): hosts that cannot attach per-request headers
// (claude/codex spawned by `bili claude` / `bili codex`) pre-register their
// conversation via POST /__bili/plugin/register — typically from a Claude
// Code SessionStart hook or at codex spawn time. A pending register is
// consumed by the FIRST model request that creates a NEW session afterwards
// (server.ts binding step): that session becomes plugin-mode (native tools,
// wire injection suppressed) and the conversation id becomes its tool-API key
// — no x-bili-plugin headers required.
type PendingPluginRegister = { conversationId: string; agent: string; ts: number; parentConversationId?: string };

/** Runtime-info protocol entry (#955): what the client's OWN config says it
 *  will run — reported at plugin bootstrap and on model switch, before (and
 *  independent of) any model request. Ranked in the native-window chain
 *  directly under the per-request header report; entries carry their model
 *  id and are only usable when that id matches the request's model (a stale
 *  post-switch entry must never size a different model). Entries carrying a
 *  conversationId are keyed by it (#1531), not by agent — one process runs
 *  many sessions (main + subagents) that share the agent name but report
 *  different windows, and a single per-agent slot let the last reporter
 *  clobber everyone else's entry. */
type PluginRuntimeInfo = {
    agent: string;
    model: string;
    contextWindow?: number;
    maxOutput?: number;
    baseURL?: string;
    conversationId?: string;
    source: string;
    ts: number;
};

const pluginRuntimeTable = new Map<string, PluginRuntimeInfo>();
const pluginRuntimeByConversation = new Map<string, PluginRuntimeInfo>();
const MAX_PLUGIN_RUNTIME_ENTRIES = 32;

function evictOldestRuntimeEntries(map: Map<string, PluginRuntimeInfo>): void {
    while (map.size > MAX_PLUGIN_RUNTIME_ENTRIES) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
    }
}

export function recordPluginRuntimeInfo(entry: PluginRuntimeInfo): void {
    const conv = entry.conversationId !== undefined && entry.conversationId.length > 0 ? entry.conversationId : undefined;
    const table = conv !== undefined ? pluginRuntimeByConversation : pluginRuntimeTable;
    table.delete(conv ?? entry.agent);
    table.set(conv ?? entry.agent, entry);
    evictOldestRuntimeEntries(table);
}

/** Latest runtime-info for an agent, usable for `model` only (undefined =
 *  no report, or a report for a different model). */
export function pluginRuntimeInfoFor(agent: string | undefined, model: string | undefined): PluginRuntimeInfo | undefined {
    if (agent === undefined || model === undefined) return undefined;
    const entry = pluginRuntimeTable.get(agent);
    if (entry === undefined || entry.model !== model) return undefined;
    return entry;
}

/** Clients mint child conversation ids for work that runs on the parent's own
 *  route+model: omp opens ephemeral turns as `<session>:side:<id>` and
 *  subagents as `<session>:sub:<id>` (with `:side:conversation:<key>` also
 *  seen in the wild), and never registers runtime-info under them — the
 *  window belongs to route+model+tier, so a child resolves up to the nearest
 *  ancestor that reported one instead of falling to the registry/#1321 cap. */
const CHILD_CONVERSATION_SUFFIX = /:(?:side(?::conversation)?|sub):[^:]+$/;
const MAX_CHILD_CONVERSATION_DEPTH = 4;

function parentConversationId(conversationId: string): string | undefined {
    const parent = conversationId.replace(CHILD_CONVERSATION_SUFFIX, "");
    return parent !== conversationId && parent.length > 0 ? parent : undefined;
}

/** Latest runtime-info registered under a conversation id, usable for
 *  `model` only (#1531). A client-minted child id resolves to its nearest
 *  reporting ancestor; the model check is applied at whichever level answers,
 *  so a child on a different model never inherits a stale window. */
export function pluginRuntimeInfoForConversation(conversationId: string | undefined, model: string | undefined): PluginRuntimeInfo | undefined {
    if (conversationId === undefined || model === undefined) return undefined;
    const exact = pluginRuntimeByConversation.get(conversationId);
    if (exact !== undefined) return exact.model === model ? exact : undefined;
    let parent = parentConversationId(conversationId);
    for (let depth = 0; parent !== undefined && depth < MAX_CHILD_CONVERSATION_DEPTH; depth++) {
        const entry = pluginRuntimeByConversation.get(parent);
        if (entry !== undefined) return entry.model === model ? entry : undefined;
        parent = parentConversationId(parent);
    }
    return undefined;
}

/** The narrow conversation signal a header-less runtime-info lookup can
 *  match on (#1531): client conversation header → custom session header →
 *  body prompt_cache_key. Mirrors the identity chain's precedence at exactly
 *  the points where a reported conversationId could have been minted (omp
 *  stamps prompt_cache_key with its session uuid, #957/#1230); any divergence
 *  from the full binding identity degrades to a miss — legacy behavior —
 *  never a wrong hit. */
export function runtimeConversationId(headers: Record<string, string | string[] | undefined>, parsed: unknown, sessionHeaderName?: string): string | undefined {
    const fromClient = clientConversationHeader(headers);
    if (fromClient !== undefined && fromClient.length > 0) return fromClient;
    const custom = sessionHeaderName !== undefined ? headerValue(headers, sessionHeaderName) : undefined;
    if (custom !== undefined) return custom;
    const pck = typeof parsed === "object" && parsed !== null ? (parsed as { prompt_cache_key?: unknown }).prompt_cache_key : undefined;
    return typeof pck === "string" && pck.trim().length > 0 ? pck.trim() : undefined;
}

/** Accept the bootstrap/model-switch report. Body:
 *  { agent, model, contextWindow?, maxOutput?, baseURL?, source?,
 *    conversationId? } — agent+model are required; numbers are validated.
 *  Loopback-gated like every /__bili/plugin/* endpoint (the route lives
 *  under the same admin gate in server.ts). */
export function handlePluginRuntimeInfo(payload: string, res: import("node:http").ServerResponse): void {
    let parsed: unknown;
    try {
        parsed = JSON.parse(payload);
    } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid JSON" }));
        return;
    }
    const body = parsed as { agent?: unknown; model?: unknown; contextWindow?: unknown; maxOutput?: unknown; baseURL?: unknown; conversationId?: unknown; source?: unknown };
    const str = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined);
    const agent = str(body.agent, 64);
    const model = str(body.model, 256);
    if (agent === undefined || model === undefined) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "agent and model are required" }));
        return;
    }
    const conversationId = str(body.conversationId, 256);
    recordPluginRuntimeInfo({
        agent,
        model,
        contextWindow: num(body.contextWindow),
        maxOutput: num(body.maxOutput),
        baseURL: str(body.baseURL, 2048),
        ...(conversationId !== undefined ? { conversationId } : {}),
        source: str(body.source, 64) ?? "client-config",
        ts: Date.now(),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
}

/** Accept a takeover-attribution health report (#3581, contract reworked by
 *  #3651). Body: { agent, state: "ok"|"none"|"threw", refusals, since,
 *  [error], [endpoint] } — under the #3651 owner contract only DIAGNOSABLE
 *  failures (`threw` episodes: first refusal, state change to threw, count
 *  doubling, give-up latch) plus recovery notices reach this route; by-design
 *  agentless lanes never report. `error`/`endpoint` are bounded diagnostics
 *  that make the panel banner name the failure instead of a generic
 *  "takeover broken". Latest report wins per agent; the payload feeds
 *  /__bili/status + /__bili/overview (`attribution` field) and the web panel
 *  banner. */
export function handlePluginAttribution(payload: string, res: import("node:http").ServerResponse): void {
    let parsed: unknown;
    try {
        parsed = JSON.parse(payload);
    } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid JSON" }));
        return;
    }
    const body = parsed as { agent?: unknown; state?: unknown; refusals?: unknown; since?: unknown; error?: unknown; endpoint?: unknown };
    const str = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);
    const nonNeg = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
    const agent = str(body.agent, 64);
    if (agent === undefined || (body.state !== "ok" && body.state !== "none" && body.state !== "threw")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "agent and state (ok|none|threw) are required" }));
        return;
    }
    const error = str(body.error, 300);
    const endpoint = str(body.endpoint, 200);
    recordAttributionReport(agent, {
        state: body.state,
        refusals: nonNeg(body.refusals) ?? 0,
        since: nonNeg(body.since) ?? 0,
        ...(error !== undefined ? { error } : {}),
        ...(endpoint !== undefined ? { endpoint } : {}),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
}

const MAX_PENDING_REGISTERS = 64;

const pendingRegisters: PendingPluginRegister[] = [];

/** Queue a launcher-mode registration. `identity: true` means the host puts
 *  the SAME id on every model request (claude code: x-claude-code-session-id
 *  === CLAUDE_CODE_SESSION_ID) — bind by identity match only. `identity:
 *  false` (headless codex spawn) means requests carry no matching id — bind
 *  the next NEW session instead. Splitting the two keeps a foreign session
 *  from eating an identity registration it can never claim. */
export function queuePluginRegister(conversationId: string, agent: string, identity: boolean, parentConversationId?: string): void {
    if (!identity) {
        for (let i = 0; i < pendingRegisters.length; i++) {
            if (pendingRegisters[i]!.conversationId === conversationId) {
                pendingRegisters.splice(i, 1);
                break;
            }
        }
        pendingRegisters.push({ conversationId, agent, ts: Date.now(), ...(parentConversationId ? { parentConversationId } : {}) });
        while (pendingRegisters.length > MAX_PENDING_REGISTERS) pendingRegisters.shift();
    } else {
        // #2408: a parent declaration is sticky for a conversation — a
        // follow-up register WITHOUT one (claude's MCP shim re-registering the
        // session the fork hook already declared) must not erase it.
        const parent = parentConversationId ?? registeredIds.get(conversationId)?.parentConversationId;
        registeredIds.set(conversationId, { agent, ...(parent ? { parentConversationId: parent } : {}) });
        while (registeredIds.size > MAX_PENDING_REGISTERS) {
            const oldest = registeredIds.keys().next().value;
            if (oldest !== undefined) registeredIds.delete(oldest);
        }
    }
}

/** Headless registrations expire: a registration that no new session has
 *  claimed within this window was orphaned (the spawn never happened, or the
 *  session was created by some other path). Binding a stale one to an
 *  unrelated later session would turn that session into plugin mode with a
 *  foreign conversation id. */
const PENDING_REGISTER_TTL_MS = 10 * 60 * 1000;

/** Take (and remove) the oldest eligible pending registration — called by the
 *  server when a model request resolves a NEW session, to bind that session
 *  into plugin mode. Expired (orphaned) registrations are dropped, never
 *  bound. Entries are appended in time order, so pruning from the front
 *  suffices. */
export function takePendingPluginRegister(
    eligible: (pending: PendingPluginRegister) => boolean = () => true,
): PendingPluginRegister | undefined {
    const now = Date.now();
    while (pendingRegisters.length > 0 && now - pendingRegisters[0]!.ts > PENDING_REGISTER_TTL_MS) {
        pendingRegisters.shift();
    }
    const index = pendingRegisters.findIndex(eligible);
    return index < 0 ? undefined : pendingRegisters.splice(index, 1)[0];
}
const registeredIds = new Map<string, { agent: string; parentConversationId?: string }>();

/** Identity-driven binding (#162): hosts whose model requests carry the SAME
 *  id the MCP shell registered (claude code: every request has
 *  x-claude-code-session-id === CLAUDE_CODE_SESSION_ID === the registered
 *  conversation id) bind the moment any of their requests shows up — no
 *  ordering race with the shell's initialize. */
export function consumePluginRegisterFor(conversationId: string): { agent: string; parentConversationId?: string } | undefined {
    const entry = registeredIds.get(conversationId);
    if (entry !== undefined) {
        // The registration describes the CONVERSATION, not a one-shot token:
        // switching models/upstreams mid-conversation resolves to a NEW
        // session (session key = protocol|upstream|apiKey|conversation) that
        // must still bind — omp TUI flows that switch models would otherwise
        // drop back to wire mode on every switch. Keep the entry and refresh
        // LRU order so the size cap evicts least-recently-active conversations.
        registeredIds.delete(conversationId);
        registeredIds.set(conversationId, entry);
    }
    return entry;
}

export function handlePluginRegister(payload: string, res: import("node:http").ServerResponse): void {
    let parsed: { conversationId?: unknown; agent?: unknown; identity?: unknown; parentConversationId?: unknown };
    try {
        parsed = JSON.parse(payload) as { conversationId?: unknown; agent?: unknown; identity?: unknown };
    } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid JSON body" }));
        return;
    }
    const conversationId = typeof parsed.conversationId === "string" ? parsed.conversationId.trim() : "";
    if (!conversationId) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "conversationId is required" }));
        return;
    }
    const agent = typeof parsed.agent === "string" && parsed.agent.trim() ? parsed.agent.trim() : "launcher";
    // [#1333] optional declared derivation (pi RLM child): the parent
    // conversation the proxy should seed this conversation from.
    let parentConversationId = typeof parsed.parentConversationId === "string" ? parsed.parentConversationId.trim() : "";
    if (parentConversationId === conversationId) parentConversationId = "";
    queuePluginRegister(conversationId, agent, parsed.identity === true, parentConversationId || undefined);
    res.end(JSON.stringify({ ok: true, conversationId, agent }));
}

export function handlePluginCompact(payload: string, res: import("node:http").ServerResponse): void {
    let parsed: { conversationId?: unknown };
    try {
        parsed = JSON.parse(payload) as { conversationId?: unknown };
    } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid JSON body" }));
        return;
    }
    const conversationId = typeof parsed.conversationId === "string" ? parsed.conversationId.trim() : "";
    if (!conversationId) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "conversationId is required" }));
        return;
    }
    const { session, entry } = resolveConversation(conversationId);
    // #760: the verbatim-id fallback above can resolve a session with NO map
    // entry (first call), so only the session itself gates execution.
    if (!session) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({
            ok: false,
            error: entry
                ? `unknown plugin conversation id "${conversationId}" (id registered but session not resident)`
                : `unknown plugin conversation id "${conversationId}" (no model request has arrived with this conversation id yet)`,
        }));
        return;
    }
    markCompactionBoundary(session);
    if (entry) entry.lastSeen = Date.now();
    res.end(JSON.stringify({ ok: true, conversationId }));
}

// #2322: the host named the conversation (pi /name) — remember it as the
// session's display title. B-channel design: a dedicated endpoint (instead
// of a request header) so set/rename/CLEAR are all expressible (empty name =
// clear, falling display back to the derived first-message title) and the
// name lands immediately, not on the next model request.
const HOST_TITLE_MAX = 200;

export function handlePluginSessionName(payload: string, res: import("node:http").ServerResponse): void {
    let parsed: { conversationId?: unknown; name?: unknown };
    try {
        parsed = JSON.parse(payload) as { conversationId?: unknown; name?: unknown };
    } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid JSON body" }));
        return;
    }
    const conversationId = typeof parsed.conversationId === "string" ? parsed.conversationId.trim() : "";
    if (!conversationId) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "conversationId is required" }));
        return;
    }
    if (typeof parsed.name !== "string") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "name must be a string (empty clears)" }));
        return;
    }
    const { session, entry } = resolveConversation(conversationId);
    if (!session) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({
            ok: false,
            error: entry
                ? `unknown plugin conversation id "${conversationId}" (id registered but session not resident)`
                : `unknown plugin conversation id "${conversationId}" (no model request has arrived with this conversation id yet)`,
        }));
        return;
    }
    let name = parsed.name.replace(/\s+/g, " ").trim();
    if (name.length > HOST_TITLE_MAX) name = name.slice(0, HOST_TITLE_MAX);
    if (name) session.meta.hostTitle = name;
    else delete session.meta.hostTitle;
    markDirty(session);
    if (entry) entry.lastSeen = Date.now();
    res.end(JSON.stringify({ ok: true, conversationId }));
}

// #1685: the conversation_id tool parameter is GONE from the manifest — the
// model must never see or echo a conversation id (zero-injection identity:
// the proxy routes by outbound tool_use witness / body id / single-active
// arbitration; see tool-ring.ts). Wire-mode injection serves the kernel
// constants directly, which never carried the param.

export function handlePluginManifest(res: import("node:http").ServerResponse, config: Config, toolPrompts?: ToolPrompts): void {
    // #1192: hosts register whatever the manifest serves verbatim (pi/omp/dsh/
    // opencode native plugins, MCP shims), so advertising an opt-in tool this
    // proxy's config leaves disabled guarantees a rejected call the moment the
    // model uses it. Advertise absorb/acp_rule only when base-config enabled;
    // per-request provider/model overrides may still differ (conservative: the
    // manifest never advertises what the base config disables) and per-session
    // enablement stays enforced at execution (isProxyToolFor / executeProxyTool).
    // #1359: the advertised name is the base-config toolName, matching the
    // plugin-lane gate (which adjudicates the same base block).
    // #3243: toolPrompts is the pack surface's tool descriptions, resolved by the
    // caller from the GLOBAL compress settings — the manifest has no route/model
    // context (hosts fetch it before any request arrives), so provider/model-level
    // promptPack still shapes each request's system prompt while registered tool
    // descriptions follow the top-level pack only. Applied exactly like the wire
    // injector (applyAcpToolOverrides on the ACP core arrays before extras merge).
    const absorbOn = absorbEnabled(config);
    const absorbName = config.absorb?.toolName ?? ABSORB_TOOL_NAME;
    const absorbTools = absorbOn ? absorbToolsFor(absorbName) : undefined;
    // #5765: block-lifecycle tools — one switch (compress.blockOps.enabled),
    // off by default; same conservative #1192 manifest rule as absorb (base
    // config, no route/model context here).
    const blockOpsOn = blockOpsEnabled(config);
    const blockOps = blockOpsOn ? blockOpsTools() : undefined;
    const rulesOn = rulesEnabled(config);
    // #3400: acp_read_original_image restores the full-resolution original of a
    // downscaled image from local session storage. Same conservative #1192
    // rule as absorb: advertised only while the base knob enables the
    // rescale pass (disabled ⇒ no [bili] note ever names it, so a registered
    // copy could only be dead weight). Execution stays always-allowed: it is
    // an idempotent local read, never a state mutation.
    const rescaleOn = imageRescaleEnabled();
    const externalSummary = externalSummaryEnabled(config);
    // #3252: the manifest serves code-mode harnesses too (dsh registers the
    // dsh-bili plugin and its "PTC" preset renders these descriptions as the
    // run_code SDK docs). The binding note on the ACP entries teaches both
    // calling conventions, so the model neither slips a direct call the
    // harness will reject nor dodges the direct call native hosts expect.
    // #3243: the pack surface's tool descriptions (toolPrompts) override the
    // stock descriptions where a promptPack declares its own.
    const acpAnthropic = withAcpNotes(withExternalSummaryTools(applyAcpToolOverrides(BILI_ACP_TOOLS_ANTHROPIC, toolPrompts), externalSummary), "binding");
    const acpOpenai = withAcpNotesOpenAI(withExternalSummaryTools(applyAcpToolOverrides(BILI_ACP_TOOLS_OPENAI, toolPrompts), externalSummary), "binding");
    // Range restore (startId/endId) was removed with CCR (#9228); decompress now
    // carries image-restore only (no startId/endId) on every wire.
    const acpResponses = withAcpNotes(withExternalSummaryTools(applyAcpToolOverrides(BILI_ACP_TOOLS_RESPONSES, toolPrompts), externalSummary), "binding");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
        ok: true,
        protocolVersion: PLUGIN_PROTOCOL_VERSION,
        proxy: "billion-context",
        version: VERSION,
        commit: BUILD_COMMIT,
        toolNames: [...PROXY_TOOL_NAMES, ...(absorbTools ? [absorbName] : []), ...(rulesOn ? [RULE_TOOL_NAME] : []), ...(rescaleOn ? [READ_ORIGINAL_IMAGE_TOOL_NAME] : []), ...(blockOpsOn ? [ACP_RETIRE_TOOL_NAME, ACP_RESTORE_TOOL_NAME, ACP_REWRITE_TOOL_NAME] : [])],
        tools: {
            anthropic: [...acpAnthropic, ...(absorbTools ? [absorbTools.anthropic] : []), ...(rulesOn ? [RULE_TOOL] : []), ...(rescaleOn ? [READ_ORIGINAL_IMAGE_TOOL] : []), ...(blockOps ? blockOps.anthropic : [])],
            openai: [...acpOpenai, ...(absorbTools ? [absorbTools.openai] : []), ...(rulesOn ? [RULE_TOOL_OPENAI] : []), ...(rescaleOn ? [READ_ORIGINAL_IMAGE_TOOL_OPENAI] : []), ...(blockOps ? blockOps.openai : [])],
            responses: [...acpResponses, ...(absorbTools ? [absorbTools.responses] : []), ...(rulesOn ? [RULE_TOOL_RESPONSES] : []), ...(rescaleOn ? [READ_ORIGINAL_IMAGE_TOOL_RESPONSES] : []), ...(blockOps ? blockOps.responses : [])],
        },
        headers: { agent: PLUGIN_AGENT_HEADER, conversation: PLUGIN_CONVERSATION_HEADER, contextWindow: PLUGIN_CONTEXT_WINDOW_HEADER, maxOutput: PLUGIN_MAX_OUTPUT_HEADER, model: PLUGIN_MODEL_HEADER, instructionsMutable: PLUGIN_INSTRUCTIONS_MUTABLE_HEADER, compression: PLUGIN_COMPRESSION_HEADER },
        toolEndpoint: "/__bili/plugin/tool",
        statusEndpoint: "/__bili/plugin/status",
        runtimeInfoEndpoint: "/__bili/plugin/runtime-info",
        // #2652: maxToolDurationMs = the budget's totalTimeoutMs ceiling, so agent-side
        // bridges size their compress-call HTTP wait to the real server bound instead of a
        // fixed constant. Absent when the chain is off (classic summaries commit locally).
        // #9355: fork protocol v3 anchors by forkPoint{rid,time}; the endpoint
        // rejects any payload without a forkPoint regardless of version, so the
        // manifest must not claim to accept the pre-#9355 v1/v2 shapes.
        capabilities: { ...(externalSummary ? { externalSummary: { enabled: true, summaryOptional: true, submittedSummary: "hint", maxToolDurationMs: externalSummaryMaxToolDurationMs(config) } } : {}), fork: { protocolVersion: 3, endpoint: "/__bili/plugin/fork", snapshotEndpoint: "/__bili/plugin/snapshot" } },
    }));
}

export type PluginToolDeps = {
    core: CompressionCore;
    config: Config;
    log: (level: string, msg: string) => void;
    // Browser-reachable origin of THIS proxy (http://host:port) for the human-facing
    // Web UI deep links inside panels/reports; absent in test harnesses/embeds.
    webOrigin?: string;
    // #4571: true when the answering engine is the in-process inline lane —
    // the status panel appends " · inline" so a screenshot names its mode.
    inlineLane?: boolean;
    signal?: AbortSignal;
};

/** Reverse-lookup the conversation id bound to a session id. #656: the
 *  status endpoint's fallback branch picks the latest active SESSION, but a
 *  caller that needs to ADOPT it (an MCP shim whose captured conversation id
 *  went stale after the host resumed) must be told the session's conversation
 *  id, not have its own stale id echoed back. Most-recently-seen binding wins
 *  when several conversations share one session. */
function conversationIdForSession(sessionId: string): string | undefined {
    let bestId: string | undefined;
    let bestSeen = -Infinity;
    for (const [cid, entry] of conversations) {
        if (entry.sessionId === sessionId && entry.lastSeen > bestSeen) {
            bestId = cid;
            bestSeen = entry.lastSeen;
        }
    }
    return bestId;
}

/** Native session ids outrank lookup aliases: shared prompt_cache_key values
 *  must not redirect a parent to a child. Repair legacy conflicting mappings
 *  on lookup; unknown ids still create no session. */
export function resolveConversation(conversationId: string): { session: Session | undefined; entry?: ConversationEntry } {
    let entry = conversations.get(conversationId);
    let session = peekSession(conversationId) ?? (entry ? peekSession(entry.sessionId) : undefined);
    if (!session) {
        session = findSessionByCanonicalId(conversationId);
    }
    if (session && entry?.sessionId !== session.id) {
        recordPluginSession(conversationId, session.id);
        entry = conversations.get(conversationId);
    }
    return { session, entry };
}

// #2620: ref is null exactly when the message is intentionally unaddressable
// (kernel-protected: no numeric ref issued). The kernel's internal sentinel
// never crosses this boundary — null IS the protocol's "no ref" value.
type ForkIdentity = { rawId: string; ref: string | null; identityHash: string };

// Only inspect message content, not arbitrary tool arguments containing a `type` key.
export function comparableHistory(value: unknown): boolean {
    if (value === null || typeof value === "string") return true;
    if (Array.isArray(value)) return value.every(comparableHistory);
    if (!value || typeof value !== "object") return false;
    const part = value as Record<string, unknown>;
    if (part.type !== undefined && !["message", "text", "input_text", "output_text", "thinking", "redacted_thinking", "reasoning", "tool_use", "tool_result", "function_call", "function_call_output"].includes(String(part.type))) return false;
    if (part.type === "tool_use" || part.type === "function_call") return true;
    // #4266: thinking-family blocks project to a named reasoning message and
    // every wire hashes their bytes into that message's text — anthropicToCore
    // reads b.thinking, openaiToCore carries reasoning_content, responsesToCore
    // takes reasoning-item content (or a canonical opaque seed when only
    // encrypted content is present) — so they are comparable by view. A
    // payload-less thinking block carries nothing to compare, so it stays
    // non-comparable (fail-closed: such a session refuses the fork instead of
    // hashing a view with an unknowable content surface).
    if (part.type === "thinking") return typeof part.thinking === "string" || typeof part.signature === "string";
    if (part.type === "redacted_thinking") return typeof part.data === "string";
    if (part.type === "reasoning") return true;
    if (part.audio !== undefined && part.audio !== null) return false;
    if (part.content !== undefined) return comparableHistory(part.content);
    if (part.output !== undefined) return comparableHistory(part.output);
    if (part.parts !== undefined) return comparableHistory(part.parts);
    return typeof part.text === "string" || Array.isArray(part.tool_calls);
}
// #9355 op_seq fork: the client identifies the fork point by message rid
// (the ledger's one-shot identity) and/or wall-clock time. The server
// resolves them to an op_seq watermark (the ledger's append order) and cuts
// the flow there — reproducing the conversation as it stood at that point,
// including state from before any later compaction. rid wins when both are
// present (a rid is exact; a timestamp only approximates a position).
type ForkPoint = { rid?: number; time?: number };
type ForkRequest = {
    parentConversationId: string;
    childConversationId: string;
    idempotencyKey: string;
    forkPoint: ForkPoint;
};

function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    if (value !== null && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

function forkHash(value: unknown): string {
    return createHash("sha256").update(stableJson(value), "utf8").digest("hex");
}

function forkOrderHash(messages: ForkIdentity[]): string {
    return createHash("sha256").update(JSON.stringify(messages), "utf8").digest("hex");
}

function forkToolIsError(message: CoreMessage): boolean {
    return (message as CoreMessage & { toolIsError?: boolean }).toolIsError === true;
}

// Fork identity digests ONLY fields present on BOTH sides of the comparison:
// the parent snapshot cells AND the child's replayed bytes re-projected at
// ingress. thinkingTokens is deliberately EXCLUDED — the host projects it onto
// prepared arrays (projectThinkingMass) and it never exists in the client's
// bytes, so digesting it flags every stamped cell as spurious drift (the
// GENERATED_METERING_FIELDS doctrine). Signed thinking content IS identity:
// its carrier rides thinkingSignature / googleThoughtSignature, so a rotated
// signature reads as drift (advisory adoption, one unfolded request) instead
// of silently inheriting stale signature bytes (#1960 territory). The opaque
// redacted_thinking payload is payload-addressed like images (#3751): its
// projected text is a constant label carrying no bytes, so without this slot
// a rotated payload under an unchanged id would pass the gate and inherit
// stale bytes silently — the raw block's data digests into the tuple instead.
function redactedPayloadDigest(message: CoreMessage): string | null {
    const block = (message as CoreMessage & { rawAnthropicBlock?: { type?: unknown; data?: unknown } }).rawAnthropicBlock;
    if (!block || block.type !== "redacted_thinking" || typeof block.data !== "string") return null;
    return createHash("sha256").update(block.data, "utf8").digest("hex").slice(0, 16);
}

export function forkMessageIdentityHash(message: CoreMessage): string {
    const m = message as CoreMessage & { thinkingSignature?: string; googleThoughtSignature?: string };
    return forkHash([m.role, m.contentType, m.text ?? null, m.toolName ?? null, m.toolCallId ?? null, m.thinkingSignature ?? null, m.googleThoughtSignature ?? null, m.summaryOfBlockId ?? null, forkToolIsError(m), redactedPayloadDigest(m)]);
}

/** #2077 CoW view equality for rememberPluginMessages' prefix walk: compares
 *  exactly the field set forkMessageIdentityHash digests, plus id. An id
 *  prefix match alone would keep a stale snapshot when a resent history flips
 *  an adapter-attached flag (toolIsError) under unchanged ids — the snapshot
 *  must track every byte fork matching can see. If an adapter ever attaches a
 *  new runtime field, it MUST be added here and to forkMessageIdentityHash
 *  together. */
// thinkingTokens compares PRESENCE only (see forkMessageIdentityHash: the
// value itself is one-sided metering noise, re-derived every turn — comparing
// it would stop the CoW walk at every stamped cell and replace the whole
// snapshot view on each turn). Presence is view-relevant: a freshly stamped
// cell must displace an unstamped stored copy (or vice versa when attribution
// ends), otherwise the stored snapshot silently loses — or keeps — the hidden
// mass marker.
function sameSnapshotView(a: CoreMessage, b: CoreMessage): boolean {
    const am = a as CoreMessage & { thinkingSignature?: string; googleThoughtSignature?: string };
    const bm = b as CoreMessage & { thinkingSignature?: string; googleThoughtSignature?: string };
    return a.id === b.id && a.role === b.role && a.contentType === b.contentType
        && a.text === b.text && a.toolName === b.toolName && a.toolCallId === b.toolCallId
        && am.thinkingSignature === bm.thinkingSignature && am.googleThoughtSignature === bm.googleThoughtSignature
        && (typeof a.thinkingTokens === "number") === (typeof b.thinkingTokens === "number")
        && a.summaryOfBlockId === b.summaryOfBlockId
        && forkToolIsError(a) === forkToolIsError(b);
}

/** #3741: classified verdict of the first-request inherited-prefix gate.
 *  `reason` is a stable failure class plus minimal evidence — safe to log and
 *  echo to the client (truncated ids/hashes only, never message content).
 *  Each evidence part appears only when ITS OWN check failed — a cell whose ref
 *  mapping was pruned (id+hash intact) reports ref-broken alone, not drift. */
type PublicForkPrefixVerdict = { ok: true } | { ok: false; reason: string };

const FORK_PREFIX_ID_PREVIEW = 16;
const FORK_PREFIX_HASH_PREVIEW = 12;

function forkPrefixPreview(value: string): string {
    return value.length > 0 ? value.slice(0, FORK_PREFIX_ID_PREVIEW) : "-";
}

/** Read under the session lock; compare ordered semantics, never just an id set.
 *  #3741: returns a classified verdict instead of a bare boolean — the 409 path
 *  was a total diagnostic blind spot. The classes separate the three drift
 *  shapes that matter for triage: id-drift (re-minted/renormalized history —
 *  version skew or host body rewrite), hash-drift-under-same-id (adapter-attached
 *  flags like toolIsError flipped under unchanged bytes), and structural shape
 *  changes (shorter replay, unmappable body). Any unexpected error stays
 *  fail-closed exactly as before. */
export function publicForkInputCheck(session: Session, protocol: WireProtocol, parsed: unknown): PublicForkPrefixVerdict {
    const prefix = session.pluginSnapshot;
    if (session.metadata.publicForkReceipt === undefined) return { ok: false, reason: "receipt-missing" };
    if (!prefix) return { ok: false, reason: "snapshot-missing" };
    try {
        const incoming = incomingCoreMessages(protocol, parsed);
        if (incoming === null) return { ok: false, reason: `incoming-unmappable (protocol=${protocol})` };
        if (incoming.length < prefix.length) return { ok: false, reason: `prefix-longer-than-incoming (expected=${prefix.length} incoming=${incoming.length})` };
        for (let index = 0; index < prefix.length; index += 1) {
            const expected = prefix[index]!;
            const candidate = incoming[index]!;
            const ref = session.state.messageRefs.byRaw[expected.id];
            // #2620: protected tool calls/results carry the kernel BLOCKED sentinel (no numeric
            // ref, byRef never holds it) — a legitimate state, not a broken mapping.
            const refOk = ref !== undefined && (ref === BLOCKED_REF || session.state.messageRefs.byRef[ref] === expected.id);
            const idOk = candidate.id === expected.id;
            const expectedHash = forkMessageIdentityHash(expected);
            const candidateHash = forkMessageIdentityHash(candidate);
            if (!refOk || !idOk || candidateHash !== expectedHash) {
                const parts = [`cell-mismatch@${index}`];
                if (!refOk) parts.push(`ref-broken (rawId=${forkPrefixPreview(expected.id)} ref=${ref ?? "MISSING"})`);
                if (!idOk) parts.push(`id-drift expected=${forkPrefixPreview(expected.id)} got=${forkPrefixPreview(candidate.id)}`);
                else if (candidateHash !== expectedHash) parts.push(`hash-drift-under-same-id role=${candidate.role} expected-hash=${expectedHash.slice(0, FORK_PREFIX_HASH_PREVIEW)} got-hash=${candidateHash.slice(0, FORK_PREFIX_HASH_PREVIEW)}`);
                return { ok: false, reason: parts.join(" ") };
            }
        }
        return { ok: true };
    } catch (err) {
        return { ok: false, reason: `projection-error (${err instanceof Error ? err.message : String(err)})` };
    }
}

/** Cheap, cache-backed read of the fork parentRevision. forkSnapshot() is a
 *  pure function of the session content and status polling would otherwise
 *  re-hash the entire history on
 *  every call (#2017 review item E); revisionEpoch — bumped by markDirty on
 *  every mutation — keys the cache, so an unchanged session costs O(1).
 *  Same fail-closed errors as forkSnapshot itself propagate to the caller. */
function sessionRevisionOf(session: Session): string {
    const epoch = session.revisionEpoch ?? 0;
    const cache = session.pluginRevisionCache;
    if (cache && cache.epoch === epoch) return cache.revision;
    const revision = forkSnapshot(session).parentRevision;
    session.pluginRevisionCache = { epoch, revision };
    return revision;
}

/** #5140 item 4: a non-retained parent cold-restored in shadow mode loses its
 *  resident pluginSnapshot (persist.ts retention gate) even though index.db
 *  still holds the independently recorded unfolded raw tail. Rebuild that tail
 *  through its LOGICAL tailSeqs projection (never append-log order, never the
 *  folded envelope) and prove it IS this session's complete ordered history
 *  before it may stand in for the snapshot: every seq resolves (zero gaps), ids
 *  equal state.lastPassIds in exact order, and it sits under the UTF-8 byte cap.
 *  Pure — never mutates the session. Any miss returns null so callers fail
 *  closed exactly as before. */
// #5140 CI-red follow-up: every reconstruction miss records WHICH gate fired,
// so a 409 SNAPSHOT_UNAVAILABLE is diagnosable from server logs and the
// client-visible error instead of being one silent null among five.
const reconMissGate = new Map<string, { gate: string; at: number }>();
const reconMissLastLogMs = new Map<string, number>();

function reconMiss(session: Session, gate: string, detail?: string): null {
    const why = detail ? `${gate} ${detail}` : gate;
    const key = `${session.id}:${gate}`;
    const now = Date.now();
    if (now - (reconMissLastLogMs.get(key) ?? 0) >= 10_000) {
        reconMissLastLogMs.set(key, now);
        loggerLog("warn", `[plugin] raw-tail reconstruction unavailable for ${session.id} (${why}) — snapshot/fork falls back to the legacy path`);
    }
    reconMissGate.set(session.id, { gate: why, at: now });
    return null;
}

function reconMissReason(sessionId: string): string | undefined {
    const hit = reconMissGate.get(sessionId);
    return hit && Date.now() - hit.at < 30_000 ? hit.gate : undefined;
}

// #5188 round 3: #5140's flake was a timing race — the ctor's first sidecar open
// died on a transient disk spike under shard load, the resource cleared
// milliseconds later, and the cold-restore snapshot request arrived before any
// post-spike recovery attempt had fired. When reconstruction is actually needed
// and the sidecar is merely MISSING (recoverable without restart), the two
// user-visible 409 paths wait a bounded moment for that self-recovery instead
// of racing it. Latched-disabled never waits — waiting cannot help there. The
// pre-lock read of pluginSnapshot/lastPassIds is fine for gating: a stale answer
// only costs one unnecessary wait or skips one (same immediate 409 as before).
async function waitForReconstructionReplicas(session: Session): Promise<void> {
    if (session.pluginSnapshot !== undefined) return;
    const expected = session.state.lastPassIds;
    if (!expected || expected.length === 0) return;
    const store = getStore();
    if (store.replicasAvailable()) return;
    if (store.sidecarDownReason() !== "sidecar-missing") return;
    await store.waitForReplicas();
}

function reconstructRawTailForFork(session: Session): CoreMessage[] | null {
    const expected = session.state.lastPassIds;
    if (!expected || expected.length === 0) return reconMiss(session, "empty-lastPassIds");
    const store = getStore();
    if (!store.replicasAvailable()) return reconMiss(session, "replicasUnavailable", store.sidecarDownReason());
    const seqs = store.unifiedTailSeqs(session.id);
    if (!seqs || seqs.length === 0) return reconMiss(session, "empty-tailSeqs", `expected=${expected.length}`);
    const rows = store.unifiedTailViewRows(session.id);
    if (!rows) return reconMiss(session, "null-tailViewRows", `seqs=${seqs.length}`);
    const bySeq = new Map<number, string>();
    for (const row of rows) bySeq.set(row.seq, row.content);
    const out: CoreMessage[] = [];
    for (const seq of seqs) {
        const content = bySeq.get(seq);
        if (content === undefined) return reconMiss(session, "gap-tailRow", `seq=${seq}/${seqs.length} rows=${rows.length}`); // gap: a logical seq has no stored row
        let msg: CoreMessage;
        try { msg = JSON.parse(content) as CoreMessage; } catch { return reconMiss(session, "unparseable-row", `seq=${seq}`); }
        if (typeof msg.id !== "string" || typeof msg.role !== "string") return reconMiss(session, "bad-row-shape", `seq=${seq}`);
        out.push(msg);
    }
    if (out.length !== expected.length) return reconMiss(session, "length-mismatch", `rows=${out.length} expected=${expected.length}`);
    for (let i = 0; i < out.length; i += 1) if (out[i]!.id !== expected[i]) return reconMiss(session, "id-mismatch", `index=${i}`);
    const cap = publicSnapshotCapBytes();
    if (Buffer.byteLength(stableJson(out), "utf8") > cap) return reconMiss(session, "cap-exceeded");
    reconMissGate.delete(session.id);
    return out;
}

/** #7658 wiring 2: the egress op-log snapshot source. An egress-on
 *  session's unified leg is frozen, so once the in-memory raw snapshot is
 *  gone (dropOverCap under BILI_PUBLIC_SNAPSHOT_CAP_BYTES, or a cold
 *  process whose reconstruction only sees the frozen-at-arm-point rows)
 *  the flow is the ONLY place that still holds the full history — and it
 *  is the content authority by ruling 7439-5, same source the lane serves
 *  from. Last resort after the raw snapshot and the raw-tail
 *  reconstruction, so sessions where those still work keep today's
 *  behavior. */
export function egressOpLogSource(session: Session): CoreMessage[] | null {
    if (session.metadata.egressAuthority !== true) return null;
    const st = getStore().egressOpLogStore();
    if (!st) return null;
    // The view read is a FLOW REPLAY — it throws EgressStateCorruptError on a
    // damaged log (the same hard-fail the lanes hit every request). This
    // helper runs in the fork route OUTSIDE its structured-error try, so a
    // damaged parent must degrade to "no source" (a clean 409
    // SNAPSHOT_UNAVAILABLE from forkSnapshot) rather than an unhandled 500.
    // The child's own recovery walk decides the copied log's health.
    let view;
    try {
        view = st.egressStateView(session.id);
    } catch (err) {
        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        loggerLog("warn", `[plugin] egress op-log fork source unreadable for ${session.id} — fork falls through to the next source: ${String(err)}`);
        return null;
    }
    // #8841: the fork source must be the kernel's DENSE conversation, aligned to
    // the kernel's live ref map — not a direction-filtered subset. The kernel
    // numbers EVERY conversation message by r<rid> (messageRefs: m0000N <-> rN),
    // INCLUDING assistant replies the client echoed back (each occupies its own
    // ref). The flow stores request rows with those stamped r<rid> ids, but
    // capture rows (server replies recorded at generation time, #8452/#8751)
    // store a content-hash id (h_...) instead, and an UN-echoed capture was never
    // presented to the kernel so it has no r<rid> ref at all.
    //
    // The previous attempt dropped every 'res' row to dodge the byRaw 409 -- but
    // an echoed assistant reply IS a kernel conversation message, so dropping it
    // punched a hole in the ref sequence (m00001, m00003, m00005 ...) and every
    // compress range spanning the hole died on "refs no longer back any visible
    // message". Align instead of exclude: keep a flow row iff the kernel knows its
    // r<rid> id, and re-key the row's id to that r<rid>. Un-echoed captures (no
    // r<rid> ref) drop out; echoed replies stay as the dense conversation messages
    // they are, so the ref sequence has no gaps.
    const byRaw = session.state.messageRefs.byRaw;
    // #8887: a rendered summary carrier (flow type "acp_summary", id acp_summary_bN) is a
    // first-class member of a folded conversation, but assignRefs never issues it a ref
    // (kernel assignRefs: "no ref is ever assigned"), so it has NO r<rid> entry in byRaw. Keep it
    // beside the ref-backed rows, else a folded parent loses its summary on the fork
    // identity path (the carrier row would be filtered out and the fold invisible to fork).
    // #9121: legacy ledgers may carry acp_turn_sep_* rows (booked before the
    // flow writer refused them). They are OUTBOUND-ONLY artifacts — drop them
    // at the source so every consumer (fold/fork/compress) replays a clean
    // conversation and the fold's full diff force-retires the stale rows.
    const conversation = view.filter((r) => r.type !== "system" && (byRaw[`r${r.rid}`] !== undefined || r.type === "acp_summary") && !isResponsesTurnSeparatorId(r.msgid));
    if (conversation.length === 0) return null;
    const rebuilt = rebuildCoreFromLog(conversation);
    if (!rebuilt) return null;
    // #9052: bake the flow's STRUCTURED rid (row.rid) onto the rebuilt
    // conversation at source — the record leg binds rows BY RID and the
    // fold's attestation reads message.ledgerSeq. See stampFlowNumbers.
    return stampFlowNumbers(rebuilt, conversation);
}

/** #7658 wiring 2: ONE source chain for the snapshot identity AND the
 *  child's inherited pluginSnapshot — the two must agree, so both ride
 *  this helper (the fork route used to compute the first two links on its
 *  own and null-slice when only the op-log fallback had a source). */
function forkSourceOf(session: Session, source?: CoreMessage[] | null): CoreMessage[] | null {
    if (source != null) return source;
    if (session.metadata.egressAuthority === true) {
        // #8841: on the egress plane the op-log IS the normative fork identity —
        // it is the only source whose ids agree with the kernel's live byRaw
        // map (the flow stores stamped r<rid> ids; the in-memory pluginSnapshot
        // is a MIX of r<rid> swap-hit ids and h_ new-message ids that never got
        // stamped, so forkSnapshot's byRaw[m.id] check 409s on the h_ rows).
        // The op-log source is the replicated flow/state tables rebuilt verbatim
        // (issue spec #2: "fork 完全走复制 oplog ... 从表重建"), with the
        // in-memory snapshot and the raw-tail reconstruction kept only as
        // fallbacks for the cases where the op-log is legitimately unavailable:
        // a child whose flow has not been copied yet (childRevision read in
        // handlePluginFork before publishForkSession) and a corrupted/capped
        // parent whose op-log read throws or is empty.
        return egressOpLogSource(session) ?? session.pluginSnapshot ?? reconstructRawTailForFork(session);
    }
    return session.pluginSnapshot ?? reconstructRawTailForFork(session) ?? egressOpLogSource(session);
}

function forkSnapshot(session: Session, source?: CoreMessage[] | null) {
    const messages = forkSourceOf(session, source);
    if (!messages) {
        const capped = session.metadata.publicSnapshotCapped === true;
        const base = capped ? "raw snapshot exceeded the retention cap (BILI_PUBLIC_SNAPSHOT_CAP_BYTES); fork is refused rather than retaining an unbounded raw copy" : "raw snapshot unavailable; send a fresh plugin model request";
        // the capped base names the refusal itself; a gate recorded under it is
        // incidental (reconstruction may bail before reaching the cap check)
        const why = capped ? undefined : reconMissReason(session.id);
        throw new Error(why ? `${base} [reconstruction: ${why}]` : base);
    }
    // #4266 mechanism 1: signed thinking is no longer an opaque refusal. Wire
    // thinking/redacted_thinking blocks project to a named reasoning message
    // (anthropicToCore), so they are comparable by view. The host-projected
    // metering mass (thinkingTokens, cache-ledger GENERATED_METERING_FIELDS)
    // stays OUT of fork identity: it exists only on prepared arrays, never in
    // the client's bytes, and is re-derived every turn — digesting it would
    // flag every stamped cell as spurious drift on the child's first request.
    // Signed content rides thinkingSignature/googleThoughtSignature inside the
    // identity hash, so only genuinely uncomparable content (images, audio,
    // publicSnapshotTextComparable === false) still refuses.
    if (session.metadata.publicSnapshotTextComparable === false) throw new Error("multimodal or opaque content cannot be compared by text");
    const orderedMessages = messages.map((m, i): ForkIdentity => {
        // #8887: a rendered summary carrier (acp_summary_bN, role "system") is a kernel
        // view artifact — assignRefs never issues it a ref, so it is not
        // citable and has no byRaw entry. It is a first-class member of a folded
        // conversation; carry it with a null ref exactly like the BLOCKED_REF case.
        if (isRenderedSummaryMessage(m)) {
            return { rawId: m.id, ref: null, identityHash: forkMessageIdentityHash(m) };
        }
        const ref = session.state.messageRefs.byRaw[m.id];
        // #2620: protected tool calls/results map to the kernel BLOCKED sentinel by design
        // (kernel assignRefs) — no numeric ref exists and byRef never holds it, so the
        // bidirectional check applies only to numeric refs; genuine corruption still fails.
        // #2676: name the offending message in the error — a bare invariant string gave no
        // clue which of hundreds of snapshot entries broke the mapping.
        if (!ref || (ref !== BLOCKED_REF && session.state.messageRefs.byRef[ref] !== m.id)) throw new Error(`raw/ref mapping inconsistent (msg ${i + 1}/${messages.length} role=${m.role} tool=${m.toolName ?? "-"} ref=${ref ?? "MISSING"} rawId=${m.id.slice(0, 16)})`);
        return { rawId: m.id, ref: ref === BLOCKED_REF ? null : ref, identityHash: forkMessageIdentityHash(m) };
    });
    // #2671 Phase 2b (fork protocol v2): the revision token is now
    // {sessionId, seq, active block set} — stable across any churn that does
    // not move the ordered snapshot or the active blocks (v1 hashed the whole
    // state, so unrelated activity flipped it; see forkParentRevisionLegacy).
    // The deep fork checks (orderHash +
    // byte-exact prefix comparison below) remain the correctness boundary;
    // the revision is only the cheap early-exit token.
    const activeBlockSet = session.state.blocks.filter((b) => b.active).map((b) => b.blockId).sort();
    const parentRevision = forkHash({ sessionId: session.id, seq: orderedMessages.length, blockSet: activeBlockSet });
    // #9355: expose per-message first-observed wall clock (epoch ms) so the
    // client can send forkPoint{rid, time}. Read from the egress ledger's ts
    // column (authoritative, immutable, never renumbered #9013) - NOT from the
    // message objects: stampFlowNumbers deliberately does not bake ts into the
    // shared source (#9052: baking ts there desyncs the U-gate on compress /
    // fold). Keyed by snapshot rawId (`r<rid>` for conversation rows) so the
    // client reads timestamps[anchorRawId]. Rows without a numeric rid (summary
    // carriers) are skipped - the client falls back to a rid-only anchor for
    // those (the resolver keys on rid, which orderedRids still carries).
    let timestamps: Record<string, number> = {};
    if (session.metadata.egressAuthority === true) {
        const tsStore = getStore().egressOpLogStore();
        if (tsStore) {
            try {
                for (const row of tsStore.egressStateView(session.id)) {
                    if (typeof row.ts !== "number" || typeof row.rid !== "number" || row.rid < 1) continue;
                    timestamps[`r${row.rid}`] = row.ts;
                }
            } catch (err) {
                if (err instanceof EgressFullTableLoadError) throw err;
                loggerLog("warn", `[plugin] forkSnapshot anchor-ts view unreadable for ${session.id} - timestamps fall back to empty: ${String(err)}`);
            }
        }
    }
    return { protocolVersion: 2, status: "exact", sessionId: session.id, parentRevision, orderHash: forkOrderHash(orderedMessages), orderedMessages, orderedRids: messages.map((m) => m.ledgerSeq), timestamps, messages: messages.map((m, i) => ({ rawId: m.id, ref: orderedMessages[i]!.ref, role: m.role, text: m.text, toolName: m.toolName, toolCallId: m.toolCallId, contentType: m.contentType, toolIsError: forkToolIsError(m) })) };
}

/** #2671 Phase 2b transition digest: fork protocol v1 hashed the ENTIRE
 *  snapshot ({sessionId, messages, state, blockContents, contentStore}) so any
 *  unrelated churn (stats nudges, image-restore rewrites) flipped
 *  parentRevision and forced spurious 409s.
 *  v2 hashes only {sessionId, seq, active block set}. CCR removal (#9228)
 *  dropped contentStore from the store, so this legacy digest — now 4 fields —
 *  can no longer reproduce a v1-era token: the POST fallback below is
 *  effectively dead (a stale v1 revision always conflicts). Kept only to make
 *  the transition explicit; drop it (and the fallback) once no v1 client can
 *  exist. */
function forkParentRevisionLegacy(session: Session): string {
    const messages = session.pluginSnapshot;
    if (!messages) throw new Error("raw snapshot unavailable");
    const state = { ...session.state };
    return forkHash({ sessionId: session.id, messages, state, blockContents: Object.fromEntries(session.blockContents) });
}

// #4942: async — on network storage backends the existence probes must be
// able to reach the DB (the sync facade misses by design there). Materialization
// must ride the SAME async seam: a sync getSession after an async probe would
// mint an EMPTY resident ghost for a DB-only id, and that ghost then poisons
// every later getSessionAsync of the id for the process lifetime.
async function resolveForkConversation(id: string): Promise<Session | undefined> {
    if (peekSession(id)) return peekSession(id);
    if (await getStore().loadAsync(id)) return getSessionAsync(id);
    const { session, entry } = resolveConversation(id);
    if (session) return session;
    const persistedId = entry?.sessionId ?? id;
    if (!(await getStore().loadAsync(persistedId))) return undefined;
    return getSessionAsync(persistedId);
}

/** #2601 freshness window for persona-lineage following — same family as
 *  SPLIT_CANARY_FRESH_MS (splitSessionWarnings): a fork that has not carried
 *  traffic for this long is not "live" anymore and the parent id routes home. */
const PERSONA_LINEAGE_FRESH_MS = 10 * 60 * 1000;

/** #2948: does the session hold usable refs? A `|sub:` descendant that never
 *  rendered a message holds none — the aux/side-lane shape: dsh auto-review
 *  blobs fork onto their own lane and carry perpetual traffic (stats.requests
 *  bumped, kernel state untouched / turns failing mid-prepare), so they look
 *  "live" under every freshness criterion yet can serve NOTHING a management
 *  call needs. Every compress/decompress/acp_status routed there fails
 *  "every ref is unknown to this session" (the #2948 breaker), so such a lane
 *  can never be a lineage-follow target. byRef is the sharp test: blocked
 *  entries live in byRaw only and are unusable anyway. */
function holdsRefs(s: Session): boolean {
    return Object.keys(s.state.messageRefs?.byRef ?? {}).length > 0;
}

/** #2601: persona-fork descendants of a raw host id — sessions on a
 *  `${rawId}|sub:` persona lane (the #5095 lane-token fork or the #970 split)
 *  that actually carried traffic, are fresh, AND hold refs (#2948: freshness alone
 *  selected ref-less aux lanes — see holdsRefs). Grouping by
 *  `id.split("|sub:")[0]` is the house idiom (splitSessionWarnings, #2170
 *  canary). Sorted by lastSeen descending (listSessions order). */
function personaDescendantsOf(baseId: string): Session[] {
    if (baseId.includes("|sub:")) return [];
    const prefix = `${baseId}|sub:`;
    const now = Date.now();
    return listSessions().filter((s) => s.id.startsWith(prefix) && (s.stats?.requests ?? 0) > 0 && now - (s.lastSeen ?? 0) <= PERSONA_LINEAGE_FRESH_MS && holdsRefs(s));
}

/** #3397: highest ref number cited anywhere in the tool arguments
 *  (`mNNNNN`, the kernel's ref format) — recursive string walk. 0 = none. */
function maxCitedRefNum(args: Record<string, unknown>): number {
    let max = 0;
    const visit = (v: unknown): void => {
        if (typeof v === "string") {
            for (const m of v.matchAll(/\bm(\d{5,})\b/g)) max = Math.max(max, Number(m[1]));
        } else if (Array.isArray(v)) {
            for (const item of v) visit(item);
        } else if (v !== null && typeof v === "object") {
            for (const item of Object.values(v as Record<string, unknown>)) visit(item);
        }
    };
    visit(args);
    return max;
}

/** #3397: highest ref this session ever minted — byRef only grows (kernel
 *  id-never-reused contract), so a fork whose frontier sits below a cited
 *  ref cannot hold it. Same shape as stream.ts beyondFrontierNote. */
function highestMintedRefNum(s: Session): number {
    let max = 0;
    for (const ref of Object.keys(s.state.messageRefs?.byRef ?? {})) {
        const m = /^m(\d{5,})$/.exec(ref);
        if (m) max = Math.max(max, Number(m[1]));
    }
    return max;
}

/** #2601: the lineage's live session when the host-stamped RAW parent went
 *  FROZEN before the fork was born — the fork is that parent's continuation,
 *  and the host's compress/decompress/acp_status forwards (which keep
 *  stamping the raw id, because dsh cannot know bili derived a `|sub:` key)
 *  must follow it or strand on refs the frozen parent no longer holds — the
 *  #2601 "every ref is unknown to this session" breaker. The discriminator
 *  is BIRTH ORDER, not freshness: `fork.createdAt > parent.lastSeen` means
 *  the parent saw NO traffic after the fork was minted (frozen), so the
 *  fork's namespace is the only one the host's refs can live in. A parent
 *  that kept receiving turns after the fork was created (parallel persona
 *  forks / subagent lanes sharing the base id) stays authoritative — it is
 *  live, ITS namespace holds the refs, and re-routing the host's calls into
 *  a fork's namespace reproduces the same breaker in reverse (the dsh
 *  fusion-board incident: 8× cannot-anchor after the redirect; the
 *  pre-fix `fork.lastSeen > parent.lastSeen` rule also matches this shape —
 *  a still-active parent with a merely fresher parallel fork). Undefined
 *  when the parent is still the live session (switch back to the raw
 *  persona self-heals: the parent's lastSeen lands strictly after the
 *  fork's createdAt) or when no descendant holds refs (#2948: a ref-less
 *  aux lane is not a target — following it reproduces the same breaker it
 *  exists to cure; candidates are filtered in personaDescendantsOf, so a
 *  ref-holding sibling still wins over a fresher ref-less one).
 *  #3397: several forks can be live at once — dsh's chatty sidecar persona
 *  fires every few seconds while the owner conversation idles, so raw
 *  recency picked the WRONG fork and the call died on its small ref space
 *  ("every ref is unknown"). When the arguments cite refs, prefer a fork
 *  whose minted ref space can contain them (frontier ≥ max cited); with no
 *  fit or no citation the pick falls back to recency — identical to the
 *  pre-fix behavior, never worse. (#3647: the candidate filter below is
 *  birth-order — see the head of this comment.) */
function livePersonaDescendant(parent: Session, maxCited?: number): Session | undefined {
    if (parent.id.includes("|sub:")) return undefined;
    const cands = personaDescendantsOf(parent.id).filter((s) => (s.createdAt ?? 0) > (parent.lastSeen ?? 0));
    if (cands.length === 0) return undefined;
    const cited = maxCited ?? 0;
    if (cited > 0) {
        const fits = cands.filter((s) => highestMintedRefNum(s) >= cited);
        if (fits.length > 0) return fits[0]; // listSessions order = lastSeen desc
    }
    return cands[0];
}

/** #2601: pick the witness session when it is a fresh `|sub:` fork of the
 *  stale parent — the #2601 incident shape: the host-stamped native caller
 *  (raw id) conflicts with the outbound witness because the tool call was
 *  minted in the fork's ref space. A lineage witness is not a spoof; a
 *  FOREIGN witness keeps the #2024 rules (refusal / native-caller override).
 *  Also follows when the caller itself is a fork whose parent minted the
 *  call (witness = base session) — same lineage, base of the same root. */
function personaLineageWitness(witnessIds: Set<string>, resolvedId: string): Session | undefined {
    const base = resolvedId.split("|sub:")[0]!;
    for (const w of witnessIds) {
        if (w === resolvedId) continue;
        if (!w.includes("|sub:") && w !== base) continue; // witness must be in the same lineage root
        if (w.includes("|sub:") && w.split("|sub:")[0] !== base) continue;
        const s = peekSession(w);
        if (s && (s.stats?.requests ?? 0) > 0 && Date.now() - (s.lastSeen ?? 0) <= PERSONA_LINEAGE_FRESH_MS) return s;
    }
    return undefined;
}

function forkReply(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
}

export async function handlePluginSnapshot(conversationId: string, res: ServerResponse): Promise<void> {
    if (!conversationId) return forkReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "conversationId is required" });
    const session = await resolveForkConversation(conversationId);
    if (!session) return forkReply(res, 404, { ok: false, code: "PARENT_NOT_FOUND", error: "unknown plugin conversation" });
    acquireInFlight(session);
    try {
        await waitForReconstructionReplicas(session); // #5188 round 3: don't race self-recovery into a 409
        await withSessionLock(session, () => forkReply(res, 200, { ok: true, conversationId, ...forkSnapshot(session) }));
    } catch (err) {
        forkReply(res, 409, { ok: false, status: "unavailable", code: "SNAPSHOT_UNAVAILABLE", error: String(err) });
    } finally {
        releaseInFlight(session);
    }
}

function parseForkRequest(payload: string): ForkRequest {
    const value: unknown = JSON.parse(payload);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected fork object");
    const b = value as Record<string, unknown>;
    const identifier = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && v.trim() === v && !/[\x00-\x1f\x7f]/.test(v);
    if (!identifier(b.parentConversationId) || !identifier(b.childConversationId) || !identifier(b.idempotencyKey)) throw new Error("invalid fork identity");
    if (b.parentConversationId === b.childConversationId) throw new Error("parent and child must differ");
    const fp = b.forkPoint as Record<string, unknown> | null;
    if (!fp || typeof fp !== "object" || Array.isArray(fp)) throw new Error("invalid forkPoint (expected {rid?, time?})");
    const rid = fp.rid;
    const time = fp.time;
    if (rid === undefined && time === undefined) throw new Error("forkPoint needs at least one of rid / time");
    if (rid !== undefined && (!Number.isSafeInteger(rid) || (rid as number) < 1)) throw new Error("invalid forkPoint.rid (expected a positive integer ledger number)");
    if (time !== undefined && (!Number.isSafeInteger(time) || (time as number) < 0)) throw new Error("invalid forkPoint.time (expected a non-negative epoch ms)");
    return {
        parentConversationId: b.parentConversationId,
        childConversationId: b.childConversationId,
        idempotencyKey: b.idempotencyKey,
        forkPoint: { ...(rid !== undefined ? { rid: rid as number } : {}), ...(time !== undefined ? { time: time as number } : {}) },
    };
}

/** [#2399 stage 2] omp/pi identity-register their session ids at session_start
 *  — BEFORE a fork child's first model request can trigger the extension-side
 *  adoption — so a fork POST for such a child arrives with the id already in
 *  registeredIds. That register carries the SAME parent the fork request
 *  declares, so it is a compatible lineage claim by the same host, not a rival
 *  child: allow the fork through and drop the register entry on success (the
 *  fork-created conversation then binds by the conversations map, exactly like
 *  a dsh-style child that never registered). A registered id WITHOUT a parent
 *  declaration, or with a different parent, stays a conflict. */
function forkChildHeldBySameParent(child: string, parent: string): boolean {
    return registeredIds.get(child)?.parentConversationId === parent;
}

export async function handlePluginFork(payload: string, res: ServerResponse): Promise<void> {
    let request: ForkRequest;
    try { request = parseForkRequest(payload); }
    catch (err) { return forkReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: String(err) }); }
    const requestHash = forkHash(request);
    const replay = async (): Promise<boolean> => {
        await getStore().recoverCompletedFork(request.childConversationId);
        const existing = await resolveForkConversation(request.childConversationId);
        if (!existing) return false;
        const receipt = existing.metadata.publicForkReceipt as { requestHash?: unknown; response?: unknown } | undefined;
        if (receipt?.requestHash === requestHash) forkReply(res, 200, { ...(receipt.response as Record<string, unknown>), replayed: true });
        else forkReply(res, 409, { ok: false, code: "CHILD_CONFLICT", error: "child conversation already exists or idempotency payload differs" });
        return true;
    };
    try { if (await replay()) return; }
    catch (err) { return forkReply(res, 503, { ok: false, status: "unavailable", code: "FORK_FAILED", error: String(err) }); }
    if (conversations.has(request.childConversationId) || pendingRegisters.some((r) => r.conversationId === request.childConversationId) || (registeredIds.has(request.childConversationId) && !forkChildHeldBySameParent(request.childConversationId, request.parentConversationId))) return forkReply(res, 409, { ok: false, code: "CHILD_CONFLICT", error: "child conversation already registered" });
    const parent = await resolveForkConversation(request.parentConversationId);
    if (!parent) return forkReply(res, 404, { ok: false, code: "PARENT_NOT_FOUND", error: "parent conversation not found" });
    acquireInFlight(parent);
    try {
        await waitForReconstructionReplicas(parent); // #5188 round 3: don't race self-recovery into a 409
        // #4911: async callback — the unified row clone below awaits the
        // backend on network backends; withSessionLock accepts () => T |
        // Promise<T>, so the lock scope and ordering are unchanged.
        await withSessionLock(parent, async () => {
            if (await replay()) return;
            if (conversations.has(request.childConversationId) || pendingRegisters.some((r) => r.conversationId === request.childConversationId) || (registeredIds.has(request.childConversationId) && !forkChildHeldBySameParent(request.childConversationId, request.parentConversationId))) return forkReply(res, 409, { ok: false, code: "CHILD_CONFLICT", error: "child conversation already registered" });
            // #9355 op_seq fork: resolve the fork-point watermark (op_seq) from
            // the client's rid/time anchor, then replay the flow PREFIX at that
            // watermark to get the conversation the child inherits. The anchor
            // IS the positioning proof - there is no client-claimed prefix to
            // byte-compare (the server cuts its own fresh snapshot at the
            // resolved watermark), so the parentRevision / orderedMessages gate
            // is gone. rid wins over time when both are present.
            const st = getStore().egressOpLogStore();
            if (!st) return forkReply(res, 409, { ok: false, status: "unavailable", code: "FORK_POINT_UNAVAILABLE", error: "parent has no egress ledger to fork (egress plane off)" });
            const forkOpSeq = st.egressResolveForkOpSeq(parent.id, request.forkPoint);
            if (forkOpSeq === null) {
                // #9355 review-A #3: an EMPTY ledger (a parent that never had
                // one - egress plane enabled after the session started, or a
                // legacy-only session) is NOT a stale anchor; re-snapshotting
                // can never help. Report the real precondition failure with a
                // self-explanatory code instead of the misleading
                // FORK_POINT_STALE ("re-snapshot and reposition").
                if (st.egressStateMaxSeq(parent.id) === 0) {
                    return forkReply(res, 409, { ok: false, status: "unavailable", code: "FORK_UNSUPPORTED", error: "parent has no egress ledger; fork requires the egress plane (the parent never accumulated an op log)" });
                }
                // A null resolve on a NON-EMPTY ledger is EITHER a genuinely
                // stale anchor (healthy ledger, the anchor message was never in
                // it) OR a damaged ledger (the anchor's own I row was corrupted
                // away, so the SELECT finds nothing). Distinguish by replaying
                // the flow: a damaged ledger throws here (EgressStateCorruptError)
                // and degrades to the structured 409 (#7658 T11 - a raw corruption
                // error must never escape as a 503 FORK_FAILED); a healthy ledger
                // means the anchor is truly stale.
                try {
                    st.egressConversationAtOpSeq(parent.id, st.egressStateMaxSeq(parent.id));
                } catch (err) {
                    if (err instanceof EgressStateCorruptError) {
                        loggerLog("warn", `[plugin] egress op-log fork source unreadable for ${parent.id}: ${String(err)}`);
                        return forkReply(res, 409, { ok: false, status: "unavailable", code: "SNAPSHOT_UNAVAILABLE", error: "egress op log is corrupt" });
                    }
                    throw err;
                }
                return forkReply(res, 409, { ok: false, status: "unavailable", code: "FORK_POINT_STALE", error: "fork point anchor matches nothing in the parent ledger (stale) - re-snapshot and reposition" });
            }
            const byRawAtW = parent.state.messageRefs.byRaw;
            // #9355 B1: byRaw is a PRUNABLE cache. Native compaction
            // (applyCompactionArchive -> pruneRefsToLiveIds) drops the byRaw
            // entries of folded rows and tombstones their refs into deadRefs.
            // A historical fork replays the flow at W where those rows were
            // live, so a row counts as a conversation row iff the kernel ever
            // issued it a ref: live (byRaw) OR folded-then-tombstoned
            // (deadRefs). Un-echoed captures never got a ref (their rid number
            // is skipped in the ref space, e.g. a res row at rid 4 leaves
            // m00004 unissued), so they stay out and the #8841 dense-conversation
            // property holds. Caveat (review round 2): byRaw/deadRefs are the
            // parent's state at REQUEST time, not at W — a capture booked <= W
            // whose echo landed after W (ref issued between the watermark and
            // this request) counts as cited here. Reachable only via time
            // anchors or out-of-order echoes; the twin invariant is unaffected
            // (the row is in the child's flow prefix, replay and snapshot agree).
            const deadRefAtW = new Set(parent.state.deadRefs ?? []);
            const isCitedRow = (rid: unknown): boolean => {
                if (typeof rid !== "number" || !Number.isInteger(rid) || rid < 1 || rid > 9_999_999) return false;
                return byRawAtW[`r${rid}`] !== undefined || deadRefAtW.has(indexToRef(rid));
            };
            // #9355 / #7658 T11: a damaged ledger makes the flow replay throw
            // (EgressStateCorruptError - a missing anchor / update target /
            // duplicate rid). Degrade to the structured 409 (logged) instead of
            // letting the raw DB-internal error escape the lock scope and surface
            // as a 503 FORK_FAILED whose body leaks it to the client.
            let conversationAtW;
            try {
                conversationAtW = st.egressConversationAtOpSeq(parent.id, forkOpSeq)
                    .filter((r) => r.type !== "system" && (r.type === "acp_summary" || isCitedRow(r.rid)) && !isResponsesTurnSeparatorId(r.msgid));
            } catch (err) {
                if (err instanceof EgressStateCorruptError) {
                    loggerLog("warn", `[plugin] egress op-log fork source unreadable for ${parent.id} at op_seq ${forkOpSeq}: ${String(err)}`);
                    return forkReply(res, 409, { ok: false, status: "unavailable", code: "SNAPSHOT_UNAVAILABLE", error: "egress op log is corrupt at the fork point" });
                }
                throw err;
            }
            if (conversationAtW.length === 0) return forkReply(res, 409, { ok: false, status: "unavailable", code: "SNAPSHOT_UNAVAILABLE", error: "no conversation messages at the fork point" });
            const rebuiltAtW = rebuildCoreFromLog(conversationAtW);
            if (!rebuiltAtW) return forkReply(res, 409, { ok: false, status: "unavailable", code: "SNAPSHOT_UNAVAILABLE", error: "raw snapshot unavailable at the fork point" });
            let source = stampFlowNumbers(rebuiltAtW, conversationAtW);
            // #9355: derive the fork identity prefix (rawId/ref) from a
            // conversation source. The ref comes from each row's OWN rid - the
            // egress-plane invariant ref = indexToRef(ledgerSeq), the same
            // derivation rebuildEgressKstateOverlay applies when it rebuilds
            // byRaw FROM the flow. The parent's byRaw is a prunable cache
            // (compaction drops folded rids), so keying off it truncated the
            // child (B1). A live BLOCKED binding (protected message) still maps
            // to a null ref; everything else takes its rid-derived ref. Factored
            // out so the fork-to-now rebuild below (review-A #2) derives the
            // prefix identically.
            const deriveForkPrefix = (src: typeof source): ForkIdentity[] =>
                src.map((m): ForkIdentity => {
                    if (isRenderedSummaryMessage(m)) return { rawId: m.id, ref: null, identityHash: forkMessageIdentityHash(m) };
                    const live = byRawAtW[m.id];
                    if (live === BLOCKED_REF) return { rawId: m.id, ref: null, identityHash: forkMessageIdentityHash(m) };
                    const ref = typeof m.ledgerSeq === "number" && Number.isInteger(m.ledgerSeq) && m.ledgerSeq >= 1 ? indexToRef(m.ledgerSeq) : live;
                    if (!ref) throw new Error(`cannot derive fork ref for msg ${m.id} (no ledgerSeq stamp, no live byRaw entry)`);
                    return { rawId: m.id, ref, identityHash: forkMessageIdentityHash(m) };
                });
            // Derive the fork identity prefix from the source at the watermark -
            // the same derivation forkSnapshot uses, so the block / ref / latch
            // logic below keys off the conversation exactly as it stood at the
            // fork point.
            let prefix: ForkIdentity[];
            try {
                prefix = deriveForkPrefix(source);
            } catch (err) {
                return forkReply(res, 409, { ok: false, status: "unavailable", code: "SNAPSHOT_UNAVAILABLE", error: String(err) });
            }
            // fork-to-now: the child inherits the whole conversation and the
            // ledger copies verbatim. Two ways to be "to now": the resolved
            // watermark IS the flow high-water mark, OR the anchor points at the
            // LAST message of the parent's current conversation. The anchor's
            // birth op_seq alone is NOT the test - ops land after the last
            // conversation message (echoed responses), so a last-message anchor
            // still has birth < high-water and a naive `>=` test would mis-cut it
            // as a point fork (dropping the tail ops). Detect "anchor is the last
            // conversation message" by comparing its rid to the last rid of the
            // conversation view replayed at the high-water mark (the same filter
            // the snapshot endpoint uses, so echoed/separator rows never count).
            const flowMax = st.egressStateMaxSeq(parent.id);
            let forkToNow = forkOpSeq >= flowMax;
            if (!forkToNow && request.forkPoint.rid !== undefined) {
                let convAtMax;
                try {
                    convAtMax = st.egressConversationAtOpSeq(parent.id, flowMax)
                        .filter((r) => r.type !== "system" && (r.type === "acp_summary" || isCitedRow(r.rid)) && !isResponsesTurnSeparatorId(r.msgid));
                } catch (err) {
                    if (err instanceof EgressStateCorruptError) {
                        loggerLog("warn", `[plugin] egress op-log fork source unreadable for ${parent.id} at high-water ${flowMax}: ${String(err)}`);
                        return forkReply(res, 409, { ok: false, status: "unavailable", code: "SNAPSHOT_UNAVAILABLE", error: "egress op log is corrupt" });
                    }
                    throw err;
                }
                let lastConvRid = 0;
                for (const r of convAtMax) if (typeof r.rid === "number" && r.rid > lastConvRid) lastConvRid = r.rid;
                forkToNow = request.forkPoint.rid >= lastConvRid;
                // #9355 review-A #2: the anchor is the LAST conversation
                // message, so the child inherits the whole CURRENT conversation
                // and publishForkSession copies the ledger VERBATIM (tail
                // included). The source/prefix above are at the anchor's BIRTH
                // op_seq, excluding ops that landed after it (echoed responses,
                // U edits, folds). Copying a tail ledger under a pre-tail
                // snapshot desyncs the child's two truth sources - first request
                // serves the snapshot, restart rebuilds from the ledger - so the
                // context would jump on restart. Rebuild source + prefix at the
                // high-water mark so the snapshot and the verbatim ledger agree.
                if (forkToNow) {
                    const rebuiltAtMax = rebuildCoreFromLog(convAtMax);
                    if (!rebuiltAtMax) return forkReply(res, 409, { ok: false, status: "unavailable", code: "SNAPSHOT_UNAVAILABLE", error: "raw snapshot unavailable at the high-water mark" });
                    source = stampFlowNumbers(rebuiltAtMax, convAtMax);
                    try {
                        prefix = deriveForkPrefix(source);
                    } catch (err) {
                        return forkReply(res, 409, { ok: false, status: "unavailable", code: "SNAPSHOT_UNAVAILABLE", error: String(err) });
                    }
                }
            }
            const rawIds = new Set(prefix.map((m) => m.rawId));
            const child = createSession(request.childConversationId, { ...parent.meta, label: request.childConversationId });
            const crossing = parent.state.blocks.filter((b) => b.effectiveMessageIds.some((id) => rawIds.has(id)) && !b.effectiveMessageIds.every((id) => rawIds.has(id)));
            const blocks = parent.state.blocks.filter((b) => b.effectiveMessageIds.length > 0 && b.effectiveMessageIds.every((id) => rawIds.has(id)));
            const blockIds = new Set(blocks.map((b) => b.blockId));
            const expandedChildren = new Set(crossing.flatMap((b) => b.directBlockIds));
            for (const b of [...blocks, ...crossing]) {
                const content = parent.blockContents.get(b.blockId);
                if (!content || !content.full || typeof content.full.text !== "string" || !content.full.text || b.directBlockIds.some((id) => !parent.state.blocks.some((childBlock) => childBlock.blockId === id))) return forkReply(res, 409, { ok: false, status: "unavailable", code: "PARENT_STATE_INCOMPLETE", error: "nested block/original content unavailable" });
            }
            for (const b of blocks) {
                if (b.directBlockIds.some((id) => !blockIds.has(id))) return forkReply(res, 409, { ok: false, status: "unavailable", code: "PARENT_STATE_INCOMPLETE", error: "nested block outside matched prefix" });
                child.state.blocks.push({ ...structuredClone(b), ...(expandedChildren.has(b.blockId) ? { active: false, expanded: true } : {}) });
                child.blockContents.set(b.blockId, structuredClone(parent.blockContents.get(b.blockId)!));
            }
            // A cut (mid-history) EGRESS fork inherits only the prefix, so the
            // parent's post-prefix refs would be stale: they collide with the child's
            // divergent rid space and make the egress view filter retain the child's
            // own response rows (the child's first response re-issues a rid the
            // parent had spent on a message the child never received). Prune the ref
            // namespace to the prefix for point cuts (!forkToNow). Everything
            // else — egress-off forks and fork-to-now — keeps the parent's full
            // namespace reserved: the child must never reuse a parent ref (#2620
            // dead-ref reservation).
            child.state.messageRefs = forkToNow
                ? structuredClone(parent.state.messageRefs)
                : { byRaw: {}, byRef: {} };
            for (const { rawId, ref } of prefix) {
                // #2620: ref null = intentionally unaddressable; keep the raw id reserved under
                // the kernel sentinel exactly as the parent holds it. byRef/tokenSnapshot are
                // numeric-ref spaces and never see the sentinel.
                child.state.messageRefs.byRaw[rawId] = ref ?? BLOCKED_REF;
                if (ref !== null) {
                    child.state.messageRefs.byRef[ref] = rawId;
                    if (parent.state.tokenSnapshot[ref] !== undefined) child.state.tokenSnapshot[ref] = parent.state.tokenSnapshot[ref];
                }
            }
            child.state.nextBlockId = parent.state.nextBlockId;
            child.state.nextRunId = parent.state.nextRunId;
            child.state.lastPassIds = prefix.map((m) => m.rawId);
            child.state.rules = structuredClone(parent.state.rules);
            child.state.nextRuleId = parent.state.nextRuleId;
            const forkRefs = new Set(prefix.map((m) => m.ref));
            child.state.hiddenOrphanRefs = parent.state.hiddenOrphanRefs?.filter((ref) => forkRefs.has(ref));
            // #3939 ③: only latch entries whose messages rode the forked
            // prefix — the child never sees the others, so their entries
            // would be dead weight (and retire on the next latch pass anyway).
            child.state.emergencyTruncateLatch = parent.state.emergencyTruncateLatch?.filter((e) => forkRefs.has(e.ref));
            // #3939 ②: deferred refs are content-keyed (byRaw ids) — keep only
            // the ones whose carrier rode the forked prefix.
            child.state.renderDeferredRefs = parent.state.renderDeferredRefs?.filter((r) => forkRefs.has(r));
            // #3939 ⑤: view-latch entries are ref-keyed — keep only the
            // carriers that rode the forked prefix.
            if (parent.state.viewLatches) {
                child.state.viewLatches = Object.fromEntries(
                    Object.entries(parent.state.viewLatches).filter(([r]) => forkRefs.has(r)),
                );
            }
            if (parent.state.viewLatchConfigDigest) {
                child.state.viewLatchConfigDigest = parent.state.viewLatchConfigDigest;
            }
            // #5608/#5609: carry the timestamp ledger (raw-id-keyed cache bytes,
            // same content-addressed discipline as the ref seeding above) so the
            // child's first replay re-renders the provider-cached time= attrs
            // instead of minting "now" for inherited history.
            seedTimestampsFromParent(child, parent);
            // #5608-B: uniform arm on recognized continuations — carried
            // parent stamps win over mints; bounds boundary-turn fresh ids.
            child.state.suppressMintingOnce = true;
            // #5608-C: inherit the parent's visibility mark with its number
            // space (see fork-adoption.ts for the byte-parity rationale).
            // Guarded: a markless parent must not materialize the key on the child.
            if (parent.state.timestampsHighWaterRefSeq !== undefined)
                child.state.timestampsHighWaterRefSeq = parent.state.timestampsHighWaterRefSeq;
            // #2362: inverse of the orphan filter — a dead ref whose message IS
            // in the forked prefix is visible again in the child; refs outside
            // it stay dead (their messages are absent from the child too).
            child.state.deadRefs = parent.state.deadRefs?.filter((ref) => !forkRefs.has(ref));
            child.state.stats.tokensCompressed = child.state.blocks.filter((b) => b.active).reduce((sum, b) => sum + b.compressedTokens, 0);
            child.state.stats.compressionCount = blocks.length;
            if (forkToNow) child.state.nudge = structuredClone(parent.state.nudge);
            child.pluginSnapshot = structuredClone(source);
            const forkView = prune(child.pluginSnapshot, child.state);
            // Hiding the original pair is safe only if its summary survives the fork.
            child.state.absorbed = structuredClone(parent.state.absorbed?.filter((a) =>
                rawIds.has(a.callMessageId) && rawIds.has(a.resultMessageId) && (
                    (a.absorbCallId !== undefined && forkView.some((m) => m.contentType === "tool-call" && m.toolCallId === a.absorbCallId)) ||
                    child.state.blocks.some((b) => b.active && !b.expanded && a.summary.length > 0 && b.summary.includes(a.summary))
                )) ?? []);
            child.lastMessages = structuredClone(child.pluginSnapshot);
            child.lastMessagesFolded = false;
            child.metadata.publicSnapshotTextComparable = true;
            for (const key of ["pluginAgent", "lastModel", "effectiveConfig", "effectiveConfigEpoch", "effectiveContextLimit", "reservedContextLimit", "lastWindowSource", "systemPromptTokens", "egressAuthority"]) if (parent.metadata[key] !== undefined) child.metadata[key] = structuredClone(parent.metadata[key]);
            child.metadata.parentConversationId = request.parentConversationId;
            child.stats.contextTokens = prune(child.pluginSnapshot, child.state).reduce((sum, m) => sum + countMessageTokens(m), 0) + (typeof child.metadata.systemPromptTokens === "number" ? child.metadata.systemPromptTokens : 0);
            child.stats.contextTokensSource = "estimate";
            recordContextObservation(child, child.stats.contextTokens, "estimate");
            // Seed the nudge sizing fallback (#728 lane). The receipt starts
            // the child on a FRESH stats block: no usage-grade baseline (billing
            // isolation is deliberate) and no per-turn localInputEstimate yet,
            // so effectiveTokenCount feeds the kernel tokenCount 0 and every
            // nudge trigger goes dark on the child's first turn — exactly when
            // the inherited context is at its fullest. A mid-history model
            // switch onto a smaller window then falls straight into the
            // preflight summarization marathon on every request (field repro:
            // dsh fork at branch point 93, 671 msgs, "nudge idle: usage=0%
            // (0/936000)" with 929710 pending, 19-round preflight per request).
            // The receipt's own estimate describes the child's exact next
            // outbound view: seeding it keeps the nudge live from turn 1. It
            // errs EARLY only (char-count upper bound), a real usage report
            // takes precedence immediately (#728 invariant), and every prepare*
            // overwrites it with the measured outbound each turn.
            child.stats.localInputEstimate = child.stats.contextTokens;
            const response = { ok: true, status: crossing.length > 0 ? "expanded" : "exact", parentConversationId: request.parentConversationId, childConversationId: request.childConversationId, sessionId: child.id, forkOpSeq, childRevision: forkSnapshot(child).parentRevision, expandedBlocks: crossing.map((b) => b.blockId), inheritedBlocks: child.state.blocks.map((b) => ({ id: b.blockId, tier: b.tier, active: b.active, expanded: b.expanded === true })), replayed: false };
            child.metadata.publicForkReceipt = { requestHash, response };
            // #9355: publishForkSession cuts the egress ledger at the resolved
            // fork-point watermark (forkOpSeq) for a point cut, or copies it
            // verbatim for fork-to-now (null). The watermark cut copies the flow
            // prefix and replays it into the child's state, so the child's ledger
            // is exactly the conversation as it stood at the fork point.
            // A point cut rebuilds the child's state from the copied flow, which
            // surfaces a damaged ledger as EgressStateCorruptError. The child is
            // unpublished and no receipt is written yet, so degrade to the
            // structured 409 rather than let a raw corruption error escape the
            // lock scope as a 503 FORK_FAILED whose body leaks it to the client.
            try {
                await publishForkSession(child, parent.id, forkToNow ? null : forkOpSeq);
            } catch (err) {
                if (err instanceof EgressStateCorruptError) {
                    loggerLog("warn", `[plugin] fork ${request.childConversationId}: child ledger rebuild hit a corrupt op log at the fork point: ${String(err)}`);
                    forkReply(res, 409, { ok: false, status: "unavailable", code: "SNAPSHOT_UNAVAILABLE", error: "egress op log is corrupt at the fork point" });
                    return;
                }
                throw err;
            }
            recordPluginSession(request.childConversationId, child.id);
            // [#2399 stage 2] the host's session_start identity register claimed
            // this id with the same parent (see forkChildHeldBySameParent) — the
            // fork-created conversation supersedes it; a lingering entry would
            // re-bind plugin mode on the child's next request, which the map
            // binding already does without dragging the derived-parent path in.
            registeredIds.delete(request.childConversationId);
            (child.transient ??= {}).pluginMessages = { processed: structuredClone(child.pluginSnapshot), original: structuredClone(child.pluginSnapshot) };
            // #2077: the parent snapshot is now an external contract — this child
            // was cut from it, and later forks/replays depend on its continuity.
            // The receipt lives on the CHILD only, so without this sticky flag a
            // lazily-persisted parent would drop its snapshot on disk and the next
            // restart would 409. Flush eagerly (publishForkSession precedent) so
            // the flag and the snapshot land in one write.
            // #5140 item 4: only a SUCCESSFUL fork retains the verified source —
            // materialize the reconstructed tail on the parent so the flushSync
            // below persists the real raw copy for continuity (GET never does).
            // The fork cuts at a historical watermark, so the PARENT's current
            // snapshot (not the at-watermark source) is what gets retained.
            const parentSource = forkSourceOf(parent);
            if (parentSource && parentSource !== parent.pluginSnapshot) parent.pluginSnapshot = structuredClone(parentSource);
            parent.metadata.publicSnapshotRetained = true;
            if (!getStore().flushSync(parent)) loggerLog("warn", `fork ${request.childConversationId}: parent snapshot flush failed (${parent.id}); the debounced save will retry`);
            forkReply(res, 201, response);
        });
    } catch (err) {
        forkReply(res, 503, { ok: false, status: "unavailable", code: "FORK_FAILED", error: String(err) });
    } finally {
        releaseInFlight(parent);
    }
}

/** #1192: model-facing explanation for an opt-in tool the host registered but
 *  this session's effective config has disabled. Returns undefined when the
 *  name is not one of the known opt-in tools (a truly unknown tool keeps the
 *  generic 400 with its allowed list). */
function disabledOptionalToolNote(tool: string, session: Session, config: Config): string | undefined {
    const absorbName = effectiveAbsorbConfig(session, config)?.toolName ?? ABSORB_TOOL_NAME;
    if (tool === absorbName) return `${tool} is not enabled on this bili proxy (compress.absorb.enabled is not true) — nothing was absorbed.`;
    if (tool === RULE_TOOL_NAME) return `${tool} is not enabled on this bili proxy (compress.rules.enabled is not true) — nothing was recorded.`;
    // #5765: block-lifecycle tools — per-session effective config (a manifest
    // served while enabled may outlive a config change).
    if (BLOCK_OP_TOOL_NAMES.has(tool) && effectiveBlockOpsConfig(session, config)?.enabled !== true) {
        const verb = tool === ACP_RETIRE_TOOL_NAME ? "no blocks were retired" : tool === ACP_RESTORE_TOOL_NAME ? "no blocks were restored" : "no summary was rewritten";
        return `${tool} is not enabled on this bili proxy (compress.blockOps.enabled is not true) — ${verb}.`;
    }
    return undefined;
}

/** Context-level visibility for plugin UIs (status bars / slash commands):
 *  the same usage the nudge decision sees, keyed by conversation id. */
// #1218: last chain/content-fallback verdict per conversation. A session
// judged an external chain is passed through WITHOUT creating local state,
// so /acp's no-session answer must be able to say WHY there is no session
// instead of the misleading armed-idle notice. Keyed by the conversation id
// the request carried (client header value or anonymous pfa id); `at` is
// refreshed on every passthrough; bounded FIFO like the warn-once set it
// replaces (server.ts).
export interface ChainVerdict {
    at: number;
    kind: string;
    protocol: string;
}
const chainVerdicts = new Map<string, ChainVerdict>();
export const WARNED_CHAIN_SESSION_CAP = 4096;
/** Records a passthrough verdict; returns true when this is the FIRST verdict
 *  for the session (drives the once-per-session [chain] warn in server.ts). */
export function recordChainVerdict(sessionId: string, kind: string, protocol: string): boolean {
    const first = !chainVerdicts.has(sessionId);
    chainVerdicts.set(sessionId, { at: Date.now(), kind, protocol });
    if (chainVerdicts.size > WARNED_CHAIN_SESSION_CAP) {
        chainVerdicts.delete(chainVerdicts.keys().next().value as string);
    }
    return first;
}
function chainVerdictFor(conversationId: string): ChainVerdict | undefined {
    return chainVerdicts.get(conversationId);
}
export function _resetChainVerdictsForTest(): void {
    chainVerdicts.clear();
}
export function _chainVerdictMapForTest(): Map<string, ChainVerdict> {
    return chainVerdicts;
}

/** #1357 Phase 1: the /acp panel rendered when a conversation carried
 *  historical ACP content with no prior local state. That content is now
 *  ADVISORY-only — observed but NOT treated as a foreign chain, so the request
 *  was processed normally and the conversation owns its own compression session.
 *  Every /acp surface (pi / dsh / opencode) displays `panel` verbatim, so the
 *  server renders it once and all clients show it without agent-side changes. */
function chainAdvisoryPanel(v: ChainVerdict): string {
    return `ℹ️ billion-context: this conversation carried ACP-shaped content (evidence: ${v.kind}, protocol ${v.protocol}) with no prior local compression state. Historical ACP content is advisory-only (#1357) — it was NOT treated as a foreign bili chain, so the request was processed normally and this conversation owns its own compression session. Last observation: ${new Date(v.at).toISOString()}. See the [chain] warn in the bili log.`;
}

/** Browser deep link into the built-in Web UI session detail page; undefined when no
 *  usable origin was provided (tests/embeds) or the id is empty. */
function webSessionUrl(origin: string | undefined, sessionId: string): string | undefined {
    const o = typeof origin === "string" ? origin.trim().replace(/\/+$/, "") : "";
    // ":0" = no real listener (the inline lane's web bind failed, or a test
    // fixture) — printing a dead port is worse than printing nothing.
    if (o.length === 0 || o.endsWith(":0") || sessionId.length === 0) return undefined;
    return `${o}/__bili/#/session/${encodeURIComponent(sessionId)}`;
}

// #4942: async — the session resolution below must reach the DB on network
// storage backends (the caller, handleAdminRoute, is already async).
export async function handlePluginStatus(conversationId: string, res: import("node:http").ServerResponse, deps: PluginToolDeps, fallbackLatest = false, trustedOrigin?: string): Promise<void> {
    // #3862: the dsh client's Context tab reads this route CROSS-ORIGIN from
    // the dsh web app (its own loopback port / the dsh-app://app scheme). The
    // trusted-origin gate upstream of dispatch already admitted the request;
    // echoing that origin makes the cors-mode fetch readable in the browser —
    // the same fix the HTML embed route carries (#3100 pre-flight).
    const jsonHeaders = (): Record<string, string> => {
        const h: Record<string, string> = { "content-type": "application/json" };
        if (trustedOrigin !== undefined && trustedOrigin.length > 0) h["access-control-allow-origin"] = trustedOrigin;
        return h;
    };
    let session = await resolveForkConversation(conversationId);
    const entry = conversations.get(conversationId);
    let viaFallback = false;
    let resolvedConversationId = conversationId;
    if (!session && fallbackLatest) {
        // #404: only sessions with real activity in THIS process qualify.
        // Before the fix every boot-restored session carried lastSeen =
        // restore time, so a 245-way tie resolved by insertion (readdir)
        // order and could attach a fresh client to an unrelated old session.
        const latest = listSessions()
            .filter((s) => s.restored !== true)
            .sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))[0];
        if (latest) {
            session = latest;
            viaFallback = true;
            // #656: name the conversation that was actually resolved — the
            // caller asked with a stale id and must learn the real one.
            resolvedConversationId = conversationIdForSession(latest.id) ?? conversationId;
        }
    }
    if (!session) {
        // #1357 Phase 1: a content-fallback verdict for THIS conversation means
        // requests ARE arriving and carried historical ACP content — now an
        // ADVISORY observation (processed normally), so the armed-idle notice
        // would mislead ("no model request yet" is false). Answer 200 with a
        // renderable panel; `phase` exposes the state for programmatic consumers.
        const verdict = chainVerdictFor(conversationId);
        if (verdict !== undefined) {
            res.writeHead(200, jsonHeaders());
            res.end(JSON.stringify({ ok: true, conversationId, phase: "chain-advisory", chain: verdict, panel: chainAdvisoryPanel(verdict), sessionId: null, sessionRevision: null, model: null, contextLimit: null, contextTokens: null, contextTokensSource: "unavailable", contextTokensAt: null, contextGeneration: null }));
            return;
        }
        // Runtime-info protocol (#955): no session exists yet, but the client
        // may have reported its model config at bootstrap — answer from the
        // agent-keyed runtime table so /acp works pre-first-request. Clients
        // without a stable conversation id before their first request probe
        // with their agent name (dsh's fetchStatusLatest sends "dsh").
        const pre = pluginRuntimeTable.get(conversationId) ?? pluginRuntimeByConversation.get(conversationId);
        if (pre !== undefined) {
            res.writeHead(200, jsonHeaders());
            res.end(JSON.stringify({ ok: true, conversationId, phase: "pre-first-request", model: pre.model, contextLimit: pre.contextWindow ?? null, runtimeInfo: pre, panel: null, sessionId: null, sessionRevision: null, contextTokens: null, contextTokensSource: "unavailable", contextTokensAt: null, contextGeneration: null }));
            return;
        }
        // #6642: the 404 fallthrough must carry the SAME cors-mode headers the
        // 2xx branches above do — the dsh Context tab reads this route
        // cross-origin, and a bare 404 without access-control-allow-origin is
        // rejected by the browser as "Failed to fetch", masking the real
        // "unknown plugin conversation" error the panel is trying to surface.
        res.writeHead(404, jsonHeaders());
        res.end(JSON.stringify({ ok: false, error: fallbackLatest ? "no session with activity since boot — issue a model request or pass the conversation id" : "unknown plugin conversation" }));
        return;
    }
    if (entry) entry.lastSeen = Date.now();
    const limit = session.metadata.effectiveContextLimit;
    const observation = currentContextObservation(session);
    const contextTokensSource = observation?.source ?? "unavailable";
    const contextTokens = observation?.tokens ?? null;
    let sessionRevision: string | null = null;
    try { sessionRevision = sessionRevisionOf(session); } catch {}
    const mem = session.transient?.pluginMessages;
    const modelContextLimit = typeof limit === "number" && limit > 0 ? limit : 0;
    // #387: the remembered nudge is a prepare-time snapshot. A compress tool
    // executed after the last model request mutates state without re-running
    // prepare, so that snapshot would list already-compressed refs as
    // compressible next to the new blocks (stale ranges + live blocks in one
    // panel). Recompute from live state on every status read — same pattern
    // as acp_status; on failure omit the nudge/ranges sections instead of
    // serving the stale snapshot.
    let nudge: NudgeDecision | undefined;
    // Hoisted out of the nudge try so the #7463 protected-mass audit below
    // sees the same message view and resolved config (advisory surfaces must
    // never classify against a different input than the panel did).
    const messages: CoreMessage[] = mem ? (mem.processed.length > 0 ? mem.processed : mem.original) : (session.pluginSnapshot ?? []);
    // #833: base kernelConfig carries no file/provider/model compress
    // settings — render from the session's last resolved Config so the
    // panel matches actual injection behavior.
    const pluginCfg = effectiveConfig(session, deps.config);
    if (messages.length > 0) {
        try {
            nudge = deps.core.processTurn({
                messages,
                state: session.state,
                config: pluginCfg,
                tokenCount: statusInputBaseline(session),
                renderTags: "none",
                // #3236: screen advertised ranges on the apply class — the raw
                // history, not this panel's processed view (#2627 split).
                applyView: mem && mem.original.length > 0 ? mem.original : undefined,
            }).nudge;
        } catch {
            nudge = undefined;
        }
    }
    // #3204: the submit gate rejects any span that brackets a ref recorded DEAD
    // (the client rewrote/dropped those messages) — the same self-contradiction
    // as the #3192 receipt/acp_status surfaces. Filter at the source so the
    // panel text and the compressibleRanges field below cannot drift apart.
    if (nudge) {
        nudge = { ...nudge, compressibleRanges: excludeDeadRefRanges(nudge.compressibleRanges ?? [], session.state.deadRefs) };
    }
    // #7463: protected-mass attribution on the HUMAN-only /acp panel + the
    // structured context view (dsh Context tab). acp_status keeps the same
    // ledger opt-in (protectedMass param); this panel is on-demand, so the
    // one extra relaxed offer pass is paid only when a human asks for /acp.
    // Advisory: any failure just omits the line.
    let protectedMass: ProtectedMassLedger | undefined;
    let protectedMassLine: string | undefined;
    if (messages.length > 0) {
        try {
            const audit = uncoveredAudit({
                core: deps.core,
                messages,
                state: session.state,
                config: pluginCfg,
                tokenCount: statusInputBaseline(session),
                applyView: mem && mem.original.length > 0 ? mem.original : undefined,
                normalRanges: nudge?.compressibleRanges,
            });
            const pmLine = formatProtectedMass(audit.mass);
            if (pmLine !== null) {
                protectedMass = audit.mass;
                protectedMassLine = pmLine;
            }
        } catch {}
    }
    // #532/#3862: host-measured system+tools overhead (prepare-time, same
    // source as estimateInputTokens) — shared by the panel text below AND the
    // structured context view, so both surfaces classify identically.
    const sysTokRaw = session.metadata.systemPromptTokens;
    const systemPromptTokens = typeof sysTokRaw === "number" && Number.isFinite(sysTokRaw) && sysTokRaw > 0 ? sysTokRaw : 0;
    const contextView = buildContextView({ nudge, systemPromptTokens, limit: modelContextLimit, session, protectedMass });
    let panel: string | undefined;
    try {
        // #532: the kernel breakdown classifies messages only; feeding in the
        // host-measured system+tools (hoisted above with the context view) is
        // what makes Sent/SysPrompt reflect reality instead of undercounting
        // by the full system+tools size every turn. unprunedTokens gets the
        // same addition so the Session-only derivation (unpruned − sent) still
        // isolates pruned originals on one scale.
        panel = buildStatusPanel({
            version: `billion-context@${PROXY_VERSION}${BUILD_COMMIT && BUILD_COMMIT !== "unknown" ? ` (${BUILD_COMMIT})` : ""} · pack: ${session.meta.activePack ?? "default"}${deps.inlineLane ? " · inline" : ""}${deps.webOrigin ? ` · via ${deps.webOrigin}` : ""}`,
            // #2671: effective storage mode — shadow/full, or the "legacy"
            // posture when there is no unified store (persistence disabled /
            // sidecar closed). Display-only, from the env the store resolved.
            storage: storageStatusLabel(),
            // ⚡ext marker: blocks whose summaries the external summary
            // chain wrote. Display-only set, computed from compressCallId.
            externalBlockIds: new Set(session.state.blocks.filter(isExternalSummaryBlock).map((b) => b.blockId)),
            tokenCount: statusInputBaseline(session),
            systemPromptTokens,
            state: session.state,
            nudge,
            modelContextLimit,
            // #1320: countMessageTokens includes host-projected thinking mass
            // (signature-only blocks) on the same scale as the breakdown rows.
            unprunedTokens: mem && mem.original.length > 0
                ? mem.original.reduce((sum, m) => sum + countMessageTokens(m), 0) + systemPromptTokens
                : undefined,
        });
    } catch {
        panel = undefined;
    }
    // Human-only deep link. Deliberately inserted BEFORE the footer line: the LLM-context
    // stripper (src/acp-panel.ts) anchors this box on its top border AND its
    // "Tag visibility" footer — anything appended after the footer would break the whole
    // message match and ship the panel into the model context.
    // #1577: an active advisory must reach the one surface native/plugin-lane
    // users actually see — the /acp panel — via the same before-footer slot the
    // Web UI link uses (the footer anchors the LLM-context stripper).
    const preFooter: string[] = [];
    if (protectedMassLine !== undefined) {
        preFooter.push(protectedMassLine);
    }
    const adv = getAdvisoryState();
    if (adv.active) {
        preFooter.push(`⚠️ CRITICAL ADVISORY: ${describeAdvisory(adv.active, adv.lastError)}`);
    }
    // #2904: no-ceiling degraded state set by restoreOutputBudget — surface it
    // here because the only other signal is a once-per-model log warn invisible
    // to GUI hosts (#1158). Marker is single-slot, last-model-wins; shown only for
    // the active model, so a healthy value / model switch clears it automatically.
    const obd = session.metadata.outputBudgetDegraded as { model?: string; value?: number; ts?: number } | undefined;
    const lastModel = typeof session.metadata.lastModel === "string" ? session.metadata.lastModel : undefined;
    if (obd !== undefined && obd.model !== undefined && obd.value !== undefined && obd.model === lastModel) {
        preFooter.push(`⚠️ OUTPUT BUDGET: model "${obd.model}" has NO known output ceiling — outgoing max_tokens restored to ${obd.value} tokens from the client's own estimate (no ceiling to back it); longer replies may cut off at the output limit. Declare an output limit in bili config or set maxTokens on the host model item (#2904).`);
    }
    const upd = getUpdateVisibility(VERSION);
    if (upd.visible) {
        // #1870 visibility for the silent courier, #1977 display policy:
        // silent unless the span carries a critical-tier entry — one line,
        // same before-footer slot as the advisory (remote-doc text; the
        // $-escape below already covers it).
        preFooter.push(describeUpdateReady(upd));
    }
    const webUrl = webSessionUrl(deps.webOrigin, session.id);
    if (webUrl !== undefined) {
        preFooter.push(`Web UI: ${webUrl}`);
    }
    // #3719: latest-release pointer — sync cache read only, so the status path
    // stays network-free and fast; the web endpoint (and the fire-and-forget
    // refresh below) warm the cache. Fail silent: no line until a fetch lands.
    const clLatest = latestChangelog();
    if (clLatest !== undefined) {
        preFooter.push(`changelog: ${clLatest.tag} ${clLatest.url}`);
    } else {
        warmChangelogOnce(); // once per process; never throws
    }
    // #4906: same fire-and-forget cadence as the changelog warm above — one
    // GitHub-master blog pull when this process starts out COLD (no live
    // master overlay yet); processes that already hold a master overlay keep
    // the status path network-free. Internal guard; never throws.
    warmBlogRefreshOnce();
    if (panel !== undefined && preFooter.length > 0) {
        // Escape $ so advisory text (remote doc content) cannot be read as
        // replace() pattern syntax ($&, $\`, $') and corrupt the box lines.
        panel = panel.replace(PANEL_BOX_FOOTER, `\n${preFooter.join("\n")}\n${PANEL_BOX_FOOTER}`.replace(/\$/g, "$$$$"));
    }
    res.writeHead(200, jsonHeaders());
    res.end(JSON.stringify({
        ok: true,
        conversationId: resolvedConversationId,
        sessionId: session.id,
        sessionRevision,
        fallback: viaFallback || undefined,
        label: session.meta.label ?? null,
        pluginAgent: session.metadata.pluginAgent ?? null,
        model: session.metadata.lastModel ?? null,
        windowSource: session.metadata.lastWindowSource ?? null,
        runtimeInfo: pluginRuntimeInfoFor(typeof session.metadata.pluginAgent === "string" ? session.metadata.pluginAgent : undefined, typeof session.metadata.lastModel === "string" ? session.metadata.lastModel : undefined)
            ?? pluginRuntimeInfoForConversation(conversationIdForSession(session.id), typeof session.metadata.lastModel === "string" ? session.metadata.lastModel : undefined)
            ?? null,
        contextLimit: typeof limit === "number" ? limit : null,
        contextTokens,
        contextTokensSource,
        contextTokensAt: observation?.at ?? null,
        contextGeneration: observation ? forkHash({ sessionId: session.id, sessionRevision, generation: observation.generation, contextTokens, contextTokensSource, limit, model: session.metadata.lastModel }) : null,
        // #3862: structured twin of the panel's sent-view breakdown + event
        // trails — additive field, null until the first request lands.
        contextView,
        compressCreditTokens: session.stats.compressCreditTokens ?? 0,
        inputTokens: session.stats.inputTokens,
        outputTokens: session.stats.outputTokens,
        cachedTokens: session.stats.cachedTokens,
        requests: session.stats.requests,
        blocks: session.state.blocks.map((b) => ({ id: b.blockId, tier: b.tier, active: b.active })),
        compressibleRanges: nudge?.compressibleRanges ?? null,
        // #2904: raw no-ceiling degraded state ({model,value,ts}) or null — machine-readable twin of the OUTPUT BUDGET panel line above.
        outputBudgetDegraded: obd ?? null,
        panel,
        webUrl: webUrl ?? null,
        lastSeen: session.lastSeen,
    }));
}

export async function handlePluginTool(
    payload: string,
    res: import("node:http").ServerResponse,
    deps: PluginToolDeps,
): Promise<void> {
    let parsed: { conversationId?: unknown; tool?: unknown; args?: unknown; expectedRevision?: unknown; nativeCaller?: unknown; toolCallId?: unknown };
    try {
        parsed = JSON.parse(payload) as { conversationId?: unknown; tool?: unknown; args?: unknown; expectedRevision?: unknown; nativeCaller?: unknown; toolCallId?: unknown };
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected tool object");
    } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid JSON body" }));
        return;
    }
    const conversationId = typeof parsed.conversationId === "string" ? parsed.conversationId.trim() : "";
    const tool = typeof parsed.tool === "string" ? parsed.tool : "";
    if (parsed.toolCallId !== undefined && (typeof parsed.toolCallId !== "string" || !parsed.toolCallId.trim() || parsed.toolCallId.length > 512)) return forkReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "toolCallId must be a non-empty string of at most 512 characters" });
    if (parsed.expectedRevision !== undefined && (typeof parsed.expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(parsed.expectedRevision))) return forkReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "expectedRevision must be a snapshot revision" });
    if (parsed.expectedRevision !== undefined && !conversationId) return forkReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "expectedRevision requires conversationId" });
    // Explicit ids never yield to another session's outbound witness. A
    // conflicting witness rejects unconfirmed ids; host-stamped ids (#2024)
    // remain authoritative. Id-less calls use a unique witness, then a single
    // fresh conversation, or fail loudly without guessing (#1685).
    const bodyArgs = parsed.args && typeof parsed.args === "object" ? parsed.args as Record<string, unknown> : {};
    // #4580: Claude Code (≥2.1.308) stamps every MCP tools/call with the
    // originating tool_use id (the shim reads _meta["claudecode/toolUseId"]
    // and forwards it as toolCallId). A shared shim's process-wide binding
    // cannot tell the main thread from its Task subagents — the id can: the
    // proxy witnessed that exact tool_use in exactly one session's stream,
    // recorded in the #4580 id ring at settle time. Host-stamped, so a live
    // mapping outranks both the body id and the witness hash ladder (same
    // authority class as #2024 native callers). An id the ring does not know
    // (never streamed here, TTL expiry, proxy restart) changes nothing: the
    // existing ladder decides, fail-closed semantics untouched.
    const routedCallId = typeof parsed.toolCallId === "string" ? parsed.toolCallId : "";
    const toolUseLaneId = routedCallId ? lookupToolUseIdSession(routedCallId) : undefined;
    const toolUseSession = toolUseLaneId ? peekSession(toolUseLaneId) : undefined;
    // #2024/#2072: true only when the caller PROVES the body id is host-stamped
    // per-call metadata — the MCP shim's _meta.threadId, or a host-native agent's
    // own session-manager id (pi / dsh / opencode). Model-transcribed ids and
    // static env/meta bindings never set it, so witness conflicts for those
    // still fail closed.
    const nativeCaller = parsed.nativeCaller === true;
    const witnessIds = tool ? lookupToolWitness(tool, bodyArgs) : new Set<string>();
    let session: Session | undefined;
    let entry: ConversationEntry | undefined;
    let routedBy: "witness" | "body" | "arb" | "native" = "body";
    if (toolUseSession) {
        // #4580: the host's own per-call id named this lane. Note it: routing
        // by call id is new behavior and the log line is the fastest way to
        // confirm it in the wild (or rule it out).
        session = toolUseSession;
        const cid = conversationIdForSession(session.id);
        entry = cid ? conversations.get(cid) : undefined;
        routedBy = "native";
        deps.log("info", `[plugin] tool "${tool}": routed by host call id (#4580) to "${session.id}"`);
    } else if (conversationId) {
        session = await resolveForkConversation(conversationId);
        entry = conversations.get(conversationId);
        if (session && witnessIds.size > 0 && !witnessIds.has(session.id)) {
            // #2601: a persona-lineage witness is not a spoof — the host stamps
            // its own raw conversation id while the live traffic (and the ref
            // space that minted this tool call) has moved to its `|sub:` fork.
            // Follow the lineage witness instead of dying on the stale parent;
            // foreign witnesses keep the #2024 rules unchanged.
            const lineage = nativeCaller ? personaLineageWitness(witnessIds, session.id) : undefined;
            if (lineage) {
                session = lineage;
                routedBy = "witness";
                deps.log("info", `[plugin] tool "${tool}": host-stamped native caller "${conversationId}" resolves to a stale persona parent — following live lineage witness "${lineage.id}" (#2601)`);
            } else if (!nativeCaller) {
                // #4168: a static env binding (the claude MCP shim's captured
                // CLAUDE_CODE_SESSION_ID) goes stale when the host moves the
                // conversation to a new session id (resume / native-compaction
                // continuation) — every call then fails closed here forever,
                // because #656's adoption only ever saw 404s. Still fail closed
                // (#2024/#2016), but say WHO holds the matching outbound
                // witness: with a unique witness, name it so the model can
                // re-route via the #760 per-call conversation_id channel, and
                // hand the shim the recency facts it needs to self-rebind. The
                // fields are additive; `code` and the error prefix stay stable
                // for existing consumers.
                const witnesses = [...witnessIds];
                let witnessLastSeen = 0;
                for (const wid of witnesses) {
                    const ws = peekSession(wid);
                    if (ws && ws.lastSeen > witnessLastSeen) witnessLastSeen = ws.lastSeen;
                }
                const single = witnesses.length === 1 && witnesses[0] !== session.id ? witnesses[0] : undefined;
                return forkReply(res, 409, {
                    ok: false,
                    code: "TOOL_CONVERSATION_CONFLICT",
                    error: single
                        ? `outbound tool witness does not match conversationId — your captured conversation id "${conversationId}" is stale: the identical call lives in conversation "${single}". Re-send with conversation_id="${single}", or restart the client to re-bind.`
                        : `outbound tool witness does not match conversationId — your captured conversation id "${conversationId}" is stale and ${witnesses.length} sessions hold the matching outbound witness; refuse to guess. Start a fresh conversation or restart the client to re-bind.`,
                    conversationId,
                    namedSessionId: session.id,
                    witnessSessions: witnesses,
                    namedSessionLastSeen: session.lastSeen,
                    witnessLastSeen,
                });
            } else {
                routedBy = "native";
                deps.log("warn", `[plugin] tool "${tool}": host-stamped native caller "${conversationId}" conflicts with outbound witness — honoring the native caller, refusing the witness (#2024)`);
            }
        } else if (session && nativeCaller) {
            // #2601 no-witness case: host-initiated nudges (dsh's periodic
            // compress / acp_status forwards) carry no outbound witness at
            // all. When the lineage's live fork carries newer traffic than the
            // parent, follow it — binding these calls to the frozen parent is
            // the "every ref is unknown to this session" breaker shape.
            // #3397: among several live forks, the args' cited refs pick the
            // fork whose ref space can hold them (recency alone chased dsh's
            // chatty sidecar persona instead of the owner conversation).
            const live = livePersonaDescendant(session, maxCitedRefNum(bodyArgs));
            if (live) {
                session = live;
                routedBy = "native";
                deps.log("info", `[plugin] tool "${tool}": host-stamped native caller "${conversationId}" resolves to a stale persona parent — following live fork "${live.id}" (#2601)`);
            }
        }
    } else if (witnessIds.size === 1) {
        const [wit] = [...witnessIds];
        session = peekSession(wit);
        if (session) {
            const cid = conversationIdForSession(session.id);
            entry = cid ? conversations.get(cid) : undefined;
            routedBy = "witness";
        }
    } else if (witnessIds.size > 1 && !conversationId) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `cannot route tool "${tool}": its (name, arguments) was witnessed in ${witnessIds.size} sessions and the request carries no conversationId — refuse to guess. Re-send with a conversationId, or bind the MCP shim (CLAUDE_CODE_SESSION_ID / BILI_CONVERSATION_ID).` }));
        return;
    }
    if (!session && !conversationId) {
        const now = Date.now();
        let fresh = 0;
        let bestCid: string | undefined;
        let bestSeen = -Infinity;
        for (const [cid, e] of conversations) {
            if (now - e.lastSeen > WITNESS_TTL_MS_PLUGIN) continue;
            fresh++;
            if (e.lastSeen > bestSeen) {
                bestSeen = e.lastSeen;
                bestCid = cid;
            }
        }
        if (bestCid && fresh === 1) {
            entry = conversations.get(bestCid);
            session = entry ? peekSession(entry.sessionId) : undefined;
            if (session) routedBy = "arb";
        } else {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `cannot route tool "${tool}": no conversationId, no outbound witness match, and ${fresh} conversation${fresh === 1 ? "" : "s"} active on this proxy — refuse to guess. Send a model message first, or bind the MCP shim (CLAUDE_CODE_SESSION_ID / BILI_CONVERSATION_ID).` }));
            return;
        }
    }
    if (!session) {
        session = await resolveForkConversation(conversationId);
        entry = conversations.get(conversationId);
    }
    // #760: the verbatim-id fallback above can resolve a session with NO map
    // entry (first call), so only the session itself gates execution.
    if (!session) {
        // #656: two distinct failures shared one message before. An id that was
        // NEVER registered is the classic stale-shim-id case (host resumed its
        // session after the MCP shim captured CLAUDE_CODE_SESSION_ID) — say so,
        // and log it: these 404s used to be invisible in bili.log.
        if (!entry) {
            // #1158: a tool call implies the model ALREADY answered, yet no model
            // request ever carried this conversation id — its traffic never reached
            // this proxy at all. The exact cause is still under investigation with
            // runtime evidence (candidates: the LLM transport bypasses the
            // intercepted fetch via an SDK-injected fetch / non-global dispatcher,
            // a host-side attribution gap leaves the traffic unclaimed by the
            // takeover gate, or the id went stale after a host resume). Whatever
            // it is, it was silently unselfable before; the first hit now leaves
            // an actionable trace, and the trace names no single confirmed cause.
            if (!warnedNoModelRequests.has(conversationId)) {
                if (warnedNoModelRequests.size >= WARNED_NO_MODEL_REQUESTS_CAP) warnedNoModelRequests.clear();
                warnedNoModelRequests.add(conversationId);
                deps.log("warn", `[plugin] NO MODEL REQUESTS seen for conversation ${conversationId} (tool "${tool}"): the model answered without any of its requests reaching this proxy — candidates: its LLM transport bypasses the intercepted fetch (SDK-injected fetch or non-global dispatcher), the host's attribution left this traffic unclaimed by the proxy, or the conversation id is stale after a host resume. Verify: send a message and look for processTurn lines in bili.log — none appearing means the traffic never reaches the proxy; routing through the client's bili launcher (baseURL rewrite) reaches it regardless of which fetch the transport uses.`);
            }
        } else {
            deps.log("warn", `[plugin] tool "${tool}" rejected for conversation ${conversationId}: id registered but session not resident in this proxy instance`);
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({
            ok: false,
            error: !entry
                ? "unknown plugin conversation (no model request has arrived with this conversation id yet — if your messages ARE still reaching the model, its LLM transport may be bypassing this proxy's fetch interception (SDK-injected fetch / non-global dispatcher), the host's attribution may have left this traffic unclaimed by the proxy, or the id may be stale after a host resume; check bili.log for processTurn lines)"
                : "unknown plugin conversation (id registered but its session is not resident in this proxy instance — a fresh model request re-binds it)",
        }));
        return;
    }
    // Absorb/rules enablement is per-session (last resolved config), so the
    // gate needs the session — it runs after the lookup above.
    if (!isProxyToolFor(tool, session, deps.config)) {
        // #1192: a known opt-in tool disabled by this session's effective config
        // (registered from a manifest served while it was enabled) answers with
        // model-facing text on the same channel executeRule/executeAbsorb use
        // for failures — a hard 400 would surface as an unfixable red error card.
        const note = disabledOptionalToolNote(tool, session, deps.config);
        if (note !== undefined) {
            deps.log("info", `[${session.id}] [plugin] ${tool} called but disabled — replied with explanation`);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: note }));
            return;
        }
        const allowed = [...PROXY_TOOL_NAMES];
        const absorb = effectiveAbsorbConfig(session, deps.config);
        if (absorb?.enabled === true) allowed.push(absorb.toolName ?? ABSORB_TOOL_NAME);
        if (effectiveRulesEnabled(session, deps.config)) allowed.push(RULE_TOOL_NAME);
        if (effectiveBlockOpsConfig(session, deps.config)?.enabled === true) allowed.push(ACP_RETIRE_TOOL_NAME, ACP_RESTORE_TOOL_NAME, ACP_REWRITE_TOOL_NAME);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `unknown tool "${tool}" (expected one of: ${allowed.join(", ")})` }));
        return;
    }
    if (entry) entry.lastSeen = Date.now();
    const args = parsed.args && typeof parsed.args === "object" ? { ...(parsed.args as Record<string, unknown>) } : {};
    // #760 legacy strip, kept for compat: the manifest no longer advertises a
    // conversation_id argument (#1685), but a model trained on the old schema
    // may still echo one — strip it before kernel arg parsing sees it (the
    // witness hash in tool-ring.ts strips the same key).
    delete args.conversation_id;
    const callId = typeof parsed.toolCallId === "string" ? parsed.toolCallId : `${PLUGIN_FOLD_CALLID_PREFIX}${Date.now().toString(36)}`;
    acquireInFlight(session);
    let result: ProxyToolResult | undefined;
    try {
        result = await withSessionLock(session, async () => {
            if (parsed.expectedRevision !== undefined) {
                try {
                    if (sessionRevisionOf(session) !== parsed.expectedRevision) {
                        forkReply(res, 409, { ok: false, code: "PARENT_REVISION_CONFLICT", error: "session revision changed" });
                        return undefined;
                    }
                } catch (err) {
                    forkReply(res, 409, { ok: false, status: "unavailable", code: "SNAPSHOT_UNAVAILABLE", error: String(err) });
                    return undefined;
                }
            }
            // Read the remembered snapshot UNDER the session lock: the model
            // request rewrites remembered atomically under this same lock
            // (rememberPluginMessages), so a racing tool call sees a consistent
            // state instead of a stale/empty window.
            const mem = session.transient?.pluginMessages;
            const rawMessages = mem ? (mem.processed.length > 0 ? mem.processed : mem.original) : (session.pluginSnapshot ?? []);
            // #9052: this raw window is tool CONTEXT, not the fold's attested
            // input — the fold numbers its cores from compressMessages below,
            // which is the egress flow with each row's STRUCTURED rid baked at
            // source (stampFlowNumbers). A stamp here could only ever number
            // rows the flow had already recorded, so this passes through as-is.
            const messages = rawMessages;
            const before = currentContextObservation(session);
            const creditBefore = session.stats.compressCreditTokens ?? 0;
            const compressBefore = session.lastCompress;
            const toolResult = await executeProxyToolAsync(tool, args, {
                core: deps.core,
                // #833: run proxy tools under the session's last resolved Config
                // (same values the wire path used), not the base kernelConfig.
                config: effectiveConfig(session, deps.config),
                messages,
                // #2627: compress against the RAW history, not the processed
                // outbound view — on the Responses wire that view carries the
                // synthetic acp_turn_sep_* ordering separators, which would be
                // registered into new blocks' coverage and read back as
                // permanent drift against the client's unchanged history
                // (same split as the relay loop ctx).
                compressMessages: (() => {
                    // #8841: on an egress session the remembered raw window
                    // (mem.original = the swap result) carries PRE-RECORD ids for
                    // the messages that joined the conversation after the last
                    // snapshot — the flow stores them as r<rid>, but the window
                    // still holds their content-hash id, so no id-keyed stamp can
                    // match them (the flow's STRUCTURED rid is baked at source —
                    // #9052), and the kernel treats those refs as dangling
                    // ("no longer back any visible message") and refuses any range
                    // spanning them. Read the normative post-record flow instead:
                    // the same dense, kernel-aligned conversation (r<rid> ids, no
                    // un-echoed capture rows) the fork identity source uses, so the
                    // compress visible set agrees with the kernel's live ref map.
                    // Non-egress sessions keep the raw window (the #2627 split:
                    // never fold against the processed outbound view, which on the
                    // Responses wire carries synthetic acp_turn_sep_* separators).
                    const egressSource = session.metadata.egressAuthority === true ? egressOpLogSource(session) : null;
                    if (session.metadata.egressAuthority === true) {
                        // #9414: an egress session folds the rid-keyed normed flow,
                        // NEVER the raw plugin window. The raw window (mem.original)
                        // carries pre-record content-hash (h_) ids that never match
                        // the rid-keyed flow, so folding it births blocks whose
                        // coverage orphans the folded originals — the #9414
                        // corruption. When the flow is empty there is nothing
                        // canonical to fold: fold NOTHING this pass rather than
                        // silently degrading to the hash-id window (rule 0 — no
                        // silent fallback). The h_ block-coverage check
                        // (egress-block.ts buildEgressBlockSnapshots) and the
                        // birthed-without-D guard (egress-record.ts
                        // recordEgressFoldDelta) are the write-boundary backstops.
                        if (!egressSource || egressSource.length === 0) {
                            deps.log("warn", `[${session.id}] [plugin] egress flow empty for an egress session — folding nothing this pass (#9414: no raw-window fallback; the h_ block-coverage guard is the backstop)`);
                            return [];
                        }
                        // #9052: the egress flow has each row's STRUCTURED rid baked
                        // at source (stampFlowNumbers), so it comes back numbered.
                        return egressSource;
                    }
                    // Non-egress sessions keep the raw window (#2627 split: never
                    // fold against the processed outbound view).
                    const src = mem && mem.original.length > 0 ? mem.original : undefined;
                    if (!src || src.length === 0) return undefined;
                    // #9052: the egress flow has each row's STRUCTURED rid baked
                    // at source (stampFlowNumbers), so it comes back numbered.
                    // The raw-window fallback has no structured rid to bake — it
                    // passes through as-is (honestly unattested; ranges spanning
                    // its pre-record hash-id rows stay unattested).
                    return src;
                })(),
                session,
                log: (m) => deps.log("info", `[${session.id}] [plugin] ${m}`),
            }, callId, undefined, deps.signal);
            const creditDelta = (session.stats.compressCreditTokens ?? 0) - creditBefore;
            // The string tool protocol has distinct success headers for whole/derived restores.
            const restored = tool === "decompress" && (/^\[Block [^\n]+ content /.test(toolResult.text) || /^\[decompress [^\n]+: restored \d+ item\(s\)/.test(toolResult.text));
            if (before && (creditDelta !== 0 || session.lastCompress !== compressBefore || restored)) {
                // Credit was already applied to lastInputTokens by the tool; do not net it twice.
                const restoredTokens = restored ? countMessageTokens({ text: toolResult.text }) : 0;
                recordContextObservation(session, Math.max(0, before.tokens - creditDelta) + restoredTokens, "estimate");
            }
            // #8887: a compress on an egress-plane session folds the branch, but the fold must be
            // booked into the flow table HERE — not deferred to the next model turn. The kernel
            // updates session.state (applyCompression); #9232: the fold's ledger product is a
            // DELTA computed from the same dense op-log source the fold ran against
            // (computeFoldDelta — the full view is never rebuilt), landed now, atomically with the
            // eg block ledger. The delta declares the D-run (retired cells) + the fresh summary I;
            // U appears only when a row's bytes change. Without this the fold is invisible to the
            // flow until a later turn resends the folded branch (which an envelope client never
            // does), so the summary never lands.
            if (session.metadata.egressAuthority === true
                && (toolResult.outcome === "applied" || toolResult.outcome === "partial")
                && (toolResult.blocksCreated ?? 0) > 0) {
                const foldStore = getStore()?.egressOpLogStore();
                const foldSrc = egressOpLogSource(session);
                if (foldStore && foldSrc && foldSrc.length > 0) {
                    // #9052: foldSrc comes from egressOpLogSource, which bakes the
                    // flow's STRUCTURED rid at source (stampFlowNumbers) — the
                    // kernel attests the fold block from those stamps, no table
                    // and no id parsing.
                    // #9121: egressOpLogSource already drops legacy acp_turn_sep_*
                    // rows at the source, so foldSrc is a clean replay.
                    // #9176: reasoning reclamation rides the fold — enable the kernel's
                    // reasoning-blank node for THIS compress-time render so the closed-round
                    // oversized reasoning is reclaimed here (the per-turn pass no longer
                    // blanks; the incremental arm runs every turn and must not reclaim).
                    const foldReasoningBlank = session.metadata.reasoningBlank as
                        | { enabled?: boolean; threshold?: number; tail?: boolean }
                        | undefined;
                    // #9235: declare the egress plane on the fold-time kernel render —
                    // SESSION-derived, not the rollout flag: this branch only runs for
                    // egressAuthority sessions, and that stamp is set once at first
                    // record and never re-evaluated, so a rollout flip-off must not
                    // silently un-gate a committed plane session. Without this the fold
                    // re-render could still clip (mid-history prefix-cache breaker) and
                    // book a latch the #8921 U-gate has to exempt. foldSrc is
                    // stampFlowNumbers-stamped (ledgerSeq on every row, legacy rows
                    // dropped at source), so the #9029/#8797 tripwires pass by
                    // construction — pinned in tests/egress-fold-booking-no-truncate.test.ts.
                    const foldConfig = { ...effectiveConfig(session, deps.config), egressPlaneOn: true };
                    // #9232: the fold's product is a DELTA, not a view.
                    // computeFoldDelta runs the same all-phase pipeline the old
                    // re-render ran and diffs its output against foldSrc in ID
                    // space; the full view never crosses the boundary, so the
                    // armed full-duplicate assertion (which inspects a full
                    // VIEW) has nothing to reject here — and stays armed for
                    // every view-producing path.
                    const foldDelta = deps.core.computeFoldDelta({
                        messages: foldSrc,
                        state: session.state,
                        config: foldReasoningBlank !== undefined ? { ...foldConfig, reasoningBlank: foldReasoningBlank } : foldConfig,
                        tokenCount: statusInputBaseline(session),
                        renderTags: "none",
                    });
                    session.state = foldDelta.state;
                    const systemText = foldStore.egressStateView(session.id).find((r) => r.msgid === EGRESS_SYSTEM_MSGID)?.bytes;
                    // #9362: complete the fold's reasoning-reclaim declaration —
                    // every reasoning rid the delta carries, not just the ones the
                    // kernel's blank node zeroed (the fold re-render also changes
                    // other reasoning rows' bytes; see foldReasoningReclaimRids).
                    const reasoningReclaimRids = foldReasoningReclaimRids(
                        foldDelta.reasoningBlankRefs,
                        foldDelta.updated,
                    );
                    // #9373: the acp_summary carrier row exists for WIRE visibility —
                    // in plugin mode the summary already rides the client's compress
                    // tool-call pair (reconcile binds the block's compressCallId to the
                    // client's toolCallId, and prune's #4311 exemption then keeps the
                    // anchor out of every render), so booking an acp_summary row too
                    // stores the same summary twice in the flow. The channel stamp the
                    // model lane writes (sessions.metadata.compressChannel) says which
                    // world this session is in; ONLY an explicit "plugin" decision skips
                    // the carrier — any other value (proxy, or a session that predates
                    // the stamp and never decided) keeps booking it, the conservative
                    // path that never loses the summary. The D-run, U ops, and the block
                    // ledger are booked either way (#8887: the fold must be visible to
                    // the flow — an envelope client never resends the folded branch).
                    const foldInserted = dropRedundantFoldCarriers(
                        foldDelta.inserted,
                        session.metadata.compressChannel,
                    );
                    // #9232: the booking lands the delta through the gated
                    // append — the armed U-gate (accepted bytes frozen except
                    // provenance-exempt U) runs UNCHANGED; the view-level
                    // full-duplicate assertion has no view to inspect and is
                    // NOT skipped anywhere (it stays armed for every
                    // view-producing path; #9244's skip-the-assertion approach
                    // was closed for exactly this reason).
                    // No try/catch here: a booking failure propagates to the
                    // handler's outer catch and surfaces as a 500. Degrading
                    // to the old deferred booking would hide a broken receipt
                    // behind a warn — the fold is already committed in
                    // session.state, so the error must be loud, not swallowed
                    // (owner ruling 2026-12-19, AGENTS.md rule 0).
                    const foldView = recordEgressFoldDelta({
                        store: foldStore,
                        sessionId: session.id,
                        foldSrc,
                        deletedIds: foldDelta.deletedIds,
                        inserted: foldInserted,
                        updated: foldDelta.updated,
                        systemText,
                        nowMs: Date.now(),
                        blockLedger: egressBlockLedgerFor(session),
                        // #8921: a clipped row's U is server-side rendering,
                        // exempt by provenance (the latch's rids), never by
                        // bytes. (#9235 gates emergency truncation OFF on the
                        // egress plane, so this set is usually empty — the
                        // exemption machinery stays for the latch's provenance
                        // contract.)
                        truncatedRids: egressTruncationRids(session.state),
                        // #9176 + #9362: the kernel's reasoning-blank node
                        // declared which reasoning rows it blanked at fold time,
                        // PLUS every reasoning rid the delta carries (the fold
                        // re-render's reclaim). The armed U-gate exempts exactly
                        // those rows' U (fold reclaim provenance), so a reclaimed
                        // reasoning's bytes change doesn't trip the freeze — and
                        // the D-retirement + carrier land instead of leaking.
                        reasoningBlankRids: reasoningReclaimRids,
                    });
                    // #9004: persist the booked carrier rid onto the block so the
                    // kernel stamps it as ledgerSeq on every re-render — the record
                    // leg then binds the carrier by rid, retiring its msgid lookup.
                    syncCarrierRidsFromLedger(session, foldView);
                    // #9214: a threads session's ledger was just re-anchored by the
                    // fold — stamp the re-anchor flag so the next threads-continue
                    // re-CREATEs (re-uploads the folded view) instead of CONTINUEing a
                    // stale upstream thread. The relay clears it at the CREATE's
                    // res-done (handoff-response.ts); a failed forward leaves it set.
                    // #9270: guarded like the anchor write below — on an instance with
                    // no unified sidecar (persistence disabled, the sidecar closed, or
                    // a proven-corrupt boot) setSessionExt throws
                    // through liveShadow() and 500s the WHOLE fold. A failed stamp
                    // costs the next continue its forced re-CREATE (it falls back to
                    // the recorded tail / CREATE decision); the fold itself must never
                    // die on it. Loud log, never silent (rule 0).
                    try {
                        getStore()?.setSessionExt(session.id, THREADS_REANCHOR_KEY, true);
                        // #9382: the responses delta lane re-anchors the same way —
                        // a fold retires the ledger base, so the next responses delta
                        // turn must re-CREATE (re-upload the folded view) instead of
                        // CONTINUEing a stale upstream chain.
                        getStore()?.setSessionExt(session.id, RESPONSES_REANCHOR_KEY, true);
                    } catch (reanchorErr) {
                        deps.log("error", `[${session.id}] [plugin] threads/responses re-anchor stamp FAILED (${String(reanchorErr)}) — fold succeeded; the next continue turn decides from the recorded tail instead of a forced re-CREATE`);
                    }
                    // #9076: the compress fold retires the ledger row the client's
                    // incremental anchor points at, and the receipt below is the next
                    // thing the client sees — so mint a fresh anchor ON the receipt and
                    // persist it as the issued anchor. This deliberately breaks the
                    // "an anchor is only ever written by save()" invariant
                    // (handoff-response.ts): a fold happens mid-turn and the folding
                    // turn never reaches save(), so without this the client keeps its
                    // dead anchor and every resend 500s ("anchor rid N is not a res
                    // row in the egress ledger"). The anchor rides the receipt text
                    // (render-invisible HTML, "echoed never booked"); the client scans
                    // tool-result elements for it (envelope-client findLastAnchorIndex).
                    //
                    // #9076 review: anchor on the LAST LIVE ledger row (any direction),
                    // NOT the last RES row. The message that triggered compress is a REQ
                    // (user) row booked AFTER the last res row; anchoring on the last res
                    // row cuts the seed below it and the model silently loses the user's
                    // message. The last live row is always at or after the triggering
                    // message (that message is live), so it is the safe cut. Re-read the
                    // view (op_seq ASC) so the anchor is chosen from exactly the rows
                    // assembleIncrementalView will scan — never from a stale in-memory list.
                    const postFoldView = foldStore.egressStateView(session.id);
                    const liveRows = postFoldView.filter((row) => typeof row.rid === "number" && row.rid >= 1);
                    if (liveRows.length > 0) {
                        const anchorRid = liveRows[liveRows.length - 1]!.rid as number;
                        try {
                            getStore().setSessionExt(session.id, EGRESS_LAST_ANCHOR_KEY, anchorRid);
                            toolResult.text = `${toolResult.text}\n${renderAnchorTag(anchorRid)}`;
                        } catch (anchorErr) {
                            // Mirror save()'s contract (handoff-response.ts): a failed ext
                            // write suppresses THIS turn's anchor instead of half-committing
                            // — the client keeps its previous anchor, which stays consistent
                            // with the persisted ext value. Never silently best-effort
                            // (AGENTS.md rule 0); the next fold/save re-mints.
                            deps.log("error", `[${session.id}] [plugin] compress receipt anchor suppressed: ext write failed (${String(anchorErr)})`);
                        }
                    } else {
                        // Degenerate fold retired every numbered row — nothing live to
                        // anchor. Loud, never silent (rule 0): the client keeps its
                        // previous anchor; the next fold/save re-mints.
                        deps.log("error", `[${session.id}] [plugin] compress receipt anchor suppressed: fold left no live ledger row to anchor`);
                    }
                }
            }
            return toolResult;
        });
    } catch (err) {
        releaseInFlight(session);
        deps.log("warn", `[${session.id}] [plugin] tool ${tool} threw: ${String(err)}`);
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
        return;
    }
    releaseInFlight(session);
    if (result === undefined) return;
    // #760b: evidence-based plugin-mode flip. A successful MCP tool execution proves
    // this session's host owns the bili compression tools, so bind it to plugin mode
    // (sticky) — the next model request stops injecting the duplicate ephemeral wire
    // tools. Guarded: only flips a session with NO existing agent binding, never
    // overriding a pi/omp/opencode plugin or a launcher-registered agent.
    if (typeof session.metadata.pluginAgent !== "string") {
        session.metadata.pluginAgent = "mcp";
    }
    markDirty(session);
    deps.log("info", `[${session.id}] [plugin] tool ${tool} executed via plugin (routed by ${routedBy}, #1685) (${result.text.length} chars, outcome=${result.outcome ?? "n/a"}${result.reason ? `, reason=${result.reason}` : ""})`);
    // Same deep link on the /acp-cache display surfaces: clients wrap this text in
    // [acp-cache]/[/acp-cache] markers and strip it from model context by marker
    // (src/acp-panel.ts). The MCP acp_cache path shares this endpoint — one extra line
    // is harmless context and lets the model tell the user the link, too.
    let sentResult = result.text;
    if (tool === "acp_cache") {
        const wu = webSessionUrl(deps.webOrigin, session.id);
        if (wu !== undefined) sentResult = `Web UI: ${wu}\n\n${result.text}`;
    }
    // #1875: ok stays the transport/execution signal (200 = the tool ran); the
    // business effect rides additive fields so clients can distinguish an
    // accepted fold from a kernel refusal without parsing the receipt text.
    const body: Record<string, unknown> = { ok: true, tool, conversationId };
    if (result.outcome !== undefined) body.outcome = result.outcome;
    if (result.blocksCreated !== undefined) body.blocksCreated = result.blocksCreated;
    body.result = sentResult;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
}

// creationTokens = Anthropic cache-write segment (cache_creation_input_tokens):
// part of the context size, but NOT a cache hit (#790).
// declaredInclusive = #4128 upstream self-declaration (billing_usage.semantic)
// that input_tokens already INCLUDES cache_read — set only on the anthropic lane.
// contextTokens = the context an advisor reply's last executor call read (its
// top-level usage sums several calls; see lastIterationContext).
export type UsageSample = { inputTokens?: number; cachedTokens?: number; outputTokens?: number; creationTokens?: number; declaredInclusive?: boolean; contextTokens?: number };

function num(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Gemini reports usage in a top-level `usageMetadata` object — identically on
 *  an SSE chunk and on a non-streaming body: `promptTokenCount` is the whole
 *  context (the `cachedContentTokenCount` prefix included) and thinking tokens
 *  are billed ON TOP of the candidate's, so both count as output. */
function googleUsageSample(obj: Record<string, unknown>): UsageSample | undefined {
    const meta = obj["usageMetadata"];
    if (!meta || typeof meta !== "object") return undefined;
    const u = meta as Record<string, unknown>;
    const cand = num(u["candidatesTokenCount"]);
    const thoughts = num(u["thoughtsTokenCount"]);
    return {
        inputTokens: num(u["promptTokenCount"]),
        outputTokens: cand === undefined && thoughts === undefined ? undefined : (cand ?? 0) + (thoughts ?? 0),
        cachedTokens: num(u["cachedContentTokenCount"]),
    };
}

export function usageFromSseEvent(obj: Record<string, unknown>): UsageSample | undefined {
    const type = obj["type"];
    if (type === "message_start") {
        const usage = (obj["message"] as Record<string, unknown> | undefined)?.["usage"] as Record<string, unknown> | undefined;
        if (!usage) return undefined;
        // Per-field snapshot (#790): a zero is a real value here (a fully
        // cache-hit turn reports input_tokens: 0), so record whatever is
        // present and let later events overwrite field by field.
        const sample: UsageSample = {};
        const input = num(usage["input_tokens"]);
        if (input !== undefined) sample.inputTokens = input;
        const read = num(usage["cache_read_input_tokens"]);
        if (read !== undefined) sample.cachedTokens = read;
        const creation = num(usage["cache_creation_input_tokens"]);
        if (creation !== undefined) sample.creationTokens = creation;
        // #4128: an anthropic-wire relay stamps billing_usage on the authoritative
        // frame — carry the declaration through to promptInputTotal.
        const declared = declaredInclusiveFromUsage(usage);
        if (declared !== undefined) sample.declaredInclusive = declared;
        return Object.keys(sample).length > 0 ? sample : undefined;
    }
    if (type === "message_delta") {
        const usage = obj["usage"] as Record<string, unknown> | undefined;
        if (!usage) return undefined;
        // Some relays echo `input_tokens: 0` in message_delta (the field is
        // normally absent — message_start is authoritative for the input size,
        // which is fixed within a turn). A 0 here is never a legitimate new
        // value; merging it would zero out acc.inputTokens (set by message_start)
        // and collapse lastInputTokens to the cached portion only. The same
        // guard covers the cache segments (#790): a zeroed echo must not
        // clobber real values carried from message_start.
        const input = num(usage["input_tokens"]);
        const read = num(usage["cache_read_input_tokens"]);
        const creation = num(usage["cache_creation_input_tokens"]);
        const sample: UsageSample = {};
        if (input !== undefined && input > 0) sample.inputTokens = input;
        if (read !== undefined && read > 0) sample.cachedTokens = read;
        if (creation !== undefined && creation > 0) sample.creationTokens = creation;
        const output = num(usage["output_tokens"]);
        if (output !== undefined) sample.outputTokens = output;
        const context = lastIterationContext(usage);
        if (context !== undefined) sample.contextTokens = context;
        // #4128: honour a billing_usage stamp carried on the delta frame too.
        const declared = declaredInclusiveFromUsage(usage);
        if (declared !== undefined) sample.declaredInclusive = declared;
        return Object.keys(sample).length > 0 ? sample : undefined;
    }
    if (type === "response.completed") {
        const usage = (obj["response"] as Record<string, unknown> | undefined)?.["usage"] as Record<string, unknown> | undefined;
        if (!usage) return undefined;
        return {
            inputTokens: num(usage["input_tokens"]),
            outputTokens: num(usage["output_tokens"]),
            cachedTokens: num((usage["input_tokens_details"] as Record<string, unknown> | undefined)?.["cached_tokens"]),
        };
    }
    const google = googleUsageSample(obj);
    if (google) return google;
    const usage = obj["usage"] as Record<string, unknown> | undefined;
    if (usage && (num(usage["prompt_tokens"]) !== undefined || num(usage["completion_tokens"]) !== undefined)) {
        return {
            inputTokens: num(usage["prompt_tokens"]),
            outputTokens: num(usage["completion_tokens"]),
            // DeepSeek-style upstreams report KV-cache hits as top-level
            // prompt_cache_hit_tokens instead of the standard details field (#779).
            cachedTokens: num((usage["prompt_tokens_details"] as Record<string, unknown> | undefined)?.["cached_tokens"]) ?? num(usage["prompt_cache_hit_tokens"]),
        };
    }
    return undefined;
}

export function applyUsageSample(session: Session, sample: UsageSample, protocol?: WireProtocol, upstreamOrigin?: string): void {
    // inputTokens is protocol-native: Anthropic reports it NEW-only (cached
    // separate); OpenAI/Responses report the TOTAL (cached already included).
    // promptInputTotal adds back every segment not part of inputTokens —
    // cached, plus the Anthropic cache-write segment under split semantics
    // (#408/#790). Cache writes count toward context size, never toward hits.
    const total = sample.inputTokens !== undefined ? promptInputTotal(protocol, sample.inputTokens, sample.cachedTokens, sample.creationTokens, sample.declaredInclusive) : 0;
    // #793: a zero-total input sample carries no information — every real
    // request has input tokens, so this is a gateway placeholder (message_start
    // 0s) or a relay echo settled before the authoritative usage arrived
    // (typically on client abort mid-stream). Adopting it would clobber the
    // last trusted lastInputTokens with 0 and freeze nudge at 0%.
    if (sample.inputTokens !== undefined && total <= 0) {
        loggerLog("warn", `[${session.id}] [plugin] skipped zero-total usage sample (placeholder/echo) — keeping lastInputTokens=${session.stats.lastInputTokens}`);
    }
    if (sample.inputTokens !== undefined && total > 0) {
        // #1536: normalize undefined (provider reports no cache tokens) to null
        // so the ledger quarantines the sample instead of booking its whole
        // billed prefix as an unexplained ttlRepay residual (which reads as a
        // 0% hit rate) — mirrors recordUsage in loop/core.ts. A non-reporting
        // provider must also never feed the collapse watch.
        const reportedCached: number | null = typeof sample.cachedTokens === "number" ? sample.cachedTokens : null;
        if (reportedCached !== null) warnCacheCollapse(session, total, reportedCached);
        // #695: per-request parity with the wire path's [acp-usage] — without
        // this, post-fold cache cliffs cannot be attributed from logs.
        const hit = reportedCached === null ? undefined : Math.round((100 * reportedCached) / total);
        const foldNew = session.stats.pendingFoldUsage === true;
        if (foldNew) session.stats.pendingFoldUsage = false;
        loggerLog("info", `[${session.id}] [plugin] [acp-usage] input=${total} ${reportedCached === null ? "(no cache report)" : `cached=${reportedCached} (cache hit ${hit}%)`}${sample.contextTokens !== undefined ? ` context=${sample.contextTokens}` : ""}${foldNew ? " fold=new" : ""}`);
        settleUsageReport(session, { total, reportedCached, output: sample.outputTokens, protocol, upstream: upstreamOrigin, creation: typeof sample.creationTokens === "number" ? sample.creationTokens : undefined, context: sample.contextTokens });
    }
    if (sample.outputTokens !== undefined) {
        session.stats.outputTokens += sample.outputTokens;
        // #4899: output USD billed at the stamped price, in lockstep with the token counter.
        billOutputUsage(session, sample.outputTokens);
    }
}

/** Merge an SSE event's usage fields into the per-response accumulator.
 *  Later events overwrite fields they carry (anthropic reports input on
 *  message_start and output on message_delta), so `lastInputTokens` ends up
 *  holding the LAST reported context size — the value the nudge decision
 *  reads on the next prepare(). */
export function mergeUsageSample(acc: UsageSample, sample: UsageSample): void {
    // #4128: an anthropic-wire relay may echo a SMALLER partial input_tokens on a
    // later frame after an earlier frame already reported the true total. The
    // context size is fixed within a turn, so with a cache established a later
    // frame reporting a smaller positive input is an undersized echo — keep the
    // larger (authoritative) value instead of shrinking lastInputTokens.
    if (sample.inputTokens !== undefined) {
        const shrink =
            typeof acc.inputTokens === "number" &&
            acc.inputTokens > sample.inputTokens &&
            (acc.cachedTokens ?? 0) > 0;
        if (!shrink) acc.inputTokens = sample.inputTokens;
    }
    if (sample.cachedTokens !== undefined) acc.cachedTokens = sample.cachedTokens;
    if (sample.creationTokens !== undefined) acc.creationTokens = sample.creationTokens;
    if (sample.outputTokens !== undefined) acc.outputTokens = sample.outputTokens;
    if (sample.declaredInclusive !== undefined) acc.declaredInclusive = sample.declaredInclusive;
    if (sample.contextTokens !== undefined) acc.contextTokens = sample.contextTokens;
}

/** Terminal reasons after which the model genuinely finished its turn. A
 *  refusal or a safety block must never be re-prompted, and a token-capped turn
 *  would only truncate again — so the degenerate-turn retry (#732/#821 for the
 *  plugin pipe) engages on these alone. */
const CLEAN_TURN_REASONS = new Set(["stop", "end_turn", "stop_sequence"]);

const ANTHROPIC_BLOCK_EVENT = /^content_block_(start|delta|stop)$/;

/** #2563: hosts whose native layer owns mid-stream truncation handling —
 *  bili ends the stream raw (nothing synthesized) and lets the host's own
 *  classifier + retry budget take over instead of digesting the cut into a
 *  non-retryable in-band error (#721). Evidence-permitlist, KDD-#9
 *  discipline: pi is proven (local repro — bare pi classifies a truncated
 *  SSE as transient and re-issues the turn; bili's in-band wording fell
 *  outside its transient table so every cut surfaced as a hard error).
 *  dsh/opencode/codex host-side handling is unverified → they keep the
 *  legacy in-band signal until traffic evidence says otherwise. */
const TRANSPARENT_TRUNCATION_AGENTS = new Set(["pi"]);

export function transparentTruncationApplies(session?: Session): boolean {
    const agent = session?.metadata?.pluginAgent;
    return typeof agent === "string" && TRANSPARENT_TRUNCATION_AGENTS.has(agent);
}

/** Plugin-mode streaming passthrough for the OpenAI chat-completions and
 *  Anthropic wires: forward upstream events byte-identical (the agent's
 *  native tool loop must see the model's tool calls untouched) while (a)
 *  sniffing usage so lastInputTokens keeps tracking reality and (b) running
 *  model prose through the tag-echo state machine — #206 parity with
 *  pipePluginResponsesWithStrip. The verbatim variant let a model-emitted
 *  render tag echo land in the agent's replayed history and amplify into the
 *  "endless blank output" loop observed with pi + qwen (issue #14).
 *
 *  Also serves proxy-mode chat SSE that skipped compress injection (#460:
 *  title-gen exclusion / ACP_NO_INJECT_TOOL / classifier bypass). Pass no
 *  session there — usage accounting must be skipped or a title-gen call's
 *  tiny input_tokens would clobber lastInputTokens and break compression
 *  triggering for the main conversation.
 *
 *  `refetch` supplies the one-shot degenerate-turn retry (#732/#821): when the
 *  turn reaches its terminal with nothing visible — the tag-echo case, where
 *  the filter empties the only text block so the host aborts an empty turn —
 *  the pipe re-issues the request through it and splices the retry's content
 *  into the client stream the first attempt already opened. Omit it for the
 *  plain pass-through. */
export async function pipePluginChatWithStrip(
    stream: ReadableStream<Uint8Array>,
    res: ServerResponse,
    protocol: WireProtocol,
    session?: Session,
    log?: (msg: string) => void,
    refetch?: () => Promise<ReadableStream<Uint8Array> | null>,
    upstreamOrigin?: string,
    // True when the outbound request carried the [ACP absorb] instruction:
    // the model may then answer with a tool call written as prose, and the
    // filters apply the whole-field emission drop (gated on request
    // provenance, not string shape — m00885).
    absorbInstructed?: boolean,
    // The shipped request text: an emission-shaped span the user asked to
    // output verbatim is echoed, not dropped (m00885).
    requestText?: string,
    // #2328 Q2: upstream HTTP status/content-type of the response this stream
    // came from, for the truncation diag. Optional so existing callers/tests
    // stay source-compatible; the plugin lane's resolveFakeCompletion refetch
    // swallows the original response object, hence optional.
    upstreamMeta?: UpstreamMeta,
    reply?: HandoffReply,
    // #5958: how the double-degenerate terminal (#870) is shaped — threaded from
    // ProxyOptions.streamErrorShape so this lane obeys the same policy as every
    // other stream-error site. Omitted → protocol-native error frame (the global
    // default); hosts that need the legacy completed-turn shape opt back in with
    // streamErrorShape:"completion".
    streamErrorShape?: "protocol" | "completion",
    // #5951: the requesting host already classifies this cut and retries on its
    // own budget — the proxy must not spend a second one.
    hostOwnsTruncationRecovery = false,
    // #7666: degenerate-terminal retry budget (compress.degenerateRetry.
    // maxAttempts, three-level resolved by the caller). Absent/undefined = 1
    // (pre-#7666 behavior); 0 = off; the zero-byte-cut budget (#2171) stays
    // independent of this one.
    degenerateRetryMaxAttempts?: number,
    // #4913: how an EXHAUSTED degenerate-turn retry (the budget spent with no
    // usable output) is terminated — "passthrough" passes the empty turn
    // through as a normal completion (pre-#870, the shape the proxy lane and
    // the responses wire already take); "error" (default, = omitted) emits the
    // #870 in-band stream error. Threaded from ProxyOptions.degenerateTurn
    // (compat.degenerateTurn / BILI_DEGENERATE_TURN).
    degenerateTurn?: "error" | "passthrough",
): Promise<void> {
    let reader = stream.getReader();
    let decoder = new TextDecoder("utf-8");
    let buf = "";
    const acc: UsageSample = {};
    let replyPart = 0;
    let lastReplyEntry = "";
    let replyTool = 0;
    const appendReply = (field: string, index: number, text: string): void => {
        if (!reply || !text || (protocol !== "anthropic" && index !== 0)) return;
        const base = `${index}:${field}`;
        if (lastReplyEntry !== base) {
            replyPart++;
        }
        lastReplyEntry = base;
        reply.append(`text_${replyPart}`, field === "content" || field === "text" ? "text" : "reasoning", text);
    };
    const setReplyTool = (key: string, name: string, id: string, args: string, start = false) => {
        if (start) {
            lastReplyEntry = "";
        }
        reply?.tool(key, name, id, args);
    };
    let sawReplyError = false;
    let sawStrippedEcho = false;
    // #2405(c): one warn line per event, session-prefixed — the former second
    // write through the request logger landed in the SAME tee file, doubling
    // every count taken from bili.log.
    const who = session ? `[${session.id}] ` : "";
    const onTagDrop = (snippet: string, duringDrain?: boolean) => {
        sawStrippedEcho = true;
        const what = duringDrain === true ? "held head dropped during drain" : "stripped model-emitted render tag (plugin passthrough)";
        loggerLog("warn", `${who}[tag-echo] ${what}: ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
    };
    // #6034 (option E): the answer ledger's markup flag is VERDICT-driven,
    // not "any drop arms it". A complete refs-only echo unit dies whole — it
    // leaves no interior behind, so the answer text around it must count as
    // the answer; arming on every drop miscounted a 108-char real answer as
    // markup after such an echo and killed a healthy turn twice (the sample
    // in #6034). Only a session-start open (verdict pending until the span
    // resolves) and a close that releases its prose body leave interior.
    // Last-write-wins is safe: the filter delivers verdicts in release order
    // within a frame (a unit's drop precedes its interior's resolution), and
    // the frame's released text is counted only after push() returns.
    const onTagDropVerdict = (leavesInterior: boolean) => {
        droppedTagInFrame = leavesInterior;
    };
    // #2190: the filter released bytes that still carry echo-residue shape —
    // the leak is now observable instead of silent. Log-only; the bytes were
    // already decided by the state machine.
    const onResidueWarn = (snippet: string) => {
        loggerLog("warn", `${who}[tag-echo] filter released echo-residue-shaped bytes (#2190): ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
    };
    const onMarkerDrop = (snippet: string) => {
        sawStrippedEcho = true;
        loggerLog("warn", `${who}[marker-echo] stripped model-emitted ACP confirmation marker (plugin passthrough): ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
    };
    const onBiliDrop = (snippet: string) => {
        sawStrippedEcho = true;
        loggerLog("warn", `${who}[bili-artifact] stripped model-emitted internal artifact (plugin passthrough): ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
    };
    // One state machine per (field, block/choice index) — interleaved choices
    // or content blocks must not share partial-tag state. Tool-call arguments
    // never flow through a stream (#1039): they are forwarded verbatim.
    interface PipeStream {
        filter: TagEchoFilter;
        field: string;
        index: number;
    }
    const streams = new Map<string, PipeStream>();
    const filterFor = (field: string, index: number) => {
        const key = `${field}:${index}`;
        let s = streams.get(key);
        if (!s) {
            // #1960/KDD#10: signed thinking (Anthropic `thinking_delta`, Gemini
            // `thought` parts) must ride byte-for-byte — any rewrite desyncs its
            // signature and bricks replay. Route it through an identity filter
            // instead of the prose filters (matches the loop adapters).
            // Unified ACP invariant (#2229): the same treatment extends to the
            // openai reasoning fields — the thinking channel is NEVER
            // rewritten, only the visible text channel is.
            const signedThinking = field === "thinking" || (protocol === "openai" && (field === "reasoning_content" || field === "reasoning"));
            s = { filter: signedThinking ? createIdentityStreamFilter() : composeStreamFilters(composeStreamFilters(createTagEchoFilterGated(onTagDrop, onResidueWarn, absorbInstructed, requestText, onTagDropVerdict), createMarkerLineFilter(onMarkerDrop)), createBiliArtifactFilter(onBiliDrop)), field, index };
            streams.set(key, s);
        }
        return s;
    };
    const anyPending = () => {
        for (const s of streams.values()) if (s.filter.pending()) return true;
        return false;
    };
    let lastChunkMeta: Record<string, unknown> = {};
    const syntheticTail = (s: PipeStream, tail: string): string => {
        if (protocol === "anthropic") {
            const deltaType = s.field === "thinking" ? "thinking_delta" : "text_delta";
            return `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: s.index, delta: { type: deltaType, [s.field]: tail } })}\n\n`;
        }
        if (protocol === "google") {
            // The tail rides a synthesized candidate chunk. It must REPEAT the
            // finishReason observed so far (lastChunkMeta, set by processGoogle)
            // because the Gemini client throws when the stream's final chunk
            // carries none — flushing a held tail after the finishReason frame
            // would otherwise end the stream reason-less.
            const part = s.field === "thinking" ? { thought: true, text: tail } : { text: tail };
            const candidate = {
                index: s.index,
                content: { role: "model", parts: [part] },
                ...(typeof lastChunkMeta["finishReason"] === "string" ? { finishReason: lastChunkMeta["finishReason"] } : {}),
            };
            const frame = typeof lastChunkMeta["modelVersion"] === "string" ? { modelVersion: lastChunkMeta["modelVersion"], candidates: [candidate] } : { candidates: [candidate] };
            return `data: ${JSON.stringify(frame)}\n\n`;
        }
        return `data: ${JSON.stringify({ ...lastChunkMeta, object: "chat.completion.chunk", choices: [{ index: s.index, delta: { [s.field]: tail } }] })}\n\n`;
    };
    // #673: turn-level observability for degenerate terminal turns.
    let sawToolUse = false;
    let sawThinking = false;
    let visibleTextChars = 0;
    /** Of visibleTextChars, the post-filter prose that is NOT released markup:
     *  the answer surface a host can act on. Whitespace-only prose (a bare
     *  "\n\n" from a degenerate stop) is not an answer — the #2756 gate tests
     *  this trimmed, while visibleTextChars stays byte-exact for observation. */
    let answerProse = "";
    /** Post-filter prose of every attempt, for the once-per-request #361
     *  tool-call-XML warn at stream end (#1368): warn only, never stripped. */
    let proseAcc = "";
    /** Of that text, the chars released from a held markup span (the
     *  unclosed-tag case): markup the filter declined to swallow. A turn whose
     *  only visible output is this is as dead to the host as an empty one. */
    let releasedMarkupChars = 0;
    /** VERDICT-driven (onTagDropVerdict, #6034 option E): true while the
     *  filter has just dropped an artifact whose interior the stream still
     *  releases — the text surviving such a frame is the tag's own interior
     *  (markup), so the answer ledger must not count it as the answer. A
     *  whole-dead unit (complete refs-only echo) or a content release keeps
     *  it false and the released text stays answer. */
    let droppedTagInFrame = false;
    let finalFinishReason: string | undefined;
    // #2328 Q2/Q4: termination diagnostics — every truncation emit below
    // carries these on the in-band error frame (meta) and the log line.
    let diagEvents = 0;
    let diagBytes = 0;
    let diagUnparseable = 0;
    const diagLastTypes: string[] = [];
    const diagPushType = (label: string) => {
        diagLastTypes.push(label);
        if (diagLastTypes.length > 5) diagLastTypes.shift();
    };
    // #1501 option C: tool-call observations on this verbatim lane, keyed per
    // protocol (openai: choice:toolIndex, anthropic: block:N, google:
    // candidate/part). Bytes are forwarded untouched (#1039); the tracker only
    // settles a once-per-response warn when upstream emits a call whose name
    // never arrives (#1484 class), so the observed rate can settle the
    // drop-vs-keep policy without touching fidelity.
    // #1501 option C — now also the #1685 witness feed: `args` accumulates the
    // full argument JSON (observe-only; bytes are still forwarded verbatim per
    // #1039) so settleWitnesses can ring-record each complete tool call for
    // id-less MCP routing.
    const seenToolCalls = new Map<string, { label: string; id: string; name: string; argsLen: number; frags: number; args: string }>();
    // #2580 (#1518 stage 2): compress argument fragments are held until
    // content_block_stop so invalid JSON can be salvaged BEFORE the host's
    // strict JSON.parse aborts the turn; valid bytes are released untouched.
    const heldCompressBlocks = new Map<number, { id: string; frags: number; json: string }>();
    const compressDeltaFrame = (index: number, partialJson: string): string =>
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: partialJson } })}\n\n`;
    const settleWitnesses = () => {
        if (!session) return;
        for (const tc of seenToolCalls.values()) {
            if (tc.name.length === 0) continue;
            recordToolWitness(session.id, tc.name, tc.args);
            // #4580: the same observation carries the host's tool_use id —
            // ring it so a later tools/call stamped with that id routes to
            // THIS lane even when the shared MCP shim is bound elsewhere.
            if (tc.id.length > 0) recordToolUseId(tc.id, session.id);
        }
    };
    // Degenerate-turn retry (#732/#821 for this pipe). The first attempt's
    // terminal event is dropped when the retry takes over, so the client sees
    // one turn: its framing stays open, and the retry's content blocks are
    // shifted past the ones already streamed.
    // #7666: the budget is a COUNT, not a flag — up to maxDegenerateRetries
    // nudge re-issues per turn (default 1 = old one-shot; 0 = off), each with
    // its own nudge sentence (the refetch closure rotates them). The
    // zero-byte-cut re-issue (#2171) keeps its own independent one-shot.
    const maxDegenerateRetries = Math.max(0, Math.min(5, Math.floor(degenerateRetryMaxAttempts ?? 1)));
    let degenerateRetries = 0;
    let truncationRetried = false;
    let forwardedAny = false;
    let inRetry = false;
    let retryIndexOffset = 0;
    let blocksForwarded = 0;
    // #2689: did the client receive the message_start that owns this turn's
    // blocks? The #870 in-band error must not re-open a stream that never
    // started (orphan block) — it asks the emitter instead of assuming.
    let sawMessageStart = false;
    /** One-shot re-issue when a turn reaches its terminal with nothing visible:
     *  the tag-echo case, where the filter empties the only text block and the
     *  host aborts an empty completed turn. Returns true when the retry stream
     *  took over, in which case the caller drops the terminal event of the
     *  attempt it came from. #7666: up to maxDegenerateRetries re-issues per
     *  turn (each with a fresh nudge sentence); the zero-byte-cut re-issue
     *  (#2171) no longer shares this budget — each retry kind keeps its own
     *  one-shot, so a turn may spend one of each. */
    const retryEmptyTurn = async (reason: string | undefined): Promise<boolean> => {
        if (refetch === undefined || maxDegenerateRetries === 0) return false;
        // #2303: a terminal turn whose visible prose ends with a compression-draft
        // closing tag and no tool call is non-converged even though it has visible
        // text — the model wrote a handoff/compression draft in prose instead of
        // issuing the action it described (149 silent stops / 70 sessions, DSH
        // native). Treat it like the empty-turn shape below so at worst the client
        // gets one extra continuation instead of losing the whole turn.
        // #2612: the request's OWN instruction can make this shape the correct
        // answer — a client compaction asking for a plain-text <summary> block
        // must not be retried (its compliant reply IS a draft tail).
        const draftTail = visibleTextChars > 0 && !sawToolUse && endsWithDraftClose(proseAcc) && !requestExpectsProseSummary(requestText);
        // #3905: the same non-convergence without a draft tag — the whole visible
        // output is a one-line promise of the next action ("Running verify after
        // formatting:"). Without this branch the answerChars gate below would read
        // that promise as a delivered answer and refuse the retry.
        // The detector reads ANSWER prose, not proseAcc: proseAcc also carries
        // the thinking/reasoning channel, and a thought that ends mid-sentence on
        // ":" or "…" is internal monologue, not an announcement — feeding it here
        // reclassified #2756's whitespace-only degenerate stops as announcements
        // and swallowed their refusal/retry logs.
        const announceTail = !draftTail && visibleTextChars > 0 && !sawToolUse && endsWithAnnouncement(answerProse) && !requestExpectsProseSummary(requestText);
        const stalledTail = draftTail || announceTail;
        // #2756: the gate asks "did the host receive ANSWER text?" — prose that
        // is nothing but whitespace (a bare "\n\n" from a degenerate stop, the
        // B-accident shape) is not an answer; the empty-turn retry must fire for
        // it just like for the tag-echo case. Released markup never counts (its
        // chars are already excluded here), and real text keeps refusing the
        // retry byte-for-byte, so a delivered answer is never duplicated.
        const answerChars = answerProse.trim().length;
        if (!stalledTail && (answerChars > 0 || sawToolUse)) return false;
        if (reason === undefined || !CLEAN_TURN_REASONS.has(reason)) {
            if (!sawToolUse && !stalledTail && answerChars === 0) log?.(`[plugin] degenerate terminal turn not retried (finish ${reason ?? "none"} is not a clean stop): visibleTextChars=${visibleTextChars}, releasedMarkupChars=${releasedMarkupChars} (#2756)`);
            return false;
        }
        if (res.destroyed || res.writableEnded) return false;
        // A turn the model left genuinely bare — no thought, no stripped echo,
        // no released markup — is the upstream's own empty answer, not a stall:
        // re-issuing it double-bills an empty completion (#732/#821 keep the
        // same boundary in the compress loop). A draft-tail turn is NOT bare:
        // it delivered a full handoff draft, which is precisely the stall signal.
        // #4913: this gate must run BEFORE the exhausted-retry branch below —
        // it was written under it, where a spent retry budget made it
        // unreachable, so a retry attempt the model left genuinely bare died
        // as a fatal in-band error instead of taking the pass-through #2756
        // documents for the same shape on the first pass. On the retry pass
        // the per-attempt accumulators were reset when the retry took over
        // (below), so this measures THIS attempt, not signals inherited from
        // the first.
        if (!sawThinking && !sawStrippedEcho && releasedMarkupChars === 0 && !stalledTail) {
            log?.(degenerateRetries > 0
                ? `[plugin] degenerate terminal turn not retried (bare on the retry pass: no thinking, no stripped echo, no released markup): visibleTextChars=${visibleTextChars}, releasedMarkupChars=${releasedMarkupChars} (#2756/#4913) — passing the empty turn through`
                : `[plugin] degenerate terminal turn not retried (bare: no thinking, no stripped echo, no released markup): visibleTextChars=${visibleTextChars}, releasedMarkupChars=${releasedMarkupChars} (#2756)`);
            return false;
        }
        if (degenerateRetries >= maxDegenerateRetries) {
            // The retry budget is spent and the last attempt was NOT bare (the
            // gate above): it really did produce thinking or stripped output
            // and still ended with nothing the host can act on. Default
            // terminal: an in-band error the host would never surface on its
            // own — an empty turn is indistinguishable from a model that
            // produced nothing and the session reads as idle while it is dead
            // (#870).
            // #4913: compat.degenerateTurn="passthrough" (env BILI_DEGENERATE_TURN
            // wins) opts a host back into the pre-#870 shape — the empty turn
            // passes through as a normal completion, the same terminal the
            // proxy lane and the responses wire already take for this
            // condition (they never had this fatal branch).
            if (degenerateTurn === "passthrough") {
                log?.(`[plugin] degenerate terminal turn again after ${degenerateRetries} continuation nudge(s): passing the empty turn through (compat.degenerateTurn="passthrough", #4913): sawThinking=${sawThinking}, sawStrippedEcho=${sawStrippedEcho}, releasedMarkupChars=${releasedMarkupChars}, stalledTail=${stalledTail}, visibleTextChars=${visibleTextChars}, answerChars=${answerChars}, finishReason=${reason}`);
                return false;
            }
            // #4913: name the signal that qualified the attempt. The
            // accumulators now measure this attempt only (reset below when the
            // retry takes over), so "again" is measured, not inherited.
            log?.(`[plugin] degenerate terminal turn again after ${degenerateRetries} continuation nudge(s); emitting an in-band error (#870): sawThinking=${sawThinking}, sawStrippedEcho=${sawStrippedEcho}, releasedMarkupChars=${releasedMarkupChars}, stalledTail=${stalledTail}, visibleTextChars=${visibleTextChars}, answerChars=${answerChars}, finishReason=${reason}`);
            // #5958: the terminal shape follows the configured streamErrorShape
            // (default protocol → a native error frame the host records as a
            // failure) instead of the old hard-wired completed-turn shape, which
            // let hosts like DSH book an unfinished turn as stop/completed.
            // streamErrorShape:"completion" restores the #870 legacy shape for
            // hosts that need the error text inside a well-formed turn (#2689).
            // #2689: hand the emitter the client-known stream state — the error
            // block opens at the next free index (blocksForwarded), and no
            // message_start is synthesized when the first attempt already sent one.
            emitStreamError(res, protocol, degenerateRetries === 1
                ? "the turn degenerated again after the continuation nudge"
                : `the turn degenerated again after ${degenerateRetries} continuation nudges`,
                undefined, streamErrorShape, { blockIndex: blocksForwarded, messageStarted: sawMessageStart });
            return true;
        }
        degenerateRetries += 1;
        const attemptNote = maxDegenerateRetries > 1 ? ` (attempt ${degenerateRetries}/${maxDegenerateRetries})` : " once";
        log?.(announceTail
            ? `[plugin] terminal turn is a bare announcement (ends mid-promise, no tool call); retrying${attemptNote} with a continuation nudge (#3905)`
            : draftTail
              ? `[plugin] terminal turn ends with a compression-draft closing tag and no tool call; retrying${attemptNote} with a continuation nudge (#2303)`
              : `[plugin] degenerate terminal turn (no usable output); retrying${attemptNote} with a continuation nudge (#732/#821)`);
        let next: ReadableStream<Uint8Array> | null = null;
        try {
            next = await refetch();
        } catch (e) {
            log?.(`[plugin] degenerate-terminal retry failed (${e instanceof Error ? e.message : String(e)}); passing the empty turn through`);
            return false;
        }
        if (!next) return false;
        // The turn is NOT over: the retry stream carries its own terminal, and a
        // cut in it must still raise the truncation signal (#721).
        sawTerminal = false;
        finalFinishReason = undefined;
        // #2769: the first attempt's termination marker must not ride this
        // attempt's synthetic tail chunks — google's syntheticTail repeats
        // lastChunkMeta.finishReason by design, so a mid-retry flush would
        // otherwise hand the client a chunk carrying the stale reason.
        delete lastChunkMeta["finishReason"];
        // #4913: per-attempt observability accumulators belong to the attempt
        // they were set on. Without this reset the retry pass inherits the
        // first attempt's signals (its thinking, its stripped echo, its
        // released markup), so "degenerated again" reports the FIRST
        // attempt's activity and the bare gate above false-qualifies a retry
        // the model left bare. proseAcc deliberately keeps all attempts: the
        // #361 tool-call-XML warn and the #3456 phantom-attachment scan are
        // per-request by design; diag*/blocksForwarded/seenToolCalls are
        // stream-level and stay untouched.
        sawThinking = false;
        sawStrippedEcho = false;
        sawToolUse = false;
        visibleTextChars = 0;
        answerProse = "";
        releasedMarkupChars = 0;
        retryIndexOffset = blocksForwarded;
        inRetry = true;
        // The first attempt's held filter state belongs to text the client never
        // saw (an emptying tag echo): the retry's content is filtered from
        // scratch, so a partial tag there cannot swallow its opening characters.
        streams.clear();
        // The first attempt is terminal and its body is drained; close the
        // reader we are abandoning rather than leaving the socket held.
        try {
            await reader.cancel();
        } catch {
            /* already closed */
        }
        reader = next.getReader();
        decoder = new TextDecoder("utf-8");
        buf = "";
        return true;
    };
    /** #2171: one-shot re-issue when the upstream stream dies having delivered
     *  NOTHING client-visible (only SSE keep-alive comments, which are
     *  protocol-invisible). The observed relay failure accepts the request,
     *  returns 200 + event-stream headers, never emits a single data frame,
     *  and is cut ~180s later by its no-first-byte timeout; a manual re-send
     *  of the identical request always heals with a warm prefix cache, and the
     *  hung attempt never produced a usage frame, so the retry is
     *  unambiguously safe: no duplication risk (nothing was delivered), no
     *  side effects (stateless completion), zero billing for the dead attempt.
     *  #7666: keeps its OWN one-shot re-issue budget (truncationRetried),
     *  independent of the degenerate-terminal retry budget — a turn may spend
     *  one of each. Anything parsed, held, or written keeps the #721 in-band
     *  error (partial content must not be regenerated). */
    const retryZeroByteCut = async (): Promise<boolean> => {
        if (refetch === undefined) return false;
        if (truncationRetried) return false;
        // Zero-visible predicate: no framing opened, no content block started,
        // no prose accumulated or held by the tag filter, no unparseable frame
        // forwarded verbatim, no partial SSE event left in the buffer.
        if (sawThinking || sawToolUse || blocksForwarded > 0 || visibleTextChars > 0 ||
            proseAcc.length > 0 || streams.size > 0 || forwardedAny || buf.length > 0) return false;
        if (res.destroyed || res.writableEnded) return false;
        let next: ReadableStream<Uint8Array> | null = null;
        try {
            next = await refetch();
        } catch (e) {
            log?.(`[plugin] zero-byte cut retry failed (${e instanceof Error ? e.message : String(e)}); falling through to the truncation signal (#2171)`);
            return false;
        }
        if (!next) return false;
        truncationRetried = true;
        log?.("[plugin] upstream stream cut after headers with zero visible output; re-issuing the request once (#2171)");
        sawTerminal = false;
        finalFinishReason = undefined;
        streams.clear();
        try {
            await reader.cancel();
        } catch {
            /* already closed */
        }
        reader = next.getReader();
        decoder = new TextDecoder("utf-8");
        buf = "";
        return true;
    };
    /** #5951: one-shot re-issue for a cut that landed after reasoning and nothing
     *  else. The client holds a thinking fragment - not an answer and not a tool
     *  call - so the turn is unusable as delivered, and the only two outcomes are
     *  a replay or a dead turn. Replaying duplicates that fragment in the client
     *  transcript, which is the cheaper failure. An answer, a tool call, a partial
     *  argument stream, released markup or a stripped echo still keep the #721
     *  in-band error: regenerating real output would corrupt the turn.
     *  #7666: own one-shot budget (truncationRetried), independent of the
     *  degenerate-terminal retry budget, like retryZeroByteCut. Reuses the
     *  mid-turn framing so the retry's blocks land after the ones the client
     *  already saw. A dangling partial SSE event
     *  left in `buf` is dropped rather than refusing the replay: those bytes were
     *  never written to the client, and the abandoned attempt's filter state goes
     *  with them. `blocksForwarded` keeps the anthropic wire out of this path -
     *  there a thinking block IS a forwarded block, and its index and signature
     *  accounting belong to the client. */
    const retryReasoningOnlyCut = async (cause?: unknown): Promise<boolean> => {
        if (refetch === undefined) return false;
        if (truncationRetried) return false;
        // Nothing at all reached the client: retryZeroByteCut owns that shape.
        if (!sawThinking) return false;
        // `proseAcc` is not consulted here: the fast path folds reasoning text into
        // it too, so the two content-only counters are what separate an answer from
        // a thinking fragment.
        if (sawToolUse || blocksForwarded > 0 || visibleTextChars > 0 || releasedMarkupChars > 0 ||
            sawStrippedEcho || answerProse.trim().length > 0) return false;
        // OpenAI reasoning identity filters are not pending answer content.
        for (const { field } of streams.values()) {
            if (protocol !== "openai" || (field !== "reasoning_content" && field !== "reasoning")) return false;
        }
        if (res.destroyed || res.writableEnded) return false;
        let next: ReadableStream<Uint8Array> | null = null;
        try {
            next = await refetch();
        } catch (e) {
            log?.(`[plugin] reasoning-only cut retry failed (${e instanceof Error ? e.message : String(e)}); falling through to the truncation signal (#5951)`);
            return false;
        }
        if (!next) return false;
        truncationRetried = true;
        log?.(`[plugin] upstream stream ${cause === undefined ? "closed" : "failed"} after reasoning-only output; re-issuing the request once (#5951)`);
        sawTerminal = false;
        finalFinishReason = undefined;
        // The first attempt's termination marker must not ride this attempt's
        // synthetic tail chunks (same reason as retryEmptyTurn, #2769).
        delete lastChunkMeta["finishReason"];
        retryIndexOffset = blocksForwarded;
        inRetry = true;
        streams.clear();
        try {
            await reader.cancel();
        } catch {
            /* already closed */
        }
        reader = next.getReader();
        decoder = new TextDecoder("utf-8");
        buf = "";
        return true;
    };
    // #2328 Q2/Q4: the diag snapshot riding every truncation emit below. Built
    // at emit time so the counters reflect the final (possibly retried)
    // attempt; `buf` is whatever partial SSE event the cut left dangling.
    const buildTruncationDiag = (cause: "eof" | "read-error", readError?: unknown): TruncationDiag => ({
        cause,
        classification: buf.length > 0 && tailLooksTerminal(buf, protocol) ? "terminal-bytes-unrecognized" : "no-terminal-seen",
        protocol,
        events: diagEvents,
        unparseableForwarded: diagUnparseable,
        bytes: diagBytes,
        lastEventTypes: [...diagLastTypes],
        eofBufferBytes: buf.length,
        ...(buf.length > 0 ? { eofBufferHead: buf.slice(0, 80).replace(/[\r\n]+/g, "\\n") } : {}),
        ...(finalFinishReason !== undefined ? { finishReason: finalFinishReason } : {}),
        visibleChars: visibleTextChars,
        sawStrippedEcho,
        // #5951: the read error itself, so a cut that was not replayed names its
        // cause instead of only its classification.
        ...(cause === "read-error" && readError !== undefined ? { readError: describeReadError(readError) } : {}),
        ...(cause === "read-error" && readError !== undefined ? { readErrorCause: describeReadErrorCause(readError) } : {}),
        retryZeroByteCutSpent: truncationRetried,
        retryDegenerateSpent: degenerateRetries > 0,
        // #5951: the replay predicate's inputs, so a refused cut names the clause
        // that refused it instead of only the read error.
        replay: {
            replayAvailable: refetch !== undefined,
            sawThinking,
            sawToolUse,
            blocksForwarded,
            openStreams: streams.size,
            forwardedAny,
            releasedMarkupChars,
            proseChars: proseAcc.length,
            answerProseChars: answerProse.trim().length,
        },
        ...(upstreamMeta?.status !== undefined ? { upstreamStatus: upstreamMeta.status } : {}),
        ...(upstreamMeta?.contentType !== undefined ? { upstreamContentType: upstreamMeta.contentType } : {}),
        ...(safeDiagnosticId(upstreamMeta?.requestId) ? { upstreamRequestId: safeDiagnosticId(upstreamMeta?.requestId) } : {}),
        ...(safeDiagnosticId(upstreamMeta?.opencodeLogId) ? { upstreamLogId: safeDiagnosticId(upstreamMeta?.opencodeLogId) } : {}),
        ...(safeDiagnosticId(upstreamMeta?.cfRay) ? { upstreamCfRay: safeDiagnosticId(upstreamMeta?.cfRay) } : {}),
    });
    /** While the retry stream feeds the client, the message the FIRST attempt
     *  opened is still open: nothing may re-open it. Returns true when the event
     *  was consumed. */
    const retryFraming = (ev: Record<string, unknown>): boolean => {
        if (!inRetry) return false;
        return ev["type"] === "message_start";
    };
    /** The retry's content blocks must land AFTER the ones the client already
     *  saw. The offset is applied to the serialized payload — a processor with
     *  nothing to strip forwards the original bytes, so rewriting only the parsed
     *  event would leave the client's own index untouched. */
    const offsetRetryIndices = (payload: string): string => {
        if (!inRetry || retryIndexOffset === 0) return payload;
        return payload
            .split("\n")
            .map((line) => {
                if (!line.startsWith("data:")) return line;
                const json = line.slice(5).trim();
                if (!json.startsWith("{")) return line;
                let o: Record<string, unknown>;
                try {
                    o = JSON.parse(json) as Record<string, unknown>;
                } catch {
                    return line;
                }
                if (typeof o["index"] !== "number" || !ANTHROPIC_BLOCK_EVENT.test(String(o["type"]))) return line;
                o["index"] = (o["index"] as number) + retryIndexOffset;
                return `data: ${JSON.stringify(o)}`;
            })
            .join("\n");
    };
    const flushTails = (): string => {
        let out = "";
        for (const s of streams.values()) {
            const tail = s.filter.flush();
            if (tail.length > 0) {
                const replyIndex = protocol === "anthropic" ? s.index + (inRetry ? retryIndexOffset : 0) : s.index;
                appendReply(s.field, replyIndex, tail);
                out += syntheticTail(s, tail);
                proseAcc += tail;
                if (s.field === "content" || s.field === "text") {
                    visibleTextChars += tail.length;
                    // #1760: a released tail is preserved content unless its bytes
                    // are orphan markup — counting held CJK prose as residue made
                    // every single-line non-ASCII answer read as degenerate.
                    if (isOrphanMarkupText(tail)) releasedMarkupChars += tail.length;
                    else answerProse += tail;
                }
            }
        }
        return out;
    };
    // #1546: resolve ONE (field, index) stream's held tail without touching the
    // others. A terminal frame folds its own fields' tails into their deltas so
    // the finish marker lands after every byte of that field — flushing them as
    // separate synthetic chunks ahead of the frame would reorder a tail that was
    // held from THIS frame's own text (e.g. "hello <a" → "<a" before "hello ").
    const flushFieldTail = (field: string, index: number): string => {
        const s = streams.get(`${field}:${index}`);
        return s ? s.filter.flush() : "";
    };
    let firstReplyTextSeen = false;
    let replySaved = false;
    const saveReply = () => {
        if (replySaved || sawReplyError) return;
        replySaved = true;
        reply?.save();
    };
    // #9036 follow-up: the wire anchor frame, per protocol. Emitted exactly
    // once per turn (the wasSaved gate at the terminal write). #9470: the
    // anchor rides the REASONING channel on every wire — a text block renders
    // as a separate visible entry that interleaves with the tool calls and
    // breaks the host's auto-fold/grouping; the reasoning channel renders
    // folded. Anthropic gets a well-formed NEW unsigned thinking block at the
    // next free index (blocksForwarded) — a bare delta at index 0 would land
    // on an already-closed tool_use/text block and be dropped by strict hosts
    // (mirrors adapter-anthropic emitReasoning). openai rides a single
    // reasoning_content delta; google a single thought part (no
    // thoughtSignature — bili's own artifact, never signed). google omits
    // finishReason — only the genuine held-tail flush re-stamps it (#9051
    // review).
    const anchorFrame = (anchorTag: string): string => {
        if (protocol === "anthropic") {
            const idx = blocksForwarded;
            return `event: content_block_start\n` +
                `data: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "thinking", thinking: "" } })}\n\n` +
                `event: content_block_delta\n` +
                `data: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "thinking_delta", thinking: anchorTag } })}\n\n` +
                `event: content_block_stop\n` +
                `data: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`;
        }
        if (protocol === "google") {
            const candidate = { index: 0, content: { role: "model", parts: [{ text: anchorTag, thought: true }] } };
            const frame = typeof lastChunkMeta["modelVersion"] === "string" ? { modelVersion: lastChunkMeta["modelVersion"], candidates: [candidate] } : { candidates: [candidate] };
            return `data: ${JSON.stringify(frame)}\n\n`;
        }
        return `data: ${JSON.stringify({ ...lastChunkMeta, object: "chat.completion.chunk", choices: [{ index: 0, delta: { reasoning_content: anchorTag } }] })}\n\n`;
    };
    const write = (s: string, terminal = false) => {
        if (reply && !firstReplyTextSeen) {
            s = mapReplyEvents(s, (ev) => {
                if (firstReplyTextSeen) return false;
                const slot = chatCitationSlot(ev, protocol);
                if (!slot) return false;
                firstReplyTextSeen = true;
                const [carrier, field] = slot;
                // A signed Gemini answer part is opaque. Do not move its
                // row's citation onto a later, unrelated part.
                if (protocol === "google" && carrier.thoughtSignature) return false;
                const tag = reply.mintEarly();
                if (!tag) return false;
                carrier[field] = tag + String(carrier[field]);
                return true;
            });
        }
        // A host can start its next turn as soon as it reads the terminal
        // event. Finalize the ledger before writing that event, after tails
        // have been captured and any first-text citation minted.
        if (terminal) {
            // #9036: emit the wire anchor exactly once per turn, on the write
            // that books the reply. openai fires write(terminal=true) twice
            // (the finish_reason chunk + the [DONE] event); without this gate
            // the [DONE] write re-emits the anchor, the client's resend body
            // carries it twice, and the buffered probe rejects sameRid!==1 ->
            // silent prefix loss (the #8994 rule-0 failure). The anchor rides
            // its own frame just BEFORE the terminal event, so the client's
            // incremental cut forks at the ledger's real last row whatever the
            // reply's content type — a tool-call-ending reply carries no res
            // tag, and the anchor is the only cut point. This plugin-stream
            // pipe was the emission site #9041 missed, so dsh/opencode/pi/omp
            // streaming all cut stale.
            const wasSaved = replySaved;
            saveReply();
            const anchorTag = reply?.anchorTag() ?? null;
            if (anchorTag !== null && !wasSaved) {
                s = anchorFrame(anchorTag) + s;
            }
        }
        if (res.destroyed || res.writableEnded) return;
        forwardedAny = true;
        if (!res.write(Buffer.from(s, "utf8"))) {
            return awaitDrain(res);
        }
    };
    // #411: an aborted read (client cancel / upstream cut) must still land the
    // usage sniffed so far — anthropic message_start reports input_tokens
    // before any prose, and dropping it froze lastInputTokens at the previous
    // turn's value, corrupting every later nudge decision.
    const settleUsage = () => {
        if (!session) return;
        if (acc.inputTokens !== undefined || acc.outputTokens !== undefined || acc.cachedTokens !== undefined || acc.creationTokens !== undefined) {
            applyUsageSample(session, acc, protocol, upstreamOrigin);
            markDirty(session);
        }
        // #1595: clean completion but no input usage sample — name it (the
        // cut-stream paths below have sawTerminal=false, so they stay
        // distinguishable from transport failures).
        if (sawTerminal && acc.inputTokens === undefined) {
            diagnoseSuccessWithoutUsage(session, `plugin-passthrough-${protocol}`);
            releaseNudgeHold(session);
        }
    };
    // #498: whether a terminal event ([DONE] / message_stop) was seen. A
    // stream that ends without one was cut mid-flight.
    let sawTerminal = false;
    const maybeWarnDegenerate = () => {
        if (!sawTerminal || res.destroyed || res.writableEnded) return;
        let inputChars = 0;
        let dropCount = 0;
        let dropped = false;
        for (const s of streams.values()) {
            const st = s.filter.stats();
            inputChars += st.inputChars;
            dropCount += st.dropCount;
            dropped = dropped || st.dropped;
        }
        const msg = degenerateTurnWarning({
            reason: finalFinishReason,
            terminalReason: protocol === "anthropic" ? "end_turn" : protocol === "google" ? "STOP" : "stop",
            toolCalls: sawToolUse ? 1 : 0,
            text: { inputChars, outputChars: visibleTextChars, dropped, dropCount },
            sawThinking,
            wire: `plugin-passthrough-${protocol}`,
        });
        // #9413: a zero-output terminal turn = the model never got the
        // chance to act on the injected nudge — stamp it so the next
        // self-heal evaluation holds the idle streak instead of booking an
        // "ignored nudge" (the streak keeps its count, it just earns no
        // credit). A healthy terminal clears the mark (covers the
        // retry-succeeded shape).
        if (msg) {
            if (session) noteZeroOutputTurn(session);
            loggerLog("warn", `${who}${msg}`);
        } else if (session) {
            clearZeroOutputTurn(session);
        }
    };
    // #1368: parity with the proxy pipe's #361 detector (src/server.ts) — model
    // prose carrying tool-call-shaped XML (a call drafted as literal text) is
    // logged once per request for attribution. Warn only: stripping is
    // forbidden, a shape-based match cannot tell an echo from legitimate prose
    // discussing such markup (#295/#361). Off the per-frame hot path by design.
    const maybeWarnProtocolFragment = () => {
        if (proseAcc.length === 0 || !containsToolCallXmlFragment(proseAcc)) return;
        loggerLog("warn", `${who}[tag-echo] detected: plugin passthrough response text contains tool-call XML fragment (possible tag echo; left untouched)`);
    };
    // #3456: message-shaped fabrication detector — proseAcc carries the
    // identity-filtered reasoning channel verbatim, and observation leaves the
    // #1960/KDD#10 byte contract untouched (see src/phantom-attachment.ts).
    const maybeWarnPhantomAttachments = () => {
        if (proseAcc.length === 0 || !session) return;
        scanModelOutputForPhantomAttachments(session.id, proseAcc);
    };
    // #1501 option C: once-per-response visibility into nameless tool calls on
    // this verbatim lane (#1484 class). Bytes stay untouched (#1039); the warn
    // exists so the observed rate settles the drop-vs-keep policy without
    // touching fidelity — light, not surgery (BLIND TUNNEL WARNING pattern #897).
    const maybeWarnNamelessToolCalls = () => {
        const nameless = [...seenToolCalls.values()].filter((tc) => tc.name.length === 0);
        if (nameless.length === 0) return;
        const parts = nameless.map((tc) => `${tc.label}${tc.id ? ` id=${tc.id}` : ""} argsLen=${tc.argsLen} frags=${tc.frags}`).join(" | ");
        loggerLog("warn", `${who}[plugin] nameless tool call(s) forwarded verbatim (${protocol}, ${nameless.length}): ${parts} (#1501 observe-only)`);
    };
    // #2405(c): per-response strip total. The one-shot detail line above only
    // proves stripping happened at least once; this makes the full count
    // observable for coverage acceptance without logging every event. n==1 is
    // already fully described by its detail line, so stay silent there. The
    // guard mirrors the adapter twins: the terminal sequence and the catch
    // path both call this, so a throw between the two must not double-log.
    let stripSummarized = false;
    const maybeSummarizeStrips = () => {
        if (stripSummarized) return;
        stripSummarized = true;
        let total = 0;
        for (const s of streams.values()) total += s.filter.stats().dropCount;
        if (total > 1) loggerLog("warn", `${who}[tag-echo] stripped ${total} occurrence(s) total in this response`);
    };
    const pushField = (field: string, index: number, text: string): [string, boolean] => {
        const s = filterFor(field, index);
        const clean = s.filter.push(text);
        if (clean.length > 0) proseAcc += clean;
        return [clean, clean !== text];
    };
    const processOpenai = (ev: Record<string, unknown>, rawEvent: string): string => {
        if (typeof ev["id"] === "string" || typeof ev["model"] === "string") {
            lastChunkMeta = { id: ev["id"], created: ev["created"], model: ev["model"] };
        }
        const choices = ev["choices"];
        if (!Array.isArray(choices)) {
            // #2190: no-choices frames bypass the state machine — audit them.
            // No tool_calls exclusion needed: arguments live under choices.
            auditRawForward(rawEvent);
            return anyPending() ? flushTails() + rawEvent + "\n\n" : rawEvent + "\n\n";
        }
        let rebuilt: Record<string, unknown> | null = null;
        let droppedText = false;
        let keptText = false;
        let hadText = false;
        // #1546: a frame carrying a non-null finish_reason is terminal — its held
        // tails must be drained before it reaches the client, never after.
        let isTerminal = false;
        for (let ci = 0; ci < choices.length; ci++) {
            const ch = choices[ci] as Record<string, unknown> | null;
            // #2405: an EMPTY finish_reason is not terminal — relays exist that stamp
            // finish_reason:"" on every chunk; treating it as terminal folds the held
            // render-tag tail on each event, releasing fragments before they can be
            // recognized and silently disabling stripping.
            if (ch && typeof ch["finish_reason"] === "string" && ch["finish_reason"] !== "") {
                if ((ch.index ?? ci) === 0) finalFinishReason = ch["finish_reason"];
                isTerminal = true;
            }
            const d = ch?.["delta"];
            if (!d || typeof d !== "object") continue;
            const dd = d as Record<string, unknown>;
            // Some OpenAI-compatible upstreams (sglang) emit explicit nulls for
            // every delta field ("tool_calls": null on plain text deltas). A null
            // is not a tool call: treating it as one poisoned sawToolUse and made
            // retryEmptyTurn (#732/#821) silently skip degenerate empty stops
            // (thinking + stripped render tag + EOS) — the host saw the turn end
            // cleanly with no visible output. Compare with != null so only real
            // tool_calls presence counts.
            if (dd["tool_calls"] != null) {
                sawToolUse = true;
                // #1501 observe-only: accumulate fragments per tool-call index;
                // the stream-end settle warns when a name never arrives (#1484).
                if (Array.isArray(dd["tool_calls"])) {
                    for (let ti = 0; ti < dd["tool_calls"].length; ti++) {
                        const tcf = dd["tool_calls"][ti];
                        if (!tcf || typeof tcf !== "object") continue;
                        const t = tcf as Record<string, unknown>;
                        const tIdx = typeof t["index"] === "number" ? t["index"] : ti;
                        const key = `${ci}:${tIdx}`;
                        const firstToolFragment = !seenToolCalls.has(key);
                        const accTc = seenToolCalls.get(key) ?? { label: `idx=${tIdx}`, id: "", name: "", argsLen: 0, frags: 0, args: "" };
                        if (ci === 0 && firstToolFragment) setReplyTool(key, "", "", "", true);
                        if (typeof t["id"] === "string" && t["id"]) accTc.id = t["id"];
                        const fn = t["function"];
                        if (fn && typeof fn === "object") {
                            const f = fn as Record<string, unknown>;
                            if (typeof f["name"] === "string") accTc.name += f["name"];
                            if (typeof f["arguments"] === "string") {
                                accTc.argsLen += f["arguments"].length;
                                accTc.args += f["arguments"];
                            }
                        }
                        accTc.frags++;
                        seenToolCalls.set(key, accTc);
                        if (ci === 0) setReplyTool(key, accTc.name, accTc.id, accTc.args);
                    }
                }
            }
            // #1039 invariant: tool_calls fragments in this delta are user
            // intent and pass through untouched — only the text fields below
            // are ever stripped (see tag-echo-filter.ts header).
            for (const field of ["content", "reasoning_content", "reasoning"]) {
                const v = dd[field];
                if (typeof v !== "string") continue;
                // #1546: an empty-string field carries no text — treating it as
                // text blocked the no-text flush path and let a terminal frame
                // leap ahead of a held tail.
                if (v.length > 0) hadText = true;
                if (field !== "content" && v.length > 0) sawThinking = true;
                // An absorb-instructed request may carry a whole-field
                // tool-call emission: route it to the filter so the
                // whole-field decision runs (m00885). Degenerate-close
                // residue (#2190) rides the same routing.
                if (!mayStartRenderTag(v) && !mayStartMarkerLine(v) && !mayStartBiliInternal(v) && !mayStartDegenerateRenderTag(v) && !(absorbInstructed === true && mayStartToolCallEmission(v)) && !anyPending()) {
                    if (v.length > 0) {
                        keptText = true;
                        appendReply(field, typeof ch?.["index"] === "number" ? ch["index"] as number : ci, v);
                        proseAcc += v;
                        // #2190: residue audit — bytes that bypassed the state
                        // machine must be observable, not silent.
                        if (containsEchoResidue(v)) loggerLog("warn", `[tag-echo] fast path forwarded echo-residue-shaped bytes (#2190): ${v.slice(0, 80).replace(/\n/g, " ")}`);
                    }
                    if (field === "content") {
                        visibleTextChars += v.length;
                        answerProse += v;
                    }
                    continue;
                }
                const index = typeof ch?.["index"] === "number" ? ch["index"] : ci;
                const [released, pushedChanged] = pushField(field, index, v);
                let clean = released;
                let changed = pushedChanged;
                if (isTerminal) {
                    // Fold this field's held tail into its own delta so the finish
                    // marker lands after every byte of the field (#1546).
                    const tail = flushFieldTail(field, index);
                    if (tail.length > 0) {
                        clean = released + tail;
                        changed = true;
                        proseAcc += tail;
                    }
                }
                appendReply(field, typeof ch?.["index"] === "number" ? ch["index"] as number : ci, clean);
                if (clean.length === 0) droppedText = true;
                else {
                    keptText = true;
                    if (field === "content") {
                        visibleTextChars += clean.length;
                        // What a dropped tag leaves behind is its own interior: the
                        // host finds no tool call in it and stalls the turn. Decide
                        // by branch, not by subtracting from the string end: the flag
                        // can be set by a SIBLING stream of the same frame, and a
                        // folded tail appended after the released prefix made the old
                        // slice chop real tail prose while keeping the markup (#2769).
                        if (droppedTagInFrame) {
                            releasedMarkupChars += released.length;
                            droppedTagInFrame = false;
                        } else {
                            // The released prefix is ordinary prose; the answer gate
                            // (#2756) counts it, so a turn that delivered real text is
                            // never mistaken for a degenerate one.
                            answerProse += released;
                        }
                        // #1760: the folded tail is residue only when its bytes are
                        // orphan markup (e.g. an unclosed-tag interior); a plain-
                        // prose tail is preserved content (#1546's unconditional
                        // count misfired on single-line non-ASCII answers).
                        const tailLen = clean.length - released.length;
                        if (tailLen > 0 && isOrphanMarkupText(clean.slice(released.length))) releasedMarkupChars += tailLen;
                        else if (tailLen > 0) answerProse += clean.slice(released.length);
                    }
                }
                if (changed) {
                    if (!rebuilt) {
                        rebuilt = { ...ev, choices: choices.map((c) => ({ ...(c as Record<string, unknown>), delta: { ...((c as Record<string, unknown>)["delta"] as Record<string, unknown>) } })) };
                    }
                    (rebuilt["choices"] as Record<string, unknown>[])[ci]["delta"] = { ...((rebuilt["choices"] as Record<string, unknown>[])[ci]["delta"] as Record<string, unknown>), [field]: clean };
                }
            }
        }
        // #1546: a terminal frame must reach the client only after every held
        // tail is drained. Tails of fields THIS frame carried were folded into
        // their deltas above; drain whatever remains (other fields/choices) as
        // synthetic chunks ahead of the frame so nothing lands after finish.
        const drain = isTerminal && anyPending() ? flushTails() : "";
        if (rebuilt) {
            // Delta carried no visible text after stripping: drop the whole
            // chunk instead of forwarding an empty content delta. Only when
            // EVERY managed text field emptied out — a sibling field with real
            // content must survive (#463).
            if (droppedText && !keptText && !hadTextOtherThanTextFields(rebuilt["choices"])) {
                return "";
            }
            return drain + rebuildEvent(rawEvent, rebuilt);
        }
        // #2190: these exits forward frames whose text lived outside the
        // managed fields — audit them (argument frames excluded: #1039).
        if (!openaiFrameHasToolCalls(choices)) auditRawForward(rawEvent);
        if (drain.length > 0) return drain + rawEvent + "\n\n";
        // A non-terminal frame with no text, no tool call and no other delta key
        // (MTPLX interleaves `delta:{}` progress frames mid-stream) carries nothing
        // a held tail must precede. Draining on it split a render tag at the frame
        // and leaked the tail as prose (#5192 shape) — same disease as #2405.
        if (!hadText && anyPending() && hadTextOtherThanTextFields(choices)) return flushTails() + rawEvent + "\n\n";
        return rawEvent + "\n\n";
    };
    const processAnthropic = (ev: Record<string, unknown>, rawEvent: string): string => {
        if (ev["type"] === "content_block_start") {
            const cb = ev["content_block"] as Record<string, unknown> | undefined;
            const bt = cb && typeof cb === "object" ? cb["type"] : undefined;
            if (bt === "tool_use") {
                sawToolUse = true;
                // The start block carries the full name, so absence is final (#1501).
                const blockIndex = typeof ev["index"] === "number" ? ev["index"] : 0;
                const tcId = cb && typeof cb["id"] === "string" ? cb["id"] : "";
                const tcName = cb && typeof cb["name"] === "string" ? cb["name"] : "";
                seenToolCalls.set(`block:${blockIndex}`, {
                    label: `block=${blockIndex}`,
                    id: tcId,
                    name: tcName,
                    argsLen: 0,
                    frags: 1,
                    args: "",
                });
                setReplyTool(`block:${blockIndex}`, tcName, tcId, JSON.stringify(cb?.["input"] ?? {}), true);
                if (tcName === COMPRESS_TOOL_NAME) heldCompressBlocks.set(blockIndex, { id: tcId, frags: 0, json: "" });
            } else if (bt === "thinking" || bt === "redacted_thinking") sawThinking = true;
            const field = bt === "thinking" ? "thinking" : bt === "text" ? "text" : undefined;
            const drain = anyPending() ? flushTails() : "";
            // A compatible provider may start a text block with nonempty
            // prose. Filter it with the same state as its following deltas.
            if (bt === "text" && typeof cb?.text === "string" && cb.text) {
                const index = typeof ev.index === "number" ? ev.index : 0;
                const [clean, changed] = pushField("text", index, cb.text);
                appendReply("text", index, clean);
                visibleTextChars += clean.length;
                answerProse += clean;
                return drain + (changed ? rebuildEvent(rawEvent, { ...ev, content_block: { ...cb, text: clean } }) : rawEvent + "\n\n");
            }
            if (field && typeof cb?.[field] === "string") {
                appendReply(field, typeof ev["index"] === "number" ? ev["index"] : 0, cb[field]);
            }
            // #2248: raw exit for non-prose starts.
            auditRawForward(rawEvent);
            return drain + rawEvent + "\n\n";
        }
        if (ev["type"] === "content_block_stop") {
            const stopIndex = typeof ev["index"] === "number" ? ev["index"] : 0;
            const held = heldCompressBlocks.get(stopIndex);
            if (held) {
                heldCompressBlocks.delete(stopIndex);
                const salvage = salvageCompressArgs(held.json, held.id || `block=${stopIndex}`);
                loggerLog(salvage.action === "verbatim" ? "debug" : "warn", `[plugin] compress tool args ${salvage.action}: ${held.json.length} char(s), ${held.frags} fragment(s), ${salvage.ranges} range(s)${salvage.kind ? `, kind=${salvage.kind}` : ""} (#2580)`);
                setReplyTool(`block:${stopIndex}`, COMPRESS_TOOL_NAME, held.id, salvage.out);
                return compressDeltaFrame(stopIndex, salvage.out) + rawEvent + "\n\n";
            }
        }
        if (ev["type"] !== "content_block_delta") {
            if ((ev["type"] === "message_delta" || ev["type"] === "message_stop") && heldCompressBlocks.size > 0) {
                // #1546 parity: drain any held prose tails ahead of the terminal frame.
                let pre = anyPending() ? flushTails() : "";
                for (const [idx, held] of [...heldCompressBlocks.entries()]) {
                    heldCompressBlocks.delete(idx);
                    const salvage = salvageCompressArgs(held.json, held.id || `block=${idx}`);
                    loggerLog("warn", `[plugin] compress tool args flushed at terminal without content_block_stop (${salvage.action}, ${held.json.length} char(s)) (#2580)`);
                    setReplyTool(`block:${idx}`, COMPRESS_TOOL_NAME, held.id, salvage.out);
                    pre += compressDeltaFrame(idx, salvage.out);
                }
                return pre + rawEvent + "\n\n";
            }
            // #2248: raw exit — non-delta events never enter the filter.
            auditRawForward(rawEvent);
            return anyPending() ? flushTails() + rawEvent + "\n\n" : rawEvent + "\n\n";
        }
        const d = ev["delta"] as Record<string, unknown> | undefined;
        const index = typeof ev["index"] === "number" ? ev["index"] : 0;
        // input_json_delta (tool-call arguments) is deliberately unmanaged:
        // #1039 — argument bytes are user intent, forwarded verbatim. The
        // compress block is the sanctioned exception (#2580/#1518 stage 2):
        // fragments are held until block-end so invalid JSON can be salvaged
        // before the host's strict parse aborts the turn.
        if (d?.["type"] === "input_json_delta") {
            const accTc = seenToolCalls.get(`block:${index}`);
            if (accTc && typeof d["partial_json"] === "string") {
                accTc.argsLen += d["partial_json"].length;
                accTc.args += d["partial_json"];
                setReplyTool(`block:${index}`, accTc.name, accTc.id, accTc.args);
            }
            const held = heldCompressBlocks.get(index);
            if (held && typeof d["partial_json"] === "string") {
                held.json += d["partial_json"];
                held.frags += 1;
                return "";
            }
        }
        const field = d?.["type"] === "thinking_delta" ? "thinking" : d?.["type"] === "text_delta" ? "text" : null;
        if (field === null || typeof d?.[field] !== "string") {
            // #2248: raw exit — unmanaged delta types never enter the filter.
            // input_json_delta excluded: tool-call arguments are user intent (#1039).
            if (d?.["type"] !== "input_json_delta") auditRawForward(rawEvent);
            return rawEvent + "\n\n";
        }
        const raw = d[field] as string;
        if (field === "thinking" && raw.length > 0) sawThinking = true;
        // Whole-field tool-call emission on an absorb-instructed request
        // (m00885): the filter's field-start hold decides on the complete
        // field, so the fast path must not pre-empt it.
        if (!mayStartRenderTag(raw) && !mayStartMarkerLine(raw) && !mayStartBiliInternal(raw) && !mayStartDegenerateRenderTag(raw) && !(absorbInstructed === true && mayStartToolCallEmission(raw)) && !anyPending()) {
            if (raw.length > 0) {
                appendReply(field, index, raw);
                proseAcc += raw;
                // #2190: residue audit — see the twin above.
                if (containsEchoResidue(raw)) loggerLog("warn", `[tag-echo] fast path forwarded echo-residue-shaped bytes (#2190): ${raw.slice(0, 80).replace(/\n/g, " ")}`);
            }
            if (field === "text" && raw.length > 0) {
                visibleTextChars += raw.length;
                answerProse += raw;
            }
            return rawEvent + "\n\n";
        }
        const [clean, changed] = pushField(field, index, raw);
        appendReply(field, index, clean);
        if (!changed) {
            if (field === "text" && raw.length > 0) {
                visibleTextChars += raw.length;
                answerProse += raw;
            }
            return rawEvent + "\n\n";
        }
        if (field === "text" && clean.length > 0) {
            visibleTextChars += clean.length;
            if (droppedTagInFrame) {
                // The whole clean slice is the dropped tag's own interior (#2756:
                // markup, not an answer).
                releasedMarkupChars += clean.length;
                droppedTagInFrame = false;
            } else {
                answerProse += clean;
            }
        }
        if (clean.length === 0 && Object.keys(d ?? {}).length <= 2) return "";
        return rebuildEvent(rawEvent, { ...ev, delta: { ...d, [field]: clean } });
    };
    /** Tag-echo state machine for the Gemini wire: prose AND reasoning live in
     *  `candidates[*].content.parts[*].text` (a `thought:true` part is the
     *  thinking). Multi-candidate streams and frames interleaving thought/text
     *  parts are handled the way the OpenAI/Anthropic processors handle
     *  choices/content blocks — one filter keyed per (candidate index, field) —
     *  and a `finishReason` chunk is this wire's terminal event. */
    const processGoogle = (ev: Record<string, unknown>, rawEvent: string): string => {
        if (typeof ev["modelVersion"] === "string") lastChunkMeta = { ...lastChunkMeta, modelVersion: ev["modelVersion"] };
        // A top-level `error` object is Gemini's other terminal shape (HTTP-level
        // failures arrive mid-stream too): the client throws on it, so the turn
        // is over and must not also be reported as an upstream truncation.
        if (ev["error"] !== undefined) sawTerminal = true;
        const candidates = ev["candidates"];
        if (!Array.isArray(candidates)) {
            // #2248: raw exit — non-candidates frames never enter the filter.
            auditRawForward(rawEvent);
            return anyPending() ? flushTails() + rawEvent + "\n\n" : rawEvent + "\n\n";
        }
        let rebuilt: Record<string, unknown> | null = null;
        // #8751: replace a part's wire text at (ci, pi) — clones the frame's
        // candidates lazily so a fast-path part rides the same rebuild as the
        // slow path's.
        const setPartText = (ci: number, pi: number, text: string): void => {
            if (!rebuilt) {
                rebuilt = {
                    ...ev,
                    candidates: candidates.map((c) => {
                        if (!c || typeof c !== "object") return c;
                        const cand = { ...(c as Record<string, unknown>) };
                        const cont = cand["content"];
                        if (cont && typeof cont === "object" && Array.isArray((cont as Record<string, unknown>)["parts"])) {
                            const cc = cont as Record<string, unknown>;
                            cand["content"] = { ...cc, parts: (cc["parts"] as unknown[]).map((q) => (q && typeof q === "object" ? { ...(q as Record<string, unknown>) } : q)) };
                        }
                        return cand;
                    }),
                };
            }
            const rparts = (((rebuilt["candidates"] as Record<string, unknown>[])[ci]["content"] as Record<string, unknown>)["parts"] as Record<string, unknown>[]);
            rparts[pi] = { ...rparts[pi], text };
        };
        let droppedText = false;
        let keptText = false;
        let hadText = false;
        // #1546: a chunk carrying finishReason is terminal — its held tails must
        // be drained before it reaches the client, never after.
        let isTerminal = false;
        for (let ci = 0; ci < candidates.length; ci++) {
            const cand = candidates[ci] as Record<string, unknown> | null;
            if (!cand || typeof cand !== "object") continue;
            // #2405: same relay quirk on the Gemini wire — empty finishReason is not terminal.
            if (typeof cand["finishReason"] === "string" && cand["finishReason"] !== "") {
                // Gemini's terminal event IS this chunk — the client throws when
                // a stream ends without one, so `lastChunkMeta` carries it for
                // the synthetic tail (see syntheticTail).
                if ((cand.index ?? ci) === 0) {
                    finalFinishReason = cand["finishReason"] as string;
                    sawTerminal = true;
                    lastChunkMeta = { ...lastChunkMeta, finishReason: finalFinishReason };
                }
                isTerminal = true;
            }
            const content = cand["content"];
            if (!content || typeof content !== "object") continue;
            const parts = (content as Record<string, unknown>)["parts"];
            if (!Array.isArray(parts)) continue;
            const index = typeof cand["index"] === "number" ? cand["index"] : ci;
            for (let pi = 0; pi < parts.length; pi++) {
                const p = parts[pi] as Record<string, unknown> | null;
                if (!p || typeof p !== "object") continue;
                if (p["functionCall"] !== undefined) {
                    sawToolUse = true;
                    // Gemini delivers functionCall whole in one part, so a missing
                    // name is final here (#1501). Observe-only — bytes untouched.
                    const fcObj = p["functionCall"] && typeof p["functionCall"] === "object" ? p["functionCall"] as Record<string, unknown> : undefined;
                    const fcArgs = fcObj && fcObj["args"] !== null && typeof fcObj["args"] === "object" ? JSON.stringify(fcObj["args"]) : "";
                    seenToolCalls.set(`cand:${ci}/part:${pi}`, {
                        label: `candidate=${ci}/part=${pi}`,
                        id: "",
                        name: fcObj && typeof fcObj["name"] === "string" ? fcObj["name"] : "",
                        argsLen: fcArgs.length,
                        frags: 1,
                        args: fcArgs,
                    });
                    if (protocol !== "google" || ci === 0) {
                        setReplyTool(`google_${++replyTool}`, fcObj && typeof fcObj["name"] === "string" ? fcObj["name"] : "", typeof fcObj?.["id"] === "string" ? fcObj["id"] : "", fcArgs, true);
                    }
                }
                if (p["thought"] === true) sawThinking = true;
                const raw = p["text"];
                if (typeof raw !== "string") continue;
                // #1546: an empty-string part carries no text — see processOpenai.
                if (raw.length > 0) hadText = true;
                // A reasoning part streams through the same machine under its own
                // field, so an interleaved thought/text pair in one frame never
                // shares held-back state.
                const field = p["thought"] === true ? "thinking" : "text";
                const signed = typeof p["thoughtSignature"] === "string" && p["thoughtSignature"].length > 0;
                // Whole-field tool-call emission on an absorb-instructed
                // request (m00885) — see processOpenai. Degenerate-close
                // residue (#2190) rides the same routing.
                if (signed || (!mayStartRenderTag(raw) && !mayStartMarkerLine(raw) && !mayStartBiliInternal(raw) && !mayStartDegenerateRenderTag(raw) && !(absorbInstructed === true && mayStartToolCallEmission(raw)) && !anyPending())) {
                    if (raw.length > 0) {
                        keptText = true;
                        appendReply(field, index, raw);
                        proseAcc += raw;
                        // #2190: residue audit — see the twin above.
                        if (containsEchoResidue(raw)) loggerLog("warn", `[tag-echo] fast path forwarded echo-residue-shaped bytes (#2190): ${raw.slice(0, 80).replace(/\n/g, " ")}`);
                    }
                    if (field === "text") {
                        visibleTextChars += raw.length;
                        // #2756 review: every visibleTextChars site feeds the
                        // answer gate — this lane was missing from it.
                        answerProse += raw;
                    }
                    continue;
                }
                const [released, pushedChanged] = pushField(field, index, raw);
                let clean = released;
                let changed = pushedChanged;
                if (isTerminal) {
                    // Fold this part's held tail into its own text so the
                    // finishReason lands after every byte of the part (#1546).
                    const tail = flushFieldTail(field, index);
                    if (tail.length > 0) {
                        clean = released + tail;
                        changed = true;
                        proseAcc += tail;
                    }
                }
                appendReply(field, index, clean);
                if (clean.length === 0) droppedText = true;
                else {
                    keptText = true;
                    if (field === "text") {
                        visibleTextChars += clean.length;
                        // Parity with the openai/anthropic lanes (#2769): what a
                        // dropped tag leaves behind is its own interior — markup,
                        // not an answer — so it must not feed the answer gate once
                        // the gate reaches this wire.
                        if (droppedTagInFrame) {
                            releasedMarkupChars += released.length;
                            droppedTagInFrame = false;
                        } else {
                            // The released prefix is ordinary prose; the answer gate
                            // (#2756) counts it, so a turn that delivered real text is
                            // never mistaken for a degenerate one.
                            answerProse += released;
                        }
                        // #1760: residue only for markup-shaped tails, like the
                        // openai fold and flushTails.
                        const tailLen = clean.length - released.length;
                        if (tailLen > 0 && isOrphanMarkupText(clean.slice(released.length))) releasedMarkupChars += tailLen;
                        else if (tailLen > 0) answerProse += clean.slice(released.length);
                    }
                }
                if (changed) {
                    setPartText(ci, pi, clean);
                }
            }
        }
        // #1546: drain held tails ahead of the terminal (finishReason) chunk so
        // nothing lands after it — parts THIS chunk carried were folded above.
        const drain = isTerminal && anyPending() ? flushTails() : "";
        if (rebuilt) {
            // Text carried was entirely stripped away: drop the whole chunk
            // instead of forwarding an empty text part — but only when EVERY
            // managed part emptied out and the frame carries nothing else (a
            // finishReason / functionCall / usageMetadata sibling must survive,
            // the chat processor's #463 rule).
            if (droppedText && !keptText && !googleFrameHasNonText(rebuilt)) return "";
            return drain + rebuildEvent(rawEvent, rebuilt);
        }
        // #2248: raw exit — text outside managed parts never enters the filter.
        // Frames carrying non-text parts (functionCall/functionResponse, ...) hold
        // structured or user data (#1039) and are excluded from the audit.
        if (!googleFrameHasNonText(ev)) auditRawForward(rawEvent);
        if (drain.length > 0) return drain + rawEvent + "\n\n";
        // #5848 twin on the google lane: a frame carrying only empty parts has
        // nothing a held tail must precede, and draining on it split a render tag
        // so the remainder reached the host as prose (the #5192 shape).
        if (!hadText && anyPending() && googleFrameHasNonText(ev)) return flushTails() + rawEvent + "\n\n";
        return rawEvent + "\n\n";
    };
    try {
        let pendingFinal: string | null = null;
        for (;;) {
            // #5951: a cut arrives as a failed read as often as a clean EOF. The
            // same replay owns both, and anything the client can act on rethrows
            // into the #721 truncation signal below.
            let step: Awaited<ReturnType<(typeof reader)["read"]>>;
            try {
                step = await reader.read();
            } catch (e) {
                if (!hostOwnsTruncationRecovery && await retryReasoningOnlyCut(e)) continue;
                throw e;
            }
            const { done, value } = step;
            if (done) {
                // #2171: an EOF with nothing client-visible yet is safely
                // re-issuable — try the one-shot retry before giving up.
                if (!hostOwnsTruncationRecovery && !sawTerminal && !res.destroyed && !res.writableEnded && ((await retryZeroByteCut()) || (await retryReasoningOnlyCut()))) continue;
                // #2323: a CRLF/lone-CR whose final byte arrived last is held back
                // by the streaming normalizer; resolve it and re-drive the completed
                // event through the same path below before deciding truncation.
                const resolved = finalizeSseLineEndings(buf);
                if (resolved === buf) break;
                buf = "";
                pendingFinal = resolved;
            } else {
                if (value && value.length > 0) diagBytes += value.byteLength;
                pendingFinal = value && value.length > 0 ? decoder.decode(value, { stream: true }) : null;
            }
            if (pendingFinal !== null) {
                buf = normalizeSseLineEndings(buf + pendingFinal);
                let idx: number;
                while ((idx = buf.indexOf("\n\n")) !== -1) {
                    const rawEvent = buf.slice(0, idx);
                    buf = buf.slice(idx + 2);
                    const dataLines = rawEvent.split("\n").filter((l) => l.startsWith("data:"));
                    if (dataLines.length === 0) continue;
                    const jsonStr = dataLines.map((l) => l.slice(5).replace(/^ /, "")).join("\n").trim();
                    if (!jsonStr) continue;
                    if (jsonStr === "[DONE]") {
                        diagEvents++;
                        diagPushType("[DONE]");
                        sawTerminal = true;
                        await write(flushTails() + rawEvent + "\n\n", true);
                        continue;
                    }
                    let ev: Record<string, unknown>;
                    try {
                        ev = JSON.parse(jsonStr) as Record<string, unknown>;
                    } catch {
                        diagEvents++;
                        diagUnparseable++;
                        diagPushType("unparseable");
                        // #2190: unparseable frames bypass every filter — audit them.
                        auditRawForward(rawEvent);
                        await write(rawEvent + "\n\n");
                        continue;
                    }
                    diagEvents++;
                    // #2328: wire-native label where one exists; the chat wires
                    // without a `type` get a synthesized one so the last-events
                    // trail is readable in the diag.
                    if (protocol === "anthropic") diagPushType(typeof ev["type"] === "string" ? ev["type"] as string : "frame");
                    else if (protocol === "openai") {
                        const c0 = Array.isArray(ev["choices"]) ? (ev["choices"] as unknown[])[0] : undefined;
                        const fr = c0 && typeof c0 === "object" ? (c0 as Record<string, unknown>)["finish_reason"] : undefined;
                        diagPushType(typeof fr === "string" ? `chunk:finish=${fr}` : "chunk");
                    } else if (protocol === "google") {
                        const c0 = Array.isArray(ev["candidates"]) ? (ev["candidates"] as unknown[])[0] : undefined;
                        const fr = c0 && typeof c0 === "object" ? (c0 as Record<string, unknown>)["finishReason"] : undefined;
                        diagPushType(typeof fr === "string" ? `chunk:finish=${fr}` : "chunk");
                    } else diagPushType("frame");
                    if (retryFraming(ev)) continue;
                    if (ev["error"] || ev["type"] === "error") sawReplyError = true;
                    if (protocol === "anthropic" && ev["type"] === "content_block_start") blocksForwarded++;
                    // After the retryFraming gate: only the first attempt's
                    // message_start reaches here (the retry's was consumed).
                    if (protocol === "anthropic" && ev["type"] === "message_start") sawMessageStart = true;
                    if (ev["type"] === "message_stop") sawTerminal = true;
                    if (ev["type"] === "message_delta") {
                        const d = ev["delta"] as Record<string, unknown> | undefined;
                        if (d && typeof d["stop_reason"] === "string") finalFinishReason = d["stop_reason"] as string;
                    }
                    // Each wire declares its terminal on its own event: anthropic on
                    // message_delta's stop_reason, openai on the finish_reason chunk
                    // ([DONE] only closes the stream). Read here so the retry
                    // decision can be taken before that event reaches the client.
                    let turnTerminal: string | undefined;
                    if (protocol === "anthropic" && ev["type"] === "message_delta") turnTerminal = finalFinishReason;
                    else if (protocol === "openai") {
                        const choices = ev["choices"];
                        if (Array.isArray(choices)) {
                            for (const [i, c] of choices.entries()) {
                                if ((c?.index ?? i) !== 0) continue;
                                const fr = c && typeof c === "object" ? (c as Record<string, unknown>)["finish_reason"] : undefined;
                                if (typeof fr === "string" && fr.length > 0) {
                                    finalFinishReason = fr;
                                    turnTerminal = fr;
                                }
                            }
                        }
                    } else if (protocol === "google") {
                        // #2769: Gemini stamps its terminal reasons in UPPERCASE
                        // ("STOP"): normalize for the clean-stop gate so the
                        // #732/#821 machinery reaches this wire. finalFinishReason
                        // keeps the raw value for diag/warn (processGoogle sets it
                        // to the same value below).
                        const candidates = ev["candidates"];
                        if (Array.isArray(candidates)) {
                            for (const [i, c] of candidates.entries()) {
                                if ((c?.index ?? i) !== 0) continue;
                                const fr = c && typeof c === "object" ? (c as Record<string, unknown>)["finishReason"] : undefined;
                                if (typeof fr === "string" && fr.length > 0) {
                                    finalFinishReason = fr;
                                    turnTerminal = fr.toLowerCase();
                                }
                            }
                        }
                    }
                    const sample = usageFromSseEvent(ev);
                    if (sample) mergeUsageSample(acc, sample);
                    // #408: backfill the input-side usage so the host anchors on
                    // the uncompressed baseline. Patch `ev` BEFORE the tag-echo
                    // processors run and only rebuild when they return the event
                    // verbatim — otherwise their render-tag stripping is lost.
                    const out = protocol === "anthropic" ? processAnthropic(ev, rawEvent)
                        : protocol === "google" ? processGoogle(ev, rawEvent)
                        : processOpenai(ev, rawEvent);
                    // The gate runs AFTER this event is processed: a coalesced chunk
                    // can carry content AND the finish reason, so its own text has to
                    // count before the turn may be called empty. The event's output is
                    // dropped only when the retry takes the turn over.
                    if (turnTerminal !== undefined && (await retryEmptyTurn(turnTerminal))) continue;
                    if (out.length > 0) await write(offsetRetryIndices(out), sawTerminal || (protocol === "openai" && turnTerminal !== undefined));
                }
            }
            if (done) break;
            if (res.destroyed || res.writableEnded) break;
        }
        // #721: upstream EOF without a terminal event must not close the
        // stream bare — the agent would persist the partial turn as complete
        // (the #719 chain). finished=true when a finish reason was delivered:
        // only the trailing terminal byte ([DONE]/message_stop) is missing.
        const truncated = !sawTerminal && !res.destroyed && !res.writableEnded;
        // A dangling partial event left in buf by a mid-event cut would fuse
        // with the next complete frame — SSE joins every data line inside one
        // blank-line-delimited block — corrupting the truncation signal. Drop
        // it when the signal follows: an unterminated event is unparseable by
        // the client anyway (same as the pre-#721 bare end).
        if (!truncated && buf.length > 0 && !res.destroyed && !res.writableEnded) await write(offsetRetryIndices(buf));
        const rest = flushTails();
        if (rest.length > 0 && !res.destroyed && !res.writableEnded) await write(offsetRetryIndices(rest));
        // Settle BEFORE res.end() in the finally below: the client can issue
        // its next request (e.g. /__bili/plugin/status, or the follow-up turn
        // that reads lastInputTokens for the nudge decision) the moment the
        // stream completes, and those must already see this usage.
        settleUsage();
        maybeWarnDegenerate();
        maybeWarnProtocolFragment();
        maybeWarnPhantomAttachments();
        maybeWarnNamelessToolCalls();
        maybeSummarizeStrips();
        settleWitnesses();
        // #4247-followup: persistence answers "did the upstream turn finish?",
        // never "is the client socket still open?". pi's client hangs up the
        // moment it holds the terminal frame, so gating this save on client
        // liveness dropped every pi reply from the handoff render.
        if (sawTerminal) saveReply();
        if (truncated) {
            reply?.discard();
            // #721 → #2563: the client still owns the stream from here.
            // Permitlist hosts (pi) get the raw cut — their native layer
            // classifies it as transient and retries; everyone else gets the
            // in-band truncation signal.
            if (session) noteTruncatedUpstream(session, protocol, "eof");
            emitUpstreamTruncation(res, protocol, finalFinishReason !== undefined, log, buildTruncationDiag("eof"), transparentTruncationApplies(session));
            return;
        }
    } catch (e) {
        settleUsage();
        maybeWarnNamelessToolCalls();
        maybeSummarizeStrips();
        settleWitnesses();
        // #8856 (review P1-1): the owner's citation-tag assertion is a hard fault —
        // rethrow it before the misattribution branches below (which read any throw
        // as "upstream read failed" and would send an in-band truncation signal).
        // The top-level handler answers the fault loudly instead.
        if (e instanceof EgressInvariantFaultError) throw e;
        // #9130 ruling: the full-table-load assertion is a hard fault — rethrow it
        // before the misattribution branches below, which would read it as "upstream
        // read failed" and emit an in-band truncation signal over HTTP 200.
        if (e instanceof EgressFullTableLoadError) throw e;
        // 2026-12-22 (rule 0 — 兜底移除, owner ruling "eg mode: failure is failure",
        // #9061 batch-3): an eg-mode egress recording fault is a hard fault —
        // rethrow it (same rule as the citation-tag assertion above) so the top-level
        // handler answers it loudly, instead of falling into the "upstream read
        // failed" branch below which would misattribute a recording failure as a
        // transport error and emit a truncation signal. Marked at the save() throw
        // site, so only egress faults land here.
        if (egressPlaneGateOn() && isEgressRecordingFault(e)) throw e;
        if (res.destroyed || res.writableEnded) {
            log?.("client aborted mid-stream");
            // #5293: the partial output of an aborted turn never reports usage — record the pre-abort anchor so the first nudge decision after resume can absorb that debt.
            if (session) noteAbortedTurn(session);
            // A terminal already arrived before the client left: the reply is
            // complete, so it still belongs in the handoff snapshot.
            if (sawTerminal) saveReply();
            return;
        }
        // #721: upstream read failed while the client is still connected —
        // deliver the in-band truncation signal instead of rethrowing into
        // the top-level handler, which would close the stream bare. Flush
        // held tag tails first so partial prose is never silently lost. The
        // dangling partial event left in buf is dropped (see EOF path above):
        // written raw it would fuse with the signal frame.
        try {
            const rest = flushTails();
            if (rest.length > 0) await write(offsetRetryIndices(rest));
        } catch {
            /* client half-gone; the emission below is best-effort too */
        }
        loggerLog("warn", `[plugin] upstream stream read failed (${protocol}): ${String(e instanceof Error ? e.message : e)} — truncation signal path`);
        if (session) noteTruncatedUpstream(session, protocol, "read-error");
        emitUpstreamTruncation(res, protocol, finalFinishReason !== undefined, log, buildTruncationDiag("read-error", e), transparentTruncationApplies(session));
        return;
    } finally {
        reply?.foldEarly();
        reader.releaseLock();
        res.end();
    }
}

// #1295: plugin-mode passthrough for the commandcode CLI wire (bare JSONL).
// The agent owns compression (its compress tool call rides its own re-sent
// history), so the proxy only strips model-emitted render tags from the two
// prose fields and sniffs usage; every other byte passes through untouched.
export async function pipePluginJsonlWithStrip(
    stream: ReadableStream<Uint8Array>,
    res: ServerResponse,
    session?: Session,
    log?: (s: string) => void,
): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    // One filter instance per prose field (the SSE pipe keeps per-field
    // instances too — a shared state machine cross-contaminates text and
    // reasoning when the fields interleave). The JSONL wire carries each
    // delta as a whole line, so the filters' held tails are only resolved at
    // the terminal frame / EOF / read failure — never per line (a per-line
    // flush destroys the cross-delta tag/marker state this filter exists for).
    const onStrip = (snippet: string, duringDrain?: boolean) => {
        const what = duringDrain === true ? "held head dropped during drain" : "stripped model-emitted render tag (commandcode plugin mode)";
        const head = duringDrain === true ? "held head dropped during drain" : "stripped model-emitted render tag";
        loggerLog("warn", `[tag-echo] ${what}: ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
        log?.(`[tag-echo] ${head}: ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
    };
    const textFilter = composeStreamFilters(createTagEchoFilterGated(onStrip), createMarkerLineFilter());
    const reasonFilter = composeStreamFilters(createTagEchoFilterGated(onStrip), createMarkerLineFilter());
    let sawTerminal = false;
    let visibleTextChars = 0;
    let finalFinishReason: string | undefined;
    const acc: UsageSample = {};
    const settleUsage = () => {
        if (session && (acc.inputTokens !== undefined || acc.outputTokens !== undefined || acc.cachedTokens !== undefined || acc.creationTokens !== undefined)) {
            applyUsageSample(session, acc, "openai");
            markDirty(session);
        }
    };
    const maybeWarnDegenerate = () => {
        if (!sawTerminal || res.destroyed || res.writableEnded) return;
        const st = { inputChars: 0, outputChars: 0, dropped: false, dropCount: 0 };
        for (const f of [textFilter, reasonFilter]) {
            const s = f.stats();
            st.inputChars += s.inputChars;
            st.outputChars += s.outputChars;
            st.dropped = st.dropped || s.dropped;
            st.dropCount += s.dropCount;
        }
        const msg = degenerateTurnWarning({
            reason: finalFinishReason,
            terminalReason: "stop",
            toolCalls: 0,
            text: { inputChars: st.inputChars, outputChars: visibleTextChars, dropped: st.dropped, dropCount: st.dropCount },
            sawThinking: false,
            wire: "plugin-passthrough-commandcode",
        });
        // #9413: zero-output stamp — see the chat-pipe twin above.
        if (msg) {
            if (session) noteZeroOutputTurn(session);
            loggerLog("warn", msg);
            log?.(msg);
        } else if (session) {
            clearZeroOutputTurn(session);
        }
    };
    // Write back whatever prose the filters are still holding as synthetic
    // lines of the ORIGINAL event type, so held tails land before the
    // terminal frame instead of being silently dropped (mirrors the SSE
    // pipe's flushTails-at-terminal pattern).
    const flushFieldTails = async () => {
        const textTail = textFilter.flush();
        const reasonTail = reasonFilter.flush();
        if (textTail.length > 0 && !res.destroyed && !res.writableEnded) {
            visibleTextChars += textTail.length;
            if (!res.write(Buffer.from(JSON.stringify({ type: "text-delta", text: textTail }) + "\n", "utf8"))) await awaitDrain(res);
        }
        if (reasonTail.length > 0 && !res.destroyed && !res.writableEnded) {
            if (!res.write(Buffer.from(JSON.stringify({ type: "reasoning-delta", text: reasonTail }) + "\n", "utf8"))) await awaitDrain(res);
        }
    };
    try {
        while (true) {
            let done: boolean;
            let value: Uint8Array | undefined;
            try {
                ({ done, value } = await reader.read());
            } catch (e) {
                settleUsage();
                if (res.destroyed || res.writableEnded) return;
                try { await flushFieldTails(); } catch { /* client half-gone; the signal below is best-effort too */ }
                loggerLog("warn", `[plugin] upstream stream read failed (commandcode): ${String(e instanceof Error ? e.message : e)} — emitting in-band truncation signal`);
                emitUpstreamTruncation(res, "commandcode", finalFinishReason !== undefined, log);
                return;
            }
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx: number;
            while ((idx = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, idx);
                buf = buf.slice(idx + 1);
                if (line.trim().length === 0) continue;
                let ev: Record<string, unknown>;
                try {
                    ev = JSON.parse(line) as Record<string, unknown>;
                } catch {
                    if (!res.write(Buffer.from(line + "\n", "utf8"))) await awaitDrain(res);
                    continue;
                }
                const type = ev["type"];
                let outLine = line;
                if ((type === "text-delta" || type === "reasoning-delta") && typeof ev["text"] === "string") {
                    const f = type === "text-delta" ? textFilter : reasonFilter;
                    const clean = f.push(ev["text"] as string);
                    if (type === "text-delta") visibleTextChars += clean.length;
                    if (clean !== ev["text"]) outLine = JSON.stringify({ ...ev, text: clean });
                } else if (type === "finish") {
                    await flushFieldTails();
                    sawTerminal = true;
                    if (typeof ev["finishReason"] === "string") finalFinishReason = ev["finishReason"] as string;
                    const tu = ev["totalUsage"];
                    if (tu !== null && typeof tu === "object" && !Array.isArray(tu)) {
                        const t = tu as Record<string, unknown>;
                        if (typeof t["inputTokens"] === "number") acc.inputTokens = t["inputTokens"] as number;
                        if (typeof t["outputTokens"] === "number") acc.outputTokens = t["outputTokens"] as number;
                        const details = t["inputTokenDetails"];
                        if (details !== null && typeof details === "object" && typeof (details as Record<string, unknown>)["cacheReadTokens"] === "number") {
                            acc.cachedTokens = (details as Record<string, unknown>)["cacheReadTokens"] as number;
                        }
                    }
                } else if (type === "error") {
                    sawTerminal = true;
                    await flushFieldTails();
                }
                if (!res.write(Buffer.from(outLine + "\n", "utf8"))) await awaitDrain(res);
            }
        }
        await flushFieldTails();
        if (buf.trim().length > 0 && !res.destroyed && !res.writableEnded) {
            if (!res.write(Buffer.from(buf + "\n", "utf8"))) await awaitDrain(res);
        }
        settleUsage();
        maybeWarnDegenerate();
    } catch (e) {
        settleUsage();
        if (res.destroyed || res.writableEnded) {
            log?.("client aborted mid-stream");
            return;
        }
        try { await flushFieldTails(); } catch { /* client half-gone; the signal below is best-effort too */ }
        loggerLog("warn", `[plugin] upstream stream read failed (commandcode): ${String(e instanceof Error ? e.message : e)} — emitting in-band truncation signal`);
        emitUpstreamTruncation(res, "commandcode", finalFinishReason !== undefined, log);
        return;
    } finally {
        reader.releaseLock();
        res.end();
    }
}

/** #5951: name a read failure in the truncation diag. The socket's own code
 *  (`ECONNRESET`, `UND_ERR_SOCKET`, ...) is what tells a provider disconnect
 *  apart from a local abort, and it is the only part of the cause that is not
 *  already implied by `cause="read-error"`. */
function describeReadError(error: unknown): string {
    if (!(error instanceof Error)) return String(error).replace(/[\r\n]+/g, " ").slice(0, 200);
    const code = (error as { code?: unknown }).code;
    const name = typeof code === "string" && code.length > 0 ? `${error.name}/${code}` : error.name;
    return `${name}: ${error.message}`.replace(/[\r\n]+/g, " ").slice(0, 200);
}

/** Retain only bounded, structured cause identity; never serialize upstream text. */
function describeReadErrorCause(error: unknown): Array<{ name: string; code?: string }> | undefined {
    if (!(error instanceof Error)) return undefined;
    const chain: Array<{ name: string; code?: string }> = [];
    let cause: unknown = error.cause;
    for (let depth = 0; depth < 3 && cause instanceof Error; depth++) {
        const name = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(cause.name) ? cause.name : "Error";
        const codeValue = (cause as Error & { code?: unknown }).code;
        const code = typeof codeValue === "string" && /^[A-Za-z0-9_]{1,64}$/.test(codeValue) ? codeValue : undefined;
        chain.push({ name, ...(code ? { code } : {}) });
        cause = cause.cause;
    }
    return chain.length > 0 ? chain : undefined;
}

function safeDiagnosticId(value: string | undefined): string | undefined {
    return value !== undefined && value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value) ? value : undefined;
}

function hadTextOtherThanTextFields(choices: unknown): boolean {
    if (!Array.isArray(choices)) return true;
    for (const c of choices) {
        if (!c || typeof c !== "object") continue;
        const ch = c as Record<string, unknown>;
        // #2405: an empty finish_reason carries nothing the client needs.
        if (typeof ch["finish_reason"] === "string" && ch["finish_reason"] !== "") return true;
        const d = ch["delta"] as Record<string, unknown> | undefined;
        if (!d) continue;
        for (const k of Object.keys(d)) {
            if (k !== "content" && k !== "reasoning_content" && k !== "reasoning") return true;
        }
    }
    return false;
}

// #2190: residue audit for frames forwarded verbatim by a raw exit — i.e. a
// frame whose text lives OUTSIDE the managed fields (or is not parseable) and
// therefore never touches the tag-echo state machine. Log-only: the bytes are
// forwarded exactly as received (#1039 wire fidelity); the point is that such
// a leak is observable in the log instead of silent.
function auditRawForward(rawEvent: string): void {
    if (containsEchoResidue(rawEvent)) {
        loggerLog("warn", `[tag-echo] raw forward carried echo-residue-shaped bytes (#2190): ${rawEvent.slice(0, 80).replace(/\n/g, " ")}`);
    }
}

// #2190 companion to auditRawForward: tool-call argument fragments are user
// intent (#1039) and may legitimately match the residue shape, so frames
// carrying them are excluded from the audit.
function openaiFrameHasToolCalls(choices: unknown): boolean {
    if (!Array.isArray(choices)) return false;
    for (const c of choices) {
        const d = c && typeof c === "object" ? (c as Record<string, unknown>)["delta"] : undefined;
        // != null: sglang-style explicit "tool_calls": null deltas are not tool
        // calls (see the sawToolUse fix above); they must not suppress the
        // echo-residue audit either.
        if (d && typeof d === "object" && (d as Record<string, unknown>)["tool_calls"] != null) return true;
    }
    return false;
}

// #2248 companion to auditRawForward (responses wire): tool-call argument
// streams (response.function_call_arguments.*, response.custom_tool_call_input.*)
// fall through the unrecognized-type exit and are user intent (#1039) — exclude.
function responsesFrameHasToolCalls(ev: Record<string, unknown>): boolean {
    const t = ev["type"];
    if (typeof t === "string" && (t.includes("function_call") || t.includes("custom_tool_call"))) return true;
    if (ev["arguments"] !== undefined) return true;
    const item = ev["item"];
    if (item && typeof item === "object") {
        const it = (item as Record<string, unknown>)["type"];
        if (it === "function_call" || it === "custom_tool_call") return true;
    }
    return false;
}

/** The Gemini counterpart of hadTextOtherThanTextFields: does a frame whose
 *  text parts were all stripped still carry something the client needs? A
 *  finishReason, a functionCall/functionResponse part, usageMetadata or
 *  promptFeedback keeps the chunk alive; a chunk that only ever held
 *  render-tag echo is dropped whole. */
function googleFrameHasNonText(ev: Record<string, unknown>): boolean {
    if (ev["usageMetadata"] !== undefined || ev["promptFeedback"] !== undefined) return true;
    const candidates = ev["candidates"];
    if (!Array.isArray(candidates)) return true;
    for (const c of candidates) {
        if (!c || typeof c !== "object") continue;
        const cand = c as Record<string, unknown>;
        // #2405: an empty finishReason carries nothing the client needs.
        if (typeof cand["finishReason"] === "string" && cand["finishReason"] !== "") return true;
        const content = cand["content"];
        const parts = content && typeof content === "object" ? (content as Record<string, unknown>)["parts"] : undefined;
        if (!Array.isArray(parts)) continue;
        for (const p of parts) {
            if (!p || typeof p !== "object") continue;
            for (const k of Object.keys(p as Record<string, unknown>)) {
                if (k !== "text" && k !== "thought" && k !== "thoughtSignature") return true;
            }
        }
    }
    return false;
}

/**
 * Plugin-mode Responses passthrough with render-tag stripping (#206 parity
 * for VERBATIM plugin streams). In plugin mode the native tool loop owns the
 * tool surface, so function_call events must reach the agent untouched — but
 * the model's *prose* can still echo ACP render tags (observed with omp/
 * qwen: tags flatten into standalone messages, get stamped with refs, replay,
 * and amplify). This pipe keeps every event byte-identical except
 * `response.output_text.delta`, whose delta text streams through the same
 * tag-echo state machine the compress loop uses. A held tail is flushed as a
 * final delta before the first done/completed event so the client's assembled
 * text never loses content.
 *
 *  Also serves proxy-mode Responses SSE that skipped compress injection
 *  (#460, e.g. ACP_NO_INJECT_TOOL). Pass no session there — see
 *  pipePluginChatWithStrip for why usage accounting must be skipped.
 *
 *  #732/#821 parity with pipePluginChatWithStrip: when the turn's completion
 *  reports a clean status with nothing visible — the echoed render tag was the
 *  only thing the model emitted, and the filter emptied it — the agent's own
 *  body is re-issued ONCE with a continuation nudge instead of leaving the host
 *  with an empty completed turn. The retry is reframed onto the ids the client
 *  already holds, so the client still sees one turn. */
export async function pipePluginResponsesWithStrip(
    stream: ReadableStream<Uint8Array>,
    res: ServerResponse,
    session?: Session,
    log?: (msg: string) => void,
    refetch?: () => Promise<ReadableStream<Uint8Array> | null>,
    upstreamOrigin?: string,
    // See pipePluginChatWithStrip: whole-field tool-call emission drop,
    // gated on the request carrying the [ACP absorb] instruction (m00885).
    absorbInstructed?: boolean,
    // m00885: echoed (user-requested verbatim) emission spans survive.
    requestText?: string,
    // #2328 Q2 — see pipePluginChatWithStrip.
    upstreamMeta?: UpstreamMeta,
    reply?: HandoffReply,
    hostOwnsTruncationRecovery = false,
    // #7666: degenerate-terminal retry budget (compress.degenerateRetry.
    // maxAttempts, three-level resolved by the caller). See the chat-pipe twin.
    degenerateRetryMaxAttempts?: number,
): Promise<void> {
    let reader = stream.getReader();
    let decoder = new TextDecoder("utf-8");
    let buf = "";
    const acc: UsageSample = {};
    const replyItems = new Map<number, Record<string, unknown>>();
    const replyItemBytes = new Map<number, number>();
    let replyBytes = 0;
    let replyDropped = false;
    let sawReplyDelta = false;
    // #9054: highest output_index seen on the wire; the synthesized anchor item
    // takes the next slot so it lands after every upstream item.
    let maxOutputIndex = -1;
    type ReplyPart = { output: number; content: number; itemId: unknown };
    let firstReplyPart: ReplyPart | undefined;
    let citedPart: (ReplyPart & { tag: string; text: string }) | undefined;
    const isReplyTextPart = (part: { type?: unknown } | null | undefined): boolean =>
        part?.type === "output_text" || part?.type === "text";
    const matchesReplyPart = (part: ReplyPart, output: number, content: number, itemId: unknown): boolean =>
        part.content === content && (part.itemId != null && itemId != null ? part.itemId === itemId : part.output === output);
    const reserveReplyItem = (index: number, bytes: number): boolean => {
        replyBytes += bytes - (replyItemBytes.get(index) ?? 0);
        if (replyBytes > HANDOFF_REPLY_MAX_BYTES) {
            replyDropped = true;
            replyItems.clear();
            replyItemBytes.clear();
            reply?.discard();
            return false;
        }
        replyItemBytes.set(index, bytes);
        return true;
    };
    const mergeReplyItem = (previous: Record<string, unknown> | undefined, snapshot: Record<string, unknown>, output: number): Record<string, unknown> => {
        if (previous?.type !== "message" || snapshot.type !== "message" || !Array.isArray(previous.content)) return snapshot;
        const content = [...previous.content];
        if (Array.isArray(snapshot.content)) {
            snapshot.content.forEach((part, at) => {
                if (part == null) return;
                const prior = content[at];
                content[at] = isReplyTextPart(part) && (part.text == null || part.text === "") && citedPart && matchesReplyPart(citedPart, output, at, snapshot.id)
                    ? { ...part, text: prior?.text || citedPart.text }
                    : part;
            });
        }
        return { ...previous, ...snapshot, content };
    };
    const saveReplySnapshot = (index: number, snapshot: Record<string, unknown>): void => {
        const item = mergeReplyItem(replyItems.get(index), snapshot, index);
        if (!reserveReplyItem(index, Buffer.byteLength(JSON.stringify(item)))) return;
        replyItems.set(index, item);
        // Done frames may be held until a terminal event. Keep an accepted
        // revision before a later frame can overflow and fold the cited row.
        if (item.type === "message" && item.role === "assistant" && citedPart && matchesReplyPart(citedPart, index, citedPart.content, item.id) && Array.isArray(item.content)) {
            const part = item.content[citedPart.content];
            if (isReplyTextPart(part) && typeof part.text === "string" && part.text) {
                reply?.setText(`responses_${citedPart.output}_${citedPart.content}`, part.text);
            }
        }
    };
    const appendReplyDelta = (meta: Record<string, unknown>, text: string, reasoning = false): void => {
        if (!reply || replyDropped || !text) return;
        const index = Number(meta["output_index"] ?? 0);
        const existing = replyItems.get(index);
        if (!reserveReplyItem(index, (replyItemBytes.get(index) ?? 128) + Buffer.byteLength(text))) return;
        const item = existing ?? (reasoning ? { type: "reasoning", summary: [] } : { type: "message", role: "assistant", content: [] });
        item.id ??= meta.item_id;
        const field = reasoning ? "summary" : "content";
        const parts = (Array.isArray(item[field]) ? item[field] : []) as Array<{ type: string; text: string }>;
        const at = Number(meta[reasoning ? "summary_index" : "content_index"] ?? 0);
        if (!Number.isInteger(at) || at < 0 || at > 10000) { replyDropped = true; replyItems.clear(); reply.discard(); return; }
        if (!reasoning) {
            sawReplyDelta = true;
            reply.append(`responses_${index}_${at}`, "text", text);
        }
        const part = parts[at] ?? { type: reasoning ? "summary_text" : "output_text", text: "" };
        part.text += text;
        parts[at] = part;
        item[field] = parts;
        replyItems.set(index, item);
    };
    // #2328 Q2/Q4 — see the chat-pipe twin.
    let diagEvents = 0;
    let diagBytes = 0;
    let diagUnparseable = 0;
    const diagLastTypes: string[] = [];
    const diagPushType = (label: string) => {
        diagLastTypes.push(label);
        if (diagLastTypes.length > 5) diagLastTypes.shift();
    };
    const who = session ? `[${session.id}] ` : "";
    const onTagDrop = (snippet: string, duringDrain?: boolean) => {
        const what = duringDrain === true ? "held head dropped during drain" : "stripped model-emitted render tag (plugin passthrough)";
        loggerLog("warn", `${who}[tag-echo] ${what}: ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
    };
    // #2190: log-only residue audit — see the twin above.
    const onResidueWarn = (snippet: string) => {
        loggerLog("warn", `${who}[tag-echo] filter released echo-residue-shaped bytes (#2190): ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
    };
    const onBiliDrop = (snippet: string) => {
        loggerLog("warn", `${who}[bili-artifact] stripped model-emitted internal artifact (plugin passthrough): ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
    };
    const tagFilter = composeStreamFilters(
        composeStreamFilters(
            createTagEchoFilterGated(onTagDrop, onResidueWarn, absorbInstructed, requestText),
            createMarkerLineFilter((snippet) => {
                loggerLog("warn", `${who}[marker-echo] stripped model-emitted ACP confirmation marker (plugin passthrough): ${snippet.slice(0, 80).replace(/\n/g, " ")}`);
            }),
        ),
        createBiliArtifactFilter(onBiliDrop),
    );
    // #673: turn-level observability for degenerate terminal turns.
    let sawFunctionCall = false;
    // #1685 witness feed: function_call items carry their name at
    // output_item.added and their FULL argument string at
    // function_call_arguments.done; both are accumulate-then-record at settle.
    const witnessedCalls = new Map<string, { name: string; args: string; named: boolean }>();
    const settleWitnesses = () => {
        if (!session) return;
        for (const [itemId, wc] of witnessedCalls) {
            if (!wc.named || wc.name.length === 0) continue;
            recordToolWitness(session.id, wc.name, wc.args);
            // #4580: the map key is the output item's id (fc_…), i.e. the
            // host's per-call id — ring it for id-stamped tools/call routing.
            // Synthetic fallback keys ("oi:<index>") are never host-stamped;
            // skip them so cross-session index keys can't shadow real ids.
            if (itemId.length > 0 && !itemId.startsWith("oi:")) recordToolUseId(itemId, session.id);
        }
    };
    let sawReasoning = false;
    /** The model emitted markup the filter stripped (or would strip): proof the
     *  turn produced output, even when none survived to be visible. */
    let sawStrippedEcho = false;
    let responseStatus: string | undefined;
    // Degenerate-turn retry (#732/#821 for this pipe). The first attempt's
    // done-family events are HELD until its completion event decides the turn:
    // released in place on a healthy turn, dropped whole when the retry takes
    // over, so the client sees one turn carrying one set of ids. An opening
    // output_item.added releases them early instead — clients require
    // done(itemN) before added(itemN+1) (#1061) — so by the terminal only the
    // last item's family can still be held.
    // #7666: up to maxDegenerateRetries nudge re-issues per turn (see the
    // chat-pipe twin); this lane has no #870 in-band error — an exhausted
    // budget passes the empty turn through instead.
    const maxDegenerateRetries = Math.max(0, Math.min(5, Math.floor(degenerateRetryMaxAttempts ?? 1)));
    let degenerateRetries = 0;
    let truncationRetried = false;
    let forwardedAny = false;
    let inRetry = false;
    /** Text the client actually assembled from this attempt's deltas. */
    let visibleTextChars = 0;
    /** Of the visible text (deltas, flush tails, held done events), the prose
     *  that is an ANSWER rather than reasoning or whitespace: the #2756 gate
     *  tests this trimmed, while visibleTextChars/heldVisibleChars stay
     *  byte-exact for observation. */
    let answerProse = "";
    /** #1778: clean prose forwarded via the byte-identical fast path (never
     *  enters tagFilter, so stats().outputChars alone misses it). The
     *  degenerate-turn warn (#673) and the retryEmptyTurn gate (#732/#821)
     *  both consult this — missing it false-warned every plain-prose turn on
     *  the plugin responses lane and, worse, let the one-shot retry fire on
     *  reasoning turns whose text had already reached the client. */
    let fastPathChars = 0;
    /** Post-filter prose for the once-per-request #361 tool-call-XML warn at
     *  stream end (#1368): warn only, never stripped. */
    let proseAcc = "";
    /** Done-family events held for the attempt in flight. */
    let heldEvents: string[] = [];
    /** Text those held events would hand the client, post-strip. */
    let heldVisibleChars = 0;
    /** The ids the client already holds (first attempt), which the retry's own
     *  created/added events are dropped in favour of. */
    let heldItemId: unknown;
    let heldOutputIndex: unknown;
    let heldResponseId: unknown;
    /** #2171 (responses twin of the chat pipe's helper): one-shot re-issue
     *  when the upstream stream dies having delivered NOTHING client-visible
     *  (only SSE keep-alive comments, which are protocol-invisible). The
     *  observed relay failure returns 200 + event-stream headers, never emits
     *  a single data frame, and is cut ~180s later; a manual re-send always
     *  heals with a warm prefix cache and the dead attempt bills nothing, so
     *  the retry is unambiguously safe. #7666: own one-shot budget
     *  (truncationRetried), independent of the degenerate-terminal retry
     *  budget; anything parsed, held, or written keeps the #721 in-band error.
     *  */
    const retryZeroByteCut = async (): Promise<boolean> => {
        if (refetch === undefined) return false;
        if (truncationRetried) return false;
        // Zero-visible predicate: no item framing held, no status observed, no
        // prose accumulated or held by the filters, no verbatim frame
        // forwarded, no partial SSE event left in the buffer.
        if (sawFunctionCall || sawReasoning || visibleTextChars > 0 || fastPathChars > 0 ||
            proseAcc.length > 0 || heldEvents.length > 0 || heldVisibleChars > 0 ||
            argStreams.size > 0 || responseStatus !== undefined || forwardedAny || buf.length > 0) return false;
        if (res.destroyed || res.writableEnded) return false;
        let next: ReadableStream<Uint8Array> | null = null;
        try {
            next = await refetch();
        } catch (e) {
            log?.(`[plugin] zero-byte cut retry failed (${e instanceof Error ? e.message : String(e)}); falling through to the truncation signal (#2171)`);
            return false;
        }
        if (!next) return false;
        truncationRetried = true;
        log?.("[plugin] upstream stream cut after headers with zero visible output; re-issuing the request once (#2171)");
        sawTerminal = false;
        heldEvents = [];
        heldVisibleChars = 0;
        heldItemId = undefined;
        heldOutputIndex = undefined;
        heldResponseId = undefined;
        tagFilter.flush();
        try {
            await reader.cancel();
        } catch {
            /* already closed */
        }
        reader = next.getReader();
        decoder = new TextDecoder("utf-8");
        buf = "";
        return true;
    };
    // #8936 (review LOW-1): one save per stream, same gate as the chat pipe's
    // saveReply. A rule-violating upstream that repeats response.completed
    // would otherwise re-enter captureHandoffJson → replace() → save() with
    // dirty content, and distinctGeneration:true would mint a second rid for
    // identical content — a dangling ledger row the wire never references.
    let replySaved = false;
    // The wire tagger mutates text and annotation offsets in place.
    const copyReplyPart = (part: unknown): unknown => {
        if (!part || typeof part !== "object") return part;
        const copy = { ...part } as Record<string, unknown>;
        if (Array.isArray(copy.annotations)) {
            copy.annotations = copy.annotations.map((annotation) => annotation && typeof annotation === "object" ? { ...annotation } : annotation);
        }
        return copy;
    };
    const captureDoneEvent = (ev: Record<string, unknown>): void => {
        if (replyDropped || reply?.discarded || replySaved) return;
        const output = Number(ev.output_index ?? 0);
        if (ev.type === "response.output_item.done" && ev.item && typeof ev.item === "object") {
            const item = ev.item as Record<string, unknown>;
            const snapshot = Array.isArray(item.content)
                ? { ...item, content: item.content.map(copyReplyPart) }
                : item;
            saveReplySnapshot(output, snapshot);
        } else if (ev.type === "response.output_text.done" || ev.type === "response.content_part.done") {
            const at = Number(ev.content_index ?? 0);
            if (!Number.isInteger(at) || at < 0 || at > 10000) return;
            const part = ev.type === "response.content_part.done" ? ev.part as Record<string, unknown> | undefined
                : typeof ev.text === "string" ? { type: "output_text", text: ev.text } : undefined;
            if (!isReplyTextPart(part)) return;
            const content: unknown[] = [];
            content[at] = copyReplyPart(part);
            saveReplySnapshot(output, { id: ev.item_id ?? replyItems.get(output)?.id, type: "message", role: "assistant", content });
        }
    };
    const citeEvent = (ev: Record<string, unknown>): boolean => {
        const type = ev.type;
        const output = Number(ev.output_index ?? 0);
        const content = Number(ev.content_index ?? 0);
        if (type === "response.output_text.annotation.added" && citedPart) {
            return matchesReplyPart(citedPart, output, content, ev.item_id) && shiftResponsesCitation(ev.annotation, citedPart.tag.length);
        }
        if (replyDropped || reply?.discarded) {
            // The published RID now represents only the captured prefix.
            // Forward upstream frames without manufacturing tagged snapshots.
            if (citedPart) citedPart.text = "";
            return false;
        }
        if (type === "response.output_text.delta" && typeof ev.delta === "string" && ev.delta) {
            if (citedPart && matchesReplyPart(citedPart, output, content, ev.item_id)) citedPart.text += ev.delta;
            if (firstReplyPart) return false;
            firstReplyPart = { output, content, itemId: ev.item_id };
            const tag = reply?.mintEarly(`responses_${output}_${content}`);
            if (!tag) return false;
            citedPart = { output, content, itemId: ev.item_id, tag, text: ev.delta };
            ev.delta = tag + ev.delta;
            return true;
        }
        const cite = (slot: Record<string, unknown> | undefined, out: number, at: number, itemId: unknown): boolean => {
            if (!slot || (slot.text != null && typeof slot.text !== "string")) return false;
            if (!citedPart) {
                if (typeof slot.text !== "string" || !slot.text) return false;
                firstReplyPart ??= { output: out, content: at, itemId };
                const first = firstReplyPart;
                if (!matchesReplyPart(first, out, at, itemId)) return false;
                // Some compatible providers send the answer only in a full
                // text event; it is still the first prose the host receives.
                if (!sawReplyDelta && type !== "response.completed") {
                    reply?.append(`responses_${out}_${at}`, "text", slot.text);
                    sawReplyDelta = true;
                }
                const tag = reply?.mintEarly(`responses_${first.output}_${at}`);
                if (!tag) return false;
                citedPart = { ...first, tag, text: slot.text };
            }
            if (!matchesReplyPart(citedPart, out, at, itemId)) return false;
            const text = slot.text || citedPart.text;
            if (!replySaved && type !== "response.completed" && type !== "response.incomplete" && type !== "response.failed") {
                reply?.setText(`responses_${citedPart.output}_${at}`, text);
            }
            if (reply?.discarded) { citedPart.text = ""; return false; }
            slot.text = text;
            citedPart.text = text;
            prependResponsesTextTag(slot, citedPart.tag);
            return true;
        };
        const citeItem = (item: Record<string, unknown> | undefined, out: number): boolean => {
            if (item?.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) return false;
            return item.content.some((part, at) => isReplyTextPart(part) && cite(part, out, at, item.id));
        };
        if (type === "response.output_text.done") return cite(ev, output, content, ev.item_id);
        if (type === "response.content_part.done") {
            const part = ev.part as Record<string, unknown> | undefined;
            return isReplyTextPart(part) && cite(part, output, content, ev.item_id);
        }
        if (type === "response.output_item.done") return citeItem(ev.item as Record<string, unknown> | undefined, output);
        if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
            const response = ev.response as Record<string, unknown> | undefined;
            return Array.isArray(response?.output) && response.output.some((item, at) => citeItem(item, at));
        }
        return false;
    };
    const write = (s: string, cite = true): Promise<void> => {
        if (res.destroyed || res.writableEnded) return Promise.resolve();
        if (reply && cite) s = mapReplyEvents(s, (event) => {
            // Held done frames only affect the RID when released to the client.
            captureDoneEvent(event);
            return citeEvent(event);
        });
        forwardedAny = true;
        if (!res.write(Buffer.from(s, "utf8"))) {
            return awaitDrain(res);
        }
        return Promise.resolve();
    };
    // #411: keep the usage sniffed before an abort (see
    // pipePluginChatWithStrip).
    const settleUsage = () => {
        if (!session) return;
        if (acc.inputTokens !== undefined || acc.outputTokens !== undefined || acc.cachedTokens !== undefined) {
            applyUsageSample(session, acc, "responses", upstreamOrigin);
            markDirty(session);
        }
        // #1595: same as the chat-pipe twin — sawTerminal gates out cuts.
        if (sawTerminal && acc.inputTokens === undefined) {
            diagnoseSuccessWithoutUsage(session, "plugin-passthrough-responses");
            releaseNudgeHold(session);
        }
    };
    // #498: whether a terminal event (done-family / [DONE]) was seen. A
    // stream that ends without one was cut mid-flight.
    let sawTerminal = false;
    const maybeWarnDegenerate = () => {
        if (!sawTerminal || res.destroyed || res.writableEnded) return;
        const st = tagFilter.stats();
        const msg = degenerateTurnWarning({
            reason: responseStatus,
            terminalReason: "completed",
            toolCalls: sawFunctionCall ? 1 : 0,
            // #1778: fast-path prose bypasses the filter, so surface it here —
            // otherwise every clean-prose turn looks like an empty one.
            text: fastPathChars > 0 ? { inputChars: st.inputChars, outputChars: st.outputChars + fastPathChars, dropped: st.dropped, dropCount: st.dropCount } : st,
            sawThinking: sawReasoning,
            wire: "plugin-passthrough-responses",
        });
        // #9413: zero-output stamp — see the chat-pipe twin above.
        if (msg) {
            if (session) noteZeroOutputTurn(session);
            loggerLog("warn", `${who}${msg}`);
        } else if (session) {
            clearZeroOutputTurn(session);
        }
    };
    // #2405(c): per-response strip total — see the chat-pipe twin above, incl.
    // the terminal/catch double-call guard.
    let stripSummarized = false;
    const maybeSummarizeStrips = () => {
        if (stripSummarized) return;
        stripSummarized = true;
        const total = tagFilter.stats().dropCount;
        if (total > 1) loggerLog("warn", `${who}[tag-echo] stripped ${total} occurrence(s) total in this response`);
    };
    // #1368: once-per-request #361 detector for the Responses pipe — see the
    // chat-pipe twin above for the warn-only rationale (#295/#361).
    const maybeWarnProtocolFragment = () => {
        if (proseAcc.length === 0 || !containsToolCallXmlFragment(proseAcc)) return;
        loggerLog("warn", `${who}[tag-echo] detected: plugin passthrough response text contains tool-call XML fragment (possible tag echo; left untouched)`);
    };
    // #3456: message-shaped fabrication detector — Responses-pipe twin of the
    // chat-pipe hook above (see src/phantom-attachment.ts).
    const maybeWarnPhantomAttachments = () => {
        if (proseAcc.length === 0 || !session) return;
        scanModelOutputForPhantomAttachments(session.id, proseAcc);
    };
    let lastDeltaMeta: { item_id?: unknown; output_index?: unknown; content_index?: unknown } | null = null;
    const flushTail = (after: string) => {
        const tail = tagFilter.flush();
        if (tail.length > 0) {
            visibleTextChars += tail.length;
            answerProse += tail;
            const meta = inRetry && heldItemId !== undefined ? { ...lastDeltaMeta, item_id: heldItemId, output_index: heldOutputIndex } : (lastDeltaMeta ?? {});
            appendReplyDelta(meta, tail);
            return `data: ${JSON.stringify({ type: "response.output_text.delta", ...meta, delta: tail })}\n\n` + after;
        }
        return after;
    };
    /** Payload types whose text is reasoning surface, not an answer: upstreams
     *  that inline thinking into item.content[] (vLLM/llama.cpp reasoning_text)
     *  must not make a bare turn read as "has output" (#2756). */
    const isReasoningPart = (p: Record<string, unknown>): boolean => {
        const t = typeof p["type"] === "string" ? p["type"] as string : "";
        return t === "reasoning" || t === "reasoning_text" || t === "reasoning_summary_text" || t === "summary_text";
    };
    /** Visible (post-strip) text a done-family event carries — what the client
     *  would assemble from it. It decides the turn's degeneracy together with
     *  the deltas already forwarded. `answerOnly` (#2756) drops reasoning
     *  surface: events of the response.reasoning* family and reasoning-typed
     *  content parts stay invisible to the degeneracy gate. */
    const responsesEventText = (ev: Record<string, unknown>, answerOnly = false): string => {
        const type = typeof ev["type"] === "string" ? ev["type"] as string : "";
        if (answerOnly && type.startsWith("response.reasoning")) return "";
        let text = typeof ev["text"] === "string" ? (ev["text"] as string) : "";
        const part = ev["part"];
        if (part && typeof part === "object" && typeof (part as Record<string, unknown>)["text"] === "string") {
            if (!answerOnly || !isReasoningPart(part as Record<string, unknown>)) {
                text += (part as Record<string, unknown>)["text"] as string;
            }
        }
        const item = ev["item"];
        if (answerOnly && item && typeof item === "object" && (isReasoningPart(item as Record<string, unknown>) || (item as Record<string, unknown>)["type"] === "reasoning")) {
            // The whole item is a reasoning item: its content is not an answer.
        } else {
            const content = item && typeof item === "object" ? (item as Record<string, unknown>)["content"] : undefined;
            if (Array.isArray(content)) {
                for (const c of content) {
                    if (c && typeof c === "object" && typeof (c as Record<string, unknown>)["text"] === "string") {
                        if (!answerOnly || !isReasoningPart(c as Record<string, unknown>)) {
                            text += (c as Record<string, unknown>)["text"] as string;
                        }
                    }
                }
            }
        }
        return text;
    };
    /** Whether a serialized event must be rebuilt rather than forwarded: the
     *  retry's ids are rewritten in the parsed event, and a processor with
     *  nothing to strip forwards the original bytes, which would leave them
     *  untouched. */
    const retryRewritePending = (): boolean =>
        inRetry && (heldItemId !== undefined || heldOutputIndex !== undefined || heldResponseId !== undefined);
    /** While the retry stream feeds the client, the framing the FIRST attempt
     *  opened is still open: the retry's own created/added events would hand the
     *  client a second set of ids, so they are dropped. The retry's reasoning
     *  surface is suppressed with them: its items were never announced (their
     *  added is dropped), so forwarding their part frames would leak ids the
     *  client cannot resolve (#1061). Returns true when the event was consumed. */
    const retryFraming = (type: unknown): boolean => {
        if (!inRetry) return false;
        if (typeof type === "string" && type.startsWith("response.reasoning_summary_")) return true;
        return type === "response.created" || type === "response.output_item.added" || type === "response.content_part.added";
    };
    // #2328 Q2/Q4 — see the chat-pipe twin. Responses-specific extras: the
    // last completion-family status observed (a failed/incomplete status on a
    // "truncated" stream changes the diagnosis) and how many done-family
    // frames were still held for the degenerate-turn retry when the cut hit.
    const buildTruncationDiag = (cause: "eof" | "read-error", readError?: unknown): TruncationDiag => ({
        cause,
        classification: buf.length > 0 && tailLooksTerminal(buf, "responses") ? "terminal-bytes-unrecognized" : "no-terminal-seen",
        protocol: "responses",
        events: diagEvents,
        unparseableForwarded: diagUnparseable,
        bytes: diagBytes,
        lastEventTypes: [...diagLastTypes],
        eofBufferBytes: buf.length,
        ...(buf.length > 0 ? { eofBufferHead: buf.slice(0, 80).replace(/[\r\n]+/g, "\\n") } : {}),
        ...(responseStatus !== undefined ? { responseStatus } : {}),
        visibleChars: visibleTextChars,
        sawStrippedEcho,
        // #5951: the read error itself, so a cut that was not replayed names its
        // cause instead of only its classification.
        ...(cause === "read-error" && readError !== undefined ? { readError: describeReadError(readError) } : {}),
        ...(cause === "read-error" && readError !== undefined ? { readErrorCause: describeReadErrorCause(readError) } : {}),
        retryZeroByteCutSpent: truncationRetried,
        retryDegenerateSpent: degenerateRetries > 0,
        // #5951: see the chat-pipe twin — the responses lane has no reasoning-only
        // replay, so `replayAvailable` is the field that says so on a cut.
        replay: {
            replayAvailable: refetch !== undefined,
            sawReasoning,
            sawFunctionCall,
            openStreams: argStreams.size,
            forwardedAny,
            proseChars: proseAcc.length,
            fastPathChars,
            heldVisibleChars,
        },
        heldEvents: heldEvents.length,
        ...(upstreamMeta?.status !== undefined ? { upstreamStatus: upstreamMeta.status } : {}),
        ...(upstreamMeta?.contentType !== undefined ? { upstreamContentType: upstreamMeta.contentType } : {}),
        ...(safeDiagnosticId(upstreamMeta?.requestId) ? { upstreamRequestId: safeDiagnosticId(upstreamMeta?.requestId) } : {}),
        ...(safeDiagnosticId(upstreamMeta?.opencodeLogId) ? { upstreamLogId: safeDiagnosticId(upstreamMeta?.opencodeLogId) } : {}),
        ...(safeDiagnosticId(upstreamMeta?.cfRay) ? { upstreamCfRay: safeDiagnosticId(upstreamMeta?.cfRay) } : {}),
    });
    /** Every id the retry carries is rewritten onto the first attempt's, so the
     *  client's assembled item stays the one it already holds. */
    const rewriteRetryIds = (ev: Record<string, unknown>): void => {
        if (!inRetry) return;
        if (heldItemId !== undefined) ev["item_id"] = heldItemId;
        if (heldOutputIndex !== undefined) ev["output_index"] = heldOutputIndex;
        // `response.output_item.*` carries the item's identity nested as `item.id`
        // rather than `item_id`. The done event is released to the client, so
        // without this the client watches the item it holds be replaced.
        const item = ev["item"];
        if (heldItemId !== undefined && item && typeof item === "object") {
            (item as Record<string, unknown>)["id"] = heldItemId;
        }
        const resp = ev["response"];
        if (!resp || typeof resp !== "object") return;
        const r = resp as Record<string, unknown>;
        if (heldResponseId !== undefined) r["id"] = heldResponseId;
        const output = r["output"];
        if (heldItemId !== undefined && Array.isArray(output)) {
            for (const item of output) {
                if (item && typeof item === "object") (item as Record<string, unknown>)["id"] = heldItemId;
            }
        }
    };
    /** One-shot re-issue when a Responses turn reaches its completion with
     *  nothing visible: the tag-echo case, where the filter empties the only
     *  text the model emitted and the host aborts an empty completed turn.
     *  Returns true when the retry stream took over, in which case the caller
     *  drops the held done-family events AND the completion it came from. */
    const retryEmptyTurn = async (status: string | undefined): Promise<boolean> => {
        // #7666: budget is the configured degenerate count, NOT a shared
        // stream-level one-shot — the truncation re-issues keep their own
        // budget (see the chat-pipe twin).
        if (refetch === undefined || maxDegenerateRetries === 0) return false;
        if (degenerateRetries >= maxDegenerateRetries) return false;
        // #2303: same shape as the chat-pipe twin — visible prose ending in a
        // compression-draft closing tag with no function call is non-converged.
        // #2612: except when the request itself demands that shape (client
        // compaction summary instruction) — see the chat-pipe twin.
        const draftTail = (visibleTextChars > 0 || heldVisibleChars > 0) && !sawFunctionCall && endsWithDraftClose(proseAcc) && !requestExpectsProseSummary(requestText);
        // #3905: bare-announcement twin — see the chat-pipe twin above
        // (including why the detector reads answerProse, not proseAcc).
        const announceTail = !draftTail && (visibleTextChars > 0 || heldVisibleChars > 0) && !sawFunctionCall && endsWithAnnouncement(answerProse) && !requestExpectsProseSummary(requestText);
        const stalledTail = draftTail || announceTail;
        // #2756: same question as the chat-pipe twin — "did the host receive
        // ANSWER text?". Reasoning inlined into item.content[] (vLLM/
        // llama.cpp reasoning_text) and whitespace-only output_text (a bare
        // "\n\n") are not answers; reasoning-only turns already passed the
        // bare check below, but whitespace-only answer prose must also retry.
        // Real answer text still refuses the retry byte-for-byte.
        const answerChars = answerProse.trim().length;
        if (!stalledTail && (answerChars > 0 || sawFunctionCall)) return false;
        if (status !== "completed") {
            if (!sawFunctionCall && !stalledTail && answerChars === 0) log?.(`[plugin] degenerate terminal turn not retried (status ${status ?? "none"} is not completed): visibleTextChars=${visibleTextChars}, heldVisibleChars=${heldVisibleChars} (#2756)`);
            return false;
        }
        if (res.destroyed || res.writableEnded) return false;
        // A turn the model left genuinely bare — no reasoning, no stripped
        // echo — is the upstream's own empty answer, not a stall: re-issuing it
        // double-bills an empty completion (#732/#821 keep the same boundary in
        // the compress loop). A draft-tail turn delivered a full handoff draft:
        // precisely the stall signal.
        if (!sawReasoning && !sawStrippedEcho && !stalledTail) {
            log?.(`[plugin] degenerate terminal turn not retried (bare: no reasoning, no stripped echo): visibleTextChars=${visibleTextChars}, heldVisibleChars=${heldVisibleChars} (#2756)`);
            return false;
        }
        degenerateRetries += 1;
        const attemptNote = maxDegenerateRetries > 1 ? ` (attempt ${degenerateRetries}/${maxDegenerateRetries})` : " once";
        log?.(announceTail
            ? `[plugin] terminal turn is a bare announcement (ends mid-promise, no function call); retrying${attemptNote} with a continuation nudge (#3905)`
            : draftTail
              ? `[plugin] terminal turn ends with a compression-draft closing tag and no function call; retrying${attemptNote} with a continuation nudge (#2303)`
              : `[plugin] degenerate terminal turn (no visible output); retrying${attemptNote} with a continuation nudge (#732/#821)`);
        let next: ReadableStream<Uint8Array> | null = null;
        try {
            next = await refetch();
        } catch (e) {
            log?.(`[plugin] degenerate-terminal retry failed (${e instanceof Error ? e.message : String(e)}); passing the empty turn through`);
            return false;
        }
        if (!next) return false;
        // The turn is NOT over: the retry carries its own terminal, and a cut in
        // it must still raise the truncation signal (#721).
        sawTerminal = false;
        responseStatus = undefined;
        heldEvents = [];
        heldVisibleChars = 0;
        inRetry = true;
        // The first attempt's held filter state belongs to text the client never
        // saw (an emptying tag echo): the retry's content is filtered from
        // scratch, so a partial tag there cannot swallow its opening characters.
        tagFilter.flush();
        // The first attempt is terminal and its body is drained; close the
        // reader we are abandoning rather than leaving the socket held.
        try {
            await reader.cancel();
        } catch {
            /* already closed */
        }
        reader = next.getReader();
        decoder = new TextDecoder("utf-8");
        buf = "";
        return true;
    };
    interface RespArgStream {
        filter: TagEchoFilter;
        type: string;
        field: string;
        meta: Record<string, unknown>;
    }
    const argStreams = new Map<string, RespArgStream>();
    const argStreamFor = (type: string, field: string, ev: Record<string, unknown>) => {
        const id = typeof ev["item_id"] === "string" ? ev["item_id"] : String(ev["output_index"] ?? 0);
        const key = `${type}:${id}`;
        let s = argStreams.get(key);
        if (!s) {
            const meta: Record<string, unknown> = {};
            for (const k of ["item_id", "output_index", "summary_index"]) {
                if (ev[k] !== undefined) meta[k] = ev[k];
            }
            s = { filter: composeStreamFilters(createTagEchoFilterGated(onTagDrop, onResidueWarn, absorbInstructed, requestText), createBiliArtifactFilter(onBiliDrop)), type, field, meta };
            argStreams.set(key, s);
        }
        return s;
    };
    const argAnyPending = () => {
        for (const s of argStreams.values()) if (s.filter.pending()) return true;
        return false;
    };
    const flushArgTails = () => {
        let out = "";
        for (const s of argStreams.values()) {
            const tail = s.filter.flush();
            if (tail.length > 0) out += `data: ${JSON.stringify({ type: s.type, ...s.meta, [s.field]: tail })}\n\n`;
        }
        return out;
    };
    try {
        let pendingFinal: string | null = null;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                // #2171: an EOF with nothing client-visible yet is safely
                // re-issuable — try the one-shot retry before giving up.
                if (!hostOwnsTruncationRecovery && !sawTerminal && !res.destroyed && !res.writableEnded && (await retryZeroByteCut())) continue;
                // #2323: a CRLF/lone-CR whose final byte arrived last is held back
                // by the streaming normalizer; resolve it and re-drive the completed
                // event through the same path below before deciding truncation.
                const resolved = finalizeSseLineEndings(buf);
                if (resolved === buf) break;
                buf = "";
                pendingFinal = resolved;
            } else {
                if (value && value.length > 0) diagBytes += value.byteLength;
                pendingFinal = value && value.length > 0 ? decoder.decode(value, { stream: true }) : null;
            }
            if (pendingFinal !== null) {
                buf = normalizeSseLineEndings(buf + pendingFinal);
                let idx: number;
                while ((idx = buf.indexOf("\n\n")) !== -1) {
                    const rawEvent = buf.slice(0, idx);
                    buf = buf.slice(idx + 2);
                    const dataLines = rawEvent.split("\n").filter((l) => l.startsWith("data:"));
                    if (dataLines.length === 0) continue;
                    const jsonStr = dataLines.map((l) => l.slice(5).replace(/^ /, "")).join("\n").trim();
                    if (!jsonStr || jsonStr === "[DONE]") {
                        if (jsonStr === "[DONE]") {
                            diagEvents++;
                            diagPushType("[DONE]");
                            sawTerminal = true;
                        }
                        await write(rawEvent + "\n\n");
                        continue;
                    }
                    let ev: Record<string, unknown>;
                    try {
                        ev = JSON.parse(jsonStr) as Record<string, unknown>;
                    } catch {
                        diagEvents++;
                        diagUnparseable++;
                        diagPushType("unparseable");
                        // #2190: unparseable frames bypass every filter — audit them.
                        auditRawForward(rawEvent);
                        await write(rawEvent + "\n\n");
                        continue;
                    }
                    diagEvents++;
                    if (typeof ev["type"] === "string") diagPushType(ev["type"] as string);
                    const sample = usageFromSseEvent(ev);
                    if (sample) mergeUsageSample(acc, sample);
                    // #9320: event-line wins, data JSON type is the fallback (#549).
                    const type = sseEventLine(rawEvent) ?? ev["type"];
                    // #9054: track the highest output_index seen so the synthesized
                    // anchor message item lands AFTER every upstream item (next slot).
                    const outputIndexMeta = ev["output_index"];
                    if (typeof outputIndexMeta === "number" && outputIndexMeta > maxOutputIndex) maxOutputIndex = outputIndexMeta;
                    if (typeof type === "string") {
                        if (type.startsWith("response.reasoning")) sawReasoning = true;
                        if (type === "response.output_item.added" || type === "response.output_item.done") {
                            const item = ev["item"] as Record<string, unknown> | undefined;
                            const it = item?.["type"];
                            if (it === "function_call" || it === "custom_tool_call") sawFunctionCall = true;
                            if (it === "function_call") {
                                const key = typeof item?.["id"] === "string" && item["id"] ? item["id"] as string : `oi:${typeof ev["output_index"] === "number" ? ev["output_index"] as number : 0}`;
                                const wc = witnessedCalls.get(key) ?? { name: "", args: "", named: false };
                                if (typeof item?.["name"] === "string" && item["name"].length > 0) {
                                    wc.name = item["name"];
                                    wc.named = true;
                                }
                                if (typeof item?.["arguments"] === "string" && item["arguments"].length > 0) wc.args = item["arguments"];
                                witnessedCalls.set(key, wc);
                            }
                        }
                        const resp = ev["response"] as Record<string, unknown> | undefined;
                        if (resp && typeof resp["status"] === "string") responseStatus = resp["status"] as string;
                        if (!inRetry) {
                            // The ids the client holds are the first attempt's: the
                            // retry is reframed onto them (see rewriteRetryIds).
                            if (type === "response.created" && resp && resp["id"] !== undefined) heldResponseId = resp["id"];
                            if (type === "response.output_item.added") {
                                const added = ev["item"] as Record<string, unknown> | undefined;
                                if (added && added["id"] !== undefined) heldItemId = added["id"];
                                if (ev["output_index"] !== undefined) heldOutputIndex = ev["output_index"];
                            }
                        }
                    }
                    if (retryFraming(type)) continue;
                    // function_call_arguments.done carries tool arguments, not
                    // visible text: forwarded verbatim (#1039).
                    if (type === "response.function_call_arguments.done") {
                        const itemId = typeof ev["item_id"] === "string" && ev["item_id"] ? ev["item_id"] : `oi:${typeof ev["output_index"] === "number" ? ev["output_index"] as number : 0}`;
                        const wc = witnessedCalls.get(itemId) ?? { name: "", args: "", named: false };
                        if (typeof ev["arguments"] === "string") wc.args = ev["arguments"];
                        witnessedCalls.set(itemId, wc);
                        await write(flushArgTails() + rawEvent + "\n\n");
                        continue;
                    }
                    // #933: done-family events also carry full text payloads — strip those too.
                    // The done is not visible text to the degenerate-turn retry below, so it
                    // is stripped and released directly.
                    if (type === "response.reasoning_summary_part.done") {
                        // Unified ACP invariant: reasoning summaries are the
                        // thinking channel — byte-verbatim, no strip pass. The
                        // text still feeds proseAcc so degenerate-turn
                        // accounting sees it.
                        proseAcc += responsesEventText(ev);
                        await write(flushArgTails() + flushTail(rawEvent + "\n\n"));
                        continue;
                    }
                    if (type === "response.output_text.done" || type === "response.content_part.done" || type === "response.output_item.done") {
                        // HELD until the completion event decides the turn (see
                        // retryEmptyTurn): releasing it earlier would hand the
                        // client the echo's own text exactly when the retry is
                        // about to replace it.
                        // #2190: degenerate-close residue never trips RENDER_TAG_DETECT — check its shape too.
                        // Whole-field tool-call emission (m00885) — an absorb-instructed
                        // turn may answer as prose; drop the span, not just the tags.
                        // #9484: while the SHAPE machine is disarmed (egress plane
                        // on, switch off — the default) the echo-SHAPE flag and the
                        // shape-driven rebuild must not fire on echo SHAPE alone; the
                        // render-tag text rides through as visible prose and the
                        // degenerate gate sees it there. The EXACT-grammar channels
                        // (marker lines / bili artifacts) still strip and still set
                        // the flag — streaming parity.
                        const stripArmed = tagEchoStripArmed();
                        const dropEmission = stripArmed && absorbInstructed === true && containsToolCallEmissionText(jsonStr);
                        const exactHit = !stripArmed && (containsMarkerLineText(jsonStr) || containsBiliInternalText(jsonStr));
                        const hadEchoText = (stripArmed && (containsRenderTagText(jsonStr) || containsMarkerLineText(jsonStr) || containsBiliInternalText(jsonStr) || containsEchoResidue(jsonStr) || dropEmission)) || exactHit;
                        if (hadEchoText) sawStrippedEcho = true;
                        let evOut = ev;
                        let rebuild = hadEchoText || retryRewritePending();
                        if (rebuild) evOut = stripResponsesText(ev, dropEmission, requestText, !stripArmed);
                        rewriteRetryIds(evOut);
                        const doneText = responsesEventText(evOut, true);
                        heldVisibleChars += doneText.length;
                        answerProse += doneText;
                        proseAcc += doneText;
                        heldEvents.push(rebuild ? rebuildEvent(rawEvent, evOut) : rawEvent + "\n\n");
                        continue;
                    }
                    if (type === "response.output_item.added") {
                        // Everything still held belongs to items upstream opened
                        // before this frame, and strict clients require
                        // done(itemN) before added(itemN+1) — opencode v2 hard-
                        // errors on a new reasoning item while the previous one
                        // is still open (#1061). Flush tails first: a pending
                        // tag/arg tail belongs to the previous item's text and
                        // must precede that item's held done. heldVisibleChars
                        // is kept — flushed text still counts against the
                        // empty-turn gate.
                        let out = flushArgTails() + flushTail("");
                        for (const held of heldEvents) out += held;
                        heldEvents = [];
                        await write(out + rawEvent + "\n\n");
                        continue;
                    }
                    if (type === "response.completed" || type === "response.failed" || type === "response.incomplete") {
                        sawTerminal = true;
                        // #9484: see the done-family twin above — disarmed machine ⇒
                        // no echo-SHAPE rebuild, no "stripped" claim; the exact-
                        // grammar channels still strip and still set the flag.
                        const stripArmed = tagEchoStripArmed();
                        const dropEmission = stripArmed && absorbInstructed === true && containsToolCallEmissionText(jsonStr);
                        const exactHit = !stripArmed && (containsMarkerLineText(jsonStr) || containsBiliInternalText(jsonStr));
                        const hadEchoText = (stripArmed && (containsRenderTagText(jsonStr) || containsMarkerLineText(jsonStr) || containsBiliInternalText(jsonStr) || containsEchoResidue(jsonStr) || dropEmission)) || exactHit;
                        if (hadEchoText) sawStrippedEcho = true;
                        let rebuild = hadEchoText || retryRewritePending();
                        const evOut = rebuild ? stripResponsesText(ev, dropEmission, requestText, !stripArmed) : ev;
                        const response = evOut.response as Record<string, unknown> | undefined;
                        // Some providers send answer prose only in the final projection.
                        if (type === "response.completed" && !answerProse.trim() && Array.isArray(response?.output)) {
                            for (const item of response.output) {
                                if (item?.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) continue;
                                for (const part of item.content) {
                                    if ((part?.type === "output_text" || part?.type === "text") && typeof part.text === "string") answerProse += part.text;
                                }
                            }
                        }
                        if (await retryEmptyTurn(type === "response.completed" ? "completed" : undefined)) {
                            // The retry took over: this attempt's held family and
                            // its own completion frame are dropped together. Arg
                            // streams are empty here by construction — a function
                            // call would have blocked the retry via sawFunctionCall.
                            for (const s of argStreams.values()) s.filter.flush();
                            argStreams.clear();
                            heldEvents = [];
                            heldVisibleChars = 0;
                            replyItems.clear();
                            replyItemBytes.clear();
                            replyBytes = 0;
                            continue;
                        }
                        const tailFrame = flushTail("");
                        if (tailFrame.length > 0) await write(tailFrame);
                        const argTail = flushArgTails();
                        if (argTail.length > 0) await write(argTail);
                        for (const held of heldEvents) await write(held);
                        heldEvents = [];
                        heldVisibleChars = 0;
                        rewriteRetryIds(evOut);
                        if (!replySaved && (type === "response.completed" || citedPart) && reply && !replyDropped && !reply.discarded) {
                            // Full snapshots replace the parts they carry. Keep
                            // previously delivered text when a projection omits it.
                            const items = [...replyItems.entries()].sort(([a], [b]) => a - b);
                            const output = Array.isArray(response?.output) ? [...response.output] : [];
                            for (const [index, item] of items) {
                                const byId = item.id == null ? -1 : output.findIndex((candidate) => candidate?.id === item.id && candidate.type === item.type);
                                const positional = output[index];
                                const at = byId >= 0 ? byId : positional?.type === item.type && (positional.id == null || item.id == null) ? index : -1;
                                if (at < 0) {
                                    output.splice(Math.min(index, output.length), 0, item);
                                } else output[at] = mergeReplyItem(item, output[at], index);
                            }
                            const textKeys = new Map<unknown, string>();
                            const captureOutput = output.map((item, index) => {
                                if (item?.type !== "message" || !Array.isArray(item.content)) return item;
                                const clean = { ...item, content: item.content.filter(Boolean) };
                                const anchor = firstReplyPart;
                                const isCited = anchor && (anchor.itemId != null && item.id != null ? anchor.itemId === item.id : anchor.output === index);
                                if (isCited) {
                                    textKeys.set(clean, `responses_${anchor.output}_${anchor.content}`);
                                } else if (!anchor) {
                                    const at = item.content.findIndex((part: { type?: string; text?: string } | null | undefined) => isReplyTextPart(part) && typeof part?.text === "string" && part.text);
                                    if (at !== -1) textKeys.set(clean, `responses_${index}_${at}`);
                                }
                                return clean;
                            });
                            // Incomplete and failed replies only fold the published
                            // row below, but still need the full snapshot size check.
                            captureHandoffJson(reply, "responses", type === "response.completed"
                                ? { ...response, output: captureOutput }
                                : { output: captureOutput }, textKeys);
                            // A host may replace accumulated deltas with the terminal
                            // projection. Restore an omitted cited part there too.
                            if (response && citedPart && !reply.discarded) {
                                const anchor = citedPart;
                                const match = (item: Record<string, unknown> | undefined, index: number) =>
                                    item?.type === "message" && (anchor.itemId != null && item.id != null ? anchor.itemId === item.id : anchor.output === index);
                                const projected = Array.isArray(response.output) ? response.output : [];
                                const projectedIndex = projected.findIndex(match);
                                const mergedItem = output.find(match);
                                if (mergedItem && projectedIndex < 0) {
                                    response.output = output;
                                    rebuild = true;
                                } else if (mergedItem && Array.isArray(mergedItem.content) && mergedItem.content.some((part: unknown, at: number) => part !== projected[projectedIndex]?.content?.[at])) {
                                    response.output = projected.map((item, index) => index === projectedIndex ? mergedItem : item);
                                    rebuild = true;
                                }
                            }
                        }
                        // Hosts finish on this frame, before EOF settles billing and late usage.
                        if (session && acc.inputTokens !== undefined && acc.inputTokens > 0) {
                            const credit = session.stats.compressCreditTokens ?? 0;
                            recordContextObservation(session, Math.max(0, acc.inputTokens - credit), credit > 0 ? "estimate" : "usage");
                            markDirty(session);
                        }
                        if (reply && (type === "response.completed" || citedPart)) {
                            if (citeEvent(evOut)) rebuild = true;
                        }
                        if (type !== "response.completed") reply?.discard();
                        if (type === "response.completed" && !replySaved) {
                            replySaved = true;
                            reply?.save();
                            // #9054: the wire anchor rides its own item just BEFORE
                            // the terminal event, so the client's incremental cut forks at the
                            // ledger's real last row whatever the reply's content type. A reply
                            // ending on a tool-call / reasoning part carries no text and no res
                            // tag, so without this anchor the next request's probe forks stale
                            // (the res tag sticks on the last TEXT row — stale-anchor 500 on
                            // every resend). #9470: the anchor rides a REASONING item (folded
                            // thinking pane) — a message item renders as a separate visible
                            // entry interleaving with the tool calls and breaks the host's
                            // auto-fold/grouping. Mirrors core.ts streaming
                            // emitReasoning(anchorTag) and
                            // the chat pipe's synthetic tail (#9051); this responses plugin pipe
                            // was the one STREAMING emission site #9041 missed (the
                            // non-streaming pipePluginJson path carries a parallel
                            // pre-existing gap, tracked separately), so dsh/opencode/pi/omp
                            // IR streaming all cut stale. cite=false: the anchor is a
                            // bili-rendered control tag, never a reply part to capture or cite.
                            // Nested inside the !replySaved guard so a rule-violating upstream
                            // that repeats response.completed emits the anchor exactly once.
                            if (!replyDropped && !reply?.discarded) {
                                const anchorTag = reply?.anchorTag() ?? null;
                                if (anchorTag !== null) {
                                    await write(buildReasoningItemSequence(`rs_bili-anchor_${Date.now()}`, maxOutputIndex + 1, anchorTag).toString("utf8"), false);
                                }
                            }
                        }
                        await write(rebuild ? rebuildEvent(rawEvent, evOut) : rawEvent + "\n\n", false);
                        continue;
                    }
                    if (type === "response.output_text.delta" && typeof ev["delta"] === "string") {
                        const delta = ev["delta"] as string;
                        if (delta.length === 0) {
                            await write(rawEvent + "\n\n");
                            continue;
                        }
                        // Whole-field emission head (m00885): the filter's
                        // field-start hold must see the first bytes. Degenerate
                        // close (#2190) rides the same routing.
                        if (!retryRewritePending() && !mayStartRenderTag(delta) && !mayStartMarkerLine(delta) && !mayStartBiliInternal(delta) && !mayStartDegenerateRenderTag(delta) && !(absorbInstructed === true && mayStartToolCallEmission(delta)) && !tagFilter.pending()) {
                            proseAcc += delta;
                            visibleTextChars += delta.length;
                            fastPathChars += delta.length;
                            answerProse += delta;
                            appendReplyDelta(ev, delta);
                            // #2190: residue audit — see the twin above.
                            if (delta.length > 0 && containsEchoResidue(delta)) loggerLog("warn", `[tag-echo] fast path forwarded echo-residue-shaped bytes (#2190): ${delta.slice(0, 80).replace(/\n/g, " ")}`);
                            await write(rawEvent + "\n\n");
                            continue;
                        }
                        const clean = tagFilter.push(delta);
                        lastDeltaMeta = { item_id: ev["item_id"], output_index: ev["output_index"], content_index: ev["content_index"] };
                        if (!inRetry && heldItemId === undefined && ev["item_id"] !== undefined) {
                            heldItemId = ev["item_id"];
                            heldOutputIndex = ev["output_index"];
                        }
                        if (clean.length === 0) {
                            sawStrippedEcho = true;
                            continue;
                        }
                        visibleTextChars += clean.length;
                        proseAcc += clean;
                        answerProse += clean;
                        if (clean === delta && !retryRewritePending()) {
                            appendReplyDelta(ev, clean);
                            await write(rawEvent + "\n\n");
                            continue;
                        }
                        const rebuilt = { ...ev, delta: clean };
                        rewriteRetryIds(rebuilt);
                        appendReplyDelta(rebuilt, clean);
                        await write(rebuildEvent(rawEvent, rebuilt));
                        continue;
                    }
                    // Reasoning summary deltas are the thinking channel —
                    // byte-verbatim under the unified ACP invariant (never
                    // filtered). Function_call argument deltas are user intent
                    // and pass through verbatim (#1039), falling into the
                    // generic rawEvent write below.
                    if (type === "response.reasoning_summary_text.delta" && typeof ev["delta"] === "string") {
                        const v = ev["delta"] as string;
                        appendReplyDelta(ev, v, true);
                        if (v.length > 0) proseAcc += v;
                        await write(rawEvent + "\n\n");
                        continue;
                    }
                    // #2248: raw exit — unrecognized event types never enter the
                    // filter. Tool-call argument streams are user intent (#1039)
                    // and are excluded from the audit.
                    if (!responsesFrameHasToolCalls(ev)) auditRawForward(rawEvent);
                    await write(rawEvent + "\n\n");
                }
            }
            if (done) break;
            if (res.destroyed || res.writableEnded) break;
        }
        // Stream cut without a done-family event: flush whatever the tag
        // filter still holds so prose is never silently lost.
        if (!res.destroyed && !res.writableEnded) {
            const rest = flushArgTails() + flushTail("");
            if (rest.length > 0) await write(rest);
        }
        maybeWarnDegenerate();
        maybeWarnProtocolFragment();
        maybeWarnPhantomAttachments();
        maybeSummarizeStrips();
        settleUsage();
        settleWitnesses();
        // #721 → #2563: never leave the stream hanging on a missing done-family
        // event. Permitlist hosts (pi) get the raw cut for their native
        // classifier; everyone else gets the in-band error frame.
        if (!sawTerminal && !res.destroyed && !res.writableEnded) {
            if (session) noteTruncatedUpstream(session, "responses", "eof");
            emitUpstreamTruncation(res, "responses", false, log, buildTruncationDiag("eof"), transparentTruncationApplies(session));
            return;
        }
    } catch (e) {
        settleUsage();
        maybeSummarizeStrips();
        settleWitnesses();
        // #8856 (review P1-1): same rule as the chat pipe — the owner's
        // citation-tag assertion is a hard fault, never an upstream-read failure.
        if (e instanceof EgressInvariantFaultError) throw e;
        // #9130 ruling: the full-table-load assertion is a hard fault — same rule as
        // the chat lane, never an in-band "stream error" frame over HTTP 200.
        if (e instanceof EgressFullTableLoadError) throw e;
        // 2026-12-22 (rule 0 — 兜底移除, owner ruling "eg mode: failure is failure",
        // #9061 batch-3): an eg-mode egress recording fault is a hard fault —
        // rethrow it (same rule as the citation-tag assertion above) so the top-level
        // handler answers it loudly, instead of the "upstream read failed" branch
        // below misattributing it as a transport error. Marked at the save() throw
        // site, so only egress faults land here.
        if (egressPlaneGateOn() && isEgressRecordingFault(e)) throw e;
        if (res.destroyed || res.writableEnded) {
            log?.("client aborted mid-stream");
            // #5293: same as the chat lane — record the pre-abort anchor for the post-resume re-anchor.
            if (session) noteAbortedTurn(session);
            return;
        }
        // #721: upstream read failed while the client is still connected —
        // deliver the in-band truncation signal instead of rethrowing into
        // the top-level handler, which would close the stream bare. Flush
        // held tag tails first so partial prose is never silently lost.
        try {
            const rest = flushArgTails() + flushTail("");
            if (rest.length > 0) await write(rest);
        } catch {
            /* client half-gone; the emission below is best-effort too */
        }
        loggerLog("warn", `[plugin] upstream stream read failed (responses): ${String(e instanceof Error ? e.message : e)} — truncation signal path`);
        if (session) noteTruncatedUpstream(session, "responses", "read-error");
        emitUpstreamTruncation(res, "responses", false, log, buildTruncationDiag("read-error", e), transparentTruncationApplies(session));
        return;
    } finally {
        reply?.foldEarly();
        reader.releaseLock();
        res.end();
    }
}

// #9320: the Responses SSE frame parser must read the `event:` line. The
// OpenAI Responses wire signals every frame (including the terminal) via the
// SSE `event:` field, and the data JSON on those frames carries NO `type`
// field. Reading only `data:` (the old behavior) made every event-line-only
// upstream invisible: response.completed was never recognized, reply.save()
// never fired, the deferred req batch was discarded by finalizeStream(false),
// and the egress flow stayed empty — so the next turn's compress window fell
// back to the raw pre-record (id="") rows and every range "cannot be anchored".
// Mirrors the kernel loop's precedence (adapter-responses.ts extractEventType):
// the explicit `event:` line wins; the data JSON `type` is the fallback for
// pure-data frames (#549).
function sseEventLine(rawEvent: string): string | null {
    for (const l of rawEvent.split("\n")) {
        if (l.startsWith("event:")) return l.slice(6).trim();
    }
    return null;
}

// The pipes can release a batch of synthetic tails, held snapshots and raw
// events at once. Splice only at the final write, after filtering and retry
// reframing, without changing the captured text or counting the tag as prose.
function mapReplyEvents(frames: string, edit: (event: Record<string, unknown>) => boolean): string {
    return frames.split("\n\n").map((raw) => {
        const data = raw.split("\n").filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
        if (!data.trimStart().startsWith("{")) return raw;
        let event: Record<string, unknown>;
        try { event = JSON.parse(data); } catch { return raw; }
        return edit(event) ? rebuildEvent(raw, event).slice(0, -2) : raw;
    }).join("\n\n");
}

function chatCitationSlot(event: Record<string, unknown>, protocol: string): [Record<string, unknown>, string] | undefined {
    if (protocol === "anthropic") {
        const part = (event.type === "content_block_delta" ? event.delta : event.type === "content_block_start" ? event.content_block : undefined) as Record<string, unknown> | undefined;
        if ((part?.type === "text_delta" || part?.type === "text") && typeof part.text === "string" && part.text) return [part, "text"];
    } else if (protocol === "google") {
        const candidate = Array.isArray(event.candidates) && event.candidates.find((c, i) => (c?.index ?? i) === 0);
        const parts = candidate?.content?.parts;
        const part = Array.isArray(parts) && parts.find((p) => p?.thought !== true && typeof p?.text === "string" && p.text);
        if (part) return [part, "text"];
    } else if (protocol === "openai") {
        const choice = Array.isArray(event.choices) && event.choices.find((c, i) => (c?.index ?? i) === 0);
        if (typeof choice?.delta?.content === "string" && choice.delta.content) return [choice.delta, "content"];
    }
}

function rebuildEvent(rawEvent: string, ev: Record<string, unknown>): string {
    const lines = rawEvent.split("\n");
    let replaced = false;
    const out: string[] = [];
    for (const l of lines) {
        if (l.startsWith("data:")) {
            // Multi-line data payloads (never emitted by real upstreams, but
            // tolerated by the parser) collapse into the single rebuilt line —
            // leaving the extra data lines would fuse two JSON payloads.
            if (replaced) continue;
            replaced = true;
            out.push(`data: ${JSON.stringify(ev)}`);
            continue;
        }
        out.push(l);
    }
    return replaced ? out.join("\n") + "\n\n" : `data: ${JSON.stringify(ev)}\n\n`;
}

// Plugin-passthrough parity for the Gemini wire: strip the model prose that
// lives in `candidates[*].content.parts[*].text` — both plain text parts and
// `thought:true` reasoning parts share that one field. Mirrors
// stripOpenaiChatText / stripAnthropicText; mutates in place (the returned
// reference is the input's).
function stripGoogleChunk<T>(obj: T, drop: boolean = false, requestText?: string, exactOnly = false): T {
    if (!obj || typeof obj !== "object") return obj;
    const o = obj as Record<string, unknown>;
    const candidates = o["candidates"];
    if (!Array.isArray(candidates)) return obj;
    o["candidates"] = candidates.map((c) => {
        if (!c || typeof c !== "object") return c;
        const cand = c as Record<string, unknown>;
        const content = cand["content"];
        if (!content || typeof content !== "object") return c;
        const cont = content as Record<string, unknown>;
        if (!Array.isArray(cont["parts"])) return c;
        return {
            ...cand,
            content: {
                ...cont,
                parts: (cont["parts"] as unknown[]).map((p) => {
                    if (!p || typeof p !== "object") return p;
                    const part = p as Record<string, unknown>;
                    // #1960/KDD#10: ordinary text can carry a signature too.
                    return part["thought"] !== true
                        && !(typeof part["thoughtSignature"] === "string" && part["thoughtSignature"].length > 0)
                        && typeof part["text"] === "string"
                        ? { ...part, text: stripAcpTags(part["text"], drop, requestText, exactOnly) }
                        : p;
                }),
            },
        };
    });
    return obj;
}

// Without `alt=sse` a Gemini streaming response is a JSON ARRAY of the same
// chunk objects, so the non-stream strip applies to each element as well.
function stripGoogleText<T>(obj: T, drop: boolean = false, requestText?: string, exactOnly = false): T {
    if (Array.isArray(obj)) {
        obj.forEach((c) => {
            stripGoogleChunk(c, drop, requestText, exactOnly);
        });
        return obj;
    }
    return stripGoogleChunk(obj, drop, requestText, exactOnly);
}

export async function pipePluginJson(
    stream: ReadableStream<Uint8Array>,
    res: import("node:http").ServerResponse,
    session?: Session,
    protocol?: WireProtocol,
    upstreamOrigin?: string,
    // m00885 provenance gate: the request body carried the kernel's
    // "[ACP absorb]" instruction. Off ⇒ whole-field tool-call text in the
    // JSON body is legitimate prose and survives the strip.
    absorbInstructed?: boolean,
    // m00885: echoed (user-requested verbatim) emission spans survive.
    requestText?: string,
    reply?: HandoffReply,
): Promise<void> {
    // Also serves proxy-mode JSON responses that skipped compress injection
    // (#460 residual) — pass no session there so usage accounting stays off.
    const reader = stream.getReader();
    const chunks: Buffer[] = [];
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.length > 0) chunks.push(Buffer.from(value));
        }
    } catch (e) {
        // #411: a non-stream body cut mid-read has nothing parseable left, but
        // the response must still end and a client cancel must not surface as
        // a context-free error.
        if (!res.writableEnded) res.end();
        if (res.destroyed || res.writableEnded) return;
        throw e;
    }
    reader.releaseLock();
    const text = Buffer.concat(chunks).toString("utf8");
    let json: Record<string, unknown> | undefined;
    let mutated = false;
    try {
        json = JSON.parse(text) as Record<string, unknown>;
        const usage = json["usage"] as Record<string, unknown> | undefined;
        let sawInputSample = false;
        if (session && usage) {
            const input = num(usage["prompt_tokens"]) ?? num(usage["input_tokens"]);
            if (input !== undefined) {
                const cached =
                    num((usage["prompt_tokens_details"] as Record<string, unknown> | undefined)?.["cached_tokens"]) ??
                    num((usage["input_tokens_details"] as Record<string, unknown> | undefined)?.["cached_tokens"]) ??
                    num(usage["cache_read_input_tokens"]) ??
                    // #779: DeepSeek-style top-level field (openai wire)
                    num(usage["prompt_cache_hit_tokens"]);
                const creation = num(usage["cache_creation_input_tokens"]);
                applyUsageSample(session, {
                    inputTokens: input,
                    outputTokens: num(usage["completion_tokens"]) ?? num(usage["output_tokens"]),
                    cachedTokens: cached,
                    creationTokens: creation,
                    declaredInclusive: declaredInclusiveFromUsage(usage),
                }, protocol, upstreamOrigin);
                markDirty(session);
                sawInputSample = true;
            }
        }
        // Gemini reports its usage in a top-level `usageMetadata` instead of
        // `usage` (same object on a non-streaming body as on an SSE chunk) —
        // feed it too, so a `:generateContent` turn also anchors
        // lastInputTokens for the nudge/fit decisions.
        if (session && !usage) {
            const sample: UsageSample = {};
            for (const chunk of (Array.isArray(json) ? json : [json])) {
                if (!chunk || typeof chunk !== "object") continue;
                const chunkSample = googleUsageSample(chunk);
                if (chunkSample) mergeUsageSample(sample, chunkSample);
            }
            if (sample.inputTokens !== undefined) {
                applyUsageSample(session, sample, protocol, upstreamOrigin);
                markDirty(session);
                sawInputSample = true;
            }
        }
        // #1595: parsed success body carrying no input usage report — name it.
        if (session && !sawInputSample) {
            diagnoseSuccessWithoutUsage(session, "plugin-json");
            releaseNudgeHold(session);
        }
        // #1685: a non-streaming plugin response still carries the model's
        // complete tool calls — same witness feed as the SSE pipes, from the
        // one full-body parse this path already does. Observe-only (#1039).
        if (session) recordJsonToolWitnesses(session.id, json, protocol);
    } catch { /* non-JSON body — forward verbatim */ }
        // #2190: degenerate-close residue never trips RENDER_TAG_DETECT — check its shape too.
        // m00885: an absorb-instructed turn may answer with a whole-field
        // tool-call emission written as prose — the raw-body probe is
        // escape-tolerant so it fires on the serialized JSON too.
        // #9484: the whole-body strip rides the same gate as the streaming
        // machine — disarmed (egress plane on, switch off) ⇒ the SHAPE machine
        // is off (no emission probe, no render-tag guess — review n2), but the
        // exact-grammar channels (marker lines / bili artifacts) still strip,
        // streaming parity.
        const stripArmed = tagEchoStripArmed();
        const dropEmission = stripArmed && absorbInstructed === true && containsToolCallEmissionText(text);
        if (json && ((stripArmed && (dropEmission || containsRenderTagText(text) || containsMarkerLineText(text) || containsBiliInternalText(text) || containsEchoResidue(text))) || (!stripArmed && (containsMarkerLineText(text) || containsBiliInternalText(text))))) {
        // #206 parity for the non-streaming plugin path: the compress loop's
        // JSON branch strips render tags from every round; a verbatim plugin
        // JSON response would re-feed the model's tag echoes. Strips mutate in
        // place, so this composes with the #408 usage backfill above — one
        // parse, one reserialize.
        const exactOnly = !stripArmed;
        json = protocol === "responses" ? stripResponsesText(json, dropEmission, requestText, exactOnly)
            : protocol === "anthropic" ? stripAnthropicText(json, dropEmission, requestText, exactOnly)
            : protocol === "google" ? stripGoogleText(json, dropEmission, requestText, exactOnly)
            : stripOpenaiChatText(json, dropEmission, requestText, exactOnly);
        mutated = true;
    }
    if (json && !res.destroyed) {
        captureHandoffJson(reply, protocol, json);
        reply?.save();
        const tag = reply?.citation();
        if (tag && prependAcpTagToWire(json, protocol, tag)) mutated = true;
        // #9336: the non-streaming twin of the streaming pipe's terminal write
        // (and of relay.ts's non-streaming branch) must append the wire anchor too.
        // Without it a non-streaming plugin-lane client never gets a fork point:
        // its warm resend has nothing to echo, so it can never take the
        // incremental path — on affected server versions this 500s and wedges
        // the session (on master it falls back to full parse instead).
        const anchor = reply?.anchorTag();
        if (anchor != null && appendAnchorToWire(json, protocol, anchor)) mutated = true;
    }
    if (mutated && json) {
        res.end(Buffer.from(JSON.stringify(json), "utf8"));
        return;
    }
    res.end(text);
}

/** #1685 witness feed for non-streaming plugin responses: pull every complete
 *  tool call out of the parsed body, per wire protocol, and ring-record it.
 *  Names/arguments here are final (no streaming fragments). */
function recordJsonToolWitnesses(sessionId: string, json: Record<string, unknown>, protocol: WireProtocol | undefined): void {
    try {
        if (protocol === "anthropic") {
            const content = json["content"];
            if (!Array.isArray(content)) return;
            for (const block of content) {
                if (!block || typeof block !== "object") continue;
                const b = block as Record<string, unknown>;
                if (b["type"] !== "tool_use") continue;
                if (typeof b["name"] !== "string" || b["name"].length === 0) continue;
                recordToolWitness(sessionId, b["name"], b["input"] !== null && b["input"] !== undefined ? b["input"] as Record<string, unknown> : "");
                // #4580: anthropic tool_use ids are the ids Claude Code stamps
                // on its MCP tools/call — ring them for routing.
                if (typeof b["id"] === "string" && b["id"].length > 0) recordToolUseId(b["id"], sessionId);
            }
            return;
        }
        if (protocol === "responses") {
            const output = json["output"];
            if (!Array.isArray(output)) return;
            for (const item of output) {
                if (!item || typeof item !== "object") continue;
                const o = item as Record<string, unknown>;
                if (o["type"] !== "function_call") continue;
                if (typeof o["name"] !== "string" || o["name"].length === 0) continue;
                recordToolWitness(sessionId, o["name"], typeof o["arguments"] === "string" ? o["arguments"] : "");
                // #4580: responses function_call ids double as per-call ids.
                const rcId = o["call_id"] ?? o["id"];
                if (typeof rcId === "string" && rcId.length > 0) recordToolUseId(rcId, sessionId);
            }
            return;
        }
        if (protocol === "google") {
            const candidates = json["candidates"];
            if (!Array.isArray(candidates)) return;
            for (const cand of candidates) {
                if (!cand || typeof cand !== "object") continue;
                const content = (cand as Record<string, unknown>)["content"];
                if (!content || typeof content !== "object") continue;
                const parts = (content as Record<string, unknown>)["parts"];
                if (!Array.isArray(parts)) continue;
                for (const p of parts) {
                    if (!p || typeof p !== "object") continue;
                    const fc = (p as Record<string, unknown>)["functionCall"];
                    if (!fc || typeof fc !== "object") continue;
                    const f = fc as Record<string, unknown>;
                    if (typeof f["name"] !== "string" || f["name"].length === 0) continue;
                    recordToolWitness(sessionId, f["name"], f["args"] !== null && f["args"] !== undefined ? f["args"] as Record<string, unknown> : "");
                }
            }
            return;
        }
        const choices = json["choices"];
        if (!Array.isArray(choices)) return;
        for (const choice of choices) {
            if (!choice || typeof choice !== "object") continue;
            const message = (choice as Record<string, unknown>)["message"];
            if (!message || typeof message !== "object") continue;
            const toolCalls = (message as Record<string, unknown>)["tool_calls"];
            if (!Array.isArray(toolCalls)) continue;
            for (const tc of toolCalls) {
                if (!tc || typeof tc !== "object") continue;
                const fn = (tc as Record<string, unknown>)["function"];
                if (!fn || typeof fn !== "object") continue;
                const f = fn as Record<string, unknown>;
                if (typeof f["name"] !== "string" || f["name"].length === 0) continue;
                recordToolWitness(sessionId, f["name"], typeof f["arguments"] === "string" ? f["arguments"] : "");
                // #4580: chat-completions tool_calls ids double as per-call ids.
                const tcId = (tc as Record<string, unknown>)["id"];
                if (typeof tcId === "string" && tcId.length > 0) recordToolUseId(tcId, sessionId);
            }
        }
    } catch {
        /* observe-only: a malformed body must not break forwarding */
    }
}

export function _resetPluginStateForTest(): void {
    conversations.clear();
    for (const session of listSessions()) delete session.transient?.pluginMessages;
    pendingRegisters.length = 0;
    registeredIds.clear();
    pluginRuntimeTable.clear();
    pluginRuntimeByConversation.clear();
    warnedNoModelRequests.clear();
}

export function _rememberedForTest(): ReadonlyMap<string, NonNullable<NonNullable<Session["transient"]>["pluginMessages"]>> {
    return new Map(listSessions().flatMap((session) => session.transient?.pluginMessages
        ? [[session.id, session.transient.pluginMessages] as const] : []));
}
