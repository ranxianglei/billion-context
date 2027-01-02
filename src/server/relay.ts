import { fetchWithCodexCatalogCache, isCodexCatalogRequest } from "./codex-catalog-cache.js";
import { createHandoffReply, captureHandoffJson } from "./handoff-response.js";
import { EgressInvariantFaultError, isEgressRecordingFault, EgressAuthorityRejectError, EgressStateCorruptError, EgressStoreMissingError } from "../storage/egress-record.js";
import { EgressFullTableLoadError } from "../storage/egress-state.js";
import { EnvelopeRejectError } from "./envelope.js";

// #9568 (review M4): the typed egress-plane faults that MUST surface loudly
// (rule 0) when a rescue hook throws them. Pre-#9568 every hook error
// degraded into "no resend — the buffered upstream rejection answers",
// which silently swallowed loud invariant violations once the overflow hook
// started running preflight + fold booking on egress sessions. EnvelopeRejectError
// is included unconditionally: its documented contract is "the reject class the
// lane catch RETHROWS and the server funnel maps to a hard 400" — swallowing it
// here contradicted that. Everything else (transport faults, unexpected errors,
// CAS losses — EgressConcurrentWriteError is never marked) keeps the pre-#9568
// degrade: the buffered upstream rejection still answers the client.
const isEgressPlaneFault = (err: unknown): boolean =>
    isEgressRecordingFault(err) ||
    err instanceof EgressAuthorityRejectError ||
    err instanceof EgressInvariantFaultError ||
    err instanceof EgressStateCorruptError ||
    err instanceof EgressStoreMissingError ||
    err instanceof EnvelopeRejectError;
import { checkOutboundBody, OutboundBodyTooLargeError } from "../request-body-budget.js";
import { activeBlockCoveredIds, maybeRunInvariantJudge } from "../invariant-judge.js";
import { repairResponsesAssistantOrdering, reanchorSeparatorManifest, separatorManifestAnchored, type SeparatorSlot } from "./responses-ordering.js";
// #1440 P2 cut 4: upstream relay zone (forward) extracted verbatim from src/server.ts — pure move, zero behavior change.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { type CompressionCore, type Config, type CoreMessage, defaultCountTokens, resolveOutputSteeringConfig } from "acp-kernel";
import { type BiliMessage } from "acp-kernel/wire";
import { absorbToolName, applyAbsorbView } from "../absorb.js";
import { APIG_RESIGN_SCHEME, resignApig } from "../apig-resign.js";
import { noteSuccessfulForward } from "../cache-keepalive.js";
import { credentialFingerprint, generationParamFp, lastForwardedBody, noteCalibrationPair, noteClientAbort, noteForwardedBody, noteForwardedImageFacts, noteInboundMessages, noteOutboundContextEstimates, settleOverflowCalibration, settleUsageReport, withCacheCapture } from "../cache-ledger.js";
import { warnCacheCollapse } from "../cache-warn.js";
import { stampOutbound } from "../chain-checkpoint.js";
import { rewrapCommandcodeBody } from "../commandcode-wire.js";
import { rewrapZedEnvelope } from "../zed-wire.js";
import { applyCompatDropFields, dropCompatFieldsJson, resolveCompatDropFields } from "../compat-drop.js";
import { applyCompatRoles, applyCompatRolesJson, detectRoleRejection, detectSystemPlacementError, hasOffHeadSystem, resolveCompatRoles, type CompatRoles } from "../compat-roles.js";
import { builtinCompatRoles, builtinRoleRestorePoints, withRestoredRoles } from "../kiro.js";
import { compressLoopAnthropicJson } from "../compress-loop-anthropic.js";
import { compressLoopResponsesJson } from "../compress-loop-responses.js";
import { resolveCompress } from "../compress-settings.js";
import { findRoute, resolveDeclaredProtocol, resolveV1EgressDialect, type ProxyOptions } from "../config.js";
import { makeContinuationRefetch } from "../degenerate-retry.js";
import { dumpRejectedBody } from "../error-dump.js";
import { fakeBufCap, injectFakeCompletionHint, isFakeCompletion, maxFakeCompletionRetries } from "../fake-completion.js";
import { fetchWithTimeout, fetchWithTransportRetry } from "../fetch-util.js";
import { applyEgressTransforms, type EgressTransformBase } from "../egress-transforms.js";
import { currentFetchTransport } from "../fetch-transport.js";
import { countImagesInParsedBody, countImagesInRawBody, upstreamHost } from "../image-tokens.js";
import { log as loggerLog } from "../logger.js";
import { dumpReqAllowed as knobDumpReqAllowed, egressPlaneGateOn, limitsMaxMessages, rawDumpDir as knobRawDumpDir } from "../knobs.js";
import { gcDumpDirIfConfigured } from "../state-gc.js";
import { applyLaneCredential, laneCredential } from "../lane-credentials.js";
import { getStore } from "../persist.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { CREDENTIAL_HEADER_RE, maskHeaderForLog, maskHeadersForLog, maskHostPortForDisplay, maskUrlForLog } from "../log-mask.js";
import { createCommandcodeAdapter } from "../loop/adapter-commandcode.js";
import { pickAdapter, runCompressLoop } from "../loop/index.js";
import { ABSORB_INSTRUCTION_MARKER, containsToolCallXmlFragment } from "../loop/tag-echo-filter.js";
import { dumpsDir } from "../paths.js";
import { noteKnownAttachmentIds } from "../phantom-attachment.js";
import { pipePluginChatWithStrip, pipePluginJson, pipePluginJsonlWithStrip, pipePluginResponsesWithStrip, type UpstreamMeta } from "../plugin.js";
import { isContinuationRejection } from "./responses-delta-lane.js";
import { extractWsOversizeError } from "../responses-ws.js";
import { describeCoreTextDuplication, formatForwardFieldSizes, estimateCoreMessages, estimateCoreMessagesUpperBytes } from "../preflight.js";
import { reasoningGuardEngages, runReasoningGuard } from "../reasoning-guard.js";
import { wrapStreamWithRunawayGuard } from "../runaway-guard.js";
import { diagnoseSuccessWithoutUsage, markDirty, releaseNudgeHold, rejectNudge, markNativeCompactionBoundary, withSessionLock, type Session } from "../session.js";
import { emitStreamError } from "../stream-error.js";
import { rewriteGoogleJsonResponseAsync } from "../stream-google.js";
import { rewriteV1InternalPathToGoogle, v1UnwrapStream, wrapV1Internal, wrapV1ResponseJson, wrapV1SseFrame } from "../v1internal.js";
import { rewriteOpenaiJsonResponseAsync } from "../stream-openai.js";
import { rewriteResponsesJsonResponseAsync } from "../stream-responses.js";
import { observeResponsesTerminalState } from "../stream-terminal.js";
import { rewriteJsonResponseAsync, type RewriteCtx } from "../stream.js";
import { safePrefix, safeSuffix, scrubLoneSurrogatesOnWire } from "../text-safe.js";
import { clearUpstreamAlertsForHost, noteCircuitFailFastLog, recordUpstreamAlert, recordUpstreamCircuitFailure, recordUpstreamCircuitSuccess, upstreamCircuitBlockReason, upstreamCircuitLastFailureKind, upstreamCircuitRetryAfterSeconds, upstreamCircuitSkippedProxy } from "../upstream-alerts.js";
import { describeUpstreamFailure, formatUpstreamError, proxyDispatcher, recordUpstreamConnection } from "../upstream-proxy.js";
import { markExpectedFailFast, skippedProxySuffix, withUpstreamFailure, type UpstreamFailureKind } from "../upstream-fail.js";
import { noteUpstreamThrottle429, noteUpstreamThrottleResolved, releaseUpstreamThrottleProbe, requestModelFromBody, throttle429ModelScope, type ThrottleLocalReject, upstreamThrottleGate, upstreamThrottlePeekReject } from "../upstream-throttle.js";
import { applyEstimateCalibration, BILI_HOST_RECOVERY_OWNER_HEADER, BILI_HOST_RECOVERY_OWNER_OMP, classifyOverflowText, currentCalibrationFactor, inspectContextOverflow, isMarkerlessOverflowReject, MIN_ASSUMED_WINDOW_TOKENS, normalizeUpstreamOrigin, usageOutputTotal, usageTotals, type ContextOverflowInfo, type WireProtocol } from "../util.js";
import { billOutputUsage } from "../billing.js";
import { DUMP_PLAINTEXT_BANNER } from "../dump-banner.js";
import { recordPckAblation } from "../pck-probe.js";
import { detectThinkingSignatureRejection, rememberStrictThinkingPosture, stripUnsignedThinkingFromWire, thinkingPostureIsStrict } from "./thinking-posture.js";
import { applyOutputSteering, applyOutputSteeringJson } from "../output-steering.js";
import { estimateWireOverhead, outputBudgetField, readOutputBudget, writeOutputBudget } from "./budget.js";
import { buildForwardHeaders, connectionNamedHeaders, RESPONSE_ONLY_STRIP_HEADERS, safeSessionId, UPSTREAM_HOP_HEADERS } from "./headers.js";
import { bodyDumpEnabled, logDumpFailure } from "./observability.js";
import { rejectionDiagnosticSuffix } from "./rejection-diagnostics.js";
import { effectiveAbsorbBlock } from "./lane-config.js";
import { awaitDrain, bufferStreamIfFits, bufferToStream, dumpStreamToFile, pipeThrough, readStreamToBuffer } from "./stream-io.js";
import { buildForwardTarget, measuredBreakdownClause, measuredOutbound, outboundPayloadBreakdown, registerRequestAbort, beginStreamKeepalive, effectiveTokenCount, googlePathKind, imageBillingFor, imageTokenCapFor, inboundResignCredential, outboundContextEstimates, resolveUpstream, usageGradeInputBaseline, DOOMED_PROBE_ABSOLUTE_BYTES, DOOMED_PROBE_BYTES_PER_TOKEN, type Prepared } from "../server.js";
import { prependAcpTagToWire, appendAnchorToWire } from "./acp-tag-wire.js";

// The compress call/result frames the loop pushes (acp_loop_r*_asst_tc_* and
// acp_loop_r*_tool_*) are ephemeral proxy records: the client never echoes them
// and the ledger never books them (owner ruling 2027-01-03 — booking them stored
// the fold summary a second time; the acp_summary carrier / receipt row IS the
// durable compression tail, KDD #7). Drop them from the refreshFolded overlay:
// keeping them would put bytes on top of the served view that the next turn does
// not carry (#10210's prefix break) and render the compression summary twice.
function isCompressLoopFrame(m: BiliMessage): boolean {
    if (typeof m.id !== "string" || !m.id.startsWith("acp_loop_")) return false;
    return m.toolName === "compress" && (m.contentType === "tool-call" || m.contentType === "tool-result");
}

/** Retry the same input when the provider proved only its output reservation overflows. */
function capOverflowOutput(body: string | Buffer, info: ContextOverflowInfo): { body: string; cap: number } | null {
    const { window, requestedTotal: total, requestedMessages: input, requestedCompletion: output } = info;
    if (!info.isOverflow || typeof body !== "string" || window === undefined || input === undefined || output === undefined) return null;
    const cap = window - input;
    if (!Number.isSafeInteger(window) || !Number.isSafeInteger(input) || input <= 0 || cap <= 0 || cap >= output) return null;
    if (total !== input + output) return null;

    let parsed: Record<string, unknown>;
    try {
        parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
        return null;
    }
    const field = outputBudgetField(parsed);
    if (field === null || readOutputBudget(parsed, field) !== output) return null;
    const thinking = parsed.thinking as { budget_tokens?: unknown } | undefined;
    if (typeof thinking?.budget_tokens === "number" && cap <= thinking.budget_tokens) return null;
    writeOutputBudget(parsed, field, cap);
    return { body: JSON.stringify(parsed), cap };
}

/** Infer the wire protocol from the request path for compat-role rewrites on
 *  requests the pipeline did not prepare (passthrough). Mirrors the path
 *  checks in handleRequest; returns null when unknown (no rewrite). */
function inferWireProtocol(path: string): "openai" | "responses" | "google" | null {
    const p = path.split("?", 2)[0];
    if (p.endsWith("/chat/completions") || p.endsWith("/llm_raw_chat")) return "openai";
    if (p.endsWith("/responses") || p.endsWith("/responses/compact")) return "responses";
    if (googlePathKind(p) !== null) return "google";
    return null;
}

// #3129: wrap every SSE data frame written to a v1internal client into the
// {"response":...} envelope. Buffers blank-line-delimited frames across write()
// calls, rewrites only `data:` payloads carrying a JSON object ([DONE]/empty/
// non-JSON and event:/comment keep-alive lines pass through), preserves the
// write() backpressure boolean on flush, and flushes a trailing partial frame
// on end(). Installs over res.write/res.end only for v1 responses.
function installV1ResponseFramer(res: http.ServerResponse): void {
    let buf = "";
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const flushFrames = (): string => {
        let out = "";
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
            out += wrapV1SseFrame(buf.slice(0, idx)) + "\n\n";
            buf = buf.slice(idx + 2);
        }
        return out;
    };
    const toStr = (c: unknown): string =>
        typeof c === "string" ? c : c == null ? "" : Buffer.isBuffer(c) ? c.toString("utf8") : Buffer.from(c as Uint8Array).toString("utf8");
    const pickCb = (a?: unknown, b?: unknown): (() => void) | undefined => {
        if (typeof a === "function") return a as () => void;
        if (typeof b === "function") return b as () => void;
        return undefined;
    };
    // A trailing chunk with no blank-line terminator is either an unterminated
    // SSE frame (has a data: line) or a whole non-streaming JSON body — wrap
    // accordingly so neither leaks to the client un-enveloped.
    const wrapChunk = (s: string): string =>
        /(^|\n)\s*data:/.test(s) ? wrapV1SseFrame(s) : wrapV1ResponseJson(s);
    res.write = ((chunk?: unknown, a?: unknown, b?: unknown): boolean => {
        const cb = pickCb(a, b);
        if (chunk == null) {
            if (cb) setImmediate(cb);
            return true;
        }
        buf += toStr(chunk);
        const s = flushFrames();
        if (s.length > 0) return origWrite(s, cb);
        if (cb) setImmediate(cb);
        return true;
    }) as typeof res.write;
    res.end = ((chunk?: unknown, a?: unknown, b?: unknown): http.ServerResponse => {
        const cb = pickCb(a, b);
        if (chunk != null) {
            buf += toStr(chunk);
            const s = flushFrames();
            if (s.length > 0) origWrite(s);
        }
        if (buf.trim().length > 0) {
            origWrite(wrapChunk(buf));
            buf = "";
        }
        return origEnd(cb);
    }) as typeof res.end;
}

/** #604/#1839: record an upstream failure that will never report usage
 *  (relay/gateway 5xx, network-level failure). #604 raises
 *  session.stats.lastInputTokens to a local estimate of the wire body so the
 *  next prepare() lands in the kernel's emergency band (truncate.threshold =
 *  0.95) and truncates large tool results server-side — the rescue that breaks
 *  the relay-5xx deadlock (#1493 refines the arm to the OUTBOUND payload size
 *  so fitting payloads don't over-trigger). The arm STAYS load-bearing:
 *  removing it re-deadlocks exactly those sessions.
 *  #1839: the arm stays ESTIMATE-grade and the ghost it once caused is killed
 *  at the reader, not by deleting the arm — while any usage-grade anchor
 *  exists, effectiveTokenCount's anchor branch prefers lastUsageGradeTokens
 *  over every estimate-grade value, so the arm can no longer reach the nudge
 *  denominator, the display or the preflight floors (pre-fix, one aborted turn
 *  armed 719521 against a real input of 143419 and the inflated denominator
 *  persisted ~23 min). Anchor-less sessions (fresh / silent backends) size on
 *  the per-turn min(localInputEstimate, raw) views, where the arm guarantees a
 *  near-window payload still crosses the emergency band on retry. The next
 *  real usage report overwrites it. */
function armFailureShrink(prepared: Prepared, log: (level: string, msg: string) => void, reason: string, est: number): void {
    const s = prepared.session;
    if (!Number.isFinite(est) || est <= 0) return;
    // An upstream-proven ceiling (overflow-arm) plus its route-origin evidence
    // must never be demoted by a local payload estimate: demoting it back to
    // "estimate" drops baselineFloorRaw below the probe threshold and re-fires
    // the forward-probe loop every turn (#2484). usage→estimate overwrite stays
    // the intended #604 behavior for generic failures with no overflow marker.
    if (s.stats.lastInputTokensSource === "overflow-arm") return;
    if (est > s.stats.lastInputTokens) {
        s.stats.lastInputTokens = est;
        s.stats.lastInputTokensSource = "estimate";
        // #3148: the armed state used to be visible only in this warn line —
        // record it on the session so acp_status can show it to the host/model.
        // Cleared by the next real usage report (settleUsageReport).
        s.stats.emergencyShrinkAt = Date.now();
        s.stats.emergencyShrinkEstimate = est;
        // The error path returns before forward()'s trailing markDirty — the
        // arm must schedule its OWN save or it is lost on restart.
        markDirty(s);
        log("warn", `[${s.id}] ${reason} with no usage report — armed emergency shrink with local estimate ${est} tokens`);
    }
}

/** #3701/#4601: user-visible diagnosis for a WS size rejection — names the exact
 *  bytes sent so the user can see WHAT is too big. #7693: the auto image-shed
 *  backstop was removed, so the proxy no longer rewrites or re-sends the frame;
 *  the diagnosis tells the user to trim older images/history and retry.
 *  #4601: a verbatim-passthrough body carries no JSON wire to inspect — say so
 *  honestly instead of claiming work that was never attempted. */
function wsOversizeDiagnosis(sentBytes: number, wireBody: string | Buffer): string {
    const shape = typeof wireBody === "string" ? "" : "; the body is not a JSON wire body (verbatim passthrough)";
    return `WS upstream rejected the ${formatMiB(sentBytes)} MiB request with close 1009 (zero events received) — the frame is too big for the gateway's wire limit${shape}. Trim older images/history and retry; the proxy does not rewrite the payload for you.`;
}

// #4601: one decimal so a megabyte-scale body cannot round back to "0.0 MiB"
// (a Buffer passthrough body used to report zero).
function formatMiB(bytes: number): string {
    return (bytes / 1024 / 1024).toFixed(1);
}

/** #9392: true when the wire body carries a previous_response_id — i.e. the
 *  turn was a delta-lane CONTINUE whose chain reference the upstream just
 *  rejected. A full CREATE body never carries one from the pipeline, so the
 *  self-heal never fires on turns that were never a continuation. */
function wireBodyCarriesResponseId(wireBody: string | Buffer): boolean {
    if (typeof wireBody !== "string") return false;
    try {
        const parsed = JSON.parse(wireBody) as { previous_response_id?: unknown };
        return typeof parsed?.previous_response_id === "string" && parsed.previous_response_id.length > 0;
    } catch {
        return false;
    }
}

// #3434: upstream accepted the request then sent no bytes — the log shows
// nothing between `forward …` and the outcome (client disconnect / idle-watchdog
// abort), so an upstream stall reads as proxy-side. Arm a one-shot first-byte
// watchdog around the initial fetch: headers not arrived by the threshold → ONE
// warn naming target+method+lane. Additive logging only — deliberately NO
// fast-fail (would truncate long prefills, cf. #1706/#1714) and NO new config
// surface (code constant + test seam).
const UPSTREAM_FIRST_BYTE_WARN_MS = 30_000;
let firstByteWarnMs = UPSTREAM_FIRST_BYTE_WARN_MS;
export function _setFirstByteWarnMsForTest(ms?: number): void {
    firstByteWarnMs = ms ?? UPSTREAM_FIRST_BYTE_WARN_MS;
}
// Dedupe once per origin per process (windowSourceLogged pattern) so a
// long-prefill local model logs at most one line, not one per slow request.
// Claimed at FIRE time (not arm time) so a fast request never suppresses a
// later genuine stall on the same origin.
const firstByteWarnedOrigins = new Set<string>();
export function _resetFirstByteWarnedOriginsForTest(): void {
    firstByteWarnedOrigins.clear();
}
/**
 * #3434: arm a one-shot watchdog logging ONE warn if the fetch behind `signal`
 * is still pending after `firstByteWarnMs`. Returns the timer handle (the caller
 * clears it when the fetch settles) or undefined when disarmed (threshold
 * disabled, origin already warned, or signal already aborted).
 */
export function armFirstByteWatchdog(o: {
    url: string;
    method: string;
    lane: string;
    sessionId: string;
    log: (level: string, msg: string) => void;
    signal: AbortSignal;
}): ReturnType<typeof setTimeout> | undefined {
    const threshold = firstByteWarnMs;
    if (!Number.isFinite(threshold) || threshold <= 0) return undefined;
    let origin: string;
    try {
        origin = new URL(o.url).origin;
    } catch {
        origin = o.url;
    }
    if (firstByteWarnedOrigins.has(origin)) return undefined;
    if (o.signal.aborted) return undefined;
    const seconds = Math.round(threshold / 1000);
    const fire = (): void => {
        // First-to-fire claims the origin; concurrent same-origin timers stay silent.
        if (firstByteWarnedOrigins.has(origin)) return;
        firstByteWarnedOrigins.add(origin);
        o.log("warn", `[${o.sessionId}] upstream awaiting first byte ≥${seconds}s: ${o.method} ${maskUrlForLog(o.url)} (lane=${o.lane})`);
    };
    const timer = setTimeout(fire, threshold);
    timer.unref();
    o.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    return timer;
}

// #5795: single source of truth for the local 429/424 hold response — shared by
// the post-ingest gate below and the pre-ingest fast path in handle.ts so the
// two sites cannot drift on status/headers/body shape.
function answerLocalThrottleReject(
    res: http.ServerResponse,
    reject: ThrottleLocalReject,
    protocol: WireProtocol | null | undefined,
    streamErrorShape: "protocol" | "completion" | undefined,
    log: (level: string, msg: string) => void,
    label?: string,
): void {
    log(reject.status === 424 ? "warn" : "debug", `[${label ?? "passthrough"}] [acp-proxy] 429-hold: answered locally with ${reject.status} without egress (#4204)`);
    if (res.headersSent) {
        emitStreamError(res, protocol ?? "openai", reject.message, undefined, streamErrorShape);
        return;
    }
    res.writeHead(reject.status, reject.retryAfterSec !== null
        ? { "content-type": "application/json", "retry-after": String(reject.retryAfterSec) }
        : { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { type: "rate_limit_error", code: reject.code, stage: "forward", message: reject.message, retryable: reject.status === 429, ...(reject.model === undefined ? {} : { scope: "model", model: reject.model }) } }));
}

// #5795: pre-ingest 429-hold fast path. While a hold is active for this
// origin+credential the send will be answered locally anyway — answering
// BEFORE prepare skips the O(history) parse/convert/pin cost of a request that
// will not egress regardless (the held retry storms in the field report cost
// ~6s of ingest per refused turn on multi-MiB histories). Completes #4204's
// contract: zero egress while held → also zero ingest while held.
// Read-only peek: never mints probe tokens or mutates governor state, so the
// real gate in forwardCaptured keeps owning admission/probe accounting. The
// conservative edges are deliberate: sub-threshold bodies keep their exact
// pre-#5795 path (forge/classifier/compact-trigger shapes intercept locally
// during prepare and must not be pre-empted), and lanes whose credential bili
// itself overrides (#2336) key holds under the overridden fingerprint which
// this raw-header peek cannot see — those fall through to the post-ingest gate
// and are refused there exactly as before.
export const EARLY_HOLD_GATE_MIN_BYTES = 1024 * 1024;

export function tryAnswerEarlyHold(o: {
    method?: string;
    upstreamUrl: string;
    credHeaders: Record<string, string>;
    protocol: WireProtocol | null;
    bodyBytes: number;
    /** The request model — or a lazy supplier for it. The supplier form exists
     *  because the only model source that is not a header read is a full-document
     *  body scan: callers that pass a supplier pay that O(body) walk ONLY when
     *  this function actually consults the model (i.e. the body cleared the
     *  threshold and the wire is known). A sub-threshold or unknown-wire request
     *  bails out above and never touches the payload (#5898 review: the eager
     *  scan taxed every proxied POST with a result it could not use). */
    requestModel?: string | (() => string | undefined);
    res: http.ServerResponse;
    streamErrorShape?: "protocol" | "completion";
    log: (level: string, msg: string) => void;
    /** Test seam: mirrors the governor's own explicit-now convention. */
    now?: number;
}): boolean {
    if (o.method === "GET" || o.method === "HEAD") return false;
    if (o.protocol === null || o.bodyBytes < EARLY_HOLD_GATE_MIN_BYTES) return false;
    const requestModel = typeof o.requestModel === "function" ? o.requestModel() : o.requestModel;
    const reject = upstreamThrottlePeekReject(o.upstreamUrl, o.credHeaders, o.now ?? Date.now(), requestModel);
    if (reject === undefined) return false;
    answerLocalThrottleReject(o.res, reject, o.protocol, o.streamErrorShape, o.log, "pre-ingest");
    return true;
}

export function forward(...args: Parameters<typeof forwardCaptured>): Promise<void> {
    return withCacheCapture(args[4]?.session, () => forwardCaptured(...args));
}

