// #1440 P2 cut 3: proxy request pipeline (handle) extracted verbatim from src/server.ts — pure move, zero behavior change.

import http from "node:http";
import { Readable } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { defaultPrompts, type CompressionCore, type Config, type CoreMessage, type PackSurface, type Prompts } from "acp-kernel";
import { conversationSignalAnthropic, conversationSignalGoogle, conversationSignalOpenai, conversationIdentityResponses, conversationSignalResponses, googleSystemText, responsesToCore, type AnthropicRequestBody, type GoogleRequestBody, type OpenAIRequestBody, type ResponsesRequestBody } from "acp-kernel/wire";
import { resolveCompress, resolveCompressPrompts, resolveCompressSurfaceDetailed, resolveRequestConfig, type CompressSettings } from "../compress-settings.js";
import { storeUnpromptedGate } from "../unprompted-gate.js";
import { FALLBACK_EFFECTIVE_WINDOW_FLOOR, findRoute, findRouteKey, lookupContextLimit, resolveConfiguredOutputLimit, resolveCompressProtocol, resolveDeclaredProtocol, resolveModelEntry, type ProxyOptions } from "../config.js";
import { resolveProxyDecision } from "../upstream-proxy.js";
import { bundledSnapshotOutputLimit, contextFromRegistry, peekRegistryContext, peekRegistryPriceProfile } from "../registry.js";
import { stampBillingPrice } from "../billing.js";
import { recordClientUa } from "../client-ua-registry.js";
import { codexAlignedWindow, codexWindowNetsOutputHeadroom } from "../codex-models.js";
import { DecodedRequestAdmission, DecodedRequestBusyError } from "../request-body-budget.js";
import { hostIdForLog, maskHeadersForLog, maskUrlForLog, maskUrlsInText } from "../log-mask.js";
import { bodyMightCarryImages, buildIncomingImageIndex, pruneRetrieveImgExports, refreshIncomingImageIndex, refreshIncomingImageIndexFromCores, type IndexedImage } from "../image-restore.js";
import { durableMessageToolPaths, withDurableProtection } from "../durable-message-guards.js";
import { biliToolsDeclaredOnWire, countBiliToolUses, declaresMcpBiliToolsOnWire, evaluateSelfHealRound, pluginLaneDegraded, pluginLaneRestore } from "../session-self-heal.js";
import { acquireInFlight, getSessionAsync, hasProcessedState, markDirty, peekSession, releaseInFlight, storeEffectiveConfig, tickPostRebuildAnchor, withSessionLock, type Session } from "../session.js";
import { buildCompressSystemPrompt } from "../compress-tool.js";
import { storeEffectiveSearchPlanAware } from "../decompress-shared.js";
import { externalSummaryEnabled, messageTimestampSections } from "../external-summary-surface.js";
import { estimateRawBodyTokens } from "../preflight.js";
import { gcDumpDirIfConfigured } from "../state-gc.js";
import { countImagesInRawBody, imageTokensInParsedBody } from "../image-tokens.js";
import { APIG_RESIGN_CREDENTIAL_HEADER, APIG_RESIGN_HEADER, APIG_RESIGN_SCHEME, clearSignedRefusal, decodeApigCredential, inboundSignedScheme, recordSignedRefusal, signedRefusal } from "../apig-resign.js";
import { conflictScanEnabled, isDesignBenign, scanClientPlugins, sniffScanClient } from "../thirdparty-scan.js";
import { recordConflict } from "../conflict-watch.js";
import { getStore } from "../persist.js";
import { enterSessionContext, log as loggerLog } from "../logger.js";
import { isCodexHost, replaceBiliCompactionItems } from "../codex-compact.js";
import { attachClientEntrySections, attachCodexPromptForge, runClientEntry } from "./client-entry.js";
import { wsAnchoredPayload } from "./snapshot-render.js";
import { emitPreflightError } from "../stream-error.js";
import { agentProviderRecipes } from "../agent-providers.js";
import { affinityToken, claudeAnthropicPersonaOrderApplies, conversationHeaderSource, claudeSubagentAgentId, claudeSubagentSplit, claudeSubagentLaneTokenOf, clientConversationHeader, codexTurnIdentity, dshPersonaFingerprintApplies, instructionsFingerprintApplies, kimiMetadataUserId, openaiSystemTextForPersona, preferPromptCacheKeyIdentity, preferZedThreadIdIdentity, qoderSideTaskConversation, zcodeMemoryConversation } from "../session-id.js";
import { preferKiroConversationIdentity } from "../kiro.js";
import { personaConversationOrder, type SessionOrderResolution } from "../session-resolve.js";

/** #5686: fork visibility on the server side. The raw stamped id is the
 *  steady state (silent); a #5095 lane-token derived lane is the incident
 *  class → warn level. */
function onSessionResolveEvent(rawId: string, r: SessionOrderResolution): void {
    if (!r.action.startsWith("derived-")) return;
    loggerLog("warn", `[session-resolve] ${r.action}: ${rawId} -> ${r.key}${r.reason !== undefined ? ` (${r.reason})` : ""}`);
}
import { prefixAffinity, describeResumeMiss, type AnonymousAffinity } from "../prefix-affinity.js";
import { buildAnonymousProvenance, type AnonymousProvenance } from "../anon-provenance.js";
import { maybeAdoptForkBlocks, maybeAdoptResume, maybeAdoptDerivedFork } from "../fork-adoption.js";
import { maybeAdoptLegacyForkLane } from "../legacy-fork-adopt.js";
import { threadsBetaToDecline } from "./threads-lane.js";
import { resetResponsesWireTail } from "./responses-delta-lane.js";
import { clearEgressPending } from "./egress-pending.js";
import { resolveClaudeTranscriptLineage } from "../claude-transcript-lineage.js";
import { opencodeForkParent } from "../opencode-fork-lineage.js";
import { comparableHistory, consumePluginRegisterFor, PLUGIN_PURPOSE_CONVERSATION, pluginAgentHeader, pluginCompressionProxyHeader, pluginConversationHeader, pluginHeadersMatchModel, pluginPurposeHeader, pluginReportedContextWindow, pluginReportedMaxOutput, pluginReportedModel, pluginRequestAgentHeader, pluginRuntimeInfoFor, pluginRuntimeInfoForConversation, preparePluginWireMetadata, publicForkInputCheck, recordChainVerdict, recordPluginSession, rememberPluginMessages, resolveConversation, runtimeConversationId, takePendingPluginRegister } from "../plugin.js";
import { scheduleAffinityPersist } from "../affinity-persist.js";
import { evaluateChain, extractChainCarriers } from "../chain-checkpoint.js";
import { BILI_PASSTHROUGH_HEADER, BILI_PLUGIN_BYPASS_HEADER, isLoopbackAddress, normalizeUpstreamOrigin, provenCompletionReserve, reserveOutputHeadroom, resolveOutputHeadroomCap, shouldReserveOutputHeadroom, type WireProtocol } from "../util.js";
import { checkTunnelDestination, tunnelAllowlistFromEnv } from "../tunnel-guard.js";
import { resolveCompatDropFields } from "../compat-drop.js";
import { unwrapCommandcodeBody, type CommandcodeEnvelopeMeta } from "../commandcode-wire.js";
import { ZED_PROVIDER_PROTOCOL, ZED_PROVIDERS, unwrapZedEnvelope, type ZedEnvelopeMeta, type ZedProvider } from "../zed-wire.js";
import { DecompressedTooLargeError, decodeRequestBody, IngestBodyTooLargeError } from "../content-encoding.js";
import { matchModelEndpoint } from "../model-endpoints.js";
import { autoModeForgeEnabled, dshAuthoredCompactionEnabled, egressPlaneGateOn, imageRescaleEnabled, limitsDecodedBytes as knobLimitsDecodedBytes, limitsIngestBytes as knobLimitsIngestBytes, noInjectTool as knobNoInjectTool, pluginBypassOverride, rawDumpDir as knobRawDumpDir } from "../knobs.js";
import { buildForgeResponse, classifierForgeVariant, estimateCjkTokens, isAutoModeClassifier, requestText, summarizeAction } from "../auto-mode-forge.js";
import { extractConversationId, isV1BackgroundSideRequest, isV1InternalRequest, unwrapV1Internal } from "../v1internal.js";
import { anthropicBetaContextWindow, anthropicBetaMessageThreads, BILI_HOP_HEADER, capRegistryWindowByStandard, expandedContextSuffixWindow, launcherContextWindow, launcherMaxOutput, noteUnresolvedModelSession, noteWindowSource, UNRESOLVED_MODEL_SESSION_THRESHOLD } from "./context-window.js";
import { NO_IDENTITY_EGRESS_MESSAGE, NO_IDENTITY_MESSAGE, safeSessionId } from "./headers.js";
import { demoteGate, hasLeakedBiliToolsOnly, hasSingleShotBudget, isAudioOutputCall, isAuxiliarySidecarByHeaders, isClaudeCodeTitleRequest, isCodebuddyAuxPurpose, isDshAutoReviewRequest, isDshSingleShotSidecar, isDshTitleRequest, isMcodeOneShotAuxRequest, isMcodeTitleRequest, isOpencodeTitleRequest, isResponsesServerToolSingleShot, isServerToolUtilityCall, isSideRequest, isStructuredOutputCall, isZcodeAuxRequest, resolveSideLane, restoreOutputBudget, sideRequestGuard, stripLeakedBiliTools } from "./side-request.js";
import { DSH_COMPACT_HEADER, DSH_COMPACTION_SHAPE_MSGS, DSH_REFUSAL_STORM_LOG_EVERY, detectPassthroughDshCompactionCall, dshCompactionRefusal, dshCompactHeaderDeclared, dshPassthroughGuardStats, isDshCompactionCallDecisive } from "./dsh-compaction-guard.js";
import { buildDshCompactionForgeBody, renderDshAuthoredCheckpoint } from "./dsh-authored-compaction.js";
import { artifactSeedHit, detectAcpArtifacts } from "./chain-artifacts.js";
import { piSubagentChannelFallback } from "./pi-subagent-channel.js";
import { FORCE_TEXT_PROTOCOL } from "./inject.js";
import { hasGlobalScopeSystem } from "../loop/cache-control.js";
import { runLane } from "./lane-run.js";
import { MSG_IDS_BODY_FIELD, elementOfCore, incomingMsgIdsOf, incomingMsgIdsHeader } from "../msgid-pin.js";
import { probeIncrResend, isInternalFallbackLane, type IncrProbeHit } from "./egress-incremental.js";
import { harvestIdentity } from "../identity-harvest.js";
import "../identity-sources.js"; // #5825: register every harvested lane (side effect)
import { prepareGoogleCountTokens, prepareResponsesCompact } from "./lane-converters.js";
import { noteSessionLaneSwitch } from "./session-lane.js";
import { DUMP_PLAINTEXT_BANNER } from "../dump-banner.js";
import { bodyDumpEnabled, isModelDiscoveryPath, isV1InternalControlPlanePath, logDumpFailure, logUnrecognizedPath } from "./observability.js";
import { yieldToEventLoop } from "../yield-loop.js";
import { adminGateDenial, handleAdminRoute, isManagementPath } from "./admin.js";
import { handleIncrementalTurn, handleIncrementalProbe, incrementalTurnBodyShape, incrementalTurnsEnabled, INCREMENTAL_TURN_MARKER_HEADER, INCREMENTAL_TURN_PATH } from "../incremental-lane.js";
import { handlePluginRender, PLUGIN_RENDER_PATH } from "../plugin-render.js";
import { inspectProtocolHeaders, protocolGuardApplies } from "./protocol-guard.js";
import { inspectEnvelopeRetirement } from "./envelope.js";
import { storeEffectiveImageRescale } from "../store.js";
import { DEFAULT_DECIDE_MAX_TOKENS } from "../nudge-decide.js";
import { featureEnabled } from "../rollout.js";
import { BodyTooLargeError, buildForwardTarget, declPinConflictWarned, forward, forwardUpstreamUrl, googleModelFromPath, googlePathKind, headroomEffectiveLogged, headroomFallbackLogged, headerValue, imageBillingFor, imageReserveFor, imageTokenCapFor, isCountTokensRequest, isPreflightFailFast, NON_CONVERSATION_RELAY_WARN_CAP, nonConversationRelayWarned, prepareCountTokens, preflightCompressIfNeeded, readBody, resolveKnownOutputCeiling, resolveUpstream, resignSettingsFor, selfAddressedLocalPath, scrubAnthropicPck, scrubBiliEnvelopeFields, scrubCompatDrop, scrubMsgIdFields, vertexAnthropicModelFromPath, warnModelNameMissIfNew, warnRouteMissIfNew, type Prepared } from "../server.js";
import { evaluateStreamCandidate, probeStreamedBody, scanStreamed, streamReadBody, type StreamedBody, type StreamScanResult } from "./body-stream.js";
import { logRequestCost } from "./request-cost.js";
import { normalizeVertexModelId } from "../vertex.js";
import { CREDENTIAL_HEADER_NAMES } from "../cache-ledger.js";
import { requestModelFromBody } from "../upstream-throttle.js";
import { tryAnswerEarlyHold } from "./relay.js";

// #5795: the credential subset of the inbound headers — exactly the names
// credentialFingerprint reads (CREDENTIAL_HEADER_NAMES), or the fast path's
// hold key would diverge from the governor's and account holds go invisible.
function earlyHoldCredHeaders(req: http.IncomingMessage): Record<string, string> {
    const out: Record<string, string> = {};
    for (const n of CREDENTIAL_HEADER_NAMES) {
        const v = headerValue(req, n);
        if (v !== undefined && v !== "") out[n] = v;
    }
    return out;
}

// #7168/#7439: DSH rides top-level `dsh_*` client extensions on every request —
// `dsh_session_log` (the 8 MiB lossless session-log upload for the official
// DeepSeek API; the model never reads it) plus the sibling `dsh_plugin_packages`.
// During the transition bili INTERCEPTS them: this drops every TOP-LEVEL `dsh_*`
// key so the 8 MiB is never forwarded upstream (no bandwidth waste, no unknown-
// field risk on a non-DeepSeek upstream). Nested `dsh_*` (inside messages, etc.)
// is untouched — only top-level keys go. Returns the same reference when there is
// nothing to drop (fast path). Gated by the `passDshExtensions` rollout flag
// (default OFF = strip). RELEASE the intercept by flipping the flag to 100% once
// the client-extension sideband ships (#6785 / discussion #7439). Exported for tests.
export function withoutDshClientExtensions(parsed: unknown): unknown {
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return parsed;
    const rec = parsed as Record<string, unknown>;
    if (!Object.keys(rec).some((k) => k.startsWith("dsh_"))) return parsed;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) if (!k.startsWith("dsh_")) out[k] = v;
    return out;
}

// #5243: warn-once per model when the live codex model table is unavailable and
// window sizing falls back to config.toml model_context_window.
const codexConfigWindowWarned = new Set<string>();

// #6220: BILI_PLUGIN_BYPASS forces the bypass decision for EVERY request, and
// both forced states carry an approved risk that must not be silent (decision
// thread #6220): force-on with the in-process compressor absent sends all
// traffic out uncompressed; force-off sends legacy in-process sessions through
// the full bili pipeline, and their acp-store history degrades to a read-only
// archive. Warn once per process per state — a line per request would be noise
// on a stream that re-sends the same posture every turn.
let bypassOverrideOnWarned = false;
let bypassOverrideOffWarned = false;

// #5608 v3: weakest VERIFIED common-prefix ratio (verifiedPrefix / chainDepth)
// at which a byte-exact MISS may still weakly adopt the closest tracked chain.
// Floor set just below the lowest production telemetry reading in #5608's
// maintainer comments (dsh desktop restart LCP 632/760 ≈ 0.83; others 827/955
// ≈ 0.87, 1395/1523 ≈ 0.92) and far above every measured CI misfire shape
// (head breaks at cell 0–8 of short chains: 0.0–0.67). Only the strictly-
// deeper prefix-break kind is eligible; equal-depth replays (#1486) and
// truncated subviews never adopt weakly regardless of ratio.
const WEAK_ADOPT_MIN_PREFIX_RATIO = 0.8;

// #6088: warn-once per (pre-fork) session when a request negotiates Anthropic
// message threads — every turn then carries only the newest message(s), so the
// session silently never compresses. Keyed by the base id so `|sub:` forks of
// the same conversation do not repeat the line.
const messageThreadsWarned = new Set<string>();

// #2986: the derivedFromSessionId link is what keeps a kind child session
// reachable along its parent chain after a restart — without it the shared
// prefix is re-sent whole and over-window requests 503 (the #2985 failure). It
// is established ONCE per child (low write frequency) but markDirty alone only
// persists it on the debounced cadence: a non-graceful exit inside that window
// drops the link and the child is permanently orphaned. Force an immediate
// durable write so the link lands on disk within a tick instead of the debounce
// window. Fire-and-forget on purpose: this runs on the model-request hot path,
// so we must not stall this response or freeze the event loop (unlike
// flushSync's Atomics.wait retry); a failed write logs here and the debounced
// save retries on the next mutation.
function persistLineageLinkNow(session: Session): void {
    void getStore().writeNow(session).catch((err) => {
        loggerLog("warn", `[${session.id}] [lineage] immediate lineage persist failed (${String(err)}); the debounced save will retry (#2986)`);
    });
}

/** Vertex model ids are mixed-convention — `claude-haiku-5-5` is bare while
 *  others carry an `@YYYYMMDD` tag — so the path-derived id is normalised before
 *  any model-keyed lookup. Logged once per raw id: a silent rewrite would make a
 *  lookup miss read as "compression chose not to", and a line per request would
 *  be noise on a stream that re-sends the same id every turn. */
const vertexModelNormalised = new Set<string>();
const VERTEX_MODEL_LOG_CAP = 64;

export async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    instanceId: string,
    instanceStartedAt: number,
    proxyWatchers: Set<number>,
    initialWatcherPid: number | null,
    adminCtx: Parameters<typeof handleAdminRoute>[2],
): Promise<void> {
    const admission = new DecodedRequestAdmission();
    const decodingAbort = new AbortController();
    const close = () => { if (!res.writableEnded) decodingAbort.abort(); };
    res.on("close", close);
    try {
        // #3248 incremental lane: intercept BEFORE handleAdminRoute — the turn
        // endpoint re-enters this same pipeline with a synthetic anthropic
        // request, which requires module-local access to handleRequest. The
        // /__bili/ security gate is applied explicitly here (same checks as
        // handleAdminRoute, via adminGateDenial).
        if (req.method === "POST" && (req.url ?? "").split("?", 2)[0] === INCREMENTAL_TURN_PATH) {
            const denial = adminGateDenial(req, opts.host);
            if (denial) {
                res.writeHead(403, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: denial }));
                return;
            }
            await handleIncrementalTurn(req, res, log, (syntheticReq, synRes) =>
                handleRequest(syntheticReq, synRes, opts, core, config, log, instanceId, instanceStartedAt, proxyWatchers, initialWatcherPid, adminCtx, new DecodedRequestAdmission(), new AbortController().signal));
            return;
        }
        // #3248 capabilities probe: GET on the turn path (loopback-gated like
        // every /__bili/ surface). Native extensions cache this per proxy
        // base; a 404 on older servers means "no support — stay full-resend".
        if (req.method === "GET" && (req.url ?? "").split("?", 2)[0] === INCREMENTAL_TURN_PATH) {
            const denial = adminGateDenial(req, opts.host);
            if (denial) {
                res.writeHead(403, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: denial }));
                return;
            }
            const conv = new URL(req.url ?? "/", "http://localhost").searchParams.get("conversation");
            handleIncrementalProbe(res, conv !== null && conv.length > 0 ? conv : undefined);
            return;
        }
        // #4491 S4: server-owned transcript render — the client shim splices
        // the returned prefix into its outbound body instead of resending its
        // own history bytes. Loopback-gated like every /__bili/ surface.
        if (req.method === "POST" && (req.url ?? "").split("?", 2)[0] === PLUGIN_RENDER_PATH) {
            const denial = adminGateDenial(req, opts.host);
            if (denial) {
                res.writeHead(403, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: denial }));
                return;
            }
            await handlePluginRender(req, res, log);
            return;
        }
        // #3248 marker divert: a native extension may stamp
        // `x-bili-plugin-turn: 1` on an ORDINARY model request (any /bili/…
        // or bare path, provider baseURL untouched) to send only the delta.
        // Trust class = the plugin marker headers (x-bili-plugin must be
        // present too) AND the management-plane gate (adminGateDenial — same
        // loopback + anti-tunnel + trusted-origin checks as the direct
        // /__bili/plugin/turn entry): the diverted turn re-enters the
        // pipeline carrying the ORIGINAL request URL and writes canonical
        // session state under a caller-chosen conversationId, so a header
        // alone could not bound who reaches applyTurn (#3343). Management
        // prefixes (/__bili/, /__acp/) never ride the divert at all. The
        // marker only declares intent for MODEL paths — the BODY SHAPE is
        // the final word, because a marker'd host may still send full-resend
        // turns (retries, dead conversations, side lanes); those ride the
        // normal pipeline regardless of source address. So: buffer once (the
        // pipeline re-buffers every JSON body anyway), shape-test, then
        // divert or replay. The synthetic re-entries above call handleRequest
        // DIRECTLY (never this divert), so no loops.
        if (req.method === "POST"
            && !isManagementPath((req.url ?? "").split("?", 2)[0])
            && req.headers["x-bili-plugin"] !== undefined
            && req.headers[INCREMENTAL_TURN_MARKER_HEADER] !== undefined) {
            let raw: Buffer;
            try {
                raw = await readBody(req);
            } catch (err) {
                // A failed body read leaves nothing to replay — answer exactly
                // like the normal pipeline would for the same failure (413 on
                // the size cap, 400 on any other stream error) instead of
                // re-sending a half-consumed stream as an empty body.
                if (!res.destroyed && !res.writableEnded) {
                    const tooLarge = err instanceof BodyTooLargeError;
                    log("warn", tooLarge
                        ? `413: request body exceeds ${err.limit} bytes`
                        : `failed to read marked-turn body (${String(err)}) - 400`);
                    res.writeHead(tooLarge ? 413 : 400, { "content-type": "application/json" });
                    res.end(JSON.stringify(tooLarge
                        ? { error: { type: "request_too_large", stage: "receive", message: err.message } }
                        : { error: { type: "invalid_request", message: String(err) } }));
                }
                return;
            }
            if (incrementalTurnBodyShape(raw)) {
                // #3343: shaped turns are lane traffic — loopback-only, same
                // trust class as the direct /__bili/plugin/turn entry. A
                // non-loopback / tunnel / untrusted-origin caller gets 403
                // here instead of reaching applyTurn (which writes canonical
                // session state under a caller-chosen conversationId).
                // Well-behaved remote hosts never send deltas: their GET
                // probe already 403s, so they stay full-resend (replay below).
                const denial = adminGateDenial(req, opts.host);
                if (denial) {
                    res.writeHead(403, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: denial }));
                    return;
                }
                if (!incrementalTurnsEnabled()) {
                    res.writeHead(503, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: "incremental turns disabled on this lane (rollout feature pluginIncrementalTurns off, or unified sidecar unavailable)" }));
                    return;
                }
                await handleIncrementalTurn(req, res, log, (syntheticReq, synRes) =>
                    handleRequest(syntheticReq, synRes, opts, core, config, log, instanceId, instanceStartedAt, proxyWatchers, initialWatcherPid, adminCtx, new DecodedRequestAdmission(), new AbortController().signal), (req.url ?? "/v1/messages").split("?", 2)[0], raw);
                return;
            }
            // Marker'd but full-resend: replay through the normal pipeline with
            // the body re-streamed (identical request; the marker is dropped so
            // downstream sees exactly what a non-incremental client sends).
            const replayHeaders = { ...req.headers } as Record<string, string | string[] | undefined>;
            delete replayHeaders[INCREMENTAL_TURN_MARKER_HEADER];
            const replay = Readable.from([raw]) as unknown as http.IncomingMessage;
            Object.assign(replay, { method: req.method, url: req.url, headers: replayHeaders, socket: req.socket });
            await handleRequest(replay, res, opts, core, config, log, instanceId, instanceStartedAt, proxyWatchers, initialWatcherPid, adminCtx, admission, decodingAbort.signal);
            return;
        }
        await handleRequest(req, res, opts, core, config, log, instanceId, instanceStartedAt, proxyWatchers, initialWatcherPid, adminCtx, admission, decodingAbort.signal);
    } finally {
        res.removeListener("close", close);
        admission.release();
    }
}

// #3386: staged heap probes over the local processing window. One oversized
// request can abort the whole process mid-turn (#3386: 25 MiB / 1372 msgs →
// 4 GB heap), and attributing WHICH stage materialized it (raw buffer vs
// toString+JSON.parse graph vs kernel/processTurn rebuild) needs a heap
// sample at each boundary. Gated on the existing --debug flag: zero new
// config surface, zero behavior change when off.
function memProbe(debug: boolean, log: (level: string, msg: string) => void, sessionId: string, stage: string, payloadBytes?: number): void {
    if (!debug) return;
    const mu = process.memoryUsage();
    const mi = (n: number): string => `${Math.round(n / 1048576)}MiB`;
    log("debug", `[${sessionId}] mem-probe ${stage}: heap=${mi(mu.heapUsed)} external=${mi(mu.external)} rss=${mi(mu.rss)}${payloadBytes !== undefined ? ` payload=${payloadBytes}B` : ""}`);
}

