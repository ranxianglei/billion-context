import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import tls from "node:tls";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { createCore, DefaultPlanStrategy, collectBlockContent, defaultCountTokens, type CompressionCore, type CompressionState, type Config, type CompressibleRange, type CoreMessage, type NudgeDecision, type Prompts, type PackSurface, type RenderStrategy, type ProtectedRange, defaultPrompts, deactivateBlock } from "acp-kernel";
import { resolveCompress, resolveCompressPrompts, resolveCompressSurfaceDetailed, resolveRequestConfig, type ResolvedKernelConfig } from "./compress-settings.js";
import { dropCompressReasoningIds, resolveReasoningDrop, type CompressReasoningConfig } from "./reasoning-drop.js";
import type { ProxyOptions, ResignSettings } from "./config.js";
export type { ProxyOptions } from "./config.js";
import { loadNamedProviders, loadOptions, loadRoutes } from "./config.js";
import { resetProxyCache } from "./upstream-proxy.js";
import { withExitDeadline } from "./exit-deadline.js";
import { effectivePromptCacheRouting, findRoute, findRouteKey, lookupContextLimit, resolveConfiguredContextLimit, resolveConfiguredOutputLimit, resolveCompressProtocol, resolveMessageTimestamps, resolveResignSettings, resolveV1EgressDialect } from "./config.js";
import { rewriteV1InternalPathToGoogle } from "./v1internal.js";
import { contextFromRegistry, loadRegistry, peekRegistryContext, peekRegistryOutputLimit, peekRegistryPriceProfile } from "./registry.js";
import { fetchWithTimeout, upstreamTimeoutMs } from "./fetch-util.js";
import { getUpstreamConnectionStatus, resolveProxy, resolveProxyDecision, proxyDispatcher, type UpstreamProxyDecision } from "./upstream-proxy.js";
import { buildProxyFailureResponse, isExpectedFailFast, type SkippedProxyInfo } from "./upstream-fail.js";
import { hostIdForLog, maskHostPortForLog, setMaskHostsEnabled, maskUrlForDiagnostics, maskUrlForLog, maskUrlsInText } from "./log-mask.js";
import { subagentPromptTask } from "./session-title.js";
// Protocol codecs + the historical-image strip primitive live in the kernel now
// (single source of truth shared with the omp/pi adapters): import from
// "acp-kernel/wire" (kernel #215).
import {
    anthropicToCore,
    coreToAnthropic,
    conversationSignalAnthropic,
    extractSystem,
    buildSystem,
    type AnthropicRequestBody,
} from "acp-kernel/wire";
import {
    openaiToCore,
    coreToOpenai,
    injectOpenaiSystem,
    conversationSignalOpenai,
    type OpenAIRequestBody,
    type OpenAITool,
} from "acp-kernel/wire";
import {
    type ResponsesRequestBody,
    type ResponseInputItem,
    type ResponsesProjection,
    injectResponsesDeveloperMessage,
    conversationIdentityResponses,
    conversationSignalResponses,
} from "acp-kernel/wire";
import { responsesToCoreWithToolImages as responsesToCore, patchResponsesInputWithToolImages as patchResponsesInput, mergeAdjacentConfigurationUpdates } from "./responses-tool-output.js";
import { FORCE_TEXT_PROTOCOL } from "./server/inject.js";
import { stampEgressRids } from "./server/egress-lane-io.js";
import { type EgressPendingTurn } from "./server/egress-pending.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD, MSGID_MODE_HEADER } from "./msgid-pin.js";
export { isChatGptCodexUpstream, isCodexResponsesLite, resolvePromptCacheKey, shouldInjectPromptCacheKey } from "./server/lane-converters.js";
import { biliToolsDeclaredOnWire, countBiliToolUses, evaluateSelfHealRound, nudgeSuppressed, pluginLaneDegraded, pluginLaneRestore } from "./session-self-heal.js";
import { getSession, hasProcessedState, listSessions, peekSession, type Session, type NudgeStamps, initSessions, markDirty, flushAllSessions, acquireInFlight, releaseInFlight, totalInFlight, snapshotMessages, ensureCanonicalId, storeEffectiveConfig, foldCoverage, postRebuildAnchorTokens, setPostRebuildAnchor, tickPostRebuildAnchor, splitSessionWarnings, usageAnchorCycleStale, staleSmallAnchorFallback } from "./session.js";
import type { SeparatorManifest } from "./server/responses-ordering.js";
import { detectStaleInstall, isVersionNewer } from "./update.js";
import { decideEaddrinuse, eaddrinuseExitCode, isPortBusyError, postBindCanLadder, UPGRADE_REPLACEMENT_ENV, type FailFastReason } from "./listen-policy.js";
import { gcDumpDirsAtBoot } from "./state-gc.js";
import { getAdvisoryState, cannotResolveTarget } from "./advisory.js";
import { pckNoticeActive } from "./pck-notice.js";
import { PACKAGE_NAME, VERSION } from "./version.js";
import {
    coreToGoogle,
    googleToCore,
    googleSystemText,
    injectGoogleSystem,
    conversationSignalGoogle,
    type GoogleContent,
    type GoogleFunctionDeclaration,
    type GoogleRequestBody,
    type GoogleSystemInstruction,
    type GoogleTool,
} from "acp-kernel/wire";
import { ABSORB_TOOL_NAME, COMPRESS_TOOL, BILI_ACP_TOOLS_ANTHROPIC, BILI_ACP_TOOLS_GOOGLE, BILI_ACP_TOOLS_OPENAI, BILI_ACP_TOOLS_RESPONSES, BILI_ACP_READONLY_TOOLS_RESPONSES, COMPRESS_TOOL_NAME, RULE_TOOL, RULE_TOOL_GOOGLE, RULE_TOOL_OPENAI, RULE_TOOL_RESPONSES, absorbToolsFor, buildAcpTagsOnlyPrompt } from "./compress-tool.js";
import { absorbEnabled, storeEffectiveAbsorb } from "./absorb.js";
import { buildIncomingImageIndex, pruneRetrieveImgExports } from "./image-restore.js";
import { rulesEnabled, storeEffectiveRules } from "./rules-feature.js";
import { storeEffectiveSearchPlanAware } from "./decompress-shared.js";
import { armAutoFoldBackoff, autoFoldEngaged, autoFoldFloor, AUTO_FOLD_BACKOFF_MS, externalQueueDroppedAll, withExternalSummaryTools } from "./external-summary-surface.js";
import { AUTO_FOLD_TARGET_MIN, AUTO_FOLD_MIN_BENEFIT_TOKENS } from "./external-summary-settings.js";
import { auditStartupSummaryCredentials } from "./external-summary-credentials.js";
import { applyRanges } from "./stream.js";
import { attachSubagentSessions } from "./subagent-sessions.js";
import { buildSessionCacheReport, handleAcpCache, learnedImageReserve, noteClientAbort, readKeySwitchStats, readModelSwitchStats, setEgressUsageSink, setEgressUsageStatsSink, settleUsageReport } from "./cache-ledger.js";
import { setProxyStateSink } from "./proxy-state.js";
import { PROXY_STATE_KEY } from "./storage/proxy-state.js";
import { extractBillingAttributionBlock, extractSummaryFromSse, preflightCompress, estimateCoreMessages, estimateCoreMessagesUpper, estimateCoreMessagesUpperBytes, describeCoreTextDuplication, estimateRawBodyTokens, estimateRawBodyBreakdown, type PreflightDeps, type PreflightResult, type RawBodyBreakdown } from "./preflight.js";
import { epochConfirmPending } from "./fold-reconcile.js";
import { buildDecisionPrompt, buildDirectiveText, buildSummaryPrompt, consumeFallback, DEFAULT_DECIDE_MAX_TOKENS, DECIDE_TIMEOUT_MS, extractDecisionText, ladderMode, parseDecision, recordDecision, resolveDecisionRange, type DecideConfig, type DecisionOutcome } from "./nudge-decide.js";
import { bookEgressCompressFold, egressOpLogSource, preFlushEgressPendingForFold, retiredRidsOfSession, stampedIdsMissingFromFoldView } from "./egress-fold-booking.js";
import { buildCompressResultRecord, type CompressResultRecord } from "./compress-result.js";
import { imagePlaceholdersForSummary } from "./image-note.js";
import { effectiveConfig as sessionEffectiveConfig, cacheBlockContent, scrubTurnSeparatorIds } from "./session.js";
import { gcConfigFromEnv, gcSessionFiles } from "./session-gc.js";
import { countImagesInParsedBody, countImagesInRawBody, imageTokensInRawBody, imageTokensInParsedBody, resolveImageBilling, upstreamHost, type ResolvedImageBilling } from "./image-tokens.js";
import { APIG_RESIGN_HEADER, APIG_RESIGN_CREDENTIAL_HEADER, APIG_RESIGN_SCHEME, KNOWN_SIGNATURE_SCHEMES, clearSignedRefusal, decodeApigCredential, flushResignPending, inboundSignedScheme, readPendingRefusals, recordSignedRefusal, resignApig, signedRefusal, unresolvedRefusals, type ApigCredential } from "./apig-resign.js";
import { renderUI, handleConfigGet, handleConfigPut, buildOverview, buildSessionList, buildSessionPage, buildSessionDetail, hiddenEmptyCount } from "./web/index.js";
import { reapOrphanBlocks } from "./orphan-gc.js";
import { conflictScanEnabled, isDesignBenign, scanClientPlugins, sniffScanClient } from "./thirdparty-scan.js";
import { clearConflictEvents, recordConflict, summarizeConflicts } from "./conflict-watch.js";
import { getStore, setGlobalSessionCommitListener } from "./persist.js";
import { log as loggerLog, configureLogger, getLogPath, closeLogger, isStreamWriteError, isBenignSocketRaceError, enterSessionContext, muteStderrLeg, onFileLegLive, shouldMuteStderrLegAfterFileLive, logTimestamp } from "./logger.js";
import { kernelWarnSink } from "./kernel-warn-channel.js";
import { configureLogRetention } from "./log-retention.js";
import { configFile, defaultLogFile, sessionsDir, stateDir } from "./paths.js";
import { atomicWriteInstanceFile, clearProxyInstanceFile, classifySameLanePeer, entryShape, findPresentUnverifiedSameLaneTwin, findSameLanePredecessor, findVerifiedSameLaneTwin, isPidAlive, listInstances, markPortReleased, probePid, readProxyInstanceFile, registerInstanceAndWarn, resolveOwnFingerprint, sameInstanceShape, SPAWN_FINGERPRINT_ENV, unregisterInstance, warnOnNewPeers, writeSpawnPortLog, type InstanceShape, type PidProbe, type ProxyInstanceFile, type RegistryEntry, type SameLanePeer } from "./instance.js";
import { createServedMarkerWriter, peerStillContests, processStartMs, reapStaleWriterMarkers, writerMarkerDir, type ServedMarkerWriter } from "./served-markers.js";
import { recordSplitBrainContest, registerSplitBrainEvidenceCheck } from "./storage/runtime-status.js";
import { holderProbeOrigin, mayClobberPointer, probeHolderForHint, probeOwnerInfo, resolvePortClaim, verifyEntryOwnsPort } from "./port-owner.js";
import { armEventLoopWatchdog } from "./event-loop-watchdog.js";
import { tcpConnectable } from "./liveness.js";
import { hoistTrappedToolItems } from "./tool-pair-order.js";
import { clientCacheControlsFromSidecars } from "./loop/cache-control.js";
import { isStrictReasoningEcho, modelIdOf, normalizeStrictEchoReasoning, normalizeStrictEchoResponsesInput } from "./strict-echo.js";
export { isStrictReasoningEcho, normalizeStrictEchoReasoning, normalizeStrictEchoResponsesInput };
import { sanitizeResponsesInputIds, dropWhitespaceResponsesMessages, normalizeResponsesMessageItems } from "./loop/adapter-responses.js";
import type { CommandcodeEnvelopeMeta } from "./commandcode-wire.js";
import type { ZedEnvelopeMeta } from "./zed-wire.js";
import { CODEX_COMPACT_HEALTH_RATIO, codexHealthBarApplies } from "./codex-compact.js";
import { emitPreflightError } from "./stream-error.js";
import { agentProviderRecipes } from "./agent-providers.js";
import { affinityToken, clientConversationHeader, codexTurnIdentity, conversationHeaderSource, dshPersonaFingerprintApplies, openaiSystemTextForPersona, preferPromptCacheKeyIdentity, type ConversationIdentity } from "./session-id.js";
import { prefixAffinity, type AnonymousAffinity } from "./prefix-affinity.js";
import { maybeAdoptForkBlocks, maybeAdoptResume, reconcileDerivedLineage } from "./fork-adoption.js";
import { flushPrefixAffinity, hydratePrefixAffinity, scheduleAffinityPersist } from "./affinity-persist.js";
import { setSimhashAdoptionEnabled } from "./prefix-affinity.js";
import { consumePluginRegisterFor, flushConversations, handlePluginCompact, handlePluginManifest, handlePluginFork, handlePluginSnapshot, handlePluginRegister, handlePluginRuntimeInfo, handlePluginStatus, handlePluginTool, isPluginFoldCallId, loadConversations, hydratePluginConversationsUnified, pluginAgentHeader, pluginConversationHeader, pluginHeadersMatchModel, pluginReportedContextWindow, pluginReportedMaxOutput, pluginRequestAgentHeader, pluginRuntimeInfoFor, pluginRuntimeInfoForConversation, recordChainVerdict, recordPluginSession, rememberPluginMessages, resolveConversation, runtimeConversationId, takePendingPluginRegister } from "./plugin.js";
import { setupMitm, readMitmUpstream, getBlindTunnelStats, liveBlindTunnels, MITM_RAW_SOCKET_KEY } from "./mitm.js";
import { evaluateChain, extractChainCarriers, stripEmbeddedChainCarriers } from "./chain-checkpoint.js";
import type { BiliMessage } from "acp-kernel/wire";
import { appendSystemText, applyEstimateCalibration, currentCalibrationFactor, BILI_PASSTHROUGH_HEADER, BILI_PLUGIN_BYPASS_HEADER, hardenOpenaiAssistantContent, isLoopbackAddress, MIN_ASSUMED_WINDOW_TOKENS, normalizeUpstreamOrigin, reserveOutputHeadroom, resolveOutputHeadroomCap, shouldReserveOutputHeadroom, systemToUser, strippedResponseIdWarning, type WireProtocol } from "./util.js";

import { BILI_TUNNEL_HEADER, checkTunnelDestination, classifyIp, localMachineIps, normalizeIpLiteral, parseIpLiteral, tunnelAllowlistFromEnv } from "./tunnel-guard.js";

import { decodeRequestBody, DecompressedTooLargeError } from "./content-encoding.js";
import { dropCompatFieldsJson } from "./compat-drop.js";
import { handleAdminRoute } from "./server/admin.js";
import { handle } from "./server/handle.js";
import { bodyDumpEnabled, getUnrecognizedPathStats, isModelDiscoveryPath, logDumpFailure, logUnrecognizedPath } from "./server/observability.js";
import {
    clientErrorBackstopMs as knobClientErrorBackstopMs,
    countTokensPassthrough as knobCountTokensPassthrough,
    egressPlaneGateOn,
    exposureLogIntervalMs as knobExposureLogIntervalMs,
    forceTextProtocol as knobForceTextProtocol,
    keepAliveTimeoutMs as knobKeepAliveTimeoutMs,
    keepResponseId as knobKeepResponseId,
    limitsReceiveBytes as knobLimitsReceiveBytes,
    limitsMaxMessages,
    limitsIngestBytes as knobLimitsIngestBytes,
    logRetentionPolicy as knobLogRetentionPolicy,
    noCompressPrompt as knobNoCompressPrompt,
    noInjectTool as knobNoInjectTool,
    postResponseLingerMs as knobPostResponseLingerMs,
    preflightHoldGraceMs as knobPreflightHoldGraceMs,
    renderNone as knobRenderNone,
    requestWatchdogBudgetMs as knobRequestWatchdogBudgetMs,
    streamKeepAliveMs as knobStreamKeepAliveMs,
} from "./knobs.js";
import { BILI_HOP_HEADER, anthropicBetaContextWindow, capRegistryWindowByStandard, expandedContextSuffixWindow, LAUNCHER_MODEL_WINDOWS, LAUNCHER_MODEL_MAX_OUTPUTS, launcherContextWindow, launcherMaxOutput, parseLauncherModelWindows, windowSourceLogged } from "./server/context-window.js";
import { connectionNamedHeaders, NO_IDENTITY_MESSAGE, stripRemoteCompactionBetaFeature, UPSTREAM_HOP_HEADERS } from "./server/headers.js";
import { installWebSocketBridge } from "./ws-bridge.js";
import { codexResponsesCodec, responsesCodec } from "./responses-ws.js";
import { demoteGate, hasLeakedBiliToolsOnly, isSideRequest, outputBudgetField, resolveSideLane, restoreOutputBudget, SIDE_REQUEST_MAX_TOKENS, sideRequestGuard, stripLeakedBiliTools } from "./server/side-request.js";
import { clampOutgoingOutput, countSystemAndToolsTokens, emergencyNudge, estimateInputTokens, estimateWireOverhead, projectThinkingMass, readOutputBudget } from "./server/budget.js";
import { pipeThrough } from "./server/stream-io.js";
import { artifactSeedHit, detectAcpArtifacts } from "./server/chain-artifacts.js";
import { droppedOpenaiParts } from "./wire-drop-warn.js";
import { BP_MAX, ROLLOUT_FEATURES, rolloutDecisions, rolloutInstallId, warnRolloutConfigProblems } from "./rollout.js";
import { SnapshotAnchorFallbackError, WS_ANCHORED_REQ_PROP } from "./server/snapshot-render.js";
import { FoundationRejectError } from "./snapshot/plane.js";
import { ENV_FAULT_HEADER, EnvelopeRejectError } from "./server/envelope.js";
import { EgressAuthorityRejectError, EgressInvariantFaultError, egressStoreMissingMessage, EgressStoreMissingError, isEgressRecordingFault } from "./storage/egress-record.js";
import { EgressFullTableLoadError } from "./storage/egress-state.js";
import { DiscardedBodyError, IncrementalResendError } from "./server/egress-incremental.js";
export { forward } from "./server/relay.js";

// #1086/#1218: the per-session chain-verdict memory moved to plugin.ts
// (`chainVerdicts`) so the /acp status path can read it — a session judged an
// external chain is passed through with NO local state, and /acp must be able
// to explain that instead of the misleading armed-idle notice. Warn-once
// semantics preserved: recordChainVerdict returns true on the first verdict
// for a session. Re-exported under the old names for tests.
export { WARNED_CHAIN_SESSION_CAP, _resetChainVerdictsForTest as _resetChainWarningsForTest, _chainVerdictMapForTest as _chainWarnSetForTest } from "./plugin.js";

// #1205: sessions already warned about codec-dropped content parts (e.g.
// DeepSeek Files API file refs) — one warn per session per distinct type-set;
// attachment flows resend the same history every turn. Same bounded-FIFO shape
// as warnedChainSessions above.
const warnedWireDropKeys = new Set<string>();
const WARNED_WIREDROP_KEY_CAP = 4096;
export function _resetWireDropWarningsForTest(): void {
    warnedWireDropKeys.clear();
}
export function warnDroppedOpenaiParts(parsed: unknown, sessionId: string, log: (level: string, msg: string) => void): void {
    const report = droppedOpenaiParts(parsed);
    if (!report) return;
    const key = `${sessionId}:${report.types.join(",")}`;
    if (warnedWireDropKeys.has(key)) return;
    warnedWireDropKeys.add(key);
    if (warnedWireDropKeys.size > WARNED_WIREDROP_KEY_CAP) {
        warnedWireDropKeys.delete(warnedWireDropKeys.values().next().value as string);
    }
    log("warn", `[${sessionId}] wire codec will drop ${report.count} non-user content part(s) with unrecognized type(s) [${report.types.join(", ")}] (first at message #${report.firstIndex}) — kernel 0.0.85+ preserves all user-message parts (DeepSeek Files API refs included, #1205/#1188) and mid-conversation system/developer messages ride verbatim (#4166), but parts riding assistant/tool messages and the leading system/developer run still reduce to text-only`);
}

// #1284: upstream targets already warned about a "not a model conversation →
// relaying verbatim" verdict — misrouted third-party endpoints can retry in
// tight loops. Bounded FIFO, same shape as warnedWireDropKeys.
export const NON_CONVERSATION_RELAY_WARN_CAP = 4096;
export const nonConversationRelayWarned = new Set<string>();

// #1295 review F4: (declaration, URL-pinned protocol) pairs already warned
// about a modelEndpointPatterns/explicitProtocol conflict — a misconfigured
// client retries in tight loops, so one warn per pair per process suffices.
// Bounded FIFO, same shape as nonConversationRelayWarned.
export const declPinConflictWarned = new Set<string>();

export function getDeclPinConflictStats(): { total: number } {
    return { total: declPinConflictWarned.size };
}

// #1073/#3245: a forward-proxy-style (absolute-form) request whose authority IS
// this instance's own listening endpoint is a fetch of us, not a tunnel — e.g.
// a health prober configured with our port as its http_proxy asking for
// http://127.0.0.1:<self-port>/__bili/health, or an app-level proxy (ZCode's GUI
// Network setting) routing its traffic back at
// http://127.0.0.1:<self-port>/bili/https://… . Fetching that URL means serving
// it locally from our own surface exactly as a direct origin-form request would
// be (admin endpoints, the /bili/ zero-config entry, model paths, or the
// unrecognized-path relay); tunnel classification would only 403 it via the
// self-layer (#562). Returns the stripped origin-form path when the request
// qualifies, else undefined. Genuinely explicit /bili/ wrappers that name us as
// the destination still hit the self-layer. Hostname destinations other than
// the literal loopback names stay conservative (tunnel classification decides).
export function selfAddressedLocalPath(reqUrl: string, localPort: number | undefined): string | undefined {
    if (!reqUrl.startsWith("http://") && !reqUrl.startsWith("https://")) return undefined;
    if (localPort === undefined) return undefined;
    try {
        const u = new URL(reqUrl);
        const port = u.port !== "" ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
        if (port !== localPort) return undefined;
        const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        // #7022 review: classifyIp covers the whole loopback range, not just
        // configured interfaces — the tunnel-side fix stopped enumerating
        // 127.0.0.x in localMachineIps(), so an unconfigured alias like
        // 127.0.0.5:selfport must still be recognized as self here (else it
        // would fall through to tunnel classification and 403, #562 self-layer).
        const mine = host === "0.0.0.0" || host === "::" || host === "localhost" || classifyIp(host) === "loopback" || localMachineIps().has(normalizeIpLiteral(host));
        if (!mine) return undefined;
        return u.pathname + u.search;
    } catch {
        // malformed absolute URL — not a self fetch
    }
    return undefined;
}

export function resolveUpstream(_opts: ProxyOptions, reqUrl: string, req?: http.IncomingMessage): { upstream: string; rewrittenUrl: string; explicitProtocol?: WireProtocol; tunnel?: boolean } | undefined {
    // MITM mode: the request arrived over a CONNECT tunnel we terminated
    // locally (client set HTTP_PROXY and issued CONNECT host:443). The socket
    // carries the real upstream origin; the request path has no /bili/ prefix
    // — it's a bare /api/anthropic/v1/messages. Reconstruct the full upstream
    // URL so handle()/forward() route to the host the CONNECT targeted. The
    // client's Authorization header (OAuth token for the subscription) is
    // forwarded verbatim → subscription auth preserved, no MITM of creds.
    const mitmUpstream = readMitmUpstream(req?.socket);
    if (mitmUpstream) {
        // Use a `mitm://` scheme in rewrittenUrl so per-URL config (proxy,
        // context overrides) can DISTINGUISH MITM traffic from /bili/ path
        // traffic to the SAME host. The real upstream stays https:// (in
        // `upstream`) for the actual fetch; forward() strips the mitm:// scheme
        // back to https:// before calling fetch (fetch would reject mitm://).
        // Mapping is bijective: mitm://<host><path> ⟺ https://<host><path>.
        const mitmKey = mitmUpstream.replace(/^https:\/\//, "mitm://");
        return { upstream: mitmUpstream, rewrittenUrl: mitmKey + (reqUrl ?? "") };
    }
    // Zero-config mode: a request like `/bili/https://open.bigmodel.cn/api/anthropic`
    // embeds the full upstream URL after the `/bili/` prefix. Strip the prefix,
    // take the rest verbatim as the upstream. This is the ONLY routing mode —
    // there are no named providers. The `/bili/` prefix doubles as a signal:
    // client-side billion-context extensions (billion-context-pi / opencode-acp)
    // can detect it in their own baseUrl and self-disable, avoiding double
    // compression.
    const KNOWN_PROTOCOLS = ["responses", "anthropic", "openai", "google"] as const;
    if (reqUrl.startsWith("/bili/")) {
        let rest = reqUrl.slice(6);
        let explicitProtocol: WireProtocol | undefined;
        for (const p of KNOWN_PROTOCOLS) {
            const prefix = `${p}/`;
            if (rest.startsWith(prefix + "http://") || rest.startsWith(prefix + "https://")) {
                explicitProtocol = p;
                rest = rest.slice(prefix.length);
                break;
            }
        }
        if (rest.startsWith("http://") || rest.startsWith("https://")) {
            try {
                const u = new URL(rest);
                return { upstream: `${u.protocol}//${u.host}`, rewrittenUrl: rest, explicitProtocol, tunnel: true };
            } catch {
                // malformed embedded URL
            }
        }
    }
    // Forward-proxy mode (#535 phase 2): a client honoring an http_proxy env
    // sent this request in absolute form (`GET http://host/path HTTP/1.1`) —
    // exactly what httpx emits for plain-http base URLs through a proxy. Route
    // it like the /bili/ embedded form: the absolute URL IS the upstream, same
    // tunnel semantics.
    //
    // #562: do NOT decide "is this the proxy itself?" from the client-provided
    // Host header. In a real forward proxy the client sets Host to the UPSTREAM
    // (== the URL authority), so comparing u.host against req.headers.host
    // misclassified every legitimate forward-proxy request as a self-request
    // and dropped it to `undefined` — losing the per-upstream context-window
    // config (route?.rewrittenUrl undefined) while the fallback forward still
    // reached the upstream (chat kept working, the window silently didn't).
    // Self-targeting is decided by the ACTUAL listening endpoint instead: an
    // absolute-form request addressed to our own listener is rewritten to origin
    // form BEFORE this resolves (selfAddressedLocalPath in handleRequest,
    // #1073/#3245) and served locally like a direct connection; the tunnel
    // marking here keeps any self destination that DOES reach admission (e.g.
    // explicit /bili/ wrappers naming us) 403'd by checkTunnelDestination's
    // self-layer before any forwarding — no silent fall-through to the fallback
    // path.
    if (reqUrl.startsWith("http://") || reqUrl.startsWith("https://")) {
        try {
            const u = new URL(reqUrl);
            return { upstream: `${u.protocol}//${u.host}`, rewrittenUrl: reqUrl, tunnel: true };
        } catch {
            // malformed absolute URL
        }
    }
    return undefined;
}

// #806: request-scoped IDLE watchdog. A wedged request (accepted, logged
// "forward", then never dispatched/answered) had NO deadline of its own —
// undici timeouts don't apply across CONNECT tunnels and bili's fetch timer
// only arms once fetchWithTimeout is entered. Armed at ACCEPT (before handle());
// fires when the response goes silent for the whole budget. IDLE, not total:
// every res.write re-arms, so long healthy streams survive. Firing aborts the
// in-flight upstream fetch via the controller forward()/preflight registered on
// the response — closing the response alone would NOT abort it (the close
// handler only aborts when !writableEnded), leaving a zombie fetch holding its
// socket for the full upstream idle timeout.
const requestAborts = new WeakMap<http.ServerResponse, AbortController>();

export function registerRequestAbort(res: http.ServerResponse, ac: AbortController): void {
    // 取消可能已在 preflight 与 relay 交接前发生，close 事件不会重放。
    if (requestAborts.get(res)?.signal.aborted || res.destroyed || res.writableEnded || res.socket?.destroyed) ac.abort();
    requestAborts.set(res, ac);
}

export function requestWatchdogBudgetMs(): number {
    return knobRequestWatchdogBudgetMs();
}

// Test seam (#3091, mirrors #1770 in fetch-util): stretch the request
// watchdog's WALL-CLOCK fire delay without changing its logical budget.
// Asserting "a healthy stream longer than the idle budget survives" against
// real-timer scheduling is nondeterministic under host load — the fake
// upstream's pacing tick, the proxy's forward writes and the expired watchdog
// timer share ONE event loop, and under CPU starvation (observed on
// windows/node-24 CI) the timer phase can fire before the next byte reaches
// the client, cutting a healthy stream no matter how wide the nominal margin.
// null = production behavior (inert by default).
let requestWatchdogDelayOverrideMs: number | null = null;
export function _setRequestWatchdogDelayForTest(ms: number | null): void {
    requestWatchdogDelayOverrideMs = ms;
}

// Test seam (#3091): how many times the watchdog has re-armed on a write since
// the last reset — a deterministic observation of the re-arm-per-write wiring
// that wall-clock survival assertions cannot pin reliably under load. This is
// what keeps "idle, not total-time" testable once the wall clock is decoupled.
let requestWatchdogRearmCount = 0;
export function _requestWatchdogRearmCountForTest(): number {
    return requestWatchdogRearmCount;
}
export function _resetRequestWatchdogSeamsForTest(): void {
    requestWatchdogDelayOverrideMs = null;
    requestWatchdogRearmCount = 0;
}

function armRequestWatchdog(req: http.IncomingMessage, res: http.ServerResponse, log: (level: string, msg: string) => void): void {
    const budgetMs = requestWatchdogBudgetMs();
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) return; // operator opted out
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const fire = (): void => {
        timer = undefined;
        if (res.writableEnded || res.destroyed || !res.socket || res.socket.destroyed) return;
        const secs = Math.round((Date.now() - startedAt) / 1000);
        log("error", `[watchdog] ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")} produced no output for ${secs}s (idle budget ${Math.round(budgetMs / 1000)}s) — closing the request so the client can fail fast instead of hanging forever`);
        requestAborts.get(res)?.abort();
        try {
            if (!res.headersSent) {
                res.writeHead(504, { "content-type": "application/json", "connection": "close" });
                res.end(JSON.stringify({ error: { type: "gateway_timeout", message: `billion-context watchdog: no output within ${Math.round(budgetMs / 1000)}s; retry the request` } }));
            } else if (!res.writableEnded) {
                res.end();
            }
        } catch { /* client already gone */ }
    };
    const arm = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(fire, requestWatchdogDelayOverrideMs ?? budgetMs);
        timer.unref?.();
    };
    // Re-arm on every byte written toward the client. Bind the original so the
    // patch is transparent to backpressure (returns the same boolean) and works
    // with any write signature (string/Buffer/Uint8Array, encoding, callback).
    const origWrite = res.write.bind(res);
    res.write = ((...args: Parameters<typeof origWrite>) => {
        arm();
        requestWatchdogRearmCount += 1;
        return origWrite(...args);
    }) as typeof res.write;
    res.on("close", () => { if (timer) clearTimeout(timer); });
    arm();
}

/** Classify a Gemini native request path. The model and the method both live
 *  in the path, never in the body: `/v1beta/models/<model>:streamGenerateContent`
 *  (streaming, usually with `alt=sse`), `:generateContent` (single shot) and
 *  `:countTokens`. Returns null for every other path (model listing, files,
 *  cachedContents, the OpenAI-compatible `/v1beta/openai/...` mirror). */
type GooglePathKind = "stream-generate" | "generate" | "count-tokens";

export function googlePathKind(urlPath: string): GooglePathKind | null {
    if (urlPath.includes(":streamGenerateContent")) return "stream-generate";
    if (urlPath.includes(":generateContent")) return "generate";
    if (urlPath.includes(":countTokens")) return "count-tokens";
    return null;
}

/** The Gemini request carries the model in the URL path, never in the body
 *  (`POST /v1beta/models/gemini-3.8-flash:streamGenerateContent`). Every
 *  model-keyed decision (window resolution, thresholds, the summarization
 *  adapter, degenerate-turn analysis) reads it from here instead of
 *  `parsed.model`. Returns undefined when the path carries no model or an
 *  undecodable one. */
export function googleModelFromPath(urlPath: string): string | undefined {
    const m = /\/models\/([^:?]+):(?:streamGenerateContent|generateContent|countTokens)\b/.exec(urlPath);
    if (!m || !m[1]) return undefined;
    try {
        return decodeURIComponent(m[1]);
    } catch {
        return m[1];
    }
}

/** Anthropic-on-Vertex carries the model in the URL path and never in the body:
 *  `POST /v1/projects/<project>/locations/<loc>/publishers/anthropic/models/
 *  <model>:rawPredict` (and `:streamRawPredict`). The Vertex Messages body has
 *  no `model` field at all — `anthropic_version` replaces it — so this is the
 *  only place every model-keyed decision on that wire can learn the id
 *  (window resolution, compress thresholds, price profile, fallback logging).
 *
 *  Deliberately a sibling of googleModelFromPath rather than a widening of it:
 *  that one's contract is Gemini, and its `:countTokens` arm must not start
 *  matching Anthropic paths. Anthropic's `:countTokens` is not served on
 *  Vertex (the endpoint 404s for any model id), so it is not matched here and
 *  such a path yields no model. Returns undefined when the path carries no
 *  publishers/anthropic/models segment or an undecodable id. */
export function vertexAnthropicModelFromPath(urlPath: string): string | undefined {
    const m = /\/publishers\/anthropic\/models\/([^/:?]+):(?:streamRawPredict|rawPredict)\b/.exec(urlPath);
    if (!m || !m[1]) return undefined;
    try {
        return decodeURIComponent(m[1]);
    } catch {
        return m[1];
    }
}


/** #2895: per-server force-close handle attached to every startServer()
 *  instance (see restartForceCloseOf). Destroys the sockets still tracked in
 *  that instance's conn ledger — CONNECT tunnels (MITM + blind) and claimed
 *  upgrades leave HTTP-parser tracking when taken over, yet still count
 *  against the net.Server connection count, so closeAllConnections() alone
 *  could never fire the close callback and the self-restart handover always
 *  aborted as "connections stuck" under HTTPS_PROXY/MITM setups. */
const RESTART_FORCE_CLOSE_KEY = Symbol.for("billion-context.restart.forceClose");

type RestartCapableServer = http.Server & { [RESTART_FORCE_CLOSE_KEY]?: () => number };

/** The per-server force-close seam attached by startServer(); undefined for
 *  plain http.Server instances (tests, foreign servers). */
export function restartForceCloseOf(server: http.Server): (() => number) | undefined {
    return (server as RestartCapableServer)[RESTART_FORCE_CLOSE_KEY];
}

/** #3278: the pre-traffic half of startServer() — everything that runs before
 *  a socket exists (tee logger, kernel core, instance identity, watcher seed,
 *  session reload / lineage reconcile / GC timer, registry prefetch, admin ctx).
 *  The HTTP listener is ONE consumer of this context; the in-process inline
 *  engine (#3278) builds the SAME context without a socket, so both lanes share
 *  identical session/persist/logger setup. */
export interface EngineContext {
    opts: ProxyOptions;
    core: CompressionCore;
    config: Config;
    log: (level: string, msg: string) => void;
    instanceId: string;
    instanceStartedAt: number;
    proxyWatchers: Set<number>;
    /** #3544: heartbeat opt-in liveness proof per watched pid (see watcherIsDead). */
    watcherLastSeen: Map<number, number>;
    initialWatcherPid: number | null;
    /** #3544: shutdown seam wired by startServer (admin POST /__bili/shutdown → rotation). */
    lifecycleHooks: { requestShutdown?: (reason: string) => void; isShuttingDown?: () => boolean };
    /** #2941 health gate — the owning lane flips this once ITS announce step is done. */
    markBootReady(): void;
    bootReady(): boolean;
    adminCtx: Parameters<typeof handleAdminRoute>[2];
}

export async function createEngineContext(opts: ProxyOptions): Promise<EngineContext> {
    // Resolve the private-log retention policy BEFORE the logger opens a file:
    // this is the acyclic startup boundary (config.ts + knobs.ts import logger.ts,
    // so the logger can never read them itself). Env > config file > default.
    configureLogRetention(knobLogRetentionPolicy());
    // Configure the tee logger (file + stderr) BEFORE any logging so the very
    // first line (persist status) lands in the file too.
    const filePath = configureLogger(opts.logFile ?? defaultLogFile());
    // #2864: launcher-spawned children have stderr redirected to
    // %TEMP%/bili-proxy-<port>.log (raw append fd, no rotation) — with the
    // file leg live that pipe is a pure unbounded duplicate of bili.log
    // (31.7MB/5 days observed, other sessions' traces included). Mute it:
    // the port log degrades to a pre-logger crash sink only. #3857: the
    // decision waits for the file leg to be PROVEN live (onFileLegLive) —
    // liveness means the first byte was DELIVERED, not merely opened: on win32
    // (observed node 22) some paths hand out an fd whose writes then always
    // fail, and at startup the stream is only pending anyway; deciding on
    // either muted stderr over a dead leg and every line vanished with zero
    // trace. #5012: the same reasoning extends beyond launcher children to ANY
    // non-terminal stderr — a host that spawns bili and captures stderr into a
    // buffer without draining it fills the ~64KB pipe; Node pipe writes are
    // blocking and a full pipe NEVER emits an error event, so the proxy's
    // event loop wedged mid-write: no crash, no error line, silent file leg,
    // the "App frozen" symptom class. A terminal (isTTY) drains by design and
    // keeps the tee; everything else gets the durable bili.log only (a dead
    // file leg still restores the stderr fallback, warnReopenFailed).
    if (shouldMuteStderrLegAfterFileLive(Boolean(process.env.BILI_LAUNCH_TOKEN?.trim()), process.stderr.isTTY)) {
        onFileLegLive(() => muteStderrLeg());
    }
    // #4313 toggle (PR #5236): resolved ONCE per instance — stamping/rendering
    // are baked into the pipeline nodes, so changing the flag needs a restart.
    // #7791: the kernel's own diagnostics must not reach a terminal through a raw
    // console call — the sink decides per lane (inline lanes are embedded in a
    // host TUI; this lane's stderr legs are the logger's business).
    const core = createCore({
        ...(resolveMessageTimestamps(opts.compress) ? { timestamps: true } : {}),
        ...kernelWarnSink(opts.inlineLane === true ? "inline" : "server"),
    });
    const config: Config = opts.kernelConfig;
    const log = (level: string, msg: string) => logMsg(opts, level, msg);
    // #300: per-server identity stamped into the x-bili-hop marker on outbound
    // forwards. Per-server (not module-level) so two servers in one process
    // (tests) are distinct instances; a restart changing the id is harmless
    // (the chain check only compares against the other running instance).
    const instanceId = randomUUID();
    const instanceStartedAt = Date.now();
    // #2941: the bind happens BEFORE announceListening writes this instance's
    // identity files (pointer + registry entry), and the health route is
    // stateless — so between bind and registration a probe sees "healthy" for
    // an instance no discovery pass can find, and a concurrent same-lane
    // launcher spawns a duplicate instead of attaching or waiting. The health
    // endpoint reports not-ready until registration completes.
    let bootReady = false;
    // #7 (shared stable-port proxy): the parent-gone watchdog watches a SET of
    // pids, not one. The spawning hook seeds it via BILI_PARENT_PID; every
    // ATTACHING session (POST /__bili/watcher) adds its claude host, so a
    // proxy shared across sessions dies when the LAST owner exits — not when
    // the first spawner does. Per-server like instanceId above; armed here
    // (before listen) so a racing first registration can never observe an
    // unarmed watchdog.
    const parentWatchPid = Number.parseInt(process.env.BILI_PARENT_PID ?? "", 10);
    const initialWatcherPid = Number.isInteger(parentWatchPid) && parentWatchPid > 0 && parentWatchPid !== process.pid ? parentWatchPid : null;
    const proxyWatchers = new Set<number>();
    if (initialWatcherPid !== null) proxyWatchers.add(initialWatcherPid);
    // #3544: last-heartbeat timestamps for watchers that opted in (hb:true on
    // POST /__bili/watcher). kill(pid,0) is an EXISTENCE check — identity-
    // blind under Windows pid reuse, where a dead owner's pid reads alive
    // forever once any new process recycles it. Heartbeat expiry is the
    // liveness proof that closes the hole; pids without a heartbeat on record
    // keep legacy kill-0-only semantics (old hosts stay compatible both ways).
    const watcherLastSeen = new Map<number, number>();
    // #3544: wired to startServer's graceful shutdown after context creation,
    // so the admin route can trigger a supervised exit (stale-proxy rotation).
    const lifecycleHooks: { requestShutdown?: (reason: string) => void; isShuttingDown?: () => boolean } = {};
    // Reload persisted compression state before accepting traffic so sessions
    // that survived a restart keep their folded view (otherwise long sessions
    // re-send oversized raw history and hang).
    await initSessions();
    // No-degradation policy (2026-10-30): an ASYNC storage backend (mysql)
    // attaches after construction; awaiting here makes "backend never came up"
    // refuse at boot BEFORE listen() instead of surfacing on the first request
    // (the old contract was openAsync degrades-to-null + first-request failure).
    try {
        await getStore().ready();
    } catch (e) {
        log("error", `[storage] refusing to start: ${String(e)}`);
        process.exit(1);
    }
    loadConversations();
    // #5753: layer the sqlite routing-table row over the file view and migrate
    // any file-only routes one time (needs initSessions' store to be live).
    void hydratePluginConversationsUnified();
    log("info", `[persist] ${getStore().enabled ? "enabled" : "disabled"}`);
    // Egress usage plane (8th egress table): the cache ledger is in-memory;
    // these sinks append its event stream to egress_usage (null store =
    // legacy backend → the ledger simply never survives a restart, same as
    // before this plane existed). Sink failures are swallowed inside the
    // emitter (warn-once) — the stream degrades, the request never does.
    setEgressUsageSink((sessionId, events) => {
        getStore().egressOpLogStore()?.egressUsageAppend(sessionId, events);
    });
    setEgressUsageStatsSink((sessionId, json) => {
        const st = getStore().egressOpLogStore();
        st?.writeUsageStatsBestEffort(sessionId, json, (m) => log("warn", m));
    });
    // #9413: the proxy-state snapshot (usage anchor + self-heal record) —
    // the eg plane freezes the sessions row, so this session_ext row is the
    // only restart-survival path for the proxy-owned state. Same injection
    // pattern, same degradation class: the live session is truth.
    setProxyStateSink((sessionId, value) => {
        const st = getStore().egressOpLogStore();
        if (!st) return;
        if (value === null) {
            // Empty snapshot: delete the row (a cleared self-heal record
            // must not outlive the live state — #9413 review). No-op when
            // no row exists.
            st.deleteSessionExt(sessionId, PROXY_STATE_KEY);
        } else {
            st.writeProxyStateBestEffort(sessionId, value, (m) => log("warn", m));
        }
    });
    // #2807: restore fork lineage that a restart orphaned. Every fork writes
    // metadata.derivedFromSessionId, but both adoption paths read process-local
    // state (prefixAffinity.trackedChains for the byte-prefix path, the plugin
    // register table for the derived path), so a restart leaves forked children
    // at zero blocks while their parent's ledger is on disk — and the child
    // re-sends the shared prefix raw (~1.4M tokens rejected as over-window).
    // Must run after initSessions(): the parent is resolved by session id
    // (peekSession, then the on-disk store), so it has to be resident first.
    // The plugin conversation routing table is irrelevant to this sweep.
    try {
        const adopted = await reconcileDerivedLineage(listSessions(), {
            log,
            adoptionEnabled: opts.resumeInheritance !== false,
        });
        if (adopted > 0) log("info", `[lineage-reconcile] restored fold state for ${adopted} forked session(s)`);
    } catch (e) {
        log("warn", `[lineage-reconcile] sweep failed: ${String(e)}`);
    }
    // #1082: sweep stale small session files — boot pass + periodic. Runs
    // against the disk tree, not the in-memory map: evicted/capped sessions
    // leave files behind that only a disk walk sees.
    const gcCfg = gcConfigFromEnv();
    if (gcCfg.enabled && getStore().enabled) {
        void gcSessionFiles().catch((err) => log("warn", `[gc] sweep failed: ${String(err)}`));
        const gcTimer = setInterval(() => {
            void gcSessionFiles().catch((err) => log("warn", `[gc] sweep failed: ${String(err)}`));
        }, gcCfg.intervalMs);
        gcTimer.unref?.();
    }
    // #405 (silent env knobs): the tunnel allowlist is security-relevant —
    // surface it at startup so a remote-client deployment shows WHY private
    // destinations pass or fail.
    const tunnelAllowlist = tunnelAllowlistFromEnv();
    if (tunnelAllowlist.length > 0) log("info", `[tunnel] remote-client allowlist: ${tunnelAllowlist.join(", ")}`);
    if (filePath) {
        log("info", `[log] writing to ${filePath}`);
    }
    // Pre-fetch the models.dev registry in the background (non-blocking). Used
    // as the context-window source for zero-config `/p/` routes that have no
    // per-model config. A miss falls back to the prefix table + default.
    void loadRegistry();
    const adminCtx = {
        opts,
        core,
        config,
        log,
        instanceId,
        instanceStartedAt,
        proxyWatchers,
        initialWatcherPid,
        watcherLastSeen,
        // #3544: indirect so the route can be built before startServer wires
        // the real shutdown (which lives in its closure).
        requestShutdown: (reason: string) => { lifecycleHooks.requestShutdown?.(reason); },
        // #18: watcher heartbeats must not pin the graceful drain once shutdown
        // has begun — same indirect seam so the route sees the live flag.
        isShuttingDown: () => lifecycleHooks.isShuttingDown?.() ?? false,
        bootReady: () => bootReady,
    };
    return {
        opts,
        core,
        config,
        log,
        instanceId,
        instanceStartedAt,
        proxyWatchers,
        watcherLastSeen,
        initialWatcherPid,
        lifecycleHooks,
        markBootReady: () => { bootReady = true; },
        bootReady: () => bootReady,
        adminCtx,
    };
}

export async function startServer(opts: ProxyOptions): Promise<http.Server> {
    // Same acyclic startup boundary as createEngineContext: startServer opens the
    // file leg for the watchdog and the twin exits BEFORE the engine exists, so
    // the retention policy must already be resolved here (idempotent).
    configureLogRetention(knobLogRetentionPolicy());
    const launchToken = process.env.BILI_LAUNCH_TOKEN?.trim();
    // #1225: lane identity + code fingerprint recorded into the instance file
    // so later launches can decide reuse by WHO started us and WHICH code we
    // run — not just config shape (same-version stale dist kept serving after
    // a rebuild; different clients cross-wrote one shared proxy). The digest
    // itself comes from our spawner when we have one (#4125): re-hashing under
    // our own feet diverges from every attach/rotate gate the spawner already
    // ran on the script it exec'd.
    const launcherLane = process.env.BILI_LAUNCHER_LANE?.trim() || undefined;
    const ownFingerprint = resolveOwnFingerprint(process.env[SPAWN_FINGERPRINT_ENV], process.argv[1]);
    // #3801: our config shape EXACTLY as the registration below will record
    // it — the byte-stable pair for judging whether a contended-port holder
    // is a true duplicate or a config-drifted predecessor.
    const ownShape: InstanceShape = {
        host: opts.host,
        passthrough: opts.passthrough,
        mitmDomains: opts.mitm.enabled ? [...opts.mitm.domains] : [],
        modelWindows: { ...LAUNCHER_MODEL_WINDOWS },
        modelMaxOutputs: { ...LAUNCHER_MODEL_MAX_OUTPUTS },
        // #7878: store identity joins the shape — a same-build same-lane holder
        // serving a DIFFERENT sessions dir is a drift (ladder off, coexist),
        // not a twin (yield/adopt would write our sessions into its store).
        sessionsDir: sessionsDir(),
    };
    // #4762: arm the event-loop wedge detector as EARLY as startServer runs —
    // startup phases (twin probes, engine/storage init, hydrate) carry their
    // own sync-I/O hotspots and a stderr-pipe wedge (#5012 class) can arrive
    // any time logging flows, so arming only after markBootReady left those
    // windows unwatched. configureLogger here mirrors the early-twin path
    // below (idempotent — createEngineContext re-configures the same path);
    // plugin-injection mode never calls startServer, so the host process can
    // still never trip the self-exit.
    const watchLogFile = configureLogger(opts.logFile ?? defaultLogFile());
    armEventLoopWatchdog({
        logFile: watchLogFile,
        version: VERSION,
        onSpawnFailure: (err) => logMsg(opts, "warn", `[event-loop-watchdog] could not arm (${String(err)}) — continuing unwatched (#4762)`),
    });

    // #2412 default-on age cap: one best-effort sweep of the canonical dump
    // dirs at boot — hot-path GC only runs when a dump is WRITTEN, so dumps
    // left by a long-finished capture session need this reaper to free disk
    // (idempotent; the 30 s per-dir throttle makes a contended-start double
    // visit a no-op).
    gcDumpDirsAtBoot();

    const instances = listInstances();
    /** Both pre-persistence twin exits below share this tail: createEngineContext
     *  has not run yet, so its configureLogger call has not happened either —
     *  open the file leg here (mirroring it) so the twin line lands in bili.log
     *  like the late-path twin line, gate on opts.log like every other
     *  startServer line, and drain the stream before exiting or the buffered
     *  line can be lost with the process. */
    const exitBeforePersistence = async (hint: string): Promise<never> => {
        const listenLine = `listen failed: EADDRINUSE listen EADDRINUSE: address already in use ${opts.host}:${opts.port}${hint}`;
        configureLogger(opts.logFile ?? defaultLogFile());
        logMsg(opts, "error", listenLine);
        if (launchToken !== undefined) writeSpawnPortLog(opts.port, `${logTimestamp()} [error] [v=${VERSION}] ${listenLine}`);
        await closeLogger();
        process.exit(eaddrinuseExitCode("twin-collision"));
    };
    const earlyTwin = await findVerifiedSameLaneTwin(
        instances,
        opts.port,
        launcherLane,
        ownFingerprint,
        (entry) => sameInstanceShape(entryShape(entry), ownShape),
        (origin) => probeOwnerInfo(origin),
    );
    if (earlyTwin !== undefined) {
        // #4762: the twin verdict above rested on ONE health probe during
        // classification — a wedged zombie drains probes intermittently, so
        // re-probe at the moment of death and say which case we actually hit.
        const holderFragment = await probeHolderForHint({ origin: holderProbeOrigin(opts.host, opts.port), knownPid: earlyTwin.pid });
        await exitBeforePersistence(` — port ${opts.port} is already served by a same-build bili instance (pid ${earlyTwin.pid}, lane ${launcherLane}) — exiting before persistence initialization instead of hopping: the duplicate loses and the serving instance keeps serving; the next launch will attach to it (#4341/#3044). A spawner reads this exit as an adopt signal and attaches to the serving instance itself (#3654). ${holderFragment}.`);
    }
    // #4977: the verified path above only adopts an occupant that PROVES itself
    // healthy. The complement case — same-build twin marker whose socket still
    // accepts connections but whose health probe is silent (dying or
    // event-loop-wedged, #3654) — used to fall through into persistence init
    // and open index.db under the zombie before the listen failed EADDRINUSE
    // (two-writer window #3923/#3959). Same outcome, decided earlier: once the
    // bind proved the port busy, the late policy classified this exact registry
    // evidence and fail-fast-exited with the identical code.
    // #5018 decision (owner, 2026-10-31): option A — the early adopt-exit wins
    // over #5016's late ladder for this unstamped same-lane corner; the
    // cross-lane squatter form stays ladder-off (lane matching excludes it).
    const presentTwin = await findPresentUnverifiedSameLaneTwin(
        instances,
        opts.port,
        launcherLane,
        ownFingerprint,
        (entry) => sameInstanceShape(entryShape(entry), ownShape),
        (origin) => probeOwnerInfo(origin),
        (origin) => tcpConnectable(origin),
    );
    if (presentTwin !== undefined) {
        await exitBeforePersistence(` — port ${opts.port} is still held by a same-build bili instance (pid ${presentTwin.pid}, lane ${launcherLane}) whose health probe is silent while its socket accepts connections: it is dying or event-loop-wedged (#3654), not serving — exiting before persistence initialization instead of opening index.db under it (#3923/#3959 two-writer window); the spawner reads this exit as an adopt signal and retries once the port frees (#4811/#4977).`);
    }

    const engine = await createEngineContext(opts);
    const { core, config, log, instanceId, instanceStartedAt, proxyWatchers, watcherLastSeen, initialWatcherPid, adminCtx } = engine;

    const dispatch = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
        armRequestWatchdog(req, res, log);
        const connRec = connRecords.get(req.socket);
        if (connRec) {
            connRec.requests++;
            res.on("finish", () => { connRec.lastResponseEndAt = Date.now(); });
        }
        try {
            await handle(req, res, opts, core, config, log, instanceId, instanceStartedAt, proxyWatchers, initialWatcherPid, adminCtx);
        } catch (err) {
            // #4817/#4804: an anchored WS delta continuation whose seam check
            // failed is OWNED by the WS session above — it answers with the
            // client's standard 400 previous_response_not_found frame, clears
            // the checkpoint chain, and the client's full replay re-anchors.
            // Swallowing it into the generic 503 here would retain the
            // checkpoint and loop the client on the same deterministic miss.
            // The rethrow rides ONLY the request the WS session stamped
            // (WS_ANCHORED_REQ_PROP); plain-HTTP lanes keep the 503 shape.
            if (err instanceof SnapshotAnchorFallbackError && (req as unknown as Record<symbol, unknown>)[WS_ANCHORED_REQ_PROP] !== undefined) throw err;
            // #6181 B1/B2: an R3 identity fault (the client declared a
            // snapshot envelope that fails the identity gates) is a HARD 400
            // with the identity marker — NOT the generic 503, NOT a silent
            // raw forward: the host must learn that the envelope is broken.
            // Both lanes rethrow FoundationRejectError into this funnel; it
            // throws before processTurn, so the session is untouched.
            // #7574 item 5: the answer also carries x-bili-msgid-mode: full —
            // the same contract the msgid delta re-anchor 400 in handle.ts used
            // to carry (that refusal was retired with the watermark fastpath,
            // #9435): a rejected identity envelope means "no pin this turn,
            // resend in full form". Clients recover from the status alone
            // today; the header keeps refusals one protocol.
            if (err instanceof FoundationRejectError) {
                if (!res.headersSent) {
                    res.writeHead(400, { "content-type": "application/json", "x-bili-snapshot": "identity", [MSGID_MODE_HEADER]: "full" });
                    res.end(JSON.stringify({ error: { message: err.message, type: "snapshot_identity_fault" } }));
                } else {
                    res.end();
                }
                return;
            }
            // Plugin envelope fault (discussions/7978): malformed envelope
            // or a stale append seq -> hard 400 + x-bili-env-fault. The
            // client keeps its ack (#8738) and re-appends from the retained
            // boundary — a mid-session cmd=create is fenced (2026-12-15).
            if (err instanceof EnvelopeRejectError) {
                // The 400 body goes to the client only — without this line a
                // drifting client (malformed / gate-off / wrong-lane) leaves
                // zero trace in the server log, which is unobservable from
                // the upstream recorder (the field is stripped before the
                // model). reanchor/replay already warn in envelope.ts; this
                // is the single funnel for the rest (gate 2026-12-02, #8117).
                loggerLog("warn", `[envelope][${err.sessionId}] 400 ${err.message}`);
                if (!res.headersSent) {
                    res.writeHead(400, { "content-type": "application/json", [ENV_FAULT_HEADER]: err.fault });
                    res.end(JSON.stringify({ error: { message: err.message, type: err.fault } }));
                } else {
                    res.end();
                }
                return;
            }
            // #6785 ruling 7439-5: a pinned session whose op-log has no
            // healthy point fails the turn — a 500 with the unreadable
            // marker, never the generic forward-on-client-bytes degrade.
            // The no-healthy-flow-point throw site latches
            // metadata.egressFlowUnreadable (retries hit the same error until
            // session-level recovery); the A3 probe-fail throw site
            // (egress-lane-io.ts) deliberately does NOT latch — its reordered-
            // echo divergence is per-turn and self-heals on a conforming turn —
            // so retries there are not guaranteed to hit the same error.
            if (err instanceof EgressAuthorityRejectError) {
                if (!res.headersSent) {
                    res.writeHead(500, { "content-type": "application/json", "x-bili-egress": "unreadable" });
                    res.end(JSON.stringify({ error: { message: err.message, type: "egress_flow_unreadable" } }));
                } else {
                    res.end();
                }
                return;
            }
            // #9434 (rule 0 / #8991): the egress plane is gated ON but no op-log
            // store is available — a deterministic server-side config fault
            // (persistence disabled, sqlite sidecar missing, or a network
            // backend), NOT a transient upstream/transport problem. Loud 500 with
            // egress attribution and a non-retryable class; never the generic 502
            // "acp-proxy failure" below, which would misattribute it and imply a
            // retryable outage (clients would retry-loop a permanent fault).
            if (err instanceof EgressStoreMissingError) {
                loggerLog("error", `[egress] store-missing refusal: ${err.message}${err.stack ? `\n${err.stack}` : ""}`);
                if (!res.headersSent) {
                    res.writeHead(500, { "content-type": "application/json", "x-bili-egress": "store-missing" });
                    res.end(JSON.stringify({ error: { message: err.message, type: "egress_store_missing" } }));
                } else {
                    res.end();
                }
                return;
            }
            // #8098: a server-side egress hard-assertion fired (unauthorized U,
            // a D outside fold/reanchor) — a loud 500, never the generic
            // forward-on-client-bytes degrade.
            if (err instanceof EgressInvariantFaultError) {
                // #8856: the owner's citation-tag assertion is a hard invariant — a
                // breach means a flow row's bytes carry no acp tag (or one whose rid
                // != the row's rid). This branch returns BEFORE the generic error log
                // below, so without this line a systematic assertion regression would
                // 500 every turn with zero server trace (the client sees a clean 500,
                // but there is nothing to diagnose). Mirrors the EnvelopeReject
                // observability gate above (#8117); err.message already carries the
                // session id (egress-record.ts assert/stamp throw sites).
                loggerLog("error", `[egress] citation-tag invariant breach: ${err.message}${err.stack ? `\n${err.stack}` : ""}`);
                if (!res.headersSent) {
                    res.writeHead(500, { "content-type": "application/json", "x-bili-egress": "invariant" });
                    res.end(JSON.stringify({ error: { message: err.message, type: "egress_invariant_fault" } }));
                } else {
                    res.end();
                }
                return;
            }
            // #8966: the incremental-resend arm is ENGAGED (the probe located a
            // rid anchor) but the ledger assembly failed — a loud 500, never the
            // generic forward-on-client-bytes degrade. The arm has NO fallback by
            // design (AGENTS.md rule 0), so this is the intended error surface;
            // mirrors the egress hard-failure handlers above.
            if (err instanceof IncrementalResendError) {
                loggerLog("error", `[egress] incremental-resend assembly failed: ${err.message}${err.stack ? `\n${err.stack}` : ""}`);
                if (!res.headersSent) {
                    res.writeHead(500, { "content-type": "application/json", "x-bili-egress": "incremental" });
                    res.end(JSON.stringify({ error: { message: err.message, type: "egress_incremental_failed" } }));
                } else {
                    res.end();
                }
                return;
            }
            // #8991 MAJOR-1: the streaming read DISCARDED the request body
            // prefix after the incremental anchor was confirmed, and a later
            // consumer needed the discarded bytes (full re-parse, materialize,
            // or a not-armed fallback). The bytes are gone — retrying can never
            // succeed — so this is a HARD 400 (client-body condition,
            // non-retryable), never the retryable 502/503 class the generic
            // funnel would produce. Mirrors the typed-error branches above
            // (rule 0: loud, no silent fallback).
            if (err instanceof DiscardedBodyError) {
                loggerLog("warn", `[egress] discarded-body read: ${err.message}`);
                if (!res.headersSent) {
                    res.writeHead(400, { "content-type": "application/json", "x-bili-egress": "discarded" });
                    res.end(JSON.stringify({ error: { message: err.message, type: "egress_discarded_body" } }));
                } else {
                    res.end();
                }
                return;
            }
            // #9061 batch-3 (rule 0 — 兜底移除): an eg-mode reply-recording fault
            // (marked at its throw site via markEgressRecordingFault) is a hard
            // fault — a loud 500 with egress attribution, never the generic 502
            // "acp-proxy failure" below that misattributes it to upstream/transport.
            // The marker is set inside eg-mode catches and at the applyRanges fold-booking
            // site (stream.ts, #9501; egress-authority sessions only). The relay re-throws
            // marked faults only under egressPlaneGateOn(), so this branch is reached only
            // with the egress gate ON. Mirrors the EgressInvariantFaultError branch.
            if (isEgressRecordingFault(err)) {
                loggerLog("error", `[egress] reply recording fault: ${err instanceof Error ? err.message : String(err)}${err instanceof Error && err.stack ? `\n${err.stack}` : ""}`);
                if (!res.headersSent) {
                    res.writeHead(500, { "content-type": "application/json", "x-bili-egress": "recording" });
                    res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err), type: "egress_recording_fault" } }));
                } else {
                    res.end();
                }
                return;
            }
            // #9130 (owner ruling "不要留活口"): a full-table load of egress_flow /
            // egress_block_flow is forbidden — the assertion is a hard fault, answered
            // loudly with egress attribution instead of the generic 502 below that would
            // misattribute it to upstream/transport. Mirrors the sibling branches.
            if (err instanceof EgressFullTableLoadError) {
                loggerLog("error", "[egress] full-table-load assertion: " + err.message);
                if (!res.headersSent) {
                    res.writeHead(500, { "content-type": "application/json", "x-bili-egress": "full-table-load" });
                    res.end(JSON.stringify({ error: { message: err.message, type: "egress_full_table_load" } }));
                } else {
                    res.end();
                }
                return;
            }
            const msg = String(err);
            const e = err as { name?: string; message?: string };
            // #411: a client cancel aborts the upstream fetch via
            // res.on("close") — normal agent behavior, not a proxy failure.
            // With the client already gone it is logged as info instead of
            // feeding the context-free [error] AbortError storm.
            const clientAbort = (e?.name === "AbortError" || /abort/i.test(String(e?.message ?? ""))) && (res.destroyed || res.writableEnded);
            if (clientAbort) log("info", `client aborted mid-stream: ${msg}`);
            // #2465/#5663: classified transport deaths are already fully described on
            // one line (kind/code/errno/syscall/address/hint) — stack frames were pure
            // noise in field EHOSTUNREACH storms (305 failures × 7).
            else if (err instanceof Error && (err as Error & { biliTransportFailure?: boolean }).biliTransportFailure === true) log("error", msg);
            // #4254: a deliberate circuit-breaker fail-fast logs nothing here — the
            // throttled [warn] at the throw site is the canonical record, so one dead
            // upstream stops re-emitting a per-request [error]+stack on every round.
            else if (!isExpectedFailFast(err)) {
                // #806: cap-include the stack on hard failures — the bare message
                // gave no clue where the handler died (wedged-request forensics).
                if (err instanceof Error && err.stack) log("error", `${msg}\n${err.stack.split("\n").slice(1, 8).join("\n")}`);
                else log("error", msg);
            }
            if (!res.headersSent) {
                // #4254: shared egress builder (startServer + inline engine render
                // identically) — informative `error`, 503+Retry-After for a
                // circuit-open fail-fast, additive structured diag.
                const { status, headers, body } = buildProxyFailureResponse(msg, err);
                res.writeHead(status, headers);
                res.end(body);
            } else {
                res.end();
            }
        }
    };
    const server = http.createServer(dispatch);
    // Generic WebSocket bridge: protocol codecs claim upgrades here (#1467
    // phase-2 shell); the Responses codec is the first (and currently only)
    // entry. Unclaimed upgrades still fall through to the 426 contract below.
    const wsUpgrade = installWebSocketBridge(server, dispatch, log, [responsesCodec, codexResponsesCodec], (url) => resolveProxyDecision(opts.routes, opts.proxy, url, opts.proxyFallback).proxy !== undefined, instanceId);
    // Unclaimed upgrades retain the immediate HTTP fallback contract.
    // An explicit 'upgrade' listener is
    // required: without one Node's behavior is version-dependent (some
    // versions destroy the socket with no response), delaying clients with
    // built-in fast-fallback (e.g. Codex) that need a clean 426 to switch to
    // HTTP POST immediately.
    server.on("upgrade", (req, socket, head) => {
        if (wsUpgrade(req, socket, head)) return;
        log("info", `[ws] rejected ${req.method} ${maskUrlsInText(req.url ?? "")} host=${req.headers.host ? maskHostPortForLog(req.headers.host) : "?"} with 426`);
        socket.on("error", () => {}); // client may vanish mid-write; don't let ECONNRESET crash the process
        const body = JSON.stringify({ error: "WebSocket upgrades are not supported; use HTTP POST" });
        socket.end(
            "HTTP/1.1 426 Upgrade Required\r\n" +
                "Connection: close\r\n" +
                "Content-Type: application/json\r\n" +
                `Content-Length: ${Buffer.byteLength(body)}\r\n` +
                "\r\n" +
                body,
        );
    });
    // #1452: explicit keep-alive idle budget. Node's implicit default is
    // 5000ms; the default here matches it exactly (zero behavior change), but
    // the knob exists so pooled clients can deliberately extend or shorten the
    // reuse window instead of guessing at Node internals.
    const keepAliveTimeoutMs = knobKeepAliveTimeoutMs();
    server.keepAliveTimeout = keepAliveTimeoutMs;
    // #1529: terminal backstop for the clientError drain path. After the bail
    // end(), a peer that never sends FIN holds the socket half-open on our
    // side indefinitely (the kat reaper keys off completed responses; Node
    // enables no SO_KEEPALIVE by default). Destroy after this much post-bail
    // silence instead. Safe against the #1452 RST signature: resume() has
    // drained the recv buffer for the whole window, so no unread residual
    // bytes ride the destroy. 0 restores hold-until-peer-death (status quo).
    const clientErrorBackstopMs = knobClientErrorBackstopMs();
    log("info", `[conn] keepAliveTimeout=${keepAliveTimeoutMs}ms clientErrorBackstop=${clientErrorBackstopMs}ms`);
    // #1714: BILI_STREAM_STALL_MS is retired (#1706 incident: a stale 400ms
    // export turned every thinking-phase silence into a false truncation).
    // The value is now ignored; name it once at startup so stale shell exports
    // announce themselves instead of silently dying.
    const retiredStallEnv = process.env.BILI_STREAM_STALL_MS;
    if (retiredStallEnv !== undefined && retiredStallEnv.trim() !== "") {
        log("warn", `[config] BILI_STREAM_STALL_MS=${retiredStallEnv} is no longer read (#1714) — ignored; upstream silence is bounded by the ${Math.round(upstreamTimeoutMs() / 60000)}-minute idle budget (BILI_UPSTREAM_TIMEOUT_MS)`);
    }
    // #1452: per-connection lifecycle ledger — turns "which side closed this
    // socket, and why" from forensic inference into one debug line per
    // connection (zero payload content). reason=destroyed means nobody ended
    // the socket deliberately: every intentional destroy path carries its own
    // dedicated log marker to correlate against.
    interface ConnRecord {
        id: number;
        kind: "tls" | "tcp";
        openedAt: number;
        requests: number;
        lastResponseEndAt: number | null;
        errored: string | null;
        serverEndAt: number | null;
        peerFinAt: number | null;
        /** #1529: the clientError drain disposition owns this socket (idempotence guard). */
        drainArmed: boolean;
        /** #1529: performance.now() when the post-bail backstop destroyed the socket (peer never FINned). */
        backstopAt: number | null;
        /** #1982: server-side end() was called on this socket (destroySoon stamp; distinguishes it from bare destroys). */
        ended: boolean;
        /** #1982: TLS handshake completed (plain-TCP legs start true — nothing to wait for). */
        secured: boolean;
        /** #1982: the other leg of a MITM connection (raw TCP ↔ terminated TLS); null elsewhere. */
        paired: ConnRecord | null;
        /** #1982: performance.now() when the post-response linger backstop destroyed the socket (peer never FINned). */
        lingerBackstopAt: number | null;
        /** #2895: the self-restart force-close owns this socket — classify as intentional (never ABORTIVE) and bypass the post-response linger arm. */
        restartForced: boolean;
    }
    const connRecords = new Map<net.Socket, ConnRecord>();
    let connSeq = 0;
    // #1982: turn the proxy-initiated post-response close from abortive into
    // graceful. Node's destroySoon() — the Connection: close disposition in
    // resOnFinish — calls end() then destroy() on the SAME TICK (for flushed
    // responses writableFinished is already true, so destroy is not deferred),
    // while the response tail / TLS close_notify may still be unACKed in
    // flight. A kernel closing an fd with unacked send bytes (or unread recv
    // residual) answers RST instead of FIN; pooled downstream clients surface
    // it as ECONNRESET (#1982: 196 occurrences measured over two weeks on a
    // Windows downstream, two of them crashing its process).
    // Detection: end() is intercepted to stamp rec.ended — prefinish cannot be
    // used (it fires async, AFTER the same-tick destroy). The peer's close
    // signal (a TCP FIN, or a TLS close_notify that can only follow ours) is
    // proof our last byte was received+ACKed — it cannot be sent before
    // processing ours — so: intercept the destroy, resume() to drain the recv
    // side, wait for that signal, then destroy; a silent peer costs at most
    // one fd for the budget window (backstop). Plain-TCP and MITM TLS legs
    // share the same destroySoon race and get the same treatment.
    // Deliberately NOT applied to: error-driven destroys (the peer is already
    // gone — nothing left to protect), pre-handshake teardown, sockets owned
    // by the clientError drain (#1529), and bare destroys without end() (kat
    // reaper on idle sockets — empty queues, already clean).
    const installPostResponseLinger = (socket: net.Socket, rec: ConnRecord): void => {
        let armed = false;
        let backstopTimer: ReturnType<typeof setTimeout> | undefined;
        const origDestroy = socket.destroy.bind(socket);
        // Node's end() overloads don't compose under .call; flatten to one
        // signature at this interception boundary (all three call shapes covered).
        // bind() is load-bearing: called unbound, Socket.end reads
        // this._writableState off undefined (crash inside destroySoon).
        const origEnd = socket.end.bind(socket) as unknown as (chunk?: string | Uint8Array, enc?: BufferEncoding, cb?: () => void) => typeof socket;
        const wrappedEnd = (chunk?: string | Uint8Array, encOrCb?: BufferEncoding | (() => void), cb?: () => void): typeof socket => {
            rec.ended = true;
            if (typeof encOrCb === "function") return origEnd(chunk, undefined, encOrCb);
            return origEnd(chunk, encOrCb, cb);
        };
        Object.defineProperty(socket, "end", { value: wrappedEnd, writable: true, configurable: true });
        const finishLinger = (why: "peer-fin" | "backstop" | "error"): void => {
            if (!armed) return;
            armed = false;
            if (backstopTimer) clearTimeout(backstopTimer);
            if (socket.destroyed) return;
            if (why === "backstop") {
                rec.lingerBackstopAt = performance.now();
                log("warn", `[conn#${rec.id}] ${rec.kind} linger backstop: no peer close signal ${knobPostResponseLingerMs()}ms after post-response close — destroying (peer may see RST/ECONNRESET)`);
            } else if (why === "peer-fin") {
                log("debug", `[conn#${rec.id}] ${rec.kind} linger complete: peer close signal received — closing cleanly`);
            }
            origDestroy();
        };
        const wrappedDestroy = (err?: Error): net.Socket => {
            // #2895: the self-restart force-close owns this socket — it must cut
            // through the linger arm too: an armed backstop's budget (default
            // 5s) outruns the restart's 1s force-close grace, so a mid-linger
            // socket would survive both closeAllConnections() and the seam and
            // re-create the "connections stuck" abort (#2895 residual).
            if (rec.restartForced) {
                if (armed) {
                    armed = false;
                    if (backstopTimer) clearTimeout(backstopTimer);
                }
                return origDestroy(err);
            }
            if (armed) return socket;
            if (err || rec.errored !== null || rec.drainArmed || !rec.secured || !rec.ended || rec.lastResponseEndAt === null) {
                return origDestroy(err);
            }
            // Peer closed first: its FIN already proved delivery, so the destroy
            // is clean — and waiting for an 'end' that already fired would only
            // dead-lock into the backstop.
            if (rec.peerFinAt !== null || socket.readableEnded) {
                return origDestroy();
            }
            armed = true;
            log("info", `[conn#${rec.id}] ${rec.kind} post-response close: lingering for peer close signal (budget ${knobPostResponseLingerMs()}ms)`);
            // http leaves the socket paused between requests; without resume()
            // the peer's EOF would never reach us and every linger would run
            // out on the backstop. Draining also removes unread recv residual
            // (the Linux RST trigger) across the whole window.
            socket.resume();
            socket.once("end", () => finishLinger("peer-fin"));
            socket.once("error", () => finishLinger("error"));
            backstopTimer = setTimeout(() => finishLinger("backstop"), knobPostResponseLingerMs());
            backstopTimer.unref?.();
            return socket;
        };
        Object.defineProperty(socket, "destroy", { value: wrappedDestroy, writable: true, configurable: true });
    };
    server.on("connection", (socket) => {
        const rec: ConnRecord = {
            id: ++connSeq,
            kind: socket instanceof tls.TLSSocket ? "tls" : "tcp",
            openedAt: Date.now(),
            requests: 0,
            lastResponseEndAt: null,
            errored: null,
            serverEndAt: null,
            peerFinAt: null,
            drainArmed: false,
            backstopAt: null,
            ended: false,
            secured: !(socket instanceof tls.TLSSocket),
            paired: null,
            lingerBackstopAt: null,
            restartForced: false,
        };
        connRecords.set(socket, rec);
        if (socket instanceof tls.TLSSocket) {
            socket.once("secure", () => { rec.secured = true; });
            // doMitm stamps the raw TCP leg onto the TLS socket; pair the two
            // ledger records (raw leg always arrives first — real accept) so
            // each leg's close classifies with knowledge of the other.
            const rawLeg = (socket as unknown as Record<string, unknown>)[MITM_RAW_SOCKET_KEY] as net.Socket | undefined;
            const rawRec = rawLeg ? connRecords.get(rawLeg) : undefined;
            if (rawRec) {
                rec.paired = rawRec;
                rawRec.paired = rec;
            }
        }
        // prefinish fires when end() fully flushes — never on destroy(). That
        // makes it the reliable "server-initiated close" marker without patching
        // the socket object. performance.now() (µs) rather than Date.now():
        // both sides routinely close within the same millisecond — the receiver
        // of a FIN reacts by ending its own side — so only sub-ms resolution
        // preserves the causal order that decides who initiated (#1452).
        // Under load the clock's effective resolution can coarsen below the
        // end→prefinish gap, so both markers may come out EQUAL. Every
        // post-response prefinish producer is causally downstream of the peer
        // FIN read (socketOnEnd → end()), so a tie means peer-fin-first or
        // indistinguishable from it — classified as peer-fin via `<=` below
        // (a strict `<` mislabeled these as server-end, #1562).
        socket.on("prefinish", () => { rec.serverEndAt = performance.now(); });
        socket.on("end", () => { rec.peerFinAt = performance.now(); });
        socket.on("error", (err) => {
            const code = (err as NodeJS.ErrnoException).code;
            rec.errored = code ?? err.message;
        });
        socket.on("close", () => {
            connRecords.delete(socket);
            const now = Date.now();
            // Node's keep-alive reaper destroys() idle sockets — no prefinish,
            // no end (measured on v22: the server side sees only close, the
            // peer gets a clean FIN). So idle-timeout keys off the response
            // budget rather than the end marker; the requests>0 guard keeps
            // request-less closes out (the reaper only arms post-response).
            const idleForBudget = rec.requests > 0 && rec.lastResponseEndAt !== null && now - rec.lastResponseEndAt >= keepAliveTimeoutMs;
            // #1982: the raw TCP leg of a MITM connection is structurally
            // destroyed by Node's TLSWrap.close() even when the TLS leg closed
            // fully gracefully — classify it by what its PAIRED tls leg did
            // instead of reporting a false abortive "destroyed".
            const pairedClean = rec.paired !== null && rec.paired.secured && rec.paired.errored === null && rec.paired.lingerBackstopAt === null;
            const reason = rec.restartForced
                ? "restart-force-close"
                : rec.backstopAt !== null
                    ? "clienterror-backstop"
                    : rec.lingerBackstopAt !== null
                        ? "linger-backstop"
                        : rec.errored
                            ? `error(${rec.errored})`
                            : rec.kind === "tcp" && rec.paired !== null
                                ? (pairedClean ? "paired-clean" : "destroyed")
                                : rec.peerFinAt !== null && (rec.serverEndAt === null || rec.peerFinAt <= rec.serverEndAt)
                                    ? "peer-fin"
                                    : idleForBudget
                                        ? "idle-timeout"
                                        : rec.serverEndAt !== null
                                            ? "server-end"
                                            : "destroyed";
            // #1982: a bare "destroyed" means nobody ended the socket and no
            // other marker explains the close — the fd went away possibly with
            // bytes still in flight, i.e. the peer may have seen RST/ECONNRESET.
            // Elevate to warn (was debug) so a downstream "RST at T" report
            // reconciles against this line directly (#1982 request 2); every
            // intentional path carries its own dedicated marker above.
            if (reason === "destroyed") {
                log("warn", `[conn#${rec.id}] ${rec.kind} closed reason=destroyed age=${now - rec.openedAt}ms reqs=${rec.requests} [ABORTIVE — peer may see RST/ECONNRESET]`);
            } else {
                log("debug", `[conn#${rec.id}] ${rec.kind} closed reason=${reason} age=${now - rec.openedAt}ms reqs=${rec.requests}`);
            }
        });
        installPostResponseLinger(socket, rec);
    });
    // #2895: force-close seam for the self-restart handover (#811). The
    // restart flow calls it right after closeAllConnections(), once in-flight
    // has hit zero: everything still in the ledger at that moment is an idle
    // tunnel / claimed upgrade carrying no model data — clients reconnect once
    // the replacement binds the same port (#806 verified recovery). Stamping
    // restartForced keeps the close classified as intentional (not the
    // ABORTIVE warn) and bypasses the post-response linger arm, whose 5s
    // budget would outrun the restart's 1s force-close grace.
    const forceCloseLingeringSockets = (): number => {
        let n = 0;
        for (const [socket, rec] of [...connRecords]) {
            rec.restartForced = true;
            socket.destroy();
            n++;
        }
        return n;
    };
    (server as RestartCapableServer)[RESTART_FORCE_CLOSE_KEY] = forceCloseLingeringSockets;
    // #4380: the linger wrap above defers socket.destroy() for
    // completed-response sockets, which silently defeats
    // server.closeAllConnections() — the API's contract is "cut every
    // tracked connection NOW", but idle keep-alive pooled sockets sit in
    // the #2895 off-parser class node's own iteration never reaches: they
    // only die when the peer's pool expires (~3s measured, linger budget
    // 5s default). Every startServer/close cycle in embedded use (test
    // teardown, graceful shutdown) paid that per stop — measured as
    // minutes of pure wall time across the CI suite. Cut exactly the
    // linger-protected class (completed at least one response, never
    // errored): stamp the #2895 intentional-cut marker and destroy via the
    // ledger, then delegate to the original for anything node tracks that
    // the ledger never recorded. Sockets that never completed a response
    // (held CONNECT tunnels, claimed upgrades) stay untouched here — plain
    // closeAllConnections() still cannot cut those (#2895 semantics,
    // pinned by the auto-restart repro); the restart force-close seam owns
    // them, as before.
    const origCloseAllConnections = server.closeAllConnections?.bind(server);
    if (origCloseAllConnections !== undefined) {
        server.closeAllConnections = () => {
            for (const [socket, rec] of [...connRecords]) {
                if (rec.lastResponseEndAt === null || rec.errored !== null) continue;
                rec.restartForced = true;
                socket.destroy();
            }
            origCloseAllConnections();
        };
    }
    // #1452: Node's default client-error disposition (no listener) writes a
    // bare `HTTP/1.1 400 Bad Request` / Connection: close reply and then
    // destroys the socket (measured Linux/Node 25). Depending on platform
    // and residual kernel recv-buffer state, that destroy surfaces as RST
    // (peer reads ECONNRESET — the #1452 incident signature) or strands the
    // peer's pooled connection with neither FIN nor RST ever (verified
    // matrix; Node 22/Linux measures as the strand case). We replace all of
    // it with drain-then-end: an immediate clean FIN, never destroy a
    // data-bearing socket. Wire delta vs Node default: a malformed request
    // gets a FIN instead of a 400 — intentional (unparseable input; PR
    // #1528 discloses it). One handler covers both plain TCP and MITM TLS
    // legs: the MITM socket enters through this same server instance.
    server.on("clientError", (err, socket) => {
        if (socket.destroyed) return;
        // Further parse failures on the same socket must not stack listeners
        // or timers — the first disposition owns the socket (#1529).
        const rec = socket instanceof net.Socket ? connRecords.get(socket) : undefined;
        if (rec?.drainArmed) return;
        if (rec) rec.drainArmed = true;
        log("warn", `[conn] clientError: ${err.message} — draining then closing`);
        socket.on("error", () => {});
        socket.resume();
        socket.once("end", () => socket.end());
        const bail = setTimeout(() => {
            if (socket.destroyed || socket.writableEnded) return;
            socket.end();
            // #1529: a peer that never FINs after our end() holds the socket
            // half-open on our side indefinitely — the kat reaper keys off
            // completed responses and Node enables no SO_KEEPALIVE. Terminal
            // backstop: resume() has drained the recv buffer for the whole
            // window, so the destroy carries no unread residual bytes and
            // cannot surface as the #1452 RST signature.
            if (clientErrorBackstopMs > 0) {
                const backstop = setTimeout(() => {
                    if (socket.destroyed || socket.readableEnded) return;
                    if (rec) {
                        rec.backstopAt = performance.now();
                        log("warn", `[conn#${rec.id}] clientError backstop: no peer FIN ${clientErrorBackstopMs}ms after drain-end — destroying`);
                    } else {
                        log("warn", `[conn] clientError backstop: no peer FIN ${clientErrorBackstopMs}ms after drain-end — destroying`);
                    }
                    socket.destroy();
                }, clientErrorBackstopMs);
                backstop.unref?.();
            }
        }, 300);
        bail.unref?.();
    });
    // #1452: long-lived-process exposure telemetry — both incidents died
    // inside one 36.7h process while fresh processes stayed clean under
    // higher load; fd/connection-table drift was unfalsifiable without
    // periodic ground truth. One info line per interval, zero payload.
    const exposureIntervalMs = knobExposureLogIntervalMs();
    if (exposureIntervalMs > 0) {
        const exposureStartedAt = Date.now();
        const exposureTimer = setInterval(() => {
            const handles = process.getActiveResourcesInfo();
            const tcpHandles = handles.reduce((n, h) => n + (h === "TCPWrap" || h === "TLSSocket" ? 1 : 0), 0);
            log("info", `[exposure] uptime=${Math.round(((Date.now() - exposureStartedAt) / 3_600_000) * 10) / 10}h liveConns=${connRecords.size} tcpHandles=${tcpHandles} handles=${handles.length} sessions=${listSessions().length} blindTunnels=${liveBlindTunnels()} inFlight=${totalInFlight()}`);
        }, exposureIntervalMs);
        exposureTimer.unref?.();
    }
    setMaskHostsEnabled(opts.maskHosts ?? true);
    if (opts.mitm.enabled) {
        // Non-loopback bind (--host 0.0.0.0 / LAN IP) opts into serving
        // remote clients: CONNECT is then allowed for non-loopback clients
        // (whitelisted model hosts only — see setupMitm). Loopback binds
        // keep the strict loopback-only CONNECT gate (#240).
        const allowRemoteConnect = opts.host === "0.0.0.0" || opts.host === "::" || !isLoopbackAddress(opts.host);
        // #1012: blind tunnels are client AUX traffic (MCP/web), not model
        // egress — they resolve with the aux fallback so the launcher-forwarded
        // user proxy (BILI_INHERITED_*) applies here and ONLY here; the model
        // paths below keep the clean-env direct semantics (e1c6c92).
        setupMitm(server, opts.mitm.domains, (msg) => log("info", msg), (host) => resolveProxy(opts.routes, opts.proxy, `https://${host}`, opts.auxProxyFallback ?? opts.proxyFallback), allowRemoteConnect);
    }
    // Launcher mode handshake (#407): the child self-binds and retries on
    // EADDRINUSE instead of dying, reporting the real origin via the instance
    // file (launchToken match). Manual `bili start` keeps fail-fast semantics.
    // #964: BILI_STRICT_PORT (claude SessionStart hook) opts OUT of the retry
    // — the native posture dials a static baked-in URL, so a port-hop
    // "success" would strand every model request on the dead original port.
    const strictPort = process.env.BILI_STRICT_PORT === "1";
    // #3044: a self-restart replacement must own exactly the port its
    // predecessor freed — it fails fast instead of inheriting the +1 ladder
    // (hopping strands it serving no client while the old instance keeps the
    // real port: the orphan leak #3044 reports).
    const upgradeReplacement = process.env[UPGRADE_REPLACEMENT_ENV] === "1";
    const MAX_LISTEN_ATTEMPTS = 17;
    let listenAttempts = 0;
    let lastTriedPort = opts.port;
    // #1723 (#1660 follow-up): the upgrade-restart overlap. The launcher spawns
    // this child while the OLD build's instance of the same lane is still
    // draining (its host is exiting; the flush frees the port within seconds).
    // Laddering +1 there is what ratchets the sticky port up one slot per
    // auto-update forever. When EADDRINUSE hits a port held by a same-lane
    // predecessor running DIFFERENT code, rebind the SAME port on a tick until
    // it releases — bounded, so a holder that never leaves falls through to
    // the plain ladder (today's behavior) after the budget is spent.
    const PREDECESSOR_WAIT_TICKS = 10;
    const PREDECESSOR_WAIT_MS = 500;
    let predecessorTicksLeft = PREDECESSOR_WAIT_TICKS;
    let predecessorWaitAnnounced = false;
    // #4125: a strictly NEWER same-lane build holding our target port is not
    // a "predecessor being replaced by an upgrade" — nothing is draining there,
    // and laddering would fork the lane into a dual instance behind a port
    // nobody routes to anymore (the two-install deadlock: the spawner's attach
    // gate rejects the holder's foreign bytes, #3544 rotation only reaches
    // strictly OLDER residents, and every new spawn loses the bind race). On
    // confirmation the child exits with the #3654 adoption signal so the
    // spawner rides the newer build. Probed once PER PORT and then cached
    // (confirmed = {pid, version}, denied = null): a denial on port N says
    // nothing about port N+1. Manual starts (no launch token) keep their legacy
    // ladder semantics — only a spawner honors the adoption exit code — and so
    // does an upgrade-replacement (its spawner owns the drain wait, never an
    // adoption).
    const newerHolderByPort = new Map<number, { pid: number; version: string } | null>();
    const findNewerSameLaneHolder = async (port: number): Promise<{ pid: number; version: string } | null> => {
        const cached = newerHolderByPort.get(port);
        if (cached !== undefined) return cached;
        let found: { pid: number; version: string } | null = null;
        if (launchToken !== undefined && !upgradeReplacement && launcherLane !== undefined && ownFingerprint !== undefined) {
            for (const entry of listInstances()) {
                if (entry.port !== port || entry.lane !== launcherLane) continue;
                if (entry.portReleasedAt !== undefined || !isPidAlive(entry.pid)) continue;
                if (entry.codeFingerprint === ownFingerprint) continue; // twin/drifted paths own those
                if (!sameInstanceShape(entryShape(entry), ownShape)) continue;
                // Positive proof only: the live listener must answer health as
                // EXACTLY the registry entry's claimed pid AND report a build
                // strictly newer than ours (#4982 discipline).
                const info = await probeOwnerInfo(entry.origin);
                if (info?.pid === entry.pid && info.version !== undefined && isVersionNewer(info.version, VERSION)) {
                    found = { pid: entry.pid, version: info.version };
                    break;
                }
            }
        }
        newerHolderByPort.set(port, found);
        return found;
    };
    // #3923: per-session writer marker (session-level split-brain visibility) —
    // wired in announceListening, disposed on graceful shutdown.
    let servedWriter: ServedMarkerWriter | undefined;
    const sameLanePredecessorHolds = (port: number): boolean => {
        const pred = findSameLanePredecessor(listInstances(), port, launcherLane, ownFingerprint);
        if (pred && !predecessorWaitAnnounced) {
            predecessorWaitAnnounced = true;
            log("warn", `port ${port} held by a same-lane predecessor (pid ${pred.pid}, different build) — waiting up to ${Math.round((PREDECESSOR_WAIT_TICKS * PREDECESSOR_WAIT_MS) / 1000)}s for it to release instead of drifting`);
        }
        return pred !== undefined;
    };
    // Discovery origin local MCP shells dial: collapse wildcard
    // binds to loopback (localhost may resolve to ::1, where an
    // IPv4-only listener is absent) and bracket bare IPv6 literals
    // so the file always holds a valid URL.
    const boundOrigin = (actualPort: number): string => {
        const originHost = opts.host === "0.0.0.0" || opts.host === "::" || opts.host === "localhost" ? "127.0.0.1" : opts.host.includes(":") && !opts.host.startsWith("[") ? `[${opts.host}]` : opts.host;
        return `http://${originHost}:${actualPort}`;
    };
    const announceListening = async (): Promise<void> => {
        // #2941: closed between bind and announce (fast exit, test teardown) —
        // announcing would register a dead listener under the configured port
        // (port 0 → bogus http://host:0 banners/registry records); skip entirely.
        if (server.address() === null) return;
        const actualPort = (server.address() as { port: number }).port;
        const nonLoopbackBind = opts.host === "0.0.0.0" || opts.host === "::" || !isLoopbackAddress(opts.host);
        // Honest bind display: a wildcard bind shows as 0.0.0.0 (the user
        // chose to expose the proxy — hiding it behind "localhost" made
        // remote setups look broken in the log, see #240).
        const displayHost = nonLoopbackBind ? opts.host : opts.host === "0.0.0.0" ? "localhost" : opts.host;
        const origin = boundOrigin(actualPort);
        const instanceRecord: ProxyInstanceFile = {
            origin,
            instanceId,
            pid: process.pid,
            startedAt: instanceStartedAt,
            host: opts.host,
            port: actualPort,
            passthrough: opts.passthrough,
            mitmDomains: opts.mitm.enabled ? opts.mitm.domains : [],
            modelWindows: { ...LAUNCHER_MODEL_WINDOWS },
            modelMaxOutputs: Object.keys(LAUNCHER_MODEL_MAX_OUTPUTS).length > 0 ? { ...LAUNCHER_MODEL_MAX_OUTPUTS } : undefined,
            launchToken: launchToken || undefined,
            lane: launcherLane,
            codeFingerprint: ownFingerprint,
        };
        try {
            fs.mkdirSync(stateDir(), { recursive: true });
            // #2265: simhash chain-alignment adoption (identity ladder rung 2)
            //  — on by default; affinitySimhash: false / BILI_AFFINITY_SIMHASH=0
            //  restores the pre-#2265 exact-hash-only resolution (hot kill-switch).
            setSimhashAdoptionEnabled(opts.affinitySimhash ?? true);
            hydratePrefixAffinity();
            // #2941: never clobber a live pointer on this port — a foreign
            // instance health-verified as serving here keeps it; our registry
            // entry below still records us for lane-aware discovery.
            const guard = await mayClobberPointer({
                candidateOrigin: origin,
                candidateInstanceId: instanceId,
                read: readProxyInstanceFile,
                isAlive: isPidAlive,
                healthOf: probeOwnerInfo,
            });
            if (guard.allow) {
                atomicWriteInstanceFile(instanceRecord);
            } else if (guard.holder !== undefined) {
                log("warn", `[pointer] keeping proxy-origin held by live instance ${guard.holder.instanceId.slice(0, 8)} (pid ${guard.holder.pid}, ${guard.holder.origin}) on this port — refusing to clobber a live pointer (#2941)`);
            }
        } catch {
            // best-effort discovery hint for host-spawned MCP shells
        }
        // #1232: the registry marker carries the same identity (minus the
        // launcher-private launchToken) so lane-aware attach discovery and
        // the #394 warning can reason about EVERY live instance — the single
        // proxy-origin file only reflects the last writer.
        // #5046: carry the resolved sessions dir on the REGISTRY marker only
        // (not the proxy-origin file) so the #394 warning can judge by
        // directory — a lane-overlapping peer with a different dir shares no
        // state and must not get the "stop one" advice.
        const registryRecord = { ...instanceRecord, sessionsDir: sessionsDir() };
        delete registryRecord.launchToken;
        const warnedAtRegistration = registerInstanceAndWarn(
            registryRecord,
            (msg) => log("warn", `[instances] ${msg}`),
            (msg) => log("info", `[instances] ${msg}`),
        );
        // #2401: registration warns the late starter only — a resident that is
        // ALREADY serving stays blind to a peer appearing later (the exact
        // dual-generation shape behind the stale-serving report). Rescan the
        // liveness registry on a slow unref'd tick; warn once per peer.
        {
            const warnedPeers = new Set<string>(warnedAtRegistration);
            const peerRescanMs = 60_000;
            const peerTimer = setInterval(() => {
                for (const id of warnOnNewPeers(
                    { instanceId, lane: launcherLane, sessionsDir: sessionsDir() },
                    warnedPeers,
                    (msg) => log("warn", `[instances] ${msg}`),
                    (msg) => log("info", `[instances] ${msg}`),
                )) {
                    warnedPeers.add(id);
                }
            }, peerRescanMs);
            peerTimer.unref?.();
        }
        // #3923: per-session writer marker — the machine-level warnings above
        // stay as-is; this adds SESSION-level visibility: when another live
        // instance commits state for the same conversation, both sides are
        // named in a [split-brain] error line instead of requiring a manual
        // [v=…] diff of the shared log. Pure observability (served-markers.ts).
        {
            const markerDir = writerMarkerDir(stateDir());
            servedWriter = createServedMarkerWriter(
                { instanceId, pid: process.pid, origin, version: VERSION, lane: launcherLane, startedAt: processStartMs(Date.now()) },
                markerDir,
                (level, msg) => log(level, msg),
                {
                    // #3923/#3959: in-memory peek only — the commit listener
                    // fires on save, so the session is already resident.
                    resolveTitle: (id): string | undefined => {
                        const meta = peekSession(id)?.metadata;
                        const hostTitle = meta?.hostTitle;
                        if (typeof hostTitle === "string" && hostTitle !== "") return hostTitle;
                        const title = meta?.title;
                        return typeof title === "string" && title !== "" ? title : undefined;
                    },
                    onContest: recordSplitBrainContest,
                },
            );
            reapStaleWriterMarkers(markerDir, Date.now());
            // #4626: a surfaced verdict re-evaluates against CURRENT marker
            // evidence at every status read — the accused peer's own marker,
            // judged by the same "still contests" definition as detection, so
            // the restart-handover notice clears itself once the peer
            // PROVABLY stops; an unreadable marker fails closed (keeps it).
            registerSplitBrainEvidenceCheck((contest) =>
                peerStillContests(markerDir, instanceId, contest.peer.instanceId, contest.sessionId, Date.now()));
            setGlobalSessionCommitListener((id) => servedWriter?.noteServed(id));
        }
        const nOverrides = Object.keys(opts.routes).length;
        // #2864: stamp pid + instance id into the banner — 24 identical
        // indistinguishable banners in 13s (short-lived instances rebinding
        // the same port) were impossible to attribute without them. The id
        // prefix matches the registry entry's full instanceId for grep.
        log(
            "info",
            `acp-proxy v${VERSION} (pid ${process.pid}, id ${instanceId.slice(0, 8)}) listening on http://${displayHost}:${actualPort}` +
                ` — web UI: http://${displayHost}:${actualPort}/__bili/` +
                ` — zero-config: prefix any baseURL with http://${displayHost}:${actualPort}/bili/` +
                (nOverrides ? ` — context overrides for ${nOverrides} upstream URL(s)` : "")
                + (opts.mitm.enabled ? ` — MITM proxy on (whitelist)${opts.mitm.domains.length ? ` +${opts.mitm.domains.join(",")}` : ""}` : "")
                + (opts.passthrough ? " — PASSTHROUGH (compression OFF)" : ""),
        );
        // #4994 rung 2: the spawner's timeout adoption parses THIS child's
        // pid-tagged listen line out of the per-port log when it laddered off
        // the preferred port — but post-#2864 the muted stderr leg means the
        // banner above never reaches that file (same explicit-write pattern
        // as the listen-failed paths below; the line names the actual bound
        // origin while the file stays keyed on the preferred port).
        if (launchToken !== undefined) {
            writeSpawnPortLog(
                opts.port,
                `${logTimestamp()} [info] acp-proxy v${VERSION} (pid ${process.pid}, id ${instanceId.slice(0, 8)}) listening on http://${displayHost}:${actualPort}`,
            );
        }
        if (opts.passthrough) {
            log(
                "warn",
                `[passthrough] compression is OFF — every request is forwarded verbatim, no tokens are saved ` +
                    `(source: ${opts.passthroughSource === "env" ? "ACP_PASSTHROUGH env var or --passthrough flag" : `config file ${configFile()}`}). ` +
                    (opts.passthroughSource === "env"
                        ? "Unset ACP_PASSTHROUGH (or drop --passthrough) and restart to re-enable compression."
                        : "Clear it in the web UI (概览 page) or remove \"passthrough\": true from the config file to re-enable compression."),
            );
        }
        // #5079: first upgrade onto the default-off pck switch — tell relay /
        // account-pool users their affinity signal is off until they opt back in.
        if (pckNoticeActive(effectivePromptCacheRouting(opts.promptCache))) {
            log(
                "info",
                `[pck] prompt_cache_key self-stamping is OFF by default now (#5079). ` +
                    "Upstreams that route prefix cache by this key (relays like workbuddy panel/hub, account pools) need it ON — set promptCache.routing=auto (or ACP_PROMPT_CACHE_ROUTING=auto) or use the web UI switch; direct official-API users can ignore this.",
            );
        }
        // #2090 plan A: signed requests refused earlier that the user has not
        // configured away yet — surface them at EVERY startup, not only at
        // the next failure, with the exact opt-in line.
        {
            const unresolved = unresolvedRefusals();
            const entries = Object.entries(unresolved);
            if (entries.length > 0) {
                const list = entries.map(([scheme, e]) => `${scheme} (${e.origin}${e.count > 1 ? `, ${e.count}× since ${e.firstSeen.slice(0, 10)}` : ""})`).join("; ");
                log(
                    "warn",
                    `[resign] ${entries.length} signed request scheme(s) were refused earlier and remain UNRESOLVED: ${list}. ` +
                        `Per the compress-or-refuse contract they stay refused until bili ships a re-signer for each of them — no configuration can pass a signed body through unsigned. Also listed in the web UI: http://${displayHost}:${actualPort}/__bili/ (Configuration → Signed upstreams). ` +
                        "Set resign[\"<scheme>\"].enabled=false / BILI_RESIGN=0 only if you accept the upstream rejecting rewritten bodies.",
                );
            }
        }
        // #3488: a broken external-summary credential used to surface only as a
        // once-per-process warn at first dial; audit every effective enabled
        // chain now so "which env var / secret is broken" is answerable at boot.
        for (const problem of auditStartupSummaryCredentials()) {
            log("warn", `[config] external summary credential: ${problem}`);
        }
        // #1723: residual zone drift is now an exception, not the norm — a
        // lane'd launch landing ABOVE its preferred port means that port was
        // held by something we must not wait on (foreign squatter, same-code
        // peer). Clients pinned to the old port (lane wrappers, firewall
        // rules, docs) point at air until they re-resolve; say so loudly.
        if (launcherLane && actualPort > opts.port) {
            log("warn", `[zone] lane "${launcherLane}" drifted ${opts.port} → ${actualPort} — the preferred port is still occupied by something else; anything pinned to ${opts.port} must re-resolve`);
        }
        const envKnobs: string[] = [];
        if (process.env.ACP_PASSTHROUGH !== undefined) envKnobs.push(`ACP_PASSTHROUGH=${process.env.ACP_PASSTHROUGH}`);
        if (process.env.ACP_MODEL_CONTEXT_LIMIT !== undefined) envKnobs.push(`ACP_MODEL_CONTEXT_LIMIT=${process.env.ACP_MODEL_CONTEXT_LIMIT}`);
        if (process.env.ACP_COMPRESS_TOOL !== undefined) envKnobs.push(`ACP_COMPRESS_TOOL=${process.env.ACP_COMPRESS_TOOL}`);
        if (process.env.ACP_COMPRESS_NUDGE !== undefined) envKnobs.push(`ACP_COMPRESS_NUDGE=${process.env.ACP_COMPRESS_NUDGE}`);
        if (process.env.BILI_PERSIST !== undefined) envKnobs.push(`BILI_PERSIST=${process.env.BILI_PERSIST}`);
        if (envKnobs.length > 0) {
            log("info", `[config] env overrides active (win over the config file): ${envKnobs.join(", ")}`);
        }
        // #3062: rollout state for the registry — the whole block is skipped
        // while the registry is empty (the mechanism ships gating nothing; each
        // adopter adds its own entry). The id prefix + bucket numbers let
        // support tickets answer "why is feature X off for me" from one line.
        warnRolloutConfigProblems();
        if (Object.keys(ROLLOUT_FEATURES).length > 0) {
            const rolloutId = rolloutInstallId();
            const gated = rolloutDecisions(rolloutId);
            if (gated.length > 0) {
                log(
                    "info",
                    `[rollout] install ${rolloutId.slice(0, 8)} — ${gated
                        .map((d) => `${d.feature}=${d.enabled ? "on" : "off"}(${d.source}, ${d.bucket}/${BP_MAX} vs ${d.percentBp}bp${d.base ? `, base ${d.base}` : ""})`)
                        .join(", ")}`,
                );
            }
        }
        if (nonLoopbackBind) {
            log(
                "warn",
                `[security] bound to ${opts.host} — proxy endpoints (/bili/, CONNECT for whitelisted model hosts) are reachable from the network with NO authentication; /__bili/ management endpoints stay loopback-only. Restrict access with a firewall on untrusted networks. Remote agents: point baseURL at http://<this-host>:${actualPort}/bili/`,
            );
        }
        if (opts.debug) {
            log("info", `[debug] build features: raw-HTTP-capture(${bodyDumpEnabled() ? "on" : "off"}) | remote_compaction_v2-strip(on) | cert-MITM-launcher(on) | strip-acp-summary(on) — seeing this line confirms the launcher build (not registry 0.1.34)`);
        }
        // #2941: LAST statement — registration above is done; degraded boots
        // (best-effort write failed) still flip ready, serving as before.
        // The event-loop watchdog was armed at startServer entry (#4762):
        // arming only here would leave startup-phase wedges unwatched.
        engine.markBootReady();
    };
    // #2941: after a successful bind, verify we are the SOLE owner of the
    // port before registering. Where socket semantics tolerate a concurrent
    // bind onto an actively-listening port, a same-lane double spawn would
    // otherwise serve ONE port from two state machines silently; stock libuv
    // enforces exclusivity (EADDRINUSE ladder below), so this is a defensive
    // second layer — see src/port-owner.ts.
    const claimOrAnnounce = (): void => {
        void (async () => {
            const addr = server.address();
            if (addr !== null && typeof addr === "object") {
                const outcome = await resolvePortClaim({
                    origin: boundOrigin(addr.port),
                    ownPid: process.pid,
                    canLadder: postBindCanLadder(Boolean(launchToken), strictPort, upgradeReplacement),
                    listenAttempts,
                    maxListenAttempts: MAX_LISTEN_ATTEMPTS,
                });
                if (outcome.kind === "ladder") {
                    listenAttempts += 1;
                    log("warn", `port ${lastTriedPort} shared with foreign listener (pid ${outcome.foreign.pid}) — ${outcome.nextPort === 0 ? "retrying on an ephemeral port" : `retrying on port ${outcome.nextPort}`} (#2941)`);
                    // closeAllConnections: idle keep-alive sockets from early
                    // probes must not stall the re-listen callback.
                    server.close(() => attemptListen(outcome.nextPort));
                    server.closeAllConnections?.();
                    return;
                }
                if (outcome.kind === "die") {
                    log("error", `listen failed: ${outcome.message}`);
                    shuttingDown = true;
                    server.close();
                    void (async () => {
                        await withExitDeadline("die-path storage flushes", (async () => {
                            await flushConversations();
                            await flushAllSessions();
                        })());
                        closeLogger();
                        process.exit(1);
                    })();
                    return;
                }
            }
            await announceListening();
        })();
    };
    const attemptListen = (port: number): void => {
        lastTriedPort = port;
        // #2941: a failed listen never fires 'listening', so each attempt's
        // callback stacks on the server and a later successful bind fires ALL
        // accumulated claimOrAnnounce closures at once (double announce,
        // double registration, MaxListenersExceededWarning on long waits).
        server.removeAllListeners("listening");
        server.on("listening", installProcessHandlers);
        server.listen(port, opts.host, claimOrAnnounce);
    };
    attemptListen(opts.port);
    // Listen errors (EADDRINUSE port taken, EACCES privileged port, EAFNOSUPPORT
    // bad host) surface as an 'error' event on the server. Without a listener
    // Node treats it as an unhandled 'error' and throws, aborting before the
    // graceful-shutdown flush can run. Catch, log a human-readable message,
    // flush sessions, and exit cleanly (exit code 1 so callers/scripts notice).
    // #4982: the twin verdict needs an async health probe (verifyEntryOwnsPort),
    // so the handler body runs through a promise. At most one listen attempt is
    // ever in flight (each retry is scheduled FROM this handler), so two error
    // handlers can never interleave.
    server.on("error", (err: NodeJS.ErrnoException) => {
        void handleListenError(err);
    });
    const handleListenError = async (err: NodeJS.ErrnoException): Promise<void> => {
        try {
            let busyReason: FailFastReason | undefined;
            let peer: SameLanePeer | undefined;
            // #4125: set on the first contended-port check when that port was
            // proven held by a strictly newer same-lane build (see hint below).
            let newerHolds: { pid: number; version: string } | null | undefined;
            if (isPortBusyError(err.code, lastTriedPort)) {
                // #3493: win32 reports a cross-family bind collision (IPv6 wildcard
                // holder squats the IPv4 bind) as EACCES on an unprivileged port —
                // classify it like a true EADDRINUSE so it ladders instead of dying
                // with the misleading privileged-port hint.
                peer = classifySameLanePeer(listInstances(), lastTriedPort, launcherLane, ownFingerprint, (e) => sameInstanceShape(entryShape(e), ownShape));
                // #4982: a registry twin is only a twin while it still OWNS the
                // contended socket. The marker is a claim written at announce time;
                // by now the claimed owner may have entered graceful shutdown
                // (listener closed, process still draining) and a DIFFERENT
                // instance may hold the freed port — dying with the adopt signal
                // there strands the launch behind a cross-lane stranger we are
                // forbidden to attach to (#1225). Verify the claim against the live
                // listener first; an unverified claim falls through to the plain
                // foreign-holder policy below (ladder or fail-fast).
                let twinHolds = false;
                if (peer?.kind === "twin") {
                    const claimed = peer.entry;
                    twinHolds = await verifyEntryOwnsPort(claimed.origin, { pid: claimed.pid, instanceId: claimed.instanceId });
                    if (!twinHolds) {
                        peer = undefined;
                        log("warn", `port ${lastTriedPort}: registry twin ${claimed.instanceId.slice(0, 8)} (pid ${claimed.pid}) no longer answers as itself — the socket moved on while it drained; treating the port as foreign-held instead of dying twin-collision (#4982)`);
                    }
                }
                // shutdown() may have raced the probe — its own exit path owns
                // the outcome from here on.
                if (shuttingDown) return;
                // #4125: before judging the EADDRINUSE, check whether the
                // contended port holds a STRICTLY NEWER same-lane build — the
                // upward-adoption verdict (registry claim + answered health
                // agreeing on pid, version strictly above ours).
                newerHolds = await findNewerSameLaneHolder(lastTriedPort);
                if (shuttingDown) return;
                const action = decideEaddrinuse({
                    upgradeReplacement,
                    twinHolds,
                    newerHolderHolds: newerHolds !== null,
                    launchToken: launchToken !== undefined,
                    strictPort,
                    attempts: listenAttempts,
                    maxAttempts: MAX_LISTEN_ATTEMPTS,
                    predecessorTicksLeft,
                    predecessorHolds: sameLanePredecessorHolds(lastTriedPort),
                    lastTriedPort,
                });
                if (action.kind === "wait-predecessor") {
                    predecessorTicksLeft -= 1;
                    setTimeout(() => attemptListen(action.port), PREDECESSOR_WAIT_MS);
                    return;
                }
                if (action.kind === "ladder") {
                    listenAttempts += 1;
                    // #3801: laddering OFF a same-build same-lane holder means it
                    // drifted (a true twin would have failed fast above) — name
                    // the coexistence so the dual-instance state in the logs is
                    // explainable: both run, each serves its own sessions.
                    const driftNote = peer?.kind === "drifted"
                        ? ` — held by a same-lane bili instance (pid ${peer.entry.pid}) whose config drifted since it spawned; it keeps serving its own sessions while this one takes the next free port`
                        : "";
                    log("warn", `port ${lastTriedPort} busy${err.code === "EADDRINUSE" ? "" : ` (${err.code})`} — ${action.nextPort === 0 ? "retrying on an ephemeral port" : `retrying on port ${action.nextPort}`}${driftNote} (#3801)`);
                    attemptListen(action.nextPort);
                    return;
                }
                busyReason = action.reason;
            }
            const hint =
                isPortBusyError(err.code, lastTriedPort)
                    ? busyReason === "twin-collision"
                      ? newerHolds !== undefined && newerHolds !== null
                        ? ` — port ${lastTriedPort} holds a STRICTLY NEWER bili build v${newerHolds.version} (pid ${newerHolds.pid}, lane ${launcherLane}) than this v${VERSION} — exiting instead of hopping: nothing over there is draining, the older generation yields when the resident proves itself newer, and our spawner reads this exit as an adopt signal and rides the newer build instead of deadlocking behind it (#4125/#3544/#3654).`
                        : ` — port ${lastTriedPort} is already served by a same-build bili instance (pid ${peer?.entry.pid}, lane ${launcherLane}) — exiting instead of hopping: the duplicate loses and the serving instance keeps serving; the next launch will attach to it (#3044). A spawner reads this exit as an adopt signal and attaches to the serving instance itself (#3654).`
                      : busyReason === "upgrade-replacement"
                        ? ` — this process is an upgrade-restart replacement (#3044): it must own port ${lastTriedPort} exactly, but the prior instance still holds it. Exiting instead of hopping to ${lastTriedPort + 1} — a drifted replacement serves no client and leaks while the prior instance keeps serving; the upgrade retries on the next cooldown cycle.`
                        : busyReason === "strict-port"
                          ? ` — port ${lastTriedPort} is pinned (strict-port mode) but already in use. Free it or point the client at another port (e.g. BILI_CLAUDE_NATIVE_PORT for the claude native posture).`
                          : ` — port ${lastTriedPort} is already in use. Stop the other process or use --port <N>.`
                    : err.code === "EACCES"
                      ? ` — port ${lastTriedPort} requires privileges. Use a port >= 1024.`
                      : "";
            const listenLine = `listen failed: ${err.code ?? ""} ${err.message}${hint}`;
            log("error", listenLine);
            // #3654/#3116: a spawner's failure message points users at the per-port
            // log, but post-#2864 this child mutes its stderr leg into bili.log —
            // without this line that file stays 0 bytes and the diagnosis dies there.
            if (launchToken !== undefined) writeSpawnPortLog(opts.port, `${logTimestamp()} [error] [v=${VERSION}] ${listenLine}`);
            // #4762: terminal port-busy decisions die with a hint written from
            // REGISTRY evidence alone (pid alive => "serving"). Re-probe the
            // holder once before exiting so a wedged zombie is named as such -
            // bounded by HOLDER_PROBE_TIMEOUT_MS on a process that is dying anyway.
            if (busyReason !== undefined) {
                const holderFragment = await probeHolderForHint({ origin: holderProbeOrigin(opts.host, lastTriedPort), knownPid: peer?.entry.pid });
                const diagLine = `[eaddrinuse-diag] ${holderFragment}`;
                log("error", diagLine);
                if (launchToken !== undefined) writeSpawnPortLog(opts.port, `${logTimestamp()} [error] [v=${VERSION}] ${diagLine}`);
            }
            shuttingDown = true;
            server.close();
            void (async () => {
                await withExitDeadline("busy-port storage flushes", (async () => {
                    await flushConversations();
                    await flushAllSessions();
                })());
                closeLogger();
                process.exit(eaddrinuseExitCode(busyReason));
            })();
        } catch (e) {
            // The listen already failed; a crash here must still end the process
            // cleanly instead of leaving a dead listener running.
            log("error", `listen-error handling crashed: ${String(e)}`);
            shuttingDown = true;
            server.close();
            void (async () => {
                await withExitDeadline("crash-path storage flushes", (async () => {
                    await flushConversations();
                    await flushAllSessions();
                })());
                closeLogger();
                process.exit(1);
            })();
        }
    };
    // Catch stray rejections/throws from background work (compress loops,
    // auto-update, initSessions) that escape the per-request try/catch —
    // Node 20+ aborts the process on these by default. Log loudly and flush.
    let suppressedWriteErrors = 0;
    let suppressedRaceErrors = 0;
    const onUncaughtException = (err: Error): void => {
        if (isStreamWriteError(err)) {
            // Belt-and-suspenders for #1233: the logger's own stderr path is
            // guarded and never reaches here; a stream-write error that does
            // comes from some other writer hitting a dead stream. Log the
            // first, drop the rest — logging a storm through the logger would
            // only feed it.
            if (suppressedWriteErrors === 0) {
                log("error", `uncaughtException (stream-write; suppressing repeats): ${String(err?.stack ?? err)}`);
            }
            suppressedWriteErrors += 1;
            return;
        }
        if (isBenignSocketRaceError(err)) {
            // #1574: keep-alive/idle-cleanup race reaching an already-closed
            // socket — triage-verified benign (touches no live resource), so
            // it must not masquerade as a real error. First at debug level,
            // repeats counted away, mirroring the stream-write branch above.
            if (suppressedRaceErrors === 0) {
                log("debug", `uncaughtException (benign socket race #1574; suppressing repeats): ${String(err?.stack ?? err)}`);
            }
            suppressedRaceErrors += 1;
            return;
        }
        log("error", `uncaughtException: ${String(err?.stack ?? err)}`);
    };
    const onUnhandledRejection = (reason: unknown): void => {
        log("error", `unhandledRejection: ${String(reason)}`);
    };
    // Graceful shutdown: flush all dirty sessions to disk so a restart does
    // not lose recent compression state. SIGKILL/power loss cannot flush, but
    // debounced writes keep disk within ~500ms of in-memory state.
    let shuttingDown = false;
    const finishShutdown = (): void => {
        void (async () => {
            // #5753: affinity now settles into sqlite — await its queued
            // writes so a graceful exit loses nothing recorded this run.
            // #5757: the await is deadline-bounded — a wedged volume must not
            // hold the exit hostage (see src/exit-deadline.ts).
            await withExitDeadline("unified-store flushes (affinity/resign)", (async () => {
                await flushPrefixAffinity();
                await flushResignPending();
            })());
            servedWriter?.dispose();
            clearProxyInstanceFile(instanceId);
            unregisterInstance(instanceId);
            closeLogger();
            process.exit(0);
        })();
    };
    const finishDrain = (): void => {
        void (async () => {
            await withExitDeadline("conversation/session flushes", (async () => {
                await flushConversations();
                await flushAllSessions();
            })());
            finishShutdown();
        })();
    };
    const shutdown = (sig: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        log("info", `${sig} received — flushing sessions…`);
        // Stop accepting new requests BEFORE flushing, otherwise a late request
        // could mutate state after its snapshot is taken and be lost.
        // server.close(cb) waits for all keep-alive connections to drain
        // before invoking cb, so in-flight SSE streams get a chance to finish
        // rather than being yanked mid-chunk.
        server.close(() => {
            finishDrain();
        });
        // #4982: the listener just stopped accepting — withdraw the port
        // ownership claim NOW instead of at process exit. The drain can outlive
        // the release by minutes (keep-alive pins), and a stale claim let a
        // same-lane newcomer misclassify us as its twin and die (#4982).
        markPortReleased(instanceId);
        // Hard fallback: if connections hang (client never closes), don't
        // block shutdown forever — force-exit after a grace window. #3890:
        // while connections are still ALIVE the window re-arms (bounded by
        // SHUTDOWN_DRAIN_MAX_PASSES) instead of cutting in-flight upstream
        // streams mid-response — idle keep-alives don't hold the proxy, the
        // keep-alive reaper clears them within one window, so a healthy drain
        // still exits promptly and a stuck socket can pin at most the cap.
        let drainPasses = 0;
        const armDrainBackstop = (): void => {
            setTimeout(() => {
                if (connRecords.size > 0 && drainPasses < SHUTDOWN_DRAIN_MAX_PASSES) {
                    drainPasses += 1;
                    log("warn", `shutdown grace window elapsed but liveConns=${connRecords.size} — extending drain ${drainPasses}/${SHUTDOWN_DRAIN_MAX_PASSES} (#3890)`);
                    armDrainBackstop();
                    return;
                }
                log("warn", `shutdown grace window elapsed; forcing exit (liveConns=${connRecords.size})`);
                finishDrain();
            }, SHUTDOWN_DRAIN_GRACE_MS).unref?.();
        };
        armDrainBackstop();
    };
    // #3544: POST /__bili/shutdown (stale-proxy rotation from a newer
    // generation's bring-up) takes this exact graceful path.
    engine.lifecycleHooks.requestShutdown = (reason) => shutdown(reason);
    // #18: expose the live shutdown flag so the admin watcher route can stop
    // accepting keep-alive heartbeats mid-drain (they would pin server.close).
    engine.lifecycleHooks.isShuttingDown = () => shuttingDown;
    const onSigterm = () => shutdown("SIGTERM");
    const onSigint = () => shutdown("SIGINT");
    const onSigbreak = () => shutdown("SIGBREAK");
    // #8210: the field case lost a sidecar with NO exit trace — the host only
    // saw ECONNREFUSED and the user had to restart by hand 9 min later. The
    // graceful path (shutdown/finishShutdown) logs, but a process that exits
    // WITHOUT going through it (event-loop drain, a stray process.exit, a
    // native engine crash that unwinds the JS stack) left nothing. The `exit`
    // handler fires on every non-SIGKILL exit and is the one place that
    // catches all of those, so it stamps a final line naming the exit code and
    // whether a graceful shutdown was in flight. SIGKILL/power-loss still
    // cannot log (nothing runs) — that is the host's liveness-check problem,
    // not the sidecar's.
    const onExit = (code: number): void => {
        try {
            const state = shuttingDown ? "graceful-shutdown-in-flight" : "NO graceful shutdown started";
            log("info", `process exiting (code ${code}; ${state}; pid ${process.pid}, id ${instanceId.slice(0, 8)}) — if the host kept dialing this origin after this line, the sidecar is gone and the host's liveness check should have surfaced it`);
        } catch {
            // Defensive: log() normally never throws, but a rotation seal can
            // fail mid-exit (disk full / perms) and bubble out — fall back to
            // a raw stderr trace so the exit line still lands somewhere.
            try { process.stderr.write(`[bili] process exiting (code ${code}; logger write failed)\n`); } catch { /* nothing left to write to */ }
        }
    };
    let processHandlersInstalled = false;
    function installProcessHandlers(): void {
        if (processHandlersInstalled) return;
        processHandlersInstalled = true;
        process.on("uncaughtException", onUncaughtException);
        process.on("unhandledRejection", onUnhandledRejection);
        process.on("SIGTERM", onSigterm);
        process.on("SIGINT", onSigint);
        // Windows service managers deliver SIGBREAK instead of SIGTERM.
        if (process.platform === "win32") process.on("SIGBREAK", onSigbreak);
        process.on("exit", onExit);
    }
    const removeProcessHandlers = (): void => {
        if (!processHandlersInstalled) return;
        // #7026 review: the close event fires when the listener stops accepting,
        // i.e. BEFORE the session flush in finishDrain. Stripping the handlers
        // here would leave a second Ctrl+C during the flush window unhandled —
        // the process would die with unflushed compression state. Keep them
        // until the process actually exits; a closed embedded server that never
        // shut down (port-ladder retry path) still cleans up normally.
        if (shuttingDown) return;
        processHandlersInstalled = false;
        process.removeListener("uncaughtException", onUncaughtException);
        process.removeListener("unhandledRejection", onUnhandledRejection);
        process.removeListener("SIGTERM", onSigterm);
        process.removeListener("SIGINT", onSigint);
        if (process.platform === "win32") process.removeListener("SIGBREAK", onSigbreak);
        process.removeListener("exit", onExit);
    };
    // A closed embedded server must not retain signal-driven shutdown of the
    // hosting process. Port-claim retries can close and re-listen this server.
    installProcessHandlers();
    server.on("close", removeProcessHandlers);
    // Launcher children have no console and TerminateProcess leaves no room
    // for a flush (#414): they watch the launcher pid and run the graceful
    // path themselves when it disappears (≤2s after the parent exits).
    // #7: the watch is a SET — attached sessions register their host via
    // POST /__bili/watcher — so shutdown fires only when every owner is
    // gone. The empty set must persist through WATCHER_IDLE_GRACE_MS first:
    // a spawner that exits right after a second session launches would
    // otherwise kill the proxy before the attacher's registration lands
    // (observed live: spawner died 1s into the second session). A single-
    // owner proxy still reports the historical `parent-gone (pid N)` reason;
    // multi-owner deaths log `watchers-gone`.
    if (initialWatcherPid !== null) {
        let idleSince: number | null = null;
        let lastDead: number[] = [];
        let lastStaleHb: number[] = [];
        // #6257: adoption-after-parent-death tracking for the one-time
        // detached-proxy warning (the declared spawner is gone but this proxy
        // keeps serving for a NEW owner that registered during/after the idle
        // grace).
        let parentGone = false;
        let parentGoneAnnounced = false;
        // #3890: consecutive failed kill-0 probes per pid (see WATCHER_DEAD_CONFIRM_TICKS).
        const deadStreak = new Map<number, number>();
        // #5152: the stale-heartbeat reading is taken on THIS event loop, so it
        // is only trustworthy while this loop can run at all. A long synchronous
        // turn starves the /__bili/watcher handler AND this ticker equally, so
        // the pause is blindness that must not be charged to the owner. Measured
        // from the ticker's OWN scheduling drift (the timer is armed for
        // WATCHER_TICK_MS; any excess is the loop being unable to run) — a
        // parallel sampling timer would be starved by the very stall it is
        // supposed to report, and reads 0.
        let prevTickAt: number | null = null;
        const observedLoopLagMs = (tickAt: number): number => {
            const lag = prevTickAt === null ? 0 : tickAt - prevTickAt - WATCHER_TICK_MS;
            prevTickAt = tickAt;
            return lag;
        };
        // #4994: consecutive stale-while-alive readings per pid (see WATCHER_HEARTBEAT_CONFIRM_TICKS).
        const hbStreaks = new Map<number, number>();
        const watcher = setInterval(() => {
            const dead: number[] = [];
            const staleByHeartbeat: number[] = [];
            const tickNow = Date.now();
            const heartbeatGraceMs = effectiveHeartbeatGrace(WATCHER_HEARTBEAT_GRACE_MS, observedLoopLagMs(tickNow));
            for (const pid of proxyWatchers) {
                const probe = probePid(pid);
                const lastSeenAt = watcherLastSeen.get(pid);
                // #3544: heartbeat-opted owners ALSO die by liveness-proof
                // expiry — kill(pid,0) is an existence check, identity-blind
                // under Windows pid reuse. Legacy pids (no heartbeat on record)
                // keep kill-0-only semantics. #3890: a failed kill-0 must be
                // CONFIRMED over consecutive ticks before it removes the pid —
                // one transient OpenProcess failure used to be enough to kill
                // the whole proxy while its parent lived on. #4994: the same
                // confirmation now guards the heartbeat branch — that reading
                // is taken across the proxy's OWN event loop, so one stale
                // snapshot from a busy turn used to commit suicide mid-turn
                // while the parent lived on.
                const decision = tickWatchedPid(probe, lastSeenAt, tickNow, deadStreak.get(pid), hbStreaks.get(pid), { heartbeatGraceMs, confirmTicks: WATCHER_DEAD_CONFIRM_TICKS, heartbeatConfirmTicks: WATCHER_HEARTBEAT_CONFIRM_TICKS });
                if (decision.removed) {
                    proxyWatchers.delete(pid);
                    watcherLastSeen.delete(pid);
                    deadStreak.delete(pid);
                    hbStreaks.delete(pid);
                    dead.push(pid);
                    if (pid === initialWatcherPid) parentGone = true;
                    if (decision.staleHeartbeat) {
                        staleByHeartbeat.push(pid);
                        // #4994: attribute the killing branch here — the [stale-heartbeat]
                        // suffix below survives to shutdown only when this very tick also
                        // empties the set, so most heart-death episodes were invisible.
                        log("warn", `[watchdog] pid ${pid} stale-heartbeat confirmed after ${WATCHER_HEARTBEAT_CONFIRM_TICKS} consecutive ticks (last beat ${Math.max(0, tickNow - (lastSeenAt ?? tickNow))}ms ago, pid still reads alive) — removing (#3544/#4994)`);
                    } else {
                        log("warn", `[watchdog] pid ${pid} dead confirmed after ${WATCHER_DEAD_CONFIRM_TICKS} consecutive failed kill-0 probes (last code=${probe.errCode ?? "?"}) — removing (#3890)`);
                    }
                    continue;
                }
                if (probe.alive) {
                    if ((deadStreak.get(pid) ?? 0) > 0) {
                        deadStreak.delete(pid);
                        log("info", `[watchdog] pid ${pid} alive again after failed kill-0 probe(s) — clearing death streak (#3890)`);
                    }
                    if (decision.staleHeartbeat) {
                        if ((hbStreaks.get(pid) ?? 0) === 0) {
                            log("info", `[watchdog] heartbeat stale for pid ${pid} (${Math.max(0, tickNow - (lastSeenAt ?? tickNow))}ms since last beat, pid still reads alive) — requiring ${WATCHER_HEARTBEAT_CONFIRM_TICKS} consecutive stale ticks before believing it (#4994)`);
                        }
                        hbStreaks.set(pid, decision.hbStreak);
                    } else if ((hbStreaks.get(pid) ?? 0) > 0) {
                        hbStreaks.delete(pid);
                        log("info", `[watchdog] pid ${pid} heartbeating again — clearing stale-heartbeat streak (#4994)`);
                    }
                } else {
                    if (decision.streak === 1) {
                        // Field instrumentation (#3890): Windows collapses every
                        // non-ACCESS_DENIED OpenProcess failure into ESRCH, so
                        // the errno is the only clue left to attribute false-dead
                        // episodes — log it once per episode.
                        log("info", `[watchdog] kill-0 probe failed for pid ${pid} (code=${probe.errCode ?? "?"}) — requiring ${WATCHER_DEAD_CONFIRM_TICKS} consecutive failures before believing it (#3890)`);
                    }
                    deadStreak.set(pid, decision.streak);
                    // #4994: a kill-0-failing tick DISAGREES with the heartbeat axis and must
                    // break its run — otherwise a flapping probe (Windows OpenProcess) lets
                    // stale ticks accumulate across the gap and confirm without N CONSECUTIVE
                    // alive-stale readings. The pure function already reports hbStreak 0 here;
                    // persist it (mirrors the alive branch clearing deadStreak).
                    if ((hbStreaks.get(pid) ?? 0) > 0) {
                        hbStreaks.delete(pid);
                        log("info", `[watchdog] pid ${pid} kill-0 probe failing — clearing stale-heartbeat streak (#4994)`);
                    }
                }
            }
            if (dead.length > 0) lastDead = dead;
            if (staleByHeartbeat.length > 0) lastStaleHb = staleByHeartbeat; else lastStaleHb = [];
            // #6257: the declared parent is dead but this proxy is still
            // serving for a NEW owner (registered during the idle grace or
            // after) — it will outlive its spawner. On macOS a detached proxy
            // has lost Local Network authorization (every LAN upstream
            // EHOSTUNREACH, cloud fine) and nothing restores the grant short
            // of a proxy restart; the log line is the self-heal hint the
            // attaching host's user can act on. One line per parent-death
            // episode.
            if (parentGone && !parentGoneAnnounced && proxyWatchers.size > 0) {
                parentGoneAnnounced = true;
                log("warn", `[watchdog] declared parent (pid ${initialWatcherPid}) is gone but this proxy is still serving for ${proxyWatchers.size} adopted watcher(s) — it will outlive its spawner; on macOS a detached proxy has lost Local Network authorization (LAN upstreams EHOSTUNREACH, #6257) — restart the proxy to restore LAN egress`);
            }
            if (proxyWatchers.size > 0) {
                idleSince = null;
                return;
            }
            if (idleSince === null) {
                idleSince = tickNow;
                return;
            }
            if (tickNow - idleSince >= WATCHER_IDLE_GRACE_MS) {
                let reason = lastDead.length === 1 && lastDead[0] === initialWatcherPid ? `parent-gone (pid ${lastDead[0]})` : `watchers-gone (pids: ${lastDead.join(", ")})`;
                if (lastStaleHb.length > 0) reason += ` [stale-heartbeat pids: ${lastStaleHb.join(", ")}]`;
                shutdown(reason);
            }
        }, WATCHER_TICK_MS);
        watcher.unref?.();
    }
    return server;
}

export type Prepared = {
    body: string | Buffer;
    /** The pre-serialization form of `body` when the lane built it as an
     *  object (every prepare-* does: `body` is JSON.stringify(rebuilt)).
     *  Consumers that would re-parse the string (image walk, overhead
     *  estimate) read this instead — JSON round-trips are structurally
     *  equal, and one full-body parse per consumer per turn is pure CPU
     *  (#2078 seam rationale applied to the prepared body). */
    parsedBody?: unknown;
    session: Session;
    processedMessages: CoreMessage[];
    /** Original CoreMessages from the protocol conversion, BEFORE processTurn
     *  folded/replaced anything. compress/decompress/acp_status need the raw
     *  text (collectBlockContent reads message text by id); processedMessages
     *  has compressed messages replaced with placeholders → empty content. */
    originalMessages: CoreMessage[];
    /** #4241: set when the snapshot-render lane REPLACED the view this turn
     *  (renderMsgs !== inbound msgs, reference-checked): the outbound's ground
     *  truth is the SERVER-rendered transcript (summary anchors + store rows),
     *  so the invariant judge must reconcile the exit against THIS baseline —
     *  reconciling against the client's inbound bytes false-positives I2 on
     *  every render turn (covered/overridden originals are legitimately absent
     *  from the frozen prefix). Undefined = client-authoritative turn, the
     *  judge keeps originalMessages (byte-identical behavior). */
    judgeBaseline?: readonly CoreMessage[];
    /** #564/#2627: producer-owned Responses ordering separators resolved into
     *  the exact indexes of `parsedBody.input`. Handed to the invariant judge
     *  as an explicit argument so it can exempt ONLY bili's own outbound-only
     *  markers — never client prose that happens to carry identical text. The
     *  manifest is re-anchored against the final wire array at judge time. */
    separatorManifest?: SeparatorManifest;
    protocol: WireProtocol;
    stream: boolean;
    compressInjected: boolean;
    /** True when the session is driven by a cooperative agent-side plugin
     *  (x-bili-plugin header, see src/plugin.ts): tools are native, the
     *  response must pass through verbatim, and usage is sniffed instead of
     *  captured by the compress loop. */
    pluginMode?: boolean;
    /** #4344: this request declared the compress tool ONLY in the MCP dialect
     *  (mcp__bili__compress, no bare `compress`) — the prepared standing
     *  prompt carries the MCP name-mapping note (withMcpDialectNote). Threads
     *  to the round-2 system rebuild for byte-parity. */
    mcpDialectNote?: boolean;
    /** #5418 watermark fastpath: extra SUCCESS-response headers built by the
     *  prepare lane (x-bili-pf-seq = this turn's server-measured element
     *  count, for client-side watermark convergence). The relay's 2xx path
     *  merges them onto the upstream response headers. */
    responseExtraHeaders?: Record<string, string>;
     /** #8100: the count of the CLIENT's original body msgid field
      *  (`biliMsgIds`, MSG_IDS_BODY_FIELD) as received — the body channel of
      *  the egress_debug ids plane. The field is stripped from the outbound
      *  body during prepare (never forwarded upstream), so the relay cannot
      *  regex it out of the wire; handle.ts hands the inbound count over here
      *  (the value BEFORE any header/harvest stamping — a header-only client
      *  leaves this undefined and is observed on its header channel instead).
      *  Count only, no message payloads. */
     inboundBodyMsgIdsCount?: number;
     responsesTextProtocol?: boolean;
    resetAfterSuccess?: boolean;
    responsesProjection?: ResponsesProjection;
    anthropicSystem?: AnthropicRequestBody["system"];
    /** #2189: the client's billing-attribution block captured from the INBOUND
     *  anthropic system (pre-anchor). Preflight summary calls must carry it —
     *  subscription-OAuth upstreams answer calls lacking it with 429
     *  rate_limit_error "Error" (#2189). See extractBillingAttributionBlock. */
    anthropicBillingBlock?: { type: "text"; text: string };
    anthropicCacheMarks?: Map<string, { type: "ephemeral" }>;
    /** #2499: the client's own harvested message-level cache_control breakpoints
     *  (keyed by content-hash id), returned verbatim by the steady path. The
     *  round-2 rebuild applies `anthropicCacheMarks ?? anthropicClientCacheControls`
     *  exactly like the steady path — a client-managed session (no bili marks)
     *  must re-stamp its own breakpoint on the trigger turn or the post-fold
     *  prefix is never written to the prefix cache. */
    anthropicClientCacheControls?: Map<string, unknown>;
    /** #9229/#9376: the ONE system head for this turn, rendered AS-IS to the
     *  wire — the flow table's system row when the table served the turn,
     *  else this turn's own assembled head (egress off / title-gen / record
     *  gate). ALWAYS defined (#9376): the compress-loop round-2 rebuild
     *  renders THIS text, so the main request and every fold round emit
     *  byte-identical system elements (#6922 seam parity) with no dynamic
     *  fallback. "" = the table's truth: this session has no system. */
    flowSystem: string;
    /** The route's resolved model — read off the body on most wires, off the
     *  URL path where the body carries none (Gemini, and Anthropic-on-Vertex
     *  whose `publishers/anthropic/models/<model>:rawPredict` path is the only
     *  source). The relay's compress-loop rebuild keys its system prompt on it,
     *  so a wire without this field would rebuild against `undefined`. */
    model?: string;
    /** Google wire: the path-derived model — needed to synthesize chunks on
     *  every compress loop round. (#9376: the system head rides flowSystem,
     *  not this field.) */
    google?: { model?: string };
    nudge?: NudgeDecision;
    /** #3004: post-gate delivery fact for this round's armed nudge — what
     * ACTUALLY reached the payload, not the pre-gate intent. The model-decided
     * gate runs asynchronously between diagNudge's label and the rebuild, so
     * consumers that need truth (self-heal streaks, log labels) read this.
      * "injected": an advisory/directive/fallback message landed; "vetoed":
      * the decision gate ran and nothing was injected (model declined or the
      * answer was unusable); "skipped": armed but nothing renderable (empty
      * nudge text / yes-with-no-live-range); "gated" (#3461): over-limit
      * pressure admitted by every standing gate but held by the emergency
      * backoff this round — a pressure fact for self-heal credit, not a
      * delivery. Undefined = no arm this round, or the arm was gated off
      * before delivery was attempted (suppression / breaker / gate off) —
      * consumers test for "injected" (+ "gated" where pressure counts). */
     nudgeOutcome?: "injected" | "vetoed" | "skipped" | "gated";
     /** The nudge stamps before this turn, so a rejected request can un-show its nudge (rejectNudge). */
     nudgeStampsBefore?: NudgeStamps;
    /** Render strategy the prepare used for processTurn ("none" for codex
     *  compaction triggers / ACP_RENDER_NONE; proxy default is
     *  "text-plus-tool-result" — text and tool-result tags). The #422
     *  fold-refresh hook in forward() re-runs processTurn with the same
     *  strategy so the re-request renders tags exactly like the request that
     *  produced it. */
    renderTags?: RenderStrategy;
    /** #9176: the kernel reasoning-blank gate this wire's steady path computed
     *  (prepareAnthropic/prepareOpenai/prepareResponses capture theirs; google
     *  serializes thinking itself and leaves it unset). refreshFolded injects
     *  the SAME fragment into its round-2 kernel config, so the folded re-request
     *  and the next client turn render one history with one shape (the kernel
     *  blanks the reasoning; no host closure needed). */
    reasoningBlank?: { enabled: boolean; threshold: number; tail: boolean };
     /** Effective compression prompts for this request (three-level cascade,
      *  defaults to the kernel's defaultPrompts). Carried so the compress loop
      *  in forward() rebuilds the SAME system prompt the request was prepared
      *  with. */
    prompts?: Prompts;
    /** Effective pack surface (promptPack) for this request: tool prompts,
      *  system-prompt sections, nudge sections. Same carrying rationale as
      *  prompts — the compress loop must rebuild the identical surface. */
    surface?: PackSurface;
    /** #388: side request (title-gen etc.) — transport with render-tag strip
     *  only. Skips preflight (handle() returns before it), the fake-completion
     *  retry wrapper, the compress loop, and every usage-sniffing pipe; the
     *  #460 strip pipes in forward() run with session=undefined. */
    sidePassthrough?: boolean;
    /** #8970: this turn's deferred req batch — the pending handle the
     *  relay's reply flushes at res-done (save()). Undefined = legacy
     *  immediate-booking turns (title generation, forge paths) — unchanged. */
    egressPendingHandle?: EgressPendingTurn;
    /** Set when a codex native-compaction request was intercepted and a
     *  success response was forged locally (BILI_CODEX_COMPACT=intercept +
     *  gate passed). forward() serves `body` without contacting upstream. */
    codexForge?: { kind: "endpoint" | "trigger" | "prompt"; body: string; contentType: string };
    /** #9389: forged summary sections rendered INTO the head developer item this
     *  turn (absent when the echo already carried them). The compress-loop
     *  round-2 rebuild re-renders the same head, so it must receive them too. */
    codexDeveloperSections?: string[];
    /** #1295: the request came from a declared `commandcode` endpoint — an
     *  openai-completions-shaped conversation inside the nested CLI envelope.
     *  The pipeline above ran on the UNWRAPPED flat body; forward() rewraps it
     *  into the envelope at the final boundary (and every compress-loop re-send
     *  via wireTransform) using this meta. Presence also gates the JSONL
     *  response codecs and disables #371 fake-completion retry. */
    commandcode?: { meta: CommandcodeEnvelopeMeta };
    /** zed cloud wire: the request came as a cloud.zed.dev /completions
     *  envelope — the pipeline ran on the UNWRAPPED provider wire body;
     *  forward() rewraps it into the envelope at the final boundary (and every
     *  compress-loop re-send via wireTransform) using this meta. Presence also
     *  forces the NDJSON response to raw byte-passthrough and disables #371
     *  fake-completion retry (no in-stream loop on this lane). */
    zed?: { meta: ZedEnvelopeMeta };
    /** #2740: set when a Claude Code auto-mode classifier one-shot was answered
     *  locally (BILI_AUTO_MODE_FORGE, default on). forward() serves `body`
     *  without contacting upstream — zero egress, zero billing for the lane. */
    autoModeForge?: { variant: "severity" | "block"; body: string; contentType: string };
};


// #767/#1843: per-request image billing mode — env BILI_IMAGE_BILLING (live)
// wins over the per-provider route entry, which wins over the global config
// level; "auto"/unset resolves to pixels for every host (#1843 L2). Every
// payload-size decision below consults this so one over-estimate cannot block
// all of them at once.
export function imageBillingFor(opts: ProxyOptions, upstreamUrl: string | undefined): ResolvedImageBilling {
    const env = process.env.BILI_IMAGE_BILLING;
    const configured = env === "pixels" || env === "bytes" ? env : findRoute(opts.routes, upstreamUrl)?.imageBilling ?? opts.imageBilling ?? "auto";
    return resolveImageBilling(configured, upstreamUrl);
}

// #1843 L3: per-request per-image token ceiling — per-route imageTokenCap wins
// over the global config level; env BILI_IMAGE_TOKEN_CAP wins over both (the
// env tier is applied inside image-tokens.ts so callers only resolve config).
// 0 = no cap.
export function imageTokenCapFor(opts: ProxyOptions, upstreamUrl: string | undefined): number {
    return findRoute(opts.routes, upstreamUrl)?.imageTokenCap ?? opts.imageTokenCap ?? 0;
}

// #1884: per-provider, per-scheme re-sign policy — the matched route
// entry's `resign["<scheme>"]` block (level 2) wins per-field over the
// global `resign` root, env over both, the same cascade family as
// imageBillingFor. Resolved AFTER routing so the provider (and its model
// filter) is known before the re-sign action runs — the repo's route-first
// ordering, not action-first-then-filter. `scheme` is the request's own
// Authorization scheme, so passthrough/refusal is pinned to exactly the
// signature on the wire. Host-side consumers (native intercept, dsh lane)
// run pre-route and keep the root cascade.
export function resignSettingsFor(opts: ProxyOptions, upstreamUrl: string | undefined, scheme: string = APIG_RESIGN_SCHEME): ResignSettings {
    return resolveResignSettings(process.env, findRoute(opts.routes, upstreamUrl)?.resign, scheme);
}

// #1884/#2228/#3226: resolve the inbound re-sign credential for a request, or
// undefined when the re-sign arm is not engaged (unsigned traffic, scheme
// disabled, or no resolvable credential). Every bili egress that builds its OWN
// body must route through this so the outbound signature covers the bytes
// actually sent — never the inbound request's (whose body bili may have
// rewritten). Shared by the main forward (relay.ts), the nudge-decide side
// channel (#2228) and the preflight summarization egress (#3226).
export function inboundResignCredential(
    reqHeaders: http.IncomingHttpHeaders,
    opts: ProxyOptions,
    upstreamUrl: string | undefined,
): ApigCredential | undefined {
    const marker = String(Array.isArray(reqHeaders[APIG_RESIGN_HEADER]) ? reqHeaders[APIG_RESIGN_HEADER][0] ?? "" : reqHeaders[APIG_RESIGN_HEADER] ?? "");
    if (!resignSettingsFor(opts, upstreamUrl).enabled || marker !== APIG_RESIGN_SCHEME) return undefined;
    const encoded = Array.isArray(reqHeaders[APIG_RESIGN_CREDENTIAL_HEADER]) ? reqHeaders[APIG_RESIGN_CREDENTIAL_HEADER][0] : reqHeaders[APIG_RESIGN_CREDENTIAL_HEADER];
    return decodeApigCredential(encoded);
}

// #1843 L1: the IMAGE-channel reserve for a payload — the prior-based estimate
// (pixels/bytes per the resolved billing + cap) upgraded to LEARNED truth when
// this session holds fresh usage-learned evidence for this route (per-image
// cost x current image count), else the prior unchanged. Every window gate
// consumes its image mass through here so one learning layer serves them all.
export function imageReserveFor(
    session: Session,
    protocol: "anthropic" | "openai" | "responses" | "google",
    body: unknown,
    opts: ProxyOptions,
    upstreamUrl: string | undefined,
): number {
    const billing = imageBillingFor(opts, upstreamUrl);
    const cap = imageTokenCapFor(opts, upstreamUrl);
    const raw = typeof body === "string" || Buffer.isBuffer(body);
    const prior = raw
        ? imageTokensInRawBody(protocol, body as string | Buffer, billing, cap)
        : imageTokensInParsedBody(protocol, body, billing, cap);
    if (prior <= 0) return prior;
    const nImages = raw ? countImagesInRawBody(protocol, body as string | Buffer) : countImagesInParsedBody(protocol, body);
    if (nImages <= 0) return prior;
    // Pass the payload's own prior so the learned value is bounded against it (#4153):
    // without this a poisoned learned cost sails past every window gate unclamped.
    return learnedImageReserve(session, upstreamHost(upstreamUrl), nImages, `${billing}:${cap}`, cap, prior) ?? prior;
}

// #924: one-time-per-model log for the output-budget fallback (request carries
// no budget → configured/registry max output) — same pattern as windowSourceLogged.
export const headroomFallbackLogged = new Set<string>();

// #2096: dedupe the post-reservation effective-window line per model|value —
// the reserved window varies per request (max_tokens), so key on both.
export const headroomEffectiveLogged = new Set<string>();
/** #5191: per session|model|value dedup for the [arm-judge] line — the
 * session overflow arm's judging wall is session-scoped evidence, unlike the
 * config-derived [headroom] value, so the dedup key carries the session id. */
export const armJudgingWallLogged = new Set<string>();
/** One-shot preflight fold gate — per-session "blocked trigger" log dedupe
 *  (managed sessions re-trigger every turn once growth outruns the fold).
 *  Process-lifetime like armJudgingWallLogged; never cleared. Not exported:
 *  used only inside preflightCompressIfNeeded (unused-exports gate #1440 P6). */
const preflightGateBlockedLogged = new Set<string>();

/** dsh restart continuation (kill→respawn): how many times the preflight one-shot gate will
 *  let an ALREADY-FOLDED session fold again while its payload provably overflows
 *  the effective window. The gate is one-fold-per-session-life by design (#726/
 *  #4079); a kill→respawn restart can strand such a session over the window with
 *  the shot spent, and every continuation turn then gets CONTEXT_WINDOW_EXCEEDED
 *  from the host. Bounding the re-arm keeps recovery possible (a fold that DOES
 *  shrink the payload clears the condition and resets the counter) while a fold
 *  that cannot shrink the payload still stops after this many attempts instead of
 *  looping the #726 abort class. Not exported: used only inside
 *  preflightCompressIfNeeded (unused-exports gate #1440 P6). */
const OVER_WINDOW_REARM_BUDGET = 2;

// #1840: best-known OUTPUT ceiling for the request's model, resolved through
// the SAME source chain (and rank order) the output-headroom fallback uses
// (#955 runtime-info > #971 launcher channel > #924 operator-declared route
// value > #853 models.dev registry, cache-only with bundled-snapshot floor).
// Consumed as the #546/#1665 restore floor in restoreOutputBudget: a poisoned
// or missing high-water must not pin the session to a death-rattle budget when
// ANY source knows the model can do more. One resolution for "this model's
// output ceiling" keeps the reservation and the restore from ever disagreeing.
export function resolveKnownOutputCeiling(
    headers: Record<string, string | string[] | undefined>,
    parsed: Record<string, unknown>,
    routes: ProxyOptions["routes"],
    upstreamUrl: string | undefined,
    sessionHeaderName?: string,
    /** The route's already-resolved model, when the caller has one. Needed on
     *  wires that carry the model in the URL path and not in the body
     *  (Anthropic-on-Vertex: `/publishers/anthropic/models/<model>:rawPredict`),
     *  where reading `parsed.model` alone would floor the restore target. */
    resolvedModel?: string,
): number | undefined {
    const model = resolvedModel !== undefined && resolvedModel.length > 0
        ? resolvedModel
        : typeof parsed.model === "string" && parsed.model.length > 0 ? parsed.model : undefined;
    if (!model) return undefined;
    const agent = pluginAgentHeader(headers);
    const runtimeMax = (pluginHeadersMatchModel(headers, model) ? pluginReportedMaxOutput(headers) : undefined)
        ?? (agent !== undefined
            ? pluginRuntimeInfoFor(agent, model)?.maxOutput
            : pluginRuntimeInfoForConversation(runtimeConversationId(headers, parsed, sessionHeaderName), model)?.maxOutput);
    if (typeof runtimeMax === "number" && runtimeMax > 0) return runtimeMax;
    const launcherMax = launcherMaxOutput(model);
    if (typeof launcherMax === "number" && launcherMax > 0) return launcherMax;
    const cfgOut = resolveConfiguredOutputLimit(routes, upstreamUrl, model);
    if (cfgOut !== undefined && cfgOut > 0) return cfgOut;
    let host: string | undefined;
    try { host = upstreamUrl !== undefined ? new URL(upstreamUrl).host : undefined; } catch { host = undefined; }
    return peekRegistryOutputLimit(model, host);
}

// #7: how long the shared-proxy watchdog stays up after its LAST watcher
// died. Long enough for a second session's registration to land when the
// spawner exits immediately after it starts; short enough that an abandoned
// proxy still disappears promptly.
const WATCHER_IDLE_GRACE_MS = 5_000;

// How often the watchdog re-probes every watched pid. Named because the tick
// interval is also the BASELINE for #5152's lag measurement: a tick that
// arrives WATCHER_TICK_MS later than its predecessor was a tick the event loop
// could not run — that excess is the proxy's own blindness, not evidence about
// the owner.
const WATCHER_TICK_MS = 2_000;

// #3544: how long a heartbeat-opted owner may go silent before the watchdog
// counts it dead even though its pid still exists (recycled). 3 missed beats
// at the 5s client interval, tolerant of scheduler skew on a busy host.
const WATCHER_HEARTBEAT_GRACE_MS = 15_000;

/** #3544: pure liveness verdict for one watched pid. A pid is dead when
 *  kill(pid,0) says so, OR when it opted into heartbeats and went quiet past
 *  the grace window (the existence check alone cannot see a RECYCLED pid —
 *  Windows reuses pids aggressively, so a dead owner's number can read alive
 *  under any new process that takes it). No lastSeen = legacy registration =
 *  kill-0-only semantics. */
export function watcherIsDead(alive: boolean, lastSeen: number | undefined, nowMs: number, heartbeatGraceMs: number): boolean {
    if (!alive) return true;
    return lastSeen !== undefined && nowMs - lastSeen > heartbeatGraceMs;
}

/** #5152: widen the heartbeat grace by the event-loop lag the watchdog itself
 *  observed. The stale-heartbeat reading is taken on the proxy's OWN loop, so
 *  when the loop could not run for N ms, an age that grew by N ms carries no
 *  information about the owner: the honest window is `grace + N`.
 *
 *  Deliberately UNCAPPED. A 2-minute cap was the obvious first instinct, but it
 *  is wrong for the failure it targets — #5138 records a ~19 MINUTE full-loop
 *  block, and any cap below the real stall reintroduces exactly the false death
 *  the change exists to stop. No cap is needed for safety: the extension is not
 *  sticky. Every tick takes a FRESH measurement, so once the loop recovers the
 *  window snaps back to the constant and a genuinely recycled pid (#3544) is
 *  removed normally — the guarantee is delayed only by the duration of a stall
 *  the proxy itself suffered, which is precisely the time it could not have
 *  observed anything.
 *
 *  Unknown, zero or nonsensical lag falls through to the historical constant,
 *  preserving pre-fix behavior bit-for-bit whenever no measurement exists. */
export function effectiveHeartbeatGrace(heartbeatGraceMs: number, loopLagMs: number | undefined): number {
    if (loopLagMs === undefined || !Number.isFinite(loopLagMs) || loopLagMs <= 0) return heartbeatGraceMs;
    return heartbeatGraceMs + loopLagMs;
}

// #3890: the shutdown backstop window, and how many times it may RE-ARM while
// connections are still alive. One window is the historical hard fallback;
// extra passes exist so an in-flight upstream stream finishes instead of being
// cut mid-response when its owner's death triggers the exit. Worst-case total
// drain ≈ (1 + SHUTDOWN_DRAIN_MAX_PASSES) windows.
const SHUTDOWN_DRAIN_GRACE_MS = 10_000;
const SHUTDOWN_DRAIN_MAX_PASSES = 10;

// #3890: how many CONSECUTIVE failed kill-0 probes must agree before the
// watchdog believes a watched pid has died. Pre-fix, ONE failed probe removed
// the pid from the watcher set and the empty-set grace window that followed
// never re-probed it — a single transient OpenProcess failure on Windows was
// enough to force-exit the proxy ~6s later while its parent lived on (12 such
// events in 2.5h against one live pid). At the 2s tick, three confirmations
// span ~4–6s: long enough to ride out transient failures, short enough that a
// genuinely dead parent still exits promptly.
const WATCHER_DEAD_CONFIRM_TICKS = 3;

// #4994: how many CONSECUTIVE stale-while-alive ticks must agree before the
// watchdog believes a heartbeat-opted owner has died. Pre-fix, ONE stale
// reading removed the pid immediately — but that reading is taken on the
// proxy's OWN event loop: a long synchronous turn (big compression, big
// forward) starves the /__bili/watcher handler while the parent lives on, so
// a busy-but-alive owner read dead ~grace into the stall and the proxy
// committed suicide mid-turn (16 parent-gone events in 24h on Linux, where
// kill-0 never lies — #4994 floor 6). Five ticks (~8s) rather than the
// kill-0 shape's three: the window must span one full 5s beat interval plus
// tick alignment, else the worst case (first stale tick at t0, next live beat
// lands t0+5s and is processed t0+6s) is still a false death at t0+4s. A
// truly recycled pid (#3544's reason for the branch) now exits ~8s later
// than before — the anti-reuse guarantee holds, only slower.
const WATCHER_HEARTBEAT_CONFIRM_TICKS = 5;

interface WatcherTickDecision {
    /** Remove this pid from the watcher set on this tick. */
    removed: boolean;
    /** Removed because the heartbeat expired while the pid still reads alive (#3544). */
    staleHeartbeat: boolean;
    /** Failed-probe streak after this tick (0 when alive or removed). */
    streak: number;
    /** Stale-while-alive streak after this tick (0 when the beat is fresh or removed). #4994. */
    hbStreak: number;
}

/** #3890/#4994: pure per-pid death-streak step. Each axis confirms
 *  independently over CONSECUTIVE agreeing ticks: a failed kill-0 probe
 *  increments its streak and only removes at confirmTicks; a stale-while-alive
 *  reading increments the heartbeat streak and only removes at
 *  heartbeatConfirmTicks. A live probe resets the kill-0 axis, a fresh beat
 *  resets the heartbeat axis, and a tick that disagrees with an axis breaks
 *  THAT axis's run (episodes never accumulate across interruptions). Legacy
 *  pids (no heartbeat record) keep kill-0-only semantics (#3544). */
export function tickWatchedPid(probe: PidProbe, lastSeen: number | undefined, nowMs: number, prevStreak: number | undefined, prevHbStreak: number | undefined, opts: { heartbeatGraceMs: number; confirmTicks: number; heartbeatConfirmTicks: number }): WatcherTickDecision {
    if (probe.alive) {
        const staleHeartbeat = watcherIsDead(true, lastSeen, nowMs, opts.heartbeatGraceMs);
        if (!staleHeartbeat) return { removed: false, staleHeartbeat: false, streak: 0, hbStreak: 0 };
        const hbStreak = (prevHbStreak ?? 0) + 1;
        return hbStreak >= opts.heartbeatConfirmTicks
            ? { removed: true, staleHeartbeat: true, streak: 0, hbStreak: 0 }
            : { removed: false, staleHeartbeat: true, streak: 0, hbStreak };
    }
    const streak = (prevStreak ?? 0) + 1;
    return streak >= opts.confirmTicks
        ? { removed: true, staleHeartbeat: false, streak: 0, hbStreak: 0 }
        : { removed: false, staleHeartbeat: false, streak, hbStreak: 0 };
}


const ACP_TAG_MARK = "\x3cacp ";

// acp-kernel injects an in-place `acp_summary_*` at the compressed range as a
// generic-library fallback. This host strips it ONLY when it is redundant: the
// block's compress tool-call also carries the summary (hideConsumedCompressCalls
// keeps active-block calls), and a mid-stream insertion would shift the upstream
// prefix-cache breakpoint. Blocks created without a tool call (preflight
// compression, src/preflight.ts — #247) have NO other carrier: their anchor is
// the only place the summary reaches the model, so it must survive.
//
// Per mode (see docs/technical-notes.md "Two compression modes"): in plugin/launcher mode the
// tool call is ALWAYS in the re-sent history (the agent owns compression), so
// this strips every acp_summary and the carrier is the tool call — recognized
// by the plugin_<ts> callId minted at the tool API (#1567: an id-match alone
// was unsatisfiable there); in proxy mode
// the tool call is usually absent (ephemeral server-side execution) or
// nonexistent (preflight), so acp_summary survives as the carrier and
// systemToUser later re-voices the survivors as USER messages (leaving them at
// their anchors) for strict backends (#377).
/** True for a signed Anthropic thinking-family message: a reasoning message
 *  with a signature, or a verbatim redacted_thinking block sidecar. */
function hasSignedThinkingBlock(m: BiliMessage): boolean {
    if (m.contentType === "reasoning") return typeof m.thinkingSignature === "string" && m.thinkingSignature.length > 0;
    const raw = m.rawAnthropicBlock as { type?: unknown } | undefined;
    return raw?.type === "redacted_thinking";
}

/** #9176: kernel-side reasoning-blank gate. The kernel's reasoning-blank node
 *  (the in-kernel twin of this host's #651 drop pass) blanks the oversized
 *  reasoning runs on closed rounds (text -> ""). The host computes the
 *  per-request GATE here because the strict-echo and signed-thinking signals
 *  are host-side (the kernel CoreMessage does not carry rawAnthropicBlock).
 *  Returns the Config fragment the lane injects into the kernel Config; an
 *  `enabled: false` leaves the kernel node dormant (strict-echo / signed
 *  thinking / kill-switch). */
export function computeReasoningBlankConfig(
    msgs: BiliMessage[],
    reasoning: CompressReasoningConfig | undefined,
    strictEcho: boolean,
): { enabled: boolean; threshold: number; tail: boolean } {
    const resolved = resolveReasoningDrop(reasoning);
    const enabled = resolved.drop !== false && !strictEcho && !msgs.some(hasSignedThinkingBlock);
    return { enabled, threshold: resolved.threshold, tail: resolved.tail };
}

/** [#3222] Compute #651's drop set BEFORE core.processTurn runs: the kernel's
 *  hide-compress-calls node removes inactive-block call+result pairs INSIDE
 *  processTurn, so a pass computed on the post-turn view has lost its anchors
 *  and leaks the pre-call reasoning forever (applies to the bare name too).
 *  The inbound history always carries them. Kernel message ids are never
 *  reused within a session, so the id set stays valid across the post-turn
 *  view AND the relay round-2 re-render alike. Empty set = nothing to drop
 *  (disabled or no match) → applyReasoningDrop is a no-op. */
export function planReasoningDrop(
    msgs: BiliMessage[],
    reasoning: CompressReasoningConfig | undefined,
    strictEcho: boolean,
): Set<string> {
    // [#684] strict-echo upstreams: reasoning must round-trip with tool_calls,
    // so #651's drop must not fire. Learned/static strictness both land here.
    if (strictEcho) return new Set();
    // [#1658] Anthropic-wire twin of that gate, detected from the payload
    // itself: a reasoning message carrying a signature is a SIGNED thinking
    // block on the wire (the kernel stamps thinkingSignature from the wire
    // signature; only the Anthropic codec does), and signed thinking must
    // round-trip with its tool_use sibling or the upstream rejects the pair
    // (#684 invariant). Dropping the pre-compress run would orphan it, so
    // any signed thinking in view disables the drop for this request.
    // Presence-based and per-request: Claude sessions without extended
    // thinking keep #651's savings.
    // [#1960] redacted_thinking blocks are signed too, but the kernel codec
    // carries them as a `text` message whose rawAnthropicBlock is the verbatim
    // block (never contentType "reasoning"), so they must arm the gate as well:
    // dropping a sibling reasoning run rewrites the assistant message that
    // holds them -> "thinking or redacted_thinking blocks ... cannot be modified".
    if (msgs.some(hasSignedThinkingBlock)) return new Set();
    return dropCompressReasoningIds(msgs, reasoning);
}

/** Apply a planReasoningDrop set to any view derived from the same inbound
 *  history (steady post-turn view, relay round-2 re-render). Ops log line
 *  when anything was dropped. */
export function applyReasoningDrop(
    msgs: BiliMessage[],
    plan: Set<string>,
    log: (level: string, msg: string) => void,
    sessionId: string,
): BiliMessage[] {
    if (plan.size === 0) return msgs;
    const out = msgs.filter((m) => !plan.has(m.id));
    if (out.length !== msgs.length) {
        log("info", `[${sessionId}] compress-reasoning: dropped ${msgs.length - out.length} reasoning message(s) from closed compress turns (#651)`);
    }
    return out;
}

/** [#651] Strip oversized reasoning from closed compress turns (see
 *  src/reasoning-drop.ts) with an ops log line when anything was dropped.
 *  Standalone form for callers holding an anchor-intact array (tests, ad-hoc
 *  views); the steady request path plans around core.processTurn via
 *  planReasoningDrop/applyReasoningDrop (#3222). */
export function withReasoningDrop(
    msgs: BiliMessage[],
    reasoning: CompressReasoningConfig | undefined,
    log: (level: string, msg: string) => void,
    sessionId: string,
    strictEcho: boolean,
): BiliMessage[] {
    return applyReasoningDrop(msgs, planReasoningDrop(msgs, reasoning, strictEcho), log, sessionId);
}

// #2864: identity dedup shared by the three reasoning-pair sentinels below.
// A violation lives in the CLIENT'S re-sent history, so the same violating
// message re-fires on EVERY request (276 warns in one session, zero
// incremental info — #2864). Each distinct violating message is reported ONCE
// per episode: while it keeps violating on consecutive requests only its
// cumulative count grows (silent); a NEW identity — or one that stopped
// violating and violated again — fires the warning again, naming only the new
// identities plus the ongoing count/window. Identities are stable wire ids
// (tool-call / tool_use / call_id), a content digest when none exists; body
// text is never printed. State lives in THIS proxy process: counts reset on
// restart, which is exactly the "window" named in the log line. Bounded like
// warnedWireDropKeys (#1205): FIFO eviction, worst case a one-off re-report.
const reasoningViolationState = new Map<string, { seq: number; entries: Map<string, { count: number; lastSeen: number }> }>();
const REASONING_VIOLATION_KEY_CAP = 512;
const REASONING_VIOLATION_ENTRY_CAP = 4096;

export function _resetReasoningViolationReportsForTest(): void {
    reasoningViolationState.clear();
}

function fnv1aHex(text: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
}

/** Identity for one violating message/item. Stable wire ids win; an id-less
 *  payload falls back to a digest of its JSON form (input capped — the digest
 *  only needs stability, not collision resistance beyond 32 bits). */
function violationIdentity(wire: string, ids: string[], fallback: unknown): { key: string; display: string } {
    const clean = [...new Set(ids.filter((i) => i.length > 0))].sort();
    if (clean.length > 0) {
        const shown = clean.slice(0, 3).join(", ") + (clean.length > 3 ? ` (+${clean.length - 3})` : "");
        return { key: `${wire}|${clean.join("|")}`, display: shown };
    }
    const digest = fnv1aHex(JSON.stringify(fallback ?? null).slice(0, 8192));
    return { key: `${wire}|~${digest}`, display: `~${digest}` };
}

/** Advance this session|wire episode tracker over the current violator set.
 *  Returns the NEW/revived identities (the only ones worth a warning) plus how
 *  many previously-reported ones are still violating and their max repeat. */
function trackViolationEpisode(sessionKey: string, current: Array<{ key: string; display: string }>): { fresh: Array<{ display: string; revived: boolean }>; ongoing: number; maxRepeat: number } {
    let state = reasoningViolationState.get(sessionKey);
    if (!state) {
        state = { seq: 0, entries: new Map() };
        reasoningViolationState.set(sessionKey, state);
        if (reasoningViolationState.size > REASONING_VIOLATION_KEY_CAP) {
            const oldest = reasoningViolationState.keys().next().value;
            if (oldest !== undefined) reasoningViolationState.delete(oldest);
        }
    }
    state.seq += 1;
    const fresh: Array<{ display: string; revived: boolean }> = [];
    let ongoing = 0;
    let maxRepeat = 0;
    for (const c of current) {
        const e = state.entries.get(c.key);
        if (e && e.lastSeen === state.seq - 1) {
            e.count += 1;
            e.lastSeen = state.seq;
            ongoing += 1;
            if (e.count > maxRepeat) maxRepeat = e.count;
            continue;
        }
        const revived = e !== undefined;
        if (revived) {
            e!.count = 1;
            e!.lastSeen = state.seq;
        } else {
            state.entries.set(c.key, { count: 1, lastSeen: state.seq });
            if (state.entries.size > REASONING_VIOLATION_ENTRY_CAP) {
                const oldestEntry = state.entries.keys().next().value;
                if (oldestEntry !== undefined) state.entries.delete(oldestEntry);
            }
        }
        fresh.push({ display: c.display, revived });
    }
    return { fresh, ongoing, maxRepeat };
}

function violationTail(ongoing: number, maxRepeat: number): string {
    return ongoing > 0
        ? `; ${ongoing} already reported (up to ×${maxRepeat} repeats)`
        : "";
}

/** Format the first-seen naming clause for a fired warning. */
function violationNamed(fresh: Array<{ display: string; revived: boolean }>, ongoing: number, maxRepeat: number): string {
    const named = fresh.slice(0, 3).map((f) => f.display).join(", ") + (fresh.length > 3 ? `, …+${fresh.length - 3}` : "");
    return `${named}${fresh.some((f) => f.revived) ? " (re-violating after recovery)" : ""}${violationTail(ongoing, maxRepeat)} (window: since this proxy started)`;
}

/** [#684] Exit sentinel: in a thinking session, an assistant tool_calls
 *  message WITHOUT reasoning_content while sibling turns carry it is the
 *  signature of a split turn — strict-echo upstreams reject the whole request.
 *  The kernel turn gate makes this unreachable; warn if a new path
 *  reintroduces it. [#762] presence, not emptiness: a BLANK echo ("") is what
 *  DeepSeek accepts — counting it as absent fired on every turn of every
 *  healthy thinking session (38× in one). Only a missing field is the
 *  rejection signature. [#2864] identity dedup: each distinct violating
 *  message reports once per episode (see the tracker above), not once per
 *  request of a persistent violation. */
export function warnReasoningPairs(
    wireMessages: unknown[],
    log: (level: string, msg: string) => void,
    sessionId: string,
): void {
    let withRc = 0;
    const violators: Array<{ key: string; display: string }> = [];
    for (const m of wireMessages) {
        const msg = m as { role?: string; tool_calls?: unknown; reasoning_content?: unknown };
        if (msg?.role !== "assistant") continue;
        if (typeof msg.reasoning_content === "string") {
            withRc++;
            continue;
        }
        const tcs = Array.isArray(msg.tool_calls) ? (msg.tool_calls as Array<{ id?: unknown }>) : undefined;
        if (!tcs || tcs.length === 0) continue;
        violators.push(violationIdentity("openai", tcs.map((t) => (typeof t?.id === "string" ? t.id : "")), tcs));
    }
    if (withRc === 0) return;
    // Advance the episode clock even when nothing currently violates — a
    // healed request IS the gap that makes a later re-violation a new episode.
    const tracked = trackViolationEpisode(`${sessionId}|openai`, violators);
    if (tracked.fresh.length === 0) return;
    log("warn", `[${sessionId}] reasoning-pair-violated: ${violators.length} assistant tool-call message(s) lack reasoning_content while ${withRc} carry it — strict-echo upstreams (DeepSeek thinking mode) will reject the request; first seen: ${violationNamed(tracked.fresh, tracked.ongoing, tracked.maxRepeat)} (#684/#762/#2864)`);
}

// [#5688] shared egress repair for adjacent per-turn effort directives —
// implementation moved to its own leaf module so loop/ can import it without
// a server.ts import cycle; re-exported here for existing consumers.
export { dedupeAdjacentOutputConfig } from "./dedupe-adjacent-output-config.js";

/** [#684] Anthropic-wire twin of the openai sentinel, narrowed by [#1327]:
 *  warn only when bili itself lost thinking — a tool_use block that rode an
 *  inbound assistant message WITH a thinking block now rides an outbound
 *  assistant message with none. Outbound-only asymmetry (some tool_use turns
 *  think, others don't) is ordinary Claude Code traffic: turns without
 *  extended thinking never carry a block. #651's dropCompressReasoning can no
 *  longer create this shape either — since [#1658] the drop is gated out
 *  whenever signed thinking is in view. Turns match by stable tool_use id
 *  (the kernel codec round-trips it verbatim); benign asymmetry stays fully
 *  silent. Any remaining fire means another path lost thinking (e.g. a fold
 *  pruned the block while preserving the tool_use) — investigate. [#2864]
 *  identity dedup like the openai twin: each lost tool_use reports once per
 *  episode, not once per request of a persistent violation. [#5998] the
 *  inbound scan counts SIGNED thinking only: an unsigned thinking block is
 *  never a replayable asset on any upstream — signature-verifying peers
 *  reject it ("thinking.signature: Field required") and never-signing relays
 *  require exactly the bytes they produced verbatim — so its absence from the
 *  outbound rebuild is by design, not a violation; only a lost SIGNED pair is
 *  reportable. */
export function warnAnthropicThinkingPairs(
    inboundMessages: unknown[],
    outboundMessages: unknown[],
    log: (level: string, msg: string) => void,
    sessionId: string,
): void {
    const signedThinking = (b: { type?: string; signature?: unknown }) =>
        b?.type === "thinking" && typeof b.signature === "string" && b.signature.length > 0;
    const thinkingIds = new Set<string>();
    for (const m of inboundMessages) {
        const msg = m as { role?: string; content?: Array<{ type?: string; id?: string; signature?: unknown }> };
        if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
        if (!msg.content.some(signedThinking)) continue;
        for (const b of msg.content) {
            if (b?.type === "tool_use" && typeof b.id === "string") thinkingIds.add(b.id);
        }
    }
    if (thinkingIds.size === 0) return;
    const lost: Array<{ key: string; display: string }> = [];
    for (const m of outboundMessages) {
        const msg = m as { role?: string; content?: Array<{ type?: string; id?: string }> };
        if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
        if (msg.content.some((b) => b?.type === "thinking")) continue;
        for (const b of msg.content) {
            if (b?.type === "tool_use" && typeof b.id === "string" && thinkingIds.has(b.id)) {
                lost.push(violationIdentity("anthropic", [b.id], b));
            }
        }
    }
    // Episode clock advances on every scanned request even when nothing was
    // lost this time (same healed-gap semantics as the openai twin).
    const tracked = trackViolationEpisode(`${sessionId}|anthropic`, lost);
    if (tracked.fresh.length === 0) return;
    log("warn", `[${sessionId}] thinking-pair-violated: ${lost.length} tool_use block(s) lost their inbound thinking block in the outbound rebuild — a stripped signature pair is rejected by the API; first seen: ${violationNamed(tracked.fresh, tracked.ongoing, tracked.maxRepeat)} (#684/#1327/#2864)`);
}

/** [#684,#1479] Responses-wire sentinel, run-based: the rejection signature on
 *  strict-echo upstreams is an assistant RUN (maximal consecutive stretch of
 *  reasoning / assistant message / function_call / custom_tool_call items) that
 *  carries a tool call but NO reasoning item. The old immediate-precedence check
 *  reset on every non-reasoning item and flagged every healthy [reasoning,
 *  message, function_call] turn and multi-call run (#1479: 798× in one session's
 *  log, mostly passing requests) — a message between the echo and the calls is
 *  normal run order, not a violation. Names the orphaned call_ids. [#2864]
 *  identity dedup like the openai twin: each orphaned call reports once per
 *  episode, not once per request of a persistent violation. */
export function warnResponsesReasoningPairs(
    input: unknown[],
    log: (level: string, msg: string) => void,
    sessionId: string,
): void {
    let withReasoning = 0;
    let split = 0;
    let runs = 0;
    const orphans: Array<{ key: string; display: string }> = [];
    let runCalls = 0;
    let runReasoning = 0;
    let runIdents: Array<{ key: string; display: string }> = [];
    const closeRun = (): void => {
        if (runCalls > 0 && runReasoning === 0) {
            split += runCalls;
            runs++;
            orphans.push(...runIdents);
        }
        runCalls = 0;
        runReasoning = 0;
        runIdents = [];
    };
    for (const item of input) {
        const it = item as { type?: string; role?: string; call_id?: string };
        const t = it?.type;
        if (t === "reasoning") {
            withReasoning++;
            runReasoning++;
            continue;
        }
        if (t === "function_call" || t === "custom_tool_call") {
            runCalls++;
            runIdents.push(violationIdentity("responses", typeof it.call_id === "string" ? [it.call_id] : [], it));
            continue;
        }
        // a call's output belongs to the same assistant turn as the call
        if (t === "function_call_output" || t === "custom_tool_call_output") continue;
        if (t === "message" && it.role === "assistant") continue;
        closeRun();
    }
    closeRun();
    if (withReasoning === 0) return;
    // Episode clock advances on every scanned request even when no run is
    // orphaned right now (same healed-gap semantics as the openai twin).
    const tracked = trackViolationEpisode(`${sessionId}|responses`, orphans);
    if (tracked.fresh.length === 0) return;
    log("warn", `[${sessionId}] reasoning-pair-violated: ${split} tool-call item(s) in ${runs} assistant run(s) lack any reasoning item while ${withReasoning} exist — strict-echo upstreams will reject the request; first seen: ${violationNamed(tracked.fresh, tracked.ongoing, tracked.maxRepeat)} (#684/#1479/#2864)`);
}

/** Carrier-evidence index for stripKernelSummaries (#2042).
 *
 *  #1567 hardening: a plugin-fold block's in-place anchor is redundant ONLY
 *  while the client's own compress pair for that exact fold actually rides
 *  the (post-prepare) history. The pair is recognized by tool name plus the
 *  folded range quoted in its call args — flat {startId,endId} or
 *  {content:[{startId,endId}]}, both accepted by the plugin tool API. This
 *  restores the self-verifying carrier handoff a raw prefix strip lost: a
 *  pruned or contract-violating client (pair absent) keeps the anchor, so an
 *  active fold never ends up with zero carriers. It also covers kernel-side
 *  pruning: hideConsumedCompressCalls (KEEP_LAST_ORPHANED) runs in the
 *  pipeline BEFORE this strip, so an older pair already hidden from the wire
 *  is absent here and its anchor correctly survives. Unparseable args count
 *  as no match (anchor kept — fail-safe direction). Blocks predating range
 *  recording (no startRef/endRef) degrade to "any compress call present",
 *  the pre-hardening prefix-strip behavior.
 *
 *  #2042: the evidence is collected in ONE pass over the (post-kernel)
 *  history instead of rescanning it per active block (O(B×N) → O(N+B+R)).
 *  It MUST be rebuilt from THIS history on every call — the kernel may have
 *  pruned earlier pairs since prepare, so no pre-prepare cache may be
 *  reused. Compress-call args are parsed lazily (only when an active plugin
 *  block with recorded refs needs exact matching) and each call's args are
 *  parsed at most ONCE, whereas the old per-block scan reparsed them for
 *  every block. */
function buildCarrierIndex(messages: BiliMessage[]): { callIds: Set<string>; compressCalls: BiliMessage[]; ensureRangePairs: () => Map<string, Set<string>> } {
    const callIds = new Set<string>();
    const compressCalls: BiliMessage[] = [];
    for (const m of messages) {
        if (m.contentType !== "tool-call") continue;
        if (m.toolCallId) callIds.add(m.toolCallId);
        if (m.toolName === COMPRESS_TOOL_NAME) compressCalls.push(m);
    }
    let rangePairs: Map<string, Set<string>> | null = null;
    const ensureRangePairs = (): Map<string, Set<string>> => {
        if (!rangePairs) {
            rangePairs = new Map<string, Set<string>>();
            for (const c of compressCalls) {
                let parsed: unknown;
                try {
                    parsed = JSON.parse(c.text ?? "");
                } catch {
                    continue;
                }
                const obj = parsed as { startId?: string; endId?: string; content?: unknown };
                const ranges: Array<{ startId?: string; endId?: string }> = Array.isArray(obj?.content) ? (obj.content as Array<{ startId?: string; endId?: string }>) : [obj];
                for (const r of ranges) {
                    if (typeof r?.startId !== "string" || !r.startId || typeof r?.endId !== "string" || !r.endId) continue;
                    let ends = rangePairs.get(r.startId);
                    if (!ends) { ends = new Set<string>(); rangePairs.set(r.startId, ends); }
                    ends.add(r.endId);
                }
            }
        }
        return rangePairs;
    };
    return { callIds, compressCalls, ensureRangePairs };
}

export function stripKernelSummaries(messages: BiliMessage[], state: CompressionState): BiliMessage[] {
    const { callIds, compressCalls, ensureRangePairs } = buildCarrierIndex(messages);
    const carried = new Set<string>();
    for (const b of state.blocks) {
        if (!b.active || !b.compressCallId) continue;
        // #1567: plugin tool API folds are minted a synthetic plugin_<ts> callId
        // the client can never echo, so the plain id match is unsatisfiable for
        // them — yet the client's own re-sent compress pair IS their carrier by
        // contract, making the in-place anchor redundant. Strip it, but only
        // while that pair actually rides the (post-prepare) history: a pruned
        // or contract-violating client must never lose the summary outright
        // (zero carriers).
        // Preflight blocks (no compressCallId) keep skipping above: no tool
        // call exists for them, so their anchor is the only carrier.
        // #9883: match the re-sent carrier by the range it REQUESTED (its args),
        // not the covered frontier — startRef/endRef now record actual coverage,
        // which withdrawal can shrink below the request. Fall back to startRef/
        // endRef for legacy blocks persisted before requestedStartRef existed.
        const reqStart = b.requestedStartRef ?? b.startRef;
        const reqEnd = b.requestedEndRef ?? b.endRef;
        const present = isPluginFoldCallId(b.compressCallId)
            ? (!reqStart || !reqEnd ? compressCalls.length > 0 : ensureRangePairs().get(reqStart)?.has(reqEnd) ?? false)
            : callIds.has(b.compressCallId);
        if (present) {
            carried.add(`acp_summary_${b.blockId}`);
        }
    }
    return messages.filter((m) => !(m.id ?? "").startsWith("acp_summary_") || !carried.has(m.id));
}


export function diagTagSummary(messages: CoreMessage[], sessionId: string, strategy: string): string {
    let textTagged = 0;
    let toolTagged = 0;
    for (const m of messages) {
        const hasTag = (m.text ?? "").includes(ACP_TAG_MARK);
        if (!hasTag) continue;
        if (m.contentType === "tool-call" || m.contentType === "tool-result") toolTagged++;
        else textTagged++;
    }
    const expectNote =
        strategy === "text-only" ? "should be 0 tool tagged"
        : strategy === "text-plus-tool-result" ? "tool-tagged = tool-result count (tool-call must stay 0)"
        : "";
    return `[${sessionId}] processTurn: ${messages.length} msgs, renderTags=${strategy}, ${textTagged} text tagged, ${toolTagged} tool tagged${expectNote ? ` (${expectNote})` : ""}`;
}

export function diagNudge(turn: { nudge?: { shouldInject: boolean; reason: string; contextUsage: number; tier: number | null; breakdown?: Record<string, number> } | null }, sessionId: string, tokenCount: number, limit: number, model: string | undefined, willInject: boolean, decidePending = false, surfaceOff?: string): string {
    const n = turn.nudge;
    if (!n) return `[${sessionId}] nudge: unavailable`;
    const b = n.breakdown ?? {};
    const pct = limit > 0 ? `${Math.round((tokenCount / limit) * 100)}%` : "?";
    const growth = b["growth"] ?? 0;
    const floor = b["growthFloor"] ?? 0;
    const interval = b["nudgeGrowthTokens"] ?? 0;
    const pendingT1 = b["pendingT1"] ?? 0;
    const ref = b["growthReference"] ?? 0;
    // "INJECT" only when the nudge actually reaches the upstream payload. When
    // armed but suppressed by config/mode, say so explicitly so the log never
    // lies about delivery (#451, same class as #413). #3004: when the
    // model-decided gate still has to run, delivery is NOT settled at label
    // time — say PENDING (the [acp-decide] verdict line follows) instead of
    // claiming INJECT for a round the model may veto.
    const inject = willInject
        ? (decidePending ? `INJECT-PENDING T${n.tier ?? "?"}` : (n.shouldInject ? `INJECT T${n.tier ?? "?"}` : `INJECT-ESC T${n.tier ?? "?"}`))
        : (n.shouldInject ? `ARMED-SUPPRESSED T${n.tier ?? "?"}` : "idle");
    const modelTag = model ? ` model=${model}` : "";
    // #3884: why an armed nudge stayed suppressed — reachability-off lanes name
    // the observed top-level tools so the next omnibus rename is greppable here
    // (`surface=off(top-level=[...])`) instead of arriving as a user incident.
    const offTag = surfaceOff ? `, ${surfaceOff}` : "";
    return `[${sessionId}] nudge ${inject}: usage=${pct} (${tokenCount}/${limit}), growth=${growth}/${floor} (ref=${ref}, interval=${interval}), pendingT1=${pendingT1}/${interval}${modelTag}${offTag}, reason="${n.reason.slice(0, 120)}"`;
}

// Zero-baseline sessions are judged conservatively ONLY when they arrived
// anonymously AND hold no usage-grade anchor yet (prefix-affinity
// mints/forks/reloads, #553): they carry the full raw history but no
// measurement yet, so feeding 0 blinds the nudge (usage 0%, growth ref 0)
// and no compression trigger fires until overflow. An anchored anonymous
// session continues a MEASURED lineage — it sizes on the anchor exactly like
// an explicit session (#2033); the raw-history bound remains ONLY for the
// genuinely anchor-less case below. Explicit-identity zero-baseline sessions
// previously stayed at 0 on the assumption
// that they "self-heal via the next measured usage report" — an assumption
// that breaks for upstreams that NEVER report usage (ChatGPT-login backends,
// #728): lastInputTokens stays 0 for the whole session, and the kernel's
// decideNudge is structurally unfireable at tokenCount == 0 (growth ref falls
// back to tokenCount itself → growth ≡ 0; firstSightMassReady/pressure bands
// all require usage >= their pct lines). #728 fix: such sessions fall back to
// the PREVIOUS turn's locally-measured outbound payload upper bound
// (session.stats.localInputEstimate, recorded in prepare* each turn). The
// #4805: the meter-side size guard (anchorImpossible below) also requires an ABSOLUTE gap,
// not just the ratio: on early/small sessions the char-count upper bound is already an order
// of magnitude above the real token count, so a pure-ratio test would demote healthy small
// anchors to estimates and lose usage-grade sizing exactly where it is cheapest to keep.
const SIDE_LANE_ANCHOR_MIN_ABS_DELTA = 25_000;
// The anchor's OWN request snapshot (lastUsagePayloadUpper, taken at settle)
// carries the honesty margin: a usage report can legitimately under-report a
// text-heavy payload by ~8x (#1820 B — char-bound 220k over a 5k report), so the
// anchor size alone cannot prove pollution; requiring the payload to ALSO tower
// 8x over the payload of the request that produced the anchor keeps #1820 B's
// honest anchors on the fast path while #4805's side-lane sample (anchor request
// ~3k upper, main payload ~680k upper) is refused with 2-20x margin.
const SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO = 8;
// #7444: upstream clipping (agy-cli's 112 KiB replay cap) only bites on
// multi-MiB sessions — the clip is a fixed byte budget, so the report-vs-payload
// gap only becomes proof of clipping once the forwarded history is far above it.
// 500K chars (~125K tokens) is the floor: below it, a dense-code payload can
// legitimately outrank an honest report by 16x+ (#1820 B e2e: 186K chars over
// a 5k report = 37x) and the anchor must stay on the fast path.
const CLIPPED_REPORT_MIN_OUTBOUND = 500_000;
// #7444: minimum outbound-char-bound / report ratio that proves clipping.
// 16x sits above the honest dense-code under-report band (#1820 B e2e observed
// up to ~37x chars-per-token, but only below the 500K floor) and below the
// agy-cli clip's ~40x gap, so it separates the two without a per-host knob.
const CLIPPED_REPORT_MIN_RATIO = 16;

// estimator only errs EARLY (char-count upper bound → compress earlier, never
// later), is active only while lastInputTokens == 0 (a real usage report takes
// precedence immediately — same invariant as #604's armFailureShrink
// exception), and self-corrects after every fold (the post-fold payload
// shrinks → the next estimate drops). Turn 1 of a fresh explicit session
// still feeds 0 (nothing measured yet; nothing pending either), so
// first-turn behavior is byte-identical to pre-#728.
export function effectiveTokenCount(session: Session, msgs: CoreMessage[], inboundImageTokens = 0): { tokens: number; source: "usage" | "estimate" } {
    // #4383: branch 1's usage grade describes the cycle that PRODUCED it — it
    // says nothing about whether reports are still arriving. When the anchor
    // is cycle-stale (the last send's relay estimate outranks the last settle
    // in time — see usageAnchorCycleStale) the anchors below are frozen
    // history, not a measurement of this payload: skip them and fall through
    // to the per-send measurements (#1595's "ride local estimates" promise)
    // until a real report re-anchors. In #4383 the anchor sat at 4733 while
    // the outbound grew past 300K: growth read as 0 for 154 consecutive
    // turns and the nudge never fired.
    const anchorStale = usageAnchorCycleStale(session.stats);
    // #1492: only usage-grade baselines are authoritative sizing inputs. An
    // estimate-sourced value describes ONE turn's outbound — possibly the FULL
    // raw history on an unfolded fallback turn — and pinning the nudge to it
    // misreads a folded ~160K payload as 1.27M for every later failed turn.
    // Fall through to the per-turn local measurements, which track the actual
    // outbound view (post-fold normally, raw when the transform failed).
    // #1839: an overflow arm rides in here too — it is evidence, not billing,
    // but it is bounded by the declared/stated window so it cannot produce
    // the >100% ghost class, and the next real usage report overwrites it.
    // #4383 (both guards): stale-small — a sidecar/side-request sample under
    // the same session id, superseded by later main sends — must not freeze the
    // meter either; fall through to the fresher measurement.
    // #4805 (size guard): a FRESH tiny anchor can still be lane pollution — a
    // 2-message side request's usage (5100 tok) overwrote a 1700-message
    // conversation's anchor and froze compression until the context blew the
    // window. Time-based staleness cannot catch it (it is seconds old), but the
    // size dimension can: a usage sample cannot describe a resent history whose
    // own upper bound is ~an order of magnitude larger. Fall through to the
    // local estimate then — the nudge sizes the payload it actually sees.
    const payloadUpperNow = estimateCoreMessagesUpper(msgs) + inboundImageTokens;
    const anchorImpossible = session.stats.lastInputTokens > 0
        && (session.stats.lastUsagePayloadUpper ?? 0) > 0
        && payloadUpperNow >= session.stats.lastInputTokens * SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO
        && payloadUpperNow >= session.stats.lastUsagePayloadUpper! * SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO
        && payloadUpperNow - session.stats.lastInputTokens > SIDE_LANE_ANCHOR_MIN_ABS_DELTA;
    // #7444: upstream clipping (agy-cli clips to 112 KiB due to agy.exe's 128 KiB
    // ACP prompt limit) makes the usage report describe the CLIPPED payload, not
    // the full payload bili sent. anchorImpossible cannot catch this: condition B
    // requires the current payload to tower 8x over the producer's snapshot, but
    // both are at the same scale because bili sent the full history both times.
    // The distinguishing fact: the outbound char-bound (localInputEstimate) towers
    // 16x+ over the report AND is itself multi-megabyte (>= 500K chars). An
    // honest report of a small-to-medium payload can legitimately under-report
    // by 16x+ on dense code/JSON (chars-per-token up to ~37x observed in #1820
    // B's e2e harness), but the clipped-payload class only manifests on
    // multi-MiB sessions where the upstream's byte cap (112–128 KiB) is far
    // below the forwarded history. The 500K-char floor keeps the #1820 B
    // honesty margin (186K-char harness) on the fast path.
    const reportClipped = session.stats.lastInputTokens > 0
        && (session.stats.localInputEstimate ?? 0) >= session.stats.lastInputTokens * CLIPPED_REPORT_MIN_RATIO
        && (session.stats.localInputEstimate ?? 0) >= CLIPPED_REPORT_MIN_OUTBOUND;
    // #5135: pending compress credit proves THIS session executed its own fold
    // since the last settle — applyRanges (stream.ts) already netted the
    // savings out of lastInputTokens while lastUsageGradeTokens still carries
    // the pre-fold report. Until processTurn materializes the fold and clears
    // the credit, the resent history still contains the covered originals, so
    // the raw inbound upper bound legitimately towers over the last OUTBOUND
    // snapshot on long sessions — letting anchorImpossible stand would refuse
    // this session's own honest anchor and hand the meter the stale pre-fold
    // grade (false pressure-T2 right after a successful T1). Credit can only
    // be minted by this conversation's own folds (foreign usage samples write
    // none), so it exempts exactly this window; the #4805/#4849 anchor-
    // pollution refusal stays fully armed when credit == 0.
    // #5135+#4383 field fix: this branch deliberately overrides cycle-staleness
    // too. A compress BURST (turns whose only output is compress calls) never
    // reaches an upstream settle, so prepare stamps contextTokensSource=
    // "estimate" every turn and usageAnchorCycleStale() stays true for the
    // whole burst — pre-fix the credit exemption was dead exactly when it was
    // needed, the meter fell through to the raw INBOUND upper bound (the full
    // resent history), and a just-folded session read 238112/212992 = 112%
    // "pressure" while its actual outbound was 83K — the phantom that kept
    // re-nudging the model into the very compress loop the folds were supposed
    // to end. The credit window is still bounded: the next real settle clears
    // it (loop/core.ts), so this cannot freeze the meter; zero is a valid
    // drained reading (kernel treats 0 as unknown).
    if (session.stats.lastInputTokensSource === "usage" && (session.stats.compressCreditTokens ?? 0) > 0 && session.stats.lastInputTokens >= 0) return { tokens: session.stats.lastInputTokens, source: "usage" };
    if (!anchorStale && !anchorImpossible && !reportClipped && session.stats.lastInputTokens > 0 && (session.stats.lastInputTokensSource === "usage" || session.stats.lastInputTokensSource === "overflow-arm") && staleSmallAnchorFallback(session.stats, session.stats.lastInputTokens) === null) return { tokens: session.stats.lastInputTokens, source: "usage" };
    // #1820: right after a preflight rebuild the usage-grade baseline above is
    // momentarily absent (the rebuild request's own report hasn't landed yet,
    // or the upstream never reports), and every branch below sizes on the
    // INCOMING RAW history — the very mass the rebuild just folded away —
    // inflating the meter ~3.4× (char-count upper bound) and firing a phantom
    // EMERGENCY nudge into an already-at-window context. Decide against the
    // rebuilt payload's measured size instead (same quantity the preflight fit
    // gate checked); setPostRebuildAnchor bounds the lifetime so never-
    // reporting upstreams fall back to legacy sizing rather than a frozen meter.
    const anchored = postRebuildAnchorTokens(session);
    if (anchored > 0) return { tokens: anchored, source: "estimate" };
    const raw = payloadUpperNow;
    // #1569/#1839: while the latest baseline is not usage-grade (the transient
    // window right after a failed turn), sizing on ANY re-derived view is how
    // ghosts enter: #1569 first tried min(est, raw) — the char-count upper
    // bound, ~3.5× high on code/JSON — then the calibrated estimate of the
    // INBOUND msgs; but msgs is the client's FULL resubmitted history, which
    // carries unfolded raw content that server-side folding never shrank
    // (#1839: one aborted turn armed 719521 and this branch re-amplified it to
    // 2939167 in the same decision — 20.5× above the real 143419). The only
    // number available without inflation is the last REAL usage report
    // itself. Growth between reports is backstopped by preflight (it measures
    // the actual outbound payload before every forward) and the nudge
    // reference re-anchors as soon as the next usage lands (#1595).
    // #2033: this check runs BEFORE the anonymous-prefix-affinity fallback so
    // an anchored anonymous session (a measured lineage continued through pfa-*
    // resolution) sizes on the anchor too — pre-fix the anonymous early return
    // handed it the full raw-history bound right after one failed turn, the
    // exact ghost path #1839 closed for explicit sessions. Never-reporting
    // upstreams (#553/#728) are unaffected: their anchor stays absent, so the
    // fail-closed upper bounds below still apply.
    const grade = session.stats.lastUsageGradeTokens;
    if (!anchorStale && !reportClipped && grade !== undefined && grade > 0) {
        // #4383: stale-small retained anchor — the calibrated local estimate
        // of the current outbound is strictly better than the char-count
        // branches below (#1839 inflation), so it wins immediately.
        const fallback = staleSmallAnchorFallback(session.stats, grade);
        if (fallback !== null) return { tokens: fallback, source: "estimate" };
        return { tokens: grade, source: "usage" };
    }
    // #553: zero-baseline ANCHOR-LESS anonymous sessions (prefix-affinity
    // mints/forks/reloads) fall back to the raw-history upper bound — see the
    // function header for why feeding 0 blinds them.
    if (session.metadata.anonymousPrefixAffinity) return { tokens: raw, source: "estimate" };
    const est = session.stats.localInputEstimate ?? 0;
    if (est <= 0) return { tokens: 0, source: "estimate" };
    return { tokens: Math.min(est, raw), source: "estimate" };
}

/** #1492: secondary processTurn feeds (count-token previews, the codex
 *  forged-compact handoff, the absorb view) must not light the kernel's
 *  emergency bands on an estimate-grade poison — only a usage-grade baseline
 *  describes real billing. 0 reads as "unknown" to the kernel. */
export function usageGradeInputBaseline(session: Session): number {
    return session.stats.lastInputTokensSource === "usage" ? session.stats.lastInputTokens : 0;
}

// #1403: top-level prompt_cache_key is NOT part of the Anthropic Messages API.
// It is the omp plugin's session id stamped for the proxy's identity chain
// (#268); the fully-processed path strips it (prepareAnthropic), but every
// VERBATIM forward branch (side-request passthrough #388, hop-marker chain
// passthrough, bypass/passthrough marks, route/global passthrough #661,
// decode-fail fallback) used to ship the raw buffer through — strict-schema upstreams
// (opencode zen: "prompt_cache_key: Extra inputs are not permitted") 400'd
// the request. Strip on those branches too. A body WITHOUT the field passes
// back byte-identical, so #661's fingerprinting contract is untouched in the
// normal case.
export function scrubAnthropicPck(protocol: WireProtocol | null, bodyBuffer: Buffer, log: (level: string, msg: string) => void): Buffer {
    if (protocol !== "anthropic" || bodyBuffer.length === 0) return bodyBuffer;
    let parsed: unknown;
    try {
        parsed = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
        return bodyBuffer;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return bodyBuffer;
    const p = parsed as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(p, "prompt_cache_key")) return bodyBuffer;
    delete p.prompt_cache_key;
    log("debug", `stripped prompt_cache_key from verbatim anthropic forward (#1403)`);
    return Buffer.from(JSON.stringify(p), "utf8");
}

// #6539: protocol-neutral egress scrub for the bili-owned msgid transport
// fields (biliMsgIds / biliLedgerSeqs, src/msgid-pin.ts). Same contract as
// prompt_cache_key (#1403): the four fully-processed prepares strip them
// unconditionally, but every VERBATIM forward branch (side-request passthrough,
// hop-marker chain, bypass/passthrough marks, route/global passthrough #661,
// decode-fail fallback, count_tokens) bypasses the prepares — a stamped
// full-resend body would otherwise ship biliMsgIds to a real model endpoint
// (strict-schema upstreams 400 'Extra inputs are not permitted'; #661 body
// fingerprinting breaks). A body WITHOUT the fields passes back
// byte-identical, so #661's contract is untouched in the normal case.
export function scrubMsgIdFields(bodyBuffer: Buffer, log: (level: string, msg: string) => void): Buffer {
    if (bodyBuffer.length === 0) return bodyBuffer;
    let parsed: unknown;
    try {
        parsed = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
        return bodyBuffer;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return bodyBuffer;
    const p = parsed as Record<string, unknown>;
    const hasIds = Object.prototype.hasOwnProperty.call(p, MSG_IDS_BODY_FIELD);
    const hasSeqs = Object.prototype.hasOwnProperty.call(p, MSG_SEQS_BODY_FIELD);
    if (!hasIds && !hasSeqs) return bodyBuffer;
    if (hasIds) delete p[MSG_IDS_BODY_FIELD];
    if (hasSeqs) delete p[MSG_SEQS_BODY_FIELD];
    log("debug", "stripped biliMsgIds/biliLedgerSeqs from verbatim forward (#6539)");
    return Buffer.from(JSON.stringify(p), "utf8");
}

// #8994 envelope retirement (review F1): x_bili_env / x_bili_system are
// bili-internal carriers. The envelope wire is retired, but a version-skewed
// old client can still ship an envelope-only body, and a verbatim-forward
// lane would relay those internal fields to the external upstream verbatim —
// the #6539/#1757 contract ("bili-internal fields never reach the upstream")
// demands the same scrub treatment the msgid carriers get. A body WITHOUT the
// fields passes back byte-identical (same Buffer object), so #661's
// fingerprinting contract is untouched in the normal case.
export function scrubBiliEnvelopeFields(bodyBuffer: Buffer, log: (level: string, msg: string) => void): Buffer {
    if (bodyBuffer.length === 0) return bodyBuffer;
    let parsed: unknown;
    try {
        parsed = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
        return bodyBuffer;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return bodyBuffer;
    const p = parsed as Record<string, unknown>;
    const hasEnv = Object.prototype.hasOwnProperty.call(p, "x_bili_env");
    const hasSys = Object.prototype.hasOwnProperty.call(p, "x_bili_system");
    if (!hasEnv && !hasSys) return bodyBuffer;
    if (hasEnv) delete p["x_bili_env"];
    if (hasSys) delete p["x_bili_system"];
    log("debug", "stripped x_bili_env/x_bili_system from verbatim forward (envelope retired #8994 — internal fields never reach the upstream, #6539/#1757)");
    return Buffer.from(JSON.stringify(p), "utf8");
}

// #1757: protocol-neutral companion to scrubAnthropicPck for opt-in
// compat.dropFields — client-fixed fields some strict-schema gateways reject
// (SenseNova Responses 400 'json: unknown field "summary"' on pi-ai's fixed
// reasoning.summary). Structural key deletion only (string leaves such as
// tool-call arguments are never touched); a body with none of the configured
// paths passes back byte-identical, so #661's fingerprinting contract is
// untouched in the normal case (same guarantee as #1403).
export function scrubCompatDrop(bodyBuffer: Buffer, dropPaths: readonly string[], log: (level: string, msg: string) => void): Buffer {
    if (dropPaths.length === 0 || bodyBuffer.length === 0) return bodyBuffer;
    let parsed: unknown;
    try {
        parsed = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
        return bodyBuffer;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return bodyBuffer;
    const dropped = dropCompatFieldsJson(parsed as Record<string, unknown>, dropPaths);
    if (dropped === 0) return bodyBuffer;
    log("info", `stripped ${dropped} field(s) per compat.dropFields (${dropPaths.join(", ")}) from verbatim forward (#1757)`);
    return Buffer.from(JSON.stringify(parsed), "utf8");
}

export function isCountTokensRequest(method: string, urlPath: string, hasBody: boolean): boolean {
    return (
        method === "POST" &&
        hasBody &&
        !knobCountTokensPassthrough() &&
        (urlPath.endsWith("/messages/count_tokens") || googlePathKind(urlPath) === "count-tokens")
    );
}

export function prepareCountTokens(
    parsed: AnthropicRequestBody,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    session: Session,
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
        // #8949: thread the egress-plane flag so an idless body mints NO id
        // ("" = no identity yet, the retired acp_flow placeholder's role)
        // instead of an h_ content hash; stampEgressRids below stamps it to
        // the prospective r<rid> before the kernel sees it.
        // #8949: the codec's cacheControls map is keyed by the minted id, which
        // collapses to "" on the egress plane; the breakpoints ride the
        // per-message cacheControl sidecar instead (rebuilt below from the
        // stamped ids). Destructure msgs only.
        const { msgs } = anthropicToCore(parsed, { egressPlaneOn: egressPlaneGateOn() });
        // Read-only preview: same render strategy as the anthropic main lane
        // (#8523), so the returned count matches what is actually forwarded.
        // #8949 follow-up: the plane is ARMED here (egressPlaneOn) and an idless
        // body arrives with no id. Stamp the prospective r<rid> first so the
        // preview counts what the plane would actually serve — and so every
        // row sits in the r<rid> citation space the kernel renders. No-op when
        // the plane is off.
        const stampedMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, msgs, undefined);
        const turn = core.processTurn({ messages: stampedMsgs, state: session.state, config: { ...config, egressPlaneOn: egressPlaneGateOn() }, tokenCount: usageGradeInputBaseline(session), renderTags: knobRenderNone() ? "none" : "text-plus-tool-result" });
        // #9176: no host-side strip — count what the main lane actually forwards (it no longer strips),
        // so the returned count matches the forwarded bytes.
        const stripped = turn.messages as BiliMessage[];
        const rebuiltMessages = coreToAnthropic(stripped, clientCacheControlsFromSidecars(stripped));
        log("info", `[${sessionId}] count_tokens pruned: ${stampedMsgs.length} → ${stripped.length} msgs`);
        const rebuilt: AnthropicRequestBody = { ...parsed, messages: rebuiltMessages };
        delete (rebuilt as Record<string, unknown>).prompt_cache_key;
        delete (rebuilt as Record<string, unknown>)[MSG_IDS_BODY_FIELD]; // #6539: egress hygiene
        delete (rebuilt as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
        return {
            body: JSON.stringify(rebuilt),
            session,
            processedMessages: [],
            originalMessages: stampedMsgs,
            protocol: "anthropic",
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
        log("warn", `[${sessionId}] count_tokens prune failed, forwarding unchanged: ${String(err)}`);
        const fallback: AnthropicRequestBody = { ...parsed };
        delete (fallback as Record<string, unknown>).prompt_cache_key;
        delete (fallback as Record<string, unknown>)[MSG_IDS_BODY_FIELD]; // #6539: egress hygiene
        delete (fallback as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
        return {
            body: JSON.stringify(fallback),
            session,
            processedMessages: [],
            originalMessages: [],
            protocol: "anthropic",
            stream: false,
            compressInjected: false,
            flowSystem: "",
        };
    }
}

type ForwardTarget = {
    upstreamUrl: string;
    headers: Record<string, string>;
    proxyUrl: string | undefined;
    /** #2809: diagnostic-only — the proxy the auto chain would have picked
     *  while default-direct mode ran this request directly. Rendered into
     *  failure surfaces (log/502/alert/loop re-request), never used for egress. */
    skippedProxy?: SkippedProxyInfo;
};

// Log each unique (host, proxy, source) upstream-proxy decision once so the
// proxy choice is visible without per-request spam. Catches the "silent proxy"
// case where an env/system proxy is picked up unexpectedly.
const loggedUpstreamProxyDecisions = new Set<string>();
function logUpstreamProxyDecision(opts: ProxyOptions, upstreamUrl: string | undefined, decision: UpstreamProxyDecision): void {
    if (!upstreamUrl) return;
    let host = upstreamUrl;
    try {
        host = new URL(upstreamUrl).host;
    } catch {
        /* keep the raw url as the key */
    }
    // Dedup key uses the real host (internal, never logged); the log line masks
    // non-public hosts (#255) so a private upstream/proxy address never leaks.
    const key = `${host}|${decision.proxy ?? ""}|${decision.source}`;
    if (loggedUpstreamProxyDecisions.has(key)) return;
    loggedUpstreamProxyDecisions.add(key);
    // #8173: the PROXY half of this line uses the diagnostics masker, which
    // keeps loopback addresses verbatim — the skipped-proxy hint (#2809) names
    // the same loopback proxy, and the operator must be able to match the two
    // lines to see "auto-detected 127.0.0.1:7897 but direct was chosen".
    // Non-loopback proxies stay masked exactly as before.
    const via = decision.proxy ? `via ${maskUrlForDiagnostics(decision.proxy)}` : "direct";
    logMsg(opts, "info", `[upstream-proxy] ${maskHostPortForLog(host)} ${via} (source=${decision.source})`);
}

// #1757: the destination URL exactly as buildForwardTarget will fetch it.
// Shared by the early verbatim branches, which resolve compat.dropFields
// before reaching forward()'s final-boundary resolution — both sides must
// derive the same URL or per-provider drops would mismatch.
export function forwardUpstreamUrl(req: http.IncomingMessage, opts: ProxyOptions, route: ReturnType<typeof resolveUpstream>): string {
    // route.rewrittenUrl may use a `mitm://` scheme (for config-lookup
    // distinction — see resolveUpstream). fetch needs the real https://
    // scheme, so strip mitm:// back to https:// for the actual upstream request.
    const reqUrl = req.url ?? "";
    const isAbsoluteUrl = /^https?:\/\//i.test(reqUrl);
    const rewritten = route ? route.rewrittenUrl : isAbsoluteUrl ? reqUrl : opts.upstream + reqUrl;
    return rewritten.replace(/^mitm:\/\//, "https://");
}

export function buildForwardTarget(
    req: http.IncomingMessage,
    opts: ProxyOptions,
    route: ReturnType<typeof resolveUpstream>,
    affinity?: string,
    hopMarker?: string,
): ForwardTarget {
    const upstreamUrl = forwardUpstreamUrl(req, opts, route);
    const headers: Record<string, string> = {};
    const reqConnNamed = connectionNamedHeaders(req.headers["connection"]);
    for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (UPSTREAM_HOP_HEADERS.has(lower) || reqConnNamed.has(lower) || v === undefined) continue;
        // #1884: loopback re-sign markers are internal to the bili tunnel —
        // they must never reach the upstream (they carry the credential).
        if (lower === APIG_RESIGN_HEADER || lower === APIG_RESIGN_CREDENTIAL_HEADER) continue;
        headers[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    // #300: stamp the chain marker AFTER copying inbound headers so it wins
    // over any inbound value (only set when this instance processed the
    // request; a passthrough leaves the inbound marker — if any — intact so it
    // keeps propagating down the chain).
    if (hopMarker !== undefined) headers[BILI_HOP_HEADER] = hopMarker;
    // #409: mark every /bili/ absolute-URL forward so a management plane
    // reached through this tunnel (self, NAT hairpin, chained bili) can
    // recognize and reject it — see the admin gate in handle().
    // #1073: exception — loopback peer → loopback IP-literal destination on a
    // management path: any same-machine process can already connect straight
    // to that destination's port, so the marker adds no protection there while
    // it 403s legitimate inter-instance probes (health checks between sibling
    // instances). Remote peers and non-literal hostnames keep the marker
    // unconditionally (NAT-hairpin / DNS-rebinding protection intact).
    if (route?.tunnel) {
        let destLoopback = false;
        let destAdminPath = false;
        try {
            const du = new URL(upstreamUrl);
            const lit = parseIpLiteral(du.hostname.replace(/^\[|\]$/g, ""));
            destLoopback = lit !== null && classifyIp(lit) === "loopback";
            const dp = du.pathname;
            destAdminPath = dp === "/__bili/" || dp.startsWith("/__bili/") || dp === "/__acp/" || dp.startsWith("/__acp/");
        } catch {
            // unparseable upstream URL — stamp defensively
        }
        if (!(isLoopbackAddress(req.socket.remoteAddress) && destLoopback && destAdminPath)) headers[BILI_TUNNEL_HEADER] = "1";
    }
    headers["host"] = new URL(upstreamUrl).host;
    // #3073: shared with the WS lane's final egress so probe and turn carry
    // the same beta surface (see stripRemoteCompactionBetaFeature).
    stripRemoteCompactionBetaFeature(headers);
    // Forward a client-provided Responses session identity only when it was
    // carried in the body rather than an existing request header.
    // #2218/#1931: the plugin-protocol header x-bili-plugin-conversation is
    // bili-internal — no third-party upstream can read it — so a plugin host
    // (dsh desktop) whose ONLY identity signal it is would otherwise arrive
    // at a relay with zero usable session signal and lose sticky routing /
    // cache pools (workbuddy hub and sub2api both key off x-session-id).
    // Treat it like "no header": forward the affinity as x-session-id.
    const convSource = conversationHeaderSource(req.headers);
    if (affinity && (!convSource || convSource.name === "x-bili-plugin-conversation")) {
        headers["x-session-id"] = affinity;
    }
    const decision = resolveProxyDecision(opts.routes, opts.proxy, route?.rewrittenUrl ?? upstreamUrl, opts.proxyFallback);
    logUpstreamProxyDecision(opts, upstreamUrl, decision);
    return { upstreamUrl, headers, proxyUrl: decision.proxy, skippedProxy: decision.skippedProxy };
}

// #2228: model-decided nudge timing — the side-channel decision call. It
// reuses the main request's forward target (same URL/headers/proxy/resign
// arm) so the session's stable prefix lands on the SAME cache line as the
// main turn; only the tail differs (one neutral question, small output
// budget). The answer never enters any history — it only decides whether the
// main request gets a directive or nothing. Timeout-bounded (no client abort
// handle exists at prepare time): a hung decision degrades to "inject
// nothing this round", and repeated hard failures fall back to the legacy
// advisory nudge via the ladder in nudge-decide.ts.
export async function runNudgeDecision(args: {
    req: http.IncomingMessage;
    opts: ProxyOptions;
    protocol: "anthropic" | "openai" | "google" | "responses";
    sideBody: Record<string, unknown>;
    session: Session;
    log: (level: string, msg: string) => void;
}): Promise<DecisionOutcome> {
    const { req, opts, protocol, sideBody, session, log } = args;
    let outcome: DecisionOutcome;
    try {
        const route = resolveUpstream(opts, req.url ?? "", req);
        const target = buildForwardTarget(req, opts, route);
        let url = target.upstreamUrl;
        if (protocol === "google" && url.includes(":streamGenerateContent")) {
            url = url.replace(":streamGenerateContent", ":generateContent");
        }
        const bodyStr = JSON.stringify(sideBody);
        const headers: Record<string, string> = { "content-type": "application/json", ...target.headers };
        const resignCtx = inboundResignCredential(req.headers, opts, target.upstreamUrl);
        if (resignCtx !== undefined) {
            try {
                resignApig(headers, resignCtx, "POST", target.upstreamUrl, bodyStr, findRoute(opts.routes, target.upstreamUrl));
            } catch (err) {
                log("warn", `[acp-decide] session=${session.id} re-sign failed; sending the previous signature: ${String(err)}`);
            }
        }
        const { response, clearTimer } = await fetchWithTimeout(url, { method: "POST", headers, body: bodyStr, dispatcher: proxyDispatcher(target.proxyUrl) }, DECIDE_TIMEOUT_MS);
        try {
            if (!response.ok) {
                outcome = { kind: "failed", detail: `HTTP ${response.status}` };
            } else {
                const text = await response.text();
                let json: Record<string, unknown> | null = null;
                try {
                    json = JSON.parse(text) as Record<string, unknown>;
                } catch {
                    json = null;
                }
                outcome = parseDecision(json !== null ? extractDecisionText(protocol, json) : extractSummaryFromSse(protocol, text));
            }
        } finally {
            clearTimer();
        }
    } catch (e) {
        outcome = { kind: "failed", detail: String(e) };
    }
    recordDecision(session.metadata, outcome.kind !== "failed");
    markDirty(session);
    log(
        outcome.kind === "failed" ? "warn" : "info",
        `[acp-decide] session=${session.id} ${protocol}: ${outcome.kind === "failed" ? outcome.detail : outcome.kind === "yes" ? `yes${outcome.range ? ` (${outcome.range})` : ""}` : "no"}`,
    );
    return outcome;
}

// #247: context exceeds the (new) model's window — usually right after a
// mid-session model switch. The payload would overflow at forward time and
// the reactive nudge could never fire (the request itself is rejected before
// the model sees it), so the session would be stuck. Compress oldest
// compressible ranges first (summarization calls sized to fit the smaller
// window), then rebuild the payload.
/** Fail-fast outcome (#301): the payload still overflows the window and
 *  preflight could not fix it, so the proxy answers with a structured error
 *  instead of forwarding a guaranteed-400 payload (wasted quota + retry
 *  storms). */
export interface PreflightFailFast {
    failFast: true;
    status: number;
    message: string;
    retryable: boolean;
    /** False when the client already disconnected — there is nothing to write. */
    respond: boolean;
}

export function isPreflightFailFast(outcome: Prepared | PreflightFailFast): outcome is PreflightFailFast {
    return "failFast" in outcome;
}

// #568: preflight compression sends ZERO bytes to the client while it runs, so
// undici's default headersTimeout (300s) kills any multi-round compression that
// crosses it — the proxy then aborts on the detected disconnect and the client
// retries into the same wall (5-minute death loop). Once the work outlives this
// grace period the response is committed early (200 + protocol framing) and the
// client is held with periodic keep-alive bytes until the real response exists.
// 30s protects every client whose header deadline exceeds 30s (undici's 300s
// default included); shorter preflights keep full status-code fidelity.
const PREFLIGHT_KEEPALIVE_MS = 15_000;
// #2490/#3146: mathematically-doomed forward guard, priced in UTF-8 BYTES of the
// core text against two bars — window×7.5 (densest live-route billing observed,
// ~6.8 B/token, #2122) AND an absolute 2MB floor. Module-scoped so both the
// estimate-only probe (#2313) and the fresh-session forward-once (#3146) share
// the exact same doom math. Exported for the relay egress fuse (#4079) — the
// same "no tokenizer at the densest observed density can fit this" bars.
export const DOOMED_PROBE_BYTES_PER_TOKEN = 7.5;
export const DOOMED_PROBE_ABSOLUTE_BYTES = 2_000_000;

function preflightHoldGraceMs(): number {
    return knobPreflightHoldGraceMs();
}

// Cache exhausted walks and non-transient HTTP rejections only for the same
// forwarded body. Transport failures do not establish a content dead end.
// (#4079) the #726 dead-end COOLDOWN was removed entirely — its knob and
// config key with it.

// #3846: a local 413 ("can never fit, NOT forwarded") is independent evidence
// that this origin/model/window cannot accept the payload — but it only ever
// lived in the #726 dead-end marker's body-hash dimension: the moment the
// baseline source demotes to estimate (the #2313 probe re-arms at
// baselineFloor === 0) or the body changes between turns (the hash misses),
// the refusal evaporates and every forward-once escape hatch (estimate-only
// probe / image arbitration / #1839 rebuilt-view divergence / #3146
// fresh-session) re-bets the same estimator guess — production shape: three
// consecutive full-bill forwards of 606K/620K/633K-token payloads bili itself
// had already refused locally. Persist refusals as their own metadata channel
// — NEVER as usage (that field is upstream billing evidence only) — scoped to
// the route/model/window that saw them; an equal-or-wider refused window
// covers the current equal-or-tighter one, anything else evaluates fresh.
interface LocalRefusalRecord {
    origin: string;
    model: string;
    window: number;
    at: number;
}

const LOCAL_REFUSAL_MAX_RECORDS = 16;

/** (#3974/#4079) a local refusal is route-scoped CIRCUMSTANTIAL evidence, not
 *  a permanent property of the model: windows get re-declared (config fix,
 *  catalog refresh, #3993-style fallback recovery), payloads shrink, and an
 *  unexpiring record locked new sessions out of every forward-once escape
 *  hatch forever. Ten minutes covers the aggressive host-retry window the
 *  record exists for (#3846's consecutive full-bill re-sends) while
 *  guaranteeing the lock self-heals without any user action. */
const LOCAL_REFUSAL_TTL_MS = 10 * 60_000;

function readLocalRefusals(metadata: Record<string, unknown>): LocalRefusalRecord[] {
    const raw = metadata.localRefusals;
    if (!Array.isArray(raw)) return [];
    const now = Date.now();
    return raw.filter((r): r is LocalRefusalRecord =>
        !!r && typeof r === "object"
        && typeof (r as LocalRefusalRecord).origin === "string"
        && typeof (r as LocalRefusalRecord).model === "string"
        && typeof (r as LocalRefusalRecord).window === "number"
        // (#4079/#3974) a record without a readable timestamp is treated as
        // expired too — sessions persisted before the TTL carried no `at`, and
        // those are exactly the ones stuck in the never-expiring lock.
        && typeof (r as LocalRefusalRecord).at === "number"
        && (r as LocalRefusalRecord).at > now - LOCAL_REFUSAL_TTL_MS,
    );
}

/** Record a local 413 refusal for (origin, model, window). A wider refusal in
 *  the same scope already dominates (it covers every tighter window); a
 *  narrower one replaces it so the record tracks the widest verdict seen. */
function noteLocalRefusal(session: Session, origin: string | undefined, model: string | undefined, window: number): void {
    if (!origin || !model || !Number.isFinite(window) || window <= 0) return;
    const records = readLocalRefusals(session.metadata);
    const existing = records.find((r) => r.origin === origin && r.model === model);
    if (existing !== undefined && existing.window >= window) return;
    session.metadata.localRefusals = [
        ...records.filter((r) => !(r.origin === origin && r.model === model)),
        { origin, model, window: Math.floor(window), at: Date.now() },
    ].slice(-LOCAL_REFUSAL_MAX_RECORDS);
    markDirty(session);
}

/** True when this session was locally refused (413) by the SAME origin+model
 *  at an equal or WIDER window — the current request may then not reopen any
 *  forward-once escape hatch (#3846). Both sides must be known
 *  (evidence-permitlist discipline: an unprovenanced refusal proves nothing
 *  about an unprovenanced request, and vice versa). */
function localRefusalCovers(metadata: Record<string, unknown>, origin: string | undefined, model: string | undefined, window: number): boolean {
    if (!origin || !model) return false;
    return readLocalRefusals(metadata).some((r) => r.origin === origin && r.model === model && r.window >= window);
}

/** #568: commit the response early so a long preflight cannot lose the client
 *  to its header timeout. Streaming clients get an SSE stream with keep-alive
 *  comment lines (`: bili-preflight` — a spec-mandated no-op for every SSE
 *  consumer, same pattern as OpenAI's SSE pings); non-streaming clients get
 *  chunked JSON padded with whitespace (valid JSON padding). Each byte resets
 *  undici's bodyTimeout (inactivity-based), holding the client for the whole
 *  compression. Returns a stop() ending the keep-alive, or undefined when
 *  nothing could be committed (headers already sent / socket gone — the
 *  existing res "close" abort then handles cancellation). */
function beginPreflightHold(res: http.ServerResponse, prepared: Prepared, log: (level: string, msg: string) => void): (() => void) | undefined {
    if (res.headersSent || res.destroyed || res.writableEnded) return undefined;
    const sid = prepared.session.id;
    const keepAlive = prepared.stream ? ": bili-preflight\n\n" : " ";
    try {
        if (prepared.stream) {
            res.writeHead(200, {
                "content-type": "text/event-stream",
                "cache-control": "no-cache",
                "x-accel-buffering": "no",
                "x-bili-preflight": "compressing",
            });
        } else {
            res.writeHead(200, { "content-type": "application/json", "x-bili-preflight": "compressing" });
        }
    } catch {
        return undefined;
    }
    log("info", `[${sid}] preflight still running after ${preflightHoldGraceMs()}ms grace — committed early ${prepared.stream ? "SSE" : "JSON"} headers + keep-alive to hold the client (#568)`);
    try {
        res.write(keepAlive);
    } catch { /* client gone */ }
    const iv = setInterval(() => {
        try {
            res.write(keepAlive);
        } catch {
            clearInterval(iv);
        }
    }, PREFLIGHT_KEEPALIVE_MS);
    return () => clearInterval(iv);
}

// #1647: sibling of the #568 hold, covering the STREAMING phase. After the 2xx
// commit, bili keeps consuming upstream bytes that never reach the client — the
// rewriter/strip pipes swallow SSE comment pings (`: ping`, which llama.cpp &
// friends emit precisely to keep intermediate hops alive), and the
// fake-completion backstop + compress loop buffer whole rounds before emitting.
// The CLIENT-side undici default bodyTimeout (300s, inactivity-based; Node's
// built-in fetch cannot override it per-request) then kills any prefill longer
// than 300s even though leg 2 (#551/#556) survived it — and wrappers misread
// that death as a dead proxy and silently re-send DIRECT (losing compression).
// Hold the client exactly like #568 does: while zero bytes reach the socket,
// emit one SSE comment line (a spec-mandated no-op for every SSE consumer).
// Armed once per response at the 2xx commit point; self-clears on res close,
// so no stop() needs threading through the pipe branches below. Safe under any
// framing: content-length is a hop header stripped from respHeaders, so the
// response is always chunked downstream.
function streamKeepaliveMs(): number {
    return knobStreamKeepAliveMs();
}

export function beginStreamKeepalive(res: http.ServerResponse, sid: string, log: (level: string, msg: string) => void): void {
    const idleMs = streamKeepaliveMs();
    if (idleMs <= 0 || res.destroyed || res.writableEnded) return;
    const sock = res.socket;
    if (!sock) return;
    let baseline = sock.bytesWritten;
    let warned = false;
    let stopped = false;
    // Line-boundary guard: an SSE comment is a no-op ONLY when it starts at a
    // line boundary. Every processed pipe in this file re-emits whole events,
    // but the raw pipeThrough lanes (title-gen, classifier bypass,
    // ACP_NO_INJECT_TOOL — server.ts !useRewriter branch) forward upstream
    // chunks verbatim, so a partial `data:` line can sit un-terminated on the
    // wire when the interval fires. Injecting a comment there splices it into
    // the client's JSON. Track the last byte written and skip the beat while
    // mid-line; the 300s budget tolerates skips, corruption does not.
    // `__biliKeepaliveBoundary` (on the res) is the live boundary state so a
    // second arming on the same res shares one truth; undefined = not yet patched.
    const anyRes = res as unknown as { __biliKeepaliveBoundary?: boolean };
    let origWrite: typeof res.write;
    if (anyRes.__biliKeepaliveBoundary === undefined) {
        origWrite = res.write.bind(res);
        anyRes.__biliKeepaliveBoundary = true; // headers just committed — at a boundary
        res.write = ((...args: Parameters<typeof origWrite>) => {
            const chunk = args[0];
            try {
                if (typeof chunk === "string") {
                    if (chunk.length > 0) anyRes.__biliKeepaliveBoundary = chunk.endsWith("\n");
                } else if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
                    if (chunk.length > 0) anyRes.__biliKeepaliveBoundary = chunk[chunk.length - 1] === 0x0a;
                }
            } catch { /* observation must never break the write */ }
            return origWrite(...args);
        }) as typeof res.write;
    }
    const stop = (): void => {
        if (stopped) return;
        stopped = true;
        clearInterval(iv);
        res.removeListener("close", stop);
    };
    res.once("close", stop);
    // Check cadence: idleMs/3 keeps worst-case gap-to-first-keepalive well
    // inside the threshold even with timer drift; the 50ms floor only matters
    // for tiny opt-in values (tests / exotic setups).
    const iv = setInterval(() => {
        try {
            if (res.destroyed || res.writableEnded || !res.socket) {
                stop();
                return;
            }
            const written = res.socket.bytesWritten;
            if (written > baseline) {
                baseline = written;
                return;
            }
            // Mid-line: skip this beat. No baseline mutation, so the next tick
            // re-checks; when the pending line completes, its own write flips
            // the flag and keep-alives resume. (Note: a keep-alive write itself
            // bumps bytesWritten, so the following tick sees "progress" and
            // skips — effective cadence ≈ 2×interval. Harmless vs the 300s
            // budget; noted here so the 2× isn't mistaken for a bug.)
            if (anyRes.__biliKeepaliveBoundary === false) return;
            res.write(": bili-keepalive\n\n");
            if (!warned) {
                warned = true;
                log("info", `[${sid}] stream silent ${idleMs}ms — holding client with SSE keep-alive comments past its undici body timeout (#1647)`);
            }
        } catch {
            stop();
        }
    }, Math.max(50, Math.floor(idleMs / 3)));
}

/** #1493: the OUTBOUND payload size (what would actually be sent upstream):
 *  post-fold message content + wire overhead + images. Single source of truth —
 *  BOTH preflightCompressIfNeeded (trigger floor + fit gates) and armFailureShrink
 *  (no-usage arming) measure this, or they diverge (arming once counted the raw
 *  JSON body → raw-history scale, firing preflight on a payload that fit).
 *  Terms: #488 images are invisible to the kernel text model; #470 system+tools
 *  ride the wire too; #767 images billed by resolved mode (buildForwardTarget fallback). */
export function outboundPayloadBreakdown(
    prepared: Prepared,
    opts: ProxyOptions,
    route: ReturnType<typeof resolveUpstream>,
    reqUrl: string,
): { textEstimate: number; overheadEstimate: number; imageTokens: number; payloadEstimate: number; armEstimate: number } {
    const billingUpstream = route?.rewrittenUrl ?? (/^https?:\/\//i.test(reqUrl) ? reqUrl : opts.upstream);
    // Image token estimate caliber: the token estimate must judge what the wire
    // will actually carry. The projection re-parses, so hand it a STRING view
    // (parsedBody may be the already-parsed object; body may arrive as a Buffer).
    const imageBodyStr = prepared.parsedBody !== undefined ? JSON.stringify(prepared.parsedBody) : (typeof prepared.body === "string" ? prepared.body : prepared.body.toString("utf8"));
    const imageTokens = imageReserveFor(prepared.session, prepared.protocol, imageBodyStr, opts, billingUpstream);
    // #1498-F2: a kernel-transform failure leaves processedMessages empty while
    // the outbound IS the raw client body — measure that view instead of arming
    // at wire overhead only (the mirror of localInputEstimate's fallback).
    const msgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
    const textEstimate = estimateCoreMessages(msgs);
    const overheadEstimate = estimateWireOverhead(prepared.protocol, (prepared.parsedBody as Record<string, unknown> | undefined) ?? prepared.body);
    // #1498-F1: the arm value is not only a preflight floor — the kernel's
    // tool-result truncation loop consumes it as its remaining-depth input, so
    // an optimistic text estimate (chars/4 undercounts dense JSON/code by up to
    // ~4x, #553) stops the loop one candidate early and re-breaks the #604
    // relay rescue. The arming quantity is therefore floored by the text char
    // bound, which never undershoots and deliberately does NOT count image
    // base64 — image-heavy payloads keep the billing-accurate payloadEstimate
    // (#1493) while text-dominated near-window payloads arm deep enough for the
    // truncation loop to clear hidden upstream tolerances (#604).
    const armEstimate = Math.max(textEstimate, estimateCoreMessagesUpper(msgs)) + overheadEstimate + imageTokens;
    return { textEstimate, overheadEstimate, imageTokens, payloadEstimate: textEstimate + overheadEstimate + imageTokens, armEstimate };
}

/** #2078: `parsed` carries the caller's pre-parsed send body so forward() does
 *  not pay a second full JSON.parse of the largest payload in flight per
 *  request. Three states: undefined = parse here (legacy callers), object =
 *  project from it (numbers identical to re-parsing the same string), null =
 *  caller already tried and failed → keep the prepared projection and skip the
 *  doomed re-parses inside the helpers (they return 0 on unparseable input). */
/** #2117: both calibers of one outbound send, computed in ONE projection pass.
 *  upperBound is the char-count upper bound (every character counts as one
 *  token — never undershoots; the fail-closed decision/display caliber, and
 *  the legacy outboundContextEstimate value). textOverhead is the billing
 *  caliber preflight calibrates with k̂ (#1933 F1): CJK-aware
 *  estimateCoreMessages + system/tools wire overhead. imageTokens is the
 *  separate image term (learned per-route #1843/#1857), kept out of both so
 *  callers can recombine per channel. */
interface OutboundContextEstimates {
    upperBound: number;
    textOverhead: number;
    imageTokens: number;
}

/** #2078: `parsed` carries the caller's pre-parsed send body so forward() does
 *  not pay a second full JSON.parse of the largest payload in flight per
 *  request. Three states: undefined = parse here (legacy callers), object =
 *  project from it (numbers identical to re-parsing the same string), null =
 *  caller already tried and failed → keep the prepared projection and skip the
 *  doomed re-parses inside the helpers (they return 0 on unparseable input). */
export function outboundContextEstimates(
    prepared: Prepared,
    wireBody: string,
    opts: ProxyOptions,
    upstream: string,
    parsed?: Record<string, unknown> | null,
): OutboundContextEstimates {
    let msgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
    const project = (value: unknown): void => {
        switch (prepared.protocol) {
            case "anthropic": msgs = anthropicToCore(value as AnthropicRequestBody).msgs; break;
            case "openai": msgs = openaiToCore(value as OpenAIRequestBody).msgs; break;
            case "responses": msgs = responsesToCore(value as ResponsesRequestBody).msgs; break;
            case "google": msgs = googleToCore(value as GoogleRequestBody).msgs; break;
        }
    };
    let raw: string | Record<string, unknown>;
    if (parsed === undefined) {
        try { project(JSON.parse(wireBody)); } catch { /* Preserve the prepared projection if the wire codec cannot project a provider extension. */ }
        raw = wireBody;
    } else if (parsed !== null) {
        try { project(parsed); } catch { /* Preserve the prepared projection if the wire codec cannot project a provider extension. */ }
        raw = parsed;
    } else {
        raw = "";
    }
    const overhead = estimateWireOverhead(prepared.protocol, raw);
    const imageTokens = imageReserveFor(prepared.session, prepared.protocol, raw, opts, upstream);
    return {
        upperBound: estimateCoreMessagesUpper(msgs) + overhead + imageTokens,
        textOverhead: estimateCoreMessages(msgs) + overhead,
        imageTokens,
    };
}

export function outboundContextEstimate(
    prepared: Prepared,
    wireBody: string,
    opts: ProxyOptions,
    upstream: string,
    parsed?: Record<string, unknown> | null,
): number {
    return outboundContextEstimates(prepared, wireBody, opts, upstream, parsed).upperBound;
}

// #2317 — route-miss diagnostics. A providers table that exists but matches NONE
// of a request's upstream silently drops every per-provider override (context,
// compress.*, …) for that request while the registry value looks plausible, and
// the preflight 502 then points at the one knob the operator already set under a
// DIFFERENT key. Make the miss loud (once per upstream+model) and make the 502
// advice name the real cause instead of the misleading "set modelContextLimit".
const routeMissWarned = new Set<string>();

export function _resetRouteMissWarnedForTest(): void {
    routeMissWarned.clear();
}

/** #2317: warn at most once per (upstream-origin, model). Origin (scheme+host+port)
 *  keys the dedupe so two relays on one host with different ports each warn — a
 *  hostname-only key would collide across them. */
export function warnRouteMissIfNew(
    origin: string | undefined,
    model: string | undefined,
    knownKeys: string[],
    log: (level: string, msg: string) => void,
): boolean {
    if (!origin || !model || knownKeys.length === 0) return false;
    const key = `${origin}\u0000${model}`;
    if (routeMissWarned.has(key)) return false;
    routeMissWarned.add(key);
    const hosts = knownKeys.map((k) => hostIdForLog(k));
    let msg = `[route] no provider route matched ${hostIdForLog(origin)} (model=${model}) — its per-provider settings (context/compress/…) are IGNORED; known providers keys: ${hosts.join(", ")}. Add a matching key to the providers block in ~/.config/billion-context/billion-context.json.`;
    // #3632: the #1 silent-miss shape on the MITM lane is a settings entry
    // under the WRONG SCHEME for the same host (https:// where the lane
    // looks up mitm://). Name it instead of leaving "add a matching key"
    // to guesswork.
    if (origin.startsWith("mitm://")) {
        const host = origin.slice("mitm://".length);
        const siblings: string[] = [];
        let hasMitmTwin = false;
        for (const k of knownKeys) {
            let u: URL;
            try {
                u = new URL(k);
            } catch {
                continue;
            }
            if (u.protocol === "https:" && u.host === host) siblings.push(k);
            else if (u.protocol === "mitm:" && u.host === host) hasMitmTwin = true;
        }
        if (siblings.length > 0 && !hasMitmTwin) {
            // hostIdForLog yields the (possibly masked) HOST only — re-prefix
            // the scheme, which is the whole point of the hint.
            const twin = `mitm://${hostIdForLog(`https://${host}`)}`;
            msg += ` Scheme mismatch: your settings sit under ${siblings.map((s) => hostIdForLog(s)).join(", ")} but MITM-lane lookups use "${twin}" — add that key (the https:// entries keep serving /bili/-embedded requests).`;
        }
    }
    log("warn", msg);
    return true;
}

// #5612: complement to warnRouteMissIfNew — a providers key DID match but the
// model id is absent from that route's per-model table (e.g. client renamed ids
// /,.→-), so overrides silently drop. Once per upstream+model, hints the rename.
const modelNameMissWarned = new Set<string>();

export function _resetModelNameMissWarnedForTest(): void {
    modelNameMissWarned.clear();
}

export function warnModelNameMissIfNew(
    origin: string | undefined,
    model: string | undefined,
    declaredNames: string[],
    log: (level: string, msg: string) => void,
): boolean {
    if (!origin || !model || declaredNames.length === 0) return false;
    const key = `${origin}\u0000${model}`;
    if (modelNameMissWarned.has(key)) return false;
    modelNameMissWarned.add(key);
    const shown = declaredNames.slice(0, 8).join(", ");
    const more = declaredNames.length > 8 ? `, … (+${declaredNames.length - 8})` : "";
    log("warn", `[route] providers key ${hostIdForLog(origin)} matched but model=${model} is not among its declared per-model entries [${shown}${more}] — its context/output/compress overrides are IGNORED. If the client renames model ids (/ . → -), declare that spelling too; otherwise add "${model}" under the providers key.`);
    return true;
}

/** #736 / #2317: the preflight fail-fast "effective window below native" note. The
 *  operator and codex-route-hit texts are preserved byte-for-byte; the new
 *  codex-route-miss branch fires when the shrink is codex-driven AND the request's
 *  upstream matched NO configured providers key (so the operator's pinned window was
 *  never consulted — advising "set modelContextLimit" would be wrong). */
export function buildWindowShrinkNote(args: {
    reason: "operator" | "codex" | undefined;
    limit: number;
    nativeWindow?: number;
    routeMissedConfigured?: boolean;
    upstreamEndpoint?: string;
    knownKeys?: string[];
}): string {
    if (args.reason === undefined || args.nativeWindow === undefined || args.limit >= args.nativeWindow) return "";
    const head = ` Note: bili's effective window ${args.limit} is below the model's full window ${args.nativeWindow} — `;
    if (args.reason === "operator") {
        return head + `your compress.modelContextLimit setting overrides it; if the upstream actually serves the larger window, raise or remove that setting (hot-reloaded, no session restart needed).`;
    }
    if (args.routeMissedConfigured) {
        const up = args.upstreamEndpoint ? hostIdForLog(args.upstreamEndpoint) : "this upstream";
        const keys = (args.knownKeys ?? []).map((k) => hostIdForLog(k)).join(", ");
        return head + `it was aligned down to codex's own window perception, and your upstream (${up}) matched NO configured providers key${keys ? ` — your pinned context/modelContextLimit sit under: ${keys}` : ""}. Add a providers entry for this upstream so the pinned window applies here.`;
    }
    return head + `it was aligned down to codex's own window perception; set compress.modelContextLimit explicitly if your upstream serves the larger window.`;
}

// #5000/#4543: the core-text byte floor (estimateCoreMessagesUpperBytes) prices
// only m.text — tools[], tool_calls[].function.arguments, the system prompt and
// the JSON envelope are invisible to it, so a body can ride multi-MB over the
// window on the wire while every projection-based doom gate stays silent
// (incident #5000: 55.2 MiB wire body whose core text cleared the floor;
// #4543: a 4.1 MiB CJK body the 7.5 B/tok floor can only see past ~7.5 MB on a
// 1M window). Price the ACTUAL outbound body instead: the same CJK-aware leaf
// walk the #554 side-request guard uses (estimateRawBodyTokens) counts every
// string field of the serialized request — the conservative overcount (ids,
// roles, structural strings) is the right bias for a fail-closed gate. Image
// tokens are charged separately by the caller (they sit in binary-carrying
// keys the walk excludes by design). Unparseable bodies return undefined —
// callers keep the byte-floor fallback for them.
interface MeasuredOutbound {
    tokens: number;
    breakdown: RawBodyBreakdown;
}

// #5000 item 3: dimension clause for the measured-doom messages — which part
// of the body carries the mass, so "trim the oversized content" tells the
// operator WHERE (a 55.2 MiB #5000 body with 1.44 MiB of messages[] means the
// mass is tools[], not a giant paste).
export function measuredBreakdownClause(b: RawBodyBreakdown): string {
    return `messages ~${b.messages.toLocaleString("en-US")} · tools[] ~${b.tools.toLocaleString("en-US")} · system ~${b.system.toLocaleString("en-US")} · other ~${b.other.toLocaleString("en-US")}`;
}

export function measuredOutbound(prepared: { body: string | Buffer; parsedBody?: unknown }): MeasuredOutbound | undefined {
    let parsed: unknown = prepared.parsedBody;
    if (parsed === undefined) {
        const raw = typeof prepared.body === "string" ? prepared.body : prepared.body.toString("utf8");
        try {
            parsed = JSON.parse(raw);
        } catch {
            return undefined;
        }
    }
    const breakdown = estimateRawBodyBreakdown(parsed);
    return { tokens: breakdown.total, breakdown };
}

function responsesPreflightMeter(prepared: Prepared, limit: number) {
    const projection = prepared.responsesProjection;
    if (prepared.protocol !== "responses" || !projection) return undefined;
    const measured = measuredOutbound(prepared);
    const declared = prepared.session.metadata.effectiveContextLimit;
    const fuseWindow = Math.max(typeof declared === "number" && declared > 0 ? declared : limit, MIN_ASSUMED_WINDOW_TOKENS);
    if (!measured) return undefined;
    const body = prepared.parsedBody ?? JSON.parse(typeof prepared.body === "string" ? prepared.body : prepared.body.toString("utf8"));
    return {
        tokens: measured.tokens,
        fuseWindow,
        measure: (view: CoreMessage[]): number => estimateRawBodyTokens({
            ...body,
            input: patchResponsesInput(projection, view),
        }),
    };
}

// #9103: one skip line per egress session per process — the decision is stable
// across a session's turns, so per-request logging is pure noise (the repo's
// noise discipline, cf. loggedUpstreamProxyDecisions above). A process restart
// (fresh module instance) re-logs once, which keeps the skip observable per
// phase in tests/egress-restart-e2e.test.ts.
const egressPreflightSkippedLogged = new Set<string>();

export async function preflightCompressIfNeeded(
    prepared: Prepared,
    // `runPrepare` re-runs the prepare pipeline (it may re-derive state after
    // the fold). The optional `isReprepare` flag marks a server-side re-prepare
    // (post-fold rebuild) so envelope sessions can re-inject their captured
    // envelope and re-pin client host ids instead of re-deriving h_ (#8452).
    runPrepare: (isReprepare?: boolean) => Promise<Prepared>,
    req: http.IncomingMessage,
    inboundBody: Buffer,
    res: http.ServerResponse,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    configuredWindow: number,
    model: string | undefined,
    resolvedNativeWindow: number | undefined,
    windowShrinkReason: "operator" | "codex" | undefined,
    route: ReturnType<typeof resolveUpstream>,
    affinity: string | undefined,
    anonymous: boolean,
    log: (level: string, msg: string) => void,
    instanceId: string,
    v1Meta?: Record<string, unknown>,
    // #9338: this pass IS the same-request overflow refold (a server-side
    // re-prepare driving a re-send after the upstream proved the payload does
    // not fit). It may fold even when the one-shot gate below is spent.
    isOverflowRefold = false,
): Promise<Prepared | PreflightFailFast> {
    const session = prepared.session;
    // #9103: an egress-ledger session skips the preflight fold gate entirely.
    // The op log (flow table) is the sole content authority of an egress-on
    // session — the latch is what makes a session egress-on, not the arm
    // verdict of the current turn (resolveEgressAuthority, egress-lane-io).
    // Preflight explores its own blind view (session state replayed raw) and
    // never reads the flow table, so its fold decisions diverge from the
    // server ledger: the outbound of an armed turn is the TABLE view, not the
    // blind view (empirically ~3.7× apart in tokens — the #5974 divergence),
    // and a preflight fold mutates session.state without writing the ledger.
    // Folding in eg mode belongs to the ledger: the model-driven compress
    // path (#8887) books D+I into the flow table in one transaction; the
    // eg-mode over-window fold trigger is a tracked follow-up of #9103.
    // Non-egress sessions (gate off, or session never latched — internal
    // fallback lanes, legacy installs) keep preflight unchanged. The latch is
    // session-level: a fallback-lane turn on an ALREADY-latched session still
    // skips (egress-lane-io), which is correct — the session is egress-on.
    // #9568 ruling (2026-12-27): eg-mode over-window does NOT self-rescue.
    // The skip stays UNCONDITIONAL — no bootstrap/overflow carve-out. An
    // egress session that hits an upstream overflow gets the 400 passed
    // through to the client (which owns its context); the refold hook's fold
    // gate (handle.ts: compressionCount must grow) keeps that decline honest
    // by blocking a nudge-only body change from re-sending. An eg-mode
    // over-window self-heal would need a LEDGER-SUBSTRATE fold — the tracked
    // #9103 follow-up above (filed as #9579), not this fix.
    if (session.metadata?.["egressAuthority"] === true && egressPlaneGateOn()) {
        if (!egressPreflightSkippedLogged.has(session.id)) {
            egressPreflightSkippedLogged.add(session.id);
            log("info", `[${session.id}] [preflight] skipped — the egress flow table is this session's content authority; blind-view fold decisions would diverge from the ledger (#9103)`);
        }
        return prepared;
    }
    // #3450: when an upstream-stated overflow proved this provider bills the
    // COMPLETION against the same wall ("N in the messages, N in the
    // completion"), the foldable quantity is MESSAGES — every payload-vs-wall
    // judgment below runs on window − reservation instead of the raw window.
    // The reservation applies MIN-wise to the stated wall, never subtracted
    // from config.modelContextLimit: handle.ts rewrites that value IN PLACE
    // with the output-headroom reservation (its [headroom] line: "nudge/
    // preflight judge input against ${reserved}"), so subtracting the
    // demonstrated completion share again would count it twice and collapse
    // the wall toward zero whenever a stated count lands on a reserved
    // session (#3450 × #3738 merge regression; case 3 of
    // tests/fix-arm-headroom-clamp.test.ts pins the recovery). In the rare
    // stated-below-declared corner the min() over-folds slightly — the safe
    // direction (availability over context retention).
    const statedWall = typeof session.stats.overflowArmTokens === "number" && session.stats.overflowArmTokens > 0 ? session.stats.overflowArmTokens : 0;
    const completionReserve = typeof session.stats.overflowArmCompletionReserve === "number" && session.stats.overflowArmCompletionReserve > 0 ? session.stats.overflowArmCompletionReserve : 0;
    const limit = completionReserve > 0 && statedWall > 0
        ? Math.max(0, Math.min(config.modelContextLimit, statedWall - completionReserve))
        : config.modelContextLimit;
    // #5191: handle.ts already announced "nudge/preflight judge input against
    // ${reserved}" ([headroom]) — but when THIS session's overflow arm proved the
    // upstream bills the completion share against the same wall (#3450), the
    // judgments below run on min(reserved, statedWall - completionReserve),
    // which can sit BELOW the announced window. An incident log showing two
    // windows with no explanation sent the #5191 reporter chasing config that
    // was never read. State the wall that actually judges, once per
    // session|model|arm-value|headroom-value (the [headroom] number itself
    // moves — the #3450 provider-lifetime proof clamps it later, e.g.
    // 1,086,000 → 894,000 — and each new announcement deserves its own arm
    // note). Reference the #4205 reserved twin, NOT config.modelContextLimit:
    // the post-400 recovery pass reaches this code with modelContextLimit
    // already rewritten to the armed ceiling, which would mislabel the
    // comparison number as the [headroom] window.
    const headroomWindow = typeof session.metadata.reservedContextLimit === "number" && session.metadata.reservedContextLimit > 0
        ? session.metadata.reservedContextLimit
        : config.modelContextLimit;
    if (limit < headroomWindow) {
        const armKey = `${session.id}|${String(model ?? "?")}|${limit}|${headroomWindow}`;
        if (!armJudgingWallLogged.has(armKey)) {
            armJudgingWallLogged.add(armKey);
            log("info", `[arm-judge] upstream overflow proof (stated wall ${statedWall}, ${completionReserve} billed to completion): nudge/preflight judge input against ${limit} — BELOW the [headroom] window ${headroomWindow}; that line does not apply while this arm is live (#3450, #5191)`);
        }
    }
    // #321: codex's local auto-compaction runs at ~90% of its OWN context window,
    // so bili's preflight must stay ahead of that bar to win the race — a 100%
    // trigger lets codex compact first and the ACP lane becomes a backstop.
    // #3686: the lowered bar is HOST policy — it applies only when the requesting
    // host IS codex (a declared plugin host that ships a codex-shaped UA for
    // relay compatibility keeps its full-limit bar).
    const overflowTarget = prepared.protocol === "responses" && codexHealthBarApplies(req.headers)
        ? limit * CODEX_COMPACT_HEALTH_RATIO
        : limit;
    // [#autoFold] Growth folding: with externalSummary.autoFold on (and the
    // chain resolvable — an unresolvable target collapses the rail to
    // enabled=false), the operator asked for a LEAN context, not just a
    // fitting one: lower the walk target from the window to the growth
    // floor so the SAME preflight machinery (external chain, kernel-chosen
    // ranges, zero model involvement) folds at the nudge-arm point instead
    // of only at overflow. The model never sees a nudge (the wire prepare
    // suppresses injection while autoFold is active) and never drafts
    // compression plans. Fail-open rule: every FAIL-FAST below is an
    // overflow concept — a growth-armed payload still fits the real window,
    // so failures forward as-is instead of refusing the request.
    const autoFoldOn = autoFoldEngaged(config, session);
    // The implicit half-window default must respect the documented
    // [8192, 10M] target range too: a window below ~16K would otherwise arm a
    // floor under the documented minimum. Clamping to the minimum disarms
    // auto-fold on sub-8K windows outright (target >= overflow ⇒ growthArmed
    // false), which matches the documented feature scope.
    // [#3444] A configured target below what this session can physically reach
    // (system prompt + tool schemas + live tail) is UNREACHABLE: every fold
    // lands above it and the trigger re-fires on every request (fold storm).
    // An exhausted growth pass measures the irreducible floor into session
    // metadata — raise the effective target to it so the trigger arms on real
    // GROWTH past the floor instead of the permanent gap. Latest measurement
    // wins (tracks baseline drift); a floor at/above the window collapses the
    // arming entirely (growthArmed false ⇒ classic mode, nudge suppression
    // releases via growthFoldingArmed's measuredFloor arg).
    const measuredFloor = autoFoldOn ? autoFoldFloor(session) : undefined;
    const autoFoldTarget = autoFoldOn
        ? Math.min(Math.max(Math.max(AUTO_FOLD_TARGET_MIN, Math.min((config as ResolvedKernelConfig).externalSummary?.autoFoldTargetTokens ?? (overflowTarget > 0 ? Math.round(overflowTarget / 2) : 0), overflowTarget)), measuredFloor ?? 0), overflowTarget)
        : undefined;
    const growthArmed = autoFoldOn && autoFoldTarget !== undefined && autoFoldTarget > 0 && autoFoldTarget < overflowTarget; // narrowing form of growthFoldingArmed(config, overflowTarget, measuredFloor) — keep in sync (PR #2581 review)
    const compressionTarget = growthArmed ? autoFoldTarget : overflowTarget;
    // A fresh session (id rotated, e.g. after a model switch) has
    // lastInputTokens = 0 while still carrying a full raw history; size the
    // trigger on the real post-fold payload too. outboundPayloadBreakdown is the
    // single source of truth for that size (#1493) — armFailureShrink measures
    // the same quantity so a no-usage failure can't arm lastInputTokens to raw-
    // history scale and fire preflight on a payload that actually fits.
    const { textEstimate, overheadEstimate, imageTokens } = outboundPayloadBreakdown(prepared, opts, route, req.url ?? "");
    const measuredWire = responsesPreflightMeter(prepared, limit);
    const wireMeter = measuredWire && measuredWire.tokens > measuredWire.fuseWindow ? measuredWire : undefined;
    // #553: anonymous requests resolve their session by prefix affinity. After
    // an ACP compression breaks the chain hash, the client's replay mints a NEW
    // session id (a fork) whose lastInputTokens is 0 — yet it carries the full
    // raw history. Judging that on the optimistic chars/4 estimate undercounts
    // code/JSON replays by up to ~4x, so an over-window payload triggers
    // nothing and is forwarded raw (upstream 400 / long-prefill timeout). Judge
    // exactly those sessions by the char-count upper bound (never undershoots;
    // the image/wire floors still apply — #488/#470 postdate the fork).
    // Sessions with a client-provided identity keep the optimistic path: their
    // 0-baseline means a genuinely new conversation or a post-native-compaction
    // replay, both small enough to self-heal via the learned-window path.
    const unknownBaseline = anonymous && session.stats.lastInputTokens <= 0;
    // #1492: floor the trigger on the baseline only while it is authoritative
    // for THIS payload. A usage-grade baseline measures what upstream billed
    // (it can legitimately exceed every local estimate — invisible thinking/
    // cache components). An overflow-armed baseline (#1839 "overflow-arm") is
    // upstream REJECTION evidence at that size — floor it too, or the #1195
    // in-request refold and #987 next-turn fold lose their trigger whenever
    // the payload's own calibrated estimate undershoots. ANY baseline is the
    // best signal when the current payload is unmeasured (kernel transform
    // failed → the outbound IS the raw body). An estimate-sourced failure arm
    // (#604) on a measured (folded) payload describes a different view and
    // must not pull preflight into multi-minute runs over a payload whose own
    // post-fold estimate fits the window.
    const baselineFloorRaw = prepared.processedMessages.length > 0
        ? ((session.stats.lastInputTokensSource === "usage" || session.stats.lastInputTokensSource === "overflow-arm") ? session.stats.lastInputTokens : 0)
        : session.stats.lastInputTokens;
    // #1933 F2: a usage baseline is only authoritative for the route that
    // measured it — provider billing scales differ per upstream (the incident:
    // ~257K local estimate vs 59-63% real usage on one route; after a mid-
    // session model switch the stale cross-route baseline kept arming preflight
    // on payloads the new upstream billed far below the window). Demote to
    // untrusted when the request now routes elsewhere; the payload's own
    // (calibrated) estimate then judges it. Unprovenanced baselines (sessions
    // started before this field existed) keep the legacy behavior.
    let baselineFloor = baselineFloorRaw;
    const currentOrigin = normalizeUpstreamOrigin(route?.upstream);
    const baselineOrigin = normalizeUpstreamOrigin(session.stats.lastInputTokensOrigin);
    if (baselineFloor > 0 && currentOrigin !== undefined && baselineOrigin !== undefined && baselineOrigin !== currentOrigin) {
        log("info", `[${session.id}] preflight usage-baseline ~${baselineFloor} tok was measured on ${maskUrlForLog(baselineOrigin)}, request now routes to ${maskUrlForLog(currentOrigin)} — demoting to untrusted, judging by this payload's own estimate (#1933)`);
        baselineFloor = 0;
    }
    // Identity fast path (2026-11-22 opencode 413 incident): when the server
    // already knows this conversation (identified sid) AND has REAL upstream
    // reality on record for this exact origin+model — a successful usage bill
    // or an overflow-arm rejection, both measured on the same route — the
    // local estimate may no longer VETO a forward. The field incident: the
    // image channel's local estimate ran ~4x over the upstream's actual
    // bill (948,600 estimated vs ~229K billed; the same session's prior turn
    // was ACCEPTED at 824,944 tokens over the 786,432 window), and the
    // estimate-driven doom-math answered 413 while the lane was demonstrably
    // live. Rule: every deterministic doom verdict below is converted into
    // "forward the outbound as configured" — a genuine upstream 400 is
    // absorbed by the existing overflow-arm recovery (armOverflowShrink +
    // post-400 compression), which runs on REAL evidence. The protection
    // chain keeps judging when: anonymous, no prior reality (first request),
    // the ORIGIN changed since the last evidence (#1933 F2 demotion
    // semantics), or the upstream has already stated its overflow wall
    // (#3450 — that wall IS recorded reality and must keep judging). Model
    // changes ARE a demotion: acceptance evidence is per model as well as per
    // origin (#2189 — a bill on claude-big binds nothing for claude-small), so
    // the gate below requires the settlement-stamped model to match this
    // request's model; a model switch since the last evidence closes the fast
    // path and the protection chain judges.
    const evidenceSource = session.stats.lastInputTokensSource;
    const hasUpstreamReality = session.stats.lastInputTokens > 0
        && (evidenceSource === "usage" || evidenceSource === "overflow-arm");
    const evidenceOriginMatch = hasUpstreamReality && currentOrigin !== undefined && baselineOrigin === currentOrigin;
    // Acceptance evidence is per MODEL as well as per origin (#2189: 300k
    // billed on claude-big binds nothing for claude-small on the same lane).
    // The stamp is written at settlement/arming (settleUsageReport, relay arm)
    // — NOT metadata.lastModel, which prepare re-covers with the CURRENT
    // request's model before preflight ever runs. Absent on legacy sessions →
    // demote and let the protection chain judge.
    const evidenceModel = typeof session.stats.lastInputTokensModel === "string" && session.stats.lastInputTokensModel !== "" ? session.stats.lastInputTokensModel : undefined;
    const evidenceModelMatch = evidenceModel !== undefined && typeof model === "string" && model !== "" && evidenceModel === model;
    // The fast path converts ESTIMATE-based doom verdicts — verdicts judged
    // against a window the local estimate says the payload overruns. It must
    // NOT touch sessions where the upstream already declared an overflow wall
    // (statedWall > 0): against a proven wall the protection chain is exact.
    // A payload that genuinely cannot fit costs at most ONE guaranteed 400 —
    // every overflow 400 stamps overflowArmTokens (relay.ts window branch or
    // the unparseable-window fallback), which demotes the next request back
    // to the evidence-judged chain (#4185 test 4 pins this bounded form).
    const trustedForward = !anonymous && hasUpstreamReality && evidenceOriginMatch && evidenceModelMatch && statedWall <= 0;
    if (hasUpstreamReality && !anonymous && !trustedForward) {
        log("info", `[${session.id}] identity fast path demoted: upstream reality ~${session.stats.lastInputTokens} tok (${evidenceSource}) exists on ${maskUrlForLog(baselineOrigin ?? "unprovenanced")} (model ${evidenceModel ?? "unknown"}) but this request routes to ${maskUrlForLog(currentOrigin ?? "unknown")} (model ${typeof model === "string" && model !== "" ? model : "unknown"})${statedWall > 0 ? " and the overflow wall is already stated" : ""} — the protection chain judges this payload`);
    }
    // #1933 F1: scale the local text estimate by the per-route calibration
    // factor k̂ learned from this session's own usage reports (local estimate ÷
    // what upstream actually billed; clamped 0.25–4, two-way since #2366 — see
    // settleUsageReport). Unknown/mismatched origin → raw estimate, i.e. the
    // uncalibrated legacy behavior. #2117 B: the model dimension gates too — a
    // factor learned on another model acts as absent here rather than deciding
    // with a cross-model billing scale (currentCalibrationFactor).
    const kFactor = currentCalibrationFactor(session.stats, session.metadata?.lastModel);
    const kOrigin = session.stats.calibratedEstimateOrigin;
    const calibratedText = applyEstimateCalibration(textEstimate + overheadEstimate, kFactor, kOrigin, currentOrigin);
    const calibratedPayload = calibratedText + imageTokens;
    const tokenCount = unknownBaseline
        ? estimateCoreMessagesUpper(prepared.processedMessages) + overheadEstimate + imageTokens
        : Math.max(baselineFloor, calibratedPayload);
    // #1843 dual-channel accounting: the trigger runs on the TEXT channel —
    // text vs `target − imageReserve`. Exact algebraic rewrite of the old
    // total-view trigger: subtracting the constant reserve from both sides of
    // max(B, T + R) >= C gives max(B − R, T) >= C − R, and flooring the
    // baseline projection at zero only matters when C − R < 0 — a case where
    // the old trigger fired unconditionally anyway (images alone clear the
    // whole window). Which requests fire is unchanged; what changes is what
    // can MOVE the decision: an image-estimate error (±15x on non-pixel-tile
    // upstreams, #1800) can no longer arm preflight over a text payload that
    // fits, nor keep it armed after the text has been folded down.
    const textChannel = unknownBaseline
        ? estimateCoreMessagesUpper(prepared.processedMessages) + overheadEstimate
        : calibratedText;
    const textBudget = Math.max(0, compressionTarget - imageTokens);
    const decisionTrigger = Math.max(Math.max(0, baselineFloor - imageTokens), textChannel);
    // [#3444] expected-benefit gate for growth folds: once the payload sits at
    // the (possibly floor-raised) target, every further request re-crosses it
    // with only marginal new content — folding that burns a full external-
    // summary round trip to save less than its fixed cost. Require the text
    // channel to exceed the budget by at least AUTO_FOLD_MIN_BENEFIT_TOKENS
    // before arming; below that the payload fits the window by definition and
    // forwards as-is until enough material accrues. Classic overflow preflight
    // is untouched (its bar is the window itself — there, firing is mandatory).
    // Image-dominant payloads keep the original unconditional arm: images are
    // not foldable, so their overage is not "expected benefit" at all.
    const growthWorthIt = !growthArmed || imageTokens >= compressionTarget || decisionTrigger - textBudget >= AUTO_FOLD_MIN_BENEFIT_TOKENS;
    const triggerFires = wireMeter !== undefined || growthWorthIt && (imageTokens >= compressionTarget || decisionTrigger >= textBudget);
    // #2283 sub-defect 2: pair upstream billing with the same-payload local estimate on
    // EVERY request (not only when preflight triggers) — the offline data source for the
    // chars/4 deviation distribution behind the #2273 RC2 calibration decision.
    if (opts.debug) {
        const billed = session.stats.lastInputTokens > 0 && session.stats.lastInputTokensSource === "usage" ? session.stats.lastInputTokens : "none";
        log("debug", `[${session.id}] [usage-vs-est] upstream-billed=${billed} est=${Math.round(textEstimate)} k̂=${kFactor !== undefined ? kFactor.toFixed(2) : "n/a"} route=${currentOrigin === undefined ? "?" : maskUrlForLog(currentOrigin)} model=${model ?? "?"} baseline-grade=${session.stats.lastInputTokensSource ?? "none"} (#2283)`);
    }
    // #5000 item 2: the COUNT dimension — a hard upstream wire constraint on
    // the messages[] array length that no byte/token estimate can express.
    // #5000's 55.2 MiB / 26,903-message session cleared EVERY size gate (core
    // text 1.44 MiB, 2 MiB absolute floor, egress byte floor) and died at the
    // upstream with the count error. The limit is per-upstream: operators opt
    // in with BILI_MAX_MESSAGES (or network.maxMessages); 0 = disabled (no
    // global default — a wrong value must not false-block lanes whose
    // upstream has no count limit). Doom-only: folding cannot close a
    // 21,903-message gap inside one preflight round budget (the planner is
    // token-benefit-driven, #3444), and the actionable remedy is client-side
    // (restart / rewind). Runs BEFORE the trigger guard: a token-fit
    // 6,000-message body never triggers preflight yet still 400s upstream —
    // that IS the #5000 case.
    const maxMessages = limitsMaxMessages();
    if (maxMessages > 0) {
        const msgCount = prepared.processedMessages.length > 0 ? prepared.processedMessages.length : prepared.originalMessages.length;
        if (msgCount > maxMessages) {
            const gap = msgCount - maxMessages;
            const countMessage = `message count ${msgCount.toLocaleString("en-US")} exceeds the upstream wire limit ${maxMessages.toLocaleString("en-US")} (COUNT dimension — the messages[] array length is a hard upstream constraint that no byte/token estimate expresses, #5000: a 26,903-message session cleared every size gate and died at the upstream). Folding cannot close ~${gap.toLocaleString("en-US")} messages inside one preflight; reduce the session history — restart the session or rewind to an earlier point — and retry.`;
            log("error", `[${session.id}] preflight fail-fast 413 (retryable=false, count gate): ${countMessage}`);
            noteLocalRefusal(session, currentOrigin, model, limit);
            return { failFast: true, status: 413, message: countMessage, retryable: false, respond: !res.writableEnded };
        }
    }
    // Restart continuation: the payload fits (the trigger no longer fires) — the over-window
    // episode is over. Reset the re-arm budget so a future episode starts
    // fresh and a healthy session never accumulates re-arms.
    if (!triggerFires && (session.stats.overflowRearms ?? 0) > 0) {
        session.stats.overflowRearms = 0;
        markDirty(session);
    }
    if (limit <= 0 || !model || !triggerFires) return prepared;
    // One-shot fold gate: proxy-driven preflight folding gets exactly ONE
    // effective attempt per session lifecycle. Once the session has been
    // compressed by bili (a committed fold) or its fold attempt was aborted
    // by a client disconnect, the trigger forwards as-is. (Fork children of a
    // managed session inherit the committed count — src/plugin.ts
    // fork-session — so they are born managed and never spend their own shot;
    // their growth is covered by #1195 + the model-side compress tool.) Why: a slow
    // self-summarizer + a client stream watchdog (~300s) turn repeated
    // triggers into a never-shrinking abort loop (2026-11-22 incident:
    // nine preflight runs of the same ~77K payload, each a 3.5-4 min
    // self-summary, each aborted at exactly +300.0s, payload identical on
    // every retry). Fast summary failures (429/400/empty) do NOT spend the
    // shot — the #726/#4079 contract keeps re-running the walk on
    // transient summary outages. After the shot is spent, overflow recovery
    // stays with #1195 in-request refold and the egress fuse, and
    // steady-state growth is the model's job via the compress tool
    // (nudge path) — not another proxy-side multi-minute summary.
    // #3641/#6069 epoch exception: while the epoch-confirm latch is pending,
    // the resent history shares nothing with the fold substrate (wholesale
    // replacement) — the committed folds belong to the REPLACED epoch and are
    // suspended exactly like folding itself (preflight pauses/resumes on the
    // same latch, src/preflight.ts). The new epoch gets its own one-shot
    // attempt: its spent state is re-armed at the latch site (fold-reconcile),
    // and once the new fold commits the latch clears on the first clean pass,
    // so this gate blocks again on the fresh committed count.
    const epochReplaced = epochConfirmPending(session);
    const compressionCommitted = !epochReplaced && (session.state.stats?.compressionCount ?? 0) > 0;
    const preflightSpent = (session.stats.preflightRuns ?? 0) > 0;
    // #9338: the same-request overflow refold may fold again despite the spent
    // one-shot shot — the UPSTREAM just proved this payload does not fit (an
    // in-band context-overflow frame on a 200 SSE stream, or the #1195 400/413
    // refold), so forwarding it unchanged only re-burns the identical rejection.
    // Bounded twice: the relay runs at most ONE refold per request, and a refold
    // whose fold cannot shrink the body returns an unchanged Prepared (handle.ts
    // → no re-send). Gated on proven upstream overflow evidence so an ordinary
    // growth trigger can never use it.
    const overflowRefoldBypass = isOverflowRefold && (statedWall > 0 || session.stats.lastInputTokensSource === "overflow-arm");
    if (overflowRefoldBypass) {
        log("warn", `[${session.id}] preflight one-shot fold gate bypassed for the in-request overflow refold (#9338): the upstream proved the wall (${statedWall > 0 ? `stated ${statedWall} tok` : `armed baseline ~${session.stats.lastInputTokens} tok`}) — folding below it before the refolded re-send`);
    }
    if ((compressionCommitted || preflightSpent) && !overflowRefoldBypass) {
        // dsh restart continuation (kill→respawn): the one-shot gate must not strand a
        // session whose payload provably overflows the effective window. A
        // kill→respawn restart can leave compressionCount>0 (the fold shot
        // spent) while the restored payload already exceeds the window — every
        // continuation turn then forwards as-is and the host kills it with
        // CONTEXT_WINDOW_EXCEEDED (dsh-specific: pi folds on its own). Re-arm:
        // let such a session fold AGAIN, bounded by OVER_WINDOW_REARM_BUDGET.
        // "Provably overflows" = the restart cold-load case ONLY: we hold NO
        // trusted upstream reality at all (the usage evidence was lost across the
        // kill), so the over-window estimate stands uncontradicted. This is the
        // dsh restart-continuation stranding this re-arm exists to fix. A session
        // that DOES carry trusted usage is NOT re-armed in either direction:
        // usage that FITS (only the estimate says over) is the #2313 estimate-only
        // case the gate deliberately forwards, and usage already AT/OVER the window
        // is the #1195 in-request-refold + egress-fuse case — re-arming it here
        // re-enters a preflight fold whose re-prepare can mint a self-generated
        // content-hash id and trip the #8452 egress_identity gate (hard 400; this
        // is what crashed dsh-IR-IR-S0-CB t5a). Falling through re-enters the
        // normal path below (#2313/#2490 arbitration + fit judgment before any
        // fold); the reset fires when the payload fits again (the trigger stops
        // firing), so a healthy session never accumulates re-arms and a fold that
        // cannot shrink the payload stops after BUDGET attempts (#726 abort class).
        const rearms = session.stats.overflowRearms ?? 0;
        if (!hasUpstreamReality && rearms < OVER_WINDOW_REARM_BUDGET) {
            session.stats.overflowRearms = rearms + 1;
            markDirty(session);
            log("warn", `[${session.id}] preflight trigger fired and the one-shot fold is spent (${compressionCommitted ? `session compression-managed (${session.state.stats?.compressionCount} committed fold(s))` : "an earlier fold attempt was aborted"}) — payload over window ${limit}, trusted reality absent (restart cold-load): re-arming the fold (${rearms + 1}/${OVER_WINDOW_REARM_BUDGET}, dsh restart continuation)`);
        } else {
            if (!preflightGateBlockedLogged.has(session.id)) {
                preflightGateBlockedLogged.add(session.id);
                log("warn", `[${session.id}] preflight trigger fired but the session's one-shot fold is already spent (${compressionCommitted ? `session compression-managed (${session.state.stats?.compressionCount} committed fold(s))` : "an earlier fold attempt was aborted by a client disconnect"}) — forwarding as-is; overflow recovery stays with #1195 in-request refold and the egress fuse`);
            }
            return prepared;
        }
    }
    // #3846: an earlier local 413 for THIS origin+model at an equal or wider
    // window is independent evidence the payload cannot fit here — the
    // forward-once escapes below must not re-bet the estimator guess. Fitting
    // payloads are unaffected (they never reach an escape hatch); another
    // origin/model or a larger window judges fresh, exactly like the #1933 F2
    // baseline demotion does.
    const localRefusalHere = localRefusalCovers(session.metadata, currentOrigin, model, limit);
    // #2313: an estimate may not block the forward. The trigger above can
    // fire on the calibrated chars/4 estimate alone; when the current
    // upstream's billing scale diverges from the estimator's caliber
    // (incident #2313: a local OpenAI-compatible shim billed ~200 B/token —
    // the trigger read 7.3M-10.3M against a real 305K input, ~24-34x over),
    // calibration cannot correct it (k̂ is two-way since #2366 but clamped
    // 0.25-4, and a 24-34x shim sits far outside the clamp; consistent
    // samples below CALIBRATION_SAMPLE_MIN are discarded), so
    // estimate-driven folding demands unreachable targets, cannot finish
    // inside client stream patience (~300s idle abort), and never lets a
    // forward through — 0 successful forwards in 12h while every failed
    // turn ratchets the estimate-sourced meter higher: the livelock. Rule:
    // when the session carries a nonzero baseline NONE of which is upstream
    // evidence for THIS route (estimate-sourced, or usage/overflow-arm
    // demoted by #1933 F2 — in both cases baselineFloor === 0), forward once
    // and let the upstream arbitrate size instead of folding first: success
    // settles a usage baseline, a 4xx overflow arms one (armOverflowShrink
    // stamps the evidence origin so the arm survives F2 on this route).
    // Either outcome re-arms honest metering and fail-fast semantics resume
    // from the next request. Generalizes the #496/#1800 forward-once image
    // arbitration to the estimate channel. Fresh sessions
    // (lastInputTokens <= 0 / unknownBaseline #553) keep the fold-first
    // judgment — they hold no known-wrong meter to replace.
    // [#autoFold] a growth trigger is operator intent, not a billing guess —
    // it never needs upstream evidence and must fold on the FIRST armed
    // request, so the #2313 estimate-only forward-once never skips it.
    // #7537: the shrink note now rides the FORWARD warns (the local size 413s
    // are gone) — same gate as the failFast closure: windowShrinkReason is set
    // ONLY by the operator-override and codex-align paths (#736/#737).
    const shrinkNote = buildWindowShrinkNote({
        reason: windowShrinkReason,
        limit,
        nativeWindow: resolvedNativeWindow,
        routeMissedConfigured: Object.keys(opts.routes).length > 0 && findRouteKey(opts.routes, route?.rewrittenUrl) === undefined,
        upstreamEndpoint: route?.rewrittenUrl,
        knownKeys: Object.keys(opts.routes),
    });
    const probeForEvidence = !growthArmed && !unknownBaseline && session.stats.lastInputTokens > 0 && baselineFloor <= 0 && prepared.processedMessages.length > 0;
    if (probeForEvidence && !wireMeter) {
        // #2490: mathematically-doomed probe guard. The forward-once below bets
        // one request on "the estimator might be wrong about size"; that bet has
        // positive expected value only while SOME tokenizer could make the
        // payload fit. Price the bet in UTF-8 BYTES of the core text against TWO
        // bars — window×7.5 (densest live-route billing observed: ~6.8 B/token,
        // #2122's calibrated shim) AND an absolute 2MB floor. The floor keeps
        // synthetic-but-legal dense payloads probing (the #1001 rewrite test
        // rides 86KB at 8.6 B/tok against a 10K window — repetitive text real
        // tokenizers DO compress past 7.5 B/token): below 2MB the probe costs
        // one small request and density assumptions deserve the benefit of the
        // doubt; past it (incident #2490: a 7.5MB single assistant turn against
        // a 1M window) forwarding "for evidence" is a guaranteed 400 with a
        // multi-MB body, not an experiment — fail fast with the byte math so
        // the operator can verify it by hand. Bytes, not chars: CJK monsters
        // are char-cheap (1 char ≈ 1 token already) but byte-doomed; every legit
        // fitting English payload sits ~4× under the ratio bar.
        // #5000/#4543: this probe gate keeps the #2490 byte-floor contract
        // (7.5 B/tok = the densest REAL billing observed, the most conservative
        // density; the 2MB absolute keeps experiment-sized payloads probing —
        // the #1001 shape, where real tokenizers compress past any byte-ratio
        // bar, must stay able to bet one request and settle a usage baseline).
        // A measured-token tier lives at the gates where a forward is
        // arbitration of a body preflight already tried to shrink: the #1839
        // forward-once arm below, the #3146/#4185 post-fold block further down,
        // and the egress fuse in relay.ts. A probe that the local egress fuse
        // would block cannot acquire upstream evidence: use the normal fold
        // path instead, without recording a persistent route refusal.
        const coreTextBytes = estimateCoreMessagesUpperBytes(prepared.processedMessages);
        if (coreTextBytes > Math.max(DOOMED_PROBE_ABSOLUTE_BYTES, limit * DOOMED_PROBE_BYTES_PER_TOKEN)) {
            // #7537 (owner ruling 2026-11-22): NO estimate-based refusal. The
            // doom math is a local guess multiplied by a window value that is
            // itself often wrong (fallback windows, #7205) — refusing on their
            // product killed requests that would have succeeded (#7167/#7382/
            // #2490/#2847 family). Forward the probe and let the UPSTREAM
            // answer with its own real numbers; bili logs the local
            // measurement as evidence next to the passthrough (see the
            // upstream size-error annotation in relay.ts, same issue).
            log("warn", `[${session.id}] preflight size profile: core text alone ~${coreTextBytes} bytes (≥ ~${Math.ceil(coreTextBytes / DOOMED_PROBE_BYTES_PER_TOKEN)} tok at the densest observed density, #2122) vs window ${limit} (model=${model}${trustedForward ? `; upstream reality ~${session.stats.lastInputTokens} tok, ${evidenceSource}` : ""}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(prepared.processedMessages)}`);
            return prepared;
        }
        const declaredWindow = typeof session.metadata.effectiveContextLimit === "number" && session.metadata.effectiveContextLimit > 0
            ? session.metadata.effectiveContextLimit : 0;
        const probeMeasurement = declaredWindow > 0 && !prepared.sidePassthrough && req.method !== "GET" && req.method !== "HEAD"
            ? measuredOutbound(prepared) : undefined;
        const probeBlockedByEgress = probeMeasurement !== undefined
            && probeMeasurement.tokens > Math.max(declaredWindow, MIN_ASSUMED_WINDOW_TOKENS);
        if (localRefusalHere) {
            // #3846: bili already refused this scope locally — the estimate-only
            // bet is spent. Fall through to fold/fail-fast instead of re-forwarding.
            log("warn", `[${session.id}] preflight trigger fired on estimate only (~${Math.round(textChannel)} text + ~${imageTokens} image vs window ${limit}) but this origin/model was locally refused (413) at an equal or wider window — NOT re-forwarding for evidence; falling through to fold/fail-fast (#3846)`);
        } else if (probeBlockedByEgress) {
            log("info", `[${session.id}] estimate-only probe would be refused by the local egress window fuse (~${Math.round(probeMeasurement!.tokens)} tokens); folding before forwarding instead of probing (#2313/#4079)`);
        } else {
            log("info", `[${session.id}] preflight trigger fired on estimate only (~${Math.round(textChannel)} text + ~${imageTokens} image vs window ${limit}); baseline ${session.stats.lastInputTokens} (${session.stats.lastInputTokensSource ?? "unprovenanced"}) carries no current-route upstream evidence — forwarding once to acquire usage/overflow evidence before compressing (#2313)`);
            return prepared;
        }
    }
    // #3146: judge fit on the calibrated CJK-aware estimate for EVERY regime —
    // the char-count bound (tokenCount) is the TRIGGER arm only. Judging fit on
    // it made a fresh session whose real size fits the window read as over-window
    // and fail-fast on the early no-compressible-ranges path below (#3146).
    const payloadFitsWindow = calibratedPayload < limit && !wireMeter;
    // #496 forward-once-then-learn: the default image cost (base64/4) matches byte
    // relays (#488) but overestimates pixel-tile upstreams (a 400KB JPEG ≈ 1.6K real
    // tokens, not ~133K), so an image-dominated payload can clear the window on ESTIMATE
    // alone. When images are the sole over-window component (text fits) and we hold no
    // upstream overflow evidence, forward once and let the upstream arbitrate billing:
    // tile upstreams accept it; byte relays reject it (400) → the rejection
    // arms the emergency shrink (at the stated window, or the declared one
    // when the body carries no number) → later requests fail-fast.
    // #488's 400 loop stays broken (exactly one rejected forward). Evidence signals:
    // A usage-grounded or overflow-armed baseline ≥ window is evidence (#1839:
    // "overflow-arm" IS upstream overflow evidence — the rejection itself
    // proved the payload overflows; without it the arm would no longer close
    // the hatch and #488's 400 loop reopens); an estimate-derived or
    // legacy-unmarked baseline is NOT (#857: preflight used to write image
    // estimates back into lastInputTokens, which permanently closed this
    // hatch on pixel-billing upstreams). With overflow evidence present we
    // trust the estimate and fall through to fold / fail-fast below.
    // #1839 refinement (identity fast path): a usage-grade baseline ≥ limit
    // is TOLERANCE evidence, not overflow evidence — the upstream BILLED a
    // payload of that size on this lane (the 2026-11-22 incident lane accepted
    // 824,944 against a 786,432 window; reading that as overflow closed the
    // hatch and turned an image-dominated payload into a 413 on the wrong
    // image estimate). Only an overflow-arm settlement (the upstream's own
    // 400) is overflow evidence. Estimate-grade and legacy-unmarked baselines
    // never carry evidence (legacy behavior, #857). Everything under limit
    // carries none.
    const baselineSource = session.stats.lastInputTokensSource;
    const baselineMeetsWindow = session.stats.lastInputTokens >= limit;
    const noOverflowEvidence = !baselineMeetsWindow || baselineSource !== "overflow-arm";
    // #1800/#1843: the TEXT channel fits the window but `text + imageReserve`
    // does not, and we hold no overflow evidence → the image reserve clears the
    // window on ESTIMATE alone while the real bill may be far smaller (pixel-tile
    // upstreams charge ~3K/screenshot, not the bytes-billing estimate), so we let
    // the upstream arbitrate billing instead of fail-fast'ing. But do NOT unconditionally
    // short-circuit here: that permanently disabled auto-compression — preflight
    // never ran while the inflated estimate sat over-window, so a growing text
    // payload was folded 0× for the whole session (#1800). Only take the immediate
    // forward when there is literally NOTHING compressible; otherwise remember the
    // arbitration and let preflightCompress fold the text portion first, re-applying
    // this same forward-instead-of-fail-fast decision after compression (below).
    const imageArbitration = imageTokens > 0 && textChannel < limit && textChannel + imageTokens >= limit && noOverflowEvidence;
    // #3846: a scoped local 413 outranks the image-arbitration bet too.
    if (imageArbitration && !localRefusalHere && (prepared.nudge?.compressibleRanges ?? []).length === 0) {
        log("warn", `[${session.id}] image-dominated payload (~${textEstimate} text + ~${imageTokens} image tokens) exceeds window ${limit} by estimate only, nothing compressible, no upstream overflow evidence — forwarding for the upstream to arbitrate billing (#496/#1800)`);
        return prepared;
    }
    // #301: forwarding as-is is safe ONLY when the payload's own estimate
    // fits the window. The trigger (and the loop's fit check) floor on
    // session.stats.lastInputTokens, which can be stale — e.g. a
    // double-counted usage report (#300) — and must not turn a fitting
    // payload into a fail-fast false positive.
    // #869 review: quote the POST-FOLD size once folding happened — reporting
    // only the original tokenCount reads as "nothing happened" even when 16
    // folds removed hundreds of thousands of tokens. foldedTokens/rangesLeft
    // stay undefined when no fold ran, so the original phrasing holds there.
    let remainingImageTokens = imageTokens;
    const failFast = (status: number, detail: string, retryable: boolean, foldedTokens?: number, rangesLeft?: number): PreflightFailFast => {
        const imageNote = remainingImageTokens >= limit
            ? ` Images alone account for ~${remainingImageTokens} estimated tokens (≥ window ${limit}); reduce the remaining image payload or raise the window.`
            : "";
        const sizeClause = foldedTokens !== undefined && foldedTokens < tokenCount
            ? `context ~${foldedTokens} tokens (down from ~${tokenCount} before preflight) exceeds the model window ${limit}`
            : `context ~${tokenCount} tokens exceeds the model window ${limit}`;
        const rangesClause = rangesLeft !== undefined ? `, with ${rangesLeft} compressible range(s) still visible` : "";
        // #736: when the wall is bili's own shrunken window, say so — "raise the
        // model context window" otherwise sends operators to the upstream when
        // their compress.modelContextLimit is the actual ceiling. Gate on
        // windowShrinkReason (set ONLY by the operator-override and codex-align
        // paths) — NOT just on limit < resolvedNativeWindow: the per-request
        // output-headroom reservation (reserveOutputHeadroom) also lowers
        // reqConfig.modelContextLimit below native for every turn whose route
        // reserves headroom (non-anthropic wires plus anthropic routes lacking
        // separate-output-budget evidence, #4205), so comparing alone would emit
        // this note for a setting the operator never touched (#737 review).
        const ffEmbeddedUrl = route?.rewrittenUrl;
        const ffProviderKeys = Object.keys(opts.routes);
        const shrinkNote = buildWindowShrinkNote({
            reason: windowShrinkReason,
            limit,
            nativeWindow: resolvedNativeWindow,
            routeMissedConfigured: ffProviderKeys.length > 0 && findRouteKey(opts.routes, ffEmbeddedUrl) === undefined,
            upstreamEndpoint: ffEmbeddedUrl,
            knownKeys: ffProviderKeys,
        });
        // #3146: when the size figure rests on bili's LOCAL estimate alone (no
        // per-route calibration k̂, no usage/overflow-arm baseline), say so —
        // presenting "~N tokens" as established fact misleads operators when the
        // estimator diverges from upstream billing (#3146 read chars-as-tokens
        // ~2x high). Rejections backed by real evidence keep today's wording.
        const estimateOnly = baselineFloor === 0 && kFactor === undefined
            && session.stats.lastInputTokensSource !== "usage" && session.stats.lastInputTokensSource !== "overflow-arm";
        const estimateNote = estimateOnly ? " (size judged by bili's local estimate, which can diverge from what the upstream actually bills)" : "";
        const message =
            `${sizeClause} (model=${model})${rangesClause}${estimateNote} ` +
            `and preflight compression could not bring it under: ${detail.replace(/\.\s*$/, "")}.` +
            imageNote +
            shrinkNote +
            ` This request's over-window payload was NOT forwarded to the upstream.`;
        log("error", `[${session.id}] preflight fail-fast ${status} (retryable=${retryable}): ${message}`);
        return { failFast: true, status, message, retryable, respond: !res.writableEnded };
    };
    if ((prepared.nudge?.compressibleRanges ?? []).length === 0) {
        // Headroom or a stale baseline can trigger preflight on a fitting payload.
        // #3146: fit is judged on the CJK-aware estimate (payloadFitsWindow) for
        // every regime, so a fresh session whose real size fits forwards here.
        if (payloadFitsWindow) {
            log("info", `[${session.id}] preflight target reached (~${tokenCount}) but the payload fits with no compressible ranges (~${Math.round(calibratedPayload)}/${limit}${kFactor !== undefined ? `, k̂=${kFactor.toFixed(2)}` : ""}); forwarding as-is`);
            return prepared;
        }
        // Over-window with nothing foldable in the normal config: fall through to
        // preflightCompress for EVERY regime — its relax path (#330) folds the
        // soft-protected recent zone when that is the only foldable content, and
        // if nothing folds the caller decides forward-once vs fail-fast on the
        // payload's own estimate (#3146 replaces the old char-count fail-fast
        // that rejected a fitting fresh session).
    }
    // (#4079) the #726 dead-end cooldown was removed: a 5-minute keyed
    // freeze answered every identical retry with a cached local refusal, but
    // dsh-class hosts resend the same startup payload from every session, so
    // the cooldown was experienced as a global outage window (users
    // uninstalled, #3974). The fail-fast answers below already carry
    // retryable:false (413 for deterministic can-never-fit, 502 for relay
    // exhaustion), the #3846 local-refusal record still pins the
    // forward-once escape hatches shut for the refusing scope, and #4093
    // teaches the estimator from overflow 400s — the walk itself spends zero
    // upstream calls in the deterministic-exhausted case, so nothing else
    // needed the cooldown's protection.
    // #330: the payload overflows the window (or nothing is foldable in the
    // normal pass but it doesn't fit). Let preflightCompress try to fold it —
    // it relaxes the soft-protected recent zone when nothing is foldable
    // outside it, and fails fast with an actionable error only when truly
    // nothing is foldable (no summarization call is spent in that case). The
    // old pre-check failed fast here on the normal-config compressibleRanges,
    // which excluded the soft zone — bricking the #330 livelock.
    // #1933 F4: the trigger line now carries both measurement scales — the
    // provider-billed baseline and the (calibrated) local estimate — so a
    // false trigger is diagnosable from the log alone instead of requiring a
    // cross-reference between gate and nudge lines.
    log("warn", `[${session.id}] context ${tokenCount} tokens reached preflight target ${compressionTarget}${growthArmed ? " (auto-fold growth floor)" : ""}${completionReserve > 0 ? ` (window ${config.modelContextLimit} minus proven completion reservation ${completionReserve})` : ""} (model window ${limit}, model=${model}; usage-baseline=${baselineFloor > 0 ? baselineFloor : "none"} local-est=${Math.round(calibratedText)}${kFactor !== undefined ? ` raw=${Math.round(textEstimate + overheadEstimate)} k̂=${kFactor.toFixed(2)}` : ""}); preflight compressing before forward`);
    // #300: stamp the chain marker so a downstream bili skips these
    // summarization calls too (preflight always processes).
    const { upstreamUrl: clientUpstreamUrl, headers, proxyUrl } = buildForwardTarget(req, opts, route, affinity, instanceId);
    // #9258: preflight summaries egress with the SAME dialect as the main forward
    // path. On a `v1internalEgress: "standard"` route, rewrite the path to standard
    // Google and drop the v1internal envelope; cloudcode (default) keeps
    // upstreamUrl === clientUpstreamUrl. Rewriting here — not just at the fetch
    // site — keeps resign / imageReserve / url consistently addressing the egress.
    const v1EgressStandard = v1Meta !== undefined
        && resolveV1EgressDialect(opts.routes, clientUpstreamUrl) === "standard";
    const upstreamUrl = v1EgressStandard
        ? rewriteV1InternalPathToGoogle(clientUpstreamUrl, v1Meta && typeof v1Meta.model === "string" ? v1Meta.model : undefined)
        : clientUpstreamUrl;
    const clientAbort = new AbortController();
    registerRequestAbort(res, clientAbort);
    res.on("close", () => {
        if (!res.writableEnded) {
            clientAbort.abort();
            noteClientAbort(session);
        }
    });
    const started = Date.now();
    let stopHold: (() => void) | undefined;
    const holdTimer = setTimeout(() => {
        stopHold = beginPreflightHold(res, prepared, log);
    }, preflightHoldGraceMs());
    holdTimer.unref();
    // #2133: compress.streamSummary (same three-level cascade as this request's
    // own reqConfig resolution) forces SSE summarization — the error-driven
    // learn path can't see gateway timeouts (524/503), so operators behind such
    // gateways need a deterministic escape hatch.
    const forceStreamSummary = resolveCompress(opts.routes, route?.rewrittenUrl, model, opts.compress).streamSummary === true;
    // #2155: the same cascade resolved FALSE is an explicit operator opt-out —
    // neither learn path (400 "stream required" nor the 524/504 first-hit
    // learn) may arm streaming summaries for this request's session lane.
    const streamSummaryOff = resolveCompress(opts.routes, route?.rewrittenUrl, model, opts.compress).streamSummary === false;
    // #3226: re-sign the summarization egress over its own body (same arm as the
    // main forward); undefined for unsigned traffic.
    const preflightResignCtx = inboundResignCredential(req.headers, opts, upstreamUrl);
    const responsesProjection = prepared.responsesProjection;
    const preflightDeps: PreflightDeps = {
        core,
        session,
        config,
        compressionTarget,
        compressReason: growthArmed ? "growth" : "overflow",
        prompts: prepared.prompts ?? defaultPrompts,
        surface: prepared.surface,
        protocol: prepared.protocol,
        billingBlock: prepared.anthropicBillingBlock,
        // #9258: standard egress sends the un-enveloped summary body (preflight.ts
        // wraps only when v1Meta is present); cloudcode passes v1Meta through.
        v1Meta: v1EgressStandard ? undefined : v1Meta,
        url: upstreamUrl,
        headers,
        resign: preflightResignCtx !== undefined ? (hdrs: Record<string, string>, bodyStr: string) => {
            try {
                resignApig(hdrs, preflightResignCtx, "POST", upstreamUrl, bodyStr, findRoute(opts.routes, upstreamUrl));
            } catch (err) {
                log("warn", `[${session.id}] [preflight] re-sign failed; sending the previous signature: ${String(err)}`);
            }
        } : undefined,
        model,
        proxyUrl,
        signal: clientAbort.signal,
        log,
        imageReserve: imageTokens,
        measureImageReserve: prepared.protocol === "responses" && responsesProjection
            ? (view) => imageReserveFor(session, "responses", { input: patchResponsesInput(responsesProjection, view) }, opts, upstreamUrl)
            : undefined,
        wireOverhead: overheadEstimate,
        measureWireTokens: wireMeter?.measure,
        unknownBaseline,
        upstreamOrigin: currentOrigin,
        forceStreamSummary,
        streamSummaryOff,
    };
    let result: PreflightResult;
    // #5974: when the corrective pass below folds nothing, its probe rebuild IS the final outbound — reuse it instead of paying for another prepare over a multi-MB body.
    let pendingRebuild: Prepared | undefined;
    try {
        result = await preflightCompress(preflightDeps, prepared.originalMessages);
        // #5974 (#4543-①): view-vs-reconstruction convergence. The walk's fit exit judges on its own blind processTurn(originalMessages) view, which can undershoot the full-pipeline reconstruction — fold-reconcile id churn re-enters unfolded mass the two pipelines disagree about. When the fresh rebuild measures over the window while the view exited early-fit with foldable mass left, run ONE corrective second pass seeded with the measured divergence as its exit bar: the fit judgment is forced through the post-reconstruction single source of truth (issue expectation clause ②). Bounded: the divergence must clear max(10K tok, 2% of window), unknown-baseline sessions keep their legacy upper-bound regime (#553), and a corrective pass that folds nothing falls through unchanged to the arms below.
        if (result.compressedRanges > 0 && !unknownBaseline && result.failure === undefined && result.rangesRemaining > 0) {
            const probe = await runPrepare(true);
            session.stats.requests -= 1;
            pendingRebuild = probe;
            const probeMsgs = probe.processedMessages.length > 0 ? probe.processedMessages : probe.originalMessages;
            const probeTextSize = estimateCoreMessages(probeMsgs) + overheadEstimate;
            // #6865: never let the #5974 probe demote an active overflow-arm
            // baseline — the arm is the evidence floor that keeps an armed
            // session folding instead of trusting optimistic local estimates
            // (same doctrine as the #5880 fix and relay.ts #2484
            // armFailureShrink). Without this, the probe rewrites the armed
            // tag to "estimate" before the #5880 guard reads it, re-opening
            // the #5880 400-livelock on a different code path.
            if (probeTextSize > session.stats.lastInputTokens
                && session.stats.lastInputTokensSource !== "overflow-arm") {
                session.stats.lastInputTokens = probeTextSize;
                session.stats.lastInputTokensSource = "estimate";
            }
            const correctiveMeter = wireMeter ? responsesPreflightMeter(probe, limit) : undefined;
            const probeCalibrated = Math.max(
                applyEstimateCalibration(probeTextSize, kFactor, kOrigin, currentOrigin) + imageTokens,
                correctiveMeter?.tokens ?? 0,
            );
            const divergence = Math.round(probeCalibrated - result.payloadEstimate);
            if (probeCalibrated >= limit && divergence >= Math.max(10_000, Math.round(limit * 0.02))) {
                log("warn", `[${session.id}] preflight view fits (~${Math.round(result.payloadEstimate)} tok) but the rebuilt body measures ~${Math.round(probeCalibrated)} tok (Δ~${divergence} tok) — running one corrective second pass with the measured divergence as its exit bar (#5974)`);
                const corrective = await preflightCompress({
                    ...preflightDeps,
                    viewDeltaCorrection: divergence,
                    measureWireTokens: correctiveMeter?.measure,
                }, prepared.originalMessages);
                // Phase 1 exited early-fit (failure undefined), so phase 2's verdicts are strictly newer.
                result.compressedRanges += corrective.compressedRanges;
                result.savedTokens += corrective.savedTokens;
                result.payloadEstimate = corrective.payloadEstimate;
                result.rangesRemaining = corrective.rangesRemaining;
                result.fitsWindow = corrective.fitsWindow;
                result.hadFoldableCandidates = result.hadFoldableCandidates || corrective.hadFoldableCandidates;
                if (corrective.failure !== undefined) result.failure = corrective.failure;
                if (corrective.externalDispatch !== undefined) {
                    const prev = result.externalDispatch ?? { calls: 0, attempts: 0 };
                    result.externalDispatch = { calls: prev.calls + corrective.externalDispatch.calls, attempts: prev.attempts + corrective.externalDispatch.attempts };
                }
                if (corrective.compressedRanges > 0) {
                    pendingRebuild = undefined; // stale — the standard block below must rebuild fresh
                }
            }
        }
    } finally {
        clearTimeout(holdTimer);
        stopHold?.();
    }
    // #726: a preflight that did not end in failure clears any dead-end marker
    // — the state changed (conversation shrank, upstream recovered).
    if (!result.failure) delete session.metadata.preflightDeadEnd; // (#4079) legacy #726 field: purge any persisted marker so upgraded sessions start clean
    // #2662: zero progress caused purely by queue drops (batches submitted, no
    // attempt dispatched) is scheduler congestion, not a chain failure — it
    // must not burn 10 minutes of auto-fold. Undefined for classic preflights.
    const queueDroppedAll = externalQueueDroppedAll(result.externalDispatch);
    // #330: decide forward/fail on the payload actually forwarded, not
    // result.payloadEstimate — the preflight's relaxed-zone processTurn trims
    // that estimate more than the normal-config prepare does, which can turn a
    // guaranteed-400 forward into a false "fits". Images ride the payload
    // verbatim (#488): add their cost back or #496's image-dominated payload
    // would look "fitting" on its text estimate alone. Unknown-baseline
    // sessions keep the loop's own upper-bound judgment (result.fitsWindow,
    // #553) — the optimistic re-estimate is exactly what that regime distrusts.
    let outbound: Prepared = prepared;
    let reducedImageWire = false;
    let fits: boolean;
    let foldedCalibratedSize: number | undefined;
    if (result.compressedRanges > 0) {
        // #5974: the corrective probe above may already hold the final rebuild —
        // reuse it (a prepare pass over a multi-MB CJK body is not free).
        const rebuilt = pendingRebuild ?? await runPrepare(true);
        if (pendingRebuild === undefined) {
            // runPrepare re-incremented stats.requests; the rebuild is internal
            // to this single client request.
            session.stats.requests -= 1;
        }
        pendingRebuild = undefined;
        outbound = rebuilt;
        // #1987: anchor the usage baseline to what ACTUALLY ships — the rebuilt
        // normal-config payload (text + wire overhead; images excluded per the
        // #857 never-persist-the-image-floor rule: a bytes-mode image floor
        // overestimates pixel-billing upstreams ~100× and would poison the
        // upward window self-heal). The preflight-side anchor used the kernel's
        // no-emergency-truncate view, which keeps tool outputs prepare() trims
        // near the window edge — so the post-compression reading could EXCEED
        // the trigger-time reading ("~42619 tokens saved (2309870 → 2818817)")
        // and inflate every later meter until a real usage report landed.
        // Same measurement the fit gate below uses — the view that actually
        // goes out (processedMessages empty ⇒ kernel transform failure ⇒ the
        // raw body rides; mirror outboundPayloadBreakdown's fallback).
        const rebuiltMsgs = rebuilt.processedMessages.length > 0 ? rebuilt.processedMessages : rebuilt.originalMessages;
        const rebuiltTextSize = estimateCoreMessages(rebuiltMsgs) + overheadEstimate;
        const rebuiltImageTokens = imageReserveFor(session, rebuilt.protocol, rebuilt.body, opts, upstreamUrl);
        remainingImageTokens = rebuiltImageTokens;
        reducedImageWire = result.compressedRanges > 0 && rebuiltImageTokens < imageTokens;
        // #6865: same guard as the #5974 probe above — the post-rebuild anchor
        // must not demote an active overflow-arm either. The probe guard alone
        // does not hold the arm through the turn: this anchor runs in the same
        // preflight flow, on the same local estimate, and rewrites the armed
        // tag to "estimate" before the #5880 guard reads it (same doctrine as
        // relay.ts #2484 armFailureShrink — an upstream-proven ceiling must
        // never be demoted by a local payload estimate).
        if (rebuiltTextSize > session.stats.lastInputTokens
            && session.stats.lastInputTokensSource !== "overflow-arm") {
            session.stats.lastInputTokens = rebuiltTextSize;
            session.stats.lastInputTokensSource = "estimate";
        }
        // Same calibrated caliber as the trigger above — gate, per-round exit
        // and this final fit must judge the payload on one scale (#1933 F1).
        // The baseline anchor above stays raw deliberately: it is a floor for
        // future meters, and a deflated (k̂ < 1) value would only delay the
        // next trigger, never advance it.
        const rebuiltCalibrated = Math.max(
            applyEstimateCalibration(rebuiltTextSize, kFactor, kOrigin, currentOrigin) + rebuiltImageTokens,
            wireMeter ? measuredOutbound(rebuilt)?.tokens ?? Infinity : 0,
        );
        // #3645: hoist the calibrated post-fold figure so the fail-fast message
        // quotes the same scale as this fit and the pre-fold tokenCount — quoting
        // the raw size there claimed a sub-window number exceeds the window when k̂>1.
        foldedCalibratedSize = rebuiltCalibrated;
        log("info", `[${session.id}] preflight compressed ${result.compressedRanges} range(s), ~${result.savedTokens} tokens saved (${tokenCount} → ${foldedCalibratedSize}) in ${Date.now() - started}ms`);
        fits = unknownBaseline ? result.fitsWindow : rebuiltCalibrated < limit;
        // #1820: anchor the meter to the rebuilt payload's measured size — the
        // rebuild request's own usage report (the only sample that can supersede
        // this) hasn't landed yet, and the meter's fallback branches would size
        // on the incoming raw history, firing a phantom EMERGENCY nudge into an
        // already-at-window context. Raw caliber (images included, no k̂
        // deflation) mirrors the fit-gate quantity; lifetime is bounded (see
        // session.ts) so never-reporting upstreams fall back to legacy sizing.
        setPostRebuildAnchor(session, rebuiltTextSize + rebuiltImageTokens);
        // [#3444] exhausted honest pass: the chain folded everything it could
        // (no failure) yet the rebuilt payload still sits at/above the growth
        // target — the target is physically unreachable for this session.
        // Record the measured floor so the next trigger arms on real growth
        // past it instead of re-firing every request; latest measurement wins.
        if (growthArmed && result.failure === undefined && rebuiltTextSize + rebuiltImageTokens >= compressionTarget) {
            session.metadata.autoFoldFloorTokens = rebuiltTextSize + rebuiltImageTokens;
            markDirty(session);
            log("warn", `[${session.id}] auto-fold target ${compressionTarget} unreachable — the session's irreducible baseline measures ~${rebuiltTextSize + rebuiltImageTokens} tokens (system prompt + tools + live tail); effective target raised to the floor until the gap closes (#3444). Raise compress.externalSummary.autoFoldTargetTokens above ${rebuiltTextSize + rebuiltImageTokens} for headroom`);
        }
    } else {
        // No block landed: judge the same prepared wire with the same scoped
        // calibration used at entry, including its raw-body fallback. A fresh
        // core-only estimate can reject fitting requests or admit oversized ones.
        fits = unknownBaseline ? result.fitsWindow : payloadFitsWindow;
    }
    const f = result.failure;
    // 重建过程也会让出执行权；所有转发许可都必须在此重新检查取消。
    if (clientAbort.signal.aborted || f?.kind === "aborted") {
        // One-shot fold gate: a client-disconnected abort is the livelock
        // shape (2026-11-22 log-32: nine 3.5-4 min self-summaries of the
        // same payload, each cut at exactly +300.0s, payload never
        // shrinking). The aborted attempt spent the session's one preflight
        // shot: the next trigger forwards as-is (overflow recovery stays
        // with #1195 in-request refold). A FAST failure (summary 429/400/
        // empty) does NOT spend the shot — the #726/#4079 retry contract
        // must keep re-running the walk on transient summary outages.
        session.stats.preflightRuns = (session.stats.preflightRuns ?? 0) + 1;
        markDirty(session);
        const detail = f?.kind === "aborted" ? f.detail : "the client disconnected during preflight compression";
        log("warn", `[${session.id}] preflight aborted (${detail}); not forwarding`);
        return { failFast: true, status: 0, message: detail, retryable: false, respond: false };
    }
    if (fits) {
        if (result.compressedRanges === 0) {
            // [#autoFold] A growth-armed payload fits the real window by definition,
            // so a zero-progress fold is not an error — but it does mean the chain
            // could not deliver at all. Arm the cooldown right here (the fail-open
            // arm branch below is unreachable from this path — it sits after this
            // return) so classic nudges resume instead of re-attempting the dead
            // chain every turn. The arm is deliberately NOT gated on the calibrated
            // payload: a calibration straddle (estimate < limit <= calibrated) used
            // to skip it, re-firing the trigger every turn with a guaranteed-400
            // forward and no recovery (PR #2581 review) — now the straddle arms
            // too, and the forwarded request's 400 arms overflow-shrink with real
            // evidence. Exception (#2662): when NO attempt was ever dispatched
            // the chain did not fail — the shared pool dropped every batch in
            // the queue, which clears on its own; backing off here would cost
            // 10 minutes of auto-fold exactly while the host is congested.
            if (growthArmed) {
                if (queueDroppedAll) {
                    log("warn", `[${session.id}] auto-fold made no progress (0 range(s) folded) — no summary attempt was ever dispatched (shared pool saturated / deadline expired before dispatch); congestion, not a chain failure — NOT backing off, auto-fold retries next turn (#2662); forwarding as-is (estimate fits the model window ${limit})`);
                } else if (result.hadFoldableCandidates) {
                    log("warn", `[${session.id}] auto-fold made no progress (0 range(s) folded) — forwarding as-is (estimate fits the model window ${limit}); backing off auto-fold for ${Math.round(AUTO_FOLD_BACKOFF_MS / 60_000)}m so classic nudges resume`);
                    armAutoFoldBackoff(session);
                    markDirty(session);
                } else {
                    // #2638: lean steady state — no candidate ever passed the list gates
                    // (advertised spans carry remembered structural dead verdicts / are
                    // sub-minimum), so zero progress is EXPECTED and a dead chain is not
                    // the cause. Arming the cooldown here cycled classic nudges at the
                    // same dead spans every AUTO_FOLD_BACKOFF_MS (the issue's nudge
                    // churn); forward quietly — the next growth turn re-evaluates from
                    // live state.
                    log("info", `[${session.id}] auto-fold steady state: payload fits and no foldable candidates remained — forwarding as-is without backoff (#2638)`);
                }
            } else {
                // #5907 facet 3: this exact branch is where an UNATTRIBUTED chain burns
                // its turn silently — the request carried no conversation identity, so
                // bili minted a pfa-* chain whose window came from the static ladder
                // (table / registry / configured / default), never a host report; the
                // fit verdict rests on the optimistic estimate; and the forward then
                // dies upstream (400 / stream silence) with nothing in the log naming
                // the class. An on-site operator reading only bili.log could not tell
                // "mis-sized anonymous window" from a healthy fit-forward without an
                // external probe. Name it in the one line they already grep for —
                // identified sessions keep the original wording verbatim.
                log("warn", `[${session.id}] preflight made no progress but the payload fits; forwarding as-is${anonymous ? " — unattributed chain (no conversation identity in this request's headers): the effective window came from bili's static ladder, not a host report, and may be mis-sized for the model actually served; if this turn 400s or stalls upstream, make the sending path carry the identity headers so the turn attaches to the real session (#5907)" : ""}`);
            }
        } else if (growthArmed && !queueDroppedAll && result.savedTokens < AUTO_FOLD_MIN_BENEFIT_TOKENS) {
            // [#3444] sub-benefit fold: a full external-summary round trip saved
            // less than its fixed cost — same economics as a zero-progress pass,
            // so arm the same cooldown instead of paying per-request for
            // marginal folds. Estimation error is the usual cause (the trigger
            // believed more was over budget than the fold could actually save);
            // #2662's congestion exemption applies unchanged.
            log("warn", `[${session.id}] auto-fold saved only ~${result.savedTokens} tokens (< ${AUTO_FOLD_MIN_BENEFIT_TOKENS} worth) — forwarding as-is (estimate fits the model window ${limit}); backing off auto-fold for ${Math.round(AUTO_FOLD_BACKOFF_MS / 60_000)}m so classic nudges resume (#3444)`);
            armAutoFoldBackoff(session);
            markDirty(session);
        }
        return outbound;
    }
    // #5000/#4543/#5885: parse the rebuilt outbound ONCE, up front, for the
    // measured-body doom tiers below (the #1839 arm and the #3146/#4185 gate)
    // AND for the output-budget read nativeFitAfterClamp needs. The meter is
    // the #554 side-request guard's own: it walks every string field of the
    // serialized body (system + tools + arguments + messages, CJK-aware), so
    // unlike the m.text byte floor it sees the mass that actually rides the
    // wire. Parse failure leaves both readings undefined — the byte-floor
    // fallbacks stay binding for those bodies.
    let outboundBudgetTokens: number | undefined;
    let outboundRawTokens: number | undefined;
    let outboundBreakdown: RawBodyBreakdown | undefined;
    try {
        const outBody: unknown = JSON.parse(typeof outbound.body === "string" ? outbound.body : outbound.body.toString("utf8"));
        outboundBreakdown = estimateRawBodyBreakdown(outBody);
        outboundRawTokens = outboundBreakdown.total;
        const outField = outputBudgetField(outBody);
        const rawBudget = outField !== null ? readOutputBudget(outBody as Record<string, unknown>, outField) : undefined;
        if (typeof rawBudget === "number" && rawBudget > 0) outboundBudgetTokens = rawBudget;
    } catch {
        outboundBudgetTokens = undefined;
    }
    // #1839: the two measurements disagree — preflight's own final view
    // (post-fold content + images + wire overhead) fits, but the fresh
    // normal-config rebuild measures over. That divergence produced the
    // self-contradictory fail-fast ("context ~44231 … exceeds window
    // 253725"). Forward once and let the upstream arbitrate (the #496
    // house pattern): a genuinely over-window payload is rejected once
    // and armOverflowShrink recovers with real evidence; a fitting
    // payload is no longer refused on a stale measurement. One forward
    // only — the #330 relaxed-zone caveat still bounds the risk.
    if (result.compressedRanges > 0 && !unknownBaseline && result.payloadEstimate < limit && !localRefusalHere) {
        // #5000/#4543/#5885: the disagreement above is between two ESTIMATES — a
        // MEASURED body is authoritative. If the rebuilt body itself exceeds the
        // window on the #554 meter, "forwarding once for arbitration" is a
        // guaranteed 400 (#4543: a 4.1 MiB CJK body measuring 1,121,674 tokens
        // against a 1M window) and the log's "NOT forwarded" claim would be a
        // lie (#5885 defect 3) — answer it 413 instead of burning the send.
        // Bar: the NATIVE window when bili knows it (a body over the upstream's
        // real window can never fit, on any tokenizer), the headroom limit as
        // fallback — a meter over-count against the POLICY headroom must not
        // swallow the #1839/#4185 "fits the native window" forwards.
        // Images are NOT part of this comparison: an image-dominated overage is
        // the #496/#1800 billing-arbitration domain (forward, let upstream bill
        // or 400 for real evidence), not a doom — #857's screenshot turn pins
        // that. The #554 meter excludes image payloads (image_url/data/url/...),
        // so `outboundRawTokens` is text-only by construction.
        const armMeasuredBar = typeof resolvedNativeWindow === "number" && resolvedNativeWindow > 0 ? resolvedNativeWindow : limit;
        if (outboundRawTokens !== undefined && outboundRawTokens > armMeasuredBar) {
            // #7537: the measured body exceeds the local window bar — forward
            // anyway. The meter reads the body honestly, but the BAR (the
            // window) is a local value that is often wrong-small, and the
            // upstream's own verdict carries its real numbers. Same
            // no-estimate-refusal ruling as the probe gate above.
            log("warn", `[${session.id}] rebuilt outbound measures ~${outboundRawTokens.toLocaleString("en-US")} TEXT tokens (${outboundBreakdown ? measuredBreakdownClause(outboundBreakdown) : "by field: n/a"}; the #554 meter) over window ${armMeasuredBar.toLocaleString("en-US")} (model=${model}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            return outbound;
        }
        log("warn", `[${session.id}] preflight view fits (~${result.payloadEstimate}/${limit}) but the rebuilt payload measures over — forwarding once for upstream arbitration (#1839)`);
        return outbound;
    }
    // [#autoFold] fail-fast is an OVERFLOW concept: a growth-armed payload
    // fits the real window by definition, so a fold that could not reach the
    // lean target forwards anyway — the session stays functional and the
    // next growth-armed request retries the fold (the former #726 cooldown
    // never armed for growth: the key comparison paths above returned
    // earlier, and the dead-end arm below no longer exists).
    // Exception (#2662): pure queue drops (no attempt dispatched) are pool
    // congestion, not a chain failure — they must not convert into a
    // terminal verdict, so the very next turn retries instead of idling.
    if (growthArmed && payloadFitsWindow) {
        if (queueDroppedAll) {
            log("warn", `[${session.id}] auto-fold did not reach the growth target ${compressionTarget} (${result.compressedRanges} range(s) folded) — no summary attempt was ever dispatched (shared pool saturated / deadline expired before dispatch); congestion, not a chain failure — NOT backing off, auto-fold retries next turn (#2662); forwarding anyway (payload fits the model window ${limit})`);
        } else if (result.hadFoldableCandidates) {
            log("warn", `[${session.id}] auto-fold did not reach the growth target ${compressionTarget} (${result.compressedRanges} range(s) folded) — forwarding anyway (payload fits the model window ${limit}); backing off auto-fold for ${Math.round(AUTO_FOLD_BACKOFF_MS / 60_000)}m so classic nudges resume`);
            armAutoFoldBackoff(session);
            markDirty(session);
        } else {
            // #2638: same lean-steady-state distinction as the fits branch above — no
            // foldable candidate existed, so the unreachable target is a property of the
            // session state, not of the chain; do not cycle nudges at dead spans.
            log("info", `[${session.id}] auto-fold steady state: growth target ${compressionTarget} unreachable while nothing foldable remained (${result.compressedRanges} range(s) folded) — forwarding anyway (payload fits the model window ${limit}) without backoff (#2638)`);
        }
        return outbound;
    }
    // #1800: still over-window after compression, but the residual excess is carried
    // ENTIRELY by the image estimate (text+overhead fits on its own) and we hold no
    // upstream overflow evidence. Forward for the upstream to arbitrate billing
    // instead of fail-fasting a payload whose real bill likely fits (#496). The text
    // portion was already folded above when foldable; we do NOT re-loop.
    const imageArbitrationAfterFold = reducedImageWire && resolveImageBilling(opts.imageBilling, upstreamUrl) === "pixels"
        && session.stats.lastInputTokensSource !== "overflow-arm";
    if ((imageArbitration || imageArbitrationAfterFold) && !localRefusalHere) {
        // Same fallback as the fit-gate measurement above: processedMessages
        // empty ⇒ kernel transform failure ⇒ the raw body rides.
        const outMsgs = outbound.processedMessages.length > 0 ? outbound.processedMessages : outbound.originalMessages;
        const outText = estimateCoreMessages(outMsgs);
        const remainingImages = imageReserveFor(session, outbound.protocol, outbound.body, opts, upstreamUrl);
        if (outText + overheadEstimate < limit && outText + overheadEstimate + remainingImages >= limit) {
            log("info", `[${session.id}] preflight folded ${result.compressedRanges} range(s); remaining images (~${remainingImages} estimated tokens) still exceed window ${limit}; forwarding the reduced wire for upstream billing arbitration (#496/#1800)`);
            return outbound;
        }
    }
    // #3146: a FRESH (unknown-baseline) session that still measures over-window
    // by the calibrated CJK-aware estimate after maximum folding holds NO upstream
    // evidence either way — the local estimate may undershoot (dense content) or
    // overshoot, exactly like the estimate-only meter the #2313 probe refuses to
    // trust. Forward once and let the upstream arbitrate the size (the #496/#1839/
    // #2313 house pattern): success settles a usage baseline, a 4xx overflow arms
    // one (armOverflowShrink), and honest metering + fail-fast resume from the next
    // request. A mathematically-doomed body (#2490 byte math on the POST-FOLD
    // payload) fails fast with 413 instead of burning a multi-MB guaranteed-400
    // forward. This replaces the old char-count reject-forward gate, which
    // fail-fasted a successfully-folded payload that actually fit (#3146).
    // #4185: the gate above keyed on unknownBaseline, whose `anonymous &&`
    // (#553 trigger-side concern) excluded IDENTIFIED fresh sessions — the
    // dsh/codex/claude-code lanes stamp their own session ids, so their first
    // over-headroom request skipped this gate and hit the final fail-fast;
    // #3846 pinned every retry and the session was dead from message one
    // (2026-10-21 raccoon incident: ~227K est vs the 192001 headroom target
    // while payload + clamped output budget fit the 256000 native window).
    // Two more arms, same internals: noUpstreamEvidence extends "zero
    // evidence → arbitrate" to identified fresh sessions — but only for a
    // DETERMINISTIC exhaustion (zero compressible ranges after maximum
    // folding, #4185's shape): a relay-dependent failure (transient summary
    // 503/429/524, empty or truncated summaries) keeps the classic 502
    // fail-fast, because the walk may succeed once the relay recovers and
    // forwarding an over-window payload then would only hammer the upstream
    // (#301/#726). nativeFitAfterClamp forwards whenever the OUTBOUND body
    // (already #453/#2096-clamped in prepare) plus its declared output budget
    // fits the NATIVE window — the headroom reservation is a policy
    // preference, not a physical limit, and with nothing left to fold the
    // choice is a smaller output budget vs a dead session. statedWall > 0
    // (the upstream already stated its overflow wall on record) keeps the
    // native-fit arm closed; doom bytes (#2490) and #3846 guard every arm.
    const deterministicExhaustion = f?.kind === "exhausted" && f.deterministic;
    const noUpstreamEvidence = session.stats.lastInputTokens <= 0 && statedWall <= 0 && deterministicExhaustion;
    const outboundCalibrated = foldedCalibratedSize ?? calibratedPayload;
    const nativeFitAfterClamp = statedWall <= 0 && outboundBudgetTokens !== undefined && typeof resolvedNativeWindow === "number" && resolvedNativeWindow > 0
        && outboundCalibrated + outboundBudgetTokens <= resolvedNativeWindow;
    // trustedForward joins the #3146/#4185 arms: for an identified session
    // with same-origin+model upstream reality, "still over window after
    // maximum folding" forwards the outbound instead of failing fast (the
    // doom gates inside this block are bypassed for it, below).
    if ((unknownBaseline || noUpstreamEvidence || nativeFitAfterClamp || trustedForward) && !growthArmed) {
        const outMsgs = outbound.processedMessages.length > 0 ? outbound.processedMessages : outbound.originalMessages;
        // #5000/#4543: the measured body is the stronger reading — if it exceeds
        // the window no upstream can accept it, whatever the byte floor says
        // (the floor only sees m.text; #5000's 55.2 MiB wire body and #4543's
        // 4.1 MiB CJK body both cleared it). Same bar as the #1839 arm above:
        // the native window when known (a #4185 headroom over-count must not
        // false-refuse a natively-fitting body), the headroom limit as
        // fallback. Measured tier first, byte floor below stays as the
        // fallback for unparseable bodies.
        // Same text-only rule as the #1839 arm above: image-dominated overage
        // belongs to the #496/#1800 billing arbitration, never to a local doom.
        const gateMeasuredBar = typeof resolvedNativeWindow === "number" && resolvedNativeWindow > 0 ? resolvedNativeWindow : limit;
        if (outboundRawTokens !== undefined && outboundRawTokens > gateMeasuredBar) {
            // #7537: measured over the local window bar after maximum folding —
            // forward anyway (same no-estimate-refusal ruling as above).
            log("warn", `[${session.id}] outbound measures ~${outboundRawTokens.toLocaleString("en-US")} TEXT tokens (${outboundBreakdown ? measuredBreakdownClause(outboundBreakdown) : "by field: n/a"}) over window ${gateMeasuredBar.toLocaleString("en-US")} after ${result.compressedRanges} fold(s) (model=${model}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(outMsgs)}`);
            return outbound;
        }
        const doomBytes = estimateCoreMessagesUpperBytes(outMsgs);
        if (doomBytes > Math.max(DOOMED_PROBE_ABSOLUTE_BYTES, limit * DOOMED_PROBE_BYTES_PER_TOKEN)) {
            // #7537: byte-math doom after maximum folding — forward anyway.
            log("warn", `[${session.id}] core text alone is ~${doomBytes} bytes even after ${result.compressedRanges} fold(s) (≥ ~${Math.ceil(doomBytes / DOOMED_PROBE_BYTES_PER_TOKEN)} tok at the densest observed density vs window ${limit}, model=${model}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(outMsgs)}`);
            return outbound;
        }
        if (localRefusalHere && !trustedForward) {
            // #3846: bili already refused this scope locally — do not re-bet on
            // the estimator; fall through to the fail-fast below. A trusted
            // forward overrides a stale local refusal: that refusal was an
            // ESTIMATOR verdict, and recorded upstream reality outranks it.
            log("warn", `[${session.id}] payload still over window ${limit} by local estimate (~${Math.round(result.payloadEstimate)} tok, ${result.compressedRanges} range(s) folded) but this origin/model was locally refused (413) at an equal or wider window — NOT re-forwarding for size arbitration (#3846/#4185)`);
        } else if (trustedForward) {
            log("warn", `[${session.id}] identity fast path: local verdict says over-window (~${Math.round(result.payloadEstimate)} tok est after ${result.compressedRanges} fold(s), window ${limit}) — upstream reality (~${session.stats.lastInputTokens} tok, ${evidenceSource} on this origin+model) outranks the local estimate; forwarding the outbound as configured`);
            return outbound;
        } else {
            const viaNativeFit = nativeFitAfterClamp && !noUpstreamEvidence && !unknownBaseline;
            log("info", `[${session.id}] payload still over window ${limit} by local estimate (~${Math.round(result.payloadEstimate)} tok, ${result.compressedRanges} range(s) folded) ${viaNativeFit ? `but the outbound view (~${Math.round(outboundCalibrated)} tok) + clamped output budget ${outboundBudgetTokens ?? 0} fits the native window ${resolvedNativeWindow}` : "with no upstream evidence"} — forwarding once for the upstream to arbitrate size before failing fast (#3146/#4185)`);
            return outbound;
        }
    }
    // The payload still overflows the window: fail fast with a diagnostic
    // error instead of forwarding a guaranteed-400 payload (#301).
    // #3461 problem 2: DETERMINISTIC exhaustion (futile-round math proved no
    // combination of folds can close the gap regardless of upstream health)
    // can never succeed for this identical payload — answer it 413 like every
    // other "can never fit as-is" verdict (#2847 lesson applied to the
    // exhaustion path; #2921/#3146 doomed-bytes precedent) instead of 502,
    // which status-code-driven headless hosts read as transient and spin on
    // forever (field measurement: 5+ doomed rounds). Relay-dependent
    // exhaustion (empty/truncated/incomplete summaries, budget draws, pool
    // saturation) stays 502: those walks succeed once the relay recovers.
    // AND only when bili's own calibrated meter agrees the payload is over the
    // window (!payloadFitsWindow): when the calibrated estimate FITS but the
    // walk still ran (char-count trigger arm, overflow-armed baseline), the
    // doom is a relay-billing artifact bili cannot compute (#496/#767/#857
    // byte-relay lanes) — bili must not declare structural doom for it; those
    // lanes keep their 502 fail-fast contract where NOT re-forwarding IS the
    // protection, not a client spin.
    // Identity fast path, final net: a DETERMINISTIC exhaustion (futile-round
    // math — no combination of folds closes the gap, #3461 problem 2) would
    // answer 413 by the mapping below. For an identified session with
    // same-origin+model upstream reality, that local doom-math is exactly the
    // judgment the incident showed unreliable — forward the outbound instead.
    // Relay-dependent (non-deterministic) exhaustion keeps its 502: that is
    // bili's own summary relay failing, not a payload verdict.
    if (trustedForward && f?.kind === "exhausted" && f.deterministic) {
        log("warn", `[${session.id}] identity fast path: fold walk exhausted deterministically — upstream reality (~${session.stats.lastInputTokens} tok, ${evidenceSource} on this origin+model) outranks the local doom-math; forwarding the outbound as configured (a genuine 400 arms the overflow recovery)`);
        return outbound;
    }
    // #7537 (owner ruling 2026-11-22): a DETERMINISTIC size exhaustion used to
    // answer 413 — a LOCAL estimate verdict that the ruling supersedes: fold
    // as far as the walk gets, then FORWARD; the upstream answers with its
    // own real numbers (annotated in relay.ts). Only relay-side failures keep
    // a local refusal: the summary relay itself is down (non-deterministic
    // exhaustion → 502) or the relay hit an upstream 429 (→ 503).
    if (f?.kind === "exhausted" && f.deterministic && !payloadFitsWindow) {
        if (statedWall > 0) {
            // Evidence-based refusal — the one local 413 that survives the
            // #7537 estimate-refusal ruling: the UPSTREAM itself proved this
            // wall (a stated overflow number, or its own 400/413 arming at
            // ~statedWall tok), the futile-round math proves no combination of
            // folds can close the gap, and bili's calibrated meter agrees the
            // payload is over the window. This is upstream evidence, not a
            // local estimate (#3461/#496/#767/#857) — re-forwarding unchanged
            // bytes would only re-burn the wire and re-teach the same wall.
            noteLocalRefusal(session, currentOrigin, model, limit);
            log("warn", `[${session.id}] preflight fail-fast 413 (retryable=false): deterministic size exhaustion against a PROVEN window (~${statedWall.toLocaleString("en-US")} tok upstream evidence; local estimate ~${Math.round(result.payloadEstimate)} tok after ${result.compressedRanges} fold(s), window ${limit}) — refusing locally; estimate-based refusals are gone (#7537) but this one is upstream evidence (#3461/#496)`);
            return failFast(413, f?.detail ?? "the payload still exceeds the window after preflight compression — the upstream has already proved this wall and nothing more can fold", false, result.compressedRanges > 0 ? foldedCalibratedSize : undefined, result.rangesRemaining);
        }
        const fwdMsgs = outbound.processedMessages.length > 0 ? outbound.processedMessages : outbound.originalMessages;
        log("warn", `[${session.id}] fold walk exhausted deterministically (nothing more can fold and the payload is still over window ${limit} by local estimate (~${Math.round(result.payloadEstimate)} tok, ${result.compressedRanges} range(s) folded) — no proven upstream wall on record — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
        log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(fwdMsgs)}`);
        return outbound;
    }
    const status = f?.kind === "upstream" && f.status === 429 ? 503 : 502;
    // #3918: non-deterministic exhaustion WITH committed progress is not terminal —
    // the folds persist in the session, so the next attempt starts from a smaller
    // baseline and continues the fold. Reporting retryable=false told hosts to stop
    // spinning exactly where each retry makes real progress (incident: 64 effective
    // folds, every round declared terminal). Deterministic exhaustion keeps today's
    // verdict: nothing more can fold from this view, so retries are genuinely doomed.
    const progressContinues = f?.kind === "exhausted" && !f.deterministic && result.compressedRanges > 0;
    // #3846: a deterministic can-never-fit verdict is local refusal evidence for
    // #2189: an explicit retryable=false from preflight (credential-shape
    // rejection — deterministic for the identical payload) overrides the
    // status-based heuristic below; every other path keeps today's mapping.
    const retryable = progressContinues ? true : f?.retryable === false ? false : f?.retryable === true || (f?.kind === "upstream" && f.status !== undefined && (f.status === 429 || f.status >= 500));
    let ffDetail = f?.detail ?? "the payload still exceeds the window after preflight compression";
    if (progressContinues) {
        const shortfall = foldedCalibratedSize !== undefined ? Math.max(0, limit - foldedCalibratedSize) : undefined;
        ffDetail += ` ${result.compressedRanges} range(s) folded this turn persist in the session — the next attempt starts from a smaller baseline and continues the fold${shortfall !== undefined ? ` (~${shortfall.toLocaleString("en-US")} tokens short of the target)` : ""}.`;
    }
    const ff = failFast(status, ffDetail, retryable, result.compressedRanges > 0 ? foldedCalibratedSize : undefined, result.rangesRemaining);
    // (#4079) the #726 dead-end cooldown arming was removed with the whole
    // mechanism — see the block comment where the walk starts. The retry
    // contract lives entirely in this answer's retryable:false/status.
    return ff;
}

// Host-injected contextual user fragments: machine-generated context sent as
// USER-role messages ahead of the first real question (codex: AGENTS.md
// instructions, environment context). Using one as the session title locks the
// title to launch boilerplate forever (#2118). Evidence-permitlist mirroring
// codex's own type_markers (openai/codex codex-rs/context-fragments/src/fragment.rs
// matches_marked_text: trimmed text starts with open AND ends with close, ASCII
// case-insensitive) — extend only with source evidence, never keyword filters.
const CONTEXTUAL_USER_FRAGMENT_MARKERS: ReadonlyArray<readonly [string, string]> = [
    ["# AGENTS.md instructions", "</INSTRUCTIONS>"],
    ["<environment_context>", "</environment_context>"],
];

function asciiCI(hay: string, needle: string): boolean {
    if (hay.length !== needle.length) return false;
    for (let i = 0; i < hay.length; i++) {
        const h = hay.charCodeAt(i);
        const n = needle.charCodeAt(i);
        if (h === n) continue;
        const hl = h >= 65 && h <= 90 ? h + 32 : h;
        const nl = n >= 65 && n <= 90 ? n + 32 : n;
        if (hl !== nl) return false;
    }
    return true;
}

export function isContextualUserFragment(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    return CONTEXTUAL_USER_FRAGMENT_MARKERS.some(([open, close]) =>
        asciiCI(t.slice(0, open.length), open) && asciiCI(t.slice(t.length - close.length), close));
}

// Host-injected notification user fragments (dsh / deepseek-harness): machine-
// generated notices spliced into the conversation as USER-role messages ahead
// of the first real question — using one locks the set-once title to launch
// boilerplate forever (#2286). Same evidence-permitlist discipline as #2118 —
// extend only with source evidence, never keyword filters. Sources
// (deepseek-ai/deepseek-harness, MIT):
//   packages/interaction/user-approval/src/index.ts:
//     `The approval policy changed from "${previous}" to "${policy}" ...`
//   packages/core/system-prompt/src/index.ts joinContextSections +
//   packages/core/agent-loop/src/runtime-context.ts CLEARED:
//     `Current runtime context ...`
//   packages/context/time-context/src/index.ts:
//     `Time sampled while preparing turn N, step M: <ts>` — its
//     `Browser time zone for this request:` line is embedded in that ONE
//     message, never sent standalone, so no separate prefix for it.
//   #7085: dsh 0.2.2-rc.3 wraps its injected notifications (the reworded
//     runtime-context snapshot and its siblings) in a \x3csystem-reminder\x3e
//     envelope; the envelope itself is the prefix — a real user question
//     never opens with it.
const AUTO_INJECTED_NOTIFICATION_PREFIXES: ReadonlyArray<string> = [
    "The approval policy changed from",
    "Current runtime context",
    "Time sampled while preparing turn",
    "\x3csystem-reminder\x3e",
];

export function isAutoInjectedNotification(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    return AUTO_INJECTED_NOTIFICATION_PREFIXES.some((p) => asciiCI(t.slice(0, p.length), p));
}

/** Derive a short human-readable title from the first real user text message.
 *  Used so the web UI can show "Fix auth bug" instead of an opaque hash.
 *  Contextual fragments (#2118) and host-injected notifications (#2286) are
 *  skipped — if no real question has arrived yet, no title is set and
 *  derivation retries on later requests. Agent-spawned subagent sessions get
 *  an identical machine-written dispatch prefix + the parent's task in ONE
 *  first user message: the prefix is stripped and the task becomes the title
 *  (a prefix-only prompt yields no title and derivation retries on later
 *  requests); the web list additionally falls back to the first block topic
 *  for old sessions that already persisted the boilerplate (#7590). */
export function deriveTitle(messages: CoreMessage[]): string | undefined {
    for (const m of messages) {
        if (m.role !== "user" || m.contentType !== "text") continue;
        const raw = m.text ?? "";
        if (!raw.trim()) continue;
        if (isContextualUserFragment(raw)) continue;
        if (isAutoInjectedNotification(raw)) continue;
        const task = subagentPromptTask(raw);
        const clean = (task === undefined ? raw : task).replace(/\s+/g, " ").trim();
        if (!clean) continue;
        return clean.length > 60 ? clean.slice(0, 57) + "\u2026" : clean;
    }
    return undefined;
}

// #1206: orphan reaping was silent — blocks deactivated because their source
// messages vanished from client history are the strongest runtime signal that
// something outside bili (client auto-compaction or another compression plugin)
// rewrote the conversation. Log it and record it in the session ledger.
export function reapOrphansLogged(session: Session, msgs: CoreMessage[], log: (level: string, msg: string) => void, sessionId: string): void {
    const { reaped } = reapOrphanBlocks(session, msgs, deactivateBlock);
    if (reaped.length === 0) return;
    log("warn", `[${sessionId}] orphan-gc deactivated ${reaped.length} block(s) whose source messages left the client history (${reaped.join(", ")}) — the client or another compression plugin deleted summarized content; those summaries can no longer be decompressed (#1206)`);
    recordConflict(session, "orphan-reap", `${reaped.length} block(s) deactivated: ${reaped.join(", ")}`);
}

export function headerValue(req: http.IncomingMessage, name: string): string | undefined {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
    }
    return undefined;
}

/** Thrown by readBody when the request body exceeds the configured receive-body
 *  budget (limitsReceiveBytes). handle() catches this and attempts a 413 response;
 *  readBody also destroys the request socket so a client that keeps streaming a
 *  pathological body cannot hold the connection open. */
export class BodyTooLargeError extends Error {
    constructor(public readonly limit: number) {
        super(`request body exceeds ${limit} bytes`);
        this.name = "BodyTooLargeError";
    }
}

export function readBody(req: http.IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const cleanup = () => {
            settled = true;
            chunks.length = 0;
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            req.off("close", onClose);
        };
        const onError = (error: unknown) => {
            if (settled) return;
            cleanup();
            reject(error);
        };
        const onData = (c: Buffer) => {
            if (settled) return;
            size += c.length;
            const limit = knobLimitsReceiveBytes();
            if (size > limit) {
                onError(new BodyTooLargeError(limit));
                req.destroy();
                return;
            }
            chunks.push(c);
        };
        const onEnd = () => {
            if (settled) return;
            try {
                const body = Buffer.concat(chunks);
                cleanup();
                resolve(body);
            } catch (error) {
                onError(error);
            }
        };
        // IncomingMessage also closes after a normal end, whose handler has
        // already settled and removed this premature-close fallback.
        const onClose = () => onError(new Error("request closed before body completed"));
        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
        req.on("close", onClose);
    });
}

function logMsg(opts: ProxyOptions, level: string, msg: string): void {
    if (!opts.log) return;
    loggerLog(level, msg);
}

export { getUnrecognizedPathStats, logDumpFailure, logUnrecognizedPath } from "./server/observability.js";
export { BILI_HOP_HEADER, parseLauncherModelWindows, anthropicBetaContextWindow, anthropicBetaMessageThreads, capRegistryWindowByStandard, expandedContextSuffixWindow } from "./server/context-window.js";
export { BILI_TOOL_NAMES, isAudioOutputCall, isSideRequest, isStructuredOutputCall, outputBudgetField, restoreOutputBudget, sideRequestGuard, stripLeakedBiliTools, _resetNoOutputCeilingWarningsForTest, _resetDshMidBandWarningsForTest, OUTPUT_RESTORE_ABSOLUTE_FLOOR, type OutputBudgetField } from "./server/side-request.js";
export { countSystemAndToolsTokens, estimateInputTokens, estimateWireOverhead, clampOutputBudget, emergencyNudge, projectThinkingMass, type ThinkingMassInput } from "./server/budget.js";

// ---------------------------------------------------------------------------
// Passive compression — the system calls compress ITSELF.
//
// Previously the tier-1 nudge injected a directive into the main request and
// waited for the model to call the compress tool (which ran applyCompression in
// stream.ts). Now that the recommendation is correct and the injection timing
// has arrived, the proxy generates the summary with a side-channel call to THIS
// session's own model (reusing the main request's forward target + cached
// prefix — no credentials, no external-summary) and commits the fold directly.
// Zero dependency on external-summary.
// ---------------------------------------------------------------------------

const SUMMARY_MAX_TOKENS = 8_000;

// recommend→plan→execute (passive): the plan stage. Stateless, so one instance
// serves all folds. DefaultPlanStrategy applies #4348 to the candidate protected
// refs and hands the executor the {ranges, protectedRefs} plan.
const defaultPlanStrategy = new DefaultPlanStrategy();

/** Side-channel summary call — same transport as runNudgeDecision (reuse the
 *  main request's forward target / cached prefix / re-sign), but returns the
 *  model's text verbatim (the summary) instead of parsing a decision JSON. */
async function runSummaryCall(args: {
    req: http.IncomingMessage;
    opts: ProxyOptions;
    protocol: "anthropic" | "openai" | "google" | "responses";
    sideBody: Record<string, unknown>;
    session: Session;
    log: (level: string, msg: string) => void;
}): Promise<string | undefined> {
    const { req, opts, protocol, sideBody, session, log } = args;
    try {
        const route = resolveUpstream(opts, req.url ?? "", req);
        const target = buildForwardTarget(req, opts, route);
        let url = target.upstreamUrl;
        if (protocol === "google" && url.includes(":streamGenerateContent")) {
            url = url.replace(":streamGenerateContent", ":generateContent");
        }
        const bodyStr = JSON.stringify(sideBody);
        const headers: Record<string, string> = { "content-type": "application/json", ...target.headers };
        const resignCtx = inboundResignCredential(req.headers, opts, target.upstreamUrl);
        if (resignCtx !== undefined) {
            try {
                resignApig(headers, resignCtx, "POST", target.upstreamUrl, bodyStr, findRoute(opts.routes, target.upstreamUrl));
            } catch (err) {
                log("warn", `[acp-passive] session=${session.id} re-sign failed; sending the previous signature: ${String(err)}`);
            }
        }
        // No artificial timeout cap: the summary is a side call to this session's
        // own model — its latency IS the model's generation time, so a tight wall-clock
        // cap would only truncate legitimately slow summaries. fetchWithTimeout still
        // arms its standard idle watchdog (stuck-stream protection) via the default budget.
        const { response, clearTimer } = await fetchWithTimeout(url, { method: "POST", headers, body: bodyStr, dispatcher: proxyDispatcher(target.proxyUrl) });
        try {
            if (!response.ok) {
                log("warn", `[acp-passive] session=${session.id} summary call HTTP ${response.status}`);
                return undefined;
            }
            const text = await response.text();
            let json: Record<string, unknown> | null = null;
            try {
                json = JSON.parse(text) as Record<string, unknown>;
            } catch {
                json = null;
            }
            const content = json !== null ? extractDecisionText(protocol, json) : extractSummaryFromSse(protocol, text);
            return content.trim() === "" ? undefined : content;
        } finally {
            clearTimer();
        }
    } catch (e) {
        log("warn", `[acp-passive] session=${session.id} summary call failed: ${String(e)}`);
        return undefined;
    }
}

/** recommend→plan→execute (passive): the SYSTEM decides and folds itself when
 *  compress.passiveCompress is on. The selected span(s) — the live compressible
 *  range(s) the decision resolved to — go through the PLAN stage
 *  (DefaultPlanStrategy, which applies #4348 to the candidate protected refs),
 *  then the PURE EXECUTOR (applyCompression) folds the plan's ranges against the
 *  plan's protectedRefs and makes no protection decisions of its own. The summary
 *  is generated by a side-channel call to THIS session's own model (reusing the
 *  main request's forward target + cached prefix — no credentials, no
 *  external-summary). The fold declaration mirrors the model-driven call in
 *  stream.ts (egress fold view + effectiveConfig when egress-authority). */
export async function runPassiveCompress(args: {
    req: http.IncomingMessage;
    opts: ProxyOptions;
    protocol: "anthropic" | "openai" | "google" | "responses";
    session: Session;
    log: (level: string, msg: string) => void;
    core: CompressionCore;
    config: Config;
    messages: CoreMessage[];
    /** The selected span(s) to fold — the live compressible range(s) the decision
     *  resolved to (recommend menu → decision). The plan converts these into the
     *  concrete execution plan. */
    candidates: CompressibleRange[];
    /** Candidate protected refs from the recommender (nudge.protectedRanges.refs);
     *  the plan applies #4348 to produce the effective protected set. */
    candidateProtectedRefs: Set<string>;
    /** The recommender's ProtectedRange[] (nudge.protectedRanges) — stamped on the
     *  birthed blocks as the fold's EFFECTIVE exclusion plan (refs filtered through
     *  plan.protectedRefs, post-#4348), the DB counterpart of the deletion ranges
     *  so the {compress, exclude} plan is reconstructable (M4). */
    candidateProtectedRanges?: ProtectedRange[];
    topic?: string;
    /** #10013: this turn's deferred egress batch — the pending handle the
     *  lane's defer seam registered (RewriteCtx.egressPendingHandle's passive
     *  counterpart). Flushed BEFORE the foldSrc capture so the fold's input
     *  view carries the turn's stamped rows; absent = session-list fallback
     *  (the same targets the booking's late flush uses). */
    egressPendingHandle?: EgressPendingTurn;
    buildSideBody: (promptText: string, maxTokens: number) => Record<string, unknown> | undefined;
}): Promise<{ ok: boolean; detail?: string }> {
    const { req, opts, protocol, session, log, core, config, messages, candidates, candidateProtectedRefs, candidateProtectedRanges, topic, egressPendingHandle, buildSideBody } = args;
    // Pre-fold snapshots: block ids/summaries before the fold, for the net-benefit
    // (#2748) and coverage-monotonicity (#3322) gates and the new-block detection
    // (M1 content cache). Mirrors the model path (stream.ts beforeIds/beforeSummaries).
    const beforeIds = new Set(session.state.blocks.map((b) => b.blockId));
    const beforeSummaries = new Map(session.state.blocks.map((b) => [b.blockId, b.summary] as const));
    // 1. PLAN — DefaultPlanStrategy applies #4348 to the candidate protected refs;
    //    the plan's ranges are what the executor folds (recommend→plan→execute).
    const plan = defaultPlanStrategy.plan({
        candidates,
        candidateProtectedRefs,
        messages,
        state: session.state,
        config,
    });
    // #9800 F4: surface plan refusals — the passive path had no way to see that
    // candidate ranges were dropped (harvest-stall shape, #5698): a stall with
    // rejections is a pressure problem worth logging, not a mystery.
    for (const { range, reason } of plan.rejected) {
        log("info", [
            "[acp-passive] plan refused range",
            range.startRef + ".." + range.endRef,
            "(" + reason + ")",
        ].join(" "));
    }
    if (plan.ranges.length === 0) return { ok: false, detail: "plan produced no ranges" };
    // 2. Summary — side-channel call to this session's own model, ONE per plan range
    //    (the executor folds all of them in a single applyCompression call; today the
    //    pass-through plan yields exactly one because the decision resolves to a
    //    single live range, but the loop is general — m1).
    const foldRanges: { startRef: string; endRef: string; summary: string; topic?: string }[] = [];
    for (const rg of plan.ranges) {
        const promptText = buildSummaryPrompt(rg.startRef, rg.endRef, topic);
        const sideBody = buildSideBody(promptText, SUMMARY_MAX_TOKENS);
        if (sideBody === undefined) return { ok: false, detail: "no summary side-body" };
        const summary = await runSummaryCall({ req, opts, protocol, sideBody, session, log });
        if (summary === undefined) return { ok: false, detail: "summary call returned nothing" };
        foldRanges.push({ startRef: rg.startRef, endRef: rg.endRef, summary, ...(topic !== undefined ? { topic } : {}) });
    }
    const fold = foldRanges[0]!;
    // 3. Finalize hooks (M2): image footer (#2748) + turn-separator scrub (#2627).
    //    The kernel runs `finalize` inside applyCompression ONLY for an egress fold
    //    with blocksCreated>0; non-egress / zero-block folds finalize host-side below
    //    (and we must NOT re-run it when the hook already did — that would double the
    //    #2748 footer). Mirrors stream.ts finalizeFoldState.
    const applyImageFooter = (state: CompressionState) => {
        const byRaw = state.messageRefs?.byRaw;
        let messagesById: Map<string, CoreMessage> | undefined;
        for (const b of state.blocks) {
            if (beforeIds.has(b.blockId) || b.directMessageIds.length === 0) continue;
            if (!messagesById) {
                messagesById = new Map();
                for (const message of messages) {
                    if (!messagesById.has(message.id)) messagesById.set(message.id, message);
                }
            }
            const notes: string[] = [];
            for (const id of b.directMessageIds) {
                const m = messagesById.get(id);
                if (!m) continue;
                notes.push(...imagePlaceholdersForSummary(m, byRaw?.[id]));
            }
            if (notes.length > 0) {
                b.summary = `${b.summary}\n\n[folded images: ${notes.join(" ")} — decompress({ imageRef }) restores pixels]`;
            }
        }
    };
    const finalizeFoldState = (state: CompressionState) => {
        applyImageFooter(state);
        const scrubbed = scrubTurnSeparatorIds(state.blocks);
        if (scrubbed > 0) log("info", `[acp-passive] scrubbed ${scrubbed} turn-separator id(s) from fold coverage (#2627)`);
    };
    // 4. EXECUTE — applyCompression is a PURE EXECUTOR: it folds the plan's ranges
    //    against the plan's protectedRefs and makes no protection decisions itself.
    // #10013: land this turn's deferred batch BEFORE the fold input view is
    //    captured. The block is built against `messages` (the served view — it
    //    carries this turn's stamped rows), while the fold delta can only retire
    //    ids present in `foldSrc` (#9570: exclusion is NOT retirement). A row
    //    stamped this turn but still buffered would be claimed-by-the-block yet
    //    invisible-to-the-fold → claimed-but-never-retired → a permanent leak
    //    (the livelock guard refuses any re-fold of a covered id). The booking's
    //    own pre-flush (#9756) runs AFTER the declaration is computed — too
    //    late; flush here so foldSrc ⊇ the block view.
    if (session.metadata.egressAuthority === true) {
        preFlushEgressPendingForFold({ sessionId: session.id, handle: egressPendingHandle });
    }
    const foldSrc = session.metadata.egressAuthority === true ? egressOpLogSource(session) : null;
    // #10013 backstop: the fold's input view must contain every stamped ledger
    //    row the block will be built against. Residual exposure is the CAS-
    //    refused flush (a concurrent writer moved the seq — designed benign,
    //    #9061): folding anyway would claim coverage the fold cannot retire, so
    //    fold NOTHING this pass and let the next turn retry (the rows land by
    //    then — #9414 precedent: no silent degradation).
    // The `foldSrc.length > 0` guard MIRRORS the applyCompression fold-
    // declaration gate below (empty foldSrc = no egress declaration = no
    // coverage to diverge from retirement) — not a separate hole.
    if (foldSrc !== null && foldSrc.length > 0) {
        const missing = stampedIdsMissingFromFoldView({
            messages,
            foldSrc,
            // Rows the flow already retired (past D ops) are absent from
            // foldSrc BY DESIGN — a fold's delta can retire rows beyond its
            // own block claim, and claiming an already-deleted row leaks
            // nothing. Only never-landed rows are the #10013 class.
            retiredIds: retiredRidsOfSession(session.id),
        });
        if (missing.length > 0) {
            log("warn", `[acp-passive] session=${session.id} fold REFUSED — fold input view incomplete: ${missing.length} stamped ledger row(s) in the block view are missing from the fold source (${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}); the deferred batch did not land (CAS?) — folding would claim coverage the fold cannot retire (permanent leak, #10013). Nothing folded; the rows land by the next turn.`);
            return { ok: false, detail: "fold input view incomplete (#10013)" };
        }
    }
    // #9176/#9235: the per-turn reasoning-blank override lives on session.metadata
    //    (not config), so it must be threaded into the fold-declaration config
    //    explicitly — otherwise passive egress folds book blocks that retain
    //    reasoning the host opted to blank (M3).
    const foldReasoningBlank = session.metadata.reasoningBlank as
        | { enabled?: boolean; threshold?: number; tail?: boolean }
        | undefined;
    const res = core.applyCompression({
        ranges: foldRanges,
        messages,
        state: session.state,
        config,
        protectedMessageIds: plan.protectedRefs,
        ...(foldSrc !== null && foldSrc.length > 0
            ? {
                fold: {
                    view: foldSrc,
                    config: {
                        ...sessionEffectiveConfig(session, config),
                        egressPlaneOn: true,
                        ...(foldReasoningBlank !== undefined ? { reasoningBlank: foldReasoningBlank } : {}),
                    },
                    finalize: finalizeFoldState,
                },
            }
            : {}),
    });
    const r = res.result;
    if (r.blocksCreated === 0) {
        log("info", `[acp-passive] session=${session.id} fold ${fold.startRef}-${fold.endRef} -> 0 blocks (${r.errors.join("; ") || r.warnings.join(" ") || "nothing left to fold"})`);
        return { ok: false, detail: "no blocks created" };
    }
    // Finalize host-side whenever the kernel hook did NOT run (non-egress, or an
    // egress fold that produced no blocks). applyImageFooter is a no-op when every
    // block predates the fold, so this only re-establishes the #2627 scrub.
    if (foldSrc === null || foldSrc.length === 0 || r.blocksCreated === 0) finalizeFoldState(res.state);
    // #2748 net-benefit gate: refuse a zero/negative-net fold BEFORE commit — the
    // assignment below rewrites the prefix cache, so a summary no smaller than the
    // range it replaces must not be committed (it would GROW the context + re-pay
    // the cache). Mirrors stream.ts.
    let netDelta = 0;
    let touchedBlocks = 0;
    for (const b of res.state.blocks) {
        const prev = beforeSummaries.get(b.blockId);
        if (prev === undefined) { touchedBlocks += 1; netDelta += b.compressedTokens - defaultCountTokens(b.summary); }
        else if (prev !== b.summary) { touchedBlocks += 1; netDelta += defaultCountTokens(prev) - defaultCountTokens(b.summary); }
    }
    if (touchedBlocks > 0 && netDelta <= 0) {
        log("info", `[acp-passive] session=${session.id} fold ${fold.startRef}-${fold.endRef} REFUSED — no net shrink (net delta=${netDelta} tok across ${touchedBlocks} touched block(s)); state left uncommitted, prefix cache untouched (#2748)`);
        return { ok: false, detail: "no net shrink" };
    }
    // #3322 coverage-monotonicity backstop: a committed fold must never leave a
    // previously-covered message without ANY covering block (that grows the live
    // view). Mirrors stream.ts.
    {
        const coveredAfter = new Set<string>();
        for (const b of res.state.blocks) { if (!b.active) continue; for (const id of b.effectiveMessageIds) coveredAfter.add(id); }
        const lostCoverage = new Set<string>();
        for (const b of session.state.blocks) { if (!b.active) continue; for (const id of b.effectiveMessageIds) { if (!coveredAfter.has(id)) lostCoverage.add(id); } }
        if (lostCoverage.size > 0) {
            log("info", `[acp-passive] session=${session.id} fold ${fold.startRef}-${fold.endRef} REFUSED — coverage regression: ${lostCoverage.size} previously-folded message(s) would lose all covering block(s); committing grows the live view (#3322). State left uncommitted.`);
            return { ok: false, detail: "coverage regression" };
        }
    }
    // 5. Cache original content for the newly-created blocks (M1). Collected against
    //    the SAME view the kernel folded against (`messages`); collecting against any
    //    other view leaves the block's originals uncached and decompress silently
    //    incomplete (#9659/#9526). Mirrors stream.ts:1819-1831.
    {
        const contentSource = messages;
        for (const b of res.state.blocks) {
            if (beforeIds.has(b.blockId)) continue;
            const full = collectBlockContent(res.state, b, contentSource, { full: true });
            const one = collectBlockContent(res.state, b, contentSource, { full: false });
            if (full.count > 0 || one.count > 0) {
                const sameView = one.text === full.text && one.count === full.count;
                cacheBlockContent(session, b.blockId, {
                    one: sameView ? null : { text: one.text, count: one.count },
                    full: { text: full.text, count: full.count },
                });
            }
        }
    }
    // 6. Commit. egress-authority: bookEgressCompressFold is the sole committer
    //    (record-before-commit, #9725); otherwise commit the returned state.
    //    M4: stamp the machine-readable outcome (#9570 compressResult) and the
    //    fold's EFFECTIVE exclusion plan (excludedRanges = the recommender's
    //    ProtectedRange[] with refs filtered through plan.protectedRefs, post-#4348)
    //    so the DB reconstructs the full {compress, exclude} plan — the very ledger
    //    feature #9797 built, which the passive path is its primary consumer of.
    if (session.metadata.egressAuthority === true) {
        const foldRecord = buildCompressResultRecord({
            code: r.errors.length > 0 ? "partial" : "applied",
            blocksCreated: r.blocksCreated,
            tokensCompressed: r.tokensCompressed,
        });
        const excludedRanges: ProtectedRange[] = (candidateProtectedRanges ?? [])
            .map((pr) => ({ ...pr, refs: (pr.refs ?? []).filter((ref) => plan.protectedRefs.has(ref)) }))
            .filter((pr) => (pr.refs?.length ?? 0) > 0);
        bookEgressCompressFold({
            session,
            foldSrc,
            fold: res.fold,
            receiptText: `[passive compress] folded ${fold.startRef}-${fold.endRef} into ${r.blocksCreated} block(s), ${r.tokensCompressed} token(s) reclaimed.`,
            compressResult: foldRecord,
            excludedRanges,
            unbookedState: res.state,
            // #10013: the same handle the early pre-flush used — the booking's
            //    late flush then finds it reqFlushed (no-op) instead of riding
            //    the session-list fallback over an unrelated pending.
            egressPendingHandle,
        });
    } else {
        session.state = res.state;
    }
    markDirty(session);
    log("info", `[acp-passive] session=${session.id} folded ${fold.startRef}-${fold.endRef} -> ${r.blocksCreated} block(s), ${r.tokensCompressed} token(s) reclaimed`);
    return { ok: true };
}