async function forwardCaptured(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: ProxyOptions,
    body: Buffer | string,
    prepared: Prepared | null,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    route: ReturnType<typeof resolveUpstream>,
    instanceId: string,
    affinity?: string,
    overflowRefold?: (realWindow: number | undefined) => Promise<{ body: string | Buffer; prepared: Prepared | null } | null>,
    v1Meta?: Record<string, unknown>,
    throttleModelHint?: string,
    onWireBody?: (body?: Buffer | string) => void,
    releaseRequestInput?: () => void,
    continuationRefold?: () => Promise<{ body: string | Buffer; prepared: Prepared | null } | null>,
): Promise<void> {
    // #4861: persistence answers "did the upstream turn finish?", not "is the
    // client socket still open?" — a client that hangs up on the terminal frame
    // (pi's shape) must not lose the finished reply. Partial turns (no terminal)
    // are still never captured.
    const reply = prepared && !prepared.sidePassthrough ? createHandoffReply(prepared.session, () => true, prepared.protocol, prepared.egressPendingHandle) : undefined;
    // #8970: terminal booking hook. Stream pipes that never run the kernel loop
    // (raw passthrough / JSONL strip / reasoning guard / zed / non-SSE reset-after-
    // success / forged responses) have no save()/foldEarly() of their own — the
    // finally below books their deferred req batch when completion.done, and
    // drops it on every error/abort exit (no done, no book). Hooked lanes settle
    // their own pending, so the hook is a no-op there. The try/finally lives in
    // THIS wrapper, not inside the body: TS closure narrowing breaks under try
    // blocks, and the body's closures reference \`prepared\` and must keep it.
    const completion = { done: false };
    try {
        await forwardCapturedInner(req, res, opts, body, prepared, core, config, log, route, instanceId, affinity, overflowRefold, v1Meta, throttleModelHint, onWireBody, releaseRequestInput, reply, completion, continuationRefold);
    } finally {
        try { reply?.finalizeStream(completion.done); } catch (err) {
            loggerLog("error", `[egress] deferred finalize fault: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
}

async function forwardCapturedInner(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: ProxyOptions,
    body: Buffer | string,
    prepared: Prepared | null,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    route: ReturnType<typeof resolveUpstream>,
    instanceId: string,
    affinity?: string,
    overflowRefold?: (realWindow: number | undefined) => Promise<{ body: string | Buffer; prepared: Prepared | null } | null>,
    v1Meta?: Record<string, unknown>,
    throttleModelHint?: string,
    onWireBody?: (body?: Buffer | string) => void,
    releaseRequestInput?: () => void,
    /** #8970: the turn's reply capture (created by the wrapper) + the
     *  stream-completion flag the hook lanes set. */
    reply?: ReturnType<typeof createHandoffReply> | undefined,
    completion: { done: boolean } = { done: false },
    /** #9392: the continuation-rejection self-heal hook (handle.ts) — clears
     *  the persisted wire tail and re-prepares a full CREATE body. */
    continuationRefold?: () => Promise<{ body: string | Buffer; prepared: Prepared | null } | null>,
): Promise<void> {
    const forwardStartedAt = Date.now();
    const hostOwnsTruncationRecovery = req.headers[BILI_HOST_RECOVERY_OWNER_HEADER] === BILI_HOST_RECOVERY_OWNER_OMP;
        // E2: a codex native-compaction request intercepted in prepare() carries a
    // forged success response — serve it without contacting upstream.
    if (prepared?.codexForge) {
        onWireBody?.();        releaseRequestInput?.();        log("info", `[${prepared.session.id}] codex compact served locally (${prepared.codexForge.kind}); upstream not contacted`);
        if (!res.headersSent) res.writeHead(200, { "content-type": prepared.codexForge.contentType });
        res.end(prepared.codexForge.body);
        completion.done = true; // #8970: forged success = res done; book the req
        return;
    }
    // #2740: auto-mode classifier one-shots are answered locally — same
    // zero-egress contract as codexForge; the audit line was written in
    // prepare (this line is the egress-proof for the serve itself).
    if (prepared?.autoModeForge) {
        releaseRequestInput?.();
        log("info", `[${prepared.session.id}] auto-mode classifier served locally (${prepared.autoModeForge.variant}); upstream not contacted`);
        if (!res.headersSent) res.writeHead(200, { "content-type": prepared.autoModeForge.contentType });
        res.end(prepared.autoModeForge.body);
        completion.done = true; // #8970: forged success = res done; book the req
        return;
    }
    // #300: stamp the chain marker ONLY when this instance actually processed
    // the request (prepared !== null). A passthrough forward (prepared === null)
    // must NOT claim processing — otherwise a downstream processing bili would
    // wrongly skip and the user loses compression. When prepared is null any
    // inbound marker (from an upstream bili) is preserved verbatim by
    // buildForwardTarget, so the marker keeps propagating down the chain.
    // #552: optional wire-compat role rewrite at the FINAL forward boundary —
    // the only choke point that sees every emission site (client items,
    // bili's injected compress prompt, instructions hoisting, compress-loop
    // items). Opt-in via compat.roles (global + per-provider); empty map =
    // byte-for-byte passthrough.
    let wireBody: Buffer | string = body;
    // #552 resolved compat map + protocol, shared with the compress-retry
    // loops below (re-sent bodies must carry the same rewrite as the initial
    // forward, or a developer-role 400 would hit mid-stream on retry).
    let compatRoles: CompatRoles | null = null;
    let compatProtocol: "openai" | "responses" | null = null;
    // Kiro: [input index, original role] for items re-voiced by the built-in map
    // (judge-only; the wire keeps the rewritten roles).
    let judgeRoleRestore: Array<[number, string]> = [];
    // #1757 resolved drop list, shared with wireTransform below (re-sent
    // compress-retry bodies must carry the same drops as the initial forward).
    let compatDropPaths: string[] = [];
    const { upstreamUrl: clientUpstreamUrl, headers, proxyUrl, skippedProxy } = buildForwardTarget(req, opts, route, affinity, prepared !== null ? instanceId : undefined);
    // #3129: v1internal egress re-wrap — every outbound model body (initial send,
    // role-ladder retry, overflow refold, compress-loop round 2+) must go back to
    // Antigravity inside the CloudCode envelope it arrived in. String-level for
    // the direct fetch sites; object-level via wireTransform below for loop re-sends.
    const v1Active = v1Meta !== undefined && prepared !== null;
    // #9258: cross-protocol arm — a v1internal CLIENT (agy) whose upstream is a
    // standard Google Generative Language endpoint (route opts in with
    // v1internalEgress:"standard"). The client's response is STILL enveloped
    // (v1Active keeps the framer + unwrap below unchanged), but the egress goes
    // out as standard Google: the body is sent UNWRAPPED (v1Wrap gated off) and
    // the upstream path is rewritten /v1internal:{method} →
    // /v1beta/models/{model}:{method}. Rewriting `upstreamUrl` here — not just at
    // the fetch site — means every egress site INSIDE forwardCapturedInner (initial
    // send, role-ladder/PCK/compress retries, continuation + fake-completion
    // refetch, circuit breaker, logs) consistently addresses the standard endpoint.
    // SCOPE: two egress paths live outside this function and are NOT translated
    // here — background utility passthrough (handle.ts, prepared=null) and
    // runNudgeDecision (server.ts); both fail closed and are pre-existing design.
    // Preflight summaries ARE translated — see the dialect arm on preflightDeps.
    const v1EgressStandard = v1Active && resolveV1EgressDialect(opts.routes, clientUpstreamUrl) === "standard";
    const v1EgressModel = v1Meta !== undefined && typeof v1Meta.model === "string" ? v1Meta.model : undefined;
    const upstreamUrl = v1EgressStandard ? rewriteV1InternalPathToGoogle(clientUpstreamUrl, v1EgressModel) : clientUpstreamUrl;
    const v1Wrap = (b: string | Buffer): string | Buffer => {
        if (!v1Active || v1EgressStandard || typeof b !== "string") return b;
        try {
            return JSON.stringify(wrapV1Internal(JSON.parse(b) as Record<string, unknown>, v1Meta));
        } catch {
            return b;
        }
    };
    // #3280: in v1internal traffic `body` here is ALREADY the standard inner
    // request — handle.ts unwrapped the envelope before prepare*, and prepared.body
    // (the rebuilt inner) is what forward() ships. The retry paths below mutate
    // that inner body directly, so their egress must be re-nested into the
    // CloudCode envelope via v1Wrap.
    // #1884 re-sign arm: the native lane tunneled this request with the
    // signing credential (x-bili-resign markers — stripped in
    // buildForwardTarget, they must never reach the upstream). Every egress
    // body below — initial send, role-ladder retry, overflow refold,
    // compress-loop rounds, degenerate continuation refetch — is re-signed
    // just before it hits the wire, so the rewritten body and the signature
    // always agree. A failed re-sign logs and sends the previous signature:
    // the upstream's 401 stays visible instead of a synthetic bili error.
    const resignCtx = inboundResignCredential(req.headers, opts, upstreamUrl);
    if (resignCtx !== undefined) {
        log("info", `[${prepared?.session.id ?? "passthrough"}] [resign] re-sign arm active (${APIG_RESIGN_SCHEME}) — every egress body is re-signed (#1884)`);
    }
    // #2336 lane credential override: providers[URL].apiKeyEnv/credentialRef
    // replaces the client's credential with the lane's own key. Applied ONCE
    // to the shared `headers` record (every egress below reuses it), and
    // skipped when the re-sign arm is active — the re-signer owns
    // Authorization there. Resolution failures keep the client's headers
    // (warned once per route+reference inside laneCredential).
    if (resignCtx === undefined) {
        const laneCred = laneCredential(opts.routes, upstreamUrl, (message) => log("warn", `[${prepared?.session.id ?? "passthrough"}] ${message}`));
        if (laneCred !== undefined) {
            applyLaneCredential(headers, laneCred, (message) => log("warn", `[${prepared?.session.id ?? "passthrough"}] ${message}`));
            log("debug", `[${prepared?.session.id ?? "passthrough"}] [lane-credential] applied ${laneCred.reference} for ${maskUrlForLog(upstreamUrl)} (#2336)`);
        }
    }
    const applyResign = (hdrs: Record<string, string>, bodyStr: string | Buffer): void => {
        if (resignCtx === undefined || req.method === "GET" || req.method === "HEAD") return;
        try {
            resignApig(hdrs, resignCtx, req.method ?? "POST", upstreamUrl, bodyStr, findRoute(opts.routes, upstreamUrl));
        } catch (err) {
            log("warn", `[${prepared?.session.id ?? "passthrough"}] [resign] re-sign failed; sending the previous signature: ${String(err)}`);
        }
    };
    // #6003 phase 2: user-registerable egress body-rewrite pipeline. Runs AFTER
    // session processing (shed above) and BEFORE the re-sign, so the signature
    // always covers the final shipped bytes (the #1884 invariant). Unconfigured
    // (absent/empty) → runEgress returns its input untouched (zero regression),
    // so every call site below is a no-op unless a plugin is registered.
    const egressEntries = opts.egressTransforms;
    // Invariant context fields for the user egress-transform pipeline (#6003
    // phase 2). `headers` is passed per call site rather than captured here
    // because the compress-loop lane re-signs against its OWN header copy
    // (reqHeaders / buildForwardHeaders), not the base forward-target headers —
    // a plugin-set header must land on the exact object the signature will
    // cover, or the shipped bytes and the signed bytes diverge.
    const egressBaseFields =
        egressEntries && egressEntries.length > 0
            ? {
                sessionId: prepared?.session.id,
                upstreamUrl,
                method: req.method ?? "GET",
                url: upstreamUrl,
                protocol: prepared?.protocol ?? "",
                model: prepared?.model,
            }
            : undefined;
    const runEgress = async (
        body: string | Buffer,
        stage: EgressTransformBase["stage"],
        headers: Record<string, string>,
    ): Promise<string | Buffer> => {
        if (!egressBaseFields || !egressEntries || egressEntries.length === 0) return body;
        return await applyEgressTransforms(body, { ...egressBaseFields, headers, stage }, egressEntries, log);
    };
    // Single egress chokepoint for every recovery re-send (#6003 groundwork): the
    // re-sign (#1884) then v1internal re-wrap (#3129) each retry rung used to
    // re-inline now lives here once. The egress pipeline (runEgress above) hooks in
    // before the re-sign so the signature always covers the shipped bytes.
    const finalizeEgress = async (variant: string | Buffer): Promise<string | Buffer> => {
        const transformed = await runEgress(variant, "retry", headers);
        applyResign(headers, transformed);
        return v1Wrap(transformed);
    };
    // #1093 output-side compression: resolve through the standard three-level
    // compress cascade (global → provider); default off = byte-for-byte passthrough.
    // The kernel decides (turn kind / verbosity / lower-effort); bili only lands it.
    // Resolved at provider granularity — verbosity/effort routing isn't model-specific
    // and extracting a model across all four wires here is disproportionate.
    const steerRaw = resolveCompress(opts.routes, upstreamUrl, undefined, opts.compress).outputSteering;
    const steerResolved = steerRaw !== undefined ? resolveOutputSteeringConfig(steerRaw) : null;
    const steerCfg = steerResolved?.config ?? null;
    for (const w of steerResolved?.warnings ?? []) log("warn", `[${prepared?.session.id ?? "passthrough"}] [output-steering] ${w}`);
    let steerProtocol: WireProtocol | null = null;
    // #564/#2627 final-wire provenance: the transformed object graph the bytes
    // are (re)serialized from, and this turn's manifest re-anchored onto it.
    // Everything below mutates ONE graph in place, so a marker carrier keeps its
    // object identity across compat roles / steering / drops / the checkpoint —
    // that identity is the only thing the manifest may re-index by.
    let wireObj: Record<string, unknown> | null = null;
    let separatorManifest = prepared?.separatorManifest;
    // #564/#2627: IMPORTANT distinction. `separatorManifest === undefined` means
    // "no producer claims were ever minted" (or they were proven dead) — the judge
    // must still judge separators normally. This flag records a DIFFERENT state:
    // a producer DID mint claims, then an opaque host rewrite invalidated the
    // proof, so ownership of this send's separators is UNKNOWN. The judge then
    // skips only its separator-ownership checks (I1/I2 for separators) for this
    // send — it grants no exemption and every other integrity check still runs.
    let separatorOwnershipUnknown = false;
    // Opaque host rewrite: the producer DID mint claims, their proof is gone, and
    // the bytes still contain separators we can no longer attribute. Dropping the
    // manifest alone would tell the judge "no producer claims exist" and it would
    // then report a genuine host separator as a client insertion; the flag keeps
    // the distinction alive through to the judge.
    const invalidateSeparatorOwnership = (): void => {
        if (separatorManifest !== undefined) {
            separatorOwnershipUnknown = true;
            separatorManifest = undefined;
        }
    };
    // The graph is parsed lazily, only when a step needs object access, and it is
    // serialized lazily too: an unchanged fast path keeps the original string.
    const wireGraph = (): Record<string, unknown> | null => {
        if (wireObj !== null) return wireObj;
        // Seed from prepare's own parsed graph whenever the bytes still match what
        // it serialized: that object IS the graph the manifest's carriers live in
        // (collectSeparatorManifest walked it), so identity survives. A fresh
        // JSON.parse would mint new objects and no claim could ever re-anchor.
        let parsed: unknown = null;
        // Seed from prepare's OWN parsed graph only when the bytes are the ones it
        // serialized AND the manifest still proves each carrier sits at its claimed
        // index — identity without that proof would re-anchor a claim the producer
        // never actually made.
        const seedable = separatorManifest !== undefined
            && typeof wireBody === "string"
            && wireBody === prepared?.body
            && separatorManifestAnchored(
                separatorManifest,
                (prepared?.parsedBody as { input?: unknown } | undefined)?.input as readonly unknown[] | undefined,
                wireBody,
            );
        if (typeof wireBody === "string") {
            if (seedable) {
                parsed = prepared?.parsedBody;
            } else {
                try { parsed = JSON.parse(wireBody); } catch { parsed = null; }
            }
        }
        wireObj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
        // A body that no longer matches the prepared bytes (or an unparseable one,
        // or a manifest whose anchor proof failed) cannot carry proven lineage
        // forward — ownership becomes UNKNOWN, not "nobody owns this", so the judge
        // stops asserting separator findings.
        if (!seedable) invalidateSeparatorOwnership();
        return wireObj;
    };
    // Publish an in-place mutation of `wireGraph()` as the new body: exactly one
    // serialization per rewrite, and the manifest is re-anchored against THAT
    // string so the judge's byte-equality binding stays honest.
    const commitGraph = (): void => {
        if (wireObj === null) return;
        const serialized = JSON.stringify(wireObj);
        wireBody = serialized;
        if (separatorManifest !== undefined) {
            const input = wireObj.input;
            if (!Array.isArray(input)) {
                // The container the carriers lived in is gone entirely — we cannot
                // say whether they were deleted deliberately or the graph was
                // replaced under us, so ownership is UNKNOWN.
                invalidateSeparatorOwnership();
                return;
            }
            separatorManifest = reanchorSeparatorManifest(separatorManifest, input, serialized);
        }
    };
    if (typeof body === "string") {
        // upstreamUrl (the real destination) — not route?.rewrittenUrl, which
        // is undefined for zero-config requests and would skip provider compat.
        const configured = resolveCompatRoles(opts.routes, upstreamUrl, opts.compat?.roles);
        // #552 learn-on-failure: roles this session learned from a role-
        // rejection 400 overlay the configured map (empirical wins per key),
        // so later requests skip the 400 round-trip. Session-scoped only —
        // config stays user-owned.
        const learned = (prepared?.session.metadata.learnedCompatRoles as CompatRoles | undefined) ?? {};
        // Kiro CLI: its gateway takes only user/assistant items, so bili's
        // injected developer prompt would 400 at input[0]. Built-in, lowest
        // precedence — configured and learned roles still win per key.
        const builtin = builtinCompatRoles(req.headers, upstreamUrl);
        const roles = { ...builtin, ...configured, ...learned };
        const protocol = prepared?.protocol ?? route?.explicitProtocol ?? resolveDeclaredProtocol(opts.routes, upstreamUrl) ?? inferWireProtocol(req.url ?? "");
        // compatProtocol is armed even with zero roles: the learn-on-failure
        // retry below needs it, and roles may be learned mid-request.
        if (protocol === "openai" || protocol === "responses") {
            compatProtocol = protocol;
            if (Object.keys(roles).length > 0) {
                compatRoles = roles;
                // #564/#2627: when a separator manifest rides this turn, the role
                // rewrite MUST land on the carriers' own object graph — the string
                // wrapper re-serializes from an independent parse, which invalidates
                // the claim binding with no way to re-prove it. Rewrite in place
                // (identity-preserving) and re-anchor; anything opaque fails closed.
                const graph = separatorManifest !== undefined && protocol === "responses" ? wireGraph() : null;
                if (graph !== null) {
                    const rewritten = applyCompatRolesJson(graph, protocol, roles);
                    if (rewritten > 0) {
                        commitGraph();
                        log("info", `[${prepared?.session.id ?? "passthrough"}] [compat] rewrote ${rewritten} message role(s) per compat.roles (${Object.entries(roles).map(([f, t]) => `${f}→${t}`).join(",")})`);
                        // Kiro: remember which items the BUILT-IN map re-voiced, so the
                        // invariant judge can see bili's own injected prompt as what it is
                        // (a developer item) instead of an unexplained user insertion.
                        if (Object.keys(builtin).length > 0) judgeRoleRestore = builtinRoleRestorePoints(body, protocol, builtin, roles);
                    }
                } else {
                    const applied = applyCompatRoles(body, protocol, roles);
                    if (applied.rewritten > 0) {
                        wireBody = applied.body;
                        log("info", `[${prepared?.session.id ?? "passthrough"}] [compat] rewrote ${applied.rewritten} message role(s) per compat.roles (${Object.entries(roles).map(([f, t]) => `${f}→${t}`).join(",")})`);
                        // Kiro: remember which items the BUILT-IN map re-voiced, so the
                        // invariant judge can see bili's own injected prompt as what it is
                        // (a developer item) instead of an unexplained user insertion.
                        if (Object.keys(builtin).length > 0) judgeRoleRestore = builtinRoleRestorePoints(body, protocol, builtin, roles);
                    }
                    // Unchanged bytes keep the prepare-time binding honest; a rewrite
                    // here came from an independent parse, so no carrier lineage can
                    // be proven against it — ownership is UNKNOWN from here on.
                    if (applied.rewritten > 0) invalidateSeparatorOwnership();
                }
            }
        }
        // #1093 land output-side compression AFTER every other body mutation (compat
        // above) so the turn classifier sees the final message list. All wires, not
        // just the compat pair; idempotent, byte-identical when nothing changes.
        steerProtocol = protocol;
        if (steerCfg && steerCfg.enabled && typeof wireBody === "string") {
            // #564/#2627: same object-graph rule as the role rewrite above — when a
            // manifest rides this turn, the steering must land on the carriers' own
            // graph so the claims can be re-anchored instead of dropped.
            const graph = separatorManifest !== undefined ? wireGraph() : null;
            if (graph !== null) {
                const labels = applyOutputSteeringJson(graph, protocol, steerCfg);
                if (labels.length > 0) {
                    commitGraph();
                    log("info", `[${prepared?.session.id ?? "passthrough"}] [output-steering] applied (${labels.join(", ")})`);
                }
            } else {
                const applied = applyOutputSteering(wireBody, protocol, steerCfg);
                if (applied.changed) {
                    wireBody = applied.body;
                    invalidateSeparatorOwnership();
                    log("info", `[${prepared?.session.id ?? "passthrough"}] [output-steering] applied (${applied.labels.join(", ")})`);
                }
            }
        }
        // #1757: compat.dropFields — AFTER every other body mutation (roles,
        // output steering) so the final shape carries the drops, BEFORE the
        // #1421 outbound stamp whose digest must cover the exact forwarded
        // bytes. Protocol-neutral (any JSON-object body), unlike the role
        // rewrite above which is openai/responses-only.
        compatDropPaths = resolveCompatDropFields(opts.routes, upstreamUrl, opts.compat?.dropFields);
        if (compatDropPaths.length > 0 && typeof wireBody === "string") {
            // #564/#2627: drops run on the SAME graph as every other transform, so
            // identity decides — not the drop path's shape. A drop that deletes or
            // rewrites a carrier simply removes it from the identity Map (or fails
            // isSeparatorCarrier), while carriers it never touches keep their object
            // identity and re-anchor. No path pattern is pre-judged.
            const graph = separatorManifest !== undefined ? wireGraph() : null;
            if (graph !== null) {
                const dropped = dropCompatFieldsJson(graph, compatDropPaths);
                if (dropped > 0) {
                    commitGraph();
                    log("info", `[${prepared?.session.id ?? "passthrough"}] [compat] dropped ${dropped} field(s) per compat.dropFields (${compatDropPaths.join(", ")}) (#1757)`);
                }
            } else {
                const applied = applyCompatDropFields(wireBody, compatDropPaths);
                if (applied.dropped > 0) {
                    wireBody = applied.body;
                    invalidateSeparatorOwnership();
                    log("info", `[${prepared?.session.id ?? "passthrough"}] [compat] dropped ${applied.dropped} field(s) per compat.dropFields (${compatDropPaths.join(", ")}) (#1757)`);
                }
            }
        }
    }
    // #1295: restore the CLI envelope at the final forward boundary — AFTER
    // every flat-body mutation above (compat roles, output steering) so the
    // client's provider plugin receives its exact native shape.
    if (prepared?.commandcode && typeof wireBody === "string") {
        try {
            wireBody = JSON.stringify(rewrapCommandcodeBody(JSON.parse(wireBody) as Record<string, unknown>, prepared.commandcode.meta));
        } catch { /* malformed flat body — pass through unchanged */ }
    }
    // zed cloud wire: same final-boundary rewrap for the /completions envelope.
    if (prepared?.zed && typeof wireBody === "string") {
        try {
            wireBody = JSON.stringify(rewrapZedEnvelope(JSON.parse(wireBody) as Record<string, unknown>, prepared.zed.meta));
        } catch { /* malformed inner body — pass through unchanged */ }
    }
    // #1421/#1683: outbound chain checkpoint — when egress stamping is enabled
    // (chainEgressStamp, DEFAULT OFF), every request THIS instance actually
    // processed leaves with a request-level stamp, so a downstream bili applies
    // first-processor-wins even when x-bili-hop was stripped in transit. The
    // carrier is model-visible (insertCheckpointCarrier), which is why this is
    // opt-in: models read it as phantom user input and burn tokens on it. Lands
    // AFTER compat roles + output steering: the digest must cover the exact
    // bytes forwarded. Best-effort — a stamp failure never breaks the forward.
    // Passthrough/side/forge/classifier forwards carry no stamp: only a real
    // kernel pass (processedMessages non-empty — side/classifier Prepareds are
    // empty) claims processing, per the first-processor-wins contract. Inbound
    // recognition + hop passthrough are unaffected by this switch.
    if (prepared && !prepared.sidePassthrough && prepared.processedMessages.length > 0 && typeof wireBody === "string" && opts.chainEgressStamp === true) {
        try {
            // #564/#2627: stamp the SAME graph the manifest's carriers live in when
            // one is riding this turn — `insertCheckpointCarrier` allocates a new
            // input array but copies every other item by reference, so the carriers
            // survive and are re-indexed at their shifted positions. The digest is
            // computed over the graph, whose only difference from the parse is the
            // dropped `undefined`-valued keys a raw parse would render back as null.
            // When a manifest is riding this turn but the trusted graph is gone,
            // the carriers' lineage is unprovable: stamp the plain parse for the
            // upstream's sake, but record ownership as UNKNOWN rather than
            // republishing bytes whose separator claims silently vanished.
            const graphSeed = separatorManifest !== undefined ? wireGraph() : undefined;
            const target: unknown = separatorManifest !== undefined
                ? (graphSeed ?? JSON.parse(wireBody))
                : (wireObj ?? JSON.parse(wireBody));
            const stamped = stampOutbound(target, prepared.protocol, instanceId, Date.now(), prepared.model ?? prepared.google?.model);
            if (stamped !== null) {
                // Whatever graph `target` was, the stamp's result replaces it: keep
                // the identity (and re-anchor) only when `target` IS the graph this
                // turn's carriers live in, otherwise publish plain bytes.
                const targetWasGraph = target === wireObj && wireObj !== null;
                const nextObj = stamped && typeof stamped === "object" && !Array.isArray(stamped) ? (stamped as Record<string, unknown>) : null;
                if (targetWasGraph && nextObj !== null) {
                    wireObj = nextObj;
                    commitGraph();
                } else {
                    wireBody = JSON.stringify(stamped);
                    wireObj = null;
                    invalidateSeparatorOwnership();
                }
                log("debug", `[${prepared.session.id}] [stamp] outbound ${prepared.protocol} request carries checkpoint carrier`);
            }
        } catch (err) {
            log("debug", `[${prepared.session.id}] [chain] outbound stamping failed (${String(err)}); forwarding unstamped`);
            invalidateSeparatorOwnership();
        }
    }
    if (res.destroyed || res.writableEnded) return;
    // #552: wire transform shared by ALL re-send paths (compress-retry loops
    // below) so re-sent bodies carry the same rewrite as the initial forward —
    // otherwise a developer-role 400 would hit mid-stream on the first retry.
    // Reads compatRoles at CALL time: a role learned mid-request (retry below)
    // applies to later re-sends within the same request.
    // #1295: commandcode re-sends must carry the envelope too — a compress-loop
    // retry that dropped it would present flat OpenAI where the client's wire
    // expects the CLI envelope.
    const ccMetaForResend = prepared?.commandcode?.meta;
    const zedMetaForResend = prepared?.zed?.meta;
    const wireTransform = compatProtocol || (steerCfg !== null && steerCfg.enabled) || compatDropPaths.length > 0 || v1Active || ccMetaForResend !== undefined || zedMetaForResend !== undefined
        ? (b: Record<string, unknown>): Record<string, unknown> => {
            let out = b;
            if (compatProtocol && compatRoles) applyCompatRolesJson(out, compatProtocol, compatRoles);
            if (steerCfg && steerCfg.enabled && steerProtocol) applyOutputSteeringJson(out, steerProtocol, steerCfg);
            if (compatDropPaths.length > 0) dropCompatFieldsJson(out, compatDropPaths);
            // #3129: re-nest the rebuilt inner request into the CloudCode envelope.
            // #9258: skipped when egressing as standard Google (body ships unwrapped).
            out = (v1Active && !v1EgressStandard) ? wrapV1Internal(out, v1Meta) : out;
            if (ccMetaForResend !== undefined) out = rewrapCommandcodeBody(out, ccMetaForResend);
            if (zedMetaForResend !== undefined) out = rewrapZedEnvelope(out, zedMetaForResend);
            return out;
        }
        : undefined;
    // Show the final proxied URL (where the request actually lands) as the
    // primary signal. The provider label is appended only for named routes —
    // zero-config requests have a single routing mode now, so the final
    // proxied URL is the only useful signal in the log.
    log("info", currentFetchTransport()
        ? `forward WS → ${maskUrlForLog(upstreamUrl.replace(/^http/, "ws"))}`
        : `forward ${req.method} → ${maskUrlForLog(upstreamUrl)}`);
    if (opts.debug && prepared) {
        const sid = prepared.session.id;
        const hdrKeys = Object.keys(req.headers);
        log("info", `[${sid}] client headers: ${hdrKeys.join(",")}`);
        for (const k of ["authorization", "x-api-key", "x-session-id", "x-session-affinity", "x-acp-session", "x-opencode-session", "prompt-cache-key", "anthropic-beta"]) {
            const v = req.headers[k] ?? req.headers[k.toLowerCase()];
            if (v) {
                const s = Array.isArray(v) ? v.join(",") : String(v);
                // Mask all but a short prefix so the header NAME is visible
                // (so we know the key is sent and roughly how) without leaking
                // the credential into the log.
                const masked = CREDENTIAL_HEADER_RE.test(k) ? safePrefix(s, 8) + "..." + safeSuffix(s, 4) + ` (${s.length} chars)` : safePrefix(s, 60);
                log("info", `[${sid}] client hdr ${k}=${masked}`);
            }
        }
    }
    // #2421: passthrough/side lanes forward Buffer bodies — normalize once so
    // they get the same dumps/ structured view as the string lane; non-JSON
    // payloads still fall out of the parse below (unchanged behavior).
    if (opts.debug || bodyDumpEnabled()) {
        const wireText = typeof wireBody === "string" ? wireBody : wireBody.toString("utf8");
        try {
            const parsed = JSON.parse(wireText);
            if (opts.debug) {
                const toolNames = (parsed.tools ?? []).map((t: Record<string, unknown>) => {
                    const fn = t.function as { name?: string } | undefined;
                    // chat completions nests under `function`; Responses API is flat.
                    return fn?.name ?? (t.name as string | undefined) ?? "?";
                });
                log("info", `[debug] tools=[${toolNames.join(",")}] msgs=${parsed.messages?.length ?? 0} stream=${parsed.stream ?? false} system_len=${JSON.stringify(parsed.messages?.find((m: Record<string, string>) => m.role === "system")?.content ?? "").length}`);
            }
            if (bodyDumpEnabled() && knobDumpReqAllowed()) {
                const dumpDir = dumpsDir();
                try { fs.mkdirSync(dumpDir, { recursive: true }); } catch { /* best-effort */ }
                const sid = prepared?.session.id ?? "unknown";
                const out = path.join(dumpDir, `req-${Date.now()}-${safeSessionId(sid)}.json`);
                try {
                    const pretty = JSON.stringify(JSON.parse(wireText), null, 2);
                    fs.writeFileSync(out, `${DUMP_PLAINTEXT_BANNER}\n${pretty}`);
                } catch {
                    fs.writeFileSync(out, `${DUMP_PLAINTEXT_BANNER}\n${wireText}`);
                }
                log("info", `[debug] forwarded body written to ${out}`);
                gcDumpDirIfConfigured(dumpDir);
            }
        } catch { /* best-effort */ }
    }
    if (opts.debug) {
        const hdrLog: Record<string, string> = {};
        for (const [hk, hv] of Object.entries(headers)) {
            if (typeof hv === "string") {
                const masked = maskHeaderForLog(hk, hv);
                hdrLog[hk] = masked.length > 200 ? masked.slice(0, 200) + "..." : masked;
            }
        }
        log("info", `[${prepared?.session.id ?? "unknown"}] → upstream headers: ${JSON.stringify(hdrLog)}`);
    }
    // Raw HTTP capture: dump the COMPLETE exchange (request method/URL/all
    // headers/exact body bytes; response status+headers) so two consecutive
    // requests can be byte-diffed to locate a cache-breaker that the JSON body
    // dump (which re-formats and omits headers) may hide. Enabled with
    // ACP_DUMP_BODY=1 (credential header values + non-public hosts masked;
    // #4482: body is plaintext by design — the leading banner warns).
    const rawBase =
        bodyDumpEnabled()
            ? (() => {
                  try {
                      const rawDir = knobRawDumpDir();
                      fs.mkdirSync(rawDir, { recursive: true });
                      return path.join(rawDir, `${Date.now()}-${safeSessionId(prepared?.session.id)}`);
                  } catch {
                      return "";
                  }
              })()
            : "";
    if (rawBase) {
        try {
            const hdrText = Object.entries(maskHeadersForLog(headers))
                .map(([k, v]) => `${k}: ${v}`)
                .join("\n");
            const bodyText =
                req.method === "GET" || req.method === "HEAD"
                    ? ""
                    : typeof wireBody === "string"
                      ? wireBody
                      : Buffer.from(wireBody).toString("utf8");
            const reqPath = `${rawBase}-REQ.txt`;
            fs.writeFileSync(reqPath, `${DUMP_PLAINTEXT_BANNER}\n${req.method ?? "POST"} ${maskUrlForLog(upstreamUrl)}\n${hdrText}\n\n${bodyText}`);
            log("info", `[debug] RAW request dump: ${reqPath}`);
            gcDumpDirIfConfigured(path.dirname(rawBase));
        } catch (err) { logDumpFailure("REQ dump", err); }
    }
    // egress_debug (wire evidence table, 2026-11-29 owner ruling): ONE row per
    // forwarded request — inc_headers = client→bili as received, out_headers
    // = bili→upstream actually forwarded (the `headers` about to be sent),
    // resp_headers + status filled in when the upstream reply arrives. `ids`
    // is a SEPARATE plane: body biliMsgIds (MSG_IDS_BODY_FIELD) is a BODY
    // field (count only — it is stripped before forwarding), x-bili-pf-tail-ids
    // / x-bili-branch-
    // ids are HEADERS. Never folded into the header
    // JSON. Evidence table: never pruned, and this must NEVER break the
    // request path.
    let egDebugRowId = 0;
    try {
        const store = getStore();
        if (store) {
            const sid = prepared?.session?.id ?? "";
            const incHdrs = maskHeadersForLog(req.headers as Record<string, string>);
            const outHdrs = maskHeadersForLog(headers);
            const idsObj: Record<string, unknown> = {};
            // Body msgid channel (`biliMsgIds`, MSG_IDS_BODY_FIELD): the field
            // is stripped from the outbound body during prepare (never
            // forwarded upstream), so it can NEVER be regexed out of the wire
            // — handle.ts hands the inbound count over via
            // Prepared.inboundBodyMsgIdsCount (the client's original value,
            // before any header/harvest stamping). A header-only client leaves
            // it undefined and is observed on its header channel instead.
            // (#8100: the old regex sampled the HEADER name `x-bili-msg-ids`
            // as if it were a body field and could never match — the body
            // field is `biliMsgIds`.)
            if (prepared?.inboundBodyMsgIdsCount !== undefined) idsObj["body.biliMsgIds"] = prepared.inboundBodyMsgIdsCount;
            const tail = req.headers["x-bili-pf-tail-ids"];
            if (typeof tail === "string" && tail.length > 0) idsObj["hdr.x-bili-pf-tail-ids"] = decodeURIComponent(tail);
            const branch = req.headers["x-bili-branch-ids"];
            if (typeof branch === "string" && branch.length > 0) idsObj["hdr.x-bili-branch-ids"] = branch;
            // The matching ack (x-bili-ack, bili→client) is built at prepare
            // time and rides responseExtraHeaders — the upstream reply never
            // carries it, so it is recorded here too (it is the fence the
            // client's next append anchors to).
            const ack = prepared?.responseExtraHeaders?.["x-bili-ack"];
            if (typeof ack === "string" && ack.length > 0) idsObj["resp.x-bili-ack"] = ack;
            egDebugRowId = store.egressOpLogStore()?.egDebugInsert({
                sessionId: sid,
                ts: Date.now(),
                url: upstreamUrl,
                incHeaders: JSON.stringify(incHdrs),
                outHeaders: JSON.stringify(outHdrs),
                ids: JSON.stringify(idsObj),
            }) ?? 0;
        }
    } catch { /* evidence table — never throw into the request path */ }
    const dispatcher = proxyDispatcher(proxyUrl);
    // #7693: the auto image-shed byte-budget backstop was removed — the proxy no
    // longer trims images from the outbound copy. An oversized frame reaches the
    // upstream as-is and a size rejection answers with the size diagnosis (the
    // close-1009 path below); trimming images is the user's job, not the proxy's.
    let outboundCopyRewritten = false;
    // #1884: sign the FINAL wire body right before the send — everything
    // upstream of this point (prepare* injection, compat, steering) already
    // mutated it, so any inbound signature is stale here.
    if (req.method !== "GET" && req.method !== "HEAD") {
        // #816 family: a lone surrogate in a string wire body (rebuilt from
        // persisted compression state, model-authored text) serializes as an
        // unpaired \uXXXX escape and strict upstreams reject the WHOLE body
        // (non-retryable 400) — scrub before signing so the signature covers
        // the bytes actually sent. Buffer bodies are raw passthrough bytes
        // and are forwarded byte-faithfully, untouched.
        if (typeof wireBody === "string") {
            const scrubbed = scrubLoneSurrogatesOnWire(wireBody);
            // #564/#2627: the scrub rewrites escape sequences inside string leaves,
            // including separator text — the manifest's byte binding dies with it.
            if (scrubbed !== wireBody) invalidateSeparatorOwnership();
            wireBody = scrubbed;
        }
        // #6003 phase 2: run the user egress-transform pipeline on the final
        // session-processed body, BEFORE the re-sign so the signature covers the
        // shipped bytes. A plugin that rewrites the body makes it opaque to both
        // provenance (#564/#2627) and the image-fact parser, so mark the copy
        // rewritten (raw-count fallback) and invalidate the byte-bound manifest.
        if (egressBaseFields) {
            const beforeEgress = wireBody;
            wireBody = await runEgress(wireBody, "initial", headers);
            if (wireBody !== beforeEgress) {
                outboundCopyRewritten = true;
                invalidateSeparatorOwnership();
            }
        }
        applyResign(headers, wireBody);
    }
    // #7587: make telemetry-bloat visible at the point where the final bytes
    // are known. Parsing every request would be wasteful, so this runs only
    // for debug sessions or oversized bodies — exactly the cases where the
    // breakdown pays for itself.
    const wireBytes = typeof wireBody === "string" ? Buffer.byteLength(wireBody) : wireBody.byteLength;
    if (opts.debug || wireBytes >= 1024 * 1024) {
        try {
            const wireText = typeof wireBody === "string" ? wireBody : wireBody.toString("utf8");
            const sizes = formatForwardFieldSizes(JSON.parse(wireText));
            if (sizes) log("info", `[${prepared?.session.id ?? "passthrough"}] [forward] field sizes: ${sizes}`);
        } catch { /* non-JSON bodies keep the existing behavior */ }
    }
    try {
        checkOutboundBody(wireBody);
    } catch (err) {
        if (!(err instanceof OutboundBodyTooLargeError)) throw err;
        log("warn", `413: ${err.message}`);
        if (res.headersSent) emitStreamError(res, prepared?.protocol ?? "openai", err.message, undefined, opts.streamErrorShape);
        else {
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { type: "request_too_large", stage: "forward", message: err.message } }));
        }
        return;
    }
    // #4079 egress window fuse — the byte budget above is pure bytes (5GiB) and
    // preflight's doom math only runs inside its two escape hatches (#2313
    // estimate-only probe / #3146 fresh-session forward-once); every other
    // path (trigger never fired, the judged estimate said "fits", a wire-dialect
    // reconcile re-anchored nothing and re-sent verbatim, the plugin lane has
    // no preflight) reached this socket with ZERO window comparison. #4068: a
    // 6,165,048-token body hit a 1,048,580 window upstream; #3872: a 5.35×
    // re-send after a mid-session wire switch. Same bars as preflight's doom
    // probe (#2490), same caliber (core text bytes, media excluded — image
    // tokens are a separate learned channel): only bodies NO tokenizer at the
    // densest observed density (~7.5 B/token, #2122) can fit are blocked, so a
    // dense-but-fitting payload is never false-positived (#3617 both-ways).
    // No LocalRefusalRecord here: the doomed body itself re-trips this fuse on
    // every retry, so a record would only outlive the turn and lock the route
    // the way #3974 suffered.
    // #4205: the window below is the UNRESERVED wall (effectiveContextLimit
    // records N) — the bar sizes against the actual upstream limit; bodies
    // between the reserved band and the wall ride forward→400→refold rescue
    // instead of an instant 413 (slightly looser than the pre-#4205 R-sized bar).
    if (prepared && !prepared.sidePassthrough && req.method !== "GET" && req.method !== "HEAD") {
        const declaredWindow = typeof prepared.session.metadata.effectiveContextLimit === "number" && prepared.session.metadata.effectiveContextLimit > 0
            ? prepared.session.metadata.effectiveContextLimit
            : 0;
        // #4079: the declared window can be wrong SMALL (stale config, registry
        // miss, #3993-style catalog fallback) — never size the catastrophic bar
        // below the largest common window, or the fuse false-blocks bodies the
        // real upstream accepts.
        const fuseWindow = Math.max(declaredWindow, MIN_ASSUMED_WINDOW_TOKENS);
        if (declaredWindow > 0) {
            const fuseMsgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
            // #5000/#4543: the byte floor below prices only m.text — a body whose
            // mass sits in tools[] / tool arguments / the system prompt clears it
            // (incident #5000: a 55.2 MiB wire body whose core text cleared the
            // floor; #4543: a 4.1 MiB CJK body measuring ~1.12M tokens that the
            // 7.5 B/tok floor cannot see below ~8.4 MB). Price the ACTUAL
            // outbound body first with the #554 side-request meter (every string
            // field, CJK-aware) and judge it against the SAME floored bar the
            // byte floor uses (fuseWindow): the fuse's #4079 contract is
            // "never block what a largest-common-window upstream might accept",
            // and that contract binds a measurement just as much as a density
            // guess — a wrong-small declaration must not false-block a body a
            // 1M window would take. #4543 still lands: its declared 1,048,580
            // window sits ABOVE the 1M floor, so floored or not the 1.12M-token
            // body exceeds it. The byte floor stays as the fallback for
            // unparseable bodies. No refusal record either way (#3974).
            // #5000 item 2: the COUNT dimension — no window, tokenizer, or byte
            // floor sees the messages[] array length (the 26,903-message #5000
            // session cleared every size gate and died at the upstream). Same
            // per-upstream opt-in as preflight (BILI_MAX_MESSAGES); the fuse is
            // the last line for the no-model lane where preflight never ran.
            const fuseMaxMessages = limitsMaxMessages();
            if (fuseMaxMessages > 0 && fuseMsgs.length > fuseMaxMessages) {
                const countMessage = `message count ${fuseMsgs.length.toLocaleString("en-US")} exceeds the upstream wire limit ${fuseMaxMessages.toLocaleString("en-US")} (COUNT dimension — a hard upstream constraint on the messages[] array that no byte/token estimate expresses, #5000); the send was stopped at the egress fuse instead of being forwarded. Reduce the session history — restart the session or rewind to an earlier point — and retry.`;
                log("warn", `413: [${prepared.session.id}] egress window fuse count gate: ${countMessage}`);
                if (res.headersSent) emitStreamError(res, prepared.protocol, countMessage, undefined, opts.streamErrorShape);
                else {
                    res.writeHead(413, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: { type: "request_too_large", code: "egress_window_fuse", stage: "forward", message: countMessage, retryable: false } }));
                }
                return;
            }
            const fuseMeasured = measuredOutbound(prepared);
            const fuseRawTokens = fuseMeasured?.tokens;
            if (fuseMeasured !== undefined && fuseRawTokens !== undefined && fuseRawTokens > fuseWindow) {
                // #7537 (owner ruling 2026-11-22): no estimate-based refusal —
                // the bar here is a local window value that is often wrong-
                // small. Log the measurement as evidence and forward; the
                // upstream answers with its own real numbers (annotated in
                // the upstream size-error branch below, same issue).
                log("warn", `[${prepared.session.id}] egress window fuse profile: outbound body measures ~${fuseRawTokens.toLocaleString("en-US")} tokens (${measuredBreakdownClause(fuseMeasured.breakdown)}; the #554 meter) vs the effective model window ${declaredWindow.toLocaleString("en-US")} (model=${prepared.model ?? "unknown"}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative`);
                log("info", `[${prepared.session.id}] egress window fuse profile (duplication): ${describeCoreTextDuplication(fuseMsgs)}`);
            }
            const fuseBytes = estimateCoreMessagesUpperBytes(fuseMsgs);
            if (fuseBytes > Math.max(DOOMED_PROBE_ABSOLUTE_BYTES, fuseWindow * DOOMED_PROBE_BYTES_PER_TOKEN)) {
                // #7537: byte-math profile over the local window bar — log and
                // forward, same ruling as above.
                log("warn", `[${prepared.session.id}] egress window fuse profile: outbound core text alone is ~${fuseBytes} bytes (≥ ~${Math.ceil(fuseBytes / DOOMED_PROBE_BYTES_PER_TOKEN)} tok at the densest observed density, #2122) vs the effective model window ${declaredWindow} (model=${prepared.model ?? "unknown"}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative`);
            }
        }
    }
    // [#5998] strict thinking-signature posture (learned per session by the
    // probe below): this upstream rejects signature-less thinking blocks, so
    // drop them before send instead of paying a 400 every turn. The body is
    // otherwise untouched — signed blocks pass through byte-exact (KDD#10).
    if (
        prepared &&
        !prepared.sidePassthrough &&
        prepared.protocol === "anthropic" &&
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        typeof wireBody === "string" &&
        thinkingPostureIsStrict(prepared.session)
    ) {
        const dropped = stripUnsignedThinkingFromWire(wireBody);
        if (dropped.removed > 0) {
            wireBody = dropped.body;
            log("debug", `[${prepared.session.id}] [thinking-posture] dropped ${dropped.removed} signature-less thinking block(s) before send (strict upstream learned for this session, #5998)`);
        }
    }
    const requestBody = req.method === "GET" || req.method === "HEAD" ? undefined : v1Wrap(wireBody);
    const init: Omit<RequestInit, "dispatcher"> & { dispatcher?: object } = {
        method: req.method ?? "GET",
        headers,
        body: requestBody,
    };
    onWireBody?.(requestBody);
    if (dispatcher) init.dispatcher = dispatcher;
    // #1843 L1: capture this round's image facts at the SEND chokepoint so the
    // turn's usage settle pairs with the bytes actually sent — streamed turns
    // settle in plugin.ts's SSE handler and never revisit the request body, so
    // a settle-site-only capture would miss every streamed turn. textSide
    // mirrors outboundPayloadBreakdown (messages + wire overhead) so observed
    // image mass = billed total - textSide. Retries within this forward
    // (#5708/#5835 refolds) re-send near-identical image sets — first-send
    // facts stay the pairing source, same as noteForwardedBody's semantics.
    if (prepared && prepared.protocol && req.method !== "GET" && req.method !== "HEAD" && typeof wireBody === "string") {
        // parsedBody (the pre-serialization object) avoids re-parsing the
        // whole wire body here; a body that fails to parse carries no image
        // facts to learn — skip exactly like the old raw-probe miss. When the
        // egress transforms rewrote the bytes, though, the pre-rewrite object
        // no longer describes the sent body — count the final string then.
        let nImages = 0;
        try {
            nImages = outboundCopyRewritten
                ? countImagesInRawBody(prepared.protocol, wireBody)
                : countImagesInParsedBody(prepared.protocol, prepared.parsedBody ?? JSON.parse(wireBody));
        } catch { /* unparseable — no image facts */ }
        if (nImages > 0) {
            const learnUpstream = route?.rewrittenUrl ?? (/^https?:\/\//i.test(req.url ?? "") ? req.url ?? undefined : opts.upstream);
            const msgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
            noteForwardedImageFacts(prepared.session, {
                nImages,
                // Overhead against the SENT bytes: parsedBody drifts from wireBody
                // once an egress transform rewrites the body; when nothing was
                // rewritten, measuring the serialized bytes is exactly what
                // pre-#5131 measured — one fewer branch, identical value.
                textSide: estimateCoreMessages(msgs) + estimateWireOverhead(prepared.protocol, wireBody),
                host: upstreamHost(learnUpstream),
                fp: `${imageBillingFor(opts, learnUpstream)}:${imageTokenCapFor(opts, learnUpstream)}`,
            });
        }
    }
    // Must be created before fetchWithTimeout: the signal aborts the upstream
    // request when the client disconnects (IDE cancel), otherwise the proxy
    // keeps reading upstream and holds the per-session lock. Also passed to
    // the rewriter loop below so fetch and loop stop together.
    const clientAbort = new AbortController();
    registerRequestAbort(res, clientAbort);
    if (clientAbort.signal.aborted) return;
    res.on("close", () => {
        if (!res.writableEnded) {
            // #1647: without this, a client killed by its own undici bodyTimeout
            // (starved by upstream-caused silence) is indistinguishable in the log
            // from a user cancel. Elapsed + bytes-to-client separates the two.
            const ageMs = Date.now() - forwardStartedAt;
            const clientBytes = res.socket?.bytesWritten ?? 0;
            log("info", `[${prepared?.session.id ?? "passthrough"}] client disconnected mid-stream after ${ageMs}ms (${clientBytes} bytes written to client)`);
            clientAbort.abort();
            if (prepared?.session) noteClientAbort(prepared.session);
        }
    });
    // #1891: seam forensics for the MAIN send path — every lane (streaming,
    // plugin pipe, non-streaming) funnels through this one chokepoint, so the
    // next settleUsageReport pairs this exact outbound byte string with the
    // previous request's body. Loop re-fetches re-note their own rebuilt bodies
    // (loop/core.ts fetchUpstream); side requests never settle usage and must
    // not clobber the slot.
    const mainSend = prepared !== null && prepared.session !== undefined && !prepared.sidePassthrough && req.method !== "GET" && req.method !== "HEAD";
    if (mainSend && prepared?.session) {
        const sentBody = typeof wireBody === "string" ? wireBody : wireBody.toString("utf8");
        // #2078: ONE parse of the outbound body for the whole seam block — the
        // estimate's projection, its wire-overhead term, and the image reserve
        // each used to re-parse this same string independently.
        let sentParsed: Record<string, unknown> | null;
        try {
            const p = JSON.parse(sentBody);
            sentParsed = p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
        } catch {
            sentParsed = null;
        }
        // Publish this send, not a historical usage baseline with a fresh timestamp.
        const est = outboundContextEstimates(prepared, sentBody, opts, upstreamUrl, sentParsed);
        // The char-count upper bound stays the published context value: it is
        // the fail-closed caliber decision paths and legacy displays trust for
        // never-reporting upstreams (#553/#728/#1493). #2117 additionally
        // publishes the billing-caliber estimate of THIS send — preflight's own
        // formula (CJK-aware text + wire overhead), k̂-scaled only where the
        // factor's route+model provenance matches (#1933 F1 / #2117 B), plus
        // the image reserve — so display surfaces can show a calibrated reading
        // instead of the ~2–3.5× over-counting bound. Display-only field.
        // #4383: the write itself lives in noteOutboundContextEstimates so the
        // stamp contract (and its "estimate" freshness mark, which
        // usageAnchorCycleStale reads) is testable.
        const kFactor = currentCalibrationFactor(prepared.session.stats, prepared.session.metadata?.lastModel);
        const scaledText = applyEstimateCalibration(est.textOverhead, kFactor, prepared.session.stats.calibratedEstimateOrigin, normalizeUpstreamOrigin(upstreamUrl));
        noteOutboundContextEstimates(prepared.session, {
            upperBound: est.upperBound,
            scaledText,
            imageTokens: est.imageTokens,
            calibrated: scaledText !== est.textOverhead,
        });
        // #5952: the calibration pair for THIS send — the final wire text
        // estimate (no image reserve) + the image reserve of the same body,
        // so the settle that bills this body trains the text multiplier only
        // from text-only evidence, even when a concurrent request overwrote
        // the shared prepare slot in between.
        noteCalibrationPair(prepared.session, {
            estimate: est.textOverhead,
            imageTokens: est.imageTokens,
            origin: normalizeUpstreamOrigin(upstreamUrl),
            model: typeof sentParsed?.model === "string" && sentParsed.model !== "" ? sentParsed.model : (prepared.model ?? prepared.google?.model),
        });
        // #2131: exact message count for seam forensics (sentParsed is the one
        // shared parse above — Responses carries "input", Google native "contents").
        const sentArr = sentParsed !== null ? (sentParsed.messages ?? sentParsed.input ?? sentParsed.contents) : null;
        // #3803: the generation-parameter fingerprint rides the SAME full parse as the message count —
        // it is extracted from sentParsed (the complete object), never from the capped body head, so a
        // trailing-field flip is seen even when the body exceeds SEAM_BODY_CAP.
        noteForwardedBody(prepared.session, sentBody, Array.isArray(sentArr) ? (sentArr as unknown[]).length : null, credentialFingerprint(headers), generationParamFp(sentParsed));
        // #3023: the client's own resent view — the protocol conversion of the
        // inbound bytes BEFORE processTurn folded/replaced anything, captured
        // with the exact same pairing semantics so detectSeam can attribute a
        // mid-history break to the client (host plugin insert / paste hoisting)
        // instead of blaming the rebuild.
        noteInboundMessages(prepared.session, prepared.originalMessages);
        // #3938 (PR-A): judge the exact outbound bytes at the universal main-lane
        // send chokepoint — the same string just paired, AFTER compat-role /
        // steering / chain-stamp / shed rewrites, so I1/I2 see the wire truth.
        // Advisory; never blocks. Replaces the pre-send hook (handle.ts) which
        // judged a pre-rewrite snapshot.
        // #4241: on a snapshot-render turn the outbound prefix is server-rendered
        // (transcript rows + summary carriers), not the raw inbound bytes — the
        // judge must exempt that region and validate only the client tail. The
        // boundary was recorded by prepare's maybeSnapshotView on the same session.
        const renderTailStart = typeof prepared.session.metadata["snapshotRenderTailStart"] === "number"
            ? (prepared.session.metadata["snapshotRenderTailStart"] as number)
            : undefined;
        // #564/#2627: keep the proven marker indexes with the body just noted, so a
        // compress-loop round re-sending these markers judges them as bili's own.
        const ownedSeparatorCores = maybeRunInvariantJudge({
            // #2078: reuse the seam block's single parse of sentBody instead of
            // paying another full JSON.parse of the largest payload per turn.
            // Kiro: judge with the built-in role re-voicing undone (see judgeRoleRestore).
            parsed: withRestoredRoles(sentParsed, judgeRoleRestore),
            // #4241: a render-lane turn's outbound is built from the SERVER
            // transcript (summary anchors + store rows), so its ground truth
            // is the rendered view — reconciling the client's inbound bytes
            // against it false-positives I2 on every folded render turn.
            // judgeBaseline is set only when the view was actually replaced
            // (reference-inequality); otherwise this is byte-identical to
            // prepared.originalMessages.
            originalMessages: prepared.judgeBaseline ?? prepared.originalMessages,
            body: sentBody,
            protocol: prepared.protocol,
            sessionId: prepared.session.id,
            // The judge validates this body-bound manifest while reusing its
            // one actual-wire projection; relay does not decode the history again.
            // #564/#2627: this is the manifest RE-ANCHORED onto the final graph by
            // carrier identity (or dropped outright when a rewrite could not prove
            // lineage), never prepare's stale index list.
            ...(separatorManifest !== undefined ? { separatorManifest } : {}),
            // #564/#2627: an opaque host rewrite may have destroyed the proof
            // while the bytes still hold genuine host separators. Tell the judge
            // ownership is UNKNOWN so it stops asserting separator findings for
            // this send — rather than telling it "no producer claims exist",
            // which would accuse the client of an insertion bili itself made.
            ...(separatorOwnershipUnknown ? { separatorOwnershipUnknown: true } : {}),
            ...(renderTailStart !== undefined ? { renderTailStart } : {}),
            // #4401: active-block coverage — in the plugin carrier regime the
            // covered cells' absence is the fold itself, not a drop.
            coveredIds: activeBlockCoveredIds(prepared.session.state),
        });
        const sentSlot = lastForwardedBody(prepared.session);
        if (sentSlot !== undefined && ownedSeparatorCores !== undefined) sentSlot.ownedSeparatorCores = ownedSeparatorCores;
    }
    // #3148: round-level breaker — while the endpoint is provably dead, fail
    // fast WITHOUT contacting it instead of burning another full cold send +
    // the whole in-request retry ladder per host-driven retry round. The
    // thrown detail carries the actionable state (last failure + next probe)
    // that the dispatch catch renders into the 502 body.
    const circuitBlock = upstreamCircuitBlockReason(upstreamUrl);
    if (circuitBlock !== undefined && !isCodexCatalogRequest(upstreamUrl, init)) {
        // #4254: throttle the per-request warn to one line/window/host while the
        // circuit stays OPEN (the OPEN/CLOSED/probe state flips log at their own
        // sites) so a single dead upstream stops re-amplifying every blocked round.
        if (noteCircuitFailFastLog(upstreamUrl)) {
            log("warn", `[${prepared?.session.id ?? "passthrough"}] [acp-proxy] upstream circuit open — failing fast without contacting ${upstreamUrl}: ${circuitBlock}`);
        }
        if (prepared && req.method !== "GET" && req.method !== "HEAD") armFailureShrink(prepared, log, "upstream circuit open", outboundPayloadBreakdown(prepared, opts, route, req.url ?? "").armEstimate);
        const lastKind = upstreamCircuitLastFailureKind(upstreamUrl);
        const retryAfter = upstreamCircuitRetryAfterSeconds(upstreamUrl);
        let displayHost: string | undefined;
        try { displayHost = maskHostPortForDisplay(new URL(upstreamUrl).host); } catch { /* not a URL */ }
        // #4254: carry host/circuitOpen/retryAfterSeconds so the egress can name the
        // dead endpoint in the client-facing `error`, answer 503 + Retry-After, and
        // skip its per-request [error] (markExpectedFailFast) since the throttled
        // warn above is the canonical record.
        throw markExpectedFailFast(withUpstreamFailure(new Error(`upstream circuit open: ${circuitBlock}`), {
            ...(lastKind !== undefined ? { kind: lastKind as UpstreamFailureKind } : {}),
            ...(displayHost !== undefined ? { host: displayHost } : {}),
            circuitOpen: true,
            ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
            // #8173: the fail-fast hint is the ONLY client-facing text while the
            // circuit is open — carry the skipped-proxy suffix when the circuit
            // recorded one, so the actionable "which proxy was skipped" survives.
            hint: `upstream circuit open — the endpoint is unreachable and bili is failing fast instead of resending full context until a probe succeeds${skippedProxySuffix(upstreamCircuitSkippedProxy(upstreamUrl))}`,
        }));
    }
    // #4204: account-wide holds stay origin+credential scoped. KeyRing's
    // request-matched model-temporarily-unavailable error gets a separate
    // origin+credential+model hold so unrelated models remain eligible.
    const throttleModel = throttleModelHint ?? (typeof prepared?.model === "string" ? prepared.model : requestModelFromBody(wireBody, req));
    let throttleProbeToken: symbol | undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
        const throttleGate = upstreamThrottleGate(upstreamUrl, headers, Date.now(), throttleModel);
        throttleProbeToken = throttleGate.probeToken;
        const throttleReject = throttleGate.reject;
        if (throttleReject !== undefined) {
            answerLocalThrottleReject(res, throttleReject, prepared?.protocol, opts.streamErrorShape, log, prepared?.session.id);
            return;
        }
    }
    let upstreamResult: Awaited<ReturnType<typeof fetchWithTimeout>>;
    try {
        const lane = prepared?.sidePassthrough ? "side" : prepared ? "main" : "passthrough";
        const fetchPromise = fetchWithCodexCatalogCache(signal => fetchWithTransportRetry(upstreamUrl, init, undefined, signal, (info) => {
            log("warn", `[${prepared?.session.id ?? "unknown"}] [acp-proxy] upstream ${info.detail}; retrying in ${info.delayMs}ms (attempt ${info.attempt}/${info.maxAttempts})`);
        }), upstreamUrl, init, clientAbort.signal, log);
        const firstByteTimer = armFirstByteWatchdog({ url: upstreamUrl, method: req.method ?? "UNKNOWN", lane, sessionId: prepared?.session.id ?? "passthrough", log, signal: clientAbort.signal });
        try {
            upstreamResult = await fetchPromise;
        } finally {
            clearTimeout(firstByteTimer);
        }
        if (!(isCodexCatalogRequest(upstreamUrl, init) && upstreamResult.response.headers.get("x-bili-model-catalog") === "offline-cache")) {
            recordUpstreamConnection(upstreamUrl, proxyUrl);
            // #1682: a network response proves reachability; an offline replay does not.
            clearUpstreamAlertsForHost(upstreamUrl);
            recordUpstreamCircuitSuccess(upstreamUrl);
        }
    } catch (error) {
        const oversize = extractWsOversizeError(error);
        if (oversize === undefined) {
            releaseUpstreamThrottleProbe(throttleProbeToken);
            recordUpstreamConnection(upstreamUrl, proxyUrl, error, skippedProxy);
            recordUpstreamAlert(upstreamUrl, error, proxyUrl !== undefined, skippedProxy);
            const failure = describeUpstreamFailure(error, upstreamUrl, proxyUrl, skippedProxy);
            recordUpstreamCircuitFailure(upstreamUrl, error, proxyUrl !== undefined, failure.message, skippedProxy);
            // #604: a network-level failure (socket reset, timeout abort) also never
            // reports usage — arm the emergency shrink like the 5xx branch below.
            if (prepared && req.method !== "GET" && req.method !== "HEAD") armFailureShrink(prepared, log, "network failure", outboundPayloadBreakdown(prepared, opts, route, req.url ?? "").armEstimate);
            // #2465/#5663: tag the classified transport envelope so the dispatch catch
            // logs it as ONE line — failure.message already carries
            // kind/code/errno/syscall/address/port/hint; the stack adds no signal.
            throw withUpstreamFailure(Object.assign(new Error(`upstream request failed: ${failure.message}`, { cause: error }), { biliTransportFailure: true }), failure.detail);
        }
        // #3701: close 1009 with ZERO events received is a verdict on our frame SIZE, not
        // on endpoint health — the same gateway answers smaller frames fine. Deliberately
        // NOT counted as an alert/circuit failure (legacy behavior bricked a healthy
        // endpoint over one oversized session). #7693: the byte-shrink resend is gone —
        // the proxy no longer rewrites the payload; arm the token-space shrink for
        // visibility and answer with the size diagnosis.
        recordUpstreamConnection(upstreamUrl, proxyUrl, error, skippedProxy);

        if (prepared && req.method !== "GET" && req.method !== "HEAD") armFailureShrink(prepared, log, "network failure", outboundPayloadBreakdown(prepared, opts, route, req.url ?? "").armEstimate);
        // #4601: a non-string (verbatim passthrough) body was reported as 0.0 MiB — measure it.
        const sentBytes = typeof wireBody === "string" ? Buffer.byteLength(wireBody) : wireBody.byteLength;
        releaseUpstreamThrottleProbe(throttleProbeToken);
        throw new Error(wsOversizeDiagnosis(sentBytes, wireBody));
    }
    // #552 learn-on-failure: a converting upstream that rejects a role (codex
    // ≥0.153 sends "developer"; vLLM/SGLang-style backends answer 400
    // "Invalid role: developer", serde-based ones such as DeepSeek answer 422
    // "messages[0].role: unknown variant `developer`", #6063) gets ONE
    // auto-retry with the offending role rewritten to "system". On success the
    // mapping is remembered on the session (never written to config — the log
    // carries the permanent per-provider snippet instead). On failure the
    // original response continues downstream verbatim. Error bodies for these
    // request-validation statuses are small (buffered below).
    if (
        compatProtocol &&
        typeof wireBody === "string" &&
        (upstreamResult.response.status === 400 || upstreamResult.response.status === 422) &&
        upstreamResult.response.body
    ) {
        let roleErrText: string | null = null;
        try {
            roleErrText = (await readStreamToBuffer(upstreamResult.response.body)).toString("utf8");
        } catch {
            roleErrText = null;
        }
        if (roleErrText !== null) {
            // Rebuild the consumed body so the error path below re-reads the
            // same bytes verbatim (fetchWithTimeout ships rebuilt Responses
            // itself, so this shape is established).
            upstreamResult = {
                response: new Response(roleErrText, {
                    status: upstreamResult.response.status,
                    statusText: upstreamResult.response.statusText,
                    headers: new Headers(upstreamResult.response.headers),
                }),
                clearTimer: upstreamResult.clearTimer,
                stopIdleTimer: upstreamResult.stopIdleTimer,
            };
            const namedRejection = detectRoleRejection(upstreamResult.response.status, roleErrText);
            // #1996: placement-only rejections name no role (vLLM+Qwen
            // chat_template: "System message must be at the beginning.") — enter
            // the ladder when the error matches a placement marker AND the wire
            // itself carries the offending shape, so a client-origin mid-history
            // system item (plugin-mode #1638 verbatim pass-through) gets the same
            // single-hop repair instead of a permanent 400 loop on every retry.
            const rejection = namedRejection ??
                (detectSystemPlacementError(upstreamResult.response.status, roleErrText) &&
                    hasOffHeadSystem(wireBody, compatProtocol)
                    ? { role: "system" }
                    : null);
            if (rejection && !(namedRejection && namedRejection.role === "system")) {
                // Learn-on-failure ladder — primary hop (#552: offending role →
                // "system") plus a SECOND-CHANCE hop (#583: → "user") fired only
                // when the system hop 400'd with a #377-class system-PLACEMENT
                // error (backend accepts the role name but forbids system off
                // index 0, so a mid-list developer→system still 400s). Each hop
                // rewrites the one offending role to a single target and forwards
                // exactly once; the sequence is fixed (never a loop), hard-capped
                // at original + 2 retries. Any other failure stops the ladder and
                // the original 400 passes through verbatim.
                // (#1996): placement-only errors that name no role enter here
                // directly as { role: "system" } (see above) and skip the
                // identity hop straight to the system→user placement fix.
                const cp = compatProtocol;
                const wb = wireBody;
                const remember = (target: string, rewritten: number): void => {
                    const s = prepared?.session;
                    if (s) {
                        const prev = (s.metadata.learnedCompatRoles as CompatRoles | undefined) ?? {};
                        s.metadata.learnedCompatRoles = { ...prev, [rejection.role]: target };
                        markDirty(s);
                    }
                    // Same-request re-sends (compress-retry loops) carry the
                    // rewrite too — wireTransform reads compatRoles at call time.
                    compatRoles = { ...compatRoles, [rejection.role]: target };
                    const providerKey = maskUrlForLog(new URL(upstreamUrl).origin);
                    log("info", `[${prepared?.session.id ?? "passthrough"}] [compat] upstream rejected role "${rejection.role}" — auto-rewrote ${rewritten} message role(s) to "${target}", retry OK (remembered for this session only). To make permanent, add: {"providers":{"${providerKey}":{"compat":{"roles":{"${rejection.role}":"${target}"}}}}`);
                };
                type HopOutcome = "ok" | "placement-400" | "other";
                const hop = async (target: string): Promise<HopOutcome> => {
                    const fixed = applyCompatRoles(wb, cp, { [rejection.role]: target });
                    if (fixed.rewritten === 0) return "other";
                    let r: Awaited<ReturnType<typeof fetchWithTimeout>>;
                    try {
                        r = await fetchWithTimeout(upstreamUrl, { ...init, body: await finalizeEgress(fixed.body) }, undefined, clientAbort.signal);
                    } catch {
                        return "other"; // transport failure — keep the original 400
                    }
                    if (r.response.ok) {
                        upstreamResult.clearTimer();
                        // #1900: the hop's bytes are now the accepted wire base —
                        // keep wireBody tracking the last successful send so every
                        // later same-request re-send (fake-completion hint retry)
                        // derives from what upstream actually accepted.
                        wireBody = fixed.body;
                        remember(target, fixed.rewritten);
                        upstreamResult = r;
                        return "ok";
                    }
                    let errText: string | null = null;
                    if (r.response.body) {
                        try {
                            errText = (await readStreamToBuffer(r.response.body)).toString("utf8");
                        } catch {
                            errText = null;
                        }
                    }
                    r.clearTimer();
                    return errText !== null && detectSystemPlacementError(r.response.status, errText) ? "placement-400" : "other";
                };
                // #1996: an already-system offender needs no identity hop — go
                // straight to the placement fix (system→user).
                if (rejection.role === "system") {
                    await hop("user");
                } else if ((await hop("system")) === "placement-400") {
                    await hop("user");
                }
            }
        }
    }
    // #2645 probe-and-remember: strict direct APIs 400 unknown body params
    // (NIM: "Unsupported parameter(s): `prompt_cache_key`"). Instead of
    // guessing which destinations are strict by destination shape, run the
    // controlled experiment at this chokepoint on the first key-carrying 400:
    // re-send the IDENTICAL request minus prompt_cache_key once. Accepted ⇒
    // causation confirmed — adopt the retry's response, remember the
    // origin+model pair process-locally (src/pck-probe.ts; surfaced via log /
    // acp_status / web panel), every later prepare withholds the key there
    // until proxy restart. Still failing ⇒ NOT this field — discard the
    // second response, forward the original 400 verbatim, learn nothing (the
    // next turn carries the key again and re-runs the probe). One attempt per
    // request, no loops; the error body is buffered so the passthrough below
    // re-reads the same bytes (same pattern as the #552 ladder above).
    if (
        prepared &&
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        typeof wireBody === "string" &&
        upstreamResult.response.status === 400 &&
        upstreamResult.response.body
    ) {
        let pckErrText: string | null = null;
        try {
            pckErrText = (await readStreamToBuffer(upstreamResult.response.body)).toString("utf8");
        } catch {
            pckErrText = null;
        }
        if (pckErrText !== null) {
            upstreamResult = {
                response: new Response(pckErrText, {
                    status: upstreamResult.response.status,
                    statusText: upstreamResult.response.statusText,
                    headers: new Headers(upstreamResult.response.headers),
                }),
                clearTimer: upstreamResult.clearTimer,
                stopIdleTimer: upstreamResult.stopIdleTimer,
            };
            let strippedPckBody: string | null = null;
            let pckModel: string | undefined;
            try {
                const p = JSON.parse(wireBody) as Record<string, unknown>;
                if (p && typeof p.prompt_cache_key === "string") {
                    delete p.prompt_cache_key;
                    pckModel = typeof p.model === "string" ? p.model : undefined;
                    strippedPckBody = JSON.stringify(p);
                }
            } catch {
                strippedPckBody = null;
            }
            // #4124: a 400 whose body names a token/context overflow wall
            // exonerates prompt_cache_key by inspection —
            // the key-less re-send can only fail identically, and in the field it
            // hit a secondary byte-wall 413 instead (#4124 turn 44). Skip the
            // probe; the overflow paths below own this error.
            const pckInspection = strippedPckBody !== null ? inspectContextOverflow(400, pckErrText) : null;
            const contentWall = pckInspection !== null && pckInspection.isOverflow;
            if (contentWall) {
                log("debug", `[${prepared.session.id}] [pck] 400 names a context-overflow wall — prompt_cache_key exonerated by inspection, A/B probe skipped (#4124)`);
            }
            if (strippedPckBody !== null && !contentWall) {
                let retried: Awaited<ReturnType<typeof fetchWithTimeout>> | null = null;
                try {
                    retried = await fetchWithTimeout(upstreamUrl, { ...init, body: await finalizeEgress(strippedPckBody) }, undefined, clientAbort.signal);
                } catch {
                    retried = null; // transport failure — inconclusive, original 400 stands
                }
                if (retried !== null) {
                    if (retried.response.ok) {
                        upstreamResult.clearTimer();
                        // The key-less bytes are the accepted wire base now — track
                        // them like the #552/#1900 role hops do, so every later
                        // same-request re-send derives from what upstream accepted.
                        wireBody = strippedPckBody;
                        recordPckAblation({
                            origin: upstreamUrl,
                            model: pckModel,
                            sessionId: prepared.session.id,
                            statusWithKey: 400,
                            errSnippet: pckErrText,
                        });
                        log("info", `[${prepared.session.id}] [pck] egress carried prompt_cache_key \u2192 400; identical request without the key was accepted — withholding the key for ${maskUrlForLog(upstreamUrl)} until proxy restart (#2645)`);
                        upstreamResult = retried;
                    } else {
                        if (retried.response.body) {
                            try {
                                await readStreamToBuffer(retried.response.body);
                            } catch {
                                /* discarded either way */
                            }
                        }
                        retried.clearTimer();
                        log("debug", `[${prepared.session.id}] [pck] A/B retry without prompt_cache_key also failed (${retried.response.status}) — not the key's fault; key stays, original 400 forwarded (#2645)`);
                    }
                }
            }
        }
    }
    // [#5998] learn-on-failure thinking-signature probe: this upstream rejected
    // the send with the signature-verifying wording ("thinking.signature: Field
    // required", #2501) and the body carries signature-less thinking blocks —
    // re-send once with exactly those blocks dropped. Accepted ⇒ causation
    // confirmed: adopt the retry, remember the strict posture for THIS session
    // only (later sends drop proactively above). Still failing ⇒ NOT this field
    // — discard the second response, forward the original 400 verbatim, learn
    // nothing (same controlled-experiment discipline as the #2645 ladder).
    // Never-signing relays (#5495) word their 400 differently ("must be passed
    // back"), so they never enter this branch and keep their verbatim replay.
    if (
        prepared &&
        !prepared.sidePassthrough &&
        prepared.protocol === "anthropic" &&
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        typeof wireBody === "string" &&
        upstreamResult.response.status === 400 &&
        upstreamResult.response.body
    ) {
        let tsErrText: string | null = null;
        try {
            tsErrText = (await readStreamToBuffer(upstreamResult.response.body)).toString("utf8");
        } catch {
            tsErrText = null;
        }
        if (tsErrText !== null) {
            upstreamResult = {
                response: new Response(tsErrText, {
                    status: upstreamResult.response.status,
                    statusText: upstreamResult.response.statusText,
                    headers: new Headers(upstreamResult.response.headers),
                }),
                clearTimer: upstreamResult.clearTimer,
                stopIdleTimer: upstreamResult.stopIdleTimer,
            };
            if (detectThinkingSignatureRejection(400, tsErrText)) {
                const dropped = stripUnsignedThinkingFromWire(wireBody);
                if (dropped.removed > 0) {
                    let retried: Awaited<ReturnType<typeof fetchWithTimeout>> | null = null;
                    try {
                        // #6003 phase 2: route through the unified egress chokepoint
                        // like the other five recovery re-sends (was an inline
                        // applyResign+v1Wrap that bypassed both the Phase-1 chokepoint
                        // and the user transform pipeline). Unconfigured = byte-identical.
                        retried = await fetchWithTimeout(upstreamUrl, { ...init, body: await finalizeEgress(dropped.body) }, undefined, clientAbort.signal);
                    } catch {
                        retried = null; // transport failure — inconclusive, original 400 stands
                    }
                    if (retried !== null) {
                        if (retried.response.ok) {
                            upstreamResult.clearTimer();
                            wireBody = dropped.body;
                            rememberStrictThinkingPosture(prepared.session);
                            markDirty(prepared.session);
                            log("info", `[${prepared.session.id}] [thinking-posture] upstream rejected signature-less thinking ("${tsErrText.slice(0, 120)}") — stripped ${dropped.removed} block(s), retry accepted; dropping them proactively for this session (#5998)`);
                            upstreamResult = retried;
                        } else {
                            if (retried.response.body) {
                                try {
                                    await readStreamToBuffer(retried.response.body);
                                } catch {
                                    /* discarded either way */
                                }
                            }
                            retried.clearTimer();
                            log("warn", `[${prepared.session.id}] [thinking-posture] strip-and-resend probe also failed (${retried.response.status}) — not the unsigned blocks' fault; original 400 forwarded verbatim, nothing learned (#5998)`);
                        }
                    }
                }
            }
        }
    }
    // #987/#1195: arm the one-shot emergency shrink (declared window unchanged,
    // nothing persisted/learned) — extracted so the same-request overflow retry
    // below and the !ok passthrough share it exactly once per request.
    let overflowArmed = false;
    const armOverflowShrink = (info: ContextOverflowInfo): void => {
        if (overflowArmed || !info.isOverflow) return;
        overflowArmed = true;
        const s = prepared!.session;
        let reqModel: string | undefined;
        let rawBody: string | undefined;
        try {
            rawBody = typeof prepared!.body === "string" ? prepared!.body : prepared!.body.toString("utf8");
            const parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
            reqModel = typeof parsedBody.model === "string" ? parsedBody.model : undefined;
        } catch {
            reqModel = undefined;
        }
        if (info.window) {
            // Arm the emergency shrink at EXACTLY the stated window: the
            // upstream just proved a turn cannot succeed above it, so the
            // next turn's kernel emergency nudge + tool-result truncate
            // must fire. #857: a number the upstream itself stated bounds
            // the payload (never a content estimate). #1839: it is still an
            // ARM, not a billing report — tag it "overflow-arm", never
            // "usage" (the only tier trusted unconditionally);
            // effectiveTokenCount's fast path and the #496 forward-once gate
            // accept it as rescue-grade, everything else usage-gated keeps
            // excluding it. A real usage report on the next successful turn
            // overwrites it.
            //
            // #3738: the armed value must be ≤ the limit the kernel actually
            // JUDGES against, or the arm can never trigger the fold it
            // exists to cause. The kernel judges against reqConfig's
            // output-headroom-RESERVED window, recorded per-request as
            // `session.metadata.reservedContextLimit` (#4205 split the display
            // off into the unreserved `effectiveContextLimit`), e.g. 1,048,576
            // - 256,000 = 792,576 — while `info.window` is the RAW stated
            // window (1,048,576). A
            // live limb hit exactly this: upstream 400 "maximum context
            // length is 1048576 ... you requested 1097304 (841304 in the
            // messages, 256000 in the completion)", the arm sat at 1,048,576
            // which is ABOVE the 792,576 judging limit, so the emergency /
            // over-limit bands read the arm as "still fits" and the client
            // re-sent the same oversized history every turn — 400 forever.
            // Clamping to min(stated, reserved) keeps the arm upstream-truth
            // when the two agree, and only bites when a reservation exists.
            //
            // #3450: when the body states the REJECTED PAYLOAD'S OWN size
            // ("N in the messages"), book THAT as the armed baseline — the
            // window is a ceiling, not a measurement; arming at the ceiling
            // made preflight see "payload ~window, deficit 0" while the real
            // payload sat above its local estimate and the re-forward died.
            // The #3738 clamp then caps that measurement at the judging limit
            // (a stated count exceeds the reserved limit exactly when the
            // completion share pushed the total over the window).
            const measured = typeof info.requestedMessages === "number" && info.requestedMessages > 0 ? info.requestedMessages : undefined;
            const judgingLimit = typeof s.metadata.reservedContextLimit === "number" && s.metadata.reservedContextLimit > 0
                ? s.metadata.reservedContextLimit
                : typeof s.metadata.effectiveContextLimit === "number" && s.metadata.effectiveContextLimit > 0 ? s.metadata.effectiveContextLimit : 0;
            const unclampedBaseline = measured ?? info.window;
            const armedBaseline = judgingLimit > 0 && judgingLimit < unclampedBaseline ? judgingLimit : unclampedBaseline;
            s.stats.lastInputTokens = armedBaseline;
            s.stats.lastInputTokensSource = "overflow-arm";
            // #2313: the rejection came from THIS upstream — stamp the
            // evidence origin so the #1933 F2 route gate (and the #2313
            // probe-forward gate) treat the arm as current-route evidence
            // instead of demoting it against a stale settle origin.
            s.stats.lastInputTokensOrigin = normalizeUpstreamOrigin(upstreamUrl);
            if (typeof reqModel === "string" && reqModel !== "") s.stats.lastInputTokensModel = reqModel;
            // #1110: record the arm SEPARATELY so the side-request guard
            // can read it without ever touching the nudge baseline. The guard
            // keeps the CEILING even when the baseline books a measured or
            // clamped value (#3450) — it must never clamp below what the
            // upstream proved, and it reserves each side request's own output
            // from this value itself, so feeding it a pre-reserved number
            // would double-subtract the headroom.
            s.stats.overflowArmTokens = info.window;
            // #3450: the completion share proves this provider bills OUTPUT
            // against the same wall — remember it so preflight folds against
            // window − completion (the foldable quantity is MESSAGES).
            const reserve = typeof info.requestedCompletion === "number" && info.requestedCompletion > 0 ? info.requestedCompletion : undefined;
            if (reserve !== undefined) {
                s.stats.overflowArmCompletionReserve = reserve;
                // #3450 follow-up: same evidence on the provider's lifetime —
                // the arm retires on the next usage report (#1110), this must
                // not (see provenCompletionReserve). Scoped to the origin+model.
                const provenOrigin = normalizeUpstreamOrigin(upstreamUrl);
                if (provenOrigin !== undefined && reqModel !== undefined) {
                    s.stats.provenCompletionWall = reserve;
                    s.stats.provenCompletionWallOrigin = provenOrigin;
                    s.stats.provenCompletionWallModel = reqModel;
                }
            }
            // #3450: one-time mismatch warning — the upstream-stated window
            // differs from the window bili actually judges on. #4205: compare
            // against the UNRESERVED declaration, so routes that reserve output
            // headroom no longer warn on every arm just because R < N.
            const declaredWindow = typeof s.metadata.effectiveContextLimit === "number" ? s.metadata.effectiveContextLimit : 0;
            if (declaredWindow > 0 && declaredWindow !== info.window && !s.stats.overflowArmMismatchWarned) {
                s.stats.overflowArmMismatchWarned = true;
                log("warn", `[${s.id}] upstream-stated window ${info.window} differs from the declared window in use (${declaredWindow}, model=${reqModel ?? "unknown"}) — folding targets the smallest of the stated window, the declared window and the per-route output reservation; set compress.modelContextLimit if the declaration is wrong (#3450)`);
            }
            log("warn", `[${s.id}] upstream context overflow (model=${reqModel ?? "unknown"}) — window ${info.window} stated upstream${measured !== undefined ? `, rejected payload ~${measured} tokens stated` : ""}${reserve !== undefined ? `, completion reservation ${reserve} tokens` : ""}; armed emergency shrink at ${armedBaseline}${armedBaseline < unclampedBaseline ? ` (clamped to the judging limit ${judgingLimit}, #3738)` : ""}, declared window unchanged (#987)`);
            // #3900/#4079: the stated count is a usage-grade measurement of
            // the exact rejected body (#3450) whose local estimate prepare
            // recorded as the pending k̂ pair — feed it into the SAME ring a
            // usage settle uses, so the estimator learns even on a route that
            // only ever overflows and the next preflight judges "doesn't fit"
            // on the corrected calibre instead of re-forwarding the same body
            // forever. The refold below re-runs prepare and re-notes a fresh
            // pair for the folded body (#1195), so retiring the consumed pair
            // here cannot mispair a later report.
            if (measured !== undefined) settleOverflowCalibration(s, measured, upstreamUrl);
        } else {
            // No window number stated — nothing to learn (and #987
            // removed the learner anyway), but the rejection itself is
            // evidence at the size actually sent: arm at
            // min(declared, payload estimate). A payload BELOW the
            // declared window being rejected means the declaration is
            // wrong (or the upstream is flaky) — arming at the payload's
            // own size never over-triggers, while a payload OVER the
            // declared window arms at the declaration — which is what
            // the #496 image-relay forward-once gate needs to break the
            // #488 400 loop after exactly one rejected forward.
            // #4205: arm against the JUDGING (reserved) window so the #3738
            // invariant holds here too; pre-#4205 persisted sessions carry that
            // value in effectiveContextLimit (the field then held R), hence the
            // fallback.
            const judging = typeof s.metadata.reservedContextLimit === "number" && s.metadata.reservedContextLimit > 0
                ? s.metadata.reservedContextLimit
                : typeof s.metadata.effectiveContextLimit === "number" ? s.metadata.effectiveContextLimit : 0;
            let est = 0;
            try {
                // #1492: same CJK-aware lower bound as armFailureShrink.
                est = defaultCountTokens(rawBody ?? "");
            } catch { est = 0; }
            const arm = Math.max(0, Math.min(judging, Number.isFinite(est) ? est : judging));
            if (arm > 0) {
                s.stats.lastInputTokens = arm;
                // #1839: an estimate promoted to "usage" would enter the nudge
                // denominator unconditionally — tag it "overflow-arm" instead
                // (still accepted by effectiveTokenCount + the #496 gate).
                s.stats.lastInputTokensSource = "overflow-arm";
                s.stats.overflowArmTokens = arm; // #1110: guard reads this, not the baseline
                s.stats.lastInputTokensOrigin = normalizeUpstreamOrigin(upstreamUrl); // #2313: same-route evidence, see the window branch above
                if (typeof reqModel === "string" && reqModel !== "") s.stats.lastInputTokensModel = reqModel;
            }
            log("warn", `[${s.id}] upstream context overflow (window not parseable, model=${reqModel ?? "unknown"}) — armed emergency shrink at ~${arm} tokens (min of judging window ${judging} and payload estimate), nothing learned (#987): ${info.message}`);
        }
        // The armed emergency (lastInputTokens) lives in memory only
        // until scheduled — the error path returns before forward()'s
        // trailing markDirty, so schedule the save HERE or the arm is
        // lost on restart.
        markDirty(s);
    };
    // #1195: a context overflow used to arm the shrink and pass the 400 through
    // verbatim, expecting the NEXT turn to fold — but wire clients treat the
    // error as fatal and end the session. Try a budget-only retry when the
    // provider proves the current input fits. Otherwise refold within this
    // request, with the same budget-only option on the newly measured body.
    if (
        overflowRefold &&
        prepared?.session &&
        (upstreamResult.response.status === 400 || upstreamResult.response.status === 413) &&
        upstreamResult.response.body &&
        res.writable &&
        !res.writableEnded &&
        !res.destroyed
    ) {
        let overflowText: string | null = null;
        try {
            overflowText = (await readStreamToBuffer(upstreamResult.response.body)).toString("utf8");
        } catch {
            overflowText = null;
        }
        if (overflowText !== null) {
            // Rebuild the consumed body (same shape as the role ladder above)
            // so the error path below reads the same bytes verbatim.
            upstreamResult = {
                response: new Response(overflowText, {
                    status: upstreamResult.response.status,
                    statusText: upstreamResult.response.statusText,
                    headers: new Headers(upstreamResult.response.headers),
                }),
                clearTimer: upstreamResult.clearTimer,
                stopIdleTimer: upstreamResult.stopIdleTimer,
            };
            const overflowInfo = inspectContextOverflow(upstreamResult.response.status, overflowText);
            if (overflowInfo.isOverflow) {
                armOverflowShrink(overflowInfo);
                // #3787 follow-up: a NUMBERLESS overflow states no window; the
                // armed baseline (min of declared and the rejected payload's
                // own estimate) is the only ceiling evidence there is. Judging
                // the refold against the DECLARED window made preflight see
                // "already fits" and return an unchanged body — the rescue
                // then only worked when re-render churn happened to change
                // bytes, which byte-stable rebuilds (#3939 ③) eliminate.
                // The arm is BY CONSTRUCTION the rejected payload's own size,
                // so a refold targeting the arm itself leaves nothing to fold
                // (payload == ceiling on every estimate): fold with a 10%
                // margin under it, the same headroom discipline as the arm's
                // own min(declared, est) clamp — the rejection proved the
                // ceiling is below the payload, give the fold real room.
                const s = prepared.session;
                const armedWindow = overflowInfo.window ?? (s.stats.lastInputTokensSource === "overflow-arm" ? Math.floor(s.stats.lastInputTokens * 0.9) : undefined);
                // Keep the latest complete upstream verdict if recovery cannot continue.
                const resendOverflow = async (retryBody: string | Buffer): Promise<ContextOverflowInfo | null> => {
                    const retried = await fetchWithTimeout(upstreamUrl, { ...init, body: await finalizeEgress(retryBody) }, undefined, clientAbort.signal);
                    upstreamResult.clearTimer();
                    if (retried.response.ok) {
                        wireBody = retryBody; // #1900: the accepted body is the next wire base
                        upstreamResult = retried;
                        return null;
                    }
                    const retryText = retried.response.body
                        ? await readStreamToBuffer(retried.response.body).then(body => body.toString("utf8"), () => "")
                        : "";
                    upstreamResult = {
                        ...retried,
                        response: new Response(retryText, {
                            status: retried.response.status,
                            statusText: retried.response.statusText,
                            headers: new Headers(retried.response.headers),
                        }),
                    };
                    if (retried.response.status !== 400 && retried.response.status !== 413) {
                        return { isOverflow: false, message: "" };
                    }
                    return inspectContextOverflow(retried.response.status, retryText);
                };
                // A user transform can change the input again on the retry stage,
                // so the rejected token count cannot bound that send.
                const mayRetryWithCap = !egressBaseFields;
                const resendWithCap = async (recovery: { body: string; cap: number }): Promise<ContextOverflowInfo | null> => {
                    log("info", `[${s.id}] context overflow — retrying with output capped at ${recovery.cap} using upstream's measured input (#1195)`);
                    return resendOverflow(recovery.body);
                };
                try {
                    let rejection: ContextOverflowInfo | null = overflowInfo;
                    const cap = mayRetryWithCap ? capOverflowOutput(wireBody, overflowInfo) : null;
                    if (cap !== null && !clientAbort.signal.aborted) {
                        rejection = await resendWithCap(cap);
                        if (rejection === null) log("info", `[${s.id}] context overflow — budget-only retry accepted (#1195)`);
                    }
                    if (rejection?.isOverflow && !clientAbort.signal.aborted) {
                        // #9568 (review M4): the refold hook now runs preflight +
                        // fold booking on egress sessions, so a TYPED egress fault
                        // thrown inside it is a loud invariant violation (rule 0),
                        // not a "no resend" signal — rethrow it and let the error
                        // leg answer. Only genuinely unexpected errors degrade to
                        // "the original 400 passes through" (pre-#9568 behaviour).
                        // CAS losses (EgressConcurrentWriteError) are never marked
                        // as recording faults (egress-record.ts) and keep degrading.
                        const refolded = await overflowRefold(rejection.window ?? armedWindow).catch((err) => {
                            if (isEgressPlaneFault(err)) throw err;
                            return null;
                        });
                        if (refolded) {
                            const retryBody = typeof refolded.body === "string" ? scrubLoneSurrogatesOnWire(refolded.body) : refolded.body;
                            rejection = await resendOverflow(retryBody);
                            if (mayRetryWithCap && rejection?.isOverflow && !clientAbort.signal.aborted) {
                                const foldedCap = capOverflowOutput(retryBody, rejection);
                                if (foldedCap !== null) rejection = await resendWithCap(foldedCap);
                            }
                            if (rejection === null) {
                                prepared = refolded.prepared;
                                log("info", `[${s.id}] context overflow — refolded and re-sent within the same request, upstream accepted (#1195)`);
                            }
                        }
                    }
                } catch (err) {
                    // #9568 (review M4): typed egress faults surface; only
                    // unexpected errors keep the degrade — the most recent
                    // buffered rejection answers below.
                    if (isEgressPlaneFault(err)) throw err;
                }
            }
        }
    }
    // #9392: the upstream rejected a delta CONTINUE because the referenced
    // response id is unknown (the upstream process restarted and lost its
    // chain, or the id expired). Wire clients treat this as fatal — before
    // #9392 the only recovery was restarting bili (the wire tail died with the
    // process). Self-heal WITHIN this request: the hook clears the persisted
    // wire tail and re-prepares (the relay decision now reads CREATE — full
    // re-upload, re-anchoring the upstream chain); resend once. A second
    // rejection (or a hook yielding no different body) passes through — the
    // latest error answers below verbatim. One attempt, no retry loop. The
    // gate mirrors the overflow block above: a 400/404 with a response body on
    // a live client socket, plus the wire body carrying a previous_response_id
    // (normally only a delta-lane CONTINUE carries one; with the egress plane
    // off a client-supplied stale id can ride along too — harmless, since the
    // trigger is the upstream's OWN rejection and recovery is one bounded full
    // CREATE resend).
    if (
        continuationRefold &&
        prepared?.session &&
        (upstreamResult.response.status === 400 || upstreamResult.response.status === 404) &&
        upstreamResult.response.body &&
        res.writable &&
        !res.writableEnded &&
        !res.destroyed &&
        wireBodyCarriesResponseId(wireBody)
    ) {
        const contSessionId = prepared.session.id;
        let contRejText: string | null = null;
        try {
            contRejText = (await readStreamToBuffer(upstreamResult.response.body)).toString("utf8");
        } catch {
            contRejText = null;
        }
        if (contRejText !== null) {
            // Rebuild the consumed body (same shape as the overflow path above)
            // so the error path below reads the same bytes verbatim.
            upstreamResult = {
                response: new Response(contRejText, {
                    status: upstreamResult.response.status,
                    statusText: upstreamResult.response.statusText,
                    headers: new Headers(upstreamResult.response.headers),
                }),
                clearTimer: upstreamResult.clearTimer,
                stopIdleTimer: upstreamResult.stopIdleTimer,
            };
            if (isContinuationRejection(contRejText)) {
                log("info", `[${contSessionId}] responses continuation rejected (status=${upstreamResult.response.status}) — re-anchoring with a full CREATE resend within the same request (#9392)`);
                // Same abort gate + swallow shape as the overflow resend above:
                // if the client already left, or the retry transport itself
                // fails, the buffered 404 below still answers the request
                // verbatim rather than a transport fault replacing the upstream
                // verdict (#9392 review, MAJOR-2).
                if (!clientAbort.signal.aborted) {
                    try {
                        // #9568 (review M4, same rationale as the overflow hook):
                        // typed egress faults surface; only unexpected/transport
                        // errors keep the #9392 degrade.
                        const refolded = await continuationRefold().catch((err) => {
                            if (isEgressPlaneFault(err)) throw err;
                            return null;
                        });
                        if (refolded) {
                            const retryBody = typeof refolded.body === "string" ? scrubLoneSurrogatesOnWire(refolded.body) : refolded.body;
                            const retried = await fetchWithTimeout(upstreamUrl, { ...init, body: await finalizeEgress(retryBody) }, undefined, clientAbort.signal);
                            upstreamResult.clearTimer();
                            if (retried.response.ok) {
                                wireBody = retryBody; // the accepted body is the next wire base
                                upstreamResult = retried;
                                prepared = refolded.prepared;
                                log("info", `[${contSessionId}] responses continuation self-heal accepted — upstream chain re-anchored (full CREATE)`);
                            } else {
                                // The re-anchored CREATE was rejected too — pass the
                                // latest error through, buffered so the error path reads
                                // it verbatim.
                                const retryText = retried.response.body
                                    ? await readStreamToBuffer(retried.response.body).then(body => body.toString("utf8"), () => "")
                                    : "";
                                upstreamResult = {
                                    ...retried,
                                    response: new Response(retryText, {
                                        status: retried.response.status,
                                        statusText: retried.response.statusText,
                                        headers: new Headers(retried.response.headers),
                                    }),
                                };
                            }
                        }
                    } catch (err) {
                        // #9568 (review M4): typed egress faults surface; only
                        // unexpected errors keep the #9392 degrade — the most
                        // recent buffered rejection answers below.
                        if (isEgressPlaneFault(err)) throw err;
                    }
                }
            }
        }
    }
    // Release the inbound-only request state before consuming a potentially long
    // response — but ONLY after BOTH self-heal consumers have run: the #9392
    // continuation re-anchor above (it may already have re-anchored
    // upstreamResult — the destructuring below reads that fresh state) and the
    // #9338 in-band overflow block below (its recovery runs the same #1195
    // refold and needs this state alive). wireBody still owns retry/echo data
    // either way.
    let { response: upstream, clearTimer: clearUpstreamTimer } = upstreamResult;
    let respHeaders: Record<string, string> = {};
    const collectRespHeaders = (response: Response): Record<string, string> => {
        const out: Record<string, string> = {};
        const connNamed = connectionNamedHeaders(response.headers.get("connection") ?? undefined);
        response.headers.forEach((v, k) => {
            const lower = k.toLowerCase();
            if (UPSTREAM_HOP_HEADERS.has(lower) || RESPONSE_ONLY_STRIP_HEADERS.has(lower) || connNamed.has(lower)) return;
            out[k] = v;
        });
        return out;
    };
    respHeaders = collectRespHeaders(upstream);
    // #9338: a 2xx SSE response can carry the provider's context-overflow
    // verdict IN-BAND — an SSE error frame (`data: {"error":{...}}`) arriving
    // on an HTTP 200 stream before any text, reasoning or tool output. The
    // 400/413 branch above never sees that shape: the client gets a fatal
    // stream error, the #1195 refold never runs, and a session whose one-shot
    // preflight fold is already spent re-forwards the identical oversized body
    // on every retry (the reported loop). Peek the stream head (bounded) while
    // no client sees a byte: an explicit overflow with nothing substantive
    // forwarded arms the shrink and runs the SAME in-request refold ONCE. Only
    // a body that actually shrank is re-sent; after visible output the stream
    // is never replayed; an unrecoverable overflow answers with the upstream's
    // own error frames instead of an unchanged re-send.
    if (
        overflowRefold &&
        prepared?.session &&
        prepared.stream === true &&
        upstream.ok &&
        upstream.body &&
        (upstream.headers.get("content-type") ?? "").includes("text/event-stream") &&
        res.writable &&
        !res.writableEnded &&
        !res.destroyed &&
        !clientAbort.signal.aborted
    ) {
        const s = prepared.session;
        let refoldUsed = false;
        let passThrough = false;
        // #9338 review F2: a peeked stream the recovery REPLACES must be released
        // explicitly — dropping the Response would leave the rejected attempt's
        // reader locked until GC/abort (one leaked upstream connection per
        // recovery). `owned` is the peeked stream we currently hold; it is
        // cancelled on every path that does NOT hand the stream to the client.
        let owned: ReadableStream<Uint8Array> | null = null;
        const releaseOwned = async (): Promise<void> => {
            const stream = owned;
            owned = null;
            if (stream !== null) await stream.cancel().catch(() => { /* already closed */ });
        };
        for (;;) {
            const currentBody = upstream.body;
            if (currentBody === null) break;
            let peek: { stream: ReadableStream<Uint8Array>; overflow: ContextOverflowInfo | null };
            try {
                peek = await peekInbandSseOverflow(currentBody, INBAND_OVERFLOW_PEEK_BYTES, INBAND_OVERFLOW_PEEK_BUDGET_MS);
            } catch {
                break; // head unreadable — the normal pipes report the stream failure
            }
            // Rebuild the response around the replayed head so nothing is lost
            // when the stream is NOT ours to recover. The previous peeked stream
            // (if any) is replaced for good — release it before adopting this one.
            await releaseOwned();
            upstream = new Response(peek.stream, { status: upstream.status, statusText: upstream.statusText, headers: new Headers(upstream.headers) });
            if (peek.overflow === null) break;
            owned = peek.stream;
            armOverflowShrink(peek.overflow);
            const inbandWindow = peek.overflow.window ?? (s.stats.lastInputTokensSource === "overflow-arm" ? Math.floor(s.stats.lastInputTokens * 0.9) : undefined);
            // The rejected attempt is over either way (refold or verbatim
            // pass-through): stop its idle watchdog now.
            clearUpstreamTimer();
            if (refoldUsed) {
                log("warn", `[${s.id}] in-band context overflow on the refolded retry too — recovery did not converge; answering with the upstream's own error frames instead of looping (#9338)`);
                passThrough = true;
                break;
            }
            log("warn", `[${s.id}] upstream 200 SSE stream carried an in-band context overflow before any content (${peek.overflow.message.replace(/\s+/g, " ").slice(0, 200)}) — arming the shrink and refolding within this request (#9338)`);
            refoldUsed = true;
            let refolded: { body: string | Buffer; prepared: Prepared | null } | null;
            try {
                refolded = await overflowRefold(inbandWindow);
            } catch (err) {
                // owner 2026-12-22 rule 0: a typed hard fault is NOT degraded
                // into an in-band passthrough — it propagates to the error funnel.
                if (err instanceof EgressInvariantFaultError) throw err;
                if (err instanceof EgressFullTableLoadError) throw err;
                if (egressPlaneGateOn() && isEgressRecordingFault(err)) throw err;
                log("error", `[${s.id}] in-band context overflow: the in-flight refold failed (${err instanceof Error ? err.message : String(err)}) — forwarding the upstream's error frames verbatim (#9338)`);
                passThrough = true;
                break;
            }
            if (refolded === null) {
                log("warn", `[${s.id}] in-band context overflow: the refold produced an unchanged body (nothing foldable shrank the payload) — forwarding the upstream's error frames verbatim; compress older ranges with the compress tool or lower compress.modelContextLimit, then retry (#9338)`);
                passThrough = true;
                break;
            }
            const retryBody = typeof refolded.body === "string" ? scrubLoneSurrogatesOnWire(refolded.body) : refolded.body;
            let retried: Awaited<ReturnType<typeof fetchWithTimeout>>;
            try {
                retried = await fetchWithTimeout(upstreamUrl, { ...init, body: await finalizeEgress(retryBody) }, undefined, clientAbort.signal);
            } catch (err) {
                log("warn", `[${s.id}] in-band context overflow: the refolded re-send failed (${err instanceof Error ? err.message : String(err)}) — forwarding the upstream's error frames verbatim (#9338)`);
                passThrough = true;
                break;
            }
            // The retry replaces the rejected stream: release the rejected one.
            await releaseOwned();
            if (!retried.response.ok) {
                // Hand the retry's own rejection to the non-2xx path below.
                upstreamResult = retried;
                upstream = retried.response;
                clearUpstreamTimer = retried.clearTimer;
                respHeaders = collectRespHeaders(upstream);
                wireBody = retryBody;
                break;
            }
            // #1900: the accepted body is the next wire base; the refold's
            // Prepared carries the committed fold (same session).
            wireBody = retryBody;
            prepared = refolded.prepared;
            upstreamResult = retried;
            upstream = retried.response;
            clearUpstreamTimer = retried.clearTimer;
            respHeaders = collectRespHeaders(upstream);
            log("info", `[${s.id}] in-band context overflow — refolded and re-sent within the same request, upstream accepted (#9338)`);
        }
        if (passThrough) {
            // Nothing recoverable: answer with the upstream's own in-band error
            // frames. Handing the stream to the pipes instead would let the
            // loop's blind truncation retry re-send the identical oversized
            // body — the loop this recovery exists to break.
            releaseRequestInput?.();
            releaseRequestInput = undefined;
            overflowRefold = undefined;
            if (!res.headersSent) {
                if (prepared !== null) {
                    respHeaders["x-bili-session"] = prepared.session.id;
                    if (prepared.responseExtraHeaders !== undefined) Object.assign(respHeaders, prepared.responseExtraHeaders);
                }
                res.writeHead(upstream.status, respHeaders);
            }
            // `upstream.body` wraps `owned`; piping it transfers ownership, so
            // releaseOwned() must not run after this.
            const toClient = upstream.body;
            owned = null;
            if (toClient !== null) await pipeThrough(toClient, res);
            else res.end();
            markDirty(s);
            clearUpstreamTimer();
            return;
        }
        // Safety net for every other exit of the loop above (content frame found,
        // head error, retry adopted): never leave a rejected stream locked.
        await releaseOwned();
    }
    // No further overflow refold can run. Release its inbound-only state before
    // consuming a potentially long response; wireBody still owns retry/echo data.
    releaseRequestInput?.();
    releaseRequestInput = undefined;
    overflowRefold = undefined;
    if (opts.debug || egDebugRowId > 0) {
        const respLog: Record<string, string> = {};
        for (const [k, v] of Object.entries(respHeaders)) {
            const masked = maskHeaderForLog(k, v);
            respLog[k] = masked.length > 300 ? masked.slice(0, 300) + "..." : masked;
        }
        const responseHeaderJson = JSON.stringify(respLog);
        if (opts.debug) log("info", `[${prepared?.session.id ?? "unknown"}] ← upstream response headers: ${responseHeaderJson}`);
        if (egDebugRowId > 0) {
            try { getStore()?.egressOpLogStore()?.egDebugSetResponse(egDebugRowId, upstream.status, responseHeaderJson); } catch { /* evidence table */ }
        }
    }
    if (rawBase) {
        try {
            const hdrText = Object.entries(maskHeadersForLog(respHeaders))
                .map(([k, v]) => `${k}: ${v}`)
                .join("\n");
            const resPath = `${rawBase}-RES.txt`;
            fs.writeFileSync(resPath, `${upstream.status}\n${hdrText}\n`);
            log("info", `[debug] RAW response dump: ${resPath}`);
            gcDumpDirIfConfigured(path.dirname(rawBase));
        } catch (err) { logDumpFailure("RES dump", err); }
    }
    // P1.2: if the upstream returned a non-2xx (auth, rate-limit, context too
    // long, ...), do NOT route the error body through the SSE rewriter — it has
    // no SSE events and would be silently swallowed, leaving the client with
    // an empty stream and no idea why. Pass status + body through verbatim.
    // (writeHead is done HERE, only in the error branch, so we never double-
    // write headers when a later branch would also call writeHead.)
    if (!upstream.ok) {
        // Buffer the (small) error body so a context overflow can be detected:
        // when the configured window is wrong (e.g. the 200k fallback for an
        // unknown model on a relay) an upstream 400 is the only reliable signal
        // that the real window is smaller. Learn the window, arm an emergency
        // shrink for the next turn, then pass the error through verbatim. When
        // the #1195 same-request refold above already ran, this is the
        // passthrough of last resort (retry rejected / nothing foldable).
        let errBody: Buffer | null = null;
        if (upstream.body) {
            try {
                errBody = await readStreamToBuffer(upstream.body);
            } catch {
                errBody = null; // body consumed/broken — respond with status only
            }
        }
        if (prepared?.session && errBody) {
            const s = prepared.session;
            const errText = errBody.toString("utf8");
            const info = inspectContextOverflow(upstream.status, errText);
            if (info.isOverflow) {
                armOverflowShrink(info);
            } else if (isMarkerlessOverflowReject(upstream.status, errText)) {
                // #4452: a 413 IS the payload-size verdict, yet this body carries no
                // parseable marker, so bili's self-heal cannot engage from it — name that
                // here (+ the last meter reading) so a body-rewriting gateway's silent
                // starvation is diagnosable from the log rather than the opaque line
                // further down. Only 413 reaches this branch: an unmarked 400 is the
                // generic malformed/schema-rejected bucket across relays and says nothing
                // about size, so it is never diagnosed as overflow here (see
                // isMarkerlessOverflowReject).
                const est = s.stats.lastInputTokens > 0 ? s.stats.lastInputTokens : 0;
                const win = typeof s.metadata.effectiveContextLimit === "number" && s.metadata.effectiveContextLimit > 0 ? s.metadata.effectiveContextLimit : 0;
                const meterNote = est > 0 && win > 0 ? `; last settled input ~${Math.round(est)} vs effective window ${win}` : "";
                log("warn", `[${s.id}] ← upstream ${upstream.status} carries no parseable overflow marker (an intermediate gateway rewrote the payload-size rejection body?) — bili's overflow self-heal (refold / emergency-shrink / window-learn) CANNOT engage from this rejection${meterNote}; repeated at similar size = calibration-starved route (#4452)`);
            }
            // #762: learn strict-echo on the MAIN request path too. The loop-only
            // learner (src/loop/core.ts) never sees client-originated 400s, so a
            // first post-fold rejection left strictReasoningEcho unset — #651 kept
            // dropping reasoning and every following turn split again.
            // #2169: match BOTH field spellings — the chat wire says
            // reasoning_content, DeepSeek's Responses wire says reasoning_text.
            // #5495: DeepSeek's Anthropic-wire endpoint spells it content[].thinking.
            if (upstream.status === 400 && /reasoning_(?:content|text)|content\[\]\.thinking/i.test(errText)) {
                if (s.metadata.strictReasoningEcho !== true) {
                    s.metadata.strictReasoningEcho = true;
                    markDirty(s);
                    log("warn", `[${s.id}] upstream 400 mentions a reasoning echo field — learned strictReasoningEcho for this session (#684/#762/#2169); reasoning-drop disabled`);
                }
            }
        }
        // #604: relay/gateway 5xx — no usage report will arrive, so arm the
        // emergency shrink with a local estimate of the wire body we just sent
        // (see armFailureShrink for the deadlock this breaks). A generic relay
        // error carries no overflow marker or window number, so this is its only
        // self-heal path; a 5xx whose body DOES match an overflow marker was
        // already armed by the overflow path above, and armFailureShrink's
        // overflow-arm guard keeps this estimate from demoting that ceiling (#2484).
        if (prepared?.session && upstream.status >= 500) {
            armFailureShrink(prepared, log, `upstream ${upstream.status}`, outboundPayloadBreakdown(prepared, opts, route, req.url ?? "").armEstimate);
        }
        // #174: always log a non-2xx upstream response (status + request-id +
        // body snippet) — a 4xx/5xx with zero log trace is a diagnostic
        // black hole (issue #2).
        const errSid = prepared?.session.id ?? "unknown";
        const reqId = upstream.headers.get("x-request-id") ?? upstream.headers.get("request-id");
        const reqIdText = reqId ? ` request-id=${reqId}` : "";
        const bodyText = errBody ? new TextDecoder().decode(errBody) : "";
        let snippet = bodyText.slice(0, 600).replace(/\s+/g, " ").trim();
        if (bodyText.length > 600) snippet += " …";
        if (!snippet) snippet = "(no body)";
        // #4452: a relay that fans out to several targets answers a total failure
        // with ONE aggregate body whose real cause sits in the LAST attempt's
        // `details.error.message` — past the 600-byte snippet above, so the log
        // showed only "all targets failed". Append that single terminal cause
        // (bounded + credential-scrubbed by the helper; empty when absent, leaving
        // this line byte-identical to before). Read-only: no recovery decision
        // here depends on it.
        const terminalCause = rejectionDiagnosticSuffix(bodyText);
        loggerLog("warn", `[${errSid}] ← upstream ${upstream.status}${reqIdText}: ${snippet}${terminalCause}`);
        // #7537 (owner ruling 2026-11-22): local estimate-refusals are gone —
        // when the UPSTREAM itself rejects the body as too large, its verdict
        // is authoritative. bili logs its own measurement as evidence and marks
        // the response non-retryable via HEADERS so status-code-driven hosts
        // don't retry-loop an unchanged body the upstream already rejected
        // (burning rate limits). Log always; headers only for non-stream, not-
        // yet-sent responses. The upstream BODY passes through byte-identical:
        // verbatim pass-through is a pinned contract (#1195 B,
        // request-input-lifetime), so no body merge. The anti-loop protection
        // for the truly-doomed payload lives in preflight's evidence branch
        // (deterministic exhaustion against a proven wall → local 413 after
        // the arm stamps, #496/#767/#857).
        const SIZE_ERROR_RE = /request entity too large|payload.*too (large|big)|body too (large|big)|too many (tokens|messages|bytes)|exceeds? (the |a |your )?(maximum|limit|allowed|context)|context (length|window|size)|input is too long|maximum context length|token (limit|count|budget)|content is too long|message\[?s?\]?.*(too long|exceed)/i;
        const upstreamSizeVerdict = upstream.status === 413 || (upstream.status === 400 && SIZE_ERROR_RE.test(bodyText));
        if (prepared && upstreamSizeVerdict) {
            const sizeMeasured = measuredOutbound(prepared);
            const declaredWindow = typeof prepared.session.metadata.effectiveContextLimit === "number" && prepared.session.metadata.effectiveContextLimit > 0
                ? prepared.session.metadata.effectiveContextLimit
                : 0;
            const inboundBytes = typeof wireBody === "string" ? wireBody.length : wireBody ? wireBody.length : 0;
            log("warn", `[${errSid}] upstream size verdict ${upstream.status} (authoritative per #7537): bili measured outbound ~${sizeMeasured?.tokens?.toLocaleString("en-US") ?? "n/a"} TEXT tokens${sizeMeasured?.breakdown ? ` (${measuredBreakdownClause(sizeMeasured.breakdown)})` : ""}, inbound ${inboundBytes.toLocaleString("en-US")} bytes, effective window ${declaredWindow.toLocaleString("en-US")} (model=${prepared.model ?? "unknown"}); marking non-retryable via headers to stop host retry loops — the upstream body passes through verbatim`);
            if (!res.headersSent && req.method !== "GET" && req.method !== "HEAD") {
                respHeaders["x-bili-cause"] = "upstream-size";
                respHeaders["x-bili-retryable"] = "false";
            }
        } else if (
            prepared &&
            upstream.status === 400 &&
            !inspectContextOverflow(upstream.status, bodyText).isOverflow &&
            !/reasoning_(?:content|text)|content\[\]\.thinking/i.test(bodyText)
        ) {
            // #8509: a GENERIC 400 — no overflow marker (the #7537 size block above
            // did not fire) and not a reasoning-echo case. A relay that wraps the real
            // upstream error in an opaque message lands here: bili's self-heal cannot
            // engage (no marker to act on) and the body carries no size verdict, so this
            // is the only trace bili keeps of what it sent. The real cause is in the
            // relay's own logs / the raw request dump; log the measurement as evidence,
            // NOT a size verdict.
            const genMeasured = measuredOutbound(prepared);
            const genWindow = typeof prepared.session.metadata.effectiveContextLimit === "number" && prepared.session.metadata.effectiveContextLimit > 0
                ? prepared.session.metadata.effectiveContextLimit
                : 0;
            const genInboundBytes = typeof wireBody === "string" ? wireBody.length : wireBody ? wireBody.length : 0;
            log("warn", `[${errSid}] upstream 400 with no overflow marker and no size verdict — a generic malformed/schema rejection (#8509): the upstream rejected the body but the response carries no marker or size verdict to act on, so the cause is not encoded here — check the relay's own logs / the raw request dump for the real reason. bili measured outbound ~${genMeasured?.tokens?.toLocaleString("en-US") ?? "n/a"} TEXT tokens${genMeasured?.breakdown ? ` (${measuredBreakdownClause(genMeasured.breakdown)})` : ""}, inbound ${genInboundBytes.toLocaleString("en-US")} bytes, effective window ${genWindow.toLocaleString("en-US")} (model=${prepared.model ?? "unknown"}); NOT a size verdict — the upstream body passes through verbatim`);
        }
        if (prepared?.session && prepared.nudgeStampsBefore && upstream.status >= 400 && upstream.status < 500) rejectNudge(prepared.session, prepared.nudgeStampsBefore, upstream.status);
        // #4204: feed this send's FINAL verdict. A model-scoped KeyRing 429 is
        // selected only by its structured code plus exact request-model match;
        // keyring_all_limited and every ambiguous response remain account-wide.
        if (req.method !== "GET" && req.method !== "HEAD") {
            if (upstream.status === 429) {
                const modelScope = throttle429ModelScope(upstream.status, throttleModel, errBody);
                noteUpstreamThrottle429(upstreamUrl, headers, upstream.headers.get("retry-after"), Date.now(), modelScope, throttleProbeToken);
            } else {
                noteUpstreamThrottleResolved(upstreamUrl, headers, upstream.status, Date.now(), throttleModel, throttleProbeToken);
            }
        }
        // #762: persist the exact forwarded body on 4xx (env-gated: BILI_DUMP_4XX=1).
        if (upstream.status >= 400 && upstream.status < 500) {
            dumpRejectedBody(upstream.status, errSid, wireBody);
        }
        if (res.headersSent) {
            // #568: the preflight hold already committed 200 early — the status can no
            // longer change, so deliver the upstream failure in-band (protocol error
            // event for streams; verbatim error body under 200 otherwise).
            if (prepared?.stream) {
                emitStreamError(res, prepared.commandcode ? "commandcode" : prepared.protocol, `upstream HTTP ${upstream.status}: ${snippet}`, (m) => loggerLog("info", m), opts.streamErrorShape);
            } else {
                try { res.end(errBody ?? undefined); } catch { /* client gone */ }
            }
            clearUpstreamTimer();
            return;
        }
        const errHeaders: Record<string, string> = { ...respHeaders };
        // Drop the upstream framing headers unconditionally: when errBody is
        // present a fixed-length write replaces them, and when errBody is
        // null (broken body stream) the response ends with no body — a
        // content-length/transfer-encoding claiming bytes that never arrive
        // would leave the client on a broken response.
        delete errHeaders["content-length"];
        delete errHeaders["transfer-encoding"];
        res.writeHead(upstream.status, errHeaders);
        res.end(errBody ?? undefined);
        clearUpstreamTimer();
        return;
    }
    // 2xx path: now safe to commit the status + headers, then stream the body.
    // When the #568 hold already committed an early 200, the upstream's own
    // headers (x-request-id etc.) are dropped — informational only.
    if (!res.headersSent) {
        // #4082 negotiated-session protocol: surface the server's own session
        // id so a cooperating client can carry stable identity on retries and
        // model switches (fetch → response carries the id → later fetches send
        // it back). The dsh recall bridge does not need it (it learns at
        // beforeSend), but any client may adopt the header directly.
        if (prepared !== null) respHeaders["x-bili-session"] = prepared.session.id;
        // #5418: the prepare lane's own success-response headers (watermark seq stamp).
        if (prepared !== null && prepared.responseExtraHeaders !== undefined) Object.assign(respHeaders, prepared.responseExtraHeaders);
        res.writeHead(upstream.status, respHeaders);
    }
    // #4204: a resolved response preserves the existing account-hold recovery
    // signal and clears only the matching model hold.
    if (req.method !== "GET" && req.method !== "HEAD") noteUpstreamThrottleResolved(upstreamUrl, headers, upstream.status, Date.now(), throttleModel, throttleProbeToken);
    // #3376: idle prompt-cache keepalive — snapshot the EXACT accepted bytes
    // and arm the TTL-refresh timer. Pipeline-prepared requests only
    // (passthrough stays out of scope); internally gated to anthropic-wire
    // POSTs and never throws into the response path.
    if (prepared) {
        noteSuccessfulForward({
            sessionId: prepared.session.id,
            protocol: prepared.protocol,
            reqMethod: req.method ?? "",
            sidePassthrough: prepared.sidePassthrough === true,
            resignLane: resignCtx !== undefined,
            wireBody: typeof wireBody === "string" ? wireBody : undefined,
            upstreamUrl,
            headers,
            dispatcher,
            routes: opts.routes,
        });
    }
    if (!upstream.body) {
        res.end();
        clearUpstreamTimer();
        if (prepared?.resetAfterSuccess) {
            log("warn", `[${prepared.session.id}] native compact response had no body; rebase NOT scheduled`);
        } else if (req.method !== "HEAD") {
            // #821: a 2xx with a null body (e.g. upstream answered 204/304) is a
            // SILENT empty response — the client receives zero SSE chunks and
            // reports an "empty stream" with no trace in the log. Name it.
            // HEAD is excluded: a HEAD response carries no body by definition
            // (RFC 9110 §9.3.2), so a 200 HEAD with a null body is normal, not
            // the #821 anomaly — health probes (e.g. HEAD /api/hello) would
            // otherwise log a warn on every request (#7072).
            loggerLog("warn", `[${prepared?.session.id ?? "unknown"}] ← upstream ${upstream.status} returned a null body; responding empty to client`);
        }
        return;
    }
    // #1647: hold the client across streaming-phase silence — upstream pings
    // swallowed by the rewrite/strip pipes, buffered rounds (see
    // beginStreamKeepalive). SSE only: comment injection is framing-safe only
    // where the body is an event stream. Self-clears on res close.
    if (
        prepared?.stream === true &&
        (upstream.headers.get("content-type") ?? "").includes("text/event-stream")
    ) {
        beginStreamKeepalive(res, prepared.session.id, log);
    }
    // #1536: origin of the URL fetched for THIS request — cache-invalidation
    // attribution identity shared by the plugin pipes below and the compress
    // loop further down (proxyUrl is the routing CONNECT-proxy, not the
    // endpoint; the outer upstreamOrigin is the configured route target).
    let targetOrigin: string | undefined;
    try { targetOrigin = new URL(upstreamUrl).origin; } catch { targetOrigin = undefined; }
    let dumpRaw: Promise<void> | undefined;
    // #7666: three-level resolved degenerate-retry budget (global → provider →
    // model), shared by every plugin strip pipe below (plugin-mode streamed,
    // reset-after-success, title-gen).
    const degenerateRetryCfg = resolveCompress(opts.routes, upstreamUrl, throttleModel, opts.compress).degenerateRetry;
    // Plugin mode: the agent's native loop owns the tool surface — pass the
    // response through VERBATIM (a model-emitted compress call must reach the
    // plugin untouched) while sniffing usage so lastInputTokens (the input to
    // the next nudge decision) keeps tracking reality. The one exception: the
    // opt-in #371 fake-completion backstop buffers + retries first, same as
    // proxy mode (#473).
    if (prepared?.pluginMode) {
        // m00885 provenance gate: the request body is where the kernel
        // injects its "[ACP absorb]" instruction, so only an absorb-instructed
        // request may have its whole-field tool-call prose dropped. wireBody
        // is the exact shipped bytes (string or Buffer — .includes(string)
        // works on both).
        const absorbInstructed = wireBody.includes(ABSORB_INSTRUCTION_MARKER);
        // m00885: the shipped request text doubles as the echo provenance — a
        // tool-call-shaped span the user asked to output verbatim sits in the
        // request, so an identical span in the response is an echo, not a
        // model-invented emission.
        const wireBodyText = typeof wireBody === "string" ? wireBody : wireBody.toString("utf8");
        // #3456: prime the phantom-attachment ledger with every attachment
        // identifier this request ships — the response-side scan treats
        // anything seen in requests as known (see src/phantom-attachment.ts).
        noteKnownAttachmentIds(prepared.session?.id, wireBodyText);
        // #411: clear the idle timer on every path — resolveFakeCompletion and
        // other failures still escape these pipes; without a finally each one
        // leaked a live idle timer. (#721/#2563: the SSE pipes themselves no
        // longer rethrow an upstream cut — they emit an in-band truncation
        // signal, or end raw for permitlist hosts that own the handling.)
        let clearFakeRetryTimer: (() => void) | undefined;
        try {
            let pluginBody = upstream.body as ReadableStream<Uint8Array>;
            // #1295: the JSONL wire has no fake-completion shape to detect —
            // its finish event IS the terminal frame.
            if (prepared.stream && !prepared.commandcode && maxFakeCompletionRetries() > 0) {
                // #1900: retry from wireBody — the exact bytes this request's main
                // attempt shipped (post wireTransform and any same-request re-send),
                // never the raw client body: upstream may have rejected those raw
                // bytes earlier in this session, and a 400'd hint would present the
                // fake completion. The agent owning compression does not change this:
                // the retry is a proxy→upstream HTTP call whose base must be what
                // upstream just accepted (aligned with the proxy lane below).
                const resolved = await resolveFakeCompletion(pluginBody, {
                    protocol: prepared.protocol,
                    wireBody,
                    upstreamUrl,
                    reqHeaders: buildForwardHeaders(headers), resign: applyResign,
                    proxyUrl,
                    signal: clientAbort.signal,
                    session: prepared.session,
                    log,
                    model: prepared.model ?? prepared.google?.model,
                });
                pluginBody = resolved.body;
                clearFakeRetryTimer = resolved.clearTimer;
            }
            // #2347: raw-dump twin of the tee below — this branch returns
            // before reaching it, so plugin-mode turns need their own.
            if (opts.dumpSse && prepared.stream && pluginBody) {
                const [a, b] = pluginBody.tee();
                pluginBody = a;
                dumpRaw = dumpStreamToFile(b, opts.dumpSse, `${Date.now()}-${safeSessionId(prepared.session.id)}-raw.sse`);
            }
            const googleJsonStream = prepared.protocol === "google" &&
                (upstream.headers.get("content-type") ?? "").includes("application/json");
            if (prepared.stream && !googleJsonStream) {
                // #2328: what the pipes know about the upstream HTTP response —
                // first attempt's status/content-type (a resolveFakeCompletion
                // re-send is not reflected; the pipes' own diag says which
                // retry budget was spent instead).
                const upstreamMeta: UpstreamMeta = {
                    status: upstream.status,
                    contentType: upstream.headers.get("content-type") ?? undefined,
                    requestId: upstream.headers.get("x-request-id") ?? upstream.headers.get("request-id") ?? undefined,
                    opencodeLogId: upstream.headers.get("x-opencode-log-id") ?? undefined,
                    cfRay: upstream.headers.get("cf-ray") ?? undefined,
                };
                // #2346: intrinsic runaway-enumeration terminator for the plugin-streamed
                // body (the incident lane). Applied after any fake-completion buffering so
                // both the live and replayed paths are guarded; byte-verbatim otherwise.
                // Sits AFTER the #2347 plugin-lane tee on purpose: the dump twin must
                // observe the raw upstream bytes even when the guard aborts them.
                pluginBody = wrapStreamWithRunawayGuard(pluginBody, (v) => {
                    log("error", `[${prepared.session.id}] output-side runaway guard tripped (${v.reason}; ${JSON.stringify(v.detail)}) — aborting upstream stream`);
                    clientAbort.abort();
                });
                if (prepared.commandcode) {
                    // #1295: bare JSONL events — no SSE framing, no [DONE]; the
                    // pipe strips render tags from the two prose fields only.
                    await pipePluginJsonlWithStrip(
                        pluginBody,
                        res,
                        prepared.session,
                        (msg) => log("info", `[${prepared.session.id}] ${msg}`),
                    );
                    completion.done = true; // #8970: JSONL strip has no reply hook
                } else if (prepared.protocol === "responses") {
                    // #732/#821 applies to this pipe too (#871): the agent's own
                    // body, held here with its URL and headers, is re-issued once
                    // when the turn completes with nothing visible.
                    await pipePluginResponsesWithStrip(
                        pluginBody,
                        res,
                        prepared.session,
                        (msg) => log("info", `[${prepared.session.id}] ${msg}`),
                        makeContinuationRefetch({
                            protocol: "responses",
                            body,
                            model: throttleModel ?? prepared.google?.model,
                            upstreamUrl,
                            reqHeaders: buildForwardHeaders(headers), resign: applyResign,
                            proxyUrl,
                            dispatcher,
                            signal: clientAbort.signal,
                            log,
                            label: prepared.session.id,
                            nudges: degenerateRetryCfg?.nudges,
                        }),
                        targetOrigin,
                        absorbInstructed,
                        wireBodyText,
                        upstreamMeta,
                        reply,
                        hostOwnsTruncationRecovery,
                        degenerateRetryCfg?.maxAttempts,
                    );
                } else {
                    // #732/#821: the plugin pipe re-issues the agent's own body
                    // once when a turn ends with nothing visible (the render-tag
                    // echo case) — it holds the URL and headers, this is where
                    // they live.
                    await pipePluginChatWithStrip(
                        pluginBody,
                        res,
                        prepared.protocol,
                        prepared.session,
                        (msg) => log("info", `[${prepared.session.id}] ${msg}`),
                        makeContinuationRefetch({
                            protocol: prepared.protocol,
                            body,
                            model: throttleModel ?? prepared.google?.model,
                            upstreamUrl,
                            reqHeaders: buildForwardHeaders(headers), resign: applyResign,
                            proxyUrl,
                            dispatcher,
                            signal: clientAbort.signal,
                            log,
                            label: prepared.session.id,
                            nudges: degenerateRetryCfg?.nudges,
                        }),
                        targetOrigin,
                        absorbInstructed,
                        wireBodyText,
                        upstreamMeta,
                        reply,
                        opts.streamErrorShape,
                        hostOwnsTruncationRecovery,
                        degenerateRetryCfg?.maxAttempts,
                        opts.degenerateTurn,
                    );
                }
            } else {
                await pipePluginJson(pluginBody, res, prepared.session, prepared.protocol, targetOrigin, absorbInstructed, wireBodyText, reply);
            }
        } finally {
            clearUpstreamTimer();
            // #2347: finish the dump before the turn closes — its value is the
            // full upstream tail, which the client may have stopped reading early.
            try { if (dumpRaw) await dumpRaw; }
            finally { clearFakeRetryTimer?.(); }
        }
        return;
    }
    if (prepared && prepared.protocol === "responses" && prepared.stream && !prepared.sidePassthrough && !prepared.compressInjected) {
        const sse = (upstream.headers.get("content-type") ?? "").includes("text/event-stream");
        if (sse) {
            let reqModel: string | undefined;
            try {
                const wb = typeof wireBody === "string" ? wireBody : wireBody.toString("utf8");
                const parsed = JSON.parse(wb) as Record<string, unknown>;
                if (typeof parsed.model === "string") reqModel = parsed.model;
            } catch { /* non-JSON body: guard stays off */ }
            const rg = resolveCompress(opts.routes, upstreamUrl, reqModel, opts.compress).reasoningGuard;
            if (rg && reasoningGuardEngages(rg)) {
                log("info", `[reasoning-guard] engaged model=${reqModel ?? "?"} session=${prepared.session?.id ?? "-"}`);
                await runReasoningGuard({
                    firstResponse: upstream,
                    clearFirstTimer: clearUpstreamTimer,
                    upstreamUrl,
                    reqHeaders: buildForwardHeaders(headers), resign: applyResign,
                    dispatcher,
                    originalBody: wireBody,
                    signal: clientAbort.signal,
                    res,
                    config: rg,
                    log: (msg) => log("info", msg),
                });
                completion.done = true; // #8970: guard completed the turn
                return;
            }
        }
    }
    // #371: detect + retry a fake completion for every non-plugin streaming
    // response (any turn, not just compress-injected). Buffering is required:
    // the retry re-requests before the client sees the fake completion.
    let responseBody: ReadableStream<Uint8Array> = upstream.body;
    let clearFakeRetryTimer: (() => void) | undefined;
    // #411: every body-consuming path below must clear the upstream idle timer
    // even when it throws (client abort / upstream cut) — previously an abort
    // skipped the trailing clearUpstreamTimer and leaked a live idle
    // timer plus its socket for the full window.
    try {
        // #1295: commandcode streams terminate with their own finish event —
        // no fake-completion shape exists to buffer-and-retry (#371 off).
        if (prepared !== null && prepared.stream && !prepared.commandcode && !prepared.zed && !prepared.sidePassthrough && maxFakeCompletionRetries() > 0) {
            // #1900: retry from wireBody — the exact bytes this request's main
            // attempt shipped (post wireTransform and any same-request re-send),
            // never the raw client body: upstream may have rejected those raw
            // bytes earlier in this session, and a 400'd hint would present the
            // fake completion instead of a corrected turn.
            const resolved = await resolveFakeCompletion(upstream.body, {
                protocol: prepared.protocol,
                wireBody,
                wrapBody: v1Active ? v1Wrap : undefined,
                upstreamUrl,
                reqHeaders: buildForwardHeaders(headers), resign: applyResign,
                proxyUrl,
                signal: clientAbort.signal,
                session: prepared.session,
                log,
                model: prepared.model ?? prepared.google?.model,
            });
            responseBody = resolved.body;
            clearFakeRetryTimer = resolved.clearTimer;
        }
    // #2347: dump the FINAL upstream body for every prepared streaming turn,
    // regardless of rewriter branch — the previous tee sat INSIDE the useRewriter
    // branch, so non-injected turns never dumped (the plugin lane above has its
    // own twin tee before its early return). Must stay AFTER resolveFakeCompletion
    // (it replaces responseBody wholesale; teeing earlier dumps the discarded
    // stream) and BEFORE the branch split.
    if (opts.dumpSse && prepared !== null && prepared.stream && responseBody) {
        const [a, b] = responseBody.tee();
        responseBody = a;
        dumpRaw = dumpStreamToFile(b, opts.dumpSse, `${Date.now()}-${safeSessionId(prepared.session.id)}-raw.sse`);
    }
    // #3129: v1internal response envelope — unwrap upstream frames so every
    // branch below (compress loop, strip pipes, JSON rewriter) reads a standard
    // GenerateContentResponse, and wrap every frame written back to the client
    // (including bili's synthesized acp_status / Compressed markers) into the
    // {"response":...} envelope Antigravity's language_server requires.
    if (v1Active && prepared !== null) {
        installV1ResponseFramer(res);
        if (responseBody) responseBody = v1UnwrapStream(responseBody);
    }
    // We only rewrite when THIS request actually had the compress tool
    // injected (per-request). Non-injected requests (OpenAI title-gen
    // exclusion, ACP_NO_INJECT_TOOL, auto-mode classifier bypass) must NOT
    // enter the compress loop — but their chat SSE still gets render-tag
    // echo stripping (#460) below, so history-borne tags echoed in model
    // prose cannot leak to the client and amplify via its replay.
    const useRewriter =
        prepared !== null &&
        prepared.compressInjected &&
        prepared.processedMessages.length > 0;
    if (!useRewriter || prepared === null) {
        // #2328: pipes cite the first upstream response's HTTP identity.
        const upstreamMeta: UpstreamMeta = {
            status: upstream.status,
            contentType: upstream.headers.get("content-type") ?? undefined,
            requestId: upstream.headers.get("x-request-id") ?? upstream.headers.get("request-id") ?? undefined,
            opencodeLogId: upstream.headers.get("x-opencode-log-id") ?? undefined,
            cfRay: upstream.headers.get("cf-ray") ?? undefined,
        };
        if (prepared && prepared.zed) {
            // zed cloud wire: NDJSON response — raw byte passthrough, no
            // parsing, no usage accounting (request side is the only side bili
            // rewrites on this lane; an in-stream loop is structurally
            // unreachable, #3177 reasoning).
            await pipeThrough(responseBody, res);
            completion.done = true; // #8970: raw passthrough completed
        } else if (prepared && prepared.resetAfterSuccess) {
            const [toClient, toObserve] = responseBody.tee();
            const observed = observeResponsesTerminalState(toObserve, prepared.stream);
            const tagLog = (msg: string) => log("info", `[${prepared.session.id}] ${msg}`);
            // #460 residual: a native compaction turn is by definition the
            // compression-triggered one, so its context necessarily carries
            // render tags — its echoed prose is the likeliest leak of any
            // Responses stream. Same pipe as the non-injected branch below;
            // no session, so usage accounting stays off.
            if ((upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
                await pipePluginResponsesWithStrip(
                    toClient,
                    res,
                    undefined,
                    tagLog,
                    makeContinuationRefetch({
                        protocol: "responses",
                        body,
                        model: throttleModel ?? prepared.google?.model,
                        upstreamUrl,
                        reqHeaders: buildForwardHeaders(headers), resign: applyResign,
                        proxyUrl,
                        dispatcher,
                        signal: clientAbort.signal,
                        log,
                        label: prepared.session.id,
                        nudges: degenerateRetryCfg?.nudges,
                    }),
                    undefined,
                    undefined,
                    undefined,
                    upstreamMeta,
                    reply,
                    hostOwnsTruncationRecovery,
                    degenerateRetryCfg?.maxAttempts,
                );
            } else {
                await pipeThrough(toClient, res);
                completion.done = true; // #8970: raw passthrough completed
            }
            const terminal = await observed;
            if (terminal === "completed") {
                await withSessionLock(prepared.session, () => markNativeCompactionBoundary(prepared.session));
                log("info", `[${prepared.session.id}] native Responses compact completed; rebase scheduled for next Responses turn`);
            } else {
                log("warn", `[${prepared.session.id}] native compact response terminal=${terminal}; rebase NOT scheduled`);
            }
        } else if (prepared && prepared.commandcode && prepared.stream) {
            // #1295: bare JSONL response on a non-injected turn — same prose-only
            // strip pipe as plugin mode; no session (usage accounting stays off,
            // same rationale as the SSE branch below).
            const p = prepared;
            await pipePluginJsonlWithStrip(responseBody, res, undefined, (msg) => log("info", `[${p.session.id}] ${msg}`));
            completion.done = true; // #8970: JSONL strip has no reply hook
        } else if (
            prepared &&
            prepared.stream &&
            (upstream.headers.get("content-type") ?? "").includes("text/event-stream")
        ) {
            // #460: same strip pipes as plugin mode; byte-identical for
            // tag-free streams. No session is passed: usage accounting must
            // stay off here, or a title-gen call's tiny input_tokens would
            // clobber lastInputTokens and break compression triggering for
            // the main conversation (see pipePluginChatWithStrip docs).
            const p = prepared;
            const tagLog = (msg: string) => log("info", `[${p.session.id}] ${msg}`);
            if (p.protocol === "responses") {
                await pipePluginResponsesWithStrip(
                    responseBody,
                    res,
                    undefined,
                    tagLog,
                    makeContinuationRefetch({
                        protocol: "responses",
                        body,
                        model: throttleModel ?? p.google?.model,
                        upstreamUrl,
                        reqHeaders: buildForwardHeaders(headers), resign: applyResign,
                        proxyUrl,
                        dispatcher,
                        signal: clientAbort.signal,
                        log,
                        label: p.session.id,
                        nudges: degenerateRetryCfg?.nudges,
                    }),
                    undefined,
                    undefined,
                    undefined,
                    upstreamMeta,
                    reply,
                    hostOwnsTruncationRecovery,
                    degenerateRetryCfg?.maxAttempts,
                );
            } else {
                await pipePluginChatWithStrip(
                    responseBody,
                    res,
                    p.protocol,
                    undefined,
                    tagLog,
                    makeContinuationRefetch({
                        protocol: p.protocol,
                        body,
                        model: throttleModel ?? p.google?.model,
                        wrapBody: v1Active ? v1Wrap : undefined,
                        upstreamUrl,
                        reqHeaders: buildForwardHeaders(headers), resign: applyResign,
                        proxyUrl,
                        dispatcher,
                        signal: clientAbort.signal,
                        log,
                        label: p.session.id,
                        nudges: degenerateRetryCfg?.nudges,
                    }),
                    undefined,
                    undefined,
                    undefined,
                    upstreamMeta,
                    reply,
                    opts.streamErrorShape,
                    hostOwnsTruncationRecovery,
                    degenerateRetryCfg?.maxAttempts,
                    opts.degenerateTurn,
                );
            }
        } else if (
            prepared &&
            (upstream.headers.get("content-type") ?? "").includes("application/json")
        ) {
            // #460 residual: the non-streaming twin of the branch above. The
            // compress loop's JSON rewriters strip render tags from every round,
            // so a non-injected JSON response must not hand the model's echoes
            // back untouched. Same pipe as plugin mode; no session, so usage
            // accounting stays off for the same reason as above.
            await pipePluginJson(responseBody, res, undefined, prepared.protocol, undefined, undefined, undefined, reply);
        } else {
            await pipeThrough(responseBody, res);
            completion.done = true; // #8970: raw passthrough completed
        }
        // #2347: the raw-SSE dump is finished in the safety-net finally below —
        // an inline await here would be skipped when a pipe rejects.
        return;
    }
    const ctx: RewriteCtx = {
        core,
        config,
        messages: prepared.originalMessages,
        session: prepared.session,
        log: (msg: string) => log("info", `[${prepared.session.id}] ${msg}`),
        debug: opts.debug,
        lastNudge: prepared.nudge,
        // #9756: the turn's deferred egress batch — the fold booking
        // pre-flushes it before advancing the seq (rid-density fix).
        egressPendingHandle: prepared.egressPendingHandle,
    };
    if (prepared.stream) {
        // #2346: intrinsic runaway-enumeration terminator for the streamed response —
        // aborts the upstream and ends the stream cleanly when one message degenerates
        // into an unbounded marker flood. Forwards every byte verbatim otherwise.
        // Master moved the #2347 dump tee ahead of the branch split (it reassigns
        // responseBody), so the guard wraps the post-tee body: the dump twin still
        // observes raw upstream bytes even when the guard aborts them.
        responseBody = wrapStreamWithRunawayGuard(responseBody, (v) => {
            log("error", `[${prepared.session.id}] output-side runaway guard tripped (${v.reason}; ${JSON.stringify(v.detail)}) — aborting upstream stream`);
            clientAbort.abort();
        });
        // P1.1: wrap the rewriter loops in try/catch. If a rewriter throws
        // (decompress/search edge case, JSON.parse failure, fetch abort),
        // emitStreamError sends a protocol-appropriate error + finish so the
        // client ends cleanly instead of seeing a bare truncated stream.
        try {
            const parsedReq = JSON.parse(typeof body === "string" ? body : body.toString("utf8"));
            const reqHeaders = buildForwardHeaders(headers);
            const textProtocol = prepared.protocol === "responses" && !!prepared.responsesTextProtocol;
            // Same absorb gate as prepare*: the section only exists where the
            // tool is callable, keeping loop re-requests byte-consistent with
            // the first request (prefix-cache anchor).
            const absorbBlock = effectiveAbsorbBlock(prepared.pluginMode === true, config, opts.compress.absorb);
            // #9151: egress-on sessions force absorb OFF — same gate as prepare*
            // (the absorbed growth set is retired from the egress kstate residual,
            // so the feature must not run). Arm marker = session-level egress
            // commitment (KDD#25). Round-2 must strip absorb identically or the
            // loop re-request forks at the absorb section (prefix-cache break).
            const egMode = prepared.session.metadata["egressAuthority"] === true;
            const absorbActive = absorbBlock?.enabled === true && opts.compress.injectTool && !textProtocol && !egMode;
            // #9235: the round-2 re-render is a plane feed too — but it CANNOT arm
            // egressPlaneOn: prepared.originalMessages may carry pre-upgrade log
            // rows without ledgerSeq stamps, and arming would 500 the re-request on
            // them via the #9029 tripwire. emergencyTruncateDisabled gates the
            // truncate node ALONE (no clip, no latch replay) without the tripwires;
            // egMode is the same session-level signal the absorb guard above uses.
            const loopConfig = { ...config, absorb: absorbActive ? absorbBlock : undefined, reasoningBlank: prepared.reasoningBlank, emergencyTruncateDisabled: egMode ? true : undefined };
            // #9376: the round-2 system head is NO LONGER re-assembled here —
            // prepared.flowSystem (the flow-table row the steady path rendered,
            // or this turn's assembled head when no table served it) is handed
            // to the adapter and rendered as-is, byte-identical to the steady
            // wire by construction (#6922 F2 seam). The old dual assembly
            // (this file re-stitching compress/absorb/block-ops/boundary notes
            // into a systemPrompt) is deleted: one authority, no drift surface.
            const visibilityMarkers = resolveCompress(opts.routes, route?.rewrittenUrl, (parsedReq as { model?: string }).model ?? prepared.model, opts.compress).visibilityMarkers ?? true;
            // #1295: commandcode keeps the internal protocol "openai" (request
            // shape is openai-completions) but speaks bare JSONL on the wire.
            const adapter = prepared.commandcode
                ? createCommandcodeAdapter(parsedReq, absorbActive ? absorbToolName(loopConfig) : undefined, prepared.flowSystem)
                : pickAdapter(prepared.protocol, parsedReq, textProtocol, prepared.responsesProjection, prepared.anthropicSystem, absorbActive ? absorbToolName(loopConfig) : undefined, prepared.google, opts.streamErrorShape, prepared.anthropicCacheMarks, prepared.anthropicClientCacheControls, absorbActive, prepared.flowSystem, prepared.codexDeveloperSections);
            // #564/#2627: separator slots for the CURRENT round's body, refreshed
            // by each fold. The loop reads this through `ctx.separatorSlots` so the
            // continuity judge sees the same producer record prepare sees.
            let loopSeparatorSlots: readonly SeparatorSlot[] = [];
            const refreshFolded = async (current: CoreMessage[]): Promise<CoreMessage[]> => {
                return withSessionLock(prepared.session, async () => {
                    // #9403: the round-2 re-render baseline must live in the SAME id
                    // space the eg-on ledger mints. Under eg-on the codec leaves id-less
                    // inbound rows as "" (#8949 server-issued identity — the plane, not
                    // the codec, binds r<rid>), so prepared.originalMessages is ""-id
                    // while the fold was booked over r<rid>. Feeding ""-id rows to
                    // processTurn makes syncBlocks see no covered id -> freshFold=false
                    // and the freshly booked fold is deactivated mid-turn (seed dies at
                    // "has an active fold"). judgeBaseline is the stamped renderMsgs
                    // (r<rid> view) — the exact eg-on analogue of originalMessages. Gate
                    // on egMode so the eg-off path stays byte-identical (h_ ids).
                    const renderBaseline: CoreMessage[] = egMode
                        ? (prepared.judgeBaseline ?? prepared.originalMessages) as CoreMessage[]
                        : prepared.originalMessages;
                    // #422: mirror the prepare's fold with the post-compress state so
                    // the re-request shows the compression the model just performed.
                    // Records from this loop round (acp_loop_* namespace) ride on top
                    // so the model still sees its own compress call + result.
                    // #10210 (unified state-table render): under egress authority the
                    // round-2 re-request serves the BOOKED ledger bytes — the SAME
                    // source the steady path serves (serveFromLedger/rebuildCoreFromLog)
                    // — instead of re-rendering renderBaseline through processTurn. The
                    // old in-memory re-render stamped fresh acp tags (dir defaulted to
                    // req) over rows the ledger had booked dir=res, so every fold/no-op
                    // round rewrote the frozen prefix (one cache miss per compress). The
                    // compress receipt is booked as a durable row before this refresh
                    // (see runCompressLoop #10210), so it rides the served view and the
                    // next turn serves the identical bytes. The current loop round's
                    // own output (acp_loop_* reasoning/text) is not booked yet (deferred
                    // to res-done) and rides on top; the compress call/result frames are
                    // ephemeral and never booked (owner ruling 2027-01-03, #10297) — the
                    // carrier / receipt row IS the durable compression tail — so
                    // isCompressLoopFrame drops them here.
                    let viewed: BiliMessage[] = [];
                    let servedFromLedger = false;
                    if (egMode) {
                        const egStore = getStore()?.egressOpLogStore();
                        const egView = egStore?.egressStateView(prepared.session.id);
                        const served = egView ? rebuildCoreFromLog(egView) : null;
                        if (served !== null) {
                            servedFromLedger = true;
                            viewed = applyAbsorbView(served, prepared.session.state, loopConfig, effectiveTokenCount(prepared.session, served).tokens) as BiliMessage[];
                        }
                    }
                    if (!servedFromLedger) {
                        const turn = core.processTurn({
                            messages: renderBaseline,
                            state: prepared.session.state,
                            config: loopConfig,
                            // #1492 doctrine (secondary processTurn feeds): the round-2
                            // re-render must never light the kernel's emergency bands on
                            // an estimate-grade poison — e.g. a fake/zeroed usage report
                            // (lastInput=0 after the compress credit nets out) falls
                            // through to the inflated pre-fold estimate, arms
                            // emergency-truncate against a context the fold just
                            // shrank, and the truncation marker oscillates per fold
                            // cycle (round-2 truncated, next steady full) — a
                            // mid-history cache break on every fold (#1592 family).
                            // Usage-grade baselines pass through; estimate-grade reads
                            // as 0 ("unknown") and leaves the bands dark.
                            tokenCount: usageGradeInputBaseline(prepared.session),
                            renderTags: prepared.renderTags ?? "text-plus-tool-result",
                        });
                        prepared.session.state = turn.state;
                        // #1592-family seam: the absorb view must be fed by the SAME
                        // token-count source the steady prepare* paths use. Feeding
                        // raw lastInputTokens here made round-2 and the neighboring
                        // steady requests disagree across absorb.contextThresholdPct
                        // crossings — absorb prompts appeared/disappeared mid-history
                        // and broke the prefix cache on every fold while the
                        // threshold was being straddled (probe: cache-seam-probes).
                        viewed = applyAbsorbView(turn.messages, turn.state, loopConfig, effectiveTokenCount(prepared.session, turn.messages).tokens) as BiliMessage[];
                    }
                    const records = current.filter((m) => typeof m.id === "string" && m.id.startsWith("acp_loop_") && !isCompressLoopFrame(m));
                    // #9176: no host-side strip — the acp_summary anchor rides as the kernel emitted it.
                    // The main serve leg no longer strips either, so the folded round-2 and the steady
                    // path render the same bytes; nothing is dropped, so the #1548 byte-prefix concern
                    // (strip dropping the only cross-turn carrier) is moot.
                    const outBase = [...(viewed as BiliMessage[]), ...(records as BiliMessage[])] as BiliMessage[];
                    const out = outBase;
                    // [#1592] Mirror the steady path's per-wire post-processing EXACTLY:
                    // the reasoning blank (#9176: the kernel's reasoning-blank node, fed
                    // by prepared.reasoningBlank in the loopConfig above) already rode
                    // with turn.messages, and — only on the Responses wire — the
                    // run-ordering repair (#564). Applying the repair on
                    // chat/anthropic/google round-2s injected acp_turn_sep_* user
                    // messages and split assistant runs that the steady paths never
                    // emit, so the folded re-request and the very next client turn
                    // rendered one history with two different shapes and the byte prefix
                    // broke mid-history on every fold.
                    const dropped = out;
                    if (prepared.protocol === "responses") {
                        // #9403: ordering-repair run keys are message ids; the re-render
                        // baseline (renderBaseline) and the re-rendered view (dropped) must
                        // share an id space or the run map never matches. Under eg-on both
                        // are r<rid>; under eg-off both are h_ (renderBaseline===originalMessages).
                        const ordered = repairResponsesAssistantOrdering(dropped, renderBaseline);
                        // #564/#2627: the round-2+ body is built from THIS array, so
                        // re-minted separator positions must travel with it or the
                        // continuity judge reads a newly added marker as a mid-insertion.
                        loopSeparatorSlots = ordered.slots;
                        return ordered.messages;
                    }
                    loopSeparatorSlots = [];
                    return dropped;
                });
            };
            // #1455: loop-originated upstream responses (re-request/retries) are NOT covered by the outer tee above — they were invisible to ACP_DUMP_SSE until now.
            const loopDumpDir = opts.dumpSse;
            // #1843 L1: route identity for image-cost learning, resolved here —
            // the loop has no access to the provider route table. Same billing
            // upstream expression as outboundPayloadBreakdown.
            const loopBillingUpstream = route?.rewrittenUrl ?? (/^https?:\/\//i.test(req.url ?? "") ? req.url ?? undefined : opts.upstream);
            const loop = runCompressLoop(
                responseBody,
                { core, config, messages: prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages, compressMessages: (prepared.judgeBaseline ?? prepared.originalMessages) as CoreMessage[], session: prepared.session, egressPendingHandle: prepared.egressPendingHandle, reply, log: ctx.log, proxyUrl, skippedProxy, upstreamOrigin: targetOrigin, protocol: prepared.protocol, textProtocol, debug: opts.debug, refreshFolded, separatorSlots: () => loopSeparatorSlots, visibilityMarkers, dumpSse: loopDumpDir ? (name, stream) => dumpStreamToFile(stream, loopDumpDir, name) : undefined, imageLearn: { host: upstreamHost(loopBillingUpstream), fp: `${imageBillingFor(opts, loopBillingUpstream)}:${imageTokenCapFor(opts, loopBillingUpstream)}` } },
                parsedReq,
                // #3280: egress goes out enveloped via wireTransform, so every
                // round-2+ response comes back enveloped too — unwrap at the loop's
                // single adoption point or parseStream sees no candidates.
                { url: upstreamUrl, headers: reqHeaders, model: throttleModel, wireTransform, resign: applyResign, egress: (b) => runEgress(b, "loop", reqHeaders), responseStreamTransform: v1Active ? v1UnwrapStream : undefined },
                adapter,
                clientAbort.signal,
            );
            let protocolFragmentWarned = false;
            for await (const chunk of loop) {
                if (res.destroyed || res.writableEnded) break;
                {
                    const s = chunk.toString("utf8");
                    // #8920: the acp tag riding this reply stream is the record-time
                    // tag the compress loop prepends at the head of the content (it
                    // mints the rid on the first text chunk — see core.ts
                    // emitTextFrameLive) — an intentional tag, not an echo and not the
                    // retired #8759 serve-time re-stamp — so there is nothing to strip
                    // or echo-detect here. The tool-call XML fragment warning is
                    // independent of the acp tag and stays.
                    if (!protocolFragmentWarned && containsToolCallXmlFragment(s)) {
                        protocolFragmentWarned = true;
                        log("warn", `[${prepared.session.id}] [tag-echo] detected: ${prepared.protocol} response stream contains tool-call XML fragment (left untouched)`);
                    }
                }
                res.write(chunk);
                if (res.writableNeedDrain) {
                    await awaitDrain(res);
                }
                if (res.destroyed || res.writableEnded) break;
            }
            res.end();
        } catch (e) {
            // #9061 batch-3 (rule 0 — 兜底移除): an egress invariant fault or a
            // marked eg-mode reply-recording fault (fed here by core.ts:1777
            // ctx.reply?.save()) is a hard fault — never degrade it to an in-band
            // "stream error" frame, which attributes it to upstream/transport and
            // returns HTTP 200. Rethrow so the dispatch funnel answers 5xx with
            // egress attribution; headers are already sent, so the funnel just
            // ends the response + logs (emitStreamError is skipped).
            if (e instanceof EgressInvariantFaultError) throw e;
            // #9130 ruling: the full-table-load assertion is a hard fault — rethrow it
            // so the dispatch funnel answers 5xx with egress attribution, instead of
            // emitStreamError below degrading it to an in-band frame over HTTP 200.
            if (e instanceof EgressFullTableLoadError) throw e;
            if (egressPlaneGateOn() && isEgressRecordingFault(e)) throw e;
            emitStreamError(res, prepared.commandcode ? "commandcode" : prepared.protocol, (e as Error)?.message ?? String(e), (m) => log("error", `[${prepared.session.id}] ${m}`), opts.streamErrorShape);
        } finally {
            clearUpstreamTimer();
            if (dumpRaw) await dumpRaw;
            // #411: persist the final snapshot on every exit (see the
            // non-streaming twin below) — state may have mutated during
            // streaming (compress created a block, decompress deactivated one).
            markDirty(prepared.session);
        }
    } else {
        // Wrap the whole non-streaming branch in try/finally so the upstream
        // timer is always cleared and the session is always persisted — even
        // when arrayBuffer() throws (idle-timeout abort, connection reset). Without
        // this, a thrown arrayBuffer() leaks the timeout and skips markDirty(),
        // losing the persistence of any block this turn's compress created.
        try {
            // #3280: read responseBody, not upstream — in v1 mode the Round-1
            // unwrap above replaced responseBody with a TransformStream that
            // LOCKS upstream.body, so upstream.arrayBuffer() threw "Body is
            // unusable" and every non-streaming CloudCode turn responded 200
            // with an empty body. Non-v1 traffic is unaffected: both pre-branch
            // body swaps (fake-completion, dumpSse tee) are stream-gated, so
            // responseBody === upstream.body there. When v1Active, responseBody
            // is already the unwrapped standard shape (usageMetadata visible to
            // the accounting below); res.end hands the bare JSON to the v1
            // framer, which re-wraps it for the client.
            const buf = responseBody ? Buffer.from(await new Response(responseBody).arrayBuffer()) : Buffer.alloc(0);
            let text = Buffer.from(buf).toString("utf8");
            try {
                let json = JSON.parse(text) as Record<string, unknown>;
                if (prepared.protocol === "responses" && prepared.responsesTextProtocol) {
                    const requestBody = JSON.parse(typeof body === "string" ? body : body.toString("utf8")) as Record<string, unknown>;
                    const requestHeaders = buildForwardHeaders(headers);
                    const visibilityMarkers = resolveCompress(opts.routes, route?.rewrittenUrl, (requestBody as { model?: string }).model, opts.compress).visibilityMarkers ?? true;
                    json = await compressLoopResponsesJson(
                        json,
                        { core, config, messages: prepared.originalMessages, session: prepared.session, log: ctx.log, proxyUrl, textProtocol: true, visibilityMarkers, signal: clientAbort.signal },
                        requestBody,
                        { url: upstreamUrl, headers: requestHeaders, wireTransform, resign: applyResign, egress: (b) => runEgress(b, "loop", requestHeaders) },
                    );
                }
                // #5957: non-stream Anthropic runs the same proxy-tool loop as
                // the stream path — the one-shot rewriter alone ended the client
                // turn with the compress receipt (stop_reason end_turn) and the
                // model never saw the fold result. Terminal/mixed rounds fall
                // through to the one-shot rewriter below.
                if (prepared.protocol === "anthropic") {
                    const requestBody = JSON.parse(typeof body === "string" ? body : body.toString("utf8")) as Record<string, unknown>;
                    // #6003 phase 2: one header object shared by both the re-sign
                    // and the egress pipeline — a plugin-set header must land on
                    // the exact object the signature will cover.
                    const anthropicReqHeaders = buildForwardHeaders(headers);
                    json = await compressLoopAnthropicJson(
                        json,
                        ctx,
                        { proxyUrl, signal: clientAbort.signal },
                        requestBody,
                        { url: upstreamUrl, headers: anthropicReqHeaders, wireTransform, resign: applyResign, egress: (b) => runEgress(b, "loop", anthropicReqHeaders) },
                    );
                }
                // Capture upstream usage so tokenCount (which drives nudge +
                // emergency-truncate) reflects reality for non-streaming
                // sessions too. The streaming loops do this in their SSE
                // event handlers; without it here, lastInputTokens stays 0 for
                // any non-streaming session → compression never fires. Field
                // names differ per protocol:
                //   Anthropic: input_tokens / cache_read_input_tokens / output_tokens
                //   OpenAI: prompt_tokens / prompt_tokens_details.cached_tokens / completion_tokens
                //   Responses: input_tokens / input_tokens_details.cached_tokens / output_tokens
                //   Google: usageMetadata — promptTokenCount / cachedContentTokenCount /
                //     candidatesTokenCount + thoughtsTokenCount
                // usageTotals() normalizes the per-protocol semantics so
                // `total` is always the true context size (see util.ts).
                const rawUsage = prepared.protocol === "google" ? json.usageMetadata ?? json.usage : json.usage;
                const u = (rawUsage ?? {}) as Record<string, unknown>;
                const { total, cached, creation, context } = usageTotals(prepared.protocol, u);
                const out = usageOutputTotal(prepared.protocol, u);
                // #1547: settle through the shared path — stats AND the cache
                // ledger. Before this, this branch updated stats only, so
                // stream:false sessions produced zero ledger lines and were
                // invisible to /acp-cache, __bili/cache-report and the
                // invalidation attribution built on them (#1536).
                const reportedCached: number | null = typeof cached === "number" ? cached : null;
                const billed = typeof total === "number" ? total : 0;
                if (billed > 0 || reportedCached !== null) {
                    // Use the send-time capture; settlement is not another send.
                    // Model stamp (identity fast path): prepared.model is only
                    // populated on some lanes — fall back to the same
                    // body-derived derivation the throttle uses.
                    const settleModel = typeof prepared.model === "string" && prepared.model !== "" ? prepared.model
                        : typeof prepared.google?.model === "string" && prepared.google.model !== "" ? prepared.google.model
                        : typeof requestModelFromBody(wireBody, req) === "string" && requestModelFromBody(wireBody, req) !== "" ? requestModelFromBody(wireBody, req)
                        : undefined;
                    settleUsageReport(prepared.session, { total: billed, reportedCached, output: out, protocol: prepared.protocol, upstream: targetOrigin, creation, model: settleModel, context });
                    if (reportedCached !== null) warnCacheCollapse(prepared.session, billed, reportedCached);
                    const hitPct = reportedCached !== null && billed > 0 ? Math.round((100 * reportedCached) / billed) : undefined;
                    loggerLog("info", `[${prepared.session.id}] [acp-usage] input=${billed} ${hitPct === undefined ? "(no cache report)" : `cached=${reportedCached} (cache hit ${hitPct}%)`}${billed <= 0 ? " (zero-total: lastInputTokens kept)" : ""}`);
                } else {
                    diagnoseSuccessWithoutUsage(prepared.session, "proxy-json");
                    releaseNudgeHold(prepared.session);
                }
                if (typeof out === "number") {
                    prepared.session.stats.outputTokens += out;
                    // #4899: output USD billed at the stamped price, in lockstep with the token counter.
                    billOutputUsage(prepared.session, out);
                }
                if (prepared.protocol === "openai") {
                    await withSessionLock(prepared.session, () => rewriteOpenaiJsonResponseAsync(json, ctx, clientAbort.signal));
                } else if (prepared.protocol === "responses") {
                    await withSessionLock(prepared.session, () => rewriteResponsesJsonResponseAsync(json, ctx, clientAbort.signal));
                } else if (prepared.protocol === "google") {
                    await withSessionLock(prepared.session, () => rewriteGoogleJsonResponseAsync(json, ctx, clientAbort.signal));
                } else {
                    await withSessionLock(prepared.session, () => rewriteJsonResponseAsync(json, ctx, clientAbort.signal));
                }
                // Side requests (title/compaction/etc.) carry reply=undefined
                // (the createHandoffReply gate above), so captureHandoffJson is
                // a no-op for them — only main-conversation replies are captured.
                captureHandoffJson(reply, prepared.protocol, json);
                // save() mints the reply's rid and records the captured row in the
                // flow table. #8759 retired the OLD serve-time wire stamp (a
                // look-ahead re-stamp with constructive bugs — #8856); #8920 puts a
                // tag back on the wire, but a DIFFERENT one: the record-time tag
                // minted into the flow-table row by save(), extracted from those
                // exact stamped bytes — derived from the correct record-time stamp,
                // NOT a serve-time re-stamp.
                reply?.save();
                // #8920: carry that record-time acp tag back to the client so it
                // can read each message's rid off the response (#8915 positions
                // messages by rid instead of branch length). Per the owner's
                // decision the tag is spliced verbatim into the head of the reply
                // content (not a side field); the host strips it when rendering.
                const acpCitationTag = reply?.citation();
                if (acpCitationTag != null && acpCitationTag !== "") prependAcpTagToWire(json, prepared.protocol, acpCitationTag);
                // #9036: append the wire anchor (the reply's LAST booked ledger
                // row, ANY content type) so the client's echoed body gives the
                // incremental probe a fork point that tracks the ledger — a
                // tool-call / reasoning ending included. Same record-time
                // discipline as the citation tag; a frame this codec does not
                // recognise simply does not carry the anchor (no corruption).
                const egressAnchor = reply?.anchorTag();
                if (egressAnchor != null) appendAnchorToWire(json, prepared.protocol, egressAnchor);
                res.end(JSON.stringify(json));
            } catch (err) {
                // #8856 (review P2-3): the owner's citation-tag assertion is a hard
                // fault — rethrow so the dispatch funnel answers it loudly instead of
                // downgrading to the raw upstream dump below. Every other error keeps
                // the pre-#8856 best-effort behavior.
                if (err instanceof EgressInvariantFaultError) throw err;
                // #9130 ruling: the full-table-load assertion is a hard fault — propagate,
                // never the raw-upstream 200 dump below (mirrors the streaming twin above).
                if (err instanceof EgressFullTableLoadError) throw err;
                // 2026-12-22 (rule 0 — 兜底移除, owner ruling "eg mode: failure is
                // failure", #9061 batch-3): an eg-mode egress recording fault is a
                // hard fault — rethrow so the dispatch funnel answers it loudly
                // (5xx), never the silent raw upstream dump below. Marked at the
                // throw site (save()) so only egress faults land here, not genuine
                // upstream/codec errors (which keep the pre-batch best-effort dump).
                if (egressPlaneGateOn() && isEgressRecordingFault(err)) throw err;
                // #9072-H2: the raw dump below used to be SILENT — any error in the
                // usage-settle / ledger-save / wire-anchor / citation chain dropped
                // this turn from the ledger while the client still got a clean 200,
                // with zero log. Rule 0 forbids a silent fallback: log the degraded
                // turn loudly (naming what was skipped) so a ledger miss is visible
                // to operators, THEN serve the raw upstream. Beyond the two hard
                // faults above (invariant rethrow, eg recording-fault rethrow),
                // everything else is best-effort + log, not best-effort + silence.
                loggerLog("error", `[${prepared.session.id}] [relay-json] response finalize failed — serving RAW upstream; this turn is NOT booked in the ledger (usage settle / ledger save / wire anchor / citation tag skipped): ${err instanceof Error ? err.message : String(err)}`);
                res.end(text);
            }
        } finally {
            clearUpstreamTimer();
            // #411: persist even when arrayBuffer() throws (client cancel /
            // connection reset) — the comment above promised this, but
            // markDirty sat outside the try and was skipped on the throw path.
            markDirty(prepared.session);
        }
    }
    } finally {
        // #411 safety net: clears on every exit — the early returns above, the
        // rewriter throws, and the fall-through completion. The rewriter paths
        // clear earlier in their own finallys (double-clear is idempotent);
        // this one must sit at the very end so clearing never happens while a
        // live stream still needs the external-abort listener.
        clearUpstreamTimer();
        // #2347: finish the raw-SSE dump before the turn closes — its value is
        // the full upstream tail, which the client may have stopped reading
        // early. Idempotent where the rewriter lane already awaited it in its
        // own finally; this covers the non-rewriter branch's throw paths too.
        try { if (dumpRaw) await dumpRaw; }
        finally { clearFakeRetryTimer?.(); }
    }
}

// #9338: how much of a 2xx SSE head bili buffers before it stops looking for an
// in-band context-overflow frame. The peek stops at the FIRST substantive
// content frame, so a healthy stream pays one chunk of latency at most; the cap
// only bounds a stream that keeps sending non-content frames.
const INBAND_OVERFLOW_PEEK_BYTES = 64 * 1024;
// #9338 (review F1/F3): the peek HOLDS the inbound request state (the #4753
// release fires only after the recovery decision), so its wait is bounded in
// wall-clock time as well as bytes. The bound is deliberately far below any
// client idle timeout (undici 300 s, SSE keep-alive 15 s+) and covers the shape
// it exists for: an over-window gateway answers an error frame with (or right
// after) the response headers. A provider that sends only role/ping frames and
// then thinks past the budget pays a ≤2 s header delay and keeps every existing
// behaviour (headers, then the normal keep-alive arming), never a held MB body
// for the whole TTFT. Bounded waits never become an inbound-state leak.
const INBAND_OVERFLOW_PEEK_BUDGET_MS = 2_000;

/** #9338: classify ONE SSE `data:` payload for the in-band overflow peek.
 *  Deliberately conservative: only frames positively recognised as carrying no
 *  client-visible content are "inert", and only an explicit error envelope is an
 *  error — everything else counts as content, so the peek can never mistake a
 *  visible output frame for an empty head (never replay after visible output). */
function classifySseDataPayload(payload: string): { substantive: boolean; errorText: string | null } {
    if (payload === "" || payload === "[DONE]") return { substantive: false, errorText: null };
    let json: unknown;
    try { json = JSON.parse(payload); } catch { return { substantive: true, errorText: null }; }
    if (json === null || typeof json !== "object" || Array.isArray(json)) return { substantive: true, errorText: null };
    const obj = json as Record<string, unknown>;
    // Error envelopes: OpenAI chat/responses `{error:{...}}`, Anthropic `{type:"error",error:{...}}`.
    const err = obj.error;
    if (err !== undefined && err !== null) {
        return { substantive: false, errorText: typeof err === "string" ? err : JSON.stringify(err) };
    }
    if (obj.type === "error") return { substantive: false, errorText: JSON.stringify(obj) };
    // OpenAI Chat Completions chunk: content lives in choices[].delta
    // (content / reasoning_content / reasoning / tool_calls / function_call) or
    // in a non-stream choices[].message. Role-only, finish_reason-only and
    // usage-only chunks carry nothing the client renders.
    if (Array.isArray(obj.choices)) {
        for (const choice of obj.choices) {
            if (choice === null || typeof choice !== "object") return { substantive: true, errorText: null };
            const c = choice as Record<string, unknown>;
            if (c.message !== undefined) return { substantive: true, errorText: null };
            const delta = c.delta;
            if (delta === undefined || delta === null) continue;
            if (typeof delta !== "object") return { substantive: true, errorText: null };
            const d = delta as Record<string, unknown>;
            for (const key of ["content", "reasoning_content", "reasoning", "tool_calls", "function_call", "audio", "refusal"]) {
                const v = d[key];
                if (v === undefined || v === null || v === "") continue;
                if (Array.isArray(v) && v.length === 0) continue;
                return { substantive: true, errorText: null };
            }
        }
        return { substantive: false, errorText: null };
    }
    // Anthropic framing frames carry no visible content — EXCEPT a block start
    // that already names what the client is about to track. A `tool_use` /
    // `server_tool_use` start carries the tool id + name, and a start that ships
    // initial text is content: both are output, not framing (review F5).
    if (obj.type === "content_block_start") {
        const block = obj.content_block;
        if (block !== null && typeof block === "object") {
            const b = block as Record<string, unknown>;
            const blockType = typeof b.type === "string" ? b.type : undefined;
            if (blockType !== undefined && blockType !== "text" && blockType !== "thinking" && blockType !== "redacted_thinking") {
                return { substantive: true, errorText: null };
            }
            if (typeof b.text === "string" && b.text.length > 0) return { substantive: true, errorText: null };
            if (typeof b.thinking === "string" && b.thinking.length > 0) return { substantive: true, errorText: null };
        }
        return { substantive: false, errorText: null };
    }
    // Anthropic framing frames (no visible content yet).
    if (obj.type === "message_start" || obj.type === "ping" || obj.type === "message_delta" || obj.type === "message_stop" || obj.type === "content_block_stop") {
        return { substantive: false, errorText: null };
    }
    return { substantive: true, errorText: null };
}

/** #9338: peek an HTTP 200 SSE stream's head for an in-band context-overflow
 *  error that arrives before any substantive output. Returns the verdict plus a
 *  stream that replays every peeked byte followed by the untouched remainder,
 *  so the caller can either hand it to the normal pipes (no recovery) or cancel
 *  it (recovery). Never consumed past the first content frame.
 *
 *  `budgetMs` bounds the WALL-CLOCK wait (review F1/F3): the caller holds the
 *  inbound request state until this returns, so a provider that stays silent
 *  after the response headers must not hold it for the whole TTFT. On expiry the
 *  peek simply reports "no overflow" and the stream continues with whatever is
 *  still pending — one in-flight read is preserved and reused by the replay
 *  stream, so no byte can be lost across the cut. */
async function peekInbandSseOverflow(
    stream: ReadableStream<Uint8Array>,
    budgetBytes: number,
    budgetMs: number,
): Promise<{ stream: ReadableStream<Uint8Array>; overflow: ContextOverflowInfo | null }> {
    const reader = stream.getReader();
    const chunks: Buffer[] = [];
    const decoder = new TextDecoder();
    const deadline = Date.now() + budgetMs;
    let kept = 0;
    let pendingText = "";
    let finished = false;
    let headError: unknown = null;
    let overflow: ContextOverflowInfo | null = null;
    // One in-flight read at most: a budget expiry leaves it pending and the
    // replay stream picks it up, which keeps every byte accounted for.
    let pendingRead: ReturnType<typeof reader.read> | null = null;

    const inspectLine = (line: string): "content" | "overflow" | "inert" => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) return "inert";
        const payload = trimmed.slice(5).trim();
        const { substantive, errorText } = classifySseDataPayload(payload);
        if (substantive) return "content";
        if (errorText !== null) {
            const info = classifyOverflowText(errorText);
            if (info.isOverflow) {
                overflow = info;
                return "overflow";
            }
            return "content";
        }
        return "inert";
    };

    const readOrExpire = (): Promise<{ kind: "timeout" } | { kind: "read"; result: Awaited<ReturnType<typeof reader.read>> }> => {
        const readPromise = pendingRead ?? reader.read();
        pendingRead = readPromise;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return Promise.resolve({ kind: "timeout" });
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve({ kind: "timeout" }), remaining);
            timer.unref?.();
            readPromise.then(
                (result) => { clearTimeout(timer); resolve({ kind: "read", result }); },
                (error) => { clearTimeout(timer); reject(error); },
            );
        });
    };

    try {
        scan: for (;;) {
            const outcome = await readOrExpire();
            if (outcome.kind === "timeout") break;
            pendingRead = null;
            const next = outcome.result;
            if (next.done) {
                finished = true;
                break;
            }
            const value = next.value;
            if (!value || value.byteLength === 0) continue;
            const chunk = Buffer.from(value);
            chunks.push(chunk);
            kept += chunk.byteLength;
            pendingText += decoder.decode(chunk, { stream: true });
            for (;;) {
                const nl = pendingText.indexOf("\n");
                if (nl === -1) break;
                const line = pendingText.slice(0, nl);
                pendingText = pendingText.slice(nl + 1);
                if (inspectLine(line) !== "inert") break scan;
            }
            if (kept >= budgetBytes) break;
        }
    } catch (error) {
        // A head read failure is the normal stream-failure path: replay what was
        // buffered, then surface the same failure through the replay stream.
        headError = error;
    }

    const replay = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            chunks.length = 0;
        },
        async pull(controller) {
            if (headError !== null) {
                try { reader.releaseLock(); } catch { /* already released */ }
                controller.error(headError);
                return;
            }
            if (finished) {
                try { reader.releaseLock(); } catch { /* already released */ }
                controller.close();
                return;
            }
            try {
                const next = pendingRead !== null ? await pendingRead : await reader.read();
                pendingRead = null;
                if (next.done) {
                    finished = true;
                    try { reader.releaseLock(); } catch { /* already released */ }
                    controller.close();
                    return;
                }
                controller.enqueue(next.value);
            } catch (error) {
                finished = true;
                pendingRead = null;
                try { reader.releaseLock(); } catch { /* already released */ }
                controller.error(error);
            }
        },
        async cancel(reason) {
            finished = true;
            pendingRead = null;
            try { await reader.cancel(reason); } catch { /* already closed */ }
            finally { try { reader.releaseLock(); } catch { /* already released */ } }
        },
    });
    return { stream: replay, overflow };
}

