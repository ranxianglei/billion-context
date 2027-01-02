import {
    hideConsumedCompressCalls,
    type CompressionCore,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import type { HandoffReply } from "../server/handoff-response.js";
import type { EgressPendingTurn } from "../server/egress-pending.js";
import { estimateCoreMessages } from "../preflight.js";
import { estimateWireOverhead } from "../server/budget.js";
import { handleAcpStatus } from "../acp-status.js";
import { STATUS_REPORT_CLOSE, STATUS_REPORT_OPEN } from "../acp-panel.js";
import { credentialFingerprint, generationParamFp, handleAcpCache, lastForwardedBody, noteForwardedBody, noteForwardedImageFacts, settleUsageReport } from "../cache-ledger.js";
import { billOutputUsage } from "../billing.js";
import { maybeJudgeContinuity } from "../invariant-judge.js";
import type { SeparatorSlot } from "../server/responses-ordering.js";
import { countImagesInParsedBody, countImagesInRawBody } from "../image-tokens.js";
import { diagnoseSuccessWithoutUsage, lastCompressSuffix, releaseNudgeHold, withSessionLock, type Session } from "../session.js";
import type { BiliMessage, GooglePart } from "acp-kernel/wire";
import { coreToAnthropic } from "acp-kernel/wire";
import {
    parseCompressInput,
    ABSORB_TOOL_NAME,
    COMPRESS_TOOL_NAME,
    READ_ORIGINAL_IMAGE_TOOL_NAME,
    RULE_TOOL_NAME,
} from "../compress-tool.js";
import { effectiveAbsorbConfig, executeAbsorb, isProxyToolFor } from "../absorb.js";
import { effectiveRulesEnabled, executeRule } from "../rules-feature.js";
import { executeReadOriginalImage } from "../image-rescale.js";
import { recordThreadTail } from "../server/thread-tracking.js";
import { recordResponsesWireTail } from "../server/responses-delta-lane.js";
import { applyRanges } from "../stream.js";
import { applyConfiguredCompression } from "../external-summary-compress.js";
import { recordCompressAttempt } from "../compress-result.js";
// #10210: a compress receipt (no-op / failed) is booked as a durable ledger row
// so the round-2 re-request and every later turn serve the SAME bytes from the
// state table — the unified state-table render (no ephemeral in-memory receipt
// that the next turn silently replaces with the model reply).
import { preFlushEgressPendingForFold } from "../egress-fold-booking.js";
import { recordEgressGenerationOrphanEx, recordEgressGenerationPairEx, type EgressSourceMsg } from "../storage/egress-record.js";
import { getStore } from "../persist.js";
import { executeAcpRetire, executeAcpRestore, executeAcpRewrite, effectiveBlockOpsConfig } from "../acp-block-ops.js";
import { executeSearchContextTarget, resolveDecompress } from "../decompress-shared.js";
import { toolFail, toolOk, type ProxyToolResult } from "../proxy-tool-result.js";
import { fetchWithRetry, UpstreamHttpError } from "../fetch-util.js";
import { noteUpstreamThrottle429, noteUpstreamThrottleResolved, throttle429ModelScope } from "../upstream-throttle.js";
import { classifyUpstreamFailure, type SkippedProxyInfo, type UpstreamFailureKind } from "../upstream-fail.js";
import { formatUpstreamError, proxyDispatcher } from "../upstream-proxy.js";
import { warnCacheCollapse } from "../cache-warn.js";
import { dumpRejectedBody } from "../error-dump.js";
import { DUMP_PLAINTEXT_BANNER } from "../dump-banner.js";
import { bodyDumpEnabled as knobBodyDumpEnabled } from "../knobs.js";
import { dumpsDir } from "../paths.js";
import { isStrictReasoningEcho, modelIdOf, normalizeStrictEchoBody } from "../strict-echo.js";
import { log as loggerLog } from "../logger.js";
import { promptInputTotal, type WireProtocol } from "../util.js";
import { DEGENERATE_RETRY_NUDGE } from "../degenerate-retry.js";
import { endsWithAnnouncement, endsWithDraftClose, lastUserSummaryInstruction, requestExpectsProseSummary } from "../degenerate-turn.js";
import { safePrefix, safeSuffix, scrubLoneSurrogateEscapesOnJson } from "../text-safe.js";

export const MAX_LOOP_ROUNDS = 10;

/** Keep the shared view's identity without expanding long histories into function arguments. */
function replaceMessages(target: CoreMessage[], source: readonly CoreMessage[]): void {
    if (target === source) return;
    target.length = 0;
    for (const message of source) target.push(message);
}

/** #5220: canonical signature of a failed proxy call — sorted-key JSON so
 *  argument-order noise doesn't defeat the repeat-detection set. Unparseable
 *  arguments fall back to the raw string (byte equality still catches the
 *  pathological identical-resubmit ping-pong the original #156 guard existed
 *  for). Takes the RAW model argument bytes (pr.arguments, per #3661/#156).
 */
export function failedCallSignature(name: string, argsJson: string): string {
    let norm = argsJson;
    try {
        const obj = JSON.parse(argsJson);
        if (obj !== null && typeof obj === "object" && !Array.isArray(obj)) {
            norm = JSON.stringify(
                Object.keys(obj as Record<string, unknown>).sort().reduce<Record<string, unknown>>((acc, k) => {
                    acc[k] = (obj as Record<string, unknown>)[k];
                    return acc;
                }, {}),
            );
        }
    } catch {
        /* keep raw */
    }
    return `${name}:${norm}`;
}

export function buildVisibilityMarker(toolName: string, result: string): string {
    const lines = result.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
    const failed = lines.some((l) =>
        l.includes("FAILED")
        || l.includes("not found")
        || l.includes("is required")
    );
    const icons: Record<string, string> = {
        compress: "📦",
        decompress: "📤",
        search_context: "🔍",
        acp_status: "📊",
        acp_retire: "🗄️",
        acp_restore: "♻️",
        acp_rewrite: "✂️",
        absorb: "🫧",
    };
    const icon = failed ? "❌" : (icons[toolName] ?? "📦");

    if (toolName === "acp_status") {
        // #2789: the status report is multi-line BY DESIGN — wrap the body in
        // the sentinel pair so replayed-history strips remove the WHOLE unit
        // (a line-granular strip left the 10–40 line report orphaned).
        return `\n${icon} [ACP] acp_status result:\n${STATUS_REPORT_OPEN}\n${result.trim()}\n${STATUS_REPORT_CLOSE}\n`;
    }

    const inner = (lines[0] ?? "").replace(/^\[/, "").replace(/\]$/, "").trim();
    // #9963 / #10014 (Bug C, visible receipt anchor): the compress fold receipt
    // carries a <bili-anchor> at the booked carrier's LIVE ledger rid — the
    // client's post-fold re-anchor cut point (#10014). It MUST ride the visible
    // 📦 receipt so the client persists it and cuts its next incremental resend
    // at a LIVE post-fold row. B#1's heading-only marker is intentionally
    // reversed for COMPRESS receipts (owner directive 2027-01-02): without a
    // visible anchor a fold + restart wedges the session at a retired anchor
    // (permanent 500, #9963). Other tools' hidden wire tags stay out.
    const anchorLine = toolName === COMPRESS_TOOL_NAME
        ? lines.find((l) => /^<bili-anchor rid="\d{1,15}"><\/bili-anchor>$/.test(l))
        : undefined;
    return anchorLine
        ? `\n${icon} [ACP] ${inner}\n${anchorLine}\n`
        : `\n${icon} [ACP] ${inner}\n`;
}

// #3302 (Ask 6): accumulate endpoint values from failed compress receipts and
// report the first endpoint that saw ≥2 distinct values — the probe-family
// signature. Pure so it is unit-testable without driving a full loop.
export function recordProbeFailures(
    probes: Map<string, Set<string>>,
    results: ReadonlyArray<{ name: string; result: string }>,
): { label: string; values: string[] } | null {
    for (const pr of results) {
        if (pr.name !== "compress") continue;
        for (const m of pr.result.matchAll(/(startId|endId)="(m\d+)"/g)) {
            const values = probes.get(m[1]) ?? new Set<string>();
            values.add(m[2]);
            probes.set(m[1], values);
        }
    }
    const probing = [...probes.entries()].find(([, values]) => values.size >= 2);
    return probing ? { label: probing[0], values: [...probing[1]] } : null;
}

// #413 follow-up: when the stream dies AFTER visible text has already been
// forwarded (final-report shape — heavy reasoning, then the answer starts,
// then the relay cuts), a blind re-fetch would make the client watch the
// answer regrow from scratch on top of the partial one. Instead, re-fetch
// once with a continuation nudge that quotes the forwarded tail and asks the
// model to pick up exactly where the text ended; the retry's output appends
// seamlessly to what the client already has. Ephemeral like #732: never
// committed to coreMessages/session state.
const TRUNCATION_CONTINUATION_TAIL_CHARS = 800;
const truncationContinuationNudge = (tail: string): string =>
    `[billion-context] Your previous response was cut off mid-transmission by a network failure before the stream could complete. The client already received the response up to and including this text:\n\n---\n${tail}\n---\n\nContinue the response seamlessly from exactly where that text ends (mid-sentence if necessary). Do not repeat any part of the received text and do not start over — just pick up where it stopped and finish the response.`;

function isLoopThinking(m: CoreMessage): boolean {
    return m.contentType === "reasoning" && typeof m.id === "string" && m.id.startsWith("acp_loop_");
}

function stripLoopThinking(messages: CoreMessage[]): CoreMessage[] {
    return messages.filter((m) => !isLoopThinking(m));
}

// #2501: evidence that this upstream SIGNS thinking blocks — the client's
// replayed request carries signed thinking in an assistant message (clients of
// a signing upstream persist every signed block and replay it verbatim; that
// replay is exactly what turns a missing signature into a 400). Scans the RAW
// client body, not ctx.messages: folded/compressed views may have dropped the
// old assistant turns long before the incident window, while the client always
// re-sends its full persisted history.
function bodyHasSignedThinking(body: Record<string, unknown>): boolean {
    const messages = body.messages;
    if (!Array.isArray(messages)) return false;
    for (const m of messages) {
        if (!m || typeof m !== "object" || (m as Record<string, unknown>).role !== "assistant") continue;
        const content = (m as Record<string, unknown>).content;
        if (!Array.isArray(content)) continue;
        for (const item of content) {
            if (!item || typeof item !== "object" || (item as Record<string, unknown>).type !== "thinking") continue;
            const sig = (item as Record<string, unknown>).signature;
            if (typeof sig === "string" && sig.length > 0) return true;
        }
    }
    return false;
}

// #1960: Anthropic's "cannot be modified" 400 means the latest assistant
// message we sent differs from its own original response in a thinking-family
// block. The degraded strip-retry cannot undo that — the message is still
// rewritten (e.g. a redacted_thinking block lost in rebuild), so the retry
// guarantees a second 400 plus a swapped error. Propagate the original error
// immediately; the NEXT client request carries the client's own faithful
// history, which is what recovers the session.
function isThinkingModifiedError(e: unknown): boolean {
    return e instanceof UpstreamHttpError && /cannot be modified/i.test(e.body);
}

// #5495: a "must be passed back" 400 (DeepSeek — reasoning_content on the chat
// wire, content[].thinking on its Anthropic-wire endpoint) means thinking is
// MANDATORY on this upstream. Stripping the replayed thinking and retrying
// guarantees a second 400 plus a swapped error; propagate the original instead.
function isReasoningRequiredError(e: unknown): boolean {
    return e instanceof UpstreamHttpError && /must be passed back/i.test(e.body);
}

// #10297/#10210: the durable ledger stub for a compress tool-call pair — fixed
// pointer args replacing the model's original (which carries the full fold
// summary; re-sending it every turn re-pays it and double-stores it, #10297).
// Single-line JSON in the shape compress accepts; no refs inside, so nothing
// downstream re-parses it as a fold candidate.
const COMPRESS_STUB_ARGS = `{"content":"[compress executed — archived in the block ledger; restore folded ranges with decompress]"}`;

function proxyToolResultFailed(result: string): boolean {
    // A successful compression receipt embeds the model-authored summary in later fingerprint
    // lines. That summary may legitimately quote an earlier FAILED tool result; only the status
    // line is authoritative for whether this tool call itself failed.
    return (result.trimStart().split("\n", 1)[0] ?? "").includes("FAILED");
}

// #1453 client-facing labels for transport failures that end the turn in-band.
// Deliberately kind-level only: raw error text can embed endpoint hostnames/IPs,
// which must never reach the client stream (the full masked chain goes to the
// server log via formatUpstreamError instead).
const TRANSPORT_FAILURE_LABELS: Record<UpstreamFailureKind, string> = {
    "client-abort": "aborted",
    "upstream-timeout": "upstream timeout",
    "upstream-headers-timeout": "upstream sent no first byte in time",
    "proxy-reset": "connection reset by an intermediate proxy",
    "upstream-reset": "connection reset by the upstream",
    "connect-refused": "connection refused",
    "connect-timeout": "connect timed out",
    "upstream-unreachable": "no route to the upstream",
    dns: "name resolution failed",
    tls: "TLS handshake failure",
    unknown: "network error",
};

function activeAbsorbToolName(session: Session, config: Config): string | undefined {
    const a = effectiveAbsorbConfig(session, config);
    return a?.enabled === true ? a.toolName ?? ABSORB_TOOL_NAME : undefined;
}

// #3661: the re-request below replays proxy-tool arguments into assistant.tool_calls;
// strict chat-template gateways crash server-side rendering of non-JSON arguments and
// 400 the whole continuation request, so the round dies before the model ever sees the
// rejection receipt — which also strands every recovery mechanism (#2146 breaker, nudge
// gating) behind a dead round until the session deadlocks. Unparseable args replay this
// valid-JSON placeholder instead; the raw bytes stay in `arguments` for #156 repeat
// detection and the log above.
const MALFORMED_PROXY_TOOL_ARGS_REPLAY = '{"_bili":"model produced non-JSON tool-call arguments; replaced with this valid placeholder so the continuation request stays parseable — see the tool result"}';

export interface LoopCtx {
    core: CompressionCore;
    config: Config;
    messages: CoreMessage[];
    /** View handed to applyCompression (see RewriteCtx.compressMessages). */
    compressMessages?: CoreMessage[];
    /** #9740: plugin-channel fold marker — see RewriteCtx.skipCarrierBooking.
     *  Set by the plugin tool handler (handlePluginTool); the compress path
     *  then filters the fold's acp_summary carrier rows out of the egress
     *  booking (the compress pair in the client's history carries the
     *  summary). */
    skipCarrierBooking?: boolean;
    session: Session;
    reply?: HandoffReply;
    /** #9756: this request's deferred egress-batch handle (the relay lanes
     *  plumb it from Prepared.egressPendingHandle). The fold booking
     *  (bookEgressCompressFold via applyRanges) pre-flushes it BEFORE
     *  advancing the op-log seq, so the turn's stamped rids land instead of
     *  being CAS-dropped and skipped forever. */
    egressPendingHandle?: EgressPendingTurn;
    log: (msg: string) => void;
    proxyUrl?: string;
    /** #2809: diagnostic-only — the proxy the auto chain would have picked
     *  while default-direct mode ran this session's upstream directly. Names
     *  itself in re-request transport-failure logs like the outer forward does. */
    skippedProxy?: SkippedProxyInfo;
    /** #1536: origin (scheme://host) of the LLM endpoint this loop forwards to
     *  — part of the cache-invalidation target identity (rotating relays busts
     *  the prefix even for the same model+wire). Distinct from proxyUrl, which
     *  is the routing CONNECT-proxy, not the target. */
    upstreamOrigin?: string;
    textProtocol?: boolean;
    debug?: boolean;
    /** #422: host hook that re-runs the kernel fold (processTurn) on the
     *  original messages with the CURRENT session state, re-attaching this
     *  loop's round records. Called after a successful compress so the
     *  re-request reflects the compression the model just performed instead
     *  of the pre-compress view (stale view = model sees zero effect + a
     *  finished deliverable → wraps up and stops). */
     refreshFolded?: (current: CoreMessage[]) => CoreMessage[] | Promise<CoreMessage[]>;
    /** #564/#2627: producer-recorded ordering-separator slots for the CURRENT
     *  round's body, read fresh for each continuity check. Round 2+ bodies are
     *  built from the fold this loop just materialized, so their separators are
     *  minted here rather than by prepare; without this the continuity judge
     *  would read a newly added marker as a mid-insertion. */
    separatorSlots?: () => readonly SeparatorSlot[] | undefined;
    /** #564/#2627: the core list `separatorSlots` indexes into, as rendered into
     *  this round's wire. Read together with the slots so the judge maps producer
     *  identity to a final wire index instead of searching the array. */
    // Which wire protocol produced the usage the loop records. Needed to
    // compute the true context total correctly (Anthropic reports
    // input_tokens as NEW-only; OpenAI/Responses report the TOTAL).
    protocol?: WireProtocol;
    /** #862: when `false`, suppress the 📦/❌ ACP visibility markers emitted
     *  after proxy tool executions — both the marker line streamed to the
     *  client (`emitMarker`) and the orphan marker message re-injected into
     *  rebuilt history. Default (undefined) keeps markers on. Paired
     *  tool-call/tool-result messages are unaffected. */
    visibilityMarkers?: boolean;
    /** #1455: tee loop-originated upstream responses (re-request and every
     *  retry fetch) to raw SSE files — the outer request's ACP_DUMP_SSE tee
     *  only covers the FIRST response, so an internal re-request that dies
     *  silently left zero bytes on disk to diagnose. Name is decided here;
     *  the callback must be best-effort (never throw into the stream path). */
    dumpSse?: (name: string, stream: ReadableStream<Uint8Array>) => void;
    /** #1843 L1: route identity for image-cost learning, resolved by the host
     *  at loop setup (the loop has no access to the provider route table):
     *  host = upstream hostname, fp = `${billing}:${cap}` fingerprint. When
     *  present, each sent round captures its image facts alongside the body. */
    imageLearn?: { host: string; fp: string };
}

export interface RequestOptions {
    url: string;
    /** Exact request model when this wire carries it in a URL/envelope instead of the body. */
    model?: string;
    headers: Record<string, string>;
    /** Final-stage wire transform (e.g. compat.roles role rewrite, #552).
     *  Applied to every outgoing body this loop re-sends — truncation retry,
     *  degraded retry, rebuilt rounds — so re-sent bodies carry the same
     *  compat the initial forward() applied. Returns the body to serialize. */
    wireTransform?: (body: Record<string, unknown>) => Record<string, unknown>;
    /** #3280: ingress counterpart of wireTransform — applied to every
     *  loop-originated response stream at the single adoption point
     *  (adoptUpstream) so round-2+ consumers parse the STANDARD wire shape
     *  even though egress went out dialect-wrapped (the v1internal envelope
     *  nests candidates under .response). undefined for non-dialect traffic. */
    responseStreamTransform?: (stream: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>;
    /** #1884: re-sign every re-sent body before it hits the wire (armed
     *  re-sign lane only; undefined on unsigned traffic). Each round rebuilds
     *  the body, so a signature computed for an earlier round is stale. */
    resign?: (headers: Record<string, string>, body: string | Buffer) => void;
    /** #6003 phase 2: user egress-transform pipeline hook for the compress-loop
     *  lane's own re-requests / round-2+ rebuilds. Pre-bound by the host with the
     *  session context (stage "loop"); returns the (possibly rewritten) outbound
     *  body. Runs BEFORE resign so the signature covers
     *  the shipped bytes. undefined when unconfigured — exact no-op. */
    egress?: (body: string | Buffer) => Promise<string | Buffer>;
}

// #1960: one round's assistant message parts, in STREAM order. The rebuilt
// latest assistant message must match the upstream response byte-for-byte
// (Anthropic verifies thinking-family blocks verbatim), so reasoning
// segments, text runs and redacted_thinking blocks are recorded as they
// arrive instead of being re-laid out as [reasoning…, text, tool…].
type RoundPart =
    | { kind: "reasoning"; text: string; signature: string }
    | { kind: "text"; text: string; rawGooglePart?: GooglePart }
    | { kind: "redacted"; data: string }
    // #3158: a Gemini part whose only payload is a thoughtSignature (no text,
    // no functionCall). Recorded in stream order so a proxy-tool rebuild puts
    // it back on the re-request at its position.
    | { kind: "standalone_signature"; signature: string };

export type ParsedStreamEvent =
    // rawHandled: the adapter carries this delta in another event's complete
    // frame (or buffers that frame until tool settlement). Keep accounting it,
    // but do not synthesize a second client frame in continuation rounds.
    | { kind: "text"; delta: string; raw?: Buffer; rawHandled?: boolean; rawGooglePart?: GooglePart }
    // round2-hold: withheld marks a reasoning PAYLOAD the adapter kept off the
    // client wire (bili-owned round ≥ 2 on a signing upstream — see
    // ParseStreamOpts.upstreamSignsThinking). It still feeds the loop's
    // accounting (re-request rebuild, stats) but must NEVER be forwarded: the
    // adapter releases the real bytes itself, together with the signature, in
    // one burst — so a truncation before that signature leaves no client state.
    | { kind: "reasoning"; delta: string; raw?: Buffer; rawHandled?: boolean; signature?: string; blockEnd?: boolean; withheld?: boolean }
    // #1960: Anthropic redacted_thinking arrives whole in content_block_start
    // (opaque base64 `data`). The loop must rebuild it byte-exact in position
    // on re-request — Anthropic rejects modified thinking-family blocks — so
    // it is its own event instead of riding the (empty) reasoning seal.
    | { kind: "redacted_thinking"; data: string }
    // #3158: a Gemini part carrying ONLY a thoughtSignature (no text, no
    // functionCall). The adapter forwards it to the client itself; the loop
    // records it so a proxy-tool rebuild carries it back on the re-request —
    // dropped there, the rebuilt history loses the signature association.
    | { kind: "standalone_signature"; signature: string }
    | { kind: "tool_call"; name: string; callId: string; arguments: string; passthrough?: boolean; signature?: string }
    // #4072: cacheCreation carries the upstream's cache_creation breakdown
    // object (e.g. { ephemeral_5m_input_tokens }) verbatim — Anthropic puts it
    // in message_start, which the anthropic adapter forwards usage-neutral
    // (#1315), so only the synthetic terminal can deliver it to hosts that
    // derive their prompt-cache TTL from the breakdown.
    | { kind: "usage"; inputTokens?: number; outputTokens?: number; cachedTokens?: number; creationTokens?: number; declaredInclusive?: boolean; cacheCreation?: Record<string, unknown>; contextTokens?: number }
    // #1766: keys on the upstream terminal frame that bili does not model
    // (e.g. Anthropic's safeguard_results) — the loop replaces that frame with
    // a synthetic completion, so anything not carried here vanishes from the
    // client's view.
    | { kind: "done"; finishReason?: string; suppressCompletion?: boolean; truncated?: boolean; thinking?: boolean; terminalExtra?: Record<string, unknown> }
    | { kind: "error"; message: string }
| { kind: "diag"; level: "info" | "warn"; message: string }
    // #1455: stateless marks an inert keep-alive frame (anthropic ping) whose
    // forwarding creates no client-side stream state — a re-fetched response
    // may emit it again with no client-visible effect, so it must not bar the
    // #413 blind re-fetch (a ping-only truncated round was otherwise locked
    // out of the retry by "any forwarded byte").
    // #2501: thinkingStart marks the release of a held anthropic thinking
    // content_block_start — from this moment the block exists in the CLIENT'S
    // stream until its signature_delta arrives, so a truncation before the
    // signature bars every re-fetch on a signing upstream (see the gates).
    | { kind: "meta"; chunk: Buffer; firstRoundOnly?: boolean; stateless?: boolean; thinkingStart?: boolean };

export interface EmitCompletionOpts {
    finishReason?: string;
    usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number; creationTokens?: number; declaredInclusive?: boolean; cacheCreation?: Record<string, unknown>; contextTokens?: number };
    terminalExtra?: Record<string, unknown>;
}

export interface ToolCallEmit {
    name: string;
    callId: string;
    arguments: string;
    passthrough?: boolean;
    /** Protocol signature for the call part (Gemini thoughtSignature). A
     *  reconstructed functionCall replayed without it is rejected by Gemini 3,
     *  so it rides the call through to the re-request and to emitToolCall. */
    signature?: string;
}

export interface ExtractedTextTriggers {
    clean: string;
    calls: ToolCallEmit[];
}

/**
 * round2-hold: per-parse evidence the loop has about the upstream, handed to
 * adapters that must decide whether a payload is replay-safe (this tree: the
 * anthropic wire's signature-verified thinking).
 *
 * `upstreamSignsThinking` is true when the request's history carries a signed
 * thinking block (the client replayed one) OR an earlier round of this same
 * turn already observed a signature. Absent/false means "no evidence" — the
 * adapter must then keep its legacy live-forward behavior: an unsigned relay
 * has no signature contract to violate.
 */
export interface ParseStreamOpts {
    upstreamSignsThinking?: boolean;
}

export interface CompressLoopAdapter {
    buildRequest(
        coreMessages: CoreMessage[],
        requestBody: Record<string, unknown>,
    ): Record<string, unknown>;
    parseStream(upstream: ReadableStream<Uint8Array>, round: number, opts?: ParseStreamOpts): AsyncGenerator<ParsedStreamEvent>;
    emitText(delta: string): Buffer;
    // #8920: block/item-structured wires (anthropic, responses) assemble content
    // by block/item index, so a fresh emitText(tag) block would render AFTER the
    // text. This splices the record-time acp tag into the FIRST text delta frame so
    // it leads that block/item. Returns the modified frame, or null when `frame` is
    // not a splicable text delta (the caller then falls back to emitText). Stateless
    // wires (openai, google) omit it — their emitText(tag) leading frame already
    // renders first by arrival order.
    spliceTagIntoFirstText?(tag: string, frame: Buffer): Buffer | null;
    citeTextSnapshot?(frame: Buffer): Buffer;
    // #9470: REQUIRED (was optional). The #9036 wire anchor rides the
    // reasoning channel (folded thinking pane) — an adapter without this
    // would silently drop the anchor and break the incremental fork point,
    // so optionality is a rule-0 trap. All five adapters implement it
    // (openai reasoning_content, anthropic thinking block, google thought
    // part, responses reasoning summary item, commandcode reasoning-delta).
    emitReasoning(delta: string): Buffer;
    emitToolCall(call: ToolCallEmit): Buffer;
    emitMarker(toolName: string, result: string): Buffer;
    emitCompletion(opts?: EmitCompletionOpts): Buffer;
    emitError(message: string): Buffer;
    extractTextTriggers?(text: string): ExtractedTextTriggers;
    // #2701 (anthropic Threads only): the id of the LATEST upstream response
    // observed on the wire — the thread tail a re-request must continue from.
    // Undefined when the protocol has no server-side thread tail.
    threadTailId?(): string | undefined;
    // #2701: every response id observed this turn, in order (round 1's id
    // first, then one per internal round). The relay persists them so an
    // inbound continue targeting an id the proxy itself consumed can be
    // rewritten to the current tail.
    threadResponseIds?(): string[];
}

export async function executeProxyToolAsync(
    toolName: string, args: Record<string, unknown>, ctx: LoopCtx,
    callId?: string, rawArguments?: string, signal?: AbortSignal,
): Promise<ProxyToolResult> {
    // #3400: async because it reads the spilled original from disk. The result
    // carries the image bytes; the loop attaches them as an ephemeral carrier
    // message (see proxyResults below).
    if (toolName === READ_ORIGINAL_IMAGE_TOOL_NAME) return executeReadOriginalImage(args, ctx.session, (lvl, msg) => ctx.log(`[${lvl}] ${msg}`));
    if (toolName !== "compress") return executeProxyTool(toolName, args, ctx, callId, rawArguments);
    const input = typeof rawArguments === "string" && rawArguments.length > 0 ? rawArguments : args;
    const result = await applyConfiguredCompression(input, ctx, callId, signal);
    // #9570: record the attempt's outcome for the DB side (the session_ext
    // last-result record) — the tool-dispatch chokepoint the wire lanes
    // (loop + plugin handler) pass through. Refusals included: failure is a
    // table read from here on, never a receipt-text match.
    recordCompressAttempt(ctx.session, callId, result);
    return result;
}

export function executeProxyTool(
    toolName: string,
    args: Record<string, unknown>,
    ctx: LoopCtx,
    callId?: string,
    rawArguments?: string,
): ProxyToolResult {
    if (toolName === "compress") {
        // #1502: on strict-JSON.parse failure the caller passes the raw argument
        // string here — the kernel's lenient parser salvages fence/trailing-
        // comma/single-quote/truncated inputs that the degraded {} would drop.
        const input = typeof rawArguments === "string" && rawArguments.length > 0 ? rawArguments : args;
        const result = applyRanges(parseCompressInput(input, callId), ctx);
        // #9570: record the attempt's outcome (session_ext last-result).
        // DEFENSIVE TWIN of the record in executeProxyToolAsync above: the
        // async path returns early for compress and never delegates here, and
        // no in-tree caller dispatches compress through this sync entry — it
        // records so a future direct caller is covered too. If compress is
        // ever delegated here WITHOUT removing the async record, the attempt
        // double-writes.
        recordCompressAttempt(ctx.session, callId, result);
        return result;
    }
    if (toolName === "decompress") {
        return resolveDecompress(args, ctx);
    }
    if (toolName === "search_context") {
        return executeSearchContextTarget(args, ctx.core, ctx.session.id, ctx.session.state, ctx);
    }
    if (toolName === "acp_status") {
        return handleAcpStatus(args, ctx);
    }
    if (toolName === "acp_cache") {
        return handleAcpCache(ctx.session, args);
    }
    // #5765: block ops are opt-in (config.blockOps.enabled, default off) — a
    // stray call (stale prompt / hallucinated tool) gets the model-facing
    // "not enabled" receipt, never a silent state mutation.
    const blockOpsOn = effectiveBlockOpsConfig(ctx.session, ctx.config)?.enabled === true;
    if (toolName === "acp_retire") {
        if (!blockOpsOn) return toolOk("acp_retire is not enabled on this bili proxy (compress.blockOps.enabled is not true) — no blocks were retired.");
        return executeAcpRetire(args, ctx.session);
    }
    if (toolName === "acp_restore") {
        if (!blockOpsOn) return toolOk("acp_restore is not enabled on this bili proxy (compress.blockOps.enabled is not true) — no blocks were restored.");
        return executeAcpRestore(args, ctx.session);
    }
    if (toolName === "acp_rewrite") {
        if (!blockOpsOn) return toolOk("acp_rewrite is not enabled on this bili proxy (compress.blockOps.enabled is not true) — no summary was rewritten.");
        return executeAcpRewrite(args, ctx.session, ctx.config);
    }
    const absorb = effectiveAbsorbConfig(ctx.session, ctx.config);
    if (absorb?.enabled === true && toolName === (absorb.toolName ?? ABSORB_TOOL_NAME)) {
        return executeAbsorb(args, callId, absorb, ctx);
    }
    if (effectiveRulesEnabled(ctx.session, ctx.config) && toolName === RULE_TOOL_NAME) {
        return executeRule(args, ctx);
    }
    return toolFail(`[Unknown proxy tool: ${toolName}]`);
}

function recordUsage(
    ctx: LoopCtx,
    usage: { inputTokens?: number; outputTokens?: number; cachedTokens?: number; creationTokens?: number; declaredInclusive?: boolean; contextTokens?: number },
    round: number,
): void {
    const prompt = usage.inputTokens;
    const cached = usage.cachedTokens;
    const out = usage.outputTokens;
    // #1536: normalize undefined (provider reports no cache tokens) to null so
    // the ledger quarantines the sample instead of booking its whole billed
    // prefix as an unexplained ttlRepay residual (which reads as a 0% hit rate).
    const reportedCached: number | null = typeof cached === "number" ? cached : null;
    // #4128: thread the upstream's billing_usage declaration so the anthropic
    // lane does not double-count an inclusive relay's input_tokens.
    const total = promptInputTotal(ctx.protocol, prompt, cached, usage.creationTokens, usage.declaredInclusive);
    if (typeof out === "number") {
        ctx.session.stats.outputTokens += out;
        // #4899: output USD billed at the stamped price, in lockstep with the token counter.
        billOutputUsage(ctx.session, out);
    }
    const hitPct =
        reportedCached !== null && total > 0 ? Math.round((reportedCached / total) * 100) : 0;
    if (reportedCached !== null) warnCacheCollapse(ctx.session, total, reportedCached);
    const foldNew = ctx.session.stats.pendingFoldUsage === true;
    if (foldNew) ctx.session.stats.pendingFoldUsage = false;
    ctx.log(
        `[acp-usage] round ${round} input=${total} ${reportedCached !== null ? `cached=${reportedCached} (cache hit ${hitPct}%)` : "(no cache report)"}${usage.contextTokens !== undefined ? ` context=${usage.contextTokens}` : ""}${foldNew ? " fold=new" : ""}${total <= 0 ? " (zero-total: lastInputTokens kept)" : ""}`,
    );
    if (total > 0 || reportedCached !== null) {
        settleUsageReport(ctx.session, { total, reportedCached, output: out, protocol: ctx.protocol, upstream: ctx.upstreamOrigin, creation: typeof usage.creationTokens === "number" ? usage.creationTokens : undefined, context: usage.contextTokens });
    }
}

export async function* runCompressLoop(
    upstream: ReadableStream<Uint8Array>,
    ctx: LoopCtx,
    requestBody: Record<string, unknown>,
    requestOptions: RequestOptions,
    adapter: CompressLoopAdapter,
    signal?: AbortSignal,
): AsyncGenerator<Buffer> {
    let replyPart = 0;
    let replyKind: "text" | "reasoning" | undefined;
    const recordReplyText = (kind: "text" | "reasoning", text: string) => {
        if (replyKind !== kind) replyPart++;
        replyKind = kind;
        ctx.reply?.append(`part_${replyPart}`, kind, text);
    };
    let activeClearTimer: (() => void) | null = null;
    let currentUpstream = upstream;
    let roundBody: Record<string, unknown> = requestBody;
    const coreMessages: CoreMessage[] = [...ctx.messages];
    let degradedRetried = false;
    let truncationRetried = false;
    // Independent one-shot for the visible-text continuation retry (#413
    // follow-up): the two retry shapes must not share a budget — a visible
    // cut that continues and then cuts again invisibly still needs the blind
    // re-fetch available, because the second attempt added nothing the
    // client can see.
    let continuationRetried = false;
    let degenerateRetried = false;
    // #1029: a retry storm re-executes the same failing proxy call every round;
    // re-streaming the identical status marker each time only accumulates noise
    // in client-stored history (incoming-history stripping removes it next turn,
    // but one copy per request is enough signal for humans).
    const seenMarkers = new Set<string>();

    const fetchUpstream = async (body: Record<string, unknown>) => {
        // #1592-family seam forensics: remember the body actually sent so the
        // next usage settle can pair it with the previous one (LCP on miss).
        // #2131: also hand over the exact message count — bodies above the
        // forensics cap are stored clipped and parse to zero messages.
        const wireObj = requestOptions.wireTransform ? requestOptions.wireTransform(body) : body;
        const requestModel = requestOptions.model ?? (typeof wireObj.model === "string" ? wireObj.model : undefined);
        // #816 family: a lone surrogate anywhere in the body (model-authored
        // text, pre-#816 persisted state) serializes as an unpaired \uXXXX
        // escape and strict upstreams reject the WHOLE body (non-retryable
        // 400). Scrub once at the single loop send chokepoint; the same string
        // then feeds resign and forensics so all three views agree (this also
        // de-duplicates the previous double JSON.stringify of the same body).
        // The stringify output cannot carry a real lone-half code unit
        // (well-formed JSON.stringify escapes each half), so the escape-only
        // JSON variant skips the dead character-level scan.
        // #6003 phase 2: widened to Buffer because a user egress-transform may
        // replace the serialized body with an opaque envelope; every downstream
        // consumer below accepts string|Buffer except noteForwardedBody (coerced).
        let wireBodyStr: string | Buffer = scrubLoneSurrogateEscapesOnJson(JSON.stringify(wireObj));
        let wireShedRewrote = false;
        // #6003 phase 2: user egress-transform pipeline on the loop lane's own
        // re-request bodies — before resign, so the
        // signature covers the shipped bytes. A rewrite makes the body opaque to
        // provenance / image-fact parsing, so mark it (raw-count fallback + skip
        // the separator-index exemption).
        if (requestOptions.egress) {
            const beforeEgress = wireBodyStr;
            wireBodyStr = await requestOptions.egress(wireBodyStr);
            if (wireBodyStr !== beforeEgress) wireShedRewrote = true;
        }
        requestOptions.resign?.(requestOptions.headers, wireBodyStr);
        // #2131 follow-up: the message array lives under `messages` (chat),
        // `input` (Responses) or `contents` (Google) depending on wire shape.
        const wireArr = [wireObj.messages, wireObj.input, wireObj.contents].find((v): v is unknown[] => Array.isArray(v));
        // #3938 (PR-A): loop rounds 2+ have no client inbound — their I1 entry
        // ground truth is the PREVIOUS outbound. Grab it BEFORE noteForwardedBody
        // overwrites the slot; clipped/oversized bodies retain no full copy and
        // the continuity check silently skips (no false positives from partial
        // forensics). Advisory; never blocks.
        const prevSent = lastForwardedBody(ctx.session);
        const prevSentFull = prevSent?.full ?? null;
        // #3803: generation-parameter fingerprint from the full wire object (never the capped head) —
        // a host reasoning-effort / thinking-config flip re-partitions the provider cache namespace.
        // noteForwardedBody is a string-only forensics sink; an opaque egress
        // envelope (Buffer) is lossy-converted — advisory pairing only, and the
        // provenance judge below already skips when the body was rewritten.
        noteForwardedBody(ctx.session, typeof wireBodyStr === "string" ? wireBodyStr : wireBodyStr.toString("utf8"), wireArr !== undefined ? wireArr.length : null, credentialFingerprint(requestOptions.headers), generationParamFp(wireObj));
        // #564/#2627: provenance is resolved against the array that belongs to
        // `wireBodyStr`. A rewrite makes the body opaque, so the pre-rewrite
        // `wireArr` no longer describes it; rather than map stale indexes (which
        // would exempt the wrong element), hand over NO array and let the judge
        // skip the separator exemption for that round. The markers proven for the
        // previous body are its entry-side ownership; the ones proven for this
        // body ride its slot to the next round.
        const ownedSeparatorCores = maybeJudgeContinuity(prevSentFull, wireBodyStr, ctx.protocol, ctx.session.id, ctx.separatorSlots?.(), wireShedRewrote ? undefined : wireArr, prevSent?.ownedSeparatorCores);
        const sentSlot = lastForwardedBody(ctx.session);
        if (sentSlot !== undefined && ownedSeparatorCores !== undefined) sentSlot.ownedSeparatorCores = ownedSeparatorCores;
        // #1843 L1: capture the round's image facts for the learning layer — the
        // text side must mirror what outboundPayloadBreakdown bills (messages +
        // wire overhead) so observed image mass = billed total - textSide.
        if (ctx.imageLearn && ctx.protocol) {
            // Count from the exact object serialized into wireBodyStr instead
            // of re-probing and re-parsing the string form — unless the bytes
            // were rewritten after that serialization (user egress-transform), in
            // which case the pre-rewrite object no longer describes what was sent.
            const nImages = wireShedRewrote
                ? countImagesInRawBody(ctx.protocol, wireBodyStr)
                : countImagesInParsedBody(ctx.protocol, wireObj);
            if (nImages > 0) {
                noteForwardedImageFacts(ctx.session, {
                    nImages,
                    textSide: estimateCoreMessages(coreMessages) + estimateWireOverhead(ctx.protocol, wireBodyStr),
                    host: ctx.imageLearn.host,
                    fp: ctx.imageLearn.fp,
                });
            }
        }
        // N3 (PR #4725 round-3 review): the loop lane's own sends (compression
        // re-requests, round-2+ rebuilds) were invisible to the 429 governor —
        // exactly the sends most likely to retry in a storm. Observe-only here
        // (the loop's own round budget already bounds amplification; arming the
        // hold from loop verdicts lets the relay's pre-forward gate protect the
        // NEXT client turn without changing loop behavior mid-flight).
        const throttledSend = fetchWithRetry(
            requestOptions.url,
            {
                method: "POST",
                headers: requestOptions.headers,
                body: wireBodyStr,
                ...(ctx.proxyUrl ? { dispatcher: proxyDispatcher(ctx.proxyUrl) } : {}),
            },
            undefined,
            signal,
            (info) => {
                if (info.status === 429) {
                    const modelScope = throttle429ModelScope(info.status, requestModel, info.detail);
                    noteUpstreamThrottle429(requestOptions.url, requestOptions.headers, null, Date.now(), modelScope); // Retry-After is not carried on replay metadata.
                }
                // #189: correlate the rejection with the rewrite that
                // preceded it (shrink ratio + fold point), if any.
                const lc = lastCompressSuffix(ctx.session.lastCompress);
                ctx.log(`[acp-proxy: upstream rejected replay (HTTP ${info.status}: ${info.detail.slice(0, 120)}); likely provider risk-control — retrying in ${info.delayMs}ms (attempt ${info.attempt}/${info.maxAttempts})${lc}]`);
                loggerLog("warn", `[acp-loop] upstream rejected replay (HTTP ${info.status}); retrying in ${info.delayMs}ms (attempt ${info.attempt}/${info.maxAttempts})${lc}`);
            },
        );
        // fetchWithRetry only ever RESOLVES ok responses — non-ok terminal
        // states (incl. 429) throw UpstreamHttpError — so there is no settled
        // 429 response here. An ok send resolves any throttle hold armed by
        // the retry callback above; a terminal 429 re-notes the governor
        // (retry-after is not carried on the error) before rethrowing.
        try {
            const upstreamSend = await throttledSend;
            noteUpstreamThrottleResolved(requestOptions.url, requestOptions.headers, upstreamSend.response.status, Date.now(), requestModel);
            return upstreamSend;
        } catch (error) {
            if (error instanceof UpstreamHttpError && error.status === 429) {
                const modelScope = throttle429ModelScope(error.status, requestModel, error.body);
                noteUpstreamThrottle429(requestOptions.url, requestOptions.headers, null, Date.now(), modelScope);
            }
            throw error;
        }
    };

    // #1455: single adoption point for every loop-originated upstream body so
    // the ACP_DUMP_SSE tee covers re-requests and retries, not just the first
    // response (the incident's round-2 death left no bytes on disk at all).
    let loopFetchSeq = 0;
    const adoptUpstream = (respResult: { response: Response; clearTimer: () => void }): ReadableStream<Uint8Array> => {
        let body = respResult.response.body as ReadableStream<Uint8Array>;
        if (activeClearTimer) activeClearTimer();
        activeClearTimer = respResult.clearTimer;
        if (ctx.dumpSse && body) {
            loopFetchSeq += 1;
            const sid = (ctx.session.id ?? "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
            const [read, dump] = body.tee();
            try {
                ctx.dumpSse(`${Date.now()}-${sid}-loop${loopFetchSeq}-raw.sse`, dump);
            } catch { /* best-effort */ }
            body = read;
        }
        // #3280: undo the outbound dialect wrap (wireTransform) before any
        // consumer parses — the dump twin above keeps RAW upstream bytes,
        // mirroring the outer request's pre-unwrap tee order in relay.ts.
        if (body && requestOptions.responseStreamTransform) body = requestOptions.responseStreamTransform(body);
        return body;
    };

    // #3302 (Ask 6): probe-family observability — a model failing compress with
    // one endpoint fixed and the other varying is enumerating a sparse ref
    // space; every attempt carries different args, so the repeat-signature
    // breaker below lets such turns run (bounded by MAX_LOOP_ROUNDS) without
    // ever flagging them. Log it once as an operator signal; the failure
    // receipts carry the live range table.
    const probeFailures = new Map<string, Set<string>>();
    let probeWarned = false;
    // #5220: canonical signatures of compress/decompress calls already FAILED
    // in an earlier round of this request. A failed-only round whose signatures
    // are ALL previously seen is pure ping-pong (the original #156 guard,
    // restored in narrow form): breaking there costs nothing the model could
    // have learned from. First-time failures feed the model a recovery
    // receipt instead (see the failed-only handler below).
    const failedSigs = new Set<string>();

    // #762,#1479: strict-echo origin for re-request normalization (the learned
    // flag rides on ctx.session.metadata; mirrors prepareOpenai's static gate).
    // EVERY body this loop sends upstream goes through it — main re-request AND
    // the nudge/degenerate retries, which rebuild from the same core view.
    let strictEchoOrigin: string | undefined;
    try {
        strictEchoOrigin = new URL(requestOptions.url).origin;
    } catch {
        strictEchoOrigin = undefined;
    }
    const withStrictEchoRepair = (body: Record<string, unknown>): Record<string, unknown> =>
        normalizeStrictEchoBody(body, isStrictReasoningEcho(ctx.session, strictEchoOrigin, modelIdOf(requestBody)), (level, msg) => loggerLog(level, `[acp-loop] ${msg}`), ctx.session.id ?? "unknown");

    // #1766: accumulated across rounds — every upstream terminal frame is
    // replaced by the final synthetic completion, so each round's unmodeled
    // keys must survive into it (later rounds win on key collision).
    let terminalExtra: Record<string, unknown> | undefined;

    // #2501: history-side evidence that this upstream signs thinking blocks —
    // computed once; the per-attempt side (a signature_delta seen while
    // streaming) is tracked with the other attempt state below.
    const historyHasSignedThinking = bodyHasSignedThinking(requestBody);
    // round2-hold: two evidence scopes, because the adapter must decide BEFORE
    // it knows how this attempt ends.
    //  - attempt: bars the re-fetch once an unsigned block is on the wire
    //    (#2501 semantics, reset per attempt);
    //  - turn: "this upstream signs", sticky across every round and retry of
    //    the request — round 1 of a fresh session signs its thinking even
    //    though the client's request carried none, and round 2's re-request
    //    must inherit that proof. The history scope alone would miss it.
    let sawSignedThinkingThisTurn = false;

    // #2701: anthropic Threads continue-turns. On these the conversation
    // lives server-side behind `thread.previous_message_id`; the request body
    // carries only this turn's delta messages. The round-2 rebuild —
    // `adapter.buildRequest(coreMessages, ...)` re-stamping system from the
    // flow-table head (the adapter's flowSystem) — is a full-history
    // CREATE: resent on a continue turn it (a) re-sends the client's already-
    // consumed continue target → upstream 400 "previous_message_id has
    // already been continued", and (b) writes different system/tools bytes
    // than the steady prepare path ever sends, poisoning the thread
    // fingerprint ("differing field(s): cache_control, system, tools" — the
    // class-2 400s after folds). Thread-mode re-requests therefore:
    //   - continue from the LATEST observed upstream response id (adapter
    //     tail), never the client's target;
    //   - send ONLY the loop's own additions since the last accepted send
    //     (proxy tool results + retrieval injections — assistant output is
    //     already server-side in r_k; visibility markers are client noise and
    //     would live in the thread forever);
    //   - keep every other body byte identical to round 1's (fingerprint).
    // Thread CREATE turns keep the legacy full-rebuild path: a create
    // re-sends the whole (possibly folded) history, the only channel that
    // can deliver a fold to the server-side thread.
    const threadContinue =
        ctx.protocol === "anthropic" &&
        typeof requestBody.thread === "object" && requestBody.thread !== null &&
        (requestBody.thread as { type?: unknown }).type === "continue";
    const threadDelta: CoreMessage[] = [];
    let threadAcceptedLen = 0; // delta entries already continued past upstream
    let threadInFlightLen = 0; // delta entries in the last-sent thread body
    let threadTailAtSend: string | undefined =
        threadContinue && typeof (requestBody.thread as { previous_message_id?: unknown }).previous_message_id === "string"
            ? (requestBody.thread as { previous_message_id: string }).previous_message_id
            : undefined;
    const threadCurrentTail = (): string | undefined => adapter.threadTailId?.();
    const threadUnsent = (): CoreMessage[] => threadDelta.slice(threadAcceptedLen);
    // Shared builder for every re-request on a threads-continue turn. Returns
    // undefined while no upstream response id has been observed (nothing to
    // continue from) — callers fall back to the legacy rebuild for that case
    // only, which is safe pre-start because the client's target is then
    // unconsumed.
    // #9176: image rescale removed from the host egress path (the kernel is its
    // planned home); loop re-request bodies pass through with original bytes.
    const buildThreadBody = async (extra: CoreMessage[]): Promise<Record<string, unknown> | undefined> => {
        const tail = threadCurrentTail();
        if (tail === undefined) return undefined;
        threadInFlightLen = threadDelta.length;
        threadTailAtSend = tail;
        const messages = coreToAnthropic([...threadUnsent(), ...extra] as BiliMessage[], undefined);
        return withStrictEchoRepair({
            ...requestBody,
            thread: { ...(requestBody.thread as Record<string, unknown>), previous_message_id: tail },
            messages,
        });
    };
    const buildLoopRequestBody = async (extra: CoreMessage[] = []): Promise<Record<string, unknown>> => {
        if (threadContinue) {
            const body = await buildThreadBody(extra);
            if (body !== undefined) return body;
        }
        return withStrictEchoRepair(adapter.buildRequest([...coreMessages, ...extra] as BiliMessage[], requestBody));
    };
    // The blind truncation retry re-sends roundBody byte-identical — on a
    // threads turn that re-continues the body's target. Allowed only while
    // the target is provably unconsumed: no response observed this turn yet,
    // or the observed tail is still the one the body was sent with.
    const threadBlindRetrySafe = (): boolean => {
        const tail = threadCurrentTail();
        return tail === undefined || tail === threadTailAtSend;
    };

    try {
        // #8920 (early mint — no end-of-turn buffer): the record-time acp tag
        // (tag number == the flow-table rid) is minted at the FIRST text chunk
        // (reply.mintEarly records a partial row), so the tag can be spliced
        // onto the first text frame and yielded IN REAL TIME — the client gets
        // content as it streams instead of waiting for the whole turn (the old
        // design buffered every frame until save() ran at end-of-turn, which
        // held the first byte for the entire generation). save() later folds
        // the FULL reply into that same row (updateEgressOrphanRowBytes — same
        // rid), and the finally block folds it for turns that never reach save()
        // (truncated / aborted / errors), so the row the wire tag points at
        // always ends up holding what the client saw.
        let firstTextFrameSent = false;
        // Yield one text wire frame in real time. On the turn's FIRST text frame:
        // mint the rid early, then land the tag either INSIDE this frame's body
        // (block/item-structured wires — anthropic, responses — where a fresh
        // leading frame would assemble AFTER the text) or as a leading frame
        // (stateless wires — openai, google — arrival order is render order).
        // A null mint (egress plane off / no store / a transient recording fault)
        // yields the frame untagged and leaves firstTextFrameSent false so the NEXT
        // text frame retries — a single transient fault must not stream the whole
        // turn untagged while save() still records a tagged row (the wire would
        // silently lose the rid). A permanent null (egress plane off) retries cheaply
        // and stays untagged, which is correct: there is no row to point at.
        function* emitTextFrameLive(frame: Buffer): Generator<Buffer, void, undefined> {
            if (!firstTextFrameSent) {
                const tag = ctx.reply?.mintEarly() ?? null;
                if (tag !== null && tag !== "") {
                    firstTextFrameSent = true;
                    const spliced = adapter.spliceTagIntoFirstText ? adapter.spliceTagIntoFirstText(tag, frame) : null;
                    if (spliced !== null) {
                        yield spliced;
                        return;
                    }
                    yield adapter.emitText(tag);
                }
            }
            yield frame;
        }
        for (let round = 1; round <= MAX_LOOP_ROUNDS; round++) {
            if (signal?.aborted) break;
            let assistantText = "";
            let assistantReasoning = "";
            const roundParts: RoundPart[] = [];
            let reasoningSealed = true;
            const calls: ToolCallEmit[] = [];
            let usage: { inputTokens?: number; outputTokens?: number; cachedTokens?: number; creationTokens?: number; declaredInclusive?: boolean; cacheCreation?: Record<string, unknown>; contextTokens?: number } = {};
            let finishReason: string | undefined;
            let streamError: string | undefined;
            let sawDone = false;
            let suppressCompletion = false;
            let truncatedDone = false;
            let sawThinking = false;
            // #9036: terminal meta frames yielded AFTER a suppressCompletion done
            // (the upstream's own finish chunk / [DONE] on a passthrough round).
            // Held until the round-end block has run save() and minted the anchor
            // frame, then replayed verbatim in order — the anchor must sit between
            // the reply body and the terminal frame on the wire: a frame after
            // [DONE] would never be seen by the client's incremental resend.
            const heldTail: { chunk: Buffer; stateless: boolean }[] = [];
            // #821: on wires that stream reasoning verbatim (openai/anthropic) a thinking-only
            // turn marks output forwarded before done, making the #732 retry unreachable there.
            // Track model-VISIBLE output separately: a reasoning prefix is invisible to host turn
            // semantics, so the degenerate retry may still append a fresh attempt to the stream.
            // #1455 refines #413's "no bytes at all" condition: a forwarded byte only bars the
            // blind re-fetch when it CREATES client-side stream state (framing: anthropic
            // message_start / content_block_start, responses item-lifecycle events). Inert
            // keep-alives (pings — marked stateless by the adapter) are idempotent: a re-fetched
            // response may emit them again with no client-visible effect, so they must not bar
            // the retry. That is exactly where the incident died: internal re-request rounds on
            // GLM-style upstreams receive pings right after message_start, which locked every
            // round-2 truncation out of this retry path.
            let forwardedFraming = false;
            let forwardedVisible = false;
            // #2501: a thinking block reached the client without its signature —
            // unrecoverable by re-fetch on a signing upstream (see the gates).
            // Set when the held start is released (adapter's thinkingStart meta),
            // cleared when that block's signature_delta is forwarded.
            let unsignedThinkingOnWire = false;
            let sawSignedThinkingThisAttempt = false;
            let fwdBytes = 0;
            const fwd = (chunk: Buffer, visible = false, stateless = false): Buffer => {
                fwdBytes += chunk.length;
                if (!stateless) forwardedFraming = true;
                if (visible) forwardedVisible = true;
                return chunk;
            };
            // #1862: settle a measured attempt's usage the moment a retry replaces it.
            // recordUsage below runs once per ROUND, but a successful retry re-fetches within
            // the same round and the top-of-loop `usage = {}` reset drops the replaced attempt's
            // usage before it is ever recorded — billed tokens vanish from the internal ledger.
            // Called on the success path only: each upstream attempt is accounted exactly once.
            // A FAILED retry never reaches these call sites (it catches and falls through to
            // break), so the surviving original attempt is settled once by recordUsage — no
            // double counting. The client-facing completion still carries only the FINAL
            // attempt's usage (emitCompletion reads `usage`, which this never mutates), so the
            // internal ledger and the response's usage representation stay separate.
            const settleAttemptUsage = (): void => {
                if (
                    usage.inputTokens !== undefined ||
                    usage.outputTokens !== undefined ||
                    usage.cachedTokens !== undefined
                ) {
                    recordUsage(ctx, usage, round);
                }
            };

            for (;;) {
                assistantText = "";
                assistantReasoning = "";
                roundParts.length = 0;
                reasoningSealed = true;
                calls.length = 0;
                usage = {};
                finishReason = undefined;
                streamError = undefined;
                sawDone = false;
                suppressCompletion = false;
                truncatedDone = false;
                sawThinking = false;
                heldTail.length = 0;
                forwardedFraming = false;
                forwardedVisible = false;
                unsignedThinkingOnWire = false;
                sawSignedThinkingThisAttempt = false;
                fwdBytes = 0;

                // round2-hold: round ≥ 2 is bili's OWN re-request — the client cannot
                // replay it (round 1 already put its own bytes on the client's wire),
                // so a truncation there is recoverable only by the loop's blind
                // re-fetch, which is legitimate only while the dead attempt left NO
                // stateful bytes. Tell the adapter whether this upstream is known to
                // sign thinking, so it can keep round-2 thinking off the wire until
                // the signature makes it valid (see ParseStreamOpts).
                const parseOpts: ParseStreamOpts = { upstreamSignsThinking: historyHasSignedThinking || sawSignedThinkingThisTurn };
                for await (const ev of adapter.parseStream(currentUpstream, round, parseOpts)) {
                    if (signal?.aborted) break;
                    if (ev.kind === "text") {
                        assistantText += ev.delta;
                        let tp = roundParts[roundParts.length - 1];
                        if (!tp || tp.kind !== "text" || tp.rawGooglePart !== undefined || ev.rawGooglePart !== undefined) {
                            tp = { kind: "text", text: "", ...(ev.rawGooglePart ? { rawGooglePart: ev.rawGooglePart } : {}) };
                            roundParts.push(tp);
                        }
                        tp.text += ev.delta;
                        if (!ctx.textProtocol && (ev.raw || ev.rawHandled)) {
                            recordReplyText("text", ev.delta);
                            if (ev.raw) {
                                yield* emitTextFrameLive(fwd(ev.raw, true));
                            }
                        } else if (!ctx.textProtocol && round > 1 && ev.delta.length > 0) {
                            // raw-less round-2+ text — rebuild the wire frame from
                            // the delta (the adapter had no frame of its own).
                            recordReplyText("text", ev.delta);
                            yield* emitTextFrameLive(fwd(adapter.emitText(ev.delta), true));
                        }
                    } else if (ev.kind === "reasoning") {
                        assistantReasoning += ev.delta;
                        let seg = roundParts[roundParts.length - 1];
                        if (reasoningSealed || !seg || seg.kind !== "reasoning") {
                            seg = { kind: "reasoning", text: "", signature: "" };
                            roundParts.push(seg);
                            reasoningSealed = false;
                        }
                        seg.text += ev.delta;
                        if (ev.signature) {
                            seg.signature += ev.signature;
                            // #2501: the open thinking block just got its signature —
                            // it is valid client history again, and its presence is
                            // in-attempt evidence that this upstream signs.
                            unsignedThinkingOnWire = false;
                            sawSignedThinkingThisAttempt = true;
                            sawSignedThinkingThisTurn = true;
                        }
                        if (ev.blockEnd) reasoningSealed = true;
                        // round2-hold: `withheld` payload never goes on the wire — the
                        // adapter is buffering it until the signature and releases the
                        // real frames itself. Forwarding it here (raw is absent) would
                        // re-create one block per delta and, worse, hand the client an
                        // unsigned block a truncation can poison (#2501).
                        if (!ctx.textProtocol && !ev.withheld) {
                            if (ev.raw || ev.rawHandled) {
                                recordReplyText("reasoning", ev.delta);
                                if (ev.raw) yield fwd(ev.raw);
                            } else if (round > 1 && ev.delta.length > 0) {
                                recordReplyText("reasoning", ev.delta);
                                yield fwd(adapter.emitReasoning(ev.delta));
                            }
                        }
                    } else if (ev.kind === "redacted_thinking") {
                        roundParts.push({ kind: "redacted", data: ev.data });
                    } else if (ev.kind === "standalone_signature") {
                        roundParts.push({ kind: "standalone_signature", signature: ev.signature });
                    } else if (ev.kind === "tool_call") {
                        calls.push({ name: ev.name, callId: ev.callId, arguments: ev.arguments, passthrough: ev.passthrough, signature: ev.signature });
                        if (ev.passthrough) {
                            replyKind = undefined;
                            ctx.reply?.tool(`tool_${++replyPart}`, ev.name, ev.callId, ev.arguments);
                        }
                    } else if (ev.kind === "usage") {
                        usage = {
                            inputTokens: ev.inputTokens,
                            outputTokens: ev.outputTokens,
                            cachedTokens: ev.cachedTokens,
                            creationTokens: ev.creationTokens,
                            declaredInclusive: ev.declaredInclusive,
                            cacheCreation: ev.cacheCreation,
                            contextTokens: ev.contextTokens,
                        };
                    } else if (ev.kind === "done") {
                        sawDone = true;
                        finishReason = ev.finishReason;
                        suppressCompletion = ev.suppressCompletion === true;
                        truncatedDone = ev.truncated === true;
                        sawThinking = ev.thinking === true;
                        if (ev.terminalExtra && Object.keys(ev.terminalExtra).length > 0) {
                            terminalExtra = { ...terminalExtra, ...ev.terminalExtra };
                        }
                    } else if (ev.kind === "error") {
                        // A 200 SSE response can still carry a provider error.
                        // Preserve it as an error path; never let the absence of
                        // choices fall through to a synthetic successful stop.
                    streamError = ev.message;
                } else if (ev.kind === "diag") {
                    ctx.log(ev.message);
                    if (ev.level === "warn") loggerLog("warn", `[${ctx.session.id}] ${ev.message}`);
                    } else if (ev.kind === "meta") {
                        // #2501: track the client-wire state regardless of whether
                        // this round forwards the frame — the gate reads it after
                        // the attempt ends, not per forwarded byte.
                        if (ev.thinkingStart) unsignedThinkingOnWire = true;
                        // #9036: frames after a suppressCompletion done are the
                        // upstream's own terminal bytes; hold them until the
                        // round-end block mints the anchor, then replay in order.
                        // The firstRoundOnly gate still applies — a frame this
                        // round would drop is dropped, not held.
                        if (suppressCompletion && sawDone && (round === 1 || !ev.firstRoundOnly)) {
                            heldTail.push({ chunk: ev.chunk, stateless: ev.stateless === true });
                            continue;
                        }
                        if (round === 1 || !ev.firstRoundOnly) {
                            yield fwd(adapter.citeTextSnapshot?.(ev.chunk) ?? ev.chunk, false, ev.stateless === true);
                        }
                    }
                }

                // Parsing may stop on an in-band error before HTTP EOF. Release
                // this attempt before a retry replaces currentUpstream. A dump
                // tee can still own its sibling, so do not await cancellation.
                void currentUpstream.cancel().catch(() => {});

                // #2701: threads acceptance. This round's response started ⇔
                // the tail advanced past the id the sent body continued from ⇔
                // that body (with its in-flight delta slice) was consumed
                // upstream. Roll the accepted window BEFORE the retry gates
                // below so they rebuild from an empty unsent window.
                if (threadContinue) {
                    const tail = threadCurrentTail();
                    if (tail !== undefined && tail !== threadTailAtSend) {
                        threadAcceptedLen = threadInFlightLen;
                    }
                }

                if (ctx.debug) {
                    ctx.log(`[acp-loop] round ${round}: forwarded ${fwdBytes} bytes (visible=${forwardedVisible}, framing=${forwardedFraming})`);
                }

                // An in-band error has no completion event. Keep it on the
                // same zero-side-effect retry path as an abruptly truncated
                // stream; importantly, do not synthesize a successful stop.
                if (streamError !== undefined) {
                    ctx.log(`[acp-loop] round ${round}: upstream stream error: ${streamError}`);
                    loggerLog("warn", `[acp-loop] upstream stream error: ${streamError}`);
                }

                // #2501: a thinking block already forwarded to the client WITHOUT its
                // signature can never be made valid by a re-fetch — closing it (resume
                // or error path) leaves an INVALID block in the client's persisted
                // history; the next replay is rejected ("thinking.signature: Field
                // required") and Claude Code then strips ALL prior thinking from the
                // session forever. On a signing upstream (history or in-attempt
                // evidence) refuse BOTH re-fetch shapes and fall through to the
                // truncation error below: the client discards the whole failed attempt
                // instead of persisting the poisoned block. Unsigned relays — no
                // evidence either way — keep the #1455 behavior intact.
                const unsignedThinkingBarsRefetch =
                    ctx.protocol === "anthropic" &&
                    unsignedThinkingOnWire &&
                    (historyHasSignedThinking || sawSignedThinkingThisAttempt);

                // #413: zero-side-effect truncation — re-fetching the same round is
                // invisible to the client in two shapes:
                // (a) no STATEFUL bytes were forwarded (any wire — the original guarantee
                //     refined by #1455): nothing that creates client-side stream state was
                //     emitted, so the re-fetched response replaces the dead one wholesale.
                //     Inert keep-alives (pings) do not count — they are idempotent and a
                //     re-fetched response may emit them again with no effect (#1455: GLM-
                //     style upstreams send pings right after message_start, which used to
                //     bar EVERY internal re-request from this retry because the gate
                //     counted any forwarded byte).
                // (b) only INVISIBLE bytes were forwarded (reasoning/meta prefix):
                //     invisible to host turn semantics, so a high-reasoning model that
                //     thinks and then truncates still retries. OpenAI wire (stateless
                //     chunks — a re-fetched response duplicates nothing client-side) AND
                //     anthropic: its two stateful hazards are neutralized in the adapter
                //     (#1455 supplement) — the start frame is suppressed by ACTUAL
                //     forwarding state rather than round number, so a re-fetched stream
                //     cannot emit a second response identity, and parseStream closes the
                //     dead attempt's still-open blocks before resuming, so no dangling
                //     content_block_start survives. The THIRD anthropic hazard — an
                //     unsigned thinking block already on the client wire — is barred
                //     out of this gate by unsignedThinkingBarsRefetch (#2501).
                //     responses/google keep shape (a) only:
                //     their item-lifecycle identity frames (response.created — #440's
                //     single-created invariant) have no equivalent dedup here.
                // One retry per request; 200+early-EOF flakiness (common on relays) no
                // longer lands in the agent session.
                // `truncatedDone` covers adapters that surface truncation as a synthetic
                // failed done (responses) instead of ending with !sawDone (anthropic) —
                // same retry, both shapes.
                if (
                    (!sawDone || truncatedDone) &&
                    (!forwardedVisible && (!forwardedFraming || ctx.protocol === "openai" || ctx.protocol === "anthropic")) &&
                    calls.length === 0 &&
                    !(ctx.textProtocol && assistantText.length > 0) &&
                    !signal?.aborted &&
                    !truncationRetried &&
                    !unsignedThinkingBarsRefetch &&
                    // #2701: on a threads-continue turn a byte-identical re-send
                    // re-continues this body's target — legal only while it is
                    // provably unconsumed (no response started since the send).
                    (!threadContinue || threadBlindRetrySafe())
                ) {
                    truncationRetried = true;
                    ctx.log(`[acp-loop] round ${round}: upstream truncated with no visible output reaching the client; retrying fetch once`);
                    try {
                        // Same roundBody bytes on purpose: the retry re-issues the SAME
                        // logical request (the gate above proves nothing client-visible
                        // was emitted), so the body must stay byte-identical — rebuilding
                        // it would shift prompt-cache leading-edge markers and break
                        // prefix cache reuse on the re-fetch.
                        const respResult = await fetchUpstream(roundBody);
                        if (!respResult.response.body) {
                            respResult.clearTimer();
                            throw new UpstreamHttpError(respResult.response.status, "(empty response body)", 1);
                        }
                        currentUpstream = adoptUpstream(respResult);
                        settleAttemptUsage();
                        continue;
                    } catch (e) {
                        if (e instanceof UpstreamHttpError) {
                            const suffix = e.attempts > 1 ? ` after ${e.attempts} attempt(s)` : "";
                            ctx.log(`[acp-loop] round ${round}: truncation retry failed (upstream error ${e.status}${suffix}: ${e.body.slice(0, 200)})`);
                        } else {
                            ctx.log(`[acp-loop] round ${round}: truncation retry failed (${e instanceof Error ? e.message : String(e)})`);
                        }
                    }
                }

                // #413 follow-up: the stream died AFTER visible text already
                // reached the client. A blind re-fetch would make it watch the
                // answer regrow on top of the partial one, so re-fetch once with
                // a continuation nudge quoting the forwarded tail: the retry's
                // output appends seamlessly to what the client already has.
                // Independent one-shot budget (continuationRetried), separate
                // from #413's truncationRetried: a visible cut that continues
                // and then cuts again invisibly must still leave the blind
                // re-fetch available, because the second attempt added nothing
                // the client can see. Gate keeps calls.length === 0 — a round
                // with tool-call fragments falls through to the plain
                // truncation error, since their semantics only survive a
                // completed stream. OpenAI and Anthropic wires only: openai
                // has no per-message identity frame to duplicate, and
                // anthropic's two re-fetch hazards are neutralized by the
                // adapter — state-keyed message_start suppression (at most one
                // start frame per logical response) and close-at-resume of
                // the dead attempt's dangling blocks, with block indices
                // continuing upward (#1455/#1464; #1470). responses/google
                // stay excluded: their item-lifecycle identity frames have no
                // dedup equivalent (#440 single-created invariant).
                if (
                    (!sawDone || truncatedDone) &&
                    forwardedVisible &&
                    (ctx.protocol === "openai" || ctx.protocol === "anthropic") &&
                    !ctx.textProtocol &&
                    assistantText.length > 0 &&
                    calls.length === 0 &&
                    !signal?.aborted &&
                    !continuationRetried &&
                    // #2501: text before the open thinking block — same poisoned-block
                    // hazard as the blind shape; refuse and fall through to the error.
                    !unsignedThinkingBarsRefetch
                ) {
                    continuationRetried = true;
                    const tail = assistantText.length <= TRUNCATION_CONTINUATION_TAIL_CHARS
                        ? assistantText
                        : `…${safeSuffix(assistantText, TRUNCATION_CONTINUATION_TAIL_CHARS)}`;
                    ctx.log(`[acp-loop] round ${round}: upstream truncated after ${assistantText.length} text chars reached the client; retrying once with continuation nudge`);
                    const nudge: CoreMessage = {
                        id: `acp_truncation_retry_r${round}`,
                        role: "user",
                        contentType: "text",
                        text: truncationContinuationNudge(tail),
                    };
                    try {
                        const retryBody = await buildLoopRequestBody([nudge]);
                        const respResult = await fetchUpstream(retryBody);
                        if (!respResult.response.body) {
                            respResult.clearTimer();
                            throw new UpstreamHttpError(respResult.response.status, "(empty response body)", 1);
                        }
                        currentUpstream = adoptUpstream(respResult);
                        roundBody = retryBody;
                        settleAttemptUsage();
                        continue;
                    } catch (e) {
                        if (e instanceof UpstreamHttpError) {
                            ctx.log(`[acp-loop] round ${round}: continuation retry failed (upstream error ${e.status}: ${e.body.slice(0, 200)}); falling back to the truncation error`);
                        } else {
                            ctx.log(`[acp-loop] round ${round}: continuation retry failed (${e instanceof Error ? e.message : String(e)}); falling back to the truncation error`);
                        }
                        loggerLog("warn", `[acp-loop] truncation continuation retry failed round ${round}: ${e instanceof Error ? e.message : String(e)}`);
                    }
                }

                // #732 (completes the auto-retry groundwork of #673/#674), extended by #821: a reasoning model can end a turn with ONLY a thinking block — zero visible text, zero tool calls, status completed — most often right after a post-compress re-request, where it sees the freshly-shrunk context and "wraps up" into a silent thought. The client then receives an empty completed turn and stalls until manually nudged. Retriable when no VISIBLE output reached the client yet (!forwardedVisible): on Responses rounds the framing is suppressed so nothing was forwarded at all; on openai/anthropic a thinking-only prefix WAS streamed verbatim, but it is invisible to host turn semantics and its chunks carry no finish_reason, so appending the retry's content to the same stream is safe. Re-fetch once with a continuation nudge (a plain re-fetch reproduces the same silent output deterministically). One-shot per request. `sawThinking` is mandatory so a genuinely empty (no-reasoning) terminal turn is left untouched — only the "silent thought" shape retries.
                if (
                    !degenerateRetried &&
                    sawDone &&
                    sawThinking &&
                    !truncatedDone &&
                    !suppressCompletion &&
                    typeof finishReason === "string" &&
                    finishReason !== "failed" &&
                    finishReason !== "incomplete" &&
                    finishReason !== "error" &&
                    // #732 follow-up: trim, so whitespace-only text ("\n\n") must not bar
                    // the retry — it is invisible to host turn semantics, same class as
                    // the reasoning prefix. (The truncation gates keep the raw
                    // forwardedVisible: they need forwarded-not-parsed semantics.)
                    assistantText.trim().length === 0 &&
                    calls.length === 0 &&
                    !signal?.aborted
                ) {
                    degenerateRetried = true;
                    ctx.log(`[acp-loop] round ${round}: degenerate terminal turn (completed, zero visible output); retrying once with continuation nudge (#732/#821)`);
                    loggerLog("warn", `[acp-loop] degenerate-turn auto-retry round ${round} (session ${ctx.session.id})`);
                    const nudge: CoreMessage = {
                        id: `acp_degenerate_retry_r${round}`,
                        role: "user",
                        contentType: "text",
                        text: DEGENERATE_RETRY_NUDGE,
                    };
                    try {
                        const retryBody = await buildLoopRequestBody([nudge]);
                        const respResult = await fetchUpstream(retryBody);
                        if (!respResult.response.body) {
                            respResult.clearTimer();
                            throw new UpstreamHttpError(respResult.response.status, "(empty response body)", 1);
                        }
                        currentUpstream = adoptUpstream(respResult);
                        roundBody = retryBody;
                        settleAttemptUsage();
                        continue;
                    } catch (e) {
                        if (e instanceof UpstreamHttpError) {
                            ctx.log(`[acp-loop] round ${round}: degenerate retry failed (upstream error ${e.status}: ${e.body.slice(0, 200)}); passing the empty turn through`);
                        } else {
                            ctx.log(`[acp-loop] round ${round}: degenerate retry failed (${e instanceof Error ? e.message : String(e)}); passing the empty turn through`);
                        }
                        loggerLog("warn", `[acp-loop] degenerate-turn auto-retry failed round ${round}: ${e instanceof Error ? e.message : String(e)}`);
                    }
                }

                // #2303 / #3905: classify the terminal tail shape. Both shapes are
                // non-converged handoffs — visible prose with no tool call — and share
                // the budget, the openai/anthropic framing boundary and the #2612
                // exemption below.
                const stalledTail: "draft" | "announce" | null =
                    assistantText.length === 0 || calls.length > 0
                        ? null
                        : endsWithDraftClose(assistantText)
                          ? "draft"
                          : endsWithAnnouncement(assistantText)
                            ? "announce"
                            : null;
                // #2303: a terminal turn that DID deliver visible prose but ends with a
                // compression-draft closing tag (summary/analysis close forms) and no
                // tool call — the model wrote a handoff/compression draft in prose
                // instead of issuing the action it described, most often after the
                // upstream cut the final tool call out of the step (149 silent stops /
                // 70 sessions, DSH native). Same non-convergence as the zero-visible
                // shape above, so the same one-shot continuation nudge applies. The
                // retry's output APPENDS to what the client already has, like the
                // truncation-continuation path: openai/anthropic wires only (same
                // framing-dedup boundary as #413-follow-up). Reuses degenerateRetried
                // as its budget: a draft-tail retry that degenerates again falls
                // through to the plain completion, exactly like the #732 twin.
                if (
                    !degenerateRetried &&
                    sawDone &&
                    !truncatedDone &&
                    !suppressCompletion &&
                    typeof finishReason === "string" &&
                    finishReason !== "failed" &&
                    finishReason !== "incomplete" &&
                    finishReason !== "error" &&
                    (ctx.protocol === "openai" || ctx.protocol === "anthropic") &&
                    !ctx.textProtocol &&
                    assistantText.length > 0 &&
                    calls.length === 0 &&
                    (stalledTail === "draft" || stalledTail === "announce") &&
                    // #2612: the client's own compaction request instructs the
                    // model to answer with a plain-text summary block and no
                    // tool call — that compliant reply is a draft tail by
                    // design, not a stalled handoff; retrying it breaks the
                    // compaction (the retry complies too → #870 error).
                    !requestExpectsProseSummary(lastUserSummaryInstruction(coreMessages)) &&
                    !signal?.aborted
                ) {
                    degenerateRetried = true;
                    if (stalledTail === "announce") {
                        ctx.log(`[acp-loop] round ${round}: terminal turn is a bare announcement (ends mid-promise, no tool call); retrying once with continuation nudge (#3905)`);
                        loggerLog("warn", `[acp-loop] announcement-tail auto-retry round ${round} (session ${ctx.session.id})`);
                    } else {
                        ctx.log(`[acp-loop] round ${round}: terminal turn ends with a compression-draft closing tag and no tool call; retrying once with continuation nudge (#2303)`);
                        loggerLog("warn", `[acp-loop] draft-tail auto-retry round ${round} (session ${ctx.session.id})`);
                    }
                    const nudge: CoreMessage = {
                        id: `acp_draft_tail_retry_r${round}`,
                        role: "user",
                        contentType: "text",
                        text: DEGENERATE_RETRY_NUDGE,
                    };
                    try {
                        const retryBody = await buildLoopRequestBody([nudge]);
                        const respResult = await fetchUpstream(retryBody);
                        if (!respResult.response.body) {
                            respResult.clearTimer();
                            throw new UpstreamHttpError(respResult.response.status, "(empty response body)", 1);
                        }
                        currentUpstream = adoptUpstream(respResult);
                        roundBody = retryBody;
                        settleAttemptUsage();
                        continue;
                    } catch (e) {
                        if (e instanceof UpstreamHttpError) {
                            ctx.log(`[acp-loop] round ${round}: stalled-tail retry failed (upstream error ${e.status}: ${e.body.slice(0, 200)}); passing the turn through`);
                        } else {
                            ctx.log(`[acp-loop] round ${round}: stalled-tail retry failed (${e instanceof Error ? e.message : String(e)}); passing the turn through`);
                        }
                        loggerLog("warn", `[acp-loop] stalled-tail auto-retry failed round ${round}: ${e instanceof Error ? e.message : String(e)}`);
                    }
                }
                break;
            }

            // #732 follow-up (observability only): the one-shot PER-REQUEST retry budget
            // (degenerateRetried — shared with the #2303 draft-tail path, never reset per
            // round) was already spent earlier in this request, and THIS round still ended
            // degenerate — zero visible output, no tool call — so nothing will retry it.
            // The host nudge is the only remaining safety net; make the fleet able to
            // count these pass-throughs.
            if (
                degenerateRetried &&
                sawDone &&
                !truncatedDone &&
                !suppressCompletion &&
                typeof finishReason === "string" &&
                finishReason !== "failed" &&
                finishReason !== "incomplete" &&
                finishReason !== "error" &&
                assistantText.trim().length === 0 &&
                calls.length === 0 &&
                !signal?.aborted
            ) {
                loggerLog("warn", `[acp-loop] degenerate-turn DOUBLE-degenerate: degenerate terminal turn after the per-request retry budget was already spent, round ${round} (session ${ctx.session.id}) — passing through; host nudge is the remaining safety net (#732 follow-up)`);
            }

            if (
                usage.inputTokens !== undefined ||
                usage.outputTokens !== undefined ||
                usage.cachedTokens !== undefined
            ) {
                recordUsage(ctx, usage, round);
            } else {
                diagnoseSuccessWithoutUsage(ctx.session, "acp-loop");
                releaseNudgeHold(ctx.session);
            }
            let resolvedText = assistantText;
            let allCalls = calls;
            if (ctx.textProtocol && assistantText.length > 0 && adapter.extractTextTriggers) {
                const extracted = adapter.extractTextTriggers(assistantText);
                resolvedText = extracted.clean;
                allCalls = [...calls, ...extracted.calls];
            }
            // #906: gate on allCalls (structured + text-extracted), not just
            // structured calls — an extracted trigger executes identically, so
            // its result must ride back as a real tool-call/tool-result pair;
            // the marker fallback below would become a mid-conversation
            // developer item the backend may drop (and truncates the result).
            const functionCallIds = new Set(allCalls.map(c => c.callId));

            if (ctx.textProtocol && resolvedText.length > 0) {
                recordReplyText("text", resolvedText);
                yield* emitTextFrameLive(adapter.emitText(resolvedText));
            }

            let realCalls = 0;
            const realToolCalls: ToolCallEmit[] = [];
            const proxyResults: { name: string; callId: string; result: string; arguments: string; wireArguments: string; signature?: string; image?: { base64: string; mediaType: string } }[] = [];
            // #5220: the marker lines ACTUALLY streamed to the client this round
            // (deduped, same order as the stream). On a failed-only round this IS
            // the recovery receipt the retry body must carry — reconstructing it
            // afterwards from seenMarkers would be impossible (the set no longer
            // remembers which entries are new) and would drift from what the
            // client saw.
            const streamedMarkers: string[] = [];

            for (const call of allCalls) {
                if (call.name.length === 0) {
                    // #1484: upstream emitted a tool_call whose function.name never arrived. No
                    // conforming client can render or execute a nameless call, and forwarding a
                    // synthetic frame for it guarantees AI_InvalidResponseDataError at assembly.
                    ctx.log(`[acp-loop] round ${round}: dropping nameless tool call (id=${call.callId || "-"}, argsLen=${call.arguments.length}) — upstream sent no function.name (#1484)`);
                    loggerLog("warn", `[acp-loop] round ${round}: dropping nameless tool call (session ${ctx.session.id}, id=${call.callId || "-"}, argsLen=${call.arguments.length}) (#1484)`);
                    continue;
                }
                if (isProxyToolFor(call.name, ctx.session, ctx.config)) {
                    let parsedArgs: Record<string, unknown>;
                    let rawArgs: string | undefined;
                    try {
                        parsedArgs = call.arguments.length > 0 ? JSON.parse(call.arguments) : {};
                    } catch {
                        // #1306: an empty/truncated arguments string is wire-loss-shaped, bad JSON is model-shaped — log the shape so the two are separable in logs.
                        // #1502: tail= alongside head= separates mid-string corruption from truncation; the raw string survives for the lenient parser.
                        ctx.log(`[acp-loop] proxy tool ${call.name}: arguments not parseable JSON (len=${call.arguments.length}${call.arguments.length > 0 ? `, head=${safePrefix(call.arguments, 200)}, tail=${safeSuffix(call.arguments, 200)}` : ""}) — ${call.name === COMPRESS_TOOL_NAME ? "routing the raw string to the lenient parser" : "executing with {}"}; re-request replays a valid-JSON placeholder (#3661)`);
                        rawArgs = call.arguments;
                        parsedArgs = {};
                    }
                    const result = await withSessionLock(ctx.session, () => executeProxyToolAsync(call.name, parsedArgs, ctx, call.callId, rawArgs, signal));
                    proxyResults.push({ name: call.name, callId: call.callId, result: result.text, arguments: call.arguments, wireArguments: rawArgs === undefined ? call.arguments : MALFORMED_PROXY_TOOL_ARGS_REPLAY, signature: call.signature, ...(result.image ? { image: result.image } : {}) });
                    if (ctx.visibilityMarkers !== false) {
                        const markerKey = `${call.name}\u0000${result.text}`;
                        if (seenMarkers.has(markerKey)) {
                            ctx.log(`[acp-loop] suppressed duplicate ${call.name} status marker (identical failure repeated this request)`);
                        } else {
                            seenMarkers.add(markerKey);
                            yield adapter.emitMarker(call.name, result.text);
                            streamedMarkers.push(buildVisibilityMarker(call.name, result.text));
                            // #9963 (Bug C): a fold receipt stamps a <bili-anchor>
                            // at the booked carrier's LIVE ledger rid
                            // (bookEgressCompressFold). The user-visible marker
                            // keeps only the heading (B#1 — never leak the raw
                            // anchor into the 📦 shell), so the anchor must ride
                            // the REASONING channel — the SAME proven path as the
                            // per-turn wire anchor (#9036/#9470 emitReasoning
                            // below). The client persists it on reasoning (an
                            // accepted findLastAnchorIndex cut element) and cuts
                            // its next incremental resend at a live post-fold row
                            // instead of the retired pre-fold anchor. Without this
                            // the proxy/loop client never receives a post-fold cut
                            // point and wedges on every resend. Client-only: not
                            // added to coreMessages, never forwarded upstream.
                            if (call.name === COMPRESS_TOOL_NAME) {
                                const receiptAnchor = result.text.match(/<bili-anchor rid=\\?"\d{1,15}\\?"><\/bili-anchor>/);
                                if (receiptAnchor) yield adapter.emitReasoning(receiptAnchor[0]);
                            }
                        }
                    }
                } else {
                    realToolCalls.push(call);
                    realCalls += 1;
                }
            }

            if (ctx.debug) {
                const callSummary = allCalls.map(c => {
                    const argSnippet = c.arguments.length > 200 ? c.arguments.slice(0, 200) + "..." : c.arguments;
                    return `${c.name}(${argSnippet})`;
                }).join(" | ");
                ctx.log(`[acp-loop] round ${round}: ${allCalls.length} call(s): ${callSummary || "(none)"}`);
                for (const pr of proxyResults) {
                    const resSnippet = pr.result.length > 300 ? pr.result.slice(0, 300) + "..." : pr.result;
                    ctx.log(`[acp-loop]   → ${pr.name} result: ${resSnippet}`);
                }
                if (realCalls > 0) ctx.log(`[acp-loop] round ${round}: ${realCalls} real tool call(s) forwarded to client`);
            }

            // #10210: the booked receipt tag (set by the booking block below) must
            // be visible to the failed-only rcpt push further down, so declare it
            // at the round-loop body level, not inside the per-round hygiene block.
            let bookedCompressReceiptTag: string | null = null;

            // Per-round hygiene (fixes the injection-persistence 炸锅): the
            // system head is transient (carried by the adapter's flowSystem,
            // never in coreMessages), and hideConsumedCompressCalls runs each
            // round so consumed compress records cannot re-prime the model.
            if (proxyResults.length > 0) {
                // #539/#5495: whether a thinking block NEEDS a signature to be
                // replayed is upstream evidence, not protocol. Real Claude signs
                // every round and Gemini 3 rejects a dropped thoughtSignature
                // (same fatality); but an Anthropic-wire relay that does NOT
                // sign (DeepSeek's /anthropic endpoint) requires the UNSIGNED
                // block passed back — gating on protocol alone dropped every
                // such round's reasoning from the re-request, leaving the
                // tool_use assistant message without its thinking sibling
                // (400 invalid_request_error: "content[].thinking ... must be
                // passed back"). Gating on the protocol alone was #539's fix for
                // the mirror image (OpenAI/DeepSeek chat + Responses echo
                // reasoning_content verbatim and emit no signature). Require a
                // signature only when THIS attempt actually saw one; otherwise
                // replay verbatim. Relies on the invariant that the single
                // production call site (server.ts) always populates ctx.protocol.
                const requiresThinkingSignature =
                    (ctx.protocol === "anthropic" || ctx.protocol === "google") && sawSignedThinkingThisAttempt;
                let reasoningIdx = 0;
                let textIdx = 0;
                let redactedIdx = 0;
                let sigIdx = 0;
                for (const part of roundParts) {
                    if (part.kind === "reasoning") {
                        if (part.text.length === 0 || (requiresThinkingSignature && part.signature.length === 0)) continue;
                        reasoningIdx += 1;
                        const reasoningMsg: BiliMessage = {
                            id: reasoningIdx === 1 ? `acp_loop_r${round}_reasoning` : `acp_loop_r${round}_reasoning_${reasoningIdx}`,
                            role: "assistant",
                            contentType: "reasoning",
                            text: part.text,
                            reasoningContent: part.text,
                            // #5495: an anthropic-lane reasoning part came from a
                            // wire thinking block — mark it so coreToAnthropic
                            // re-emits it as a thinking block even when the
                            // upstream never signed (unsigned relay).
                            ...(ctx.protocol === "anthropic" ? { anthropicThinking: true } : {}),
                            ...(part.signature.length > 0
                                ? ctx.protocol === "google"
                                    ? { googleThoughtSignature: part.signature }
                                    : { thinkingSignature: part.signature }
                                : {}),
                        };
                        coreMessages.push(reasoningMsg);
                    } else if (part.kind === "text") {
                        if (part.text.length === 0) continue;
                        textIdx += 1;
                        coreMessages.push({
                            id: textIdx === 1 ? `acp_loop_r${round}_asst` : `acp_loop_r${round}_asst_${textIdx}`,
                            role: "assistant",
                            contentType: "text",
                            text: part.text,
                            ...(part.rawGooglePart ? {
                                googleThoughtSignature: part.rawGooglePart.thoughtSignature,
                                rawGoogleParts: [part.rawGooglePart],
                            } : {}),
                        });
                    } else if (part.kind === "standalone_signature") {
                        // #3158: put the standalone thoughtSignature back at its
                        // stream position. rawGoogleParts is required: contentParts
                        // returns the raw verbatim only when it can prove the raw's
                        // texts equal the core's text, and an empty-text core with
                        // no raw would serialize to zero parts — content vanishes.
                        sigIdx += 1;
                        const sigMsg: BiliMessage = {
                            id: sigIdx === 1 ? `acp_loop_r${round}_asst_sig` : `acp_loop_r${round}_asst_sig_${sigIdx}`,
                            role: "assistant",
                            contentType: "text",
                            text: "",
                            googleThoughtSignature: part.signature,
                            rawGoogleParts: [{ thoughtSignature: part.signature }],
                        };
                        coreMessages.push(sigMsg);
                    } else {
                        // #1960: byte-exact, position-exact replay of the opaque
                        // block; coreToAnthropic re-emits rawAnthropicBlock verbatim.
                        redactedIdx += 1;
                        const redactedMsg: BiliMessage = {
                            id: redactedIdx === 1 ? `acp_loop_r${round}_redacted` : `acp_loop_r${round}_redacted_${redactedIdx}`,
                            role: "assistant",
                            contentType: "text",
                            text: "[redacted_thinking]",
                            rawAnthropicBlock: { type: "redacted_thinking", data: part.data },
                        };
                        coreMessages.push(redactedMsg);
                    }
                }
                const roundProxySignature =
                    ctx.protocol === "google"
                        ? proxyResults.find((p) => typeof p.signature === "string" && p.signature.length > 0)?.signature
                        : undefined;
                for (const pr of proxyResults) {
                    if (functionCallIds.has(pr.callId)) {
                        const sig = pr.signature || roundProxySignature;
                        coreMessages.push({
                            id: `acp_loop_r${round}_asst_tc_${pr.callId}`,
                            role: "assistant",
                            contentType: "tool-call",
                            toolName: pr.name,
                            toolCallId: pr.callId,
                            // #3661: guaranteed-valid-JSON replay (see wireArguments); raw model bytes stay in pr.arguments for #156 signatures.
                            text: pr.wireArguments,
                            ...(ctx.protocol === "google" && sig ? { googleThoughtSignature: sig } : {}),
                        });
                        const toolResultMsg: CoreMessage = {
                            id: `acp_loop_r${round}_tool_${pr.callId}`,
                            role: "tool",
                            contentType: "tool-result",
                            toolName: pr.name,
                            toolCallId: pr.callId,
                            text: pr.result,
                        };
                        coreMessages.push(toolResultMsg);
                        // #2701: on a threads turn this tool_result is the ONLY
                        // model-visible record of the proxy execution that must
                        // ride the server-side thread (the assistant tool_use it
                        // answers already lives there in r_k).
                        if (threadContinue) threadDelta.push(toolResultMsg);
                        // #3400: the original image rides an ephemeral user
                        // message right after its ack. toolName marks it so the
                        // egress rescale pass exempts it structurally (the loop
                        // guard — without this, reading an original would just
                        // get it shrunk again, #3266's cycle). Ephemeral like
                        // every acp_loop_* record: never persisted, never seen
                        // by the client (#1548).
                        if (pr.image) {
                            const dataUrl = `data:${pr.image.mediaType};base64,${pr.image.base64}`;
                            const carrierMsg: BiliMessage = {
                                id: `acp_loop_r${round}_img_${pr.callId}`,
                                role: "user",
                                contentType: "text",
                                text: "[bili] 原图已读取,完整分辨率的原始图片如下。",
                                toolName: pr.name,
                                imageBase64: pr.image.base64,
                                imageMediaType: pr.image.mediaType,
                                rawResponsesItem: { type: "message", role: "user", content: [{ type: "input_text", text: "[bili] 原图已读取,完整分辨率的原始图片如下。" }, { type: "input_image", image_url: dataUrl }] },
                            };
                            coreMessages.push(carrierMsg);
                            if (threadContinue) threadDelta.push(carrierMsg);
                        }
                    } else if (ctx.visibilityMarkers !== false) {
                        coreMessages.push({
                            id: `acp_loop_r${round}_marker_${pr.callId}`,
                            role: "system",
                            contentType: "text",
                            text: buildVisibilityMarker(pr.name, pr.result),
                        });
                        // #2701: visibility markers are CLIENT-side noise; they
                        // are streamed to the client (emitMarker) and deliberately
                        // kept OUT of the thread delta — a server-side thread is
                        // append-only and would carry them forever.
                    }
                }
                const anyCompressFailed = proxyResults.some(
                    (pr) => (pr.name === "compress" || pr.name === "decompress") && proxyToolResultFailed(pr.result),
                );
                if (!ctx.textProtocol && !anyCompressFailed) {
                    const hidden = hideConsumedCompressCalls(ctx.session.state, coreMessages, ctx.config.isCompressTool);
                    if (hidden.hidden > 0) {
                        ctx.log(`[acp-loop] round ${round} hideConsumed hid ${hidden.hidden} compress record(s)`);
                        replaceMessages(coreMessages, hidden.messages);
                    }
                }
                // #10210/#10297: the durable compression tail. A compress result used to
                // ride the re-request as an ephemeral frame only — it vanished from the
                // next turn's served view, rewriting the frozen prefix tail (one cache
                // miss per compress event, #10210). Booking the FULL frames fixed the
                // tail but stored every fold summary a second time in the ledger (owner
                // report 2027-01-03, #10297): frames never retire, so every served
                // request carried the summary twice, forever. The durable row is now a
                // STUB pair — fixed pointer args + the real result: byte-stable across
                // turns like the full frames were, ~350B. The summary itself lives in its
                // acp_summary carrier alone; the receipt inside the stub's result row
                // carries only a bounded fingerprint of it (head 30 + tail 100 chars,
                // summaryFingerprintLine — a full-length summary can never fit, though a
                // ≤~131-char summary WOULD fit the excerpt verbatim: bounded per block).
                // The model's own tool-call stays visible (same callId + a pointer), so
                // function-calling continuity (#9882) is preserved; the pushed ephemeral
                // frames are dropped from the re-request once the stubs are booked.
                // FAILED compresses keep the receipt-row form (#5220 consumes the tag;
                // a stub there would duplicate the failure text).
                //
                // stubStripIds: frame id → its compress callId, for the frames to drop
                // once the durable stub pair is booked (the refresh serves the booked
                // stubs, so the frames must not also ride the re-request on top of them).
                // The callId lets the strip guard verify THIS call's stub is actually
                // served before dropping its frames (a stale hook view carrying an
                // OLDER stub must not lose this round's exchange).
                const stubStripIds = new Map<string, string>();
                {
                    const compressResults = proxyResults.filter((pr) => pr.name === "compress");
                    const receiptStore = getStore()?.egressOpLogStore();
                    // Defensive gate: runCompressLoop only ever runs on the server-injected
                    // proxy path (src/server/relay.ts) — the plugin lane applies folds
                    // directly, and #9963 sets skipCarrierBooking:false there, so no
                    // production caller sets it true (#9740 history: the plugin channel
                    // once owned its compress pair in the CLIENT's follow-up history).
                    // The frames of THIS loop ride as ephemeral acp_loop_* records; the
                    // durable booking below is what makes the tail byte-stable.
                    if (compressResults.length > 0 && receiptStore && !ctx.skipCarrierBooking) {
                        preFlushEgressPendingForFold({ sessionId: ctx.session.id, handle: ctx.egressPendingHandle });
                        for (const pr of compressResults) {
                            const failed = proxyToolResultFailed(pr.result);
                            // FAILED results (proxyToolResultFailed matches only a first line
                            // containing "FAILED"): the streamed receipt marker becomes a
                            // durable assistant row (#10210 byte-stable tail; #5220 consumes
                            // the tag and its all-failed round path rebuilds the receipt
                            // there). A stub here would duplicate the failure text across
                            // the rcpt row AND a tool row. NOTE: refusal receipts —
                            // "[Compression refused…", circuit-breaker / gate / unprompted
                            // (#8193 family) — carry no "FAILED" first line, so they take
                            // the stub path below like no-ops; that is strictly better than
                            // the pre-stub receipt-row form, which double-texted them (a
                            // receipt row AND the ephemeral frame on the same re-request).
                            if (failed) {
                                const booked = recordEgressGenerationOrphanEx({
                                    store: receiptStore,
                                    sessionId: ctx.session.id,
                                    message: {
                                        id: `acp_receipt_${pr.callId}`,
                                        role: "assistant",
                                        contentType: "text",
                                        text: buildVisibilityMarker(pr.name, pr.result),
                                    },
                                    nowMs: Date.now(),
                                });
                                if (booked) bookedCompressReceiptTag = booked.tag;
                                continue;
                            }
                            // fold / no-op: book the durable exchange as a STUB pair — fixed
                            // pointer args + the REAL result. The model's original args carry
                            // the full fold summary; booking them stored the SAME summary a
                            // second time in the ledger (owner report 2027-01-03, #10297),
                            // and frames never retire, so every served request carried it
                            // twice, forever. The stub keeps the tail byte-stable across turns
                            // (#10210) at ~350B, summary only in its acp_summary carrier.
                            // pr.result is the receipt text the model must see — and its ONLY
                            // copy (no separate receipt row for this class: that was the
                            // no-op double-text, owner report 2027-01-03). tc booked first so
                            // rid order matches wire order.
                            // ONE atomic booking (review M1 / B minor-2): the pair lands
                            // in a single egressAppendTurn transaction — a storage fault
                            // between two sequential single-row appends would otherwise
                            // leave a permanently-orphaned function_call row (rows never
                            // retire, #9298) that 400s every later served request. The
                            // throw path is wrapped per the seam's documented contract: a
                            // recording failure must not break the response path, and
                            // with the pair atomic a throw leaves NOTHING booked — the
                            // pushed frames stay and the re-request still carries the
                            // exchange (graceful pre-stub behavior).
                            let pairBooked = false;
                            try {
                                pairBooked = recordEgressGenerationPairEx({
                                    store: receiptStore,
                                    sessionId: ctx.session.id,
                                    messages: [
                                        {
                                            id: `acp_stub_tc_${pr.callId}`,
                                            role: "assistant",
                                            contentType: "tool-call",
                                            toolName: "compress",
                                            toolCallId: pr.callId,
                                            text: COMPRESS_STUB_ARGS,
                                        } as EgressSourceMsg,
                                        {
                                            id: `acp_stub_tool_${pr.callId}`,
                                            role: "tool",
                                            contentType: "tool-result",
                                            toolName: "compress",
                                            toolCallId: pr.callId,
                                            text: pr.result,
                                        } as EgressSourceMsg,
                                    ],
                                    nowMs: Date.now(),
                                }) !== null;
                            } catch (err) {
                                ctx.log(`[acp-loop] round ${round} compress stub booking failed (${err instanceof Error ? err.message : String(err)}); keeping the ephemeral frames`);
                                loggerLog("warn", `[acp-loop] compress stub pair booking failed for ${pr.callId}; frames kept (session ${ctx.session.id})`);
                            }
                            if (pairBooked) {
                                // The booked stubs now ride the served view — drop the pushed
                                // ephemeral frames so the re-request carries the exchange
                                // exactly once (applied after the refresh below; on refresh
                                // failure the frames stay = graceful pre-stub behavior).
                                stubStripIds.set(`acp_loop_r${round}_asst_tc_${pr.callId}`, pr.callId);
                                stubStripIds.set(`acp_loop_r${round}_tool_${pr.callId}`, pr.callId);
                            }
                        }
                    }
                }
                // #422: a successful compress changed the session state — refresh
                // the fold so the re-request shows the post-compress view. A
                // successful absorb does the same (state.absorbed grew; the
                // refresh's processTurn + hideAbsorbedView drop the pair). A
                // no-op re-absorb ("already absorbed") also passes this check —
                // its refresh is a harmless identical-view re-fold. Falls back
                // to the pre-compress view (previous behavior) if the host hook
                // is absent or throws.
                const absorbName = activeAbsorbToolName(ctx.session, ctx.config);
                if (
                    ctx.refreshFolded &&
                    proxyResults.some((pr) => (pr.name === "compress" || pr.name === absorbName) && !proxyToolResultFailed(pr.result))
                ) {
                    try {
                        const refreshed = await ctx.refreshFolded(coreMessages);
                        if (refreshed.length > 0) {
                            replaceMessages(coreMessages, refreshed);
                            // #10297/#10210: the durable stub pair now rides the served
                            // view — drop the pushed ephemeral frames so the re-request
                            // carries the exchange exactly once. ONLY when the refreshed
                            // view actually serves THIS call's stub (the real refreshFolded
                            // re-reads the ledger after the booking above, so every booked
                            // callId is present; a host hook returning a stale/partial
                            // view — an OLDER stub present, this round's absent — must NOT
                            // lose this round's exchange: then the frames stay, graceful
                            // pre-stub behavior).
                            if (stubStripIds.size > 0) {
                                const servedStubCallIds = new Set(
                                    refreshed
                                        .filter((m) => m.contentType === "tool-call" && m.toolName === "compress" && m.text === COMPRESS_STUB_ARGS)
                                        .map((m) => String(m.toolCallId ?? "")),
                                );
                                const kept = coreMessages.filter((m) => {
                                    const callId = stubStripIds.get(String(m.id ?? ""));
                                    return callId === undefined || !servedStubCallIds.has(callId);
                                });
                                if (kept.length !== coreMessages.length) replaceMessages(coreMessages, kept);
                            }
                            // The fold has now materialized in a request the
                            // model actually sees — the next usage report is
                            // post-fold reality; keeping the credit would net
                            // the savings twice (recordUsage).
                            ctx.session.stats.compressCreditTokens = 0;
                            ctx.log(`[acp-loop] round ${round}: re-request view refreshed to post-compress fold`);
                        }
                    } catch (err) {
                        ctx.log(`[acp-loop] round ${round}: fold refresh failed (${String(err)}); keeping pre-compress view`);
                        loggerLog("warn", `[acp-loop] fold refresh failed: ${String(err)}`);
                    }
                }
            }

            for (const tc of realToolCalls) {
                if (tc.passthrough) continue;
                replyKind = undefined;
                ctx.reply?.tool(`tool_${++replyPart}`, tc.name, tc.callId, tc.arguments);
                yield adapter.emitToolCall(tc);
            }

            // Re-request so the model receives the proxy-tool result and can
            // continue (standard function-calling continuation: the proxy acts as
            // the client, executes compress/decompress/acp_status/search, then
            // feeds the result back as a normal tool output via functionCallIds
            // above — success OR failure alike). The model sees the result and
            // decides its next action (retry a different range, or stop). A failed
            // compress returns its failure as the tool output, so the model is not
            // blind to why it failed. MAX_LOOP_ROUNDS bounds runaway loops.
            const reRequest = proxyResults.length > 0 && realCalls === 0;
            if (!reRequest) {
                // #887: nothing is learned from a truncated stream — the
                // window is a deployment property (#987), and stream cuts are
                // indistinguishable from network noise mid-stream.
                if (!sawDone) {
                    const partialText = assistantText.length;
                    const partialReasoning = assistantReasoning.length;
                    const detail = streamError !== undefined ? `upstream stream error: ${streamError}` : "no completion event";
                    const msg = `upstream stream truncated (${detail}; round ${round}, ${partialText} text chars + ${partialReasoning} reasoning chars received)`;
                    ctx.log(`[acp-loop] round ${round}: ${msg}`);
                    // #8920: frames already went out in real time; the finally
                    // block folds whatever streamed into the early row.
                    yield adapter.emitError(msg);
                    return;
                }
                // #8920: save() folds the FULL reply into the early-minted row
                // (same rid the wire already carries); the tag went out in real
                // time at the first text frame — nothing left to flush here.
                if (!truncatedDone && streamError === undefined && finishReason !== "failed" && finishReason !== "incomplete" && finishReason !== "error" && !signal?.aborted) ctx.reply?.save();
                // #9036: mint the wire anchor from the row save() JUST booked —
                // the ledger's last res row for this reply, ANY content type. A
                // reply ending on a tool-call / reasoning part books rows the
                // value-start res tag never covered; the anchor lets the
                // incremental probe fork at the real last row instead of going
                // stale on the last text row. Nothing booked (interrupted /
                // failed / plane off) => no anchor. #9470: the frame rides the
                // adapter's REASONING channel (emitReasoning) — a text block
                // renders as a separate visible entry that interleaves with the
                // tool calls and breaks the host's auto-fold/grouping; the
                // reasoning channel renders folded. Never through fwd(): it is
                // a bili-rendered tag, not forwarded upstream bytes.
                const anchorTag = ctx.reply?.anchorTag() ?? null;
                if (anchorTag !== null) yield adapter.emitReasoning(anchorTag);
                // A passthrough round already streamed the upstream's own finish
                // chunk + [DONE] verbatim (original id + order); re-emitting a
                // regenerated completion would duplicate them.
                if (suppressCompletion) {
                    // #9036: the held terminal frames replay verbatim, AFTER the
                    // anchor — the anchor must precede the upstream's [DONE].
                    for (const item of heldTail) yield fwd(adapter.citeTextSnapshot?.(item.chunk) ?? item.chunk, false, item.stateless);
                } else {
                    const completion = adapter.emitCompletion({ finishReason, usage, terminalExtra });
                    yield adapter.citeTextSnapshot?.(completion) ?? completion;
                }
                return;
            }

            // Graceful termination at the loop limit — NEVER a degenerate empty
            // completion; surface whatever text/markers were produced this round.
            if (round >= MAX_LOOP_ROUNDS) {
                ctx.log(`[acp-loop] round ${round} hit MAX_LOOP_ROUNDS; completing gracefully`);
                loggerLog("warn", `[acp-loop] loop limit (${MAX_LOOP_ROUNDS}) reached; completing gracefully`);
                // #8920: frames already streamed; the finally block folds the
                // streamed state into the early row (save() does not run here).
                yield adapter.emitCompletion({ finishReason: "length", usage, terminalExtra });
                return;
            }

            // Failed-only-round contract — history #156/#4186/#4217, current #5220:
            // a round whose proxy results are ALL failed compress/decompress used
            // to end the turn here with a fabricated "length" finish. Cache-clean
            // (the ephemeral failure frames never reach upstream, #1548) but fatal
            // to the user: no client on any wire auto-continues "length" (OpenAI:
            // no such convention; Anthropic: not even a legal stop reason), so one
            // bad compress call killed a running task mid-work (#5220 report;
            // #5179 Anthropic field case). #5220 flips the default: feed the
            // failure to the MODEL and let IT decide. The retry body carries ONE
            // plain assistant receipt whose bytes are exactly the visibility
            // markers already streamed to the client, so the client's transcript
            // carries the same bytes into its next request and the provider's
            // frozen prefix never diverges — no ephemeral frames, no seam, fuzz
            // stays green. Bounded twice over: the narrow #156 breaker (every
            // signature in the round already failed before → ping-pong → break)
            // and MAX_LOOP_ROUNDS above. Threads-continue turns and
            // visibilityMarkers=false requests keep the old contract: their client/
            // delta view lacks the marker bytes, so a receipt-only body would
            // carry server-invisible bytes upstream — exactly the seam #4186
            // forbids.
            const failedMutating = proxyResults.filter(
                (pr) => (pr.name === "compress" || pr.name === "decompress") && proxyToolResultFailed(pr.result),
            );

            if (!probeWarned) {
                const probing = recordProbeFailures(probeFailures, failedMutating);
                if (probing) {
                    probeWarned = true;
                    ctx.log(`[acp-loop] round ${round}: model probed ${probing.values.length} distinct ${probing.label} values (${probing.values.join(", ")}) in failed compress calls — sparse ref-space enumeration (#3302); the receipts carry the live range table`);
                    loggerLog("warn", `[acp-loop] compress probe family at round ${round}: ${probing.values.length} distinct ${probing.label} values failed (${probing.values.join(", ")}) (#3302)`);
                }
            }

            if (reRequest && failedMutating.length > 0 && failedMutating.length === proxyResults.length) {
                const sigs = failedMutating.map((pr) => failedCallSignature(pr.name, pr.arguments));
                const stuck = sigs.every((s) => failedSigs.has(s));
                const receiptable = !stuck && ctx.visibilityMarkers !== false && !threadContinue;
                if (!receiptable) {
                    const why = stuck
                        ? "every failing signature already failed in an earlier round"
                        : "receipt channel unavailable (" + ([threadContinue ? "threads-delta" : null, ctx.visibilityMarkers === false ? "visibility markers off" : null].filter(Boolean).join(", ")) + ")";
                    ctx.log(`[acp-loop] round ${round}: failed-only mutating round (${why}); completing after ${round} round(s) instead of re-requesting (#156/#4186/#5220)`);
                    loggerLog("warn", `[acp-loop] failed compress/decompress round at round ${round}; breaking early (${why}) (#156/#4186/#5220)`);
                    // #8920: frames already streamed; the finally block folds the
                    // streamed state into the early row (save() does not run here).
                    yield adapter.emitCompletion({ finishReason: "length", usage, terminalExtra });
                    return;
                }
                sigs.forEach((s) => failedSigs.add(s));
                // Splice the retry body: strip THIS round's ephemeral failure
                // frames (they must never reach upstream — #1548/#4186) and
                // append the recovery receipt as a plain assistant message —
                // bytes identical to what emitMarker already streamed to the
                // client this round (same order, same dedup: seenMarkers holds
                // exactly what went out). Falls through to the normal
                // re-request path below.
                const dropIds = new Set<string>();
                for (const pr of failedMutating) {
                    dropIds.add(`acp_loop_r${round}_asst_tc_${pr.callId}`);
                    dropIds.add(`acp_loop_r${round}_tool_${pr.callId}`);
                }
                let kept = 0;
                coreMessages.forEach((message) => {
                    if (!dropIds.has(message.id)) coreMessages[kept++] = message;
                });
                coreMessages.length = kept;
                if (streamedMarkers.length > 0) {
                    ctx.log(`[acp-loop] round ${round}: failed-only mutating round; feeding the model a recovery receipt (${streamedMarkers.length} marker line(s)) and re-requesting (#5220)`);
                    // #10210: the receipt was booked as a durable state-table row above
                    // (bookedCompressReceiptTag). Prefix the SAME acp tag the ledger serve
                    // will stamp next turn so the round-2 re-request and every later turn
                    // carry byte-identical receipt bytes — no ephemeral untagged frame that
                    // the next turn silently replaces (the #10210 prefix break).
                    const rcptText = streamedMarkers.join("");
                    coreMessages.push({ id: `acp_loop_r${round}_rcpt`, role: "assistant", contentType: "text", text: bookedCompressReceiptTag ? `${bookedCompressReceiptTag}\n${rcptText}` : rcptText });
                } else {
                    // Every failure marker of this round was deduped against an
                    // earlier round — the client saw nothing new, so a receipt
                    // would be a zero-byte assistant frame (strict wires reject
                    // empty text blocks). Skip it: the body degrades to history +
                    // prose, stays cache-clean, and the signature breaker /
                    // MAX_LOOP_ROUNDS bound any resulting ping-pong.
                    ctx.log(`[acp-loop] round ${round}: failed-only mutating round; all markers deduped (nothing new reached the client), re-requesting without a receipt (#5220)`);
                }
            }

            ctx.log(`[acp-loop] round ${round}: proxy tool executed; re-requesting so the model sees the result`);

            if (signal?.aborted) break;

            // #2701: threads-continue turns build the delta-shaped body (see
            // buildLoopRequestBody); legacy full-rebuild otherwise.
            let newBody = await buildLoopRequestBody();
            if (knobBodyDumpEnabled()) {
                try {
                    const fs = await import("node:fs");
                    const path = await import("node:path");
                    const dumpDir = dumpsDir();
                    fs.mkdirSync(dumpDir, { recursive: true });
                    const sid = (ctx.session.id ?? "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
                    fs.writeFileSync(path.join(dumpDir, `req-${Date.now()}-${sid}-REREQUEST.json`), `${DUMP_PLAINTEXT_BANNER}\n${JSON.stringify(newBody, null, 2)}`);
                } catch { /* best-effort */ }
            }
            let respResult: { response: Response; clearTimer: () => void };
            try {
                try {
                    respResult = await fetchUpstream(newBody);
                } catch (e) {
                    // #539 follow-up: stripping replayed thinking only recovers a
                    // backend where thinking is OPTIONAL (Anthropic, and Gemini —
                    // its thoughtSignature check is what a stripped replay drops).
                    // On OpenAI/DeepSeek thinking mode reasoning_content is
                    // MANDATORY, so a strip-retry there guarantees another 400 plus
                    // a misleading log — gate the degraded retry to the wires that
                    // verify signatures. #5495: same fatality on an Anthropic-wire
                    // upstream that makes thinking mandatory WITHOUT signing it —
                    // a "must be passed back" 400 must propagate, not strip-retry.
                    if (
                        !(e instanceof UpstreamHttpError) ||
                        e.status < 400 ||
                        e.status >= 500 ||
                        degradedRetried ||
                        isThinkingModifiedError(e) ||
                        isReasoningRequiredError(e) ||
                        (ctx.protocol !== "anthropic" && ctx.protocol !== "google") ||
                        !coreMessages.some(isLoopThinking)
                    ) {
                        throw e;
                    }
                    degradedRetried = true;
                    const stripped = stripLoopThinking(coreMessages);
                    replaceMessages(coreMessages, stripped);
                    ctx.log(`[acp-loop] round ${round}: re-request rejected (${e.status}: ${e.body.slice(0, 200)}); retrying without replayed thinking blocks`);
                    loggerLog("warn", `[acp-loop] re-request rejected (${e.status}); retrying without thinking replay: ${e.body.slice(0, 200)}`);
                    newBody = await buildLoopRequestBody();
                    respResult = await fetchUpstream(newBody);
                }
            } catch (e) {
                if (!(e instanceof UpstreamHttpError)) {
                    // #1453: transport-level failure — no HTTP response ever
                    // arrived. Previously this escaped the loop and surfaced as
                    // a bare "fetch failed" stream error, killing the turn even
                    // though the round's compress may already have landed. End
                    // in-band like every other loop exit and tell the user what
                    // survived. Client abort keeps the old path (socket gone).
                    if (!signal?.aborted) {
                        const kind = classifyUpstreamFailure(e, { viaProxy: ctx.proxyUrl !== undefined });
                        let committedTokens = 0;
                        let committedBlocks = 0;
                        for (const pr of proxyResults) {
                            if (pr.name === "compress" && !proxyToolResultFailed(pr.result)) {
                                const saved = /~(\d[\d,]*) tokens saved/.exec(pr.result);
                                if (saved) committedTokens += Number(saved[1]!.replace(/,/g, ""));
                                const blocks = /(\d+) block\(s\)/.exec(pr.result);
                                if (blocks) committedBlocks += Number(blocks[1]);
                            }
                        }
                        const absorbed = proxyResults.some((pr) => pr.name === activeAbsorbToolName(ctx.session, ctx.config) && !proxyToolResultFailed(pr.result));
                        const note = committedTokens > 0
                            ? `compression committed (~${committedTokens.toLocaleString("en-US")} tokens saved${committedBlocks > 0 ? ` in ${committedBlocks} block(s)` : ""}); `
                            : absorbed ? "context work committed; " : "";
                        const msg = `${note}the follow-up request to the model failed (${TRANSPORT_FAILURE_LABELS[kind]}) before any response — your context is intact, resend your last message to continue`;
                        ctx.log(`[acp-loop] round ${round}: re-request transport failure (${kind}); ending turn in-band instead of throwing (#1453)`);
                        loggerLog("error", `[acp-loop] re-request transport failure after ${round} round(s): ${formatUpstreamError(e, requestOptions.url, ctx.proxyUrl, ctx.skippedProxy)}`);
                        // #8920: frames already streamed; the finally block folds
                        // the streamed state into the early row.
                        yield adapter.emitError(msg);
                        return;
                    }
                    throw e;
                }
                // #684 learn-on-failure: a 400 mentioning reasoning_content on
                // a thinking session is the split-turn signature — remember it
                // on the session so #651's reasoning-drop never fires here
                // again (kernel gate prevents the split; this closes the loop).
                // #2169: match BOTH field spellings — the chat wire says
                // reasoning_content, DeepSeek's Responses wire says reasoning_text.
                // #5495: DeepSeek's Anthropic-wire endpoint spells it content[].thinking.
                if (
                    e.status === 400 &&
                    /reasoning_(?:content|text)|content\[\]\.thinking/i.test(e.body) &&
                    ctx.session.metadata.strictReasoningEcho !== true
                ) {
                    ctx.session.metadata.strictReasoningEcho = true;
                    ctx.log(`[acp-loop] 400 mentions a reasoning echo field — learned strict reasoning echo for this session; #651 reasoning-drop disabled (#684/#2169)`);
                    loggerLog("warn", `[acp-loop] learned strictReasoningEcho (session ${ctx.session.id}); reasoning-drop disabled (#684)`);
                }
                // #762: persist the exact re-requested body on 4xx (env-gated: BILI_DUMP_4XX=1).
                if (e.status >= 400 && e.status < 500) {
                    dumpRejectedBody(e.status, ctx.session.id ?? "unknown", JSON.stringify(newBody));
                }
                const suffix = e.attempts > 1 ? ` after ${e.attempts} attempt(s)` : "";
                ctx.log(`[acp-proxy: compress loop upstream error ${e.status}${suffix}: ${e.body.slice(0, 200)}]`);
                loggerLog("error", `[acp-loop] upstream error ${e.status}${suffix}: ${e.body.slice(0, 200)}`);
                // #8920: frames already streamed; the finally block folds the
                // streamed state into the early row.
                yield adapter.emitError(`upstream error ${e.status}${suffix}: ${e.body.slice(0, 200)}`);
                return;
            }

            if (!respResult.response.body) {
                respResult.clearTimer();
                // #8920: frames already streamed; the finally block folds the
                // streamed state into the early row.
                yield adapter.emitError(`upstream error ${respResult.response.status}: empty response body`);
                return;
            }

            currentUpstream = adoptUpstream(respResult);
            roundBody = newBody;
        }
    } finally {
        // Consumer return or a parser throw can bypass the per-attempt cleanup.
        // Adapters have released their readers; cancelling a closed body is a no-op.
        void currentUpstream.cancel().catch(() => {});
        // #8920 (early mint): turns that never reach save() — truncated, aborted,
        // MAX_LOOP_ROUNDS, upstream/transport errors — would otherwise leave the
        // early row holding only the FIRST chunk's text while the client saw the
        // whole stream. Fold whatever streamed into that row here (best-effort;
        // foldEarly no-ops when save() already folded or nothing was minted).
        try {
            ctx.reply?.foldEarly();
        } catch {
            // A recording fault never breaks the response path; foldEarly already
            // logs the loud citation-assertion case itself.
        }
        // #2701: anthropic Threads — persist every response id observed this
        // turn (round 1's message_start id first, then one per internal
        // round) so an inbound continue targeting an id the PROXY itself
        // consumed gets rewritten to the current tail (see
        // server/thread-tracking.ts). In `finally` on purpose: an id whose
        // stream later died mid-parse was still consumed upstream, and this
        // runs on every exit shape including throws.
        // #9214: record the tail on BOTH create and continue turns — the relay
        // lane's next continue references the tail recorded here. Gating on
        // `threadContinue` alone deadlocked the relay: a CREATE turn never
        // recorded, so the following CONTINUE had no tail to reference and fell
        // back to CREATE forever.
        const threadKind = (requestBody.thread as { type?: unknown } | undefined)?.type;
        if (threadKind === "create" || threadKind === "continue") {
            for (const id of adapter.threadResponseIds?.() ?? []) {
                recordThreadTail(ctx.session, id);
            }
        }
        // #9382: responses delta lane — persist the wire response id(s) observed
        // this turn so the next client turn's CONTINUE can reference the last one
        // via previous_response_id. Mirrors the anthropic recording above; gated on
        // protocol (the responses adapter exposes threadResponseIds only when it
        // observed real upstream response ids). Harmless when the delta lane is
        // inactive (eg OFF): the recorded tail is simply never read.
        if (ctx.protocol === "responses") {
            // #9392: the wire tail persists via setSessionExt, which throws
            // through liveShadow() when persistence is disabled or the store is
            // proven-corrupt — the plugin.ts re-anchor stamp guards the same way.
            // This runs in the generation finally: an unguarded throw would kill
            // the whole turn (and skip the activeClearTimer cleanup below). A lost
            // tail record is safe — the next responses turn simply re-anchors with
            // a full CREATE. Loud log, never silent (rule 0).
            try {
                for (const id of adapter.threadResponseIds?.() ?? []) {
                    recordResponsesWireTail(ctx.session, id);
                }
            } catch (tailErr) {
                loggerLog("error", `[${ctx.session.id ?? "unknown"}] responses wire-tail record FAILED (${String(tailErr)}) — turn unaffected; the next responses turn re-anchors with a full CREATE`);
            }
        }
        if (activeClearTimer) {
            activeClearTimer();
            activeClearTimer = null;
        }
    }
}