// #6884: non-empty header presence, proto-agnostically over Node's header map
// (string values, string[] tolerated for folded multi-values; anything else
// counts as absent). Lane evidence for the wire-client sidecar clauses in
// handleRequest — same trust tier as the verbatim session-id roster
// (src/session-id.ts): the header is client-stamped, not bili-derived.
function hasNonEmptyHeader(h: Record<string, unknown>, name: string): boolean {
    const v = h[name];
    if (typeof v === "string") return v.length > 0;
    if (Array.isArray(v)) return v.some((x) => typeof x === "string" && x.length > 0);
    return false;
}
async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    instanceId: string,
    instanceStartedAt: number,
    proxyWatchers: Set<number>,
    initialWatcherPid: number | null,
    adminCtx: Parameters<typeof handleAdminRoute>[2],
    admission: DecodedRequestAdmission,
    decodingSignal: AbortSignal,
): Promise<void> {
    // #1073/#3245: an absolute-form request addressed to THIS instance's own
    // endpoint is a fetch of us, not a tunnel — strip the authority so every
    // downstream stage (admin gate, /bili/ tunnel admission, protocol detection)
    // sees the same origin-form request a direct connection would send. Must run
    // before handleAdminRoute so the admin gate judges the stripped path.
    const selfLocalPath = selfAddressedLocalPath(req.url ?? "", req.socket.localPort);
    if (selfLocalPath !== undefined) req.url = selfLocalPath;

    // #1440 P2 cut 1: the /__bili/* + /__acp/* management surface (security gates +
    // endpoint dispatch) moved to src/server/admin.ts behind the loopback +
    // trusted-origin gate; it answers admin requests itself, and non-admin
    // traffic falls through to the proxy pipeline below.
    await handleAdminRoute(req, res, adminCtx);
    if (res.writableEnded) return;

    // RETIRED-PROTOCOL GUARD (#8994/#9011): the x-bili-env envelope wire
    // protocol is retired. A request that still carries any envelope surface —
    // the x-bili-ack / x-bili-env-fault headers (both response-only, with no
    // consumer on a request) — is a stale or misbehaving client; reject it hard
    // with a "retired" error before the protocol guard and every relay path, so
    // no envelope traffic slips through.
    const retiredHeaders = inspectEnvelopeRetirement(req.headers, null);
    if (retiredHeaders.length > 0) {
        log("warn", `envelope-retirement: rejecting request carrying retired envelope header(s): ${retiredHeaders.join(", ")}`);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
            error: {
                type: "invalid_request_error",
                message: `the x-bili-env envelope protocol has been retired (#8994/#9011) and is no longer accepted; this request carries retired envelope header(s): ${retiredHeaders.join(", ")}`,
            },
        }));
        return;
    }

    // Egress-plane protocol guard: when the egress plane is on, a plugin-lane
    // request must stay on the plugin-lane header surface (the [anchor+delta]
    // incremental wire since #8994 retired the x-bili-env envelope). Any
    // request header outside the allowlist is a legacy transport carrier or
    // injected noise with no consumer in the request path; reject with a 400
    // naming the offending headers so they get retired instead of silently
    // tolerated. (#8530 follow-up)
    if (protocolGuardApplies(req.headers)) {
        const rejected = inspectProtocolHeaders(req.headers);
        if (rejected.length > 0) {
            log("warn", `protocol-guard: rejecting plugin-lane request, non-protocol header(s): ${rejected.join(", ")}`);
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({
                error: {
                    type: "invalid_request_error",
                    message: `egress plane is on: plugin-lane requests must stay on the plugin-lane header surface (the x-bili-env envelope protocol was retired in #8994). Non-protocol header(s) rejected: ${rejected.join(", ")}.`,
                },
            }));
            return;
        }
    }

    // NOTE: WebSocket upgrades are answered by the dedicated 'upgrade' listener
    // in startServer() (above), which is the only reliable path — Node routes
    // upgrade requests there and never to this request handler.
    let bodyBuffer: Buffer;
    // #8966 direction 1/4: streaming body pipeline state. When set, bodyBuffer is
    // a placeholder and the real bytes live in an OFF-HEAP Buffer (decompressed in
    // the same pass as the byte-level scan — issue #8966); ensureBodyBuffer()
    // materializes on demand for the non-armed / relay paths.
    let streamed: StreamedBody | undefined;
    let streamScan: StreamScanResult | undefined;
    let urlPath: string;
    let responsesCompact: boolean;
    let route: ReturnType<typeof resolveUpstream>;
    let upstreamOrigin: string;
    /** #4501: full destination URL this request forwards to — the single basis for
     *  matching providers.* config keys. Path-style requests (no /bili/ tunnel, no
     *  absolute form, non-MITM) leave resolveUpstream undefined so route?.rewrittenUrl
     *  alone misses every per-provider declaration; reconstruct opts.upstream + path
     *  there so config resolves identically across all request forms. */
    let providerDestUrl: string;
    let protocol: WireProtocol | null;
    /** #1295: wire family of a declared custom endpoint (currently only
     *  "commandcode"); plus the zed cloud envelope wire (POST /completions,
     *  body-classified). Undefined for built-in families; drives the envelope
     *  unwrap/rewrap + JSONL codec selection further down the pipeline. */
    let wireFamily: "commandcode" | "zed" | null = null;
    /** Gemini's model, resolved from the request path (its body never carries
     *  one). Undefined for every other protocol. */
    let googleModel: string | undefined;
    /** Anthropic-on-Vertex's model, resolved from the request path for the same
     *  reason: that wire's body carries `anthropic_version` and never `model`.
     *  Undefined for every other protocol. */
    let vertexModel: string | undefined;
    // #903: cost clock starts BEFORE the body read — local= covers body
    // reception + parse + processTurn + rebuild/serialize, i.e. everything bili
    // does before handing off. inboundBytes stays the raw wire size (pre-decode).
    const reqT0 = performance.now();
    let inboundBytes = 0;
    // #1117: read before the body decode below — a passthrough-marked request
    // must relay its ORIGINAL bytes (content-encoding included) untouched.
    const passthroughMark = headerValue(req, BILI_PASSTHROUGH_HEADER) === "1";
    // ensureBodyBuffer — materialize the streamed off-heap Buffer into bodyBuffer
    // for the non-armed / relay / debug paths. Idempotent.
    const ensureBodyBuffer = async (): Promise<void> => {
        if (!streamed) return;
        bodyBuffer = await streamed.body.materialize();
        streamed.dispose();
        streamed = undefined;
        streamScan = undefined;
    };
    // #8966: decoded body length — streamed => decompressed size, legacy =>
    // bodyBuffer.length. On the streamed path bodyBuffer is an EMPTY placeholder,
    // so every "is there a body" gate in protocol resolution must consult this
    // instead of bodyBuffer.length. (Reviewer A #1: otherwise bodyBuffer.length===0
    // forces protocol=null for every streamed request, the incremental arm never
    // fires, and the whole body re-materializes — direction 4 defeated.)
    const bodySizeOf = (): number => (streamed ? streamed.decompressedBytes : bodyBuffer.length);
    try {
        const url = req.url ?? "";
        urlPath = url.split("?", 2)[0];
        responsesCompact = urlPath.endsWith("/responses/compact");
        route = resolveUpstream(opts, req.url ?? "", req);
        // #8966 direction 1/4: the streaming gate is pure url/header/opts (no
        // body), evaluated BEFORE the read. A qualifying request streams through
        // the decompressor with the byte-level scan fused into the SAME pass (the
        // decompressed bytes land in an off-heap Buffer); any uncertainty => legacy.
        const gateTarget = (route ? route.rewrittenUrl : /^https?:\/\//i.test(url) ? url : `${opts.upstream}${urlPath}`)
            .replace(/^mitm:\/\//, "https://");
        const gateDeclared = matchModelEndpoint(opts.modelEndpoints, gateTarget);
        // #8966 direction 1: the streaming scanner needs the wire protocol UP FRONT
        // (arrayKey + image-probe are protocol-specific), so resolve it BEFORE the
        // body read with a faithful mirror of the resolution below. The zed cloud
        // probe is omitted on purpose — the gate excludes zed (isZedCandidate), so it
        // never fires on a streamed request. For a NON-EMPTY streamed body this
        // returns EXACTLY the protocol the resolution below sets. (A chunked-unknown
        // empty body streams zero bytes; the resolution below then yields protocol
        // null, so its scan is discarded by the protocol!==null gate — harmless.)
        const resolveStreamProtocol = (): WireProtocol | null => {
            if (route?.explicitProtocol !== undefined) return route.explicitProtocol;
            const declProt = resolveDeclaredProtocol(opts.routes, route ? route.rewrittenUrl : /^https?:\/\//i.test(url) ? url : `${opts.upstream}${url}`);
            if (declProt !== undefined) return declProt;
            const decl = matchModelEndpoint(opts.modelEndpoints, gateTarget);
            if (decl !== undefined) return decl.wire === "commandcode" ? "openai" : decl.wire;
            let zedPath = urlPath;
            if (route?.rewrittenUrl !== undefined) {
                try { zedPath = new URL(route.rewrittenUrl).pathname; } catch { zedPath = ""; }
            }
            return zedPath.endsWith("/chat/completions") || zedPath.endsWith("/llm_raw_chat")
                ? "openai"
                : zedPath.endsWith("/v1/messages") || zedPath.endsWith("/messages")
                  ? "anthropic"
                  : zedPath.endsWith("/responses") || responsesCompact
                    ? "responses"
                    : googlePathKind(zedPath) !== null
                      ? "google"
                      : null;
        };
        const streamProtocol = resolveStreamProtocol();
        const clHeader = req.headers["content-length"];
        const clParsed = typeof clHeader === "string" ? Number.parseInt(clHeader, 10)
            : Array.isArray(clHeader) ? Number.parseInt(clHeader[0] ?? "", 10) : Number.NaN;
        const streamCandidate = evaluateStreamCandidate({
            method: req.method ?? "GET",
            urlPath,
            rewrittenUrl: route ? route.rewrittenUrl : undefined,
            responsesCompact,
            passthroughMark,
            declaredWire: gateDeclared?.wire,
            contentLength: Number.isFinite(clParsed) ? clParsed : undefined,
            tunnel: route?.tunnel === true,
            req,
        });
        // #8966 direction 1/4: a qualifying request streams through the decompressor
        // with the byte-level scan fused into the SAME pass (issue #8966: 解压+字节扫描
        // 一遍走完). The decompressed bytes accumulate in an OFF-HEAP Buffer (never a
        // temp file, never the V8 heap). Non-stream-decompressable codings (zstd /
        // deflate / multi-coding) decompress whole into the same off-heap Buffer.
        // NO fallback (永不回退): a decompression failure throws => the catch below maps
        // it to 400/413/503 — the #619 verbatim-relay anomaly path is gone. An unknown
        // wire protocol (streamProtocol===null) is NOT streamed: the incremental arm
        // could not run anyway, so the legacy full-buffer path handles it.
        if (streamCandidate && streamProtocol !== null) {
            streamed = await streamReadBody(streamProtocol, req, { decodingSignal, admission });
            bodyBuffer = Buffer.alloc(0); // placeholder; materialized on demand
            inboundBytes = streamed.rawBytes;
            // Mirror the legacy decode block's header hygiene: once the body is
            // decompressed in-flight, the content-encoding token no longer describes
            // bodyBuffer, so drop it (the legacy path deletes it at the same point).
            if (streamed.decoded) delete req.headers["content-encoding"];
            res.on("close", () => { streamed?.dispose(); });
        } else {
            bodyBuffer = await readBody(req);
            inboundBytes = bodyBuffer.length;
        }
        // #409: destination admission for the zero-config /bili/ absolute-URL
        // tunnel. CONNECT has its own gates (mitm.ts); this is the /bili/
        // counterpart — self-proxy, link-local/metadata always denied;
        // loopback/private denied for remote clients unless allowlisted.
        if (route?.tunnel) {
            const verdict = await checkTunnelDestination(route.upstream, {
                selfPort: req.socket.localPort ?? undefined,
                clientLoopback: isLoopbackAddress(req.socket.remoteAddress),
                allowlist: tunnelAllowlistFromEnv(),
                // #2124: delegate hostname classification when egress leaves via an upstream proxy (same per-destination decision buildForwardTarget uses below).
                egressProxied: resolveProxyDecision(opts.routes, opts.proxy, route.rewrittenUrl ?? route.upstream, opts.proxyFallback).proxy !== undefined,
            });
            if (!verdict.ok) {
                log("warn", `[tunnel] denied ${maskUrlsInText(route.upstream)}: ${verdict.message}`);
                // #1686: a resolution failure is transport-class (the resolver was
                // momentarily unreachable; the name itself may be perfectly valid),
                // not a permission decision — 403 tells clients "never will succeed"
                // and kills their retry logic mid-outage. Policy denials stay 403;
                // a malformed embedded URL is a client error (400).
                const status = verdict.code === "unresolvable" ? 502 : verdict.code === "invalid" ? 400 : 403;
                res.writeHead(status, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: verdict.message, code: "tunnel_destination_denied", detail: verdict.code }));
                return;
            }
        }
        upstreamOrigin = route ? route.upstream : /^https?:\/\//i.test(url) ? new URL(url).origin : opts.upstream;
        providerDestUrl = route ? route.rewrittenUrl : /^https?:\/\//i.test(urlPath) ? urlPath : `${opts.upstream}${urlPath}`;
        // #1909: user-declared wire protocol (providers[<url-prefix>].protocol)
        // outranks the built-in suffix heuristics — explicit intent beats
        // inference. Looked up by the FULL destination URL (route.rewrittenUrl
        // keeps the mitm:// scheme for MITM lanes, so mitm:// keys work here
        // like every other provider field); the /bili/<protocol>/ explicit
        // marker still outranks the declaration. POST-with-body only, same
        // gate as the built-in table. Resolved through the prefix hierarchy
        // (deepest EXPLICIT declarer wins); the other fields keep findRoute's
        // single-entry longest-key semantics.
        const declaredProtocol = req.method === "POST" && bodySizeOf() > 0
            ? resolveDeclaredProtocol(
                opts.routes,
                route ? route.rewrittenUrl : /^https?:\/\//i.test(url) ? url : `${opts.upstream}${url}`,
            )
            : undefined;
        // #1295: declared endpoints are checked BEFORE the built-in path tables —
        // one config source (src/model-endpoints.ts) feeds both this classifier
        // and the client-side fetch claim, so the two gates can no longer drift.
        // The target URL mirrors buildForwardTarget's derivation exactly.
        const declaredTarget = (route ? route.rewrittenUrl : /^https?:\/\//i.test(url) ? url : `${opts.upstream}${urlPath}`)
            .replace(/^mitm:\/\//, "https://");
        const declared = matchModelEndpoint(opts.modelEndpoints, declaredTarget);
        if (req.method !== "POST" || bodySizeOf() === 0) {
            protocol = null;
        } else if (route?.explicitProtocol !== undefined) {
            if (declared !== undefined && route.explicitProtocol !== (declared.wire === "commandcode" ? "openai" : declared.wire)) {
                const key = `${declared.match}|${route.explicitProtocol}`;
                if (!declPinConflictWarned.has(key)) {
                    declPinConflictWarned.add(key);
                    if (declPinConflictWarned.size > NON_CONVERSATION_RELAY_WARN_CAP) {
                        declPinConflictWarned.delete(declPinConflictWarned.values().next().value as string);
                    }
                    loggerLog("warn", `modelEndpointPatterns declares ${declared.match} as ${declared.wire} but the request URL pins explicit protocol ${route.explicitProtocol}; the URL pin wins — check for a stale declaration or a client baseUrl that pins the other family`);
                }
            }
            protocol = route.explicitProtocol;
        } else if (declaredProtocol !== undefined) {
            // #1909 providers-table declaration outranks the global pattern list
            // (per-route specificity beats global patterns); both still beat the
            // built-in suffix heuristics.
            protocol = declaredProtocol;
        } else if (declared !== undefined) {
            if (declared.wire === "commandcode") {
                // openai-completions request shape inside a nested CLI envelope:
                // the internal protocol stays "openai" so kernel/loop pipelines
                // run unchanged — wireFamily selects the envelope + JSONL codecs.
                wireFamily = "commandcode";
                protocol = "openai";
            } else {
                protocol = declared.wire;
            }
        } else {
            // zed cloud wire: cloud.zed.dev POSTs the provider request nested in a
            // `{thread_id, prompt_id, provider, model, provider_request}` envelope
            // to /completions. The ENVELOPE is the classifier (commandcode
            // precedent) — but it must be PROBED BEFORE the suffix chain claims
            // the path, because urlPath.endsWith("/completions") lands "/completions"
            // on "anthropic". The probe is classification ONLY on the raw
            // pre-decode bytes; the strict codec re-validates after the decode
            // below and anything it rejects relays verbatim. The marker header
            // lets the prepare* layers suppress the model-side compress surface
            // (the response is NDJSON byte-passthrough — an in-stream acp loop is
            // structurally unreachable, #3177 reasoning).
            // The probe keys off the DESTINATION path: /bili/ tunnel URLs keep
            // req.url wrapper-shaped, so urlPath is the embedded path only via
            // route.rewrittenUrl.
            let zedPath = urlPath;
            if (route?.rewrittenUrl !== undefined) {
                try {
                    zedPath = new URL(route.rewrittenUrl).pathname;
                } catch {
                    zedPath = "";
                }
            }
            let zedProtocol: WireProtocol | null = null;
            if ((zedPath === "/completions" || (route?.rewrittenUrl !== undefined && urlPath === "/completions")) && zedPath !== "/completions/compact") {
                let probe: Record<string, unknown> | undefined;
                try {
                    const raw: unknown = JSON.parse(bodyBuffer.toString("utf8"));
                    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
                        const r = raw as Record<string, unknown>;
                        if (typeof r.provider === "string" && (ZED_PROVIDERS as readonly string[]).includes(r.provider)
                            && r.provider_request !== null && typeof r.provider_request === "object" && !Array.isArray(r.provider_request)) {
                            probe = r;
                        }
                    }
                } catch {
                    probe = undefined;
                }
                if (probe !== undefined) {
                    wireFamily = "zed";
                    zedProtocol = ZED_PROVIDER_PROTOCOL[probe.provider as ZedProvider];
                    req.headers["x-bili-zed-lane"] = "1";
                }
            }
            protocol = zedProtocol ?? (zedPath.endsWith("/chat/completions") || zedPath.endsWith("/llm_raw_chat")
                    ? "openai"
                    : zedPath.endsWith("/v1/messages") || zedPath.endsWith("/messages")
                      ? "anthropic"
                      : zedPath.endsWith("/responses") || responsesCompact
                        ? "responses"
                        : googlePathKind(zedPath) !== null
                          ? "google"
                          : null);
        }
        // Gemini carries the model in the PATH, not the body — resolve it here so
        // the window/config block below and every later model-keyed decision see
        // it on a request whose body has no `model` field (#google).
        googleModel = protocol === "google" ? googleModelFromPath(urlPath) : undefined;
        // Same shape on the Vertex anthropic wire: the path holds the model
        // (`…/publishers/anthropic/models/<model>:streamRawPredict`) and the
        // body holds none, so this is the only source for every model-keyed
        // decision on that wire.
        vertexModel = protocol === "anthropic" ? vertexAnthropicModelFromPath(urlPath) : undefined;
        // #8966 direction 1: the byte-level scan was fused into streamReadBody (the
        // decompression pass) — there is no second read. Repackage it here for the
        // early-hold model consultation (the model supplier reads
        // streamScan.topLevelFields) and the probe below. Runs only when the final
        // protocol resolved non-null; for a streamed body that protocol equals the one
        // the scan used (resolveStreamProtocol mirrors it), so the byte offsets agree.
        if (streamed && protocol !== null) {
            streamScan = scanStreamed(streamed);
        }
        // Issue #99: decode body only for known protocols — passthrough requests
        // (e.g. GET /models) must forward raw bytes without content-encoding decode.
        if (!passthroughMark && protocol !== null && bodyBuffer.length > 0 && !streamed) {
            try {
                const decoded = await decodeRequestBody(headerValue(req, "content-encoding"), bodyBuffer, knobLimitsDecodedBytes(), { signal: decodingSignal, onBytes: (bytes) => admission.observe(bytes) });
                // #5794: identity (uncompressed) bodies never fire the onBytes
                // hook above — it only runs inside the decompression path — so
                // they were invisible to the large-body slot budget (a 51.2 MiB
                // plain-JSON body consumed no slot at all). Observe the decoded
                // size here; idempotent — a compressed body already observed
                // via onBytes is admitted and this no-ops.
                admission.observe(decoded.body.byteLength);
                // #5794 item 2: the slot budget above caps CONCURRENCY of large
                // decodes; a SINGLE oversized body still burns the event loop
                // for seconds in the JSON.parse + normalization sweep (the
                // 51.2 MiB / 29,619-message incident: 5.5–7.2 s per round,
                // 54.6% of local CPU, 747 s FATAL → cold caches for every
                // session). Any TEXT-dominated parseable body above the ingest
                // cost band is already ≥ ~8M tokens — beyond every real model
                // window — so refuse it HERE, after decode (which can balloon
                // 10:1) but before the sweep that costs the seconds. DISABLED
                // by default for all lanes (#7426: on the re-send lanes the raw
                // inbound byte count is not a valid "beyond model window"
                // proxy); set a byte value to re-enable.
                //
                // Image-bearing bodies are exempt on EVERY lane: base64 pixels
                // are excluded from the token meter by design ("images billed
                // separately, never doom on raw bytes" — #496/#1800/#857), so
                // "over-band = over-window" does not hold for them. #3909's
                // ~48 MiB image-dense chat requests and #3701's ~38.5 MiB
                // WS-screenshot bodies are supported workloads governed by the
                // slot budget, the receive cap and the per-request byte caps. The
                // probe is a cheap substring gate,
                // so the text-dump rejection (#5794's shape) stays parse-free.
                const ingestCap = protocol === "responses" ? 0 : knobLimitsIngestBytes();
                if (ingestCap > 0 && decoded.body.byteLength > ingestCap
                    && countImagesInRawBody(protocol, decoded.body) === 0) {
                    throw new IngestBodyTooLargeError(ingestCap, decoded.body.byteLength);
                }
                bodyBuffer = decoded.body;
                if (decoded.decoded) delete req.headers["content-encoding"];
            } catch (decErr) {
                if (decErr instanceof DecompressedTooLargeError || decErr instanceof IngestBodyTooLargeError || decErr instanceof DecodedRequestBusyError || decodingSignal.aborted) throw decErr;
                if (egressPlaneGateOn()) {
                    // #8966 direction 3 — eg mode (egress plane ON) is STRICT, no
                    // fallback (永不回退): a body bili cannot decode is a 400, never
                    // relayed raw. The streaming lane already 400s on a decompression
                    // failure at ANY size, so the 1 MiB streaming floor must not decide
                    // here whether a corrupt body is rejected or silently relayed —
                    // under the egress plane the upstream could not attribute relayed
                    // bytes to any rid anyway. (Non-eg keeps the #619 lenient relay.)
                    throw decErr; // outer catch maps a generic decode failure to 400 invalid_request
                }
                // #619 (egress plane OFF): bili can't decode this content-encoding ->
                // don't 400. Drop protocol so the request falls to the verbatim
                // passthrough below, relaying the ORIGINAL still-encoded bytes (the
                // reassignment never ran and the content-encoding header stays intact)
                // so the upstream applies its own decode - mirroring the JSON.parse path.
                protocol = null;
                log("warn", `decode body failed (${String(decErr)}) - forwarding raw body verbatim to ${maskUrlsInText(upstreamOrigin)}`);
            }
        }
    } catch (err) {
        if (decodingSignal.aborted || res.destroyed) return;
        if (err instanceof DecodedRequestBusyError) {
            log("warn", "503: large decoded request budget is busy");
            res.writeHead(503, { "content-type": "application/json", "retry-after": "1" });
            res.end(JSON.stringify({ error: { type: "request_body_busy", stage: "decode", message: err.message } }));
            return;
        }
        if (err instanceof BodyTooLargeError || err instanceof DecompressedTooLargeError || err instanceof IngestBodyTooLargeError) {
            log("warn", `413: request body exceeds ${err.limit} bytes`);
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { type: "request_too_large", stage: err instanceof IngestBodyTooLargeError ? "ingest" : err instanceof BodyTooLargeError ? "receive" : "decode", message: err.message } }));
            return;
        }
        log("warn", `failed to prepare inbound request (${String(err)}) - 400`);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "invalid_request", message: String(err) } }));
        return;
    }
    // #1757: resolve compat.dropFields once, ahead of the verbatim branches
    // that forward before reaching the final boundary (they can't use
    // forward()'s own resolution). Same destination derivation as
    // buildForwardTarget, so the list matches what the processed path applies.
    const compatDropPaths = resolveCompatDropFields(opts.routes, forwardUpstreamUrl(req, opts, route), opts.compat?.dropFields);
    // #1117: an unattributed in-process caller (native patch marked it — its
    // URL was already /bili/-routed by the settings overlay, so refusal was
    // impossible client-side) relays byte-untouched, mirroring a direct send
    // without the overlay: no session, no injection, no guard. Same raw
    // forward as the #920 bypass.
    if (passthroughMark) {
        // #2709: ...except the compaction guard. dsh's background compaction is
        // agentless by nature (no active initiator attribution), so the takeover
        // gate refuses it INTO this lane — and a verbatim relay below the #1835
        // pipeline guard is exactly how 4/49 compaction calls landed in the field
        // report (45 were refused through the pipeline). Same refusal, applied at
        // this lane too: marker-decisive (#2193), unconditional (#3651 removed
        // the #2028 opt-out), fail-open on undecodable bodies (#1835 failure
        // direction — relay verbatim, today's behavior). The check decodes only
        // a COPY: the relay still forwards the original bytes with content-
        // encoding intact.
        // Declared-field first (dsh 0.3.0+ fix): dsh's OWN adapter header
        // (x-deepseek-harness-compact: 1 — stamped OUTSIDE bili's reach, so the
        // client-side x-bili-* strip never touches it) or the post-#6880
        // purpose declaration identifies the call WITHOUT reading the body.
        // The INSTRUCTION text is now only the fallback: dsh rewrote it in
        // 0.3.0 and a wording-only guard goes silently blind (the #2193
        // lesson, re-armed by the 0.3.0 reword on every un-upgraded reader).
        const passthroughDeclaredCompact = dshCompactHeaderDeclared(req.headers);
        const passthroughDeclaredPurpose = pluginPurposeHeader(req.headers) === "compaction";
        if (protocol !== null && req.method === "POST"
            && (passthroughDeclaredCompact || passthroughDeclaredPurpose
                || (bodyBuffer.length > 0
                    && await detectPassthroughDshCompactionCall(protocol, bodyBuffer, headerValue(req, "content-encoding"), async (enc, buf) => (await decodeRequestBody(enc, buf, knobLimitsDecodedBytes(), { signal: decodingSignal, onBytes: (bytes) => admission.observe(bytes) })).body)))) {
            dshPassthroughGuardStats.refusals += 1;
            // #3013/#3022 (A3): first refusal warns; then every
            // DSH_REFUSAL_STORM_LOG_EVERY-th refusal logs an info so an
            // agentless retry storm stays visible without spamming (the
            // field-reported storm re-fired every ~328ms — per-refusal warn
            // would have written thousands of lines). This log line, not the
            // #2490 ledger, is the only record on this lane.
            if (dshPassthroughGuardStats.refusals === 1 || dshPassthroughGuardStats.refusals % DSH_REFUSAL_STORM_LOG_EVERY === 0) {
                log(dshPassthroughGuardStats.refusals === 1 ? "warn" : "info", `[passthrough] dsh native compaction call identified on the unattributed passthrough lane (#1117/#2709, basis: ${passthroughDeclaredCompact ? `declared ${DSH_COMPACT_HEADER} header` : passthroughDeclaredPurpose ? "declared purpose=compaction (#6880)" : "final user message = COMPACTION_INSTRUCTION"}) — REFUSED, not forwarded: bili owns compression on this lane; a landed dsh checkpoint would durably shadow the raw history (#1729, cf. #1772/#1206). No session exists on this lane, so this log line (not the #2490 ledger) is the record; passthrough refusals so far: ${dshPassthroughGuardStats.refusals}` + (dshPassthroughGuardStats.refusals === 1 ? "" : ` — retrying will keep failing (terminal, bili_final; #3013): disable dsh auto-compaction (#2474)`));
            }
            const refusal = dshCompactionRefusal(protocol);
            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                res.writeHead(refusal.status, { "content-type": "application/json" });
                res.end(JSON.stringify(refusal.body));
            }
            logRequestCost(log, "passthrough", null, inboundBytes, reqT0);
            return;
        }
        log("debug", `passthrough: ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")} — unattributed in-process caller (#1117), relaying verbatim`);
        await forward(req, res, opts, scrubBiliEnvelopeFields(scrubMsgIdFields(scrubCompatDrop(scrubAnthropicPck(protocol, bodyBuffer, log), compatDropPaths, log), log), log), null, core, config, log, route, instanceId, undefined, undefined, undefined, googleModel ?? vertexModel);
        return;
    }
    // #5795: pre-ingest 429-hold fast path — while the egress governor holds
    // this origin+credential, refuse BEFORE prepare pays the O(history)
    // parse/convert/pin cost of a send that will not egress anyway (~6s per
    // refused turn on the field-reported multi-MiB histories). Sits above the
    // hop-marker branch so chained-bili relays get the identical local refusal
    // one stage earlier; sub-threshold bodies and unknown-wire requests fall
    // through untouched (see tryAnswerEarlyHold).
    // #8966: decoded body length (streamed => decompressed size; legacy =>
    // bodyBuffer). The raw wire size stays in inboundBytes.
    const bodyLen = streamed ? streamed.decompressedBytes : bodyBuffer.length;
    if (tryAnswerEarlyHold({
        method: req.method,
        upstreamUrl: forwardUpstreamUrl(req, opts, route),
        credHeaders: earlyHoldCredHeaders(req),
        protocol,
        bodyBytes: bodyLen,
        requestModel: googleModel ?? vertexModel ?? (() => {
            // #8966: a streamed body's model comes from the single scan's top-level
            // field spans (mirrors scanRequestModel: last top-level "model" string,
            // only on a structurally complete object); the legacy path uses the body.
            const scan = streamScan;
            if (scan && streamed) {
                const mspan = scan.topLevelFields?.get("model");
                if (mspan) {
                    try {
                        const val: unknown = JSON.parse(streamed.body.sliceText(mspan.start, mspan.end));
                        // requestModelFromBody drops empty-string models ("model":"" =>
                        // undefined); mirror that so earlyHold keys identically whether the
                        // body came off the streaming scan or the legacy full walk.
                        if (typeof val === "string" && val.length > 0) return val;
                    } catch { /* non-string model => undefined, as scanRequestModel */ }
                }
                return undefined;
            }
            return requestModelFromBody(bodyBuffer, req);
        }),
        res,
        streamErrorShape: opts.streamErrorShape,
        log,
    })) return;
    // #300: bili→bili chain detection. If the inbound request already carries
    // the x-bili-hop marker, an upstream bili instance already ran the
    // compression pipeline on it. Processing it again would double-compress
    // and corrupt session state (#292). Skip ALL processing (no tool/tag
    // injection, no acp-loop, no session state) and pass the request through
    // verbatim. Clients never send this header, so its presence on an inbound
    // request always means "came from a bili instance".
    const hopMarker = headerValue(req, BILI_HOP_HEADER);
    if (hopMarker !== undefined) {
        const selfLoop = hopMarker === instanceId;
        log("warn", selfLoop
            ? `[chain] inbound request carries THIS instance's ${BILI_HOP_HEADER} marker (${hopMarker}) — self-loop detected. Passing through without processing; check your upstream config (it may point back to this instance).`
            : `[chain] inbound request carries ${BILI_HOP_HEADER} from another bili instance (${hopMarker}) — bili→bili chain detected. Passing through without processing to avoid double compression; keep only one bili instance in the chain.`);
    }
    // #1086: byte pre-filter for the ACP-artifact content fallback — the only
    // remaining signal when a middlebox strips x-bili-hop. The DECISION is
    // deferred until session identity is resolved below: artifacts in a
    // session THIS instance processed are self-produced and must run through
    // the kernel (v0.1.133 judged them chains before binding, which stopped
    // compression permanently on single-instance setups).
    // #1100: "no local state ⇒ foreign" is only sound when persistence proves
    // ownership across a restart. With BILI_PERSIST=0 an instance can't recover
    // ownership, so "no state" is ambiguous with our own replayed session — a
    // decisive passthrough would re-brick compression (#1086). Skip the fallback
    // entirely when the store is disabled; the hop marker above still catches chains.
    const artifactSeed = hopMarker === undefined && bodyLen > 0
        && opts.chainContentDetection !== false && getStore().enabled
        && (streamed ? streamed.artifactSeed : artifactSeedHit(bodyBuffer));
    // #920: legacy opencode-acp sessions bypass the whole pipeline. The thin
    // plugin stamps this header per request for sessions with acp state on
    // disk; acp owns their context in-process, so binding/injecting/compressing
    // here would double-manage it. Raw forward, zero state touched.
    // #6220: BILI_PLUGIN_BYPASS overrides this decision per request —
    //   "on"  → force bypass (every request forwarded verbatim)
    //   "off" → never bypass (ignore the header)
    //   unset → current behavior (the header decides)
    const bypassOverride = pluginBypassOverride();
    const headerBypass = headerValue(req, BILI_PLUGIN_BYPASS_HEADER) === "1";
    if (bypassOverride === "on" && !bypassOverrideOnWarned) {
        bypassOverrideOnWarned = true;
        log("warn", "BILI_PLUGIN_BYPASS=on — every inbound request is forwarded verbatim (no tool injection, no nudge, no session binding); if the in-process compressor is not loaded, traffic goes out with NO compression (#6220)");
    }
    if (bypassOverride === "off" && headerBypass && !bypassOverrideOffWarned) {
        bypassOverrideOffWarned = true;
        log("warn", "BILI_PLUGIN_BYPASS=off — inbound x-bili-plugin-bypass header ignored; legacy in-process compression sessions now run the full bili pipeline (their acp-store history degrades to a read-only archive) (#6220)");
    }
    const bypass = bypassOverride === "on" || (bypassOverride === "auto" && headerBypass);
    if (bypass) {
        const reason = bypassOverride === "on" ? "forced by BILI_PLUGIN_BYPASS=on" : "legacy in-process compression";
        log("debug", `bypass: ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")} — raw passthrough (${reason})`);
        await forward(req, res, opts, scrubBiliEnvelopeFields(scrubMsgIdFields(scrubCompatDrop(scrubAnthropicPck(protocol, bodyBuffer, log), compatDropPaths, log), log), log), null, core, config, log, route, instanceId, undefined, undefined, undefined, googleModel ?? vertexModel);
        return;
    }
    const countTokens = isCountTokensRequest(req.method ?? "GET", urlPath, bodyLen > 0);
    // Per-request context limit: look up body.model against the per-route model
    // declaration in providers.json first (same model can have different
    // windows behind different relays), then the built-in table. Falls back to
    // the global env default if neither matches.
    // Parse body once and reuse everywhere (fixes duplicate JSON.parse).
    let parsed: unknown = null;
    let bodyText: string | undefined;
    let bodyParseDeferred = false;
    let deferredMsgCount = 0;
    // #8966: set when the rid-anchored incremental probe arms; carried into the
    // lane prepare so it can decode only the delta tail instead of the whole
    // re-sent conversation. Undefined => legacy full parse.
    let incrHit: IncrProbeHit | undefined;
    if (protocol && bodyLen > 0) {
        if (streamed) {
            // #8966 direction 1/4: the streaming arm. scanStreamed ran after
            // protocol resolution; run the shared probe core over that scan. The
            // gate excludes pf/plugin/count-tokens/responses-compact requests, so
            // those gate fields are their excluded values here.
            const incrResult = streamScan
                ? probeStreamedBody(streamScan, streamed, protocol, {
                    protocol,
                    pfOwned: false,
                    responsesCompact: false,
                })
                : null;
            if (incrResult !== null) {
                incrHit = incrResult.hit;
                parsed = incrResult.synth;
                bodyParseDeferred = true;
                deferredMsgCount = incrResult.hit.total;
            } else {
                // not armed: materialize + legacy parse. The streaming probe
                // already ran and returned null (deterministic), so the legacy
                // re-probe would also return null — skip it, parse directly.
                await ensureBodyBuffer();
                bodyText = bodyBuffer.toString("utf8");
                try {
                    parsed = JSON.parse(bodyText);
                } catch {
                    parsed = null;
                }
            }
        } else {
        bodyText = bodyBuffer.toString("utf8");
        // #8994: whether this request carries the pf handshake family — feeds
        // the egress-incremental probe's pfOwned flag below (pf forced off
        // under eg mode). The #7398 deferred-parse gate that used to consume
        // it here was retired with the watermark fastpath engine (#9435).
        const pfProto = req.headers["x-bili-pf-count"] !== undefined || req.headers["x-bili-pf-delta"] !== undefined || req.headers["x-bili-pf-tail-ids"] !== undefined;
        // #8966 egress-plane incremental-resend arm (rid-anchored). The proxy
        // channel (no plugin handshake, no envelope) re-sends the FULL
        // conversation every turn; on a 100MB-class body the legacy path below
        // JSON.parses all of it each turn. This probe locates the fork anchor
        // by the server-issued ACP rid tag the client echoed back — NEVER by
        // byte prefix, which churns — so the lane prepare can take the prefix
        // from the egress ledger and decode ONLY the delta tail.
        // #9633 retired the full-parse fallback: a session-shaped body NEVER
        // returns null. Outcomes now: a GATE MISS — wrong lane (pf-owned,
        // responses-compact), an auxiliary sidecar, plane OFF — returns null and
        // the legacy parse below still serves it (those bodies are not the
        // session conversation). An ANCHORED or ANCHOR-LOST body VERIFIES or
        // THROWS IncrementalResendError (loud 500): a body that carries an anchor
        // may be a client-truncated [anchor+delta] whose prefix lives ONLY in the
        // ledger, and a full parse would silently drop it (rule 0). A body with
        // NO anchor and NO model reply returns a BOOTSTRAP hit — the whole
        // conversation is the incremental tail; assemble books it ONLY against
        // an empty ledger and rejects loudly against a non-empty one (#9604).
        // A stale/absent anchor is still detected later, at assemble time, where
        // it THROWS as well.
        // B#1: countTokens is a consumer of the (possibly synthesized) body
        // that the other deferred-body consumers already exclude; a large
        // countTokens body carrying a wire anchor would otherwise arm the
        // probe and hand prepareCountTokens a messages:null synth (count~0 or
        // an upstream 400). Keep countTokens on the legacy full parse.
        // #9633/#9000: auxiliary sidecars (zcode aux / grok / codebuddy aux —
        // the same header set the streaming path excludes) never arm the probe:
        // their payload is not the session conversation, so it must not be
        // deferred to a synth nor bootstrapped into the ledger.
        if (!bodyParseDeferred && protocol !== null && !countTokens && !isAuxiliarySidecarByHeaders(req.headers)) {
            const incrResult = probeIncrResend({
                gate: {
                    protocol,
                    pfOwned: pfProto && !egressPlaneGateOn(), // #8994: pf forced off under eg mode
                    responsesCompact,
                },
                bodyText,
                gateOn: egressPlaneGateOn(),
            });
            if (incrResult !== null) {
                incrHit = incrResult.hit;
                parsed = incrResult.synth;
                bodyParseDeferred = true;
                deferredMsgCount = incrResult.hit.total;
            }
        }
        if (!bodyParseDeferred) {
            // #9633: the full parse below serves ONLY the gate-miss bodies above
            // (wrong lane / sidecar / plane OFF) and bodies the probe could not
            // span-scan (envelope shapes, malformed JSON). A session-shaped body
            // never reaches here: the probe armed it or threw.
            try {
                parsed = JSON.parse(bodyText);
            } catch {
                parsed = null;
            }
        }
        }
    } else if (streamed) {
        // protocol resolved null (unknown wire) or the body is empty: the request
        // will be relayed/passthrough'd, which reads bodyBuffer — materialize.
        await ensureBodyBuffer();
    }
    // #7168/#7439: intercept DSH client extensions (default) — strip top-level
    // `dsh_*` so the 8 MiB `dsh_session_log` is never forwarded upstream. Gated by
    // the `passDshExtensions` rollout flag (default OFF = strip); release it once
    // the client-extension sideband ships (#6785 / #7439). See
    // withoutDshClientExtensions + src/rollout.ts.
    if (!featureEnabled("passDshExtensions")) parsed = withoutDshClientExtensions(parsed);
    // Capture the raw-wire verdict before unwrapping or preparing can mutate
    // parsed. Only these scalars are needed for the post-forward bookkeeping.
    // #8966 deferred arm: `parsed` is the synth marker (conversation array =
    // null), so preparePluginWireMetadata cannot read comparability off it.
    // Compute the verdict from the real wire's delta element spans — the
    // post-anchor tail; the pre-anchor head is the already-booked ledger prefix
    // (vetted when it arrived as a tail in an earlier turn) — and hand it over
    // as the deferred override.
    let incrComparable: boolean | undefined;
    if (incrHit !== undefined) {
        if (incrHit.threads !== undefined) {
            // #9214: a threads delta IS the parsed messages array — there are no
            // wire spans to slice.
            incrComparable = comparableHistory(incrHit.threads.deltaMessages as unknown[]);
        } else try {
            const deltaEls: unknown[] = [];
            for (const span of incrHit.elementSpans.slice(incrHit.anchorIndex + 1)) {
                deltaEls.push(JSON.parse(incrHit.body.sliceText(span.start, span.end)));
            }
            incrComparable = comparableHistory(deltaEls);
        } catch (err) {
            // #9044: a delta element we cannot parse means we cannot certify this
            // turn as text-comparable — fail closed (the fork gate refuses) rather
            // than guess, and log so the degradation is not silent.
            log("warn", `[incr-comparable] delta element parse failed (${err instanceof Error ? err.message : String(err)}) — treating the turn as non-comparable (fail-closed, #9044)`);
            incrComparable = undefined;
        }
    }
    const rawWireMetadata = protocol ? preparePluginWireMetadata(bodyBuffer, parsed, streamed?.wireHash, incrComparable) : undefined;
    // Only Claude Code answers the decline by dropping threads. It defers MCP tools behind tool
    // search, so its bili MCP registration (keyed by its session id) counts when the tools are off the wire.
    const ccSessionId = req.headers["x-claude-code-session-id"];
    const biliCompressesThis = typeof ccSessionId === "string" && (declaresMcpBiliToolsOnWire(parsed) || consumePluginRegisterFor(ccSessionId) !== undefined);
    const declinedThreadsBeta = protocol === "anthropic" ? threadsBetaToDecline(parsed, req.headers["anthropic-beta"], biliCompressesThis) : undefined;
    if (declinedThreadsBeta !== undefined) {
        log("info", `[threads] declined ${declinedThreadsBeta} for a session bili compresses — the client retries without threads and sends full history (#2701)`);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `Unexpected value(s) \`${declinedThreadsBeta}\` for the \`anthropic-beta\` header. Please consult our documentation at docs.claude.com or try again without the header.` } }));
        return;
    }
    // #3129: CloudCode/Antigravity v1internal dialect — unwrap the outer envelope
    // so the pipeline sees a standard GoogleRequest, and decide identity. The
    // inner request.sessionId is a constant FNV-1a hash, so identity comes from
    // the stable Conversation ID in the system instruction instead. Background
    // utility calls bypass the ACP state machine entirely (verbatim passthrough).
    let v1Meta: Record<string, unknown> | undefined;
    let v1Model: string | undefined;
    let v1ConvId: string | undefined;
    if (protocol === "google" && parsed !== null && isV1InternalRequest(urlPath, parsed)) {
        const unwrapped = unwrapV1Internal(parsed as Record<string, unknown>);
        parsed = unwrapped.inner;
        v1Meta = unwrapped.meta;
        v1Model = unwrapped.model ?? undefined;
        v1ConvId = extractConversationId(unwrapped.inner) ?? undefined;
        if (isV1BackgroundSideRequest(unwrapped.meta, unwrapped.inner)) {
            log("info", `v1internal background utility call (requestType=${typeof unwrapped.meta.requestType === "string" ? unwrapped.meta.requestType : "micro"}) — verbatim passthrough, ACP state machine bypassed (#3129)`);
            await forward(req, res, opts, scrubBiliEnvelopeFields(scrubMsgIdFields(scrubCompatDrop(scrubAnthropicPck(protocol, bodyBuffer, log), compatDropPaths, log), log), log), null, core, config, log, route, instanceId, undefined, undefined, undefined, v1Model ?? googleModel ?? vertexModel);
            return;
        }
        log("debug", `v1internal envelope unwrapped (model=${v1Model ?? "?"} convId=${v1ConvId ?? "none"})`);
    }
    // #1295: declared commandcode endpoints wrap an openai-completions-shaped
    // conversation in a nested CLI envelope ({params{...}}). Unwrap it here so
    // everything below — inbound count, #1284 disambiguation, model/window
    // resolution, session binding, kernel prepare — sees flat OpenAI.
    // rewrapCommandcodeBody restores the envelope at the final forward boundary.
    // Strict fidelity (#1284 precedent): a body that is not a convertible
    // STREAMING CLI conversation relays verbatim with a one-time loud warning —
    // never a partial conversion (docs/wire-contracts.md).
    let ccMeta: CommandcodeEnvelopeMeta | undefined;
    if (wireFamily === "commandcode" && protocol !== null) {
        const unwrapped = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
            ? unwrapCommandcodeBody(parsed as Record<string, unknown>)
            : undefined;
        if (!unwrapped) {
            const relayKey = `cc:${upstreamOrigin}${urlPath}`;
            if (!nonConversationRelayWarned.has(relayKey)) {
                nonConversationRelayWarned.add(relayKey);
                if (nonConversationRelayWarned.size > NON_CONVERSATION_RELAY_WARN_CAP) {
                    nonConversationRelayWarned.delete(nonConversationRelayWarned.values().next().value as string);
                }
                log("warn", `[commandcode] declared endpoint body is not a convertible streaming CLI conversation — relaying verbatim to ${maskUrlsInText(upstreamOrigin)} (#1295) — ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")}`);
            }
            await forward(req, res, opts, scrubMsgIdFields(bodyBuffer, log), null, core, config, log, route, instanceId, undefined);
            return;
        }
        parsed = unwrapped.body;
        ccMeta = unwrapped.meta;
    }
    // zed cloud envelope: unwrap the `{thread_id, prompt_id, provider, model,
    // provider_request}` wrapper so everything below — #1284 disambiguation,
    // model/window resolution, session binding, kernel prepare — sees the
    // standard provider wire. rewrapZedEnvelope restores the envelope at the
    // final forward boundary. Strict fidelity (#1284 precedent): a body the
    // classifier promised but the codec cannot convert relays verbatim with a
    // one-time loud warning — never a partial conversion.
    let zedMeta: ZedEnvelopeMeta | undefined;
    let zedThreadId: string | undefined;
    if (wireFamily === "zed" && protocol !== null) {
        const unwrapped = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
            ? unwrapZedEnvelope(parsed as Record<string, unknown>)
            : undefined;
        if (!unwrapped) {
            const relayKey = `zed:${upstreamOrigin}${urlPath}`;
            if (!nonConversationRelayWarned.has(relayKey)) {
                nonConversationRelayWarned.add(relayKey);
                if (nonConversationRelayWarned.size > NON_CONVERSATION_RELAY_WARN_CAP) {
                    nonConversationRelayWarned.delete(nonConversationRelayWarned.values().next().value as string);
                }
                log("warn", `[zed] /completions envelope body is not a convertible zed cloud request — relaying verbatim to ${maskUrlsInText(upstreamOrigin)} — ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")}`);
            }
            await forward(req, res, opts, bodyBuffer, null, core, config, log, route, instanceId, undefined);
            return;
        }
        parsed = unwrapped.innerBody;
        zedMeta = unwrapped.meta;
        zedThreadId = unwrapped.threadId;
        // The google arm's inner body carries no model (Gemini's is path-based);
        // the ENVELOPE's `model` is the only source on this wire.
        if (protocol === "google" && googleModel === undefined) googleModel = zedMeta.model;
    }
    // #2824: one cheap raw-text pass decides whether the incoming-image index
    //  (#1995/#2607) can find anything — a provably image-free body skips BOTH
    //  index builds (each one re-converts the full history wire→core). The
    //  predicate over-approximates by design; see bodyMightCarryImages.
    const bodyMayCarryImages = protocol !== null && bodyText !== undefined ? bodyMightCarryImages(bodyText, protocol) : false;
    // The raw body text survives only while a deferred parse owns it
    // (#8966 incremental-resend arms): the conversation array exists nowhere
    // else until the deferred body is materialized. The #5403/#5418
    // watermark-fastpath retention branch was retired with the engine (#9435).
    if (!bodyParseDeferred) bodyText = undefined;
    // #903: inbound message count for the per-request cost line — messages
    // (anthropic/openai) or input (responses); null when the body has neither.
    // A deferred body carries the count the span scan measured.
    const inboundMsgs: number | null = (() => {
        if (bodyParseDeferred) return deferredMsgCount;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        const p = parsed as Record<string, unknown>;
        if (Array.isArray(p.messages)) return p.messages.length;
        if (Array.isArray(p.input)) return p.input.length;
        return null;
    })();
    // #1395 step 3 (#1421): chain-checkpoint ENFORCEMENT — first-processor-
    // wins. A verifiable checkpoint means an upstream bili already ran the
    // pipeline on this exact body: forward it verbatim (pipeline skipped)
    // instead of re-running kernel/injection. Only trusted verdicts skip;
    // stale-unmatched carriers are stripped and processed normally (this
    // instance becomes the processor and re-stamps on egress in forward()).
    // Gated like the legacy artifact fallback (chainContentDetection) and
    // skipped when x-bili-hop is present (that path already decides).
    let chainSkip = false;
    if (protocol && hopMarker === undefined && opts.chainContentDetection !== false && parsed !== null && typeof parsed === "object") {
        try {
            const chainCtx = evaluateChain(parsed, protocol);
            if (chainCtx.verdict !== "none") {
                const sel = chainCtx.selected;
                const selTxt = sel ? ` (v=${sel.v} processor=${sel.processor} issued-at=${sel.issuedAt} request-id=${sel.requestId})` : "";
                const malTxt = chainCtx.malformed > 0 ? ` malformed=${chainCtx.malformed}` : "";
                const head = `[chain] inbound ${protocol} request carries ${chainCtx.candidates.length} chain checkpoint(s) — verdict=${chainCtx.verdict}${selTxt}${malTxt}`;
                switch (chainCtx.verdict) {
                    case "valid":
                        chainSkip = true;
                        log("info", `${head}; first-processor-wins: forwarding verbatim, pipeline skipped (#1421)`);
                        break;
                    case "recent-mismatch":
                        chainSkip = true;
                        log("warn", `${head}; interop: forwarding verbatim + warn (well-formed fresh checkpoint, no digest match — body may have drifted since stamp) (#1421)`);
                        break;
                    case "stale":
                        if (chainCtx.selectedMatched) {
                            chainSkip = true;
                            log("warn", `${head}; digest match but out-of-window/future timestamp — forwarding verbatim + warn (replay or clock skew) (#1421)`);
                        } else {
                            parsed = extractChainCarriers(parsed, protocol).stripped;
                            log("info", `${head}; no digest match — stripping stale checkpoint(s), processing normally (#1421)`);
                        }
                        break;
                    case "invalid":
                        log("warn", `${head}; never trusted — processing normally (#1421)`);
                        break;
                }
            }
        } catch (err) {
            log("debug", `[chain] evaluation failed (${String(err)}); ignoring`);
        }
    }
    // #806: a parseable body missing the conversation field used to crash the
    // kernel's conversation-signal fingerprint (body.messages.find on undefined —
    // top-level arrays included) and surface as an opaque 502; #806 answered that
    // with a 400. #1284 showed the 400 is the wrong verdict for the common case:
    // the native fetch patch claims by URL SHAPE alone (isModelApiUrl), which
    // cannot tell a model endpoint from any other API ending in /messages or
    // /chat/completions — a dsh plugin writing single-message records to
    // .../sessions/<id>/messages died with an unretryable 400 before ever
    // reaching its own upstream. The proxy is the only layer that sees both URL
    // and body, so the body is the deciding signal: not a model conversation ⇒
    // relay verbatim, exactly like the unparseable-body path — the upstream
    // rejects its own API contract. (#806's crash cannot recur: a verbatim
    // forward never enters the kernel.)
    // Resolve both the context model and exact wire model before any verbatim
    // path can forward without a Prepared request.
    const bodyModel = parsed && typeof parsed === "object" && "model" in parsed && typeof parsed.model === "string" ? parsed.model : undefined;
    const vertexPathModel = vertexModel !== undefined ? normalizeVertexModelId(vertexModel) : undefined;
    const requestModel = bodyModel ?? googleModel ?? vertexPathModel ?? v1Model;
    const throttleModel = v1Model ?? googleModel ?? vertexModel ?? bodyModel;
    if (parsed !== null) {
        const p = typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
        // RETIRED-PROTOCOL GUARD (#8994/#9011): reject a request whose body still
        // carries the retired envelope fields (x_bili_env / x_bili_system). This
        // sits before the verbatim-relay (which would only scrub them) and before
        // any lane consumes the body, so a stale client gets a hard "retired" 400
        // instead of a silently-dropped field. (header envelope surface is already
        // rejected earlier, so this scan only ever reports body fields.)
        const retiredFields = inspectEnvelopeRetirement(req.headers, parsed);
        if (retiredFields.length > 0) {
            log("warn", `envelope-retirement: rejecting request carrying retired envelope field(s): ${retiredFields.join(", ")}`);
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({
                error: {
                    type: "invalid_request_error",
                    message: `the x-bili-env envelope protocol has been retired (#8994/#9011) and is no longer accepted; this request carries retired envelope field(s): ${retiredFields.join(", ")}`,
                },
            }));
            return;
        }
        // Per-lane vendor conversation field: openai/anthropic = `messages`,
        // responses = `input`, google = `contents` (a string input is also a
        // valid responses body — the shape check below treats a string value
        // as "no conversation array", so it hits the verbatim relay).
        const vendorField = protocol === "responses" ? "input" : protocol === "google" ? "contents" : "messages";
        const noVendorConversation = !p || (p[vendorField] !== null && typeof p[vendorField] !== "string" && !Array.isArray(p[vendorField]));
        // Responses-shape exceptions: /responses/compact and chain
        // continuations (previous_response_id) legitimately carry no input
        // array — they are not malformed, and the lane owns their handling
        // (the compact passthrough base with resetAfterSuccess; chain
        // continuations are parsed by prepareResponses). Relaying them
        // verbatim here would skip all of that.
        const responsesOwnsShape = protocol === "responses" && (responsesCompact || typeof p?.previous_response_id === "string");
        if (!responsesOwnsShape && noVendorConversation) {
            const relayKey = `${upstreamOrigin}${urlPath}`;
            if (!nonConversationRelayWarned.has(relayKey)) {
                nonConversationRelayWarned.add(relayKey);
                if (nonConversationRelayWarned.size > NON_CONVERSATION_RELAY_WARN_CAP) {
                    nonConversationRelayWarned.delete(nonConversationRelayWarned.values().next().value as string);
                }
                log("warn", `[${protocol}] body has no "messages" array — not a model conversation; relaying verbatim to ${maskUrlsInText(upstreamOrigin)} instead of rejecting (#1284) — ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")}`);
            }
            await forward(req, res, opts, scrubBiliEnvelopeFields(scrubMsgIdFields(scrubCompatDrop(scrubAnthropicPck(protocol, bodyBuffer, log), compatDropPaths, log), log), log), null, core, config, log, route, instanceId, undefined, undefined, undefined, throttleModel);
            return;
        }
    }

    // Only the path-derived Vertex id is normalised: it is the one id whose
    // spelling the wire itself guarantees (the publisher path), and dropping an
    // `@version` tag is what makes the registry lookup and the compress
    // thresholds land on the right row.

    if (vertexModel !== undefined && vertexPathModel !== undefined && vertexPathModel !== vertexModel && !vertexModelNormalised.has(vertexModel)) {
        if (vertexModelNormalised.size < VERTEX_MODEL_LOG_CAP) vertexModelNormalised.add(vertexModel);
        log("info", `[anthropic] Vertex model id normalised ${vertexModel} -> ${vertexPathModel}; the @version tag is not part of the publisher model id on this wire`);
    }

    // Capture the CLIENT's raw incoming request (before bili rebuilds) to
    // resolve whether codex sends previous_response_id + full input vs delta.
    if (opts.debug && parsed && typeof parsed === "object") {
        const p = parsed as Record<string, unknown>;
        const hasPrev = p.previous_response_id !== undefined;
        const inLen = Array.isArray(p.input) ? p.input.length : 0;
        log("info", `[debug] INCOMING previous_response_id=${hasPrev ? String(p.previous_response_id).slice(0, 16) : "absent"} input_items=${inLen} instructions=${p.instructions !== undefined ? "present" : "absent"}`);
    }
    // Per-request context limit + compression tuning: look up body.model against
    // the per-route model declaration first, then the built-in table / registry.
    // Compress settings (global → provider → model) merge deepest-field-wins and
    // are applied on top of the resolved limit. `compress.contextLimit` (an
    // absolute number, a "70%" string of the native window, or unset → native)
    // overrides the table.
    let reqConfig = config;
    // #736: the resolved NATIVE window (before the compress.modelContextLimit
    // override and the codex align) plus what shrank the effective window below
    // it — threaded into preflightCompressIfNeeded so a fail-fast can tell the
    // operator that their own setting, not the upstream, is the wall they hit.
    let resolvedNativeWindow: number | undefined;
    let windowShrinkReason: "operator" | "codex" | undefined;
    // The window was clamped to a codex live-table value that already reserves
    // codex's own output headroom (effective_context_window_percent) — see
    // codexWindowNetsOutputHeadroom. Gates the default output reservation below.
    let codexWindowNetsOutput = false;
    // True when the resolved native window came from a low-confidence fallback
    // (built-in table / env default) instead of an authoritative source — such
    // windows get an effective-floor after output-headroom reservation (see
    // FALLBACK_EFFECTIVE_WINDOW_FLOOR). Cleared when an async registry hit
    // replaces the value.
    let nativeFromFallback = false;
    // C4 (PR #7684): model judged on the anonymous default window THIS request
    // (set inside the window block; read again where the session is bound, to
    // apply / record the session-local ratchet).
    let ratchetableWindowModel: string | undefined;
    // Effective compression prompts for this request: resolved from the same
    // three-level cascade (global → provider → model) as the limit above, then
    // threaded into every prepare* path so the system prompt, the nudge text,
    // and the compress-loop system prompt all use one consistent Prompts set
    // (kernel contract: renderNudgeText and the adapter prompt must match).
    let reqPrompts: Prompts = defaultPrompts;
    let reqSurface: PackSurface = {};
    let reqSurfacePack = "default";
    let wsSourceForLog: string | undefined;
    // [#1336] host-only plan-aware search flag for this request scope (three-
    // level merge); stamped onto the session below like the other per-request
    // policies. Off unless compress.search.planAware=true at some level.
    let resolvedSearchPlanAware = false;
    let reqModelId: string | undefined;
    if (parsed && typeof parsed === "object") {
        // Gemini's model lives in the request path, every other wire carries it
        // in the body — either way the window/config block below needs one.
        const model = requestModel;
        reqModelId = typeof model === "string" ? model : undefined;
        if (model) {
            const embeddedUrl = providerDestUrl;
            // Native-window resolution order: (0) per-request TIER EVIDENCE
            // that this request runs on an expanded tier — (a) the client's
            // `anthropic-beta` larger-context negotiation (context-1m-… →
            // 1,000,000) or (b) an [Nm]-suffixed model name (claude-opus-5-5[1m]
            // → 1M) — the most direct evidence of the window the upstream will
            // serve, so it outranks every static source (the model table /
            // registry list the STANDARD window, e.g. 200K for claude); (1) a cooperative
            // plugin's report (the agent's own config — most authoritative, gated
            // on the x-bili-plugin marker so a plain client cannot rewrite the
            // nudge denominator by name); (1b) the launcher's per-model
            // windows (BILI_LAUNCHER_MODEL_WINDOWS — the client's own
            // models.json/models.yml contextWindow, authoritative for this
            // deployment, no header trust needed since only the launcher
            // sets the env); (2) the user's per-route per-model declaration —
            // operator-controlled and deployment-specific: the same model name
            // can have different windows behind different relays (a private
            // relay may serve gpt-5.6-sol at 272K while models.dev lists the
            // official 1M), so an explicit declaration always outranks the
            // auto-fetched registry (#344); (3) a WARM models.dev registry
            // cache (daily refresh — outranks the static table whenever
            // already resident; peek never fetches, cold start skips to (4)
            // without blocking) — for TIER-GATED families (claude-) a registry
            // value above the built-in standard window is capped back to the
            // standard when rank 0 saw no tier evidence (#1321: models.dev
            // advertises the max tier, plain plans serve the standard one);
            // (4) the built-in CONTEXT_LIMIT_TABLE
            // fallback. Operator tuning via compress.modelContextLimit still
            // outranks everything inside resolveRequestConfig.
            const host = (() => { try { return embeddedUrl ? new URL(embeddedUrl).host : undefined; } catch { return undefined; } })();
            const betaWindow = anthropicBetaContextWindow(req.headers);
            const suffixWindow = expandedContextSuffixWindow(model);
            const hasTierEvidence = betaWindow !== undefined || suffixWindow !== undefined;
            const pluginWindow = pluginHeadersMatchModel(req.headers, model) ? pluginReportedContextWindow(req.headers) : undefined;
            // Runtime-table fallback for the window (#955): only when this
            // request's plugin sent no window header AND the latest
            // runtime-info entry matches THIS request's model — a stale
            // post-switch entry must never size a different model. #1531:
            // header-less plugin agents (omp native binds via identity
            // register + prompt_cache_key stamping, never x-bili-plugin)
            // resolve their report by conversation signal instead of the
            // header — with the header present the agent table still wins
            // exclusively (a plain client can only ever miss, not hit).
            const runtimeAgent = pluginAgentHeader(req.headers);
            const runtimeEntry = runtimeAgent !== undefined
                ? pluginRuntimeInfoFor(runtimeAgent, model)
                : pluginRuntimeInfoForConversation(runtimeConversationId(req.headers, parsed, opts.sessionHeader), model);
            const runtimeWindow = pluginWindow === undefined ? runtimeEntry?.contextWindow : undefined;
            const launcherWindow = launcherContextWindow(model);
            const configuredModelEntry = resolveModelEntry(opts.routes, embeddedUrl, model);
            const configuredWindow = configuredModelEntry.entry?.context && configuredModelEntry.entry.context > 0 ? configuredModelEntry.entry.context : undefined;
            const operatorWindowTuned = resolveCompress(opts.routes, embeddedUrl, model, opts.compress).modelContextLimit !== undefined;
            // #2317: the providers key this request resolved against (or proof of a
            // route-miss) plus the origin/host the match ran on — surfaced by the
            // [window]/clamp lines, the once-per-upstream route-miss WARN, and the
            // preflight fail-fast note, because a silent miss drops every per-provider
            // override while the registry value happens to look plausible.
            const routeKey = findRouteKey(opts.routes, embeddedUrl);
            const providerKeys = Object.keys(opts.routes);
            const routeLabel = routeKey !== undefined
                ? hostIdForLog(routeKey)
                : (providerKeys.length > 0 ? "miss" : "none");
            let diagOrigin: string | undefined;
            if (embeddedUrl) {
                try {
                    const u = new URL(embeddedUrl);
                    // .origin is the string "null" for non-special schemes (mitm://),
                    // which would collapse every MITM relay into one dedupe bucket —
                    // derive scheme+host directly instead (#2317 review).
                    if (u.host) diagOrigin = `${u.protocol}//${u.host}`;
                } catch {}
            }
            const peekWindow = capRegistryWindowByStandard(model, peekRegistryContext(model, host), hasTierEvidence);
            // The operator's explicit per-model declaration (providers.<upstream>
            // .models.<model>.context) is a hard ceiling on the plugin/host-
            // declared window: the host knows the model's true window, the
            // operator knows their deployment's limits — when both are present
            // take min, so an operator shrink (gate S4: pi declares 262144,
            // operator sets 16384) fires folds as configured instead of being
            // outranked by the host declaration. Either alone behaves exactly
            // as before.
            const pluginWindowCapped = pluginWindow !== undefined && configuredWindow !== undefined
                ? Math.min(pluginWindow, configuredWindow)
                : undefined;
            let native = betaWindow
                ?? suffixWindow
                ?? pluginWindowCapped
                ?? pluginWindow
                ?? runtimeWindow
                ?? launcherWindow
                ?? configuredWindow
                ?? peekWindow
                ?? lookupContextLimit(model);
            // Fallback = no authoritative source AND the operator did not
            // explicitly tune the window via compress.modelContextLimit (an
            // explicit tuning is owned by the operator — never floored). The
            // beta/suffix windows are authoritative (the client's own runtime
            // negotiation), so they also clear the fallback flag.
            nativeFromFallback = !betaWindow && !suffixWindow && !pluginWindow && !runtimeWindow && !launcherWindow && !peekWindow && !configuredWindow && !operatorWindowTuned;
            if (!native) {
                native = capRegistryWindowByStandard(model, await contextFromRegistry(model, host), hasTierEvidence);
                if (native) nativeFromFallback = false;
            }
            // #2336: agent-registry recipes are the FALLBACK layer — bili's
            // own named providers (file) win per provider name.
            reqConfig = resolveRequestConfig(config, opts.routes, embeddedUrl, model, native, opts.compress, { ...agentProviderRecipes(), ...opts.namedProviders ?? {} });
        // C4 (PR #7684): remember that THIS request judged the model on the
        // anonymous default window (no declaration of any kind, and an
        // operator-tuned window never counts as the default). The session-local
        // ratchet is applied / recorded where the session is bound (below).
        if (native === undefined && !operatorWindowTuned) ratchetableWindowModel = model;
            {
                const wsSource = betaWindow ? "anthropic-beta" : suffixWindow ? "model-suffix" : pluginWindowCapped ? "plugin+configured-cap" : pluginWindow ? "plugin" : runtimeWindow ? "runtime-info" : launcherWindow ? "launcher" : configuredWindow ? "configured" : peekWindow ? "registry-peek" : native ? "table-or-registry" : "default";
                wsSourceForLog = wsSource;
                if (noteWindowSource(model)) {
                    // #2096: label what this value IS — the pre-reservation base.
                    // The output-headroom reservation below shrinks
                    // reqConfig.modelContextLimit per request; its result gets
                    // its own [headroom] line so one label can't carry two values.
                    log("info", `[window] model=${model} source=${wsSource} native=${native ?? "none"} base=${reqConfig.modelContextLimit} launcher=${launcherWindow ?? "none"} configured=${configuredWindow ?? "none"} peek=${peekWindow ?? "none"} fallback=${nativeFromFallback} upstream=${embeddedUrl ? hostIdForLog(embeddedUrl) : "none"} route=${routeLabel}`);
                    if (configuredModelEntry.viaNormalization && configuredWindow !== undefined)
                        log("info", `[window] model=${model} matched providers entry "${configuredModelEntry.declaredName}" via separator/case normalization (client renamed the model id) — configured=${configuredWindow}`);
                    // #1569: a cooperating plugin is present but its configured
                    // window never arrived — the host's own limit.context is not
                    // reaching us, and nudge bands / emergency depth are being
                    // sized against a guessed denominator. Say so once per model
                    // instead of degrading silently into registry-peek.
                    if (runtimeAgent !== undefined && pluginWindow === undefined && runtimeWindow === undefined) {
                        log("warn", `[window] model=${model} agent=${runtimeAgent} sent no context window (x-bili-plugin-context-window absent, no matching runtime-info) — host-configured limit not reaching the proxy; sizing against ${wsSource}`);
                    }
                    // #5490: NOTHING resolved — not even the built-in table or the
                    // registry — so the session rides the anonymous default window.
                    // Today that read as a healthy info line; say it is a guess,
                    // once per process, with the declaration that fixes it.
                    if (nativeFromFallback && native === undefined) {
                        log("warn", `[window] model=${model} resolved to NOTHING (no tier evidence, plugin/launcher report, configured declaration, registry entry, or built-in table match) — sizing against the anonymous default ${reqConfig.modelContextLimit}; declare providers.<upstream>.models.${model}.context (and .output) for this deployment to size it properly (#5490)`);
                    }
                }
            }
            const declaredNames = routeKey !== undefined ? Object.keys(opts.routes[routeKey]?.models ?? {}) : [];
            if (routeKey === undefined && providerKeys.length > 0) warnRouteMissIfNew(diagOrigin, model, providerKeys, log);
            else if (routeKey !== undefined && declaredNames.length > 0 && configuredModelEntry.entry === undefined) warnModelNameMissIfNew(diagOrigin, model, declaredNames, log);
            resolvedNativeWindow = native;
            // 优先客户端声明及当前 Codex 缓存，再用发布时模型表对齐窗口，避免旧表误裁剪新模型。
            // An operator's explicit compress.modelContextLimit is exempt
            // (operator tuning is owned by the operator — never floored and
            // never clamped); the clamped value is authoritative for this
            // client (codex's own config), so it also clears the
            // low-confidence fallback flag.
            const aligned = operatorWindowTuned
                ? { limit: reqConfig.modelContextLimit, clamped: false }
                : codexAlignedWindow(reqConfig.modelContextLimit, model, req.headers, pluginWindow ?? runtimeWindow ?? launcherWindow, nativeFromFallback);
            if (!operatorWindowTuned && aligned.source === "codex-config-window" && !codexConfigWindowWarned.has(model)) {
                codexConfigWindowWarned.add(model);
                log("warn", `[codex] model=${model}: no live model table readable under ${process.env.CODEX_HOME || "~/.codex"} (model_catalog_json / models_cache.json missing or invalid) — aligning against config.toml model_context_window; copy your catalog into $CODEX_HOME/models_cache.json for exact sizing`);
            }
            if (aligned.clamped) {
                const before = reqConfig.modelContextLimit;
                reqConfig = { ...reqConfig, modelContextLimit: aligned.limit };
                nativeFromFallback = false;
                ratchetableWindowModel = undefined; // the client's declared window now owns this model — the ratchet must never re-parse it back (see :3064)
                windowShrinkReason = "codex";
                codexWindowNetsOutput = codexWindowNetsOutputHeadroom(aligned.source);
                log("info", `[codex] effective window clamped ${before} → ${aligned.limit} (window source=${aligned.source} for model=${model}) upstream=${embeddedUrl ? hostIdForLog(embeddedUrl) : "none"} route=${routeLabel}`);
            } else if (aligned.raised === true) {
                // #7205: bili's own codex model knowledge sizes the session
                // LARGER than the anonymous fallback did — adopt it. No shrink
                // reason: the nudge band widens with the window.
                const before = reqConfig.modelContextLimit;
                reqConfig = { ...reqConfig, modelContextLimit: aligned.limit };
                nativeFromFallback = false;
                ratchetableWindowModel = undefined; // bili's own codex table sized this model — declared knowledge, not the anonymous fallback the ratchet may touch
                codexWindowNetsOutput = codexWindowNetsOutputHeadroom(aligned.source);
                log("info", `[codex] effective window raised ${before} → ${aligned.limit} (window source=${aligned.source} for model=${model}; bili's anonymous fallback undersized the session — #7205) upstream=${embeddedUrl ? hostIdForLog(embeddedUrl) : "none"} route=${routeLabel}`);
            } else if (operatorWindowTuned && native !== undefined && reqConfig.modelContextLimit < native) {
                windowShrinkReason = "operator";
            }
            const compressCfg = resolveCompress(opts.routes, embeddedUrl, model, opts.compress);
            resolvedSearchPlanAware = compressCfg.search?.planAware === true;
            reqPrompts = resolveCompressPrompts(compressCfg);
            const surfaceRes = resolveCompressSurfaceDetailed(compressCfg);
            reqSurface = surfaceRes.surface;
            reqSurfacePack = surfaceRes.packName;
        }
    }
    let prepared: Prepared | null = null;
    // Whether this request has already been handed to forward(). `prepared`
    // cannot answer that: the codex compaction_trigger path deliberately skips
    // the kernel and forwards its own normalized body with `prepared === null`,
    // so the passthrough tail below would forward the raw body a second time.
    let forwarded = false;
    // #661: route-scoped passthrough — the global flag's semantics, limited to
    // requests whose upstream URL matches a provider route with
    // `passthrough: true` (upstreams that fingerprint the request body).
    const routePassthrough = !opts.passthrough && findRoute(opts.routes, providerDestUrl)?.passthrough === true;
    if (routePassthrough && hopMarker === undefined && protocol && parsed) {
        log("info", `[route-passthrough] ${maskUrlsInText(providerDestUrl)} matches a passthrough route — forwarding verbatim, kernel bypassed`);
    }
    // #300: `hopMarker !== undefined` means an upstream bili already processed
    // this request — skip the whole pipeline (prepared stays null) so the
    // passthrough path below forwards it verbatim. #1421: `chainSkip` is the
    // content-level twin of the same decision (verifiable checkpoint present).
    if (!opts.passthrough && !routePassthrough && !chainSkip && hopMarker === undefined && protocol && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const sessionHeader = headerValue(req, opts.sessionHeader);
        // Plugin mode (issue #1, "内外呼应"): a cooperative agent-side plugin
        // announces itself with x-bili-plugin. The proxy then treats the
        // session's tool surface as NATIVE (plugin-registered from the
        // manifest) — wire tool injection is suppressed and the compress loop
        // never intercepts proxy-named tool calls. Philosophy prompt + nudge
        // keep flowing from here; state + folding stay proxy-owned.
        //
        // Launcher mode (#162) is the header-less variant: hosts that cannot
        // attach per-request headers (claude/codex spawned by `bili claude`
        // / `bili codex`) POST /__bili/plugin/register first (Claude Code
        // SessionStart hook / codex spawn). The FIRST request that creates a
        // NEW session consumes the pending register — that session is plugin
        // mode from then on, keyed by the registered conversation id, and the
        // binding sticks via session.metadata.pluginAgent. stats.requests
        // increments inside prepare() below, so === 0 here means first sight.
        let pluginAgent = pluginAgentHeader(req.headers);
        let pluginConversation = pluginConversationHeader(req.headers);
        // The client's own conversation header (x-session-id / x-session-affinity
        // / x-opencode-session / x-acp-session) is the STRONGEST signal that two
        // requests belong to the same conversation — much stronger than the
        // content-fingerprint fallback. Prefer it over opts.sessionHeader and
        // over content hashing, so IDE clients (ZCode/Cursor) that inject a
        // fixed system-reminder into every new conversation don't collide on a
        // shared 200-char prefix and leak compression state across sessions.
        const clientConv = clientConversationHeader(req.headers);
        const convHeader = clientConv ?? sessionHeader;
        // Codex turn-metadata partitioning (#316 / PR-A): when the explicit
        // Codex turn metadata is present and cross-checked against the
        // thread-id header, partition compression state by thread_source.
        // Root ("user") turns keep the session-id header (current semantics,
        // stable across turns); subagents get their own thread-id (fresh
        // independent state per thread, #150). Untrusted metadata (absent /
        // unparseable / mismatched / unknown thread_source) → undefined, and
        // the legacy chain below is unchanged.
        const codexTurn = protocol === "responses" ? codexTurnIdentity(req.headers) : undefined;
        // Claude Code subagent discriminator (#970): subagent requests carry
        // the agent headers AND lack the main agent's system-prefix block
        // (see claudeSubagentAgentId for the two-signal contract). Hoisted so
        // the conversation split, the pending-register guard, and the plugin
        // conversation binding below all test the same signal.
        const systemTextsForSplit: string[] =
            typeof (parsed as { system?: unknown }).system === "string"
                ? [(parsed as { system: string }).system]
                : Array.isArray((parsed as { system?: unknown }).system)
                  ? (parsed as { system: { text?: unknown }[] }).system
                        .map((b) => (typeof b?.text === "string" ? b.text : ""))
                        .filter((t) => t.length > 0)
                  : [];
        const claudeSub = protocol === "anthropic" ? claudeSubagentAgentId(req.headers, systemTextsForSplit) : undefined;
        const responsesIdentity = protocol === "responses"
            ? preferZedThreadIdIdentity(
                  codexTurn
                      ? { value: codexTurn.value, source: "header" as const, clientProvided: true }
                      : preferKiroConversationIdentity(
                            preferPromptCacheKeyIdentity(
                                conversationIdentityResponses(parsed as ResponsesRequestBody, convHeader),
                                parsed as ResponsesRequestBody,
                            ),
                            parsed,
                            req.headers,
                        ),
                  zedThreadId,
              )
            : undefined;
        // OpenAI chat mirrors the responses pck promotion: clients that replay
        // full history statelessly (omp chat-completions via a relay) send NO
        // conversation headers, so the kernel's openai signal falls to a hash of
        // the first user message that never matches the session id the agent
        // plugin registered (identity register is keyed by the omp session
        // uuid). prompt_cache_key (stamped by the omp plugin, or sent natively)
        // is the client's own stable per-conversation id — promote it over the
        // fingerprint only; a real conversation header stays stronger.
        const openaiSignal = protocol === "openai"
            ? conversationSignalOpenai(parsed as OpenAIRequestBody, convHeader)
            : "";
        const openaiIdentity = protocol === "openai"
            ? preferZedThreadIdIdentity(
                  preferPromptCacheKeyIdentity(
                      convHeader
                          ? { value: openaiSignal, source: "header" as const, clientProvided: true }
                          : { value: openaiSignal, source: "content-fingerprint" as const, clientProvided: false },
                      parsed as { prompt_cache_key?: unknown },
                  ),
                  zedThreadId,
              )
            : undefined;
        // Anthropic mirrors the openai pck promotion (#268): the omp plugin
        // stamps prompt_cache_key on every chat-shaped payload — it cannot
        // tell the anthropic wire apart by shape (both carry max_tokens). The
        // proxy consumes the field on this wire too (identity + mapping);
        // prepareAnthropic strips it before the real Anthropic sees it.
        const anthropicSignal = protocol === "anthropic"
            ? conversationSignalAnthropic(parsed as AnthropicRequestBody, convHeader)
            : "";
        // #8982 kimi: the anthropic lane carries no conversation header, but
        // kimi stamps the session id into the body (metadata.user_id = cacheKey
        // = sessionId) plus X-Msh-Client-Metadata.agent_role. Promote the body
        // id for main roles only — subagents share the parent's sessionId, so
        // they keep the content fingerprint (already distinct per task). Gated
        // on the kimi-specific header → no other anthropic client is affected.
        const kimiBodyUserId = protocol === "anthropic" && !convHeader
            ? kimiMetadataUserId(req.headers, parsed)
            : undefined;
        const anthropicIdentity = protocol === "anthropic"
            ? preferZedThreadIdIdentity(
                  preferPromptCacheKeyIdentity(
                      convHeader
                          ? { value: anthropicSignal, source: "header" as const, clientProvided: true }
                          : kimiBodyUserId
                              ? { value: kimiBodyUserId, source: "metadata-session" as const, clientProvided: true }
                              : { value: anthropicSignal, source: "content-fingerprint" as const, clientProvided: false },
                      parsed as { prompt_cache_key?: unknown },
                  ),
                  zedThreadId,
              )
            : undefined;
        // Gemini native wire: identity rests on the client's own conversation
        // header when it sends one. #9114 adds prompt_cache_key promotion — the
        // omp plugin now stamps a pck onto google `contents` bodies too (a
        // Gemini body has no NATIVE pck field, so prepareGoogle strips it before
        // the real upstream, mirroring prepareAnthropic #268). Without the
        // promotion a pck-bearing google turn keyed on the content fingerprint
        // while its next truncated turn keyed on the header/pck — the ledger
        // would fork and the incremental anchor could never resolve.
        const googleSignal = protocol === "google"
            ? conversationSignalGoogle(parsed as GoogleRequestBody, convHeader)
            : "";
        // #3129: v1internal has no conversation header; its stable per-conversation
        // UUID (from the system instruction) is treated as a client-provided id.
        // Without this, every Antigravity window shares the anonymous branch and
        // collides on the constant FNV-1a sessionId / empty-prefix affinity.
        const googleIdentity = protocol === "google"
            ? preferZedThreadIdIdentity(
                  preferPromptCacheKeyIdentity(
                      {
                          value: v1ConvId ?? googleSignal,
                          source: v1ConvId || convHeader ? ("header" as const) : ("content-fingerprint" as const),
                          clientProvided: !!v1ConvId || !!convHeader,
                      },
                      parsed as { prompt_cache_key?: unknown },
                  ),
                  zedThreadId,
              )
            : undefined;
        // #2156: a request that will ride the #388 side passthrough further
        // down must NEVER participate in persona namespace resolution.
        // subagentNamespace's first-seen-system anchor is mutable process
        // state: whichever request arrives first under an identity claims the
        // raw key. A side request carries kernel-no-touch status, yet anchoring
        // it lets its utility system claim the raw key and fork every real
        // main turn onto `|sub:<fp>` — the host-stamped bare id then finds
        // zero refs and compress fails permanently (this issue). Side requests
        // therefore resolve VERBATIM: they neither read nor write the anchor
        // and share the main session key per the #388 contract (before the
        // fix, once any main turn had anchored, they instead rode junk
        // `|sub:<fp(side)>` sessions). Mirrors the #388 lane condition below
        // minus publicForkPrefix, which needs the session resolved AFTER this
        // point: a public-fork child arrives under a FRESH childConversationId
        // where first-seen anchoring returns the raw key anyway, so omitting
        // the veto cannot move any key. Under an ALREADY-anchored fork child
        // the verbatim key is still correct BECAUSE the lane below diverts
        // intent-certain side requests to the passthrough even under fork
        // receipts (kernel-no-touch, #388) — the two gates move together.
        // detectAcpArtifacts stays last — it
        // re-encodes the whole history and must only run for the all-bili
        // subset (same short-circuit discipline as the demotedSide gate below;
        // proxy-mode traffic never reaches it because the plugin header gate
        // fails first).
        const sideAgent = pluginRequestAgentHeader(req.headers);
        // #5135: claude code session-title sidecar (proxy mode, header-less):
        // fires ~1ms ahead of the first main turn under the SAME
        // x-claude-code-session-id. Recognize it by shape so it neither claims
        // the raw-key anchor in the #4774 order resolver (side requests resolve
        // VERBATIM — #2156) nor touches kernel state downstream (#388
        // passthrough). Evidence-per-client: gated on the claude-code
        // conversation source — the exact population #4774 routes through the
        // resolver — never opened globally.
        const ccTitleSidecar = sideAgent !== "main" && claudeAnthropicPersonaOrderApplies(req.headers)
            && isClaudeCodeTitleRequest(protocol, parsed);
        // #6880: normalize the declared purpose for the SIDE classification
        // (and the lane log below) — one parse, marker-gated. The
        // "conversation" sentinel the post-#6883 plugin stamps on MAIN turns
        // means "no declared auxiliary purpose", so it is indistinguishable
        // from the absent header here (an aux dispatch never carries the
        // sentinel: dsh leaves purpose unset for ordinary conversation and
        // the plugin only stamps the real value).
        const rawDeclaredPurpose = pluginPurposeHeader(req.headers);
        const declaredPurpose = rawDeclaredPurpose === PLUGIN_PURPOSE_CONVERSATION ? undefined : rawDeclaredPurpose;
        // #6884 (pi's leg of the #6880 declaration; cross-agent session-id
        // audit in discussions/6884): the "conversation" sentinel means
        // DIFFERENT things per client. dsh derives it ("dsh left
        // GenerateOptions.purpose unset on this dispatch" — possibly a brand-
        // new aux feature the KNOWN_AUXILIARY_PURPOSES documentation set does
        // not know yet), so for dsh it stays ≡ absent: the body heuristics
        // classify, byte-for-byte as before #6884. pi has NO auxiliary-call
        // concept at all (no title-gen, no compaction summarizer, no
        // auto-review; subagents/forks mint FRESH session ids, so their turns
        // ride their own ids) — its sentinel is a FACT about the dispatch:
        // "this is the session's main conversation turn". A declared pi main
        // turn therefore rides the #1699 explicit-"main" intent rung inside
        // isSideRequest: it outranks every body heuristic (the budget <= 200
        // demotion, the single-shot shapes) instead of being demoted to the
        // #388 side passthrough by a shape guess — a `pi -p` one-shot with a
        // small maxTokens and no tools must enter the kernel pipeline.
        const declaredPiMainTurn = rawDeclaredPurpose === PLUGIN_PURPOSE_CONVERSATION
            && pluginAgentHeader(req.headers) === "pi";
        // #6884 wire-client legs (the cross-agent session-identity audit;
        // follow-on to #7077): every client on the verbatim roster
        // (src/session-id.ts) mints ONE id per logical conversation and
        // source review confirmed the lifecycles are healthy — but each fires
        // auxiliary LLM calls (titles, compaction, suggestions, memory,
        // naming) UNDER THE SAME id, and those shapes defeat isSideRequest,
        // so they enter the main session's kernel pipeline as conversation
        // turns. Each clause is gated on the client's OWN wire signal (its
        // session header / its compaction header / its constant User-Agent) —
        // the same trust tier as the roster itself; no clause identifies a
        // client from body shape alone. Upstream evidence per client:
        //  - grok-shell: main turns ALWAYS stamp x-grok-turn-idx
        //    (turn.rs:3002-3003); every auxiliary path (/btw, compaction,
        //    title refresh, recap, memory, ...) stamps x-grok-session-id
        //    WITHOUT the turn index — grok's own test-support contract
        //    (README:32): "a non empty x-grok-turn-idx makes it foreground,
        //    else a non empty x-grok-req-id makes it auxiliary". One header
        //    clause covers every present AND future auxiliary path.
        //  - mcode: title-gen's entire tool surface is the single
        //    submit_session_title tool; the prompt suggestion (default on,
        //    every accepted answer) and the Goal evaluator are tool-less,
        //    budget-less single user messages reusing the main turn's
        //    headers (prompt-suggestion-service.ts:655-692).
        //  - goose: every auxiliary (naming, compaction, tool-pair summaries,
        //    labels, adversarial review, apps, summarize) is the dsh
        //    single-shot shape — no tools + exactly one user + a system
        //    carrier holding the context — so isDshSingleShotSidecar covers
        //    it as-is; the lane evidence is the roster header
        //    agent-session-id. Residual, accepted: the permission judge
        //    carries one tool (#546 main rung) and a user who configures
        //    zero tools loses the first turn only (#5687 class).
        //  - CodeBuddy: the compaction request itself carries x-compaction
        //    on the wire (identity-codebuddy.ts) — consume it. Deliberately
        //    NOT x-context-compacted: that marks "context already compacted"
        //    and appears on ordinary POST-compaction MAIN turns; consuming
        //    it would demote the real mainline.
        //  - opencode: the built-in title agent fires concurrently with the
        //    first main turn of every root session, under the root's own id,
        //    no tools, no budget, single user framed by a fixed template
        //    (session/title.ts:37-41); the User-Agent (app.ts:22 constant
        //    format) is the lane evidence and the template text the shape.
        const grokAuxSidecar = hasNonEmptyHeader(req.headers, "x-grok-session-id")
            && !hasNonEmptyHeader(req.headers, "x-grok-turn-idx");
        const mcodeLane = hasNonEmptyHeader(req.headers, "x-mavis-session-id");
        const mcodeTitleSidecar = mcodeLane && isMcodeTitleRequest(parsed);
        const mcodeOneShotSidecar = mcodeLane && isMcodeOneShotAuxRequest(protocol, parsed);
        const gooseSingleShotSidecar = hasNonEmptyHeader(req.headers, "agent-session-id")
            && isDshSingleShotSidecar(protocol, parsed);
        const codebuddyCompactionSidecar = hasNonEmptyHeader(req.headers, "x-compaction");
        // #8982: CodeBuddy's other auxiliary purposes (title/summary/side_question/
        // view_image/memory_*/classifier/reviewer/non-compaction context-summary)
        // reuse the main X-Conversation-ID; the client declares them via
        // x-agent-purpose. Same raw-key/anchor discipline as the compaction clause.
        const codebuddyAuxSidecar = isCodebuddyAuxPurpose(req.headers);
        const opencodeTitleSidecar = isOpencodeTitleRequest(protocol, parsed)
            && (typeof req.headers["user-agent"] === "string"
                && req.headers["user-agent"].startsWith("opencode/"));
        // #8974: zcode's title/compact/web-search sidecars share the MAIN
        // session's x-session-id with a host-sized budget, so every body
        // heuristic misses them and they pollute the main session's
        // history/usage. zcode labels EVERY request with its own purpose
        // (x-zcode-query-source); the allowlisted side values are the
        // client's own categorical declaration — the same trust tier as
        // CodeBuddy's x-compaction above. Per-value evidence: the
        // isZcodeAuxRequest doc comment in src/server/side-request.ts.
        const zcodeAuxSidecar = isZcodeAuxRequest(req.headers);
        const sideRequestLike = !countTokens && !responsesCompact && protocol !== null
            && (isSideRequest(parsed, declaredPiMainTurn ? "main" : sideAgent, declaredPurpose)
                // #2503: dsh title sidecar — its output budget grew past the
                // <=200 heuristic on dsh 0.2.1-alpha.2 (preset 64 -> 4096);
                // recognize it by system text so it keeps the raw key instead
                // of forking onto a persisted |sub: ghost (#2241 scenario A).
                 || (pluginAgentHeader(req.headers) === "dsh" && sideAgent !== "main"
                     && isDshTitleRequest(parsed))
                 // #4438: dsh auto-review sidecar (classifyRisk). Live-stamp gate
                 // like the title clause: an UNSTAMPED review already keys verbatim
                 // here (dshPersona is false without the header), so this disjunct
                 // only matters for STAMPED reviews — it keeps them on the raw key
                 // instead of forking onto a persisted |sub:<fp> lane (#1916 path,
                 // superseded by the stateless passthrough). The LANE-side clause
                 // below carries the sticky-binding leg that covers the unstamped
                 // incident topology.
                 || (pluginAgentHeader(req.headers) === "dsh" && sideAgent !== "main"
                     && isDshAutoReviewRequest(protocol, parsed))
                 // #5656/#5584: the generic dsh single-shot sidecar — no action
                 // surface + one-shot body, ANY system text. The per-feature
                 // pins above stay; this closes the structural hole that let
                 // every NEW sidecar (prompt-enhance in #5656) claim the raw-key
                 // anchor before the first main turn and exile the real
                 // conversation onto a persisted `|sub:<fp>` ghost.
                 || (pluginAgentHeader(req.headers) === "dsh" && sideAgent !== "main"
                     && hasSingleShotBudget(parsed)
                     && isDshSingleShotSidecar(protocol, parsed))
                 // #5135: the claude code title sidecar stays off the raw-key
                 // anchor claim and off the kernel pipeline entirely.
                 || ccTitleSidecar
                 // #6884: the wire-client auxiliary sidecars (clause evidence
                 // above) — same raw-key/anchor discipline as ccTitleSidecar:
                 // verbatim passthrough, kernel state untouched, no |sub: fork.
                 || grokAuxSidecar
                 || mcodeTitleSidecar || mcodeOneShotSidecar
                 || gooseSingleShotSidecar
                 || codebuddyCompactionSidecar
                 || codebuddyAuxSidecar
                 || opencodeTitleSidecar
                 || zcodeAuxSidecar
                 || (pluginAgentHeader(req.headers) !== undefined && sideAgent !== "main"
                     && req.headers["x-bili-ws-lane"] === undefined
                     && hasLeakedBiliToolsOnly(parsed)
                     && detectAcpArtifacts(bodyBuffer, parsed) === null));
        // #1916/#1307/#1314: the dsh persona fingerprint — dsh stamps ONE
        // conversation id on every model request of a session, INCLUDING the
        // auto-review classifyRisk() calls (fixed REVIEW_POLICY system + a
        // freshly-flattened user blob, fired before every tool call under the
        // Auto permission tier). Keying dsh traffic by id + system hash splits
        // those review requests onto their own `|sub:<fp>` session so they
        // stop overwriting the main session's usage baseline (#1916) and
        // evicting its remembered snapshots (#1307), while successive review
        // calls still share ONE forked session. Allowlisted by plugin agent
        // (evidence-per-client discipline, see dshPersonaFingerprintApplies)
        // because for everyone else system drift mid-id means "same
        // conversation, evolved" and forking would reset compression for no
        // defending bug (#1106). The kernel's anchor semantics keep the FIRST
        // system seen under the id on the raw key — the main turn claims it,
        // reviews fork; an empty system is non-anchoring (verbatim key), so
        // system-less auxiliary calls keep riding the main session.
        const dshPersona = dshPersonaFingerprintApplies(req.headers);
        // #6880 terminal state: a request that CARRIES the purpose header in
        // any value is from a conversation whose plugin declares every
        // dispatch's purpose (post-#6883 dsh). For those, the persona-order
        // ladder (claim races, fork rungs) is dead weight — dsh mints one
        // UUID per session and never recycles an id (SESSION_ALREADY_EXISTS
        // in its store), so the raw session id IS the complete identity and
        // the main turn must key it verbatim. All auxiliary traffic from
        // such a plugin is declared side above and never reaches the
        // persona branches below. Pre-#6883 plugins stamp no header at all,
        // so they keep the ladder byte-for-byte (rollout safety). The
        // already-persisted |sub:<fp> lanes of old traffic become orphan
        // history: new declared traffic simply never resolves onto them.
        const dshDeclaredPersona = dshPersona && rawDeclaredPurpose !== undefined;
        const personaSystemText = protocol === "openai"
            ? openaiSystemTextForPersona(parsed as OpenAIRequestBody)
            : protocol === "anthropic"
              ? systemTextsForSplit.join("\n\n")
              : protocol === "google"
                ? googleSystemText(parsed as GoogleRequestBody)
                : "";
        const zcodeParentIdentity = responsesIdentity ?? openaiIdentity ?? anthropicIdentity ?? googleIdentity;
        // Host-stamped message ids riding this request (`biliMsgIds`,
        // #4491 pipeline) — the PIN side of the #4491/#5719 identity channel:
        // prepare-anthropic/prepare-openai pin them onto canonical message
        // rows (messages.msg_id) behind the rollout gate, and foreign-block
        // sweep reads them back. (The resolver's msgid-rescue RUNG retired
        // with the #7525 GA fork ladder — the stamped id rides verbatim now,
        // nothing to rescue onto.) undefined = absent → nothing to pin.
        const stampedInboundMsgIds = incomingMsgIdsOf(parsed);
        // #5825 identity-channel sources fill only the absent case. Precedence:
        // (1) body-field stamps (dsh/opencode/pi host rewrites) — always win;
        // (2) the STAMPED HEADER channel (`x-bili-msg-ids`) for hosts that
        // cannot rewrite the body they send — opencode V2 reads ids off its
        // own structured turn event, comma-joined; one missing/foreign id
        // drops the whole header client-side, so what arrives here already
        // passed light validation in incomingMsgIdsHeader;
        // (3) loopback identity HARVEST from the client's local transcript/
        // sqlite — registry enforces rollout-or-env gate + loopback boundary
        // + canonical validation, whole-turn-degrade on any doubt.
        const headerStampedMsgIds = stampedInboundMsgIds === undefined
            ? incomingMsgIdsHeader(req.headers["x-bili-msg-ids"])
            : undefined;
        let inboundMsgIds = stampedInboundMsgIds ?? headerStampedMsgIds;
        if (inboundMsgIds === undefined && zcodeParentIdentity?.clientProvided) {
            const openaiLike = protocol === "openai" || protocol === "anthropic" ? (parsed as { messages?: unknown }).messages : undefined;
            if (Array.isArray(openaiLike) && openaiLike.length > 0) {
                const messageRoles = (openaiLike as Array<{ role?: unknown }>).map((m) => (typeof m?.role === "string" ? m.role : ""));
                const harvested = harvestIdentity({
                    sessionId: zcodeParentIdentity.value,
                    expectedLen: openaiLike.length,
                    remoteAddress: req.socket.remoteAddress,
                    headers: req.headers as Record<string, string | string[] | undefined>,
                    messageRoles,
                });
                if (harvested !== null) {
                    inboundMsgIds = [...harvested.ids];
                }
            }
        }
        // The pin-consumers are prepare-openai, prepare-anthropic AND
        // prepare-google/prepare-responses (#6525): all four read + strip
        // MSG_IDS_BODY_FIELD unconditionally before it can reach the real
        // upstream, then pin behind the rollout gate. So a non-body source
        // (header / harvest) stamps the parsed body on EVERY wire now —
        // nothing extra is ever forwarded either way, and a length/shape
        // mismatch is rejected (bail) at the pin, never leaked or mis-pinned.
        if (stampedInboundMsgIds === undefined && inboundMsgIds !== undefined) {
            (parsed as Record<string, unknown>)[MSG_IDS_BODY_FIELD] = [...inboundMsgIds];
        }
        const zcodeMemory = zcodeParentIdentity?.clientProvided
            ? zcodeMemoryConversation(zcodeParentIdentity.value, req.headers)
            : undefined;
        // #7439/#8974 — Qoder side tasks and subagents reuse the parent
        // x-session-id and are tagged only in body metadata: side tasks via
        // business_type (webfetch_summary/hook_prompt/prompt_suggestion) get
        // their own |aux: lane (zcode-memory pattern); subagents via
        // sub_task="agent_sub_<type>" get their own |sub: lane (#970
        // convention). Responses wire only. Verified against worker-runtime
        // 1.1.112 (minified source, inspected 2026-12-20); the old "plain subagents carry no
        // wire marker" line was a 1.1.95 field mix-up.
        const qoderRequestSetId = req.headers["x-request-set-id"];
        const qoderSideTask = protocol === "responses"
            ? qoderSideTaskConversation(
                (responsesIdentity?.value
                    ?? conversationSignalResponses(parsed as ResponsesRequestBody, convHeader)) ?? "",
                parsed,
                typeof qoderRequestSetId === "string" ? qoderRequestSetId : undefined,
            )
            : undefined;
        const auxSidecar = zcodeMemory ?? qoderSideTask;
        const conversation = auxSidecar !== undefined ? auxSidecar : protocol === "google"
            // #2730: the google lane is persona-aware too — dsh stamps its one
            // conversation id on every wire including gemini (`x-bili-plugin: dsh`
            // is wire-agnostic, dsh-native.ts; MODEL_API_SUFFIX routes google
            // paths), so a review persona would otherwise merge into the main
            // session exactly like #1916/#2203 did on the other wires. The
            // same order resolver as the other lanes; #7525 GA: the stamped
            // id rides verbatim (no fork lanes left to route into). An empty
            // systemInstruction is non-anchoring (kernel anchor semantics):
            // ride the verbatim id — never route empty-tag traffic through
            // the order resolver.
            ? (!dshDeclaredPersona && dshPersona && !sideRequestLike
                ? (personaSystemText === ""
                      ? (googleIdentity?.value ?? googleSignal)
                      : personaConversationOrder(
                          googleIdentity?.value ?? googleSignal,
                          personaSystemText,
                          undefined,
                          onSessionResolveEvent,
                      ))
                  : (googleIdentity?.value ?? googleSignal))
            : protocol === "anthropic"
            ? // #970: a subagent's conversation value gets its own
              // `<id>|sub:<agent-id>` namespace so it lands on its own session
              // (own lock chain, own compression state) instead of queueing
              // behind the main turn. The identity itself is NOT rewritten:
              // affinityToken/clientLabel below keep consuming the raw value
              // so upstream prefix caches and the UI label stay continuous
              // across main and subagent sessions.
              (claudeSub !== undefined && opts.subagentSplit !== false
                  ? claudeSubagentSplit(anthropicIdentity?.value ?? anthropicSignal, req.headers, systemTextsForSplit)
                  : !dshDeclaredPersona && dshPersona && !sideRequestLike
                    // #2241: continuity-aware anchor (pre-GA name) — #7525 GA:
                    // the stamped id rides verbatim; the resolver is consulted
                    // only so a lane token could carve its own lane (none on
                    // this wire).
                    ? (personaSystemText === ""
                          // An empty system is non-anchoring (kernel anchor
                          // semantics): ride the verbatim id — never route
                          // empty-tag traffic through the order resolver
                          // (codex turn-1 shape keys by its session header).
                           ? (anthropicIdentity?.value ?? anthropicSignal)
                           : personaConversationOrder(
                               anthropicIdentity?.value ?? anthropicSignal,
                               personaSystemText,
                               undefined,
                               onSessionResolveEvent,
                           ))
                     : claudeAnthropicPersonaOrderApplies(req.headers) && opts.subagentSplit !== false
                       && !sideRequestLike && personaSystemText !== ""
                       // #4352: header-less claude code subagents (VS Code
                       // build) ride the raw parent id; the resolver is
                       // consulted only so a #5095 lane token can carve the
                       // dispatch onto its own lane (#2944; the |sub:<fp>
                       // fork retired with the #7525 GA content ladder).
                       // #5095 D1-C: when the bili SubagentStart hook's token
                       // rides the first user message, the resolver keys the
                       // dispatch per-TOKEN — parallel same-type dispatches
                       // stop merging on the persona fingerprint (token wins:
                       // uniqueness by construction, no prompt-collision bet).
                       // Without a token the stamped id rides verbatim.
                       ? personaConversationOrder(
                           anthropicIdentity?.value ?? anthropicSignal,
                           personaSystemText,
                           claudeSubagentLaneTokenOf((parsed as AnthropicRequestBody).messages),
                           onSessionResolveEvent,
                         )
                       : anthropicIdentity?.value ?? anthropicSignal)
             : protocol === "openai"
              ? (!dshDeclaredPersona && dshPersona && !sideRequestLike && personaSystemText !== ""
                    ? personaConversationOrder(
                          openaiIdentity?.value ?? openaiSignal,
                          personaSystemText,
                          undefined,
                          onSessionResolveEvent,
                      )
                    : openaiIdentity?.value ?? openaiSignal)
              : codexTurn
                // Trusted Codex turn id enters the verbatim session chain
                // directly — do NOT route it through subagentNamespace (the
                // kernel's empty-instructions non-anchoring path is left
                // untouched for metadata-less clients).
                ? codexTurn.value
                 : !dshDeclaredPersona && dshPersona && !sideRequestLike && ((parsed as ResponsesRequestBody).instructions ?? "") !== ""
                   // #2203: parity with the anthropic/openai lanes —
                   // dsh-over-Responses consults the same resolver; #7525 GA:
                   // the stamped id rides verbatim (the |sub:<fp> auto-review
                   // fork retired with the content ladder).
                   // Empty instructions = non-anchoring (verbatim id).
                    ? personaConversationOrder(
                          responsesIdentity?.value ?? conversationSignalResponses(parsed as ResponsesRequestBody, convHeader),
                          (parsed as ResponsesRequestBody).instructions ?? "",
                          undefined,
                          onSessionResolveEvent,
                      )
                 : instructionsFingerprintApplies(req.headers, opts.personaSplit === false)
                     // #1106: the instructions fingerprint is an inverted
                     // allowlist — it applies ONLY to codex traffic (root
                     // threads / older builds; subagent threads key by thread-id
                     // above) and claude-over-Responses (#150/#970 id-sharing
                     // personas). Everyone else (opencode #1102, grok/mcode,
                     // plugin lanes, generic x-session-id / body session_id)
                     // keys verbatim: instructions drift there means the same
                     // conversation evolved (upgrade / plugin / AGENTS.md),
                     // not a new persona. See instructionsFingerprintApplies
                     // in src/session-id.ts.
                      ? (!sideRequestLike
                          ? // #2250: same resolver as the dsh lanes — #7525 GA:
                            // the stamped id rides verbatim regardless of
                            // instructions drift (the |sub:<fp> fork retired
                            // with the content ladder). Empty instructions =
                            // non-anchoring: ride the verbatim id (codex
                            // turn-1 / metadata-less roots).
                            ((parsed as ResponsesRequestBody).instructions ?? "") === ""
                              ? (responsesIdentity?.value ?? conversationSignalResponses(parsed as ResponsesRequestBody, convHeader))
                              : personaConversationOrder(
                                responsesIdentity?.value ?? conversationSignalResponses(parsed as ResponsesRequestBody, convHeader),
                                (parsed as ResponsesRequestBody).instructions ?? "",
                                undefined,
                                onSessionResolveEvent,
                          )
                          : (responsesIdentity?.value ?? conversationSignalResponses(parsed as ResponsesRequestBody, convHeader)))
                      : (responsesIdentity?.value ?? conversationSignalResponses(parsed as ResponsesRequestBody, convHeader));
        // #1916/#1307: true when the dsh persona fingerprint actually split
        // this request onto a suffixed session key (kernel anchor mismatch).
        // Used by the recordPluginSession branch below so the fork records
        // under its split id instead of stealing the raw conversation key
        // from the main session (same single-valued-map discipline as #970).
        const rawPersonaIdentity = protocol === "openai"
            ? (openaiIdentity?.value ?? openaiSignal)
            : protocol === "anthropic"
              ? (anthropicIdentity?.value ?? anthropicSignal)
              : protocol === "google" && dshPersona
                // #2730: the google lane records its fork under the suffixed id
                // too (same #970 discipline as openai/anthropic/responses above)
                // so the conversations map keeps the raw key owned by the main
                // session.
                ? (googleIdentity?.value ?? googleSignal)
                : protocol === "responses" && dshPersona
                // #2203: the responses lane is persona-aware too — dsh's
                // auto-review rides `instructions` under the same conversation id
                // as its main turns, and the fork must record itself under its
                // suffixed id so the single-valued conversations map keeps the raw
                // key owned by the main session (#970 discipline).
                ? (responsesIdentity?.value ?? conversationSignalResponses(parsed as ResponsesRequestBody, convHeader))
                : undefined;
        const personaForked = rawPersonaIdentity !== undefined && conversation !== rawPersonaIdentity;
        // #2170 measure 4: stamp sessions deliberately namespaced onto a
        // `|sub:` key — #970 claude subagents, #1916/#1307/#1314 dsh persona-
        // fork reviews, codex/claude-over-Responses instructions personas,
        // #8974 qoder side/sub lanes — so the split-session canary can tell a
        // DESIGNED split from the #2165 drift shape (see splitSessionWarnings
        // in src/session.ts). personaForked covers the anthropic/openai/google
        // wires plus dsh-over-Responses (#2203/#2730); the explicit responses
        // clause below stays for the codex/claude instructions personas
        // (codexTurn keys verbatim and must not count). qoderSideTask is its
        // own clause because qoder's |sub: subagent lane rides the responses
        // wire where rawPersonaIdentity is undefined, so personaForked never
        // fires for it and the canary would misread the designed split as #2165
        // drift.
        const designNamespaced = zcodeMemory !== undefined || qoderSideTask !== undefined || personaForked
            || (protocol === "responses"
                && codexTurn === undefined
                && instructionsFingerprintApplies(req.headers, opts.personaSplit === false)
                && !sideRequestLike
                && responsesIdentity !== undefined
                && conversation !== responsesIdentity.value);
        // The session ID is the client-provided conversation value VERBATIM —
        // no hash, no protocol/credential/upstream dimensions (#286): those
        // are all mutable mid-conversation (bearer rotation, relay switching,
        // protocol translation), and only the client's own conversation id is
        // bound to the conversation. Requests without a client-provided
        // identity are rejected: content-fingerprint sessions have a real
        // collision surface and would silently orphan state.
        const clientProvided = protocol === "responses"
            ? (responsesIdentity?.clientProvided ?? false)
            : protocol === "openai"
              ? (openaiIdentity?.clientProvided ?? false)
              : protocol === "anthropic"
                ? (anthropicIdentity?.clientProvided ?? false)
                : protocol === "google"
                  ? (googleIdentity?.clientProvided ?? false)
                  : !!convHeader;
        // Anonymous fallback (#309): clients with no identity signal at all
        // (no headers, no session_id/prompt_cache_key) still replay their full
        // history — resolve them by longest-prefix affinity instead of the
        // #286 hard 400. Resolution is content-only (#286 lesson): protocol,
        // upstream and credentials are mutable mid-conversation and MUST NOT
        // fork the session. Requests with no usable conversation signal
        // (empty / system-only) keep the explicit 400. With the egress plane
        // ON this whole lane is refused instead (owner ruling 2026-12-14,
        // gate below) — pfa-* ids cannot survive a restart under the plane.
        // #1486: the conversation message list for hashing — extracted lazily
        // once per request and shared by the anonymous resolver below and the
        // identified-session tracking / resume detection further down. Lazy on
        // purpose: an unparseable body must not be touched on paths that never
        // need it (the anonymous path keeps its exact historical behavior).
        let affinityMessagesCache: unknown[] | null = null;
        const affinityMessageList = (): unknown[] => {
            if (affinityMessagesCache !== null) return affinityMessagesCache;
            let raw: unknown = protocol === "responses"
                ? ((parsed as { input?: unknown }).input ?? [])
                : protocol === "google"
                  ? ((parsed as GoogleRequestBody).contents ?? [])
                  : ((parsed as { messages?: unknown }).messages ?? []);
            // #9438: the #8966 incremental-resend probe synthesizes a deferred
            // body whose message array is null when it arms on a rid-anchored
            // replay (the lane then decodes the delta tail from the ledger, not
            // the body). Resume detection still needs the REAL conversation
            // message list, so fall back to the raw request body — which the
            // non-streaming arm retains even on a probe hit (bodyText is only
            // cleared when NOT deferred). A fork child replaying its parent's
            // history is a NEW session, not an incremental resend of an
            // established one, so its affinity list must come from the body,
            // not the synth. Off-plane bodies carry a real array and never hit
            // this branch.
            if (bodyText !== undefined && (!Array.isArray(raw) || raw.length === 0)) {
                try {
                    const reparsed = JSON.parse(bodyText) as Record<string, unknown> | null;
                    if (reparsed !== null && typeof reparsed === "object") {
                        raw = protocol === "responses" ? reparsed.input
                            : protocol === "google" ? reparsed.contents
                            : reparsed.messages;
                    }
                } catch { /* unparseable body — leave raw non-array, cache stays [] */ }
            }
            affinityMessagesCache = Array.isArray(raw) ? raw : [];
            return affinityMessagesCache;
        };
        let anonAffinity: AnonymousAffinity | null = null;
        // #2879: captured on the MINT request only (see the else branch below)
        // so the pfa-* ledger's producer stays attributable after the fact.
        let anonProvenance: AnonymousProvenance | undefined;
        if (!clientProvided) {
            // Owner ruling 2026-12-14: with the egress plane ON the #309
            // anonymous lane is REFUSED instead of served. A content-derived
            // pfa-* session records no lineage and cannot survive a proxy
            // restart — every restart silently re-registers the conversation
            // as a NEW anonymous session (depth reset, fold ledger orphaned;
            // the gate-local lane B fork-bug evidence). Fail loudly BEFORE
            // any affinity work, so refused traffic never touches the
            // affinity index. The exemptions are exactly the
            // zero-conversation-state requests the egress seam itself skips:
            // side requests (title / one-shot sidecars), the count-tokens and
            // responses-compact utilities, and the #6548 single-shot
            // server-tool relay (which cannot carry an identity at all).
            if (egressPlaneGateOn() && !sideRequestLike && !countTokens && !responsesCompact
                && !(protocol === "responses" && isResponsesServerToolSingleShot(parsed))) {
                log("warn", `400: egress plane ON + no client-provided conversation identity on ${protocol} request → ${maskUrlsInText(upstreamOrigin)}; refusing the anonymous prefix-affinity lane (#309) — owner ruling 2026-12-14`);
                loggerLog("warn", `[identity] anonymous ${protocol} request refused while the egress plane is ON (${maskUrlsInText(upstreamOrigin)}) — send a conversation identity or set BILI_ROLLOUT_EGRESS_PLANE=0 to run the anonymous lane`);
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify(protocol === "anthropic"
                    ? { type: "error", error: { type: "invalid_request_error", message: NO_IDENTITY_EGRESS_MESSAGE } }
                    : { error: { type: "invalid_request_error", message: NO_IDENTITY_EGRESS_MESSAGE } }));
                return;
            }
            anonAffinity = prefixAffinity.resolve(affinityMessageList());
            if (!anonAffinity) {
                // #6548: a single-shot server-tool-only Responses call (the
                // pi-web-access xAI web search: string input, web_search /
                // x_search tools, no history) is not a conversation turn — it
                // carries no history to fingerprint and creates no session
                // state, so the #286 refusal's rationale does not apply to
                // it, and the client cannot carry an identity here. Forward
                // it verbatim (same raw relay as the #1117 passthrough) so
                // the search backend keeps working instead of hard-400ing.
                if (protocol === "responses" && isResponsesServerToolSingleShot(parsed)) {
                    log("info", `single-shot server-tool Responses call — no conversation identity possible; forwarding verbatim (#6548): ${maskUrlForLog(req.url ?? "")}`);
                    await forward(req, res, opts, scrubBiliEnvelopeFields(scrubMsgIdFields(scrubCompatDrop(scrubAnthropicPck(protocol, bodyBuffer, log), compatDropPaths, log), log), log), null, core, config, log, route, instanceId, undefined, undefined, undefined, googleModel ?? vertexModel);
                    return;
                }
                log("warn", `400: no stable conversation identity on ${protocol} request → ${maskUrlsInText(upstreamOrigin)}; refusing to create a content-fingerprint session (#286)`);
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify(protocol === "anthropic"
                    ? { type: "error", error: { type: "invalid_request_error", message: NO_IDENTITY_MESSAGE } }
                    : { error: { type: "invalid_request_error", message: NO_IDENTITY_MESSAGE } }));
                return;
            }
            if (anonAffinity.via === "simhash" && anonAffinity.adoption) {
                // #2265: the exact chain broke (client-side decorative rewrite,
                //  e.g. Trae re-stamping model tags) but chain-level similarity
                //  re-attached the EXISTING session — fold state survives.
                log("info", `[prefix-affinity] simhash adoption: anonymous ${protocol} request → session ${anonAffinity.sessionId} (chain rewritten client-side; ${Math.round(anonAffinity.adoption.coverage * 100)}% of ${anonAffinity.matchedDepth} positions similar, mean Hamming ${anonAffinity.adoption.meanHamming.toFixed(1)} — re-attaching, compression state preserved #2265)`);
                loggerLog("info", `[prefix-affinity] session ${anonAffinity.sessionId} re-attached via simhash alignment (coverage ${Math.round(anonAffinity.adoption.coverage * 100)}%, depth ${anonAffinity.matchedDepth}/${anonAffinity.incomingDepth})`);
            } else if (anonAffinity.matchedDepth > 0) {
                log("info", `[prefix-affinity] anonymous ${protocol} request → session ${anonAffinity.sessionId} (prefix match depth=${anonAffinity.matchedDepth}/${anonAffinity.incomingDepth}, tail=${anonAffinity.tailHash.slice(0, 8)}; fork semantics: diverged histories split on their next request)`);
                loggerLog("info", `[prefix-affinity] session ${anonAffinity.sessionId} matched at depth ${anonAffinity.matchedDepth}/${anonAffinity.incomingDepth} (tail=${anonAffinity.tailHash.slice(0, 8)})`);
            } else {
                // #2879: this fresh mint is the ONE observable moment the
                // producer exists — capture its fingerprint here or the pfa-*
                // ledger is forever unattributable (H1/H2 could not be told
                // apart from #2847's files). First-writer-wins downstream.
                anonProvenance = buildAnonymousProvenance(req.headers, affinityMessageList(), req.socket?.remoteAddress);
                const provSuffix = `; ua=${JSON.stringify(anonProvenance.ua ?? "-")} plugin=${anonProvenance.pluginAgent ?? "-"} first=${JSON.stringify(anonProvenance.firstMsg ?? "-")}`;
                const lineage = anonAffinity.lineage ? `; lineage=${anonAffinity.lineage.reason} of ${anonAffinity.lineage.parents.join(",")}` : "";
                log("info", `[prefix-affinity] new anonymous session ${anonAffinity.sessionId} (depth=${anonAffinity.incomingDepth}, tail=${anonAffinity.tailHash.slice(0, 8)}${lineage}${provSuffix})`);
                loggerLog("info", `[prefix-affinity] new session ${anonAffinity.sessionId} at depth ${anonAffinity.incomingDepth} (tail=${anonAffinity.tailHash.slice(0, 8)}${lineage}${provSuffix})`);
                // A verified anonymous history replay is evidence of possible
                // identity loss, not proof that the identified client moved.
                if (anonAffinity.orphanSuspect !== undefined && anonAffinity.orphanSuspect.length > 0) {
                    const suspects = anonAffinity.orphanSuspect.join(", ");
                    log("warn", `[prefix-affinity] anonymous ${protocol} replay matches a full history prefix of identified session(s) ${suspects} — possible identity loss; original session state retained (#2791 family)`);
                    for (const sid of anonAffinity.orphanSuspect) {
                        const suspect = peekSession(sid);
                        if (!suspect) continue;
                        recordConflict(suspect, "identity-orphan", `anonymous ${protocol} request replayed a verified full history prefix without client identity (incoming depth ${anonAffinity.incomingDepth}); served as ${anonAffinity.sessionId} — possible identity loss, original session state retained (#2791 family)`);
                    }
                }
            }
        }
        const sessionId = anonAffinity ? anonAffinity.sessionId : conversation;
        // Tag every downstream log line of THIS request with the session id
        // ([sess=<id>] via AsyncLocalStorage — zero call-site changes across the
        // codebase): the web log view and plain grep can now pull process-level
        // context around a session instead of only the few call sites that
        // embed the id manually. One statement, runs in this request's own
        // async context, so concurrent requests never cross-contaminate.
        enterSessionContext(sessionId);
        if (protocol === "anthropic" && anthropicBetaMessageThreads(req.headers)) {
            const baseId = sessionId.split("|sub:")[0];
            if (!messageThreadsWarned.has(baseId)) {
                messageThreadsWarned.add(baseId);
                loggerLog("warn", `[${baseId}] Anthropic message threads are on (anthropic-beta message-threads-*): the upstream holds the history and each request carries only the newest message(s), so bili cannot compress this session; for OMP set PI_ANTHROPIC_MESSAGE_THREADS=0 (#6088)`);
            }
        }
        // #1086/#1357: content-fallback chain observation, now that identity is known.
        // Artifacts + processed local state ⇒ self-produced: process normally.
        // Artifacts + NO local state ⇒ ADVISORY observation (#1357 Phase 1): the
        // content may be user-authored (AGENTS.md examples, docs, pastes), so it
        // no longer forces byte-identical passthrough — record one observation for
        // /acp diagnostics and fall through to processTurn so this session
        // establishes its own ownership state. Decisive verbatim passthrough
        // stays reserved for the x-bili-hop header (above).
        //
        // #8966 note (streaming / armed path): when the body streamed through
        // streamReadBody, `bodyBuffer` is an empty placeholder and `parsed` is the
        // incremental lane's synthetic stand-in (messages=null), so
        // detectAcpArtifacts below reads nothing and returns null — the advisory
        // chain verdict is simply not recorded for armed requests. That is correct,
        // not a gap to close: an armed request echoes a ledger rid, i.e. it is
        // ledger-echoed traffic carrying bili's OWN compression history back, so a
        // "foreign chain" verdict would be a false positive. The verdict is
        // advisory-only anyway (#1357: it never changes processing).
        if (artifactSeed) {
            const artifactKind = detectAcpArtifacts(bodyBuffer, parsed);
            // #1197: a cooperative plugin announces itself with x-bili-plugin —
            // its protocol RE-SENDS bili's compression artifacts (the compress
            // tool call + result live in the agent's own re-sent history by
            // design), so content-shape evidence can never outrank that
            // announcement. The #1086 fallback guards NON-cooperative clients
            // chained behind a header-stripping middlebox; a plugin client that
            // is ALSO double-chained through another bili AND had the hop header
            // stripped is contrived, and weighing it against silently losing
            // compression + /acp for every resumed plugin session (the #1197
            // incident) says: process.
            const pluginAnnounced = pluginAgentHeader(req.headers) !== undefined;
            if (artifactKind !== null && !pluginAnnounced && !hasProcessedState(sessionId, { protocol })) {
                // #1357 Phase 1: historical ACP content is ADVISORY, never
                // decisive. It can be user-authored (AGENTS.md / docs
                // pastes), so judging it a foreign chain
                // and forwarding verbatim here permanently locked FRESH sessions
                // into passthrough — the decision returned before any session was
                // created, so no ownership state ever existed to clear the next
                // request. Record the observation for /acp diagnostics and fall
                // through to processTurn so this session establishes ownership.
                // Decisive passthrough stays reserved for the authenticated
                // x-bili-hop header (above + at the passthrough tail). Trade-off:
                // a bili→bili relay that STRIPS x-bili-hop double-processes until
                // both sides ship the request checkpoint (#1421) — once stamped,
                // the content-level gate above catches it regardless of headers.
                // #1218: recorded under the session id AND the client's own
                // conversation value when they differ (same key space /acp
                // status probes use) so the observation is visible to the client.
                const firstVerdict = recordChainVerdict(sessionId, artifactKind, protocol);
                if (clientConv !== undefined && clientConv !== sessionId) recordChainVerdict(clientConv, artifactKind, protocol);
                if (firstVerdict) {
                    log("warn", `[chain] inbound ${protocol} request carries ACP compression artifacts (${artifactKind}) but neither ${BILI_HOP_HEADER} nor local compression state for session ${sessionId}. Historical ACP content is advisory-only — continuing to processTurn so this session establishes ownership (#1357); a header-stripping bili→bili relay may now double-process until both sides ship the request checkpoint (#1421).`);
                }
            } else if (artifactKind !== null) {
                log("debug", `[chain] ACP artifacts (${artifactKind}) belong to this instance's own session ${sessionId} — self-produced, processing normally (#1086)`);
            }
        }
        // Two separate uses of the conversation signal:
        //  - `affinity`: a client-supplied identity value forwarded upstream
        //    as x-session-id for sticky-routing / cache pools. Proxy-generated
        //    identities (content fingerprints, pfa-* prefix-affinity ids) stay
        //    internal: affinityToken() returns undefined for them, so a
        //    header-less client (pi) adds no upstream identity (#286).
        //  - `label`: human-readable display in the web UI / stats. We store
        //    ONLY the client's own value (opencode x-session-affinity, codex
        //    body.session_id), so a user can tell at a glance which client
        //    owns a session. Pi sends nothing: prefix-affinity-resolved
        //    sessions get the "prefix-affinity <tail8>" label — suffixed with
        //    the MINT request's tail fragment (#2879) so N parallel anonymous
        //    ledgers stop sharing one identical label, the shape #2847
        //    misread as twin files of a single session. First-write-wins keeps
        //    it stable for the session's life; pre-#2879 sessions keep the
        //    bare label (no migration). Others stay empty ("—" in the UI).
        const bodyIdentity = responsesIdentity ?? openaiIdentity ?? anthropicIdentity ?? googleIdentity;
        const affinity = affinityToken(bodyIdentity ?? {
            value: clientConv ?? conversation,
            source: clientConv ? "header" : "generated",
            clientProvided: !!clientConv,
        });
        const clientLabel = bodyIdentity?.clientProvided
            ? bodyIdentity.value
            : clientConversationHeader(req.headers);
        // #4942: async seam — on network storage backends a memory miss must
        // be able to reload from the DB instead of starting a fresh session.
        const session = await getSessionAsync(sessionId, { protocol, upstreamOrigin, label: clientLabel ?? (anonAffinity ? `prefix-affinity ${anonAffinity.tailHash.slice(0, 8)}` : undefined) });
        if (clientProvided && !anonAffinity && !countTokens && !responsesCompact && !sideRequestLike && !session.legacyForkChecked && protocol !== null) {
            try {
                await maybeAdoptLegacyForkLane({ session, protocol, parsed, upstreamOrigin, log });
            } catch (err) {
                log("warn", `[persist] legacy fork-lane check failed for ${sessionId}: ${String(err)} (#8206)`);
            }
        }
        memProbe(opts.debug, log, sessionId, "inbound-parsed", bodyLen);
        // #5490: the first-sight warn above needs no session identity; this one
        // does — recurrence across DISTINCT sessions is what turns "a model I
        // haven't declared" into "an alias this host resolves internally that
        // will ride the anonymous default forever". Once per model per process.
        if (reqModelId !== undefined && wsSourceForLog === "default" && nativeFromFallback
            && noteUnresolvedModelSession(reqModelId, session.id)) {
            log("warn", `[window] model=${reqModelId} still unresolved after ${UNRESOLVED_MODEL_SESSION_THRESHOLD}+ sessions (no table/registry/configured/plugin evidence; anonymous default ${reqConfig.modelContextLimit} in force) — declare providers.<upstream>.models.${reqModelId}.context (and .output) to stop sizing against the guess (#5490)`);
        }
        if (designNamespaced && session.metadata.personaNamespace !== true) session.metadata.personaNamespace = true;
        let publicForkPrefix = false;
        if (!countTokens && !responsesCompact && session.metadata.publicForkReceipt !== undefined) {
            acquireInFlight(session);
            try {
                const accepted = await withSessionLock(session, () => {
                    const verdict = publicForkInputCheck(session, protocol, parsed);
                    if (verdict.ok || session.stats.requests > 0) {
                        publicForkPrefix = true;
                        return true;
                    }
                    // #3741 resolution (owner decision): the ordered-prefix gate is
                    // now ADVISORY, not blocking. The session-id binding above is
                    // what actually wakes the fork child (client conversation id →
                    // registered child session), and fold reconcile — #3641's
                    // order-over-hash doctrine — repairs coverage drift on resent
                    // history, so a byte-exact pre-gate adds no correctness the
                    // pipeline below doesn't already enforce. What it DID add was a
                    // permanent 409 dead-end: any drift the gate couldn't tolerate
                    // (in-place proxy upgrade re-keying message ids — #3741's field
                    // report, host body rewrite, legacy-hash adoption) stuck the
                    // child conversation forever, because the rejected first request
                    // never increments stats.requests, so every retry re-hit the same
                    // gate with no clear or TTL path. Adopt with a classified warn
                    // (reason taxonomy from the #3743 diagnostics) and let reconcile
                    // settle the inherited folds; a divergent child's first request
                    // goes out unfolded — a one-time token spike, never corruption.
                    // publicForkPrefix stays false on mismatch: the side-lane
                    // heuristics below keep their normal say instead of trusting an
                    // unverified inherited prefix to veto demotion.
                    loggerLog("warn", `[fork-prefix] ${sessionId}: inherited prefix mismatch — adopting anyway (${verdict.reason}; protocol=${protocol})`);
                    return true;
                });
                if (!accepted) return;
            } finally {
                releaseInFlight(session);
            }
        }
        // Audit stamp (#730 forensics): the effective pack for the most recent
        // request (route/model can change it — latest wins). Persisted with the
        // session so post-hoc forensics never needs config-mtime archaeology.
        session.meta.activePack = reqSurfacePack;
        if (externalSummaryEnabled(reqConfig)) session.meta.summaryInstructions = buildCompressSystemPrompt(reqPrompts, messageTimestampSections(reqSurface?.promptSections));
        else delete session.meta.summaryInstructions;
        // #1082: rebuild-cost signal for the session-file GC — token estimate
        // of the RAW wire payload (full history as received, pre-fold/injection).
        // Text + images: image bytes are skipped by estimateRawBodyTokens but
        // they DO ride every re-send, so an image-heavy idle session must not
        // look cheap to the sweep (review: 400K image + 50K text was recorded
        // as 50K). Latest wins: history grows monotonically within a session
        // and shrinks after native compaction boundaries, which is when the
        // re-send really gets cheaper.
        if (parsed !== null && typeof parsed === "object") {
            session.metadata.rawInputTokens = estimateRawBodyTokens(parsed) + imageTokensInParsedBody(protocol, parsed, imageBillingFor(opts, upstreamOrigin), imageTokenCapFor(opts, upstreamOrigin));
        }
        if (anonAffinity) {
            prefixAffinity.note(sessionId, anonAffinity.incomingDepth, anonAffinity.tailHash, anonAffinity.itemHashes, false, anonAffinity.sketches, anonAffinity.userFlags, undefined, anonAffinity.tailFragments);
            scheduleAffinityPersist();
            // The rest of this stamp is latest-wins; `producer` is NOT — the
            // mint request's fingerprint must survive every later turn (#2879).
            const existingProducer = (session.metadata.anonymousPrefixAffinity as { producer?: AnonymousProvenance } | undefined)?.producer;
            session.metadata.anonymousPrefixAffinity = {
                depth: anonAffinity.incomingDepth,
                tailHash: anonAffinity.tailHash,
                via: anonAffinity.via,
                ...(anonAffinity.lineage ? { lineage: anonAffinity.lineage } : {}),
                ...(existingProducer ? { producer: existingProducer } : anonProvenance ? { producer: anonProvenance } : {}),
            };
        } else if (clientProvided && zcodeMemory === undefined) {
            // #1486: track identified clients' chains too, so a resume that
            // forks a NEW client id (cc --resume) can be matched back to its
            // parent across requests and proxy restarts (the #499 snapshot
            // carries these entries verbatim). Append-only discipline (#1075):
            // side requests reuse the session id with FEWER messages — never
            // shrink the tracked chain; a longer-or-equal payload extends or
            // rewrites it (both are newer truth). A shrunken rewrite (native
            // /compact echo) intentionally does NOT update the chain: that
            // resume degrades to today's fresh-start behavior rather than
            // risking a side-request clobber.
            const fp = prefixAffinity.chainFingerprint(affinityMessageList());
            if (fp) {
                const tracked = prefixAffinity.peekChain(sessionId);
                // #2791: a pre-upgrade (raw-hash) entry is always
                //  re-anchored — its depth counts raw wire messages, not
                //  neutral turns, so the append-only comparison would
                //  misjudge a version migration as a shrink.
                // KDD #25 (discussions/7735): an egress-on session resolves
                //  identity from the op log, not the content-chain map. Note a
                //  MINIMAL anchor anyway (#9438) so resume detection works —
                //  findResumeParent matches on depth+tailHash only. Keep the
                //  tail-fragment detail out, and trim the per-item window to a
                //  16-item diagnostic tail (diagnoseResumeMiss samples it for
                //  divergence reporting; resume matching never reads itemHashes),
                //  so the heavy prefix-affinity blob stays out of an eg database.
                //  Anonymous clients keep the full fingerprint (no other
                //  identity source; availability outranks retirement).
                const egressOnAnchor = session.metadata?.["egressAuthority"] === true && egressPlaneGateOn();
                if (!tracked || tracked.hv !== 2 || fp.depth >= tracked.depth) {
                    prefixAffinity.note(sessionId, fp.depth, fp.tailHash, egressOnAnchor ? fp.itemHashes.slice(-16) : fp.itemHashes, true, undefined, undefined, egressOnAnchor ? undefined : fp.normTailHash, egressOnAnchor ? undefined : fp.tailFrags);
                    scheduleAffinityPersist();
                }
            }
        }
        // Fork block-adoption (#629): a fresh anonymous session born from a
        // mid-history fork inherits the parent's fully-present compression
        // blocks (copy-on-fork) instead of restarting with zero state. Runs
        // BEFORE the prepare*/processTurn below so the seeded refs are there
        // for reconciliation; only on the session's first request so a replay
        // can never re-adopt. Always safe to call — it logs the adoptable
        // inventory even when adoption is disabled (the #629 measurement).
        if (anonAffinity?.via === "new" && anonAffinity.lineage?.reason === "forked" && session.stats.requests === 0) {
            try {
                await maybeAdoptForkBlocks({
                    session,
                    parentId: anonAffinity.lineage.parents[0]!,
                    protocol,
                    parsed,
                    upstreamOrigin,
                    enabled: opts.forkAdoption === true,
                    log,
                });
            } catch (err) {
                log("warn", `[fork-adoption] failed (${String(err)}); continuing with fresh state (#629)`);
            }
        }
        // Launcher-mode binding (#162): prefer identity — claude code sends
        // x-claude-code-session-id on every request, equal to the
        // CLAUDE_CODE_SESSION_ID the MCP shell registered, so binding is
        // race-free. Fall back to the headless pending queue (codex spawn)
        // for the first request that creates a new session.
        let derivedParent: string | undefined;
        if (!pluginAgent && !anonAffinity && zcodeMemory === undefined) {
            const identityAgent = consumePluginRegisterFor(clientConv ?? conversation);
            if (identityAgent) {
                pluginAgent = identityAgent.agent;
                pluginConversation = clientConv ?? conversation;
                derivedParent = identityAgent.parentConversationId;
            }
        }
        if (!pluginAgent && session.stats.requests === 0 && codexTurnIdentity(req.headers) === undefined && claudeSub === undefined && zcodeMemory === undefined) {
            // A codex subagent thread mints a fresh session too, but it must
            // not claim the ROOT conversation's pending register (the plugin
            // binding belongs to the root session, #317). Same for a split
            // Claude Code subagent session (#970): its first request looks
            // brand-new, but the root's register is not its to claim.
            // An MCP registration is claimable only by a request declaring the
            // fixed mcp__bili__ server tools. A stale MCP shim must not bind
            // an unrelated native wire session to plugin mode and suppress
            // tool injection. Other launcher registrations keep their
            // headless binding contract.
            const pending = declaresMcpBiliToolsOnWire(parsed)
                ? takePendingPluginRegister((candidate) => candidate.agent === "mcp")
                : takePendingPluginRegister((candidate) => candidate.agent !== "mcp");
            if (pending) {
                pluginAgent = pending.agent;
                pluginConversation = pending.conversationId;
                derivedParent = pending.parentConversationId;
            }
        }
        if (!pluginAgent && typeof session.metadata.pluginAgent === "string") pluginAgent = session.metadata.pluginAgent;
        if (pluginAgent && !pluginConversation) pluginConversation = conversation;
        // #4649: remember this request's client UA in the bounded registry so a
        // diagnostics report carries the client's own version (non-dsh lanes
        // have no profile bundle to read it from). Runs for EVERY model
        // request — unlike the clientHint block below, which only fills the
        // session's first-seen hint.
        recordClientUa(req.headers);
        // #1426 web UI: persist which client this session came from, first hit wins.
        // Plugin agents are already recorded above as metadata.pluginAgent; non-plugin
        // clients fall back to header sniffing, then to a truncated User-Agent hint.
        if (!pluginAgent && !session.metadata.clientHint) {
            const uaRaw = req.headers["user-agent"];
            const ua = typeof uaRaw === "string" ? uaRaw : Array.isArray(uaRaw) ? String(uaRaw[0] ?? "") : "";
            const hint = sniffScanClient(req.headers) ?? (ua ? ua.slice(0, 120) : undefined);
            if (hint) session.metadata.clientHint = hint;
        }
        // #4571: which engine served this session — "inline" (pi\u2019s in-process
        // engine, no server process) or "server" (a standalone proxy process,
        // spawned or attached). First hit wins like clientHint so the badge
        // reflects the lane the session was born in; the web UI surfaces it so
        // “did this run inline?” is answerable at a glance instead of from logs.
        if (session.metadata.engineLane === undefined) {
            session.metadata.engineLane = opts.inlineLane === true ? "inline" : "server";
        }
        // [#1333] Real pi plugin traffic arrives pre-stamped: `x-bili-plugin`
        // + `x-bili-plugin-conversation` (set by the extension, pi.ts:127)
        // set pluginAgent/pluginConversation from headers above, so the
        // identity branch never runs for it. The identity register (which
        // carries the derived child's parentConversationId) is keyed by that
        // same conversation id and has already landed — the extension awaits
        // the register POST inside registerTools before the first stamped
        // request is sent (#1214) — so consult it here too. Link-only: on
        // non-derived conversations parentConversationId is absent and this
        // is a no-op.
        if (derivedParent === undefined && pluginAgent !== undefined && pluginConversation !== undefined && !anonAffinity && zcodeMemory === undefined) {
            const stamped = consumePluginRegisterFor(pluginConversation);
            if (stamped?.parentConversationId !== undefined) derivedParent = stamped.parentConversationId;
        }
        if (pluginAgent) {
            if (session.metadata.pluginAgent !== pluginAgent) session.metadata.pluginAgent = pluginAgent;
            // #970: for a split subagent session, record it under its split
            // conversation id — recording under the raw conversation value
            // would flip the single-valued conversations map between the main
            // and subagent sessions on every interleaved request, breaking
            // /acp lookups and MCP tool routing (last writer wins). The raw
            // key keeps pointing at the MAIN session; the subagent session
            // stays reachable via its verbatim split id and its canonical
            // pfa-* (printed in wire notes). personaForked (#1916/#1307:
            // dsh review persona split onto a `|sub:<fp>` session) gets the
            // same discipline — the fork records under its suffixed id and
            // the raw key stays owned by the main session.
            recordPluginSession((claudeSub !== undefined || personaForked || zcodeMemory !== undefined) ? conversation : (pluginConversation ?? conversation), session.id);
        }
        // #1206: first request of this session — identify the client and scan
        // its plugin registry for a co-resident THIRD-PARTY compression plugin
        // (two compressors on one conversation double-compress and corrupt
        // refs). Best-effort: any failure is logged once, never disturbs the
        // request path. Findings land in the session conflict ledger so they
        // stay visible in acp_status / web UI / stats for the whole session.
        if (session.stats.requests === 0 && conflictScanEnabled(process.env)) {
            try {
                const client = pluginAgent ?? sniffScanClient(req.headers);
                if (client !== undefined) {
                    const res = scanClientPlugins(client, { env: process.env, cwd: process.cwd() });
                    for (const f of res.findings) {
                        if (isDesignBenign(f, pluginAgent)) continue;
                        const risk = f.match === "known"
                            ? "it is bili's sibling compressor — two compressors on one conversation will double-compress and corrupt message refs"
                            : "its name matches compression keywords — IF it also compresses context, the two compressors will double-compress and corrupt message refs";
                        recordConflict(session, "third-party-plugin", `${f.client}: ${f.entry} (${f.source})${f.match === "keyword" ? " [suspected]" : ""}`);
                        log("warn", `[conflict] co-resident compression plugin detected on ${f.client}: ${f.entry} (${f.source}) — ${risk} (#1206). Remove or disable the other plugin, or route this client exclusively through bili.`);
                    }
                }
            } catch (err) {
                log("warn", `[conflict] third-party plugin scan failed: ${String(err)} (#1206)`);
            }
        }
        if (zcodeMemory !== undefined && zcodeParentIdentity !== undefined && session.stats.requests === 0) {
            const parentId = zcodeParentIdentity.value;
            session.metadata.derivedFrom = parentId;
            session.metadata.derivedFromSessionId = parentId;
            markDirty(session);
            persistLineageLinkNow(session);
            const parent = peekSession(parentId) ?? getStore().loadSync(parentId, { protocol, upstreamOrigin });
            if (parent) maybeAdoptDerivedFork({ session, parent, protocol, parsed, upstreamOrigin, enabled: opts.resumeInheritance !== false, log });
        }
        // #1486: resume-fork inheritance for identified clients. Clients such
        // as Claude Code fork a FRESH client-provided session id on --resume
        // while replaying the full transcript; verbatim identity keying would
        // start the resumed conversation at zero compression state and
        // renumber refs from m00001, so the model's stale citations (its own
        // earlier text cites old refs) either fail loudly or — worse —
        // silently resolve onto DIFFERENT messages. Match the incoming history
        // byte-exactly against tracked chains (head-anchored, survives proxy
        // restarts via the persisted snapshot) and inherit: every ref
        // assignment whose raw id is present (refs are content-addressed — a
        // seeded ref always denotes the exact bytes the model saw), the
        // fully-present blocks (#1834: adopted together with this inheritance —
        // losing them on resume meant the folded originals came back on the
        // wire; forkAdoption only gates anonymous forks, #629), and the
        // derivedFrom lineage (decompress/search_context fall back to the parent chain).
        // First request only: the state copy must land before processTurn
        // assigns refs. #2408: this match runs BEFORE the #1333 explicit
        // parent link below — a DECLARED parent (claude --fork-session
        // SessionStart register, opencode derived register) scopes the match
        // to that parent's chain (findResumeParentWithin), and on a hit the
        // richer inheritance wins while the link gate (derivedFromSessionId
        // now set) skips the redundant read-only link; on a miss the link
        // lands on the SAME first request (pi RLM children: no replay, link
        // as before — no deferral, no timing change).
        if (clientProvided && !anonAffinity && session.stats.requests === 0 && session.metadata.derivedFromSessionId === undefined && session.metadata.publicForkReceipt === undefined && opts.resumeInheritance !== false) {
            const loadParent = (id: string): Session | undefined => peekSession(id) ?? getStore().loadSync(id, { protocol, upstreamOrigin }) ?? undefined;
            // #5608-B: where the honest-NULL arm actually lives — the PROVEN
            // identity paths only: weak/strong resume adoptions (maybeAdoptResume,
            // armBoundaryNull) and derived-fork/manual-fork sites (fork-adoption.ts,
            // plugin.ts). Deliberately NOT armed here on any "starting fresh"
            // fallback: below-threshold or unloadable matches do not prove the
            // incoming bytes are OLD history (the same false-positive zone v3's
            // gate rejects adoption for — cross-lane boilerplate prefixes match
            // at cell 0 for genuinely new conversations, #554 e2e), and a lane
            // that never runs a kernel pass (side requests are pure passthrough,
            // #388) could never self-clear the flag, poisoning its persisted
            // kernel state. Unproven identity keeps brand-new semantics: mint.
            // Claude Code records its fork parent in the transcript
            // (forkedFrom) — authoritative where the byte-exact prefix match
            // below fails: equal-length resumes and re-decorated tails (a
            // resume-time reminder appended to the last messages) made it
            // fall back to a far older ancestor, dropping every block folded
            // since. Main lane only (a `|sub:` split is not the transcript's
            // session), loopback only (the transcript is a local file).
            let resume: { sessionId: string; sharedDepth: number; via: string } | null = null;
            const claudeHeader = conversationHeaderSource(req.headers);
            if (protocol === "anthropic" && claudeHeader?.name === "x-claude-code-session-id" && claudeHeader.value === sessionId && isLoopbackAddress(req.socket.remoteAddress)) {
                try {
                    const lineage = resolveClaudeTranscriptLineage(sessionId, (id) => id !== sessionId && loadParent(id) !== undefined);
                    if (lineage.parentId !== undefined) {
                        resume = { sessionId: lineage.parentId, sharedDepth: 0, via: `transcript forkedFrom (${lineage.hops} hop${lineage.hops === 1 ? "" : "s"})` };
                    } else if (lineage.reason !== "no-transcript" && lineage.reason !== "no-fork-marker" && lineage.reason !== "invalid-id") {
                        log("info", `[${sessionId}] [resume-inheritance] transcript lineage unusable (${lineage.reason}); falling back to prefix match (#1486)`);
                    }
                } catch (err) {
                    log("warn", `[${sessionId}] [resume-inheritance] transcript lineage lookup failed (${String(err)}); falling back to prefix match (#1486)`);
                }
            }
            // #7421: opencode records its fork parent in the local SQLite DB
            // (session_v2.fork_session_id); the host plugin only learns it from
            // session.created's parentID, which some builds do not emit on fork.
            // Declaring the true parent here scopes the prefix match below to
            // that chain (findResumeParentWithin) instead of the unscoped scan
            // a mid-chain fork can't satisfy — the unscoped miss then weak-adopts
            // a globally-closest chain, which can be an UNRELATED session
            // (crosstalk). Loopback only (the DB is a local file); opencode lane
            // only (ses_ ids are opencode-specific). A parent this proxy doesn't
            // know still degrades safely: the scoped match misses, the weak-adopt
            // stays scoped to it, and the derived-fork link below reports the miss.
            if (!resume && derivedParent === undefined && pluginAgent === "opencode" && isLoopbackAddress(req.socket.remoteAddress)) {
                try {
                    const parent = opencodeForkParent(sessionId);
                    if (parent !== undefined) {
                        derivedParent = parent;
                        log("info", `[${sessionId}] [resume-inheritance] opencode fork lineage from session_v2.fork_session_id -> ${parent} (#7421)`);
                    }
                } catch (err) {
                    log("warn", `[${sessionId}] [resume-inheritance] opencode fork lineage lookup failed (${String(err)}); falling back to prefix match (#7421)`);
                }
            }
            if (!resume) {
                const affinityList = affinityMessageList();
                const matched = derivedParent !== undefined
                    ? prefixAffinity.findResumeParentWithin(derivedParent, affinityList, sessionId)
                    : prefixAffinity.findResumeParent(affinityList, sessionId);
                if (matched) {
                    resume = { sessionId: matched.sessionId, sharedDepth: matched.sharedDepth, via: `${matched.sharedDepth} msg(s) byte-exact prefix` };
                } else {
                    // #4264: a miss must not be silent — equal-depth replay,
                    // parent-chain absence and head break need completely
                    // different fixes, so name the closest near-miss.
                    // Diagnostics only: matching above is untouched.
                    const miss = derivedParent !== undefined
                        ? prefixAffinity.diagnoseResumeMiss(affinityList, sessionId, derivedParent)
                        : prefixAffinity.diagnoseResumeMiss(affinityList, sessionId);
                    log(miss.best !== undefined ? "info" : "debug", `[${sessionId}] [resume-inheritance] miss: ${describeResumeMiss(miss)} (#4264)`);
                    // #5608: a miss starts FRESH state, so the first replay renders
                    // tags with new ref numbers, minted "now" times (or no times),
                    // and RAW ranges where the old process sent FOLDED carriers —
                    // every tagged byte flips vs the provider-cached prefix and
                    // the whole history re-bills for one generation (the 1–12%
                    // hit events). Adopt from the CLOSEST tracked chain instead of
                    // starting bare: refs/blocks/latches/timestamps are all raw-id
                    // (content-hash) keyed, so every carried value denotes the
                    // exact bytes the model saw, and set-semantics adoption
                    // self-defends against the deep divergence that broke the
                    // byte-exact gate — a block whose sources were mutated is
                    // simply straddled and left out. Honest ceiling: the true
                    // common prefix; 100% needs a byte-faithful reload.
                    // #5608 v3: content similarity alone cannot PROVE same-conversation
                    // identity, so a miss must not adopt the closest chain unconditionally.
                    // The v2 unconditional adoption shipped and immediately misfired on
                    // three measured shapes (local CI reproduction, all cross-session
                    // false positives inside one proxy process):
                    //   equal-depth   two unrelated sessions resending the SAME
                    //                 conversation bytes under new ids (#3686: a pi
                    //                 subtest replayed the codex control's 15K-token
                    //                 fixture verbatim — the foreign lane's fold block
                    //                 landed on the declared-pi session)
                    //   truncated     one session resending a SHORTER subview of another
                    //                 session's live chain
                    //   head break    near-duplicate boilerplate conversations that
                    //                 already diverge at cell 0/8 of the window
                    // Adopting in those cases smuggles foreign blocks/latches across
                    // lanes: host-policy pins broke (#3686 "no fold may land"), fail-
                    // fast paths started seeing inherited token budgets (#3450/#3645),
                    // ref numbering shifted (fix-1001). Equal-depth replays were also
                    // ruled out by design since #1486 ("duplicate conversation or
                    // tail-branch replay… linking would adopt foreign blocks") — v2
                    // overrode that stance without proof; v3 restores it for the weak
                    // path. The legitimate production shape (#5608 telemetry, maintainer
                    // comments: dsh desktop restarts with a NEW id resending full
                    // history) is CONTINUATION-shaped: strictly deeper than the tracked
                    // chain, divergence only in the recent tail (observed LCP floor
                    // ≈ 632/760 = 0.83; other readings 827/955 ≈ 0.87, 1395/1523 ≈ 0.92).
                    const b = miss.best;
                    if (b && b.kind === "prefix-break") {
                        // Conservative verified common-prefix: per-item hashes cover the
                        // stored trailing window, so firstDivergence (absolute index of
                        // the first disagreeing cell) lower-bounds the true LCP, and a
                        // null means every VERIFIED cell of the parent agrees — treat
                        // that as the whole stored chain sharing.
                        const verifiedPrefix = b.firstDivergence === null ? b.chainDepth : b.firstDivergence;
                        const ratio = verifiedPrefix / Math.max(b.chainDepth, 1);
                        if (ratio < WEAK_ADOPT_MIN_PREFIX_RATIO) {
                                // #5608-B: no honest-NULL arm on this fallback (see the
                            // decision note at armHonestNull removal above) — strangers
                            // and boilerplate-only overlap start brand-new: their ids
                            // mint normally.
                            log("info", `[${sessionId}] [resume-inheritance] miss: starting fresh — closest chain ${b.sessionId} breaks at cell ${b.firstDivergence}/${b.chainDepth} (verified prefix ${(ratio * 100).toFixed(0)}% < ${(WEAK_ADOPT_MIN_PREFIX_RATIO * 100).toFixed(0)}%); not a verified continuation (#5608)`);
                        } else {
                            const best = b.sessionId;
                            try {
                                const bestParent = loadParent(best);
                                if (bestParent && bestParent !== session) {
                                    maybeAdoptResume({
                                        session,
                                        parent: bestParent,
                                        sharedDepth: 0,
                                        protocol,
                                        parsed,
                                        upstreamOrigin,
                                        blocksEnabled: true,
                                        via: "weakly resumed closest chain after byte-exact miss (#5608)",
                                        // #5608-B: the miss path is exactly the
                                        // re-rendered-drift shape — uncovered ids
                                        // may be OLD content, so the boundary
                                        // batch yields honest NULL.
                                        armBoundaryNull: true,
                                        log,
                                    });
                                } else {
                                    log("info", `[${sessionId}] [resume-inheritance] miss: closest chain ${best} is not loadable — starting fresh (#5608)`);
                                }
                            } catch (err) {
                                log("warn", `[${sessionId}] [resume-inheritance] miss: weak adoption from closest chain ${best} failed (${String(err)}); continuing fresh (#5608)`);
                            }
                        }
                    } else if (b) {
                        // truncated / equal-depth shapes: classification proves
                        // overlap, but again no honest-NULL arm here — see the
                        // decision note above (unproven identity = brand-new mint;
                        // lanes without a kernel pass can never clear the flag).
                        log("info", `[${sessionId}] [resume-inheritance] miss: starting fresh — closest chain ${b.sessionId} is a ${b.kind} shape (incoming ${b.incomingDepth} vs chain ${b.chainDepth}); only strictly-deeper verified continuations may be adopted weakly (#5608/#1486)`);
                    }
                }
            }
            if (resume) {
                const resumeParent = loadParent(resume.sessionId);
                if (resumeParent && resumeParent !== session) {
                    session.metadata.derivedFrom = resumeParent.id;
                    session.metadata.derivedFromSessionId = resumeParent.id;
                    markDirty(session);
                    persistLineageLinkNow(session);
                    log("info", `[${sessionId}] [resume-inheritance] ${resume.via} of ${resumeParent.id} — inheriting refs/blocks/lineage (#1486)`);
                    try {
                        maybeAdoptResume({
                            session,
                            parent: resumeParent,
                            sharedDepth: resume.sharedDepth,
                            protocol,
                            parsed,
                            upstreamOrigin,
                            blocksEnabled: true, // #1834: this branch is already gated on resumeInheritance — identified resume-forks adopt blocks by default; forkAdoption only gates anonymous forks (#629)
                            log,
                        });
                    } catch (err) {
                        log("warn", `[resume-inheritance] failed (${String(err)}); continuing with fresh state (#1486)`);
                    }
                } else {
                    log("info", `[${sessionId}] [resume-inheritance] matched tracked chain ${resume.sessionId} but the parent session is not loadable — starting fresh (#1486)`);
                }
            }
        } else if (clientProvided && session.stats.requests === 0) {
            // #4264: a SKIPPED gate must not be silent either — without this
            // line, zero [resume-inheritance] output stays ambiguous between
            // "gate skipped" and "pre-#4265 build / silent miss". First
            // request only: stats.requests increments later in the prepare
            // lanes, so this fires at most once per session. anonAffinity is
            // structurally null here (only the anonymous lane sets it),
            // leaving exactly three skip reasons.
            const skipReason = session.metadata.derivedFromSessionId !== undefined ? "derivedFromSessionId"
                : session.metadata.publicForkReceipt !== undefined ? "publicForkReceipt"
                : "resumeInheritance=false";
            log("debug", `[${sessionId}] [resume-inheritance] skipped: ${skipReason} (#4264)`);
        }
        // [#1333] explicitly derived conversations (pi RLM child, omp fork,
        // opencode subagent: the plugin reported its parent at register)
        // record the parent link once — normally on the child's first request,
        // but the register POST can land AFTER it (the extension flips
        // tools-ready before the register completes), so late requests of the
        // same session may record it (#1362). maybeAdoptDerivedFork below runs
        // the link: a derived child is a read-time REFERENCE to its parent, not
        // a continuation, so it inherits nothing — under egress it does NOT copy
        // the parent's ledger or adopt its rid space (inherit:false, #1333);
        // off-plane no block state is seeded either — acp-kernel's syncBlocks
        // deactivates blocks whose source messages are absent from the child's
        // wire. Either way decompress/search_context fall back to the linked
        // parent chain at read time (src/decompress-shared.ts, depth cap 8).
        // The gate is link-once (derivedFromSessionId === undefined), not
        // first-request, so a late register still links. Runs AFTER the #1486
        // resume match above: a replay-fork child that already inherited has
        // derivedFromSessionId set and skips this link.
        if (derivedParent !== undefined && session.metadata.derivedFromSessionId === undefined && session.metadata.publicForkReceipt === undefined) {
            try {
                // #7421: resolveConversation is memory-only (conversations map +
                // peekSession), so after a proxy restart even a corrected parent
                // id was dropped ("unknown to this proxy"). For plugin lanes the
                // conversation id IS the session id (opencode ses_…), so a disk
                // load by that id recovers the parent; a non-session id safely
                // returns undefined and keeps the miss path below.
                const parentSession = resolveConversation(derivedParent)?.session ?? getStore().loadSync(derivedParent, { protocol, upstreamOrigin }) ?? undefined;
                if (parentSession) {
                    session.metadata.derivedFrom = derivedParent;
                    session.metadata.derivedFromSessionId = parentSession.id;
                    markDirty(session);
                    persistLineageLinkNow(session);
                    maybeAdoptDerivedFork({ session, parent: parentSession, protocol, parsed, upstreamOrigin, enabled: opts.resumeInheritance !== false, log });
                    log("info", `[${session.id}] [derived] linked to parent session ${parentSession.id} (conversation ${derivedParent}) — decompress/search_context fall back to it read-only (#1333)`);
                } else if (session.metadata.derivedLinkMissLogged !== true) {
                    // The relaxed gate retries resolution on EVERY request until the link
                    // lands — cap the miss signal at one line per session per proxy
                    // process (in-memory flag: a restart re-warns once, which is useful).
                    session.metadata.derivedLinkMissLogged = true;
                    log("warn", `[${session.id}] [derived] parent conversation ${derivedParent} is unknown to this proxy — no inheritance; continuing fresh (#1333)`);
                }
            } catch (err) {
                if (session.metadata.derivedLinkMissLogged !== true) session.metadata.derivedLinkMissLogged = true;
                log("warn", `[${session.id}] [derived] parent link from ${derivedParent} failed (${String(err)}); continuing fresh (#1333)`);
            }
        }
        // Responses, OpenAI-chat, Anthropic-wire AND Google-wire clients that
        // send their own session id as `prompt_cache_key` (omp) get that
        // conversation recorded even WITHOUT the x-bili-plugin header, so the
        // /acp command — which looks the session up by the client's session id —
        // can find it. The session id itself now ALSO derives from
        // prompt_cache_key (the preferPromptCacheKeyIdentity calls above, which
        // only kick in when the kernel would have fallen to a per-request
        // content fingerprint) — this lookup binding remains for clients that
        // send a real conversation header or session_id.
        if (zcodeMemory === undefined && (protocol === "responses" || protocol === "openai" || protocol === "anthropic" || protocol === "google")) {
            const pck = (parsed as { prompt_cache_key?: unknown }).prompt_cache_key;
            if (typeof pck === "string" && pck.trim().length > 0) {
                recordPluginSession(pck.trim(), session.id);
            }
        }
        // Two compression modes, decided here per request and bound per session
        // (see docs/technical-notes.md "Two compression modes"):
        //  - pluginMode (x-bili-plugin header / registered agent): the ACP-native
        //    agent (pi/omp) OWNS compression — it executes `compress` locally, the
        //    call+result live in its own re-sent history, and the summary carrier
        //    is the TOOL CALL. The proxy suppresses tool injection (injectTools
        //    below) and the agent's view never renders the kernel's acp_summary.
        //  - proxy mode (no header): a plain client can't run `compress`, so the
        //    proxy executes it server-side; the tool call is ephemeral (never in
        //    the client's history) and preflight blocks have none, so the summary
        //    carrier is the acp_summary message — which systemToUser re-voices as
        //    a USER message (leaving it at its anchor) so strict backends (SGLang:
        //    exactly one system at index 0, #377) accept it and the head system
        //    message stays byte-stable for the prefix cache.
        //
        //    #2155 self-heal degrade: a plugin-bound session whose live plugin
        //    lane died (plugin removed, MCP subprocess gone) is flipped here
        //    back to proxy mode — the proxy re-injects the ACP tools wire-side
        //    and owns compression again, instead of nudging a session whose
        //    tools are gone. The binding (metadata.pluginAgent) is kept so the
        //    session can be restored when the lane returns.
        // NOTE: the restore signal is the LIVE HEADER, not pluginAgent — the
        // sticky binding keeps pluginAgent defined on headerless zombie
        // requests, and restoring on that would clear the degrade one round
        // after arming it (the session never actually degraded).
        if (pluginAgent !== undefined) pluginLaneRestore(session, pluginAgentHeader(req.headers) !== undefined, log);
        // #2268: pi-subagents children whose role allowlist grants none of the ACP
        // context tools are served through the proxy-style channel instead of pure
        // plugin mode (mechanism + scope: src/server/pi-subagent-channel.ts).
        // Session identity stays plugin-bound either way — only the compression
        // channel flips, per request (stateless: whitelist changes self-heal).
        // Like the #2155 degrade above it only ever demotes plugin→proxy, so the
        // two signals compose conjunctively below.
        const subagentFallback = pluginAgent === "pi" ? piSubagentChannelFallback(bodyBuffer, parsed) : { present: false as const };
        if (subagentFallback.present) {
            if (session.metadata.subagentFallbackNotified !== true) {
                session.metadata.subagentFallbackNotified = true;
                markDirty(session);
                log("info", `[${sessionId}] [pi-subagents] child "${subagentFallback.agent ?? "unknown"}" role allowlist lacks ACP context tools — serving proxy-style compression channel (#2268)`);
            }
        }
        // #4855: a plugin whose host declines to put the ACP tools in the outgoing request (Hermes
        // defers every plugin toolset behind tool_search) asks for the proxy channel explicitly.
        // Same demotion as the two signals above — identity/budget stay plugin-bound, compression
        // moves server-side — so a deferred toolset stops degenerating into anonymous proxy mode.
        const compressionProxy = pluginCompressionProxyHeader(req.headers);
        if (compressionProxy && session.metadata.compressionProxyNotified !== true) {
            session.metadata.compressionProxyNotified = true;
            markDirty(session);
            log("info", `[${sessionId}] [plugin] "${pluginAgent}" asked for the proxy compression channel (native tools are not in this request) — identity and budget stay plugin-bound`);
        }
        // Memory workers retain the parent's host-side tool binding, not the internal child id.
        const pluginMode = zcodeMemory === undefined && pluginAgent !== undefined && !pluginLaneDegraded(session) && !subagentFallback.present && !compressionProxy;
        // internalFallback = lanes whose payload is NOT the session's echoed conversation
        // (#9006). They stay UNARMED (#8854 review P0-2/P1-1): pairing a non-echo payload
        // against the session's ledger would feed the model wrong bytes. The verdict is
        // encapsulated in isInternalFallbackLane — each agent / lane owns its own isXXX
        // criterion (zcode memory / degraded zombie), so the per-lane reasoning is
        // reviewable and testable in isolation instead of a flat inline disjunction here.
        // #9882: the compression-proxy channel (#4855) LEFT this list — its payload IS the
        // host's echoed conversation (the host only defers the toolset server-side), so it
        // joins the armed list like the plugin lane; the old conservative stance waited on
        // a plane-on replay-fidelity pin, which tests/plugin-compression-proxy-egress-arm.test.ts
        // now carries (plugin-protocol.test.ts pins the lane with the plane OFF).
        // The pi-subagent fallback (#2268) is deliberately NOT a lane: a child carries its
        // OWN conversation key, session and ledger and its host replays the child's own
        // accumulated history, so the #8854 pairing premise holds against the child's OWN
        // log and the child joins the incremental arm (tool injection stays proxy-style —
        // pluginMode above still excludes subagentFallback.present). The one case where
        // even the child's payload is not its own echo — a forked child inheriting the
        // parent's history and res tags on its FIRST turn, against an empty ledger — is
        // handled by the bootstrap guard in tryAssembleIncrView (full-parse → bootstrap),
        // not here.
        // A plain proxy turn (pluginAgent undefined) is NOT internal — it is armed like the
        // plugin lane.
        const internalFallback = isInternalFallbackLane({
            zcodeMemory: zcodeMemory !== undefined,
            degraded: pluginLaneDegraded(session),
        });
        // #3400: structural tool-channel gate for acp_read_original_image
        // registration (the responses wire / codex host / marker protocol have no
        // injectable tool channel). Consumed by imageRescaleArmed below.
        const storeChannelOk = protocol !== "responses" ||
            (!knobNoInjectTool() && !FORCE_TEXT_PROTOCOL && resolveCompressProtocol(opts.routes, upstreamOrigin) !== "marker");
        // #3400: acp_read_original_image arms where the model can actually reach
        // it — the injection lanes (proxy owns tool execution) or the plugin
        // lanes (the agent registers it natively from handlePluginManifest,
        // base-config gated like every other opt-in tool, #1192). Never on the
        // codex lane: it rejects bili-injected tools ("unsupported call",
        // #3270), so there the annotation degrades to size-only.
        // #3686: host policy, not wire profile — declared plugin hosts register bili's tools natively.
        const imageRescaleArmed = imageRescaleEnabled()
            && !(protocol === "responses" && isCodexHost(req.headers))
            && ((opts.compress.injectTool && storeChannelOk) || pluginMode);
        storeEffectiveImageRescale(session, imageRescaleArmed || undefined);
        // [#1336] no channel gating: search_context is already available on
        // whichever mode served this session and the re-rank is pure output-
        // side policy on its result — both proxy and plugin lanes apply it.
        storeEffectiveSearchPlanAware(session, resolvedSearchPlanAware);
        // #1897: omp-style hosts register bili's ACP tools as first-class extension
        // tools and include them in EVERY model request — including side requests
        // (title-gen), which carry no host action tools of their own. omp titles with
        // max_tokens=1024 (> the 200 budget gate) and stamps no persona header, so
        // neither existing signal sees the request and the title payload rides
        // processTurn under the main session id (refs/usage pollution + ~4K of billed
        // tool tokens per session start). A request whose ENTIRE tools array is bili's
        // own context-management set has no action surface: it is a side request with
        // leaked bili tools, not an agent turn — except when its output budget is
        // starved (<=200), which per #546 must stay a main turn so
        // restoreOutputBudget can rescue it. The signal is plugin-lane-only: the
        // leak mechanism (host registers bili's tools as extension tools) cannot
        // exist in proxy mode, where an all-bili array means the client itself
        // declared those tools — such manually-configured clients keep their
        // #546/#1665 rescue semantics untouched. Strip the leak BEFORE
        // restoreOutputBudget and route demoted requests through the side
        // passthrough below.
        // #1197/#1086: all-bili tools alone cannot mean "side request" — a live
        // plugin session also re-sends its compression artifacts in HISTORY and must
        // run through the kernel. Veto on real history artifacts (detectAcpArtifacts
        // is history-scoped, never the top-level tools declarations), so a fresh
        // title-gen still demotes. Read-only; ordered BEFORE the mutating strip.
        // #1467 WS lanes: envelopes rebuilt from a WebSocket upgrade carry the
        // bridge's x-bili-ws-lane marker. The #1897 leak mechanism (an omp-style
        // HTTP host registering bili's tools as extension tools) cannot produce
        // them, the WS lane is that conversation's mainline, and a side
        // passthrough cannot speak the lane's upstream transport — so the
        // all-bili-tools demotion is vetoed for them (side requests on this lane
        // are identified by the #1699 persona header instead).
        const wsLaneEnvelope = req.headers["x-bili-ws-lane"] !== undefined;
        const requestAgent = pluginRequestAgentHeader(req.headers);
        // #2170 measure 1: the gate conjuncts live in side-request.ts as the
        // pure, truth-table-tested demoteGate(); the two request-body effects
        // stay here and stay lazy — detectAcpArtifacts only runs when the cheap
        // gate holds, the strip only when the artifact scan came back clean.
        // Explicit main intent and a verified public-fork prefix each veto heuristic demotion.
        const demotedSide = demoteGate({ countTokens, responsesCompact, protocol, pluginMode, requestAgent, wsLaneEnvelope, publicForkPrefix })
            && detectAcpArtifacts(bodyBuffer, parsed) === null
            && stripLeakedBiliTools(parsed);
        // #2500: Claude Code's WebSearch sub-request is a host-internal utility
        // call under the MAIN session id (single message, every tool a
        // server-executed web_search_/web_fetch_ version). It rides the #388
        // side passthrough below via isSideRequest, and must ALSO skip
        // restoreOutputBudget here — its max_tokens sizes the search response,
        // not a main turn, and seeding outputBudgetHighWater from it would
        // poison the first starved restore (same class as the #1897 skip).
        const serverToolUtility = isServerToolUtilityCall(parsed);
        // #5073: a toolless structured-output request (Hindsight fact extraction)
        // is the same category — a host-internal utility call under the main
        // session id. It rides the #388 side passthrough via isSideRequest, and
        // must ALSO skip restoreOutputBudget here: its max_tokens (64000) sizes
        // the extraction response, not a main turn, and seeding
        // outputBudgetHighWater from it would poison the first starved restore
        // (same class as the #1897/#2500 skip).
        const structuredOutputUtility = isStructuredOutputCall(parsed);
        // #6636: a tool-less audio-output request (TTS on the chat wire) is
        // the same category — a one-shot utility call under the main session
        // id. It rides the #388 side passthrough via isSideRequest, and must
        // ALSO skip restoreOutputBudget here: its max_tokens sizes the
        // spoken reply, not a main turn, and seeding
        // outputBudgetHighWater from it would poison the first starved
        // restore (same class as the #1897/#2500/#5073 skip).
        const audioOutputUtility = isAudioOutputCall(parsed);
        // #546: restore a client-shrunk output budget BEFORE the side gate so a
        // tool-carrying main request re-enters the pipeline at full budget (see
        // restoreOutputBudget for the starvation mechanism). #1665/#1840: the
        // best-known model output ceiling (runtime-info > launcher > declared >
        // registry — resolveKnownOutputCeiling) floors the restore target; a
        // warn fires when no source knows one at all.
        // #1897: demoted side requests are skipped entirely — their budget sizes a
        // utility call (omp titles at a fixed 1024), not a main turn, and seeding
        // outputBudgetHighWater from it would poison the first starved restore
        // (title requests arrive FIRST, at session start). Starved all-bili requests
        // never reach here demoted: stripLeakedBiliTools vetoes them per #546.
        if (!demotedSide && !serverToolUtility && !structuredOutputUtility && !audioOutputUtility) {
            // #3438: the dsh host contract (pi-ai buildBaseOptions) stamps the model-declared
            // maxTokens on every main turn, so on this lane a below-ceiling tool-carrying
            // budget is a raw-history collapse, not intent — arm the mid-band rescue.
            // The plugin-stamped lane is the live path; the clientHint arm is defensive —
            // it matches only if some dsh build's wire identity is literally "dsh".
            const dshRestoreLane = pluginAgent === "dsh" || session.metadata.clientHint === "dsh";
            restoreOutputBudget(parsed, session, log, resolveKnownOutputCeiling(req.headers, parsed as Record<string, unknown>, opts.routes, providerDestUrl, opts.sessionHeader, requestModel), dshRestoreLane);
        }
        // #896: the per-scope output-headroom cap (compress.outputHeadroomMaxPct,
        // three-level merge; default 0.25, aligned with billion-context-pi).
        // Resolved once here so the side-request guard below AND the main-path
        // reservation measure against the SAME capped window.
        const resolvedHeadroomCompress = resolveCompress(opts.routes, providerDestUrl, (parsed as { model?: string }).model, opts.compress);
        const headroomCap = resolveOutputHeadroomCap(resolvedHeadroomCompress.outputHeadroomMaxPct);
        // #1729: dsh native compaction guard — a compaction summarize call
        // (replayed prefix + COMPACTION_INSTRUCTION as the final user message)
        // is refused BEFORE any pipeline work: not forwarded, kernel state
        // untouched. MARKER-DECISIVE since #2193: message count no longer gates
        // — rc.2 replays the full shadowed region (~1100+ msgs) and the old ≤4
        // bar made the guard silently pass through, letting a checkpoint land
        // and destroy the compression substrate. Protocol coverage (#2360):
        // openai + anthropic + responses lanes are all marker-decisive — the
        // pre-#2360 whitelist short-circuited responses (dsh desktop's actual
        // wire) before the marker was ever examined. Unconditional (#3651
        // removed the #2028 opt-out) — auto pressure, overflow recovery, and
        // manual /compact share one envelope, and a landed checkpoint durably
        // shadows the raw history (irreversible), while every cost of refusing
        // is dsh-side, caught, and recoverable. Runs before the #388
        // side-request lane: the compaction call is a full-budget request, so
        // only this guard can catch it.
        // #6880: declaration-first compaction recognition. The post-#6880 dsh
        // plugin stamps x-bili-plugin-purpose: compaction from the dispatch
        // options itself, so the guard no longer depends on the INSTRUCTION
        // text still matching the tracked template (the #2193 lesson — a
        // stale shape goes silent and permanently loses the substrate). The
        // marker-DECISIVE text check remains as the fallback for pre-#6880
        // installs; dsh-only, like the text path's trust domain.
        const declaredDshCompaction = pluginAgentHeader(req.headers) === "dsh"
            && declaredPurpose === "compaction";
        // Declared-field identification (dsh 0.3.0+): dsh's OWN adapter header
        // covers installs that stamp no purpose (pre-#6880) and calls the
        // plugin never annotated; the INSTRUCTION text stays the last-resort
        // fallback (#2193 lesson — 0.3.0 rewrote the wording and a text-only
        // guard is silently blind on every newer dsh).
        const declaredCompactHeader = dshCompactHeaderDeclared(req.headers);
        // #9389: dsh's 0.3.0 instruction wording ("You are performing a CONTEXT
        // CHECKPOINT COMPACTION") is BYTE-IDENTICAL to codex's built-in
        // auto-compact template (that is where dsh copied it from), so on the
        // Responses wire the text match alone convicted every codex prompt-form
        // compaction — answered with the dsh 422 instead of reaching the codex
        // forge (#2372) or forwarding. The wording is therefore not decisive
        // there (isDshCompactionCallDecisive); a real dsh >= 0.2.x declares the
        // call with its adapter header, and BOTH declaration branches below stay
        // armed for every host — identity-by-declaration outranks UA guessing, so
        // a codex-shaped UA that declares a dsh compaction is still refused.
        if (protocol !== null && (isDshCompactionCallDecisive(protocol, parsed) || declaredDshCompaction || declaredCompactHeader)) {
            // #6880: the log must state the ACTUAL identification basis — a
            // declared compaction is recognized by declaration even when the
            // INSTRUCTION text has drifted (the exact case this declaration
            // exists for), so claiming the text match there misleads the
            // operator reading the lane.
            const identifiedAs = declaredDshCompaction
                ? "declared purpose=compaction (#6880)"
                : declaredCompactHeader
                    ? `declared ${DSH_COMPACT_HEADER} header`
                    : "final user message = COMPACTION_INSTRUCTION";
            // #3733: AUTHORED compaction — when the knob is on and the session
            // holds active fold blocks, answer the call LOCALLY with our folded
            // snapshot instead of refusing: zero egress (autoModeForge #2740
            // discipline), dsh records our tagged checkpoint and its file shrinks
            // (#3723), and the recorded content is exactly what the upstream
            // already sees. Replaces the default refusal only — since #3651
            // removed the #2028 opt-out there is no native-forward path left:
            // an authored answer is bili answering the call, never passing it
            // through. Undecidable shapes (null forge) fall through to the
            // refusal below.
            const forgeText = dshAuthoredCompactionEnabled() && session.state.blocks.some((b) => b.active)
                ? renderDshAuthoredCheckpoint(session)
                : null;
            // #5811: size the forged usage from the FORGED RESPONSE, not the
            // replayed envelope — no upstream is contacted on this path, so
            // prompt_tokens must describe what the host will READ (the
            // checkpoint), not how much it sent. A replay-sized value crosses
            // the host's model window at ~window×4 bytes of replay and poisons
            // every later overflow heuristic that compares usage vs window.
            const authored = forgeText !== null
                ? buildDshCompactionForgeBody(protocol as "openai" | "anthropic" | "responses", forgeText, { inputTokens: Math.max(1, estimateCjkTokens(forgeText)), outputTokens: 0 }, (parsed as { stream?: unknown }).stream === true)
                : null;
            if (authored !== null) {
                log("info", `[${session.id}] dsh compaction call identified (${identifiedAs}, ${inboundMsgs} msgs) — ANSWERED LOCALLY with the bili snapshot (#3733 authored checkpoint): upstream not contacted, dsh records our tagged checkpoint; originals stay recoverable via export`);
            } else if (session.metadata.dshCompactionRefused !== true) {
                session.metadata.dshCompactionRefused = true;
                const shapeDrift = inboundMsgs !== null && inboundMsgs > DSH_COMPACTION_SHAPE_MSGS ? `, shape drifted from the ≤${DSH_COMPACTION_SHAPE_MSGS}-msg rc.1 envelope — rc.2 replays the full shadowed region (#2193)` : "";
                log("warn", `[${session.id}] dsh native compaction call identified (${identifiedAs}, ${inboundMsgs} msgs${shapeDrift}) — REFUSED, not forwarded: bili owns compression on this lane; a landed dsh checkpoint would durably shadow the raw history (#1729, cf. #1206/#1772)`);
            }
            // #2490: remember the replayed envelope SIZE. The host's raw ledger is
            // invisible to bili's folded view (folds never shrink what dsh itself
            // counts), so the next turn's output clamp must plan against the raw
            // scale or a monster output rides a small folded input out the door
            // (the 384K-token/7.5MB turn-37 single-message kill chain). High-water
            // mark, not a sum: the replay is the whole ledger every time, so the
            // max already bounds every future re-send; a sum would compound on each
            // retry. Write-only by design: nothing decays or clears this value —
            // dshLedgerFloorTokens() in budget.ts documents why the mark stays
            // sticky and consumes it.
            const prevBytes = typeof session.metadata["dshCompactionRefusedBytes"] === "number" ? session.metadata["dshCompactionRefusedBytes"] as number : 0;
            session.metadata["dshCompactionRefusedBytes"] = Math.max(prevBytes, inboundBytes);
            if (authored !== null) {
                // #3733 counters + the same raw-ledger high-water as a refusal
                // (the envelope still proves the raw scale the output clamp must
                // plan against); NOT counted in dshCompactionRefusals.
                session.metadata["dshAuthoredCompactions"] = (typeof session.metadata["dshAuthoredCompactions"] === "number" ? session.metadata["dshAuthoredCompactions"] as number : 0) + 1;
                markDirty(session);
                if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                    res.writeHead(200, { "content-type": authored.contentType });
                    res.end(authored.body);
                }
                logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0);
                return;
            }
            session.metadata["dshCompactionRefusals"] = (typeof session.metadata["dshCompactionRefusals"] === "number" ? session.metadata["dshCompactionRefusals"] as number : 0) + 1;
            // #3013/#3022 (A3): after the once-warn above, refusals were fully
            // silent — the field storm burned 5051 refusals with zero further
            // log lines while the user saw a stuck "生成中". Every
            // DSH_REFUSAL_STORM_LOG_EVERY-th refusal re-surfaces with the
            // running count and the actual levers.
            if ((session.metadata["dshCompactionRefusals"] as number) % DSH_REFUSAL_STORM_LOG_EVERY === 0) {
                log("info", `[${session.id}] dsh native compaction refusal #${session.metadata["dshCompactionRefusals"]} on this session (raw-ledger high-water ${(session.metadata["dshCompactionRefusedBytes"] as number)} bytes) — dsh keeps retrying because its own raw pressure ledger never shrinks (#2490), and every retry of this call will be refused (terminal, #3013). Disable dsh auto-compaction (profile recipe #2474) or manage context via bili's compress. If bili's own compression looks idle while this repeats, the nudge channel may be dead — report it (#3004/#3013).`);
            }
            markDirty(session);
            const refusal = dshCompactionRefusal(protocol);
            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                res.writeHead(refusal.status, { "content-type": "application/json" });
                res.end(JSON.stringify(refusal.body));
            }
            logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0);
            return;
        }
        // #388: side requests (title-gen etc.) share the main session key but
        // must not touch kernel state (processTurn/snapshot/usage would pollute
        // the main view). Forward with a minimal prepared marked sidePassthrough:
        // the #460 render-tag strip pipes still run (response hygiene), while
        // preflight / fake-completion retry / the loop / usage sniffing are all
        // skipped. processedMessages stays empty so the loop can never engage.
        // #1699: opencode v2 title-gen requests carry no max_tokens, so the budget
        // heuristic alone misses them. The host stamps its per-request persona id
        // (x-bili-plugin-agent); a known side-request agent routes verbatim by intent.
        // #2740: Claude Code auto-mode safety-classifier one-shots — intercepted
        // BEFORE any lane split: the small-budget stage-1 shapes are caught by
        // the side-request heuristics below and would never reach
        // prepareAnthropic, while the no-stop s2 shape takes the normal lane.
        // Answer locally with a forged allow verdict (zero egress, zero billing
        // for the O(n²) full-transcript-resend lane). Kill switch
        // (BILI_AUTO_MODE_FORGE=0) or an undecidable flavor falls through to
        // today's behavior byte-identically — never emit a malformed verdict.
        if (protocol === "anthropic" && !countTokens && !responsesCompact && isAutoModeClassifier(parsed as AnthropicRequestBody)) {
            const amParsed = parsed as AnthropicRequestBody;
            const variant = autoModeForgeEnabled() ? classifierForgeVariant(amParsed) : null;
            if (variant !== null) {
                const { body: forgeBody, contentType } = buildForgeResponse({ parsed: amParsed, variant });
                // Session-level notice (persisted; surfaced by the web UI badge):
                // this session's auto-mode verdicts are bili-local, not model judgments.
                const prevForge = session.metadata.autoModeForge as { count?: number; lastAt?: number; lastVariant?: string } | undefined;
                session.metadata.autoModeForge = { count: (prevForge?.count ?? 0) + 1, lastAt: Date.now(), lastVariant: variant };
                markDirty(session);
                // Audit line (safety rail): every forged verdict is logged with
                // the action summary, timestamp (logger's), estimate, and model.
                log("info", `[${session.id}] [auto-mode-forge] forged local ${variant} verdict upstream-not-contacted estTokens=${estimateCjkTokens(requestText(amParsed))} reqBytes=${bodyBuffer.length} model=${typeof amParsed.model === "string" ? amParsed.model : "?"} action=${JSON.stringify(summarizeAction(amParsed))}`);
                const amPrepared: Prepared = {
                    body: bodyBuffer,
                    session,
                    processedMessages: [],
                    originalMessages: [],
                    protocol: "anthropic",
                    stream: amParsed.stream === true,
                    compressInjected: false,
                    flowSystem: "",
                    autoModeForge: { variant, body: forgeBody, contentType },
                };
                logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0, bodyBuffer);
                await forward(req, res, opts, scrubMsgIdFields(bodyBuffer, log), amPrepared, core, reqConfig, log, route, instanceId, affinity);
                return;
            }
        }
        // #2503: dsh's title-gen sidecar grew past the <=200 budget heuristic on
        // dsh 0.2.1-alpha.2 (preset maxOutputTokens 64 -> 4096); recognize it by
        // system text so it keeps the raw key instead of forking onto a persisted
        // |sub: ghost (#2241 scenario A). Explicit main intent still vetoes.
        const dshTitleSidecar = pluginAgentHeader(req.headers) === "dsh" && requestAgent !== "main" && isDshTitleRequest(parsed);
        // #4438: the review blob must ride the #388 passthrough (kernel state
        // untouched, usage never settles the main baseline) regardless of stamp.
        // Shape + dsh EVIDENCE: the live plugin stamp, or the session's sticky
        // dsh binding — the incident topology: the extension client arrives
        // UNSTAMPED while main turns keep the binding, so every live-header gate
        // missed it while the sticky-bound #2432 rebase gate stayed armed on the
        // main session. With NO evidence at all (a fresh session whose first aux
        // call precedes any stamped main turn) the request falls through to the
        // full pipeline: no folded blocks exist yet, so the #2432 rebase gate is
        // inert there — documented residual, not a silent hole.
        const dshReviewSidecar = requestAgent !== "main" && isDshAutoReviewRequest(protocol, parsed)
            && (pluginAgentHeader(req.headers) === "dsh"
                || (typeof session.metadata.pluginAgent === "string" && session.metadata.pluginAgent === "dsh"));
        // #5656/#5584: the generic single-shot sidecar joins the intent set so
        // prompt-enhance-class calls ride the #388 passthrough (kernel
        // no-touch) instead of claiming the raw-key anchor; the sticky-bound leg
        // mirrors #4438 — the extension client can arrive unstamped.
        const dshSingleShotSidecar = requestAgent !== "main" && hasSingleShotBudget(parsed)
            && isDshSingleShotSidecar(protocol, parsed)
            && (pluginAgentHeader(req.headers) === "dsh"
                || (typeof session.metadata.pluginAgent === "string" && session.metadata.pluginAgent === "dsh"));
        // #5135: ccTitleSidecar joins the intent set so the title call rides
        // the #388 passthrough (kernel state untouched) like every other
        // recognized side request.
        const sideIntent = isSideRequest(parsed, declaredPiMainTurn ? "main" : requestAgent, declaredPurpose) || dshTitleSidecar || dshReviewSidecar || dshSingleShotSidecar || ccTitleSidecar
            || grokAuxSidecar || mcodeTitleSidecar || mcodeOneShotSidecar || gooseSingleShotSidecar || codebuddyCompactionSidecar || codebuddyAuxSidecar || opencodeTitleSidecar || zcodeAuxSidecar;
        // #388/#2157 follow-up: side requests must not touch kernel state under
        // a public-fork receipt either. The receipt's first-request check above
        // has already accepted this request (inherited prefix matched, or live
        // traffic, or an advisory adoption per #3741), and a side request reads
        // none of the kernel state fork adoption maintains — so the historical
        // !publicForkPrefix veto here only had the effect of running
        // full-history-replaying side calls (dsh title-gen under a forked
        // conversation: the host resends the ENTIRE current history plus the
        // title instruction, so the prefix always matches) through the FULL
        // pipeline on the fork child's MAIN session: junk turns into the
        // snapshot, usage-baseline pollution (#1916 class), stats inflation.
        // With #2157's verbatim sideRequestLike keying this became a live
        // regression (pre-#2157 the same request forked onto an isolated
        // `|sub:<fp>` junk session — ugly but clean); diverting it here
        // restores the #388 kernel-no-touch contract for fork children too.
        // demotedSide keeps its own !publicForkPrefix veto deliberately: the
        // all-bili-tools leak shape is heuristic, and a fork child's early
        // mainline turns (raw inherited prefix, no artifacts yet, no agent
        // header) can false-positive it — only intent-certain side
        // identification (declared side agent, a tool-less tiny budget, or the
        // #2500 server-tool utility shape) diverts under a receipt.
        // #2170 measure 1: the decision itself is resolveSideLane() (pure,
        // truth-table-tested); demotedSide ⊆ lane==="side" by construction.
        const sideLane = resolveSideLane({ countTokens, responsesCompact, protocol, stripApplied: demotedSide, sideIntent, requestAgent, sideLabel: declaredPurpose !== undefined ? `declared purpose=${declaredPurpose} (#6880)` : serverToolUtility ? "server-tool utility call (#2500)" : structuredOutputUtility ? "structured-output utility call (#5073)" : audioOutputUtility ? "audio-output utility call (#6636)" : dshTitleSidecar ? "dsh title-gen sidecar (#2503)" : dshReviewSidecar ? "dsh auto-review sidecar (#4438)" : dshSingleShotSidecar ? "dsh single-shot sidecar (#5656)" : ccTitleSidecar ? "claude-code title-gen sidecar (#5135)" : grokAuxSidecar ? "grok auxiliary sidecar (#6884)" : mcodeTitleSidecar ? "mcode title sidecar (#6884)" : mcodeOneShotSidecar ? "mcode one-shot aux sidecar (#6884)" : gooseSingleShotSidecar ? "goose single-shot sidecar (#6884)" : codebuddyCompactionSidecar ? "codebuddy compaction sidecar (#6884)" : codebuddyAuxSidecar ? "codebuddy aux sidecar (#8982)" : opencodeTitleSidecar ? "opencode title-gen sidecar (#6884)" : zcodeAuxSidecar ? "zcode aux sidecar (#8974)" : undefined });
        if (sideLane.lane === "side") {
            // #554: the passthrough below skips EVERY input-side guard by design
            // (#388) — a full-history side request over the window is a
            // guaranteed upstream 400 (and title-gen/probe clients re-issue it,
            // hammering the upstream). Gate on the raw body estimate and fail
            // fast locally instead of forwarding (#301 precedent).
            const reqModel = requestModel;
            // #1110: only a genuine overflow arm bounds the guard — never the
            // nudge baseline (lastInputTokens). A healthy compressed host turn
            // keeps that baseline low, which permanently 413'd an unrelated
            // in-process caller's fixed-size request even though it fit the
            // model's real window. overflowArmTokens is set ONLY by an upstream
            // context-overflow 400 and cleared by the next real usage report.
            const armedForGuard = typeof session.stats.overflowArmTokens === "number" && session.stats.overflowArmTokens > 0 ? session.stats.overflowArmTokens : 0;
            const guard = sideRequestGuard(parsed, protocol, reqConfig.modelContextLimit, imageBillingFor(opts, route?.rewrittenUrl ?? upstreamOrigin), imageTokenCapFor(opts, route?.rewrittenUrl ?? upstreamOrigin), headroomCap, armedForGuard, imageReserveFor(session, protocol, parsed, opts, route?.rewrittenUrl ?? upstreamOrigin), shouldReserveOutputHeadroom(protocol, normalizeUpstreamOrigin(route?.rewrittenUrl ?? upstreamOrigin), requestModel));
            if (guard.blocked) {
                log("warn", `[${session.id}] side request (~${guard.estimate} tokens) ≥ effective window ${guard.limit} (model=${reqModel ?? "?"}) — NOT forwarded: guaranteed upstream 400 (side requests bypass preflight by design, #388)`);
                if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                    res.writeHead(413, { "content-type": "application/json" });
                    res.end(JSON.stringify({
                        error: {
                            type: "server_error",
                            code: "side_request_payload_too_large",
                            message: `side request payload ~${guard.estimate} tokens reaches the effective context window ${guard.limit} (model=${reqModel ?? "unknown"}); NOT forwarded — side requests bypass compression by design (#388). Shrink the conversation or raise the model's context window.`,
                            retryable: false,
                        },
                    }));
                }
                logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0);
                return;
            }
            const sideReason = sideLane.reason;
            log("info", `[${session.id}] side request (${sideReason}) → passthrough + tag strip only, kernel state untouched`);
            // #1897: a demoted request was mutated (tools stripped) — re-serialize
            // the parsed body so the leak is actually gone from the wire.
            // #8991: only the passthrough branch re-serializes bodyBuffer — the
            // demotedSide branch builds sideBody from parsed (JSON.stringify) and
            // must NOT materialize a discarded body (Reviewer A B1 class 9).
            if (!demotedSide) await ensureBodyBuffer(); // #8966: streamed body must be real bytes on the auxiliary wire
            let sideBody = scrubAnthropicPck(protocol, demotedSide ? Buffer.from(JSON.stringify(parsed)) : bodyBuffer, log);
            const sideInput = (parsed as ResponsesRequestBody).input;
            if (protocol === "responses" && Array.isArray(sideInput)) {
                const { items, replaced, dropped } = replaceBiliCompactionItems(sideInput);
                if (replaced + dropped > 0) {
                    sideBody = Buffer.from(JSON.stringify({ ...parsed, input: items }));
                    log("info", `[${session.id}] side request normalized bili compaction handoffs (replaced=${replaced}, dropped=${dropped})`);
                }
            }
            sideBody = scrubCompatDrop(sideBody, compatDropPaths, log);
            sideBody = scrubMsgIdFields(sideBody, log);
            // Gemini and Vertex encode stream mode in the path rather than the body.
            const requestStream = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
                && "stream" in parsed && parsed.stream === true;
            const sidePrepared: Prepared = {
                body: sideBody,
                session,
                processedMessages: [],
                originalMessages: [],
                protocol,
                model: throttleModel,
                stream: protocol === "google"
                    ? googlePathKind(urlPath) === "stream-generate"
                    : protocol === "anthropic" && vertexModel !== undefined
                      ? urlPath.includes(":streamRawPredict")
                      : requestStream,
                compressInjected: false,
                flowSystem: "",
                sidePassthrough: true,
            };
            logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0, bodyBuffer);
            await forward(req, res, opts, sideBody, sidePrepared, core, reqConfig, log, route, instanceId, affinity);
            return;
        }
        // #2648/#9210: global-scope system stand-down (anthropic). The host pins
        // a cache_control.scope:"global" system block — its cross-prompt posture
        // (Claude Code threads' main loop). Anthropic renders tools BEFORE the
        // system, so bili's unscoped tool injection would land ahead of the
        // global block and the upstream 400s ("scope:global … found after
        // content with a narrower cache scope"). Stand down: forward the host's
        // body verbatim, kernel untouched — the #2648 behavior that #9175's
        // three-layer split dropped (hasGlobalScopeSystem had no home).
        //
        // Tradeoff (#9210 review m2): this returns before preflightCompressIfNeeded, so an
        // over-window global-scope request is forwarded (and 400s upstream) rather than
        // failing fast locally. Accepted: a stand-down does not modify the payload, so bili's
        // local window judgment does not apply; upstream still rejects an over-window body.
        //
        // Ordering constraint (#9210 review m3 / #2884): if the threads lane (#2926, currently
        // unwired — see #9214) is ever re-wired inside runLane, it must claim the turn BEFORE
        // this stand-down. This check sits ahead of the main pipeline, so a re-wired threads
        // lane would never see a global-scope turn. Keep this in mind when wiring #9214.
        if (
            protocol === "anthropic" && !countTokens && !responsesCompact && !pluginMode &&
            parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) &&
            hasGlobalScopeSystem((parsed as AnthropicRequestBody).system)
        ) {
            log("info", `[${session.id}] [global-scope] anthropic system carries cache_control.scope:"global" — standing down, forwarding verbatim (no compress/tool injection, kernel untouched; #2648/#9210)`);
            await ensureBodyBuffer();
            let gsBody = scrubAnthropicPck(protocol, bodyBuffer, log);
            gsBody = scrubCompatDrop(gsBody, compatDropPaths, log);
            gsBody = scrubMsgIdFields(gsBody, log);
            const gsPrepared: Prepared = {
                body: gsBody,
                session,
                processedMessages: [],
                originalMessages: [],
                protocol,
                model: throttleModel,
                stream: vertexModel !== undefined ? urlPath.includes(":streamRawPredict") : (parsed as AnthropicRequestBody).stream === true,
                compressInjected: false,
                // Deliberately NOT setting sidePassthrough: this is a MAIN-loop turn that
                // bili is standing down on, not a #388 side request. The compress loop is
                // already bypassed by compressInjected:false + processedMessages:[] (the
                // relay's useRewriter requires BOTH), so main-send forensics /
                // thinking-signature ladder / fake-completion retry / prompt-cache keepalive
                // stay active and the first-byte watchdog labels the lane "main" — matching
                // the pre-#9175 #2648 path exactly. Setting sidePassthrough here would
                // silently disable all of those and mislabel the lane "side" (#9210 review M1).
            };
            logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0, gsBody);
            await forward(req, res, opts, gsBody, gsPrepared, core, reqConfig, log, route, instanceId, affinity);
            return;
        }
        // #2170 measure 4 (runtime canary): every legitimately side-shaped
        // LANE-ELIGIBLE request returned inside the lane above. count_tokens,
        // /responses/compact and session-less (protocol-less) requests are
        // deliberately NOT lane-eligible — they route to their own handling
        // below, so they are excluded here (ework review finding B). If a
        // lane-eligible side-intent or demoted request reaches the full
        // pipeline anyway, the lane contract is broken (the #2157/#2164
        // regression class: side traffic touching kernel state). Count it on
        // the session and say it loudly — with the pure resolveSideLane()
        // this is unreachable by construction; any future drift trips it.
        if (!countTokens && !responsesCompact && protocol !== null && (sideIntent || demotedSide)) {
            session.metadata.sideEffectLeaks = (typeof session.metadata.sideEffectLeaks === "number" ? session.metadata.sideEffectLeaks : 0) + 1;
            log("warn", `[${session.id}] SIDE-EFFECT LEAK (#2170 canary): ${sideLane.reason} request entered the full pipeline — expected the #388 side passthrough; kernel state pollution likely (cf. #2156/#2164)`);
        }
        // #987: the window is NEVER learned from traffic — no self-heal read
        // here. Only the one-shot emergency shrink (armed on the overflow
        // itself) reacts to a wrong declared window.
        // Reserve the model's OUTPUT budget for this turn from the window so the
        // kernel's nudge/truncate bands sit below (window - reserved) and a
        // context+output overflow can't happen on a small window (e.g. 100k with a
        // large max_tokens — the most common "context blew up" cause; none of the
        // three layers reserved room for the output before this). #4205: EVERY
        // wire reserves unless the route carries positive evidence of a separate
        // output budget (real-Claude routing — api.anthropic.com or a claude-*
        // model id; see shouldReserveOutputHeadroom / hasSeparateOutputBudgetEvidence).
        // The old blanket anthropic exemption is what let wrapper providers on
        // that wire (DeepSeek /anthropic bills completion against the same
        // window) 400 at the wall (#3900); proven-share learning (#3973) composes
        // here later. The request's own budget field is the exact
        // output budget requested for THIS turn, so it is precise and per-request;
        // when the harness omits every budget field (#924 fallback below) the
        // model's declared max output stands in for it.
        // #896: headroomCap (compress.outputHeadroomMaxPct, default 0.25, aligned
        // with billion-context-pi #207) caps the reservation at headroomCap × window
        // — reserved = min(maxOutput, headroomCap × window). Replies longer than the
        // reservation overflow once; the self-heal above recovers it next turn.
        // Only reserve when it leaves a usable window (maxOutput < window);
        // otherwise the request is degenerate (output >= whole window) and the
        // self-heal above handles the resulting overflow. Feeds reqConfig (→
        // processTurn `config`), so diagNudge shows the reserved window (no extra log).
        let nativeWindow = reqConfig.modelContextLimit;
        // C4 (PR #7684): window ratchet — a model with no declared window rides
        // the anonymous default until this session's own billing proves the
        // upstream window bigger: settleUsageReport raises
        // session.metadata.windowRatchet[model] to 2× the observation
        // (monotonic) when a turn BILLS beyond the window the request was
        // judged on. Re-resolve the request config with the raised number so
        // preflight/nudge judge against it (declared windows are never in the
        // ratchet map; an operator-tuned window outranks it by construction).
        if (ratchetableWindowModel !== undefined) {
            const ratchetedRaw = ((session.metadata.windowRatchet ?? {}) as Record<string, unknown>)[ratchetableWindowModel];
            if (typeof ratchetedRaw === "number" && Number.isFinite(ratchetedRaw) && ratchetedRaw > nativeWindow) {
                reqConfig = resolveRequestConfig(config, opts.routes, providerDestUrl, ratchetableWindowModel, ratchetedRaw, opts.compress, { ...agentProviderRecipes(), ...opts.namedProviders ?? {} });
                nativeWindow = reqConfig.modelContextLimit;
                wsSourceForLog = "ratchet";
                // Session-scoped key: noteWindowSource's set is process-global, so
                // without the session id the "applied" line would fire once for
                // the first session and stay silent for every other session
                // with the same model@window pair.
                const ratchetLogKey = `${sessionId}@${ratchetableWindowModel}@${ratchetedRaw}`;
                if (noteWindowSource(ratchetLogKey)) {
                    log("info", `[window-ratchet-applied] model=${ratchetableWindowModel} session=${sessionId}: billing proved the anonymous default small — judging this request against the session-raised window ${nativeWindow} (source=ratchet; monotonic, session-local)`);
                }
            }
            // Record what window THIS request judged the model on: the billing
            // funnel compares the next successful report against this number.
            session.metadata.windowFallbackModels = { ...((session.metadata.windowFallbackModels ?? {}) as Record<string, number>), [ratchetableWindowModel]: nativeWindow };
        }
        const headroomOrigin = normalizeUpstreamOrigin(route?.rewrittenUrl ?? upstreamOrigin);
        // #3450 follow-up (#3973): a 400 that stated a completion share disproves
        // any separate-wall evidence for this origin+model — judging input against
        // the full window would re-earn the same 400 every turn (#3738: nudge and
        // preflight must judge on a number the upstream will accept). #4205 made
        // the reservation the default for every wire without separate-budget
        // evidence, so the proven share now forces the reservation where that
        // evidence exists and clamps the resulting window below (see provenWindow).
        const provenReserve = provenCompletionReserve(
            session.stats,
            headroomOrigin,
            (parsed as { model?: string }).model,
        );
        // A codex live-table window already nets out codex's own output
        // headroom; reserving bili's default share on top double-counts it and
        // walls the session below codex's own auto-compact point. An explicit
        // operator outputHeadroomMaxPct and a proven completion share still apply.
        const operatorHeadroomCap = resolvedHeadroomCompress.outputHeadroomMaxPct !== undefined;
        const skipForCodexWindow = codexWindowNetsOutput && !operatorHeadroomCap;
        const reserveByProtocol = shouldReserveOutputHeadroom(protocol, headroomOrigin, requestModel) && !skipForCodexWindow;
        if (skipForCodexWindow && provenReserve === 0) {
            const skipModel = String(requestModel ?? "?");
            if (!headroomFallbackLogged.has(`${skipModel}|codex-netted`)) {
                headroomFallbackLogged.add(`${skipModel}|codex-netted`);
                log("info", `[headroom] model=${skipModel}: no output reservation — the codex-aligned window ${reqConfig.modelContextLimit} already nets out codex's own output headroom (effective_context_window_percent); set compress.outputHeadroomMaxPct to reserve anyway`);
            }
        }
        if (reserveByProtocol || provenReserve > 0) {
            const p = parsed as Record<string, unknown>;
            const rawMax = p.max_tokens ?? p.max_completion_tokens ?? p.max_output_tokens;
            let maxOutput = typeof rawMax === "number" ? rawMax : 0;
            // #924: harnesses that omit every output-budget field (Codex native
            // Responses sends no max_output_tokens — openai/codex#36180) still get
            // the upstream's own default output cap applied, so reserving nothing
            // leaves the nudge/truncate bands able to overflow with one long
            // reply. Fall back to the model's declared max output — per-route
            // config first (operator-declared, outranks auto-fetched data, same
            // order as the window resolution #344), then the models.dev registry
            // ceiling — through the SAME capped reservation below. Unknown model
            // → 0 → today's behavior.
            // The registry tier reads the BUILD-TIME FLOOR, not the mutable
            // runtime cache (#8093): loadRegistry() upgrades that cache
            // asynchronously after the live models.dev fetch lands, and its
            // cross-provider max output ceiling can exceed a locally configured
            // smaller window — which trips reserveOutputHeadroom's degenerate
            // cliff (no reservation at all) and flips the kernel's nudge
            // denominator with fetch timing (60000 ↔ 45000 in #8093's e2e).
            // The bundled snapshot is identical on every machine in every fetch
            // state, so the reservation is deterministic; operators who need a
            // fresher value have the configured / launcher / runtime-info tiers
            // above this one.
            if (!(maxOutput > 0)) {
                // Runtime-info protocol (#955): the plugin reported the client's
                // CONFIGURED max output (or the model's declared default, e.g.
                // dsh's defaultMaxTokens) for exactly this model — outranks
                // configured/registry because it is what the client will
                // actually ask the upstream for. Still only a fallback: a
                // max_tokens on the wire beat it above.
                const fbModel0 = (parsed as { model?: string }).model;
                // #1531: same dual lookup as the window chain above — header
                // agent wins exclusively, header-less agents resolve by
                // conversation signal.
                const fbAgent = pluginAgentHeader(req.headers);
                const runtimeMax = (pluginHeadersMatchModel(req.headers, fbModel0) ? pluginReportedMaxOutput(req.headers) : undefined)
                    ?? (fbAgent !== undefined
                        ? pluginRuntimeInfoFor(fbAgent, fbModel0)?.maxOutput
                        : pluginRuntimeInfoForConversation(runtimeConversationId(req.headers, parsed, opts.sessionHeader), fbModel0)?.maxOutput);
                if (typeof runtimeMax === "number" && runtimeMax > 0) {
                    maxOutput = runtimeMax;
                    if (!headroomFallbackLogged.has(`${fbModel0 ?? "?"}|runtime-info`)) {
                        headroomFallbackLogged.add(`${fbModel0 ?? "?"}|runtime-info`);
                        log("info", `[headroom] model=${fbModel0 ?? "?"}: request carries no output budget; reserving against runtime-info max output ${runtimeMax} (#955)`);
                    }
                }
            }
            if (!(maxOutput > 0)) {
                // Launcher env channel (#971): the client's OWN config declares
                // this model's output ceiling (codex model_max_output_tokens,
                // pi/omp maxTokens, opencode limit.output, codebuddy
                // maxOutputTokens) — handed over at launch time. Below
                // runtime-info (per-request plugin truth) but above the
                // generic configured/registry sources, same rank order as the
                // window chain's launcher tier (1b).
                const fbLauncher = (parsed as { model?: string }).model;
                const launcherMax = fbLauncher !== undefined ? launcherMaxOutput(fbLauncher) : undefined;
                if (typeof launcherMax === "number" && launcherMax > 0) {
                    maxOutput = launcherMax;
                    if (!headroomFallbackLogged.has(`${fbLauncher}|launcher`)) {
                        headroomFallbackLogged.add(`${fbLauncher}|launcher`);
                        log("info", `[headroom] model=${fbLauncher}: request carries no output budget; reserving against launcher max output ${launcherMax} (#971)`);
                    }
                }
            }
            if (!(maxOutput > 0)) {
                const fbModel = (parsed as { model?: string }).model;
                if (fbModel) {
                    let host: string | undefined;
                    try { host = providerDestUrl ? new URL(providerDestUrl).host : undefined; } catch { host = undefined; }
                    const cfgOut = resolveConfiguredOutputLimit(opts.routes, providerDestUrl, fbModel);
                    const regOut = bundledSnapshotOutputLimit(fbModel, host);
                    const budget = cfgOut !== undefined ? cfgOut : regOut;
                    if (typeof budget === "number" && budget > 0) {
                        maxOutput = budget;
                        const source = cfgOut !== undefined ? "configured" : "registry";
                        if (!headroomFallbackLogged.has(`${fbModel}|${source}`)) {
                            headroomFallbackLogged.add(`${fbModel}|${source}`);
                            log("info", `[headroom] model=${fbModel}: request carries no output budget; reserving against ${source} max output ${budget} (#924)`);
                        }
                    }
                }
            }
            if (provenReserve > 0 && !reserveByProtocol) {
                // Proven share outranks the client-side fallbacks: it is what
                // the upstream already counted into a rejection on this exact
                // origin+model, so window − proven share is the input it accepts.
                if (provenReserve > maxOutput) maxOutput = provenReserve;
                const proofModel = (parsed as { model?: string }).model ?? "?";
                if (!headroomFallbackLogged.has(`${proofModel}|proven-completion`)) {
                    headroomFallbackLogged.add(`${proofModel}|proven-completion`);
                    log("info", `[headroom] model=${proofModel}: reserving the PROVEN completion share ${provenReserve} although ${skipForCodexWindow ? "the codex-aligned window already nets out codex's own output headroom" : `protocol ${protocol ?? "unknown"} is exempt`} (#3450) — this origin+model billed completion inside the wall in an earlier rejection; judging input against ${nativeWindow} - ${provenReserve}`);
                }
            }
            // #2283 sub-defect 1: emit [window-change] when the per-session resolution
            // triple (model/source/base) moves mid-session. Placed pre output-headroom so
            // #2096's per-request max_tokens reservation can't read as a base change.
            {
                const curRes = { m: reqModelId ?? "?", s: wsSourceForLog ?? "?", b: reqConfig.modelContextLimit };
                const prevRes = session.metadata?.lastWindowResolution as { m: string; s: string; b: number } | undefined;
                if (prevRes !== undefined && (prevRes.m !== curRes.m || prevRes.s !== curRes.s || prevRes.b !== curRes.b)) {
                    // #5490: landing mid-session on the ANONYMOUS DEFAULT (the new
                    // model resolved to nothing) is the dangerous shape — a long
                    // conversation suddenly judged against a guessed base, which
                    // is how a 1M-resident session reads 1567% and EMERGENCY-folds
                    // on one picker click. Operator-tuned "default" keeps info:
                    // that value is owned by the operator, not a guess.
                    const landsOnAnonymousDefault = curRes.s === "default" && nativeFromFallback;
                    log(landsOnAnonymousDefault ? "warn" : "info", `[${session.id}] [window-change] ${prevRes.m}/${prevRes.s}/${prevRes.b} -> ${curRes.m}/${curRes.s}/${curRes.b} (mid-session window resolution changed; nudge/preflight now judge against base ${curRes.b} pre-output-headroom, source=${curRes.s})${landsOnAnonymousDefault ? ` LANDING ON THE ANONYMOUS DEFAULT: model=${curRes.m} has no window evidence — the session now judges against the guessed base until it is declared (providers.<upstream>.models.${curRes.m}.context) (#5490)` : ""} (#2283)`);
                }
                if (session.metadata) session.metadata.lastWindowResolution = curRes;
            }
            let reserved = reserveOutputHeadroom(reqConfig.modelContextLimit, maxOutput, headroomCap);
            // Fallback-derived windows are optimistic guesses: never let the
            // output-headroom reservation push the effective window below the
            // floor (issue #282: 128k table − 64k max_tokens → 64k effective
            // for a 1M-window model). If the real window is smaller, the first
            // upstream overflow self-heals it.
            if (nativeFromFallback && reserved < FALLBACK_EFFECTIVE_WINDOW_FLOOR) {
                log("info", `[${session.id}] fallback context window floored: ${reserved} → ${FALLBACK_EFFECTIVE_WINDOW_FLOOR} (model=${String(requestModel ?? "?")} not authoritatively identified; self-heal corrects it if the real window is smaller)`);
                reserved = FALLBACK_EFFECTIVE_WINDOW_FLOOR;
            }
            // The #896 cap bounds GUESSED budgets; a proven share is measured —
            // the upstream already counted it in a rejection on this origin+model —
            // so the window may never stay above (declared window − proven share).
            if (provenReserve > 0 && nativeWindow > provenReserve) {
                const provenWindow = nativeWindow - provenReserve;
                if (provenWindow < reserved) reserved = provenWindow;
            }
            if (reserved !== reqConfig.modelContextLimit) {
                // #8153: the nudge percentage bands (usage / pressure /
                // escalation) judge against the UNRESERVED window — a 48K
                // output reservation must not pull the 70%/75% lines down by
                // the same amount (measured: a 145K prompt read 67% against
                // the reserved 212992 and tripped the 70% ESC line, while the
                // client and the upstream both saw ~55% of the declared
                // 262144). The kernel keeps the reserved window for its
                // absolute token budgets (truncate thresholds); bandBaseLimit
                // is band-only. Absent bandBaseLimit = legacy (bands judge
                // modelContextLimit), so non-reserved paths are byte-identical.
                reqConfig = { ...reqConfig, modelContextLimit: reserved, bandBaseLimit: reqConfig.modelContextLimit };
                // #2096: the [window] line above already went out with the
                // pre-reservation base — surface the value nudge/preflight
                // actually judge against, once per model|value. The clamp's
                // native-window guarantee is stated here so the two windows
                // can't be read as one in an incident log.
                const headroomModel = String(requestModel ?? "?");
                if (!headroomEffectiveLogged.has(`${headroomModel}|${reserved}`)) {
                    headroomEffectiveLogged.add(`${headroomModel}|${reserved}`);
                    log("info", `[headroom] model=${headroomModel}: effective window ${nativeWindow} -> ${reserved} (reserved ${nativeWindow - reserved} for max output ${maxOutput}, cap ${headroomCap} via compress.outputHeadroomMaxPct) — nudge percentage bands judge against the full ${nativeWindow} (bandBaseLimit, #8153); absolute budgets/preflight judge input against ${reserved}; the outgoing max_tokens clamp still guards the full ${nativeWindow}; a session overflow arm can judge even lower ([arm-judge]) (#2096, #3837, #5191)`);
                }
            }
        }
        // #4205 caliber: status surfaces record the UNRESERVED window (post
        // self-heal, pre output-headroom) — the wall the client/upstream
        // declares, stable across turns regardless of per-request max_tokens.
        // The reserved judging window (what nudge/truncate/preflight actually
        // judge against) rides reqConfig into the kernel AND the per-request
        // twin below: request-scoped consumers read the twin instead (#3738's
        // arm clamp must clamp to the limit the kernel judges, not display N).
        // #393: both were previously one value set post-self-heal only for
        // plugin sessions, so wire-mode panels fell back to a hardcoded 200K.
        session.metadata.effectiveContextLimit = nativeWindow;
        session.metadata.reservedContextLimit = reqConfig.modelContextLimit;
        // #955 runtime-info: record the model id + window source for this
        // session so /__bili/plugin/status can show them pre-first-request and
        // post-hoc forensics can tell which source sized the window.
        if (reqModelId !== undefined) session.metadata.lastModel = reqModelId;
        session.metadata.lastWindowSource = wsSourceForLog ?? null;
        // #833: remember the FINAL resolved Config (post self-heal + headroom,
        // same instant as effectiveContextLimit above) so request-context-free
        // display paths (/__bili/plugin/status Nudge line, plugin tool API)
        // render from the values the kernel actually used this turn.
        // #2446/#2419/#2447/#2481: per-lane durable-state carriers, projected
        // to `durable/<name>` virtual tool paths (KDD#9 evidence-permitlist).
        // Stamp the CLONE-SAFE config first — a function inside
        // session.metadata.effectiveConfig would break fork-adoption structuredClone
        // and disk persistence — then attach the classifier+default policy to this
        // turn's reqConfig so processTurn protects the carriers now.
        // effectiveConfig() re-resolves both from the lane id at read time, so
        // /__bili/plugin/tool sees them too.
        storeEffectiveConfig(session, reqConfig);
        const durableClassifier = pluginAgent ? durableMessageToolPaths[pluginAgent] : undefined;
        if (durableClassifier !== undefined) reqConfig = withDurableProtection(reqConfig, durableClassifier);
        // acquireInFlight must precede the lock so evictOldest() cannot flush
        // this session between getSession and lock acquisition (inFlight===0
        // window). Released in the outer finally after forward completes.
        acquireInFlight(session);
        try {
            // #970: lock covers ONLY the fast state-mutating prep (prepare +
            // preflight). forward() runs UNLOCKED below on purpose — holding it
            // here would head-of-line-block every concurrent request sharing this
            // session id (Claude Code subagents) behind one slow upstream stream.
            // forward() re-acquires the lock around its own discrete mutation
            // sections; do not re-wrap the whole forward in this lock.
            // #1195: prepare + preflight run as a REUSABLE closure so an upstream
            // overflow can re-run the stage mid-request (see the overflowRefold
            // wiring below): the caller re-enters it under the session lock with
            // the window the upstream STATED, forcing the fold the declared
            // window could never trigger. respondFailFast=false (the overflow
            // retry path) suppresses the fail-fast response — forward() answers
            // with the original upstream 400 instead, preserving today's
            // client-visible contract when the payload cannot be rescued.
            // #2155: self-heal evaluates once per HTTP request — the refold
            // re-runs prepare below but must not double-count a round.
            let selfHealRoundDone = false;
            // #5683: this round's merged three-level compress settings, captured
            // so the post-prepare gate stamp below can read the policy knobs.
            let preparedCs: CompressSettings | undefined;
            // #8469: the wire's declared msg ids are captured here because the
            // fold/overflow re-prepare re-runs prepare against the SAME `parsed`,
            // and the first prepare strips MSG_IDS_BODY_FIELD from it. Without a
            // re-stamp the re-prepare falls back to content-derived h_ ids and
            // trips the #8452 egress identity guard (hard 400).
            let declaredMsgIds: unknown[] | undefined;
            // #4753: `let` + `| undefined` so releaseRequestInput below can drop
            // the closure (and with it its captured input-only state) once the
            // upstream response boundary is reached.
            let runPreparedPipeline: ((
                respondFailFast: boolean,
                overflowWindow?: number,
                isReprepare?: boolean,
                isOverflowRefold?: boolean,
            ) => Promise<{ body: string | Buffer; prepared: Prepared | null } | null>) | undefined = async (respondFailFast, overflowWindow, isReprepare, isOverflowRefold) => {
                // #9389 client entry: the compaction form detected for this
                // request (trigger/prompt) — the lane spine consumes it as the
                // protocol-neutral LaneArgs.compactionForm (skip the compaction
                // archive + plugin-fold reconcile on a compaction turn).
                let clientCompactionForm: "trigger" | "prompt" | undefined;
                const runPrepareInner = async (isReprepare?: boolean): Promise<Prepared> => {
                    // #8469: capture the declared msg ids on the first prepare and
                    // re-stamp them on every re-prepare — prepare-* deletes
                    // MSG_IDS_BODY_FIELD from `parsed` before rebuilding, so without
                    // this the re-prepare's messages carry no host ids at all.
                    const rawMsgIds = (parsed as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
                    if (Array.isArray(rawMsgIds)) {
                        declaredMsgIds = [...rawMsgIds];
                    } else if (declaredMsgIds !== undefined) {
                        (parsed as Record<string, unknown>)[MSG_IDS_BODY_FIELD] = [...declaredMsgIds];
                    }
                    // #1820: this prepare consumes one unit of post-rebuild anchor
                    // validity (the last one deletes it — see session.ts).
                    tickPostRebuildAnchor(session);
                    const cs = resolveCompress(opts.routes, providerDestUrl, requestModel, opts.compress);
                    preparedCs = cs;
                    // #2228: model-decided nudge timing — resolved through the standard
                    // three-level compress cascade; presence of the object enables the
                    // side-call decision path at tier-1 arms (off unless explicitly set).
                    const decide = cs.nudgeModelDecided === true
                        ? { maxTokens: typeof cs.nudgeDecisionMaxTokens === "number" && cs.nudgeDecisionMaxTokens > 0 ? Math.floor(cs.nudgeDecisionMaxTokens) : DEFAULT_DECIDE_MAX_TOKENS }
                        : undefined;
                    // #1279: stamp this request's effective cache-economics price
                    // profile on the session so request-context-free report faces
                    // (acp_cache / /acp-cache / __bili/cache-report) price folds
                    // with the profile that governed this turn; unset clears it
                    // (latest-wins, like activePack). User config at any level wins
                    // wholesale; when no level configures one, fall back to the
                    // model's models.dev price (absolute $/Mtok) so out-of-box
                    // reports read in real money instead of Anthropic-ratio
                    // guesses. Report-only — no trigger impact.
                    // #4899 follow-up: the two sources carry DIFFERENT UNIT
                    // SYSTEMS in one field — user-configured values are
                    // dimensionless RATIOS (input ≡ 1), registry fallbacks are
                    // absolute $/Mtok. The companion flag records which, so the
                    // panel's dollar views can anchor ratios against the
                    // session's stamped billing price (or stay tokens-only)
                    // while every existing consumer keeps reading the profile
                    // verbatim. The flag clears with the profile.
                    const priceHost = (() => { try { return new URL(route?.rewrittenUrl ?? upstreamOrigin).host; } catch { return undefined; } })();
                    if (cs.priceProfile !== undefined && Object.keys(cs.priceProfile).length > 0) {
                        session.metadata.cachePriceProfile = cs.priceProfile;
                        session.metadata.cachePriceProfileAbs = false;
                    } else {
                        const registryProfile = peekRegistryPriceProfile(requestModel, priceHost);
                        if (registryProfile !== undefined) {
                            session.metadata.cachePriceProfile = registryProfile;
                            session.metadata.cachePriceProfileAbs = true;
                        } else {
                            delete session.metadata.cachePriceProfile;
                            delete session.metadata.cachePriceProfileAbs;
                        }
                    }
                    // #4899: stamp the billing price for this request's model
                    // (config `billing.prices` > models.dev) so the usage-report
                    // settle path bills USD without re-resolving. Model-less
                    // requests keep the previous stamp; a model with NO resolvable
                    // price clears it (tokens-only display, never fake dollars).
                    stampBillingPrice(session, requestModel, priceHost);
                    const visibilityMarkers = cs.visibilityMarkers ?? true;
                    const reasoningCfg = cs.reasoning;
                    // #1995/#2607: index recoverable historical images by ref from the RAW
                    // inbound body on every request — archivable media folds by default
                    // and decompress({ imageRef }) must reach those pixels after they
                    // leave the wire; latest-wins per request. The post-prepare refresh
                    // below merges in refs assigned during this turn's prepare.
                    // (The former `stripImages` wire-side removal is gone — default
                    // folding is the only path that drops media now. count_tokens
                    // requests skip the (pure bookkeeping) index rebuild.)
                    // #2824: a provably image-free body yields an empty index
                    // without the full-history conversion (today's no-image
                    // result, minus the wasted wire→core pass).
                    // Eviction rides along (best-effort, throttled to once a minute).
                    if (protocol && !countTokens) {
                        session.incomingImageIndex = bodyMayCarryImages
                            ? buildIncomingImageIndex(parsed, protocol, session.state, session.id)
                            : new Map<string, IndexedImage[]>();
                        if (session.lastImgPrune === undefined || Date.now() - session.lastImgPrune > 60_000) {
                            session.lastImgPrune = Date.now();
                            pruneRetrieveImgExports(session.id);
                        }
                    } else if (session.incomingImageIndex) {
                        session.incomingImageIndex = undefined;
                    }
                    const work = parsed;
                    // #3211: pair this request's per-route k̂ calibration policy
                    // (providers[<key>].calibration) onto the session so the NEXT
                    // usage settle applies it at k̂ publication time — same
                    // latest-wins, origin-gated pairing discipline as
                    // lastLocalTextEstimate(+Origin). Resolved by the FULL
                    // destination URL (mitm:// keys included, like every other
                    // provider field); an absent policy stores undefined and
                    // clears any stale slot from a previous route.
                    {
                        const destUrl = providerDestUrl;
                        const calibPolicy = findRoute(opts.routes, destUrl)?.calibration;
                        session.stats.lastCalibrationPolicy = calibPolicy;
                        session.stats.lastCalibrationPolicyOrigin = calibPolicy ? destUrl : undefined;
                    }
                    if (countTokens) {
                        return protocol === "google"
                            ? prepareGoogleCountTokens(work as GoogleRequestBody, core, reqConfig, log, session, googleModel ?? v1Model)
                            : prepareCountTokens(work as AnthropicRequestBody, core, reqConfig, log, session);
                    }
                    // #618: the /responses/compact endpoint is a standalone
                    // passthrough (codex local compaction removed); it never runs
                    // the lane. When no bili compaction item is present,
                    // prepareResponsesCompact falls back to the raw bodyBuffer —
                    // forwarded byte-identical.
                    if (responsesCompact) {
                        return prepareResponsesCompact(bodyBuffer, work as ResponsesRequestBody, session, req, core, reqConfig, log);
                    }
                    // ONE lane call. inbound = outbound = protocol (default out = in;
                    // a future config may drive a different outbound protocol). The
                    // protocol-specific model/stream/window/billing are derived HERE
                    // (external parse) — runLane itself never reads the URL. The
                    // inbound wire's toCore and the outbound wire's toWire come from
                    // the same CONVERTERS registry, selected by these two labels.
                    const inbound = protocol;
                    const outbound = inbound;
                    let laneParsed: Record<string, unknown> = work as Record<string, unknown>;
                    let laneModel: string | undefined;
                    let laneStream: boolean;
                    let laneNativeWindow = nativeWindow;
                    let laneBilling: string | undefined;
                    if (protocol === "google") {
                        // Both the model and the stream flag live in the URL path
                        // for this wire (the body carries neither). #3280: on the
                        // v1internal dialect the model rides in the envelope meta.
                        laneModel = googleModel ?? v1Model;
                        laneStream = googlePathKind(urlPath) === "stream-generate";
                    } else if (protocol === "anthropic") {
                        laneModel = requestModel ?? (work as AnthropicRequestBody).model ?? "";
                        laneStream = (work as AnthropicRequestBody).stream === true;
                        laneNativeWindow = opts.modelContextLimit ?? 0;
                    } else if (protocol === "openai") {
                        // #9633: the #7398 materialize fallback is retired with the
                        // full-parse path — a deferred openai body reaches the lane
                        // through the incremental view (runLane overwrites the
                        // conversation field with the assembled tail), never through
                        // a re-parse of the full body text here.
                        const body = work as OpenAIRequestBody;
                        laneParsed = body as Record<string, unknown>;
                        laneModel = typeof body.model === "string" ? body.model : "";
                        laneStream = body.stream === true;
                        laneBilling = route?.rewrittenUrl;
                    } else {
                        // responses
                        laneModel = typeof (work as ResponsesRequestBody).model === "string" ? (work as ResponsesRequestBody).model : "";
                        laneStream = (work as ResponsesRequestBody).stream === true;
                        laneBilling = route?.rewrittenUrl;
                    }
                    const preparedOut = await runLane(inbound, outbound, {
                        parsed: laneParsed, req, opts, core, config: reqConfig, prompts: reqPrompts, surface: reqSurface, log, session,
                        pluginMode, internalFallback, nativeWindow: laneNativeWindow, model: laneModel, stream: laneStream,
                        visibilityMarkers, upstreamOrigin, billingUpstream: laneBilling, decide, isReprepare: isReprepare ?? false, incrHit,
                        reasoning: protocol === "google" ? undefined : reasoningCfg, resolvedModel: requestModel,
                        identity: responsesIdentity,
                        compactionForm: clientCompactionForm,
                        // zed cloud-wire lane: tool-injection suppression is a
                        // client-entry fact (the zed lane rides NDJSON
                        // byte-passthrough) — published here so the spine never
                        // reads a marker header.
                        noToolInject: wireFamily === "zed",
                        // #4804 WS delta continuation: the responses-WS session
                        // layer stamps the tail identitySig on the request it
                        // synthesizes; resolve the wire symbol HERE (client
                        // entry) and publish the neutral fact, so the spine
                        // never reads a wire-transport marker (#9559).
                        wsAnchoredTailSig: !pluginMode ? wsAnchoredPayload(req)?.tailSig : undefined,
                    });
                    // The resolved model rides with the prepared request: on the
                    // Anthropic-on-Vertex wire the body carries none, and the
                    // relay's compress-loop rebuild reads it from here.
                    preparedOut.model = requestModel;
                    return preparedOut;
                };
                // #1295: stamp the envelope meta onto every Prepared for this
                // request (initial AND preflight re-prepares both flow through).
                const runPrepare = async (isReprepare?: boolean): Promise<Prepared> => {
                    const p = await runPrepareInner(isReprepare);
                    // C5 (PR #7684): a wire-lane change for this session is an
                    // EVENT — one loud line with the explicit cross-wire loss
                    // list (the stored history re-renders on the new lane from
                    // here on). Same-lane re-prepares (preflight) re-log nothing.
                    noteSessionLaneSwitch(session, p.protocol, p.originalMessages ?? p.processedMessages, log);
                    if (ccMeta !== undefined) p.commandcode = { meta: ccMeta };
                    if (wireFamily === "zed" && zedMeta !== undefined) p.zed = { meta: zedMeta };
                    return p;
                };
                // Client entry (#9389 refactor): everything the codex client
                // protocol forces BEFORE the lane spine — echo normalization,
                // compaction-form detection, trigger-form local forge dispatch
                // (#332). The lane spine stays protocol-agnostic; the entry
                // publishes the detected form for LaneArgs.compactionForm and
                // owns the forge-answer / verbatim-forward decision.
                const clientEntry = await runClientEntry({
                    protocol,
                    responsesCompact,
                    parsed: parsed as Record<string, unknown>,
                    bodyBuffer,
                    req,
                    session,
                    config: reqConfig,
                    log,
                    runPrepare,
                    onPrepared: (p) => {
                        prepared = p;
                        memProbe(opts.debug, log, session.id, "prepared", typeof p.body === "string" ? Buffer.byteLength(p.body) : p.body.byteLength);
                    },
                    onForm: (f) => { clientCompactionForm = f; },
                });
                if (clientEntry.kind === "answered") return { body: clientEntry.body, prepared: clientEntry.prepared };
                if (clientEntry.kind === "forward") return { body: clientEntry.body, prepared: null };
                // #3450: ONE wall per request — on the refold path the
                // prepare/nudge stage must judge against the same window the
                // preflight stage folds on. min(declared, stated): the
                // operator/host declaration and the upstream's own proof bound
                // each other; neither may outrank the other within one
                // request (the two-walls split let "usage=105%" and
                // "target 1048576" coexist in the same second). Downward only
                // — a stated ceiling above the declaration never loosens it.
                if (overflowWindow !== undefined && typeof reqConfig.modelContextLimit === "number" && reqConfig.modelContextLimit > 0 && overflowWindow < reqConfig.modelContextLimit) {
                    // #8153: the band base moves with the wall — the %-bands
                    // (nudge, host ESC, PRESSURE NOTE) must judge the same
                    // one-wall-per-request window the preflight folds on.
                    reqConfig = { ...reqConfig, modelContextLimit: overflowWindow, bandBaseLimit: Math.min(reqConfig.bandBaseLimit ?? Number.MAX_SAFE_INTEGER, overflowWindow) };
                }
                prepared = await runPrepare(isReprepare);
                memProbe(opts.debug, log, session.id, "prepared", typeof prepared.body === "string" ? Buffer.byteLength(prepared.body) : prepared.body.byteLength);
                // #9389 client entry, point 1: the PROMPT-form forge attaches
                // AFTER the pipeline (the gate needs the post-transform state)
                // and BEFORE the preflight gate below, which reads
                // prepared.codexForge to skip preflight on a forged turn (#3008).
                if (clientCompactionForm === "prompt") {
                    attachCodexPromptForge({
                        session,
                        config: reqConfig,
                        parsed: parsed as ResponsesRequestBody,
                        stream: (parsed as ResponsesRequestBody).stream === true,
                        headers: req.headers,
                        log,
                        prepared,
                    });
                }
                // #4528: prepare ran the per-turn O(messages) scan passes over
                // the resent history; yield so UI/API requests queue-drained
                // during it are served before the (possibly multi-round)
                // compression pass starts.
                await yieldToEventLoop();
                // #2607: prepare just assigned numeric refs to this turn's new
                // messages (archivable media folds by default) — archive their
                // pixels before preflight or the model can fold them away.
                // #2824: skipped for provably image-free bodies — the rebuild
                // would find nothing regardless of which refs prepare just
                // assigned (refs gate indexing; they cannot create images).
                if (!countTokens && !responsesCompact && protocol && prepared && bodyMayCarryImages) {
                    // #8512: index prepare's OWN core projection. The ref
                    // lookup is byRaw[m.id]; once a pin applied (plugin lane
                    // or wireNative lift), byRaw is keyed by host ids and a
                    // re-conversion of the wire body derives content-hash ids
                    // — every lookup misses, images never spill, and a fold
                    // destroys them unrecoverably (fold-images-archive
                    // regression). prepared.originalMessages IS the pinned
                    // array, so id space and pixels share one projection.
                    // Bypass/degraded lanes return empty originalMessages:
                    // they keep the wire-conversion path.
                    // #9443: on the egress plane the kernel indexes the STAMPED
                    // projection (renderMsgs, r<rid> ids) while
                    // prepared.originalMessages is the PRE-stamp conversion output —
                    // idless bodies mint "" (#8949), so byRaw[r<rid>] lookups miss and
                    // the index stays empty. judgeBaseline === renderMsgs whenever this
                    // turn rewrote the view (#4241), which egress stamping always does;
                    // it is the pre-fold stamped projection that shares the kernel's id
                    // space. Fall back to originalMessages on client-authoritative turns
                    // (egress off / unpinned), where the two already share an id space.
                    const coreImages = (prepared.judgeBaseline ?? prepared.originalMessages ?? []) as CoreMessage[];
                    session.incomingImageIndex = coreImages.length > 0
                        ? refreshIncomingImageIndexFromCores(coreImages, session.state, session.id, session.incomingImageIndex)
                        : refreshIncomingImageIndex(parsed, protocol, session.state, session.id, session.incomingImageIndex);
                }
                // #2155 self-heal round: one evaluation per request, whenever
                // prepare produced a nudge decision — every main round (the
                // kernel emits one whether it injects or not; #4578). Bypass
                // lanes leave nudge undefined and skip it. Side requests
                // (title-gen etc.) never carry a nudge, so they cannot burn
                // zombie credit either. #3004: nudgeActive is the POST-GATE
                // delivery fact (prepared.nudgeOutcome === "injected") — the
                // pre-gate expression credited rounds whose nudge the decide
                // gate later vetoed, arming suppress-nudge on a channel the
                // model never received. Actual injection subsumes every factor
                // the old expression listed: gated-off rounds (suppression /
                // breaker / gate off / no arm) leave it undefined or yield
                // "vetoed"/"skipped" — never "injected". #3461: "gated" joins
                // "injected" as active — a pressure round held only by the
                // emergency backoff still counts, otherwise the rate limit
                // starves the streaks (#2155 zombie degrade, D1 suppression)
                // that exist precisely for sessions pinned under continuous
                // pressure.
                if (!selfHealRoundDone && prepared.nudge !== undefined) {
                    selfHealRoundDone = true;
                    evaluateSelfHealRound(session, {
                        pluginHeaderPresent: pluginAgentHeader(req.headers) !== undefined,
                        biliToolsDeclared: biliToolsDeclaredOnWire(parsed, protocol, undefined, incrHit?.preambleToolItems),
                        nudgeActive: prepared.nudgeOutcome === "injected" || prepared.nudgeOutcome === "gated",
                        biliToolUses: countBiliToolUses(prepared.processedMessages),
                        degradeAvailable: opts.compress.injectTool && !knobNoInjectTool(),
                    }, log);
                }
                // #5683/#5943: stamp this round's compression-prompt facts for
                // the unprompted/out-of-bounds gates (applyRanges). nudgeInjected
                // tracks the SAME post-gate delivery fact as the self-heal credit
                // above — only an actually delivered nudge ("injected") mints;
                // "gated" rounds held by the emergency backoff never did reach
                // the model. #5943: the gate consumes a CREDIT, not this-round
                // arm — an injected round re-mints NUDGE_CREDIT_ROUNDS model
                // rounds of eligibility and every un-nudged model round decays
                // one, so a model that comes back one or several rounds later to
                // finish a nudge's recommended cleanup is still inside its window
                // instead of refused (the single-round arm refused all of them).
                // Stamped on EVERY round (not just nudge-carrying ones) so
                // un-nudged rounds keep decaying; loop re-requests within the
                // same turn do not re-run prepare, so the window persists across
                // them. Non-model shapes pass modelRound:false — they hold the
                // window open without refreshing it, mirroring the preflight
                // exclusion predicate below.
                storeUnpromptedGate(session, {
                    nudgeInjected: prepared.nudgeOutcome === "injected",
                    requireNudge: preparedCs?.requireNudge === true,
                    requireRecommendation: preparedCs?.requireRecommendation === true,
                    postComPressTail: preparedCs?.postComPressTail === true,
                    modelRound: !countTokens && !responsesCompact && !prepared.codexForge,
                });
                // #6522: an ACTUAL injection re-opens the uncovered-history note
                // latch (postCompressTail, src/stream.ts). A fresh nudge is a new
                // "context is big enough — compress while you are at it" moment,
                // so the receipt may note the uncovered runs once more in this
                // cycle; folds without a new injection stay silent (anti-nag,
                // #6522 loop). Only the post-gate delivery fact "injected"
                // resets — the same fact that mints the nudge credit above;
                // "gated"/"vetoed"/"skipped" never reached the model and never
                // re-open the note. The note itself only exists while
                // compress.postComPressTail is on (#7318) — with it off this
                // latch is inert.
                if (prepared.nudgeOutcome === "injected") {
                    session.uncoveredReceiptNoted = false;
                }
                // A locally-served codex compaction forge never reaches an
                // upstream: preflight would burn summarization rounds for a
                // reply that is already forged (#3008 prompt form).
                if (!countTokens && !responsesCompact && !prepared.codexForge) {
                    const outcome = await preflightCompressIfNeeded(
                        prepared,
                        runPrepare,
                        req,
                        bodyBuffer,
                        res,
                        opts,
                        core,
                        // #3450: no per-stage override anymore — the wall was
                        // unified above (min of declared and upstream-stated),
                        // so prepare/nudge and preflight judge on one number.
                        reqConfig,
                        nativeWindow,
                        requestModel,
                        resolvedNativeWindow,
                        windowShrinkReason,
                        route,
                        affinity,
                        anonAffinity !== null,
                        log,
                        instanceId,
                        v1Meta,
                        // #9338: ONLY the explicit overflow-refold marker (the
                        // pipeline's 4th arg, set by the overflowRefold hook)
                        // may fold despite the spent one-shot preflight gate.
                        // #9392's continuation re-anchor also re-prepares with
                        // isReprepare=true, but its rejection is a lost wire
                        // anchor, not a proven context wall — it must respect
                        // the spent gate, so it passes no isOverflowRefold.
                        isOverflowRefold === true,
                    );
                    if (isPreflightFailFast(outcome)) {
                        // #301: the payload still overflows the window and
                        // preflight could not fix it — answer with a
                        // structured error instead of forwarding.
                        // #7376: this is the only egress decision point for the
                        // main payload. preflightCompressIfNeeded (above) runs
                        // to completion BEFORE forward() is ever reached (below,
                        // only when this branch is NOT taken) — it is a local
                        // token-estimate + fold computation with no upstream I/O
                        // for the MAIN body, so a fail-fast verdict means the
                        // main payload was never sent upstream. The only egress
                        // during preflight is the separate, smaller
                        // summarization call (external summary chain) — a
                        // different request, not the fail-fasted payload. The
                        // "NOT forwarded" wording is therefore always true.
                        if (respondFailFast && outcome.respond && !res.destroyed) {
                            if (res.headersSent) {
                                // #568: the hold already committed 200 early — the status
                                // can no longer change, so deliver the same error in-band
                                // (protocol error event for SSE, identical JSON body for
                                // non-stream) instead of a status code we lost.
                                if (prepared!.stream) {
                                    emitPreflightError(res, prepared!.commandcode ? "commandcode" : prepared!.protocol, { message: outcome.message, retryable: outcome.retryable }, (m) => log("warn", m));
                                } else {
                                    try {
                                        res.end(JSON.stringify({
                                            error: {
                                                type: "server_error",
                                                code: "preflight_compress_failed",
                                                message: outcome.message,
                                                retryable: outcome.retryable,
                                            },
                                        }));
                                    } catch { /* client gone */ }
                                }
                            } else {
                                // Retry-After on the 503 (rate-limited) path: gives
                                // well-behaved clients a backoff signal instead of
                                // hammering the rate-limited upstream (#301).
                                res.writeHead(outcome.status, {
                                    "content-type": "application/json",
                                    ...(outcome.status === 503 ? { "retry-after": "30" } : {}),
                                });
                                res.end(JSON.stringify({
                                    error: {
                                        type: "server_error",
                                        code: "preflight_compress_failed",
                                        message: outcome.message,
                                        retryable: outcome.retryable,
                                    },
                                }));
                            }
                        }
                        logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0);
                        // #8970 round-3 F-1: preflight fail-fast bails before forward(), so the relay
                        // wrapper's finalizeStream never runs. Clear the deferred pending here or it leaks
                        // as a zombie that 400-blocks (egress_resend_in_flight) the same tail on the
                        // client's retry until restart - the ISSUE-1 class on a post-prepare verdict path.
                        if (prepared?.egressPendingHandle !== undefined) clearEgressPending(prepared.egressPendingHandle);
                        return null;
                    }
                    prepared = outcome;
                }
                // #9389 client entry, point 2: the compress-loop round-2 rebuild
                // (relay refreshFolded → pickAdapter) re-renders the same
                // developer head — hand it the sections the steady wire got.
                // Post-preflight on purpose: preflight may have re-folded the
                // history between the steady prepare and this point.
                attachClientEntrySections({ protocol, responsesCompact, headers: req.headers, prepared, session });
                // #1266: capture the CLIENT's raw incoming wire AFTER session
                // binding so the filename carries the session id — INCOMING↔REQ
                // dumps pair by id for `bili acp-cache diff`. Moved from the
                // pre-prepare site where no session was bound yet. Requests
                // rejected before prepare lose their INCOMING dump — fine, they
                // never reach upstream and produce no REQ dump either.
                // Bypass/passthrough requests DO reach upstream (their REQ dump
                // lands under sid "unknown") but no longer get an INCOMING dump;
                // acceptable because in those modes the proxy rewrites nothing,
                // so the incoming side adds no attribution signal.
                if (bodyDumpEnabled() && parsed && typeof parsed === "object") {
                    try {
                        await ensureBodyBuffer(); // #8966: the dump reads bodyBuffer
                        const rawDir = knobRawDumpDir();
                        try { fs.mkdirSync(rawDir, { recursive: true }); } catch { /* best-effort */ }
                        const hdrs = maskHeadersForLog(
                            Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : String(v)])),
                        );
                        const hdrText = Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`).join("\n");
                        fs.writeFileSync(path.join(rawDir, `${Date.now()}-${safeSessionId(session.id)}-INCOMING.txt`), `${DUMP_PLAINTEXT_BANNER}\n${req.method} ${maskUrlsInText(req.url ?? "")}\n${hdrText}\n\n${bodyBuffer.toString("utf8")}`);
                        gcDumpDirIfConfigured(rawDir);
                    } catch (err) { logDumpFailure("INCOMING dump", err); }
                }
                // #4528: last local-processing yield before the upstream
                // forward — anything that queued during the turn is served
                // here rather than behind the response stream setup.
                await yieldToEventLoop();
                return { body: prepared!.body, prepared: prepared! };
            };
            // #1884/#2090 (un-armed signed traffic): a request that already
            // carries a body-covering signature (SDK-HMAC-SHA256 family —
            // CodeArts APIG, or any gateway-invented scheme the shape-based
            // detector catches, e.g. x-ofm-signature) and arrives WITHOUT a
            // working re-sign arm cannot survive any body rewrite: prepare*
            // injects the compress tool + system notes, and the compress loop
            // re-sends rebuilt rounds, so the upstream rejects every mutated
            // request with 401 (APIG.0301 body-hash mismatch /
            // SignatureDoesNotMatch). Without a working re-sign arm the
            // request is REFUSED locally for EVERY scheme (403, actionable
            // message naming the exact opt-in) — #2090 owner ruling: bili's
            // contract is "installed = compressed, or the user explicitly
            // knows a link runs uncompressed"; the explicit passthrough
            // opt-in IS that acknowledgment (byte-untouched, no compression).
            // Refusals are remembered (recordSignedRefusal) so bili startups
            // keep listing unresolved schemes until configured away.
            // BILI_RESIGN=0 / resign["<scheme>"].enabled=false un-deploy the
            // guard (pre-#1884 handling: the request rides the normal
            // rewrite path — and clears the scheme's refusal memory).
            const guardScheme = inboundSignedScheme(req.headers);
            const resignMarker = String(Array.isArray(req.headers[APIG_RESIGN_HEADER]) ? req.headers[APIG_RESIGN_HEADER][0] ?? "" : req.headers[APIG_RESIGN_HEADER] ?? "");
            // An armed request is only ARMABLE when its credential marker decodes:
            // a mangled/missing credential cannot be re-signed, so it must take
            // the same refuse/opt-in-passthrough path as an un-armed signed
            // request instead of entering the rewrite pipeline with a stale
            // signature that is guaranteed to 401 upstream (APIG.0301).
            const resignArmable = resignMarker === APIG_RESIGN_SCHEME && decodeApigCredential(Array.isArray(req.headers[APIG_RESIGN_CREDENTIAL_HEADER]) ? req.headers[APIG_RESIGN_CREDENTIAL_HEADER][0] : req.headers[APIG_RESIGN_CREDENTIAL_HEADER]) !== undefined;
            // Route-first (#1884): the provider is resolved before the action —
            // the guard consults the matched route entry's `resign` block, so
            // policy follows the provider/model scoping the rest of the system
            // uses (env > providers.<url>.resign > global resign root).
            const guardResign = resignSettingsFor(opts, route?.rewrittenUrl ?? upstreamOrigin, guardScheme);
            if (
                guardScheme !== undefined &&
                !resignArmable &&
                guardResign.enabled
            ) {
                // #2090 owner ruling ("compress or refuse"): the only
                // pass-through outcome left is the pre-existing #1884 escape
                // hatch on the BUILT-IN scheme itself; every other scheme is
                // ALWAYS refused — its refusal has no user-side fix yet, only
                // bili shipping the re-signer. Passthrough settings are inert
                // for those schemes.
                if (guardScheme === APIG_RESIGN_SCHEME && guardResign.passthrough) {
                    clearSignedRefusal(guardScheme);
                    log("warn", `[signed-passthrough] built-in-scheme request without a working re-sign arm forwarded byte-untouched, no compression (#1884 escape hatch via resign["sdk-hmac-sha256"].passthrough / BILI_RESIGN_PASSTHROUGH — the user has acknowledged this link runs uncompressed)`);
                    forwarded = true;
                    // #6539: no msgid-field scrub here on purpose — this is the #1884
                    // signed-passthrough escape hatch with a body-covering signature
                    // (sdk-hmac-sha256); mutating the body would break the signature
                    // the client already shipped. The byte-untouched contract wins;
                    // a stamped body on this lane rides as-is (bounded: the lane is an
                    // explicit user opt-in, and the kernel is bypassed on this lane,
                    // so no bili pin ever consumes the field).
                    await ensureBodyBuffer(); // #8966: signed-passthrough forwards bodyBuffer byte-for-byte
                    await forward(req, res, opts, bodyBuffer, null, core, reqConfig, log, route, instanceId, undefined, undefined, undefined, throttleModel);
                    return;
                }
                recordSignedRefusal(guardScheme, upstreamOrigin);
                log("warn", `[signed-refused] request carries a ${guardScheme} body-covering signature without a working re-sign arm${resignMarker === APIG_RESIGN_SCHEME ? " (arm marker present but credential does not decode)" : ""} — refusing per the compress-or-refuse contract (${guardScheme === APIG_RESIGN_SCHEME ? "provide a signing credential to make bili re-sign, #1884" : "no re-signer exists for this scheme yet — it stays refused until bili ships one; passthrough settings do not apply"}). Remembered — bili will keep reminding at startup.`);
                const refusal = signedRefusal(guardScheme, (req.url ?? "").endsWith("/messages") ? "anthropic" : "openai");
                forwarded = true;
                res.writeHead(refusal.status, { "content-type": refusal.contentType, "x-bili-resign": "unavailable" });
                res.end(refusal.body);
                return;
            }
            if (guardScheme !== undefined && !resignArmable && !guardResign.enabled) {
                clearSignedRefusal(guardScheme);
            }
            const pendingForward = await withSessionLock(session, () => runPreparedPipeline!(true));
            if (pendingForward) {
                forwarded = true;
                // #8100: hand the inbound body-msgid count to the egress_debug
                // ids plane. `stampedInboundMsgIds` is the CLIENT's original
                // `biliMsgIds` body field (read at the top of the handler,
                // BEFORE any header/harvest stamping) — the prepare lane strips
                // it from the outbound body, so the relay can never regex it
                // out of the wire. A header-only client leaves this undefined
                // and is observed on its header channel instead.
                if (pendingForward.prepared && stampedInboundMsgIds !== undefined) {
                    pendingForward.prepared.inboundBodyMsgIdsCount = stampedInboundMsgIds.length;
                }
                // #1195: wire clients (omp/pi on the plain proxy path) treat an
                // upstream overflow 400 as fatal and end the session — the armed
                // emergency shrink then never gets its "next turn". When forward()
                // sees a context overflow it calls this hook: re-run prepare+
                // preflight under the lock with the window the upstream STATED
                // (per-call limit override — nothing is learned, #987 keeps
                // governing), folding the payload below the REAL window and
                // re-sending it within this same request. An unchanged body
                // (nothing foldable) returns null and forward() passes the
                // original 400 through verbatim.
                const overflowRefold = pendingForward.prepared
                    ? async (realWindow: number | undefined): Promise<{ body: string | Buffer; prepared: Prepared | null } | null> => {
                          // #8784: this re-prepare is a SERVER-side re-prepare (the
                          // same kind the preflight fold rebuild issues via
                          // runPrepare(true)) — mark it as one so the envelope
                          // captured on the first prepare is re-injected and the
                          // create fence / replay fence stay skipped. Without the
                          // mark the re-run loses the envelope (the first prepare
                          // stripped it off the shared body), the lane re-prepares
                          // an envelope-less turn, recordEgressTurn faults on the
                          // missing client id channel, and relay swallows the fault
                          // — the client eats the original overflow 400 and the
                          // first message that needs folding can never ship.
                          // 4th arg: explicit #9338 overflow-refold marker — this
                          // hook is the ONLY caller allowed to bypass the spent
                          // one-shot preflight gate (see preflightCompressIfNeeded).
                          // #9568: "changed body" is not the resend trigger — a
                          // RENDER drift (truncate-tools marker, nudge wording)
                          // alone made forward() re-send a payload that shrank
                          // zero tokens and burned a second upstream round-trip.
                          // The refold must have COMMITTED a fold (compressionCount
                          // grew) to justify the resend; the byte-compare stays as
                          // the degenerate-case guard. The counter is read inside
                          // the lock so a concurrent compress cannot be
                          // misattributed to this refold.
                          const outcome = await withSessionLock(session, async () => {
                              const foldsBefore = session.state.stats?.compressionCount ?? 0;
                              const r = await runPreparedPipeline!(false, realWindow, true, true);
                              return { r, folded: (session.state.stats?.compressionCount ?? 0) > foldsBefore };
                          });
                          if (!outcome.r || !outcome.folded || String(outcome.r.body) === String(pendingForward.body)) return null;
                          pendingForward.body = outcome.r.body;
                          pendingForward.prepared = outcome.r.prepared;
                          return outcome.r;
                      }
                    : undefined;
                // #9392: the upstream rejected a delta CONTINUE because the
                // referenced response id is unknown (the upstream process
                // restarted and lost its chain, or the id expired). Wire clients
                // treat that error as fatal — before #9392 the only recovery was
                // restarting bili (the in-memory wire tail died with the process).
                // Self-heal WITHIN this request: clear the PERSISTED wire tail so
                // the re-prepare renders CREATE (full re-upload, re-anchoring the
                // upstream chain), then hand the new body to forward()'s resend.
                // One attempt — a second rejection passes through verbatim. The
                // relay gates the call on the wire body carrying a
                // previous_response_id, so non-responses protocols never reach it.
                const continuationRefold = pendingForward.prepared
                    ? async (): Promise<{ body: string | Buffer; prepared: Prepared | null } | null> => {
                          // Same server-side re-prepare mark as the overflow hook
                          // (#8784): the captured envelope is re-injected and the
                          // create/replay fences stay skipped. The reset lives
                          // INSIDE the session lock so a concurrent turn cannot
                          // re-record a live wire tail between the reset and the
                          // re-prepare (#9392 review). Unlike the overflow hook,
                          // NO isOverflowRefold marker is passed: this re-anchor
                          // must respect the spent one-shot preflight gate — the
                          // rejection here is a lost wire anchor, not a proven
                          // context wall (#9392).
                          const next = await withSessionLock(session, () => {
                              resetResponsesWireTail(session);
                              return runPreparedPipeline!(false, undefined, true);
                          });
                          if (!next || String(next.body) === String(pendingForward.body)) return null;
                          pendingForward.body = next.body;
                          pendingForward.prepared = next.prepared;
                          return next;
                      }
                    : undefined;
                const releaseRequestInput = () => {
                    // #4753: refolding is finished before streaming starts. Drop
                    // the input-only bindings even if forward's wrapper retains
                    // the callback; accepted outbound bodies still support
                    // retries.
                    bodyBuffer = Buffer.alloc(0);
                    parsed = null;
                    affinityMessagesCache = null;
                    runPreparedPipeline = undefined;
                };
                try {
                    await forward(req, res, opts, pendingForward.body, pendingForward.prepared, core, reqConfig, log, route, instanceId, affinity, overflowRefold, v1Meta, throttleModel, (outbound) => {
                        logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0, outbound);
                    }, releaseRequestInput, continuationRefold);
                } finally {
                    // Transport failures and locally forged replies can return
                    // before the upstream response boundary.
                    releaseRequestInput();
                }
                // Remember for ALL modes (not just plugin): wire clients (dsh,
                // hermes, unplug'd pi) read the same panel via /__bili/plugin/status
                // and need the nudge/breakdown sections too; locked so a racing
                // plugin tool call sees a consistent window.
                if (pendingForward.prepared) {
                    const preparedToRemember = pendingForward.prepared;
                    await withSessionLock(session, () => rememberPluginMessages(sessionId, preparedToRemember.processedMessages, preparedToRemember.originalMessages, preparedToRemember.nudge, rawWireMetadata));
                }
            }
        } finally {
            releaseInFlight(session);
            // #4788 D2: request-end boundary — nothing in this process holds
            // session state anymore, so run the durable-revision-gated idle
            // spill here (it self-verifies every invariant and skips silently
            // when unsafe). Fire-and-forget on purpose: idle upkeep must never
            // delay or perturb the response path.
            void getStore().spillBetweenTurns(session).catch(() => { /* idle upkeep */ });
        }
    }
    if (!prepared && !forwarded) {
        await ensureBodyBuffer(); // #8966: defensive — a streamed body that never armed still relays real bytes
        if (protocol === null && !opts.passthrough && !routePassthrough && !isModelDiscoveryPath(urlPath) && !isV1InternalControlPlanePath(urlPath)) {
            // A declared model endpoint (src/model-endpoints.ts) is by definition
            // a recognized URL — GET/HEAD probes or empty-body POSTs against it
            // are health checks, not misrouted model traffic; "unrecognized
            // path" warnings here would be pure noise (#1295 review F6). This
            // mirrors buildForwardTarget's URL derivation exactly.
            const rawUrl = req.url ?? "";
            const probeTarget = (route ? route.rewrittenUrl : /^https?:\/\//i.test(rawUrl) ? rawUrl : `${opts.upstream}${urlPath}`)
                .replace(/^mitm:\/\//, "https://");
            if (!matchModelEndpoint(opts.modelEndpoints, probeTarget)) {
                logUnrecognizedPath(log, req.url ?? "");
            }
        }
        await forward(req, res, opts, scrubBiliEnvelopeFields(scrubMsgIdFields(scrubCompatDrop(scrubAnthropicPck(protocol, bodyBuffer, log), compatDropPaths, log), log), log), null, core, reqConfig, log, route, instanceId, undefined, undefined, undefined, throttleModel);
    }
}