// #371: buffer the raw upstream response, detect a fake completion (tool-call
// XML, no real tool block), and — bounded per turn and per session — re-request
// upstream with a corrective hint. Returns the body to stream to the client
// (the retry's response when a retry recovered, else the original). The session
// streak (metadata.fakeCompletionStreak) counts consecutive fake-completion
// turns: it gates retries (skip once >= cap) and resets to 0 on a clean turn.
// #1900 contract: `wireBody` must be the EXACT bytes this request's main attempt
// shipped upstream (post wireTransform — compat roles / output steering /
// dropFields / chain stamp — and post any same-request re-send such as the #552
// role hop or the #1195 overflow refold). The hinted retry derives from the base
// upstream just accepted; pre-transform client bytes may have been rejected
// earlier in the same session, which would 400 the hint and present the fake
// completion to the user.
async function resolveFakeCompletion(
    stream: ReadableStream<Uint8Array>,
    opts: {
        protocol: WireProtocol;
        wireBody: string | Buffer;
        upstreamUrl: string;
        reqHeaders: Record<string, string>;
        proxyUrl?: string;
        signal: AbortSignal;
        session: Session;
        log: (level: string, msg: string) => void;
        /** #5390: target model name — lets the google-wire part-order normalize
         *  skip the WC-018 text-first reorder for Claude models. */
        model?: string;
        /** #1884: re-sign the retry body before it hits the wire (armed
         *  re-sign lane only; undefined on unsigned traffic). */
        resign?: (headers: Record<string, string>, body: string | Buffer) => void;
        /** #3280: v1internal egress re-wrap — wireBody above is the INNER
         *  request (the hint needs top-level contents), so the hinted retry
         *  must go back out inside the CloudCode envelope. */
        wrapBody?: (body: string | Buffer) => string | Buffer;
    },
): Promise<{ body: ReadableStream<Uint8Array>; clearTimer?: () => void }> {
    const buffered = await bufferStreamIfFits(stream, fakeBufCap());
    // An incomplete inspection cannot classify this turn or change its streak.
    if (!Buffer.isBuffer(buffered)) return { body: buffered };
    let buffer = buffered;
    const max = maxFakeCompletionRetries();
    const sid = opts.session.id;
    const priorStreak = (opts.session.metadata.fakeCompletionStreak as number | undefined) ?? 0;
    if (max > 0 && priorStreak < max && isFakeCompletion(opts.protocol, buffer.toString("utf8"))) {
        for (let attempt = 1; attempt <= max && !opts.signal.aborted; attempt++) {
            const hinted = injectFakeCompletionHint(opts.protocol, opts.wireBody, opts.model);
            if (hinted === null) break;
            const wireHinted = opts.wrapBody ? opts.wrapBody(hinted) : hinted;
            opts.log("warn", `[${sid}] fake completion (tool-call XML, no tool block); retry ${attempt}/${max} with corrective hint`);
            let r: Awaited<ReturnType<typeof fetchWithTimeout>>;
            try {
                opts.resign?.(opts.reqHeaders, wireHinted);
                r = await fetchWithTimeout(
                    opts.upstreamUrl,
                    {
                        method: "POST",
                        headers: opts.reqHeaders,
                        body: wireHinted,
                        ...(opts.proxyUrl ? { dispatcher: proxyDispatcher(opts.proxyUrl) } : {}),
                    },
                    undefined,
                    opts.signal,
                );
            } catch (e) {
                opts.log("warn", `[${sid}] fake-completion retry failed: ${String(e)}; presenting original`);
                break;
            }
            let handedOff = false;
            try {
                if (!r.response.ok || !r.response.body) {
                    opts.log("warn", `[${sid}] fake-completion retry rejected (HTTP ${r.response.status}); presenting original`);
                    break;
                }
                const retried = await bufferStreamIfFits(r.response.body, fakeBufCap());
                if (!Buffer.isBuffer(retried)) {
                    handedOff = true;
                    return { body: retried, clearTimer: r.clearTimer };
                }
                buffer = retried;
            } finally {
                if (!handedOff) r.clearTimer();
            }
            if (!isFakeCompletion(opts.protocol, buffer.toString("utf8"))) break;
        }
    }
    const stillFake = isFakeCompletion(opts.protocol, buffer.toString("utf8"));
    opts.session.metadata.fakeCompletionStreak = stillFake ? priorStreak + 1 : 0;
    markDirty(opts.session);
    return { body: bufferToStream(buffer) };
}
