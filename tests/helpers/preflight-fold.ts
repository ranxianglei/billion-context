// Shared harness for preflight fold-mechanism tests under egress plane ON (#9319).
//
// Background: with egress default-on, a session armed for egress
// (metadata["egressAuthority"] === true) skips the preflight fold gate entirely
// (#9103) — the flow table is the sole content authority of an egress-on session,
// and the eg-mode over-window fold trigger is an unimplemented follow-up.
// egress-off is being deprecated, so fold-mechanism tests can no longer pin
// BILI_ROLLOUT_EGRESS_PLANE=0, and a plain e2e request (startServer + fetch)
// ALWAYS latches the session under eg-on, so preflight is skipped by design.
//
// The fold mechanism itself is unchanged for NON-egress sessions. The sanctioned
// way to exercise it under eg-on is a NON-LATCHED session driven at the
// preflight level (see tests/preflight-egress-skip.test.ts, which pins the
// egress-skip wiring separately). This helper builds that pattern: eg ON, a
// non-latched session, a mock summarization upstream, and a direct call to
// preflightCompressIfNeeded. The e2e forward/rebuild geometry (rebuilt-payload
// marker boundaries, usage-report baseline correction) is exercised by the e2e
// suites that drive non-egress lanes; here we assert the fold MECHANISM.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { afterEach } from "node:test";
import { createCore, defaultConfig, type CoreMessage } from "acp-kernel";
import type { ProxyOptions } from "../../src/config.ts";
import { SessionStore, _setStoreForTest } from "../../src/persist.ts";
import { getSession } from "../../src/session.ts";
import { outboundPayloadBreakdown, preflightCompressIfNeeded, type Prepared, type PreflightFailFast } from "../../src/server.ts";
import { CALIBRATION_PROVENANCE_TEXT_ONLY } from "../../src/util.ts";
import { _liveUpstreamTimersForTest, _resetFetchUtilForTest } from "../../src/fetch-util.ts";
import { refreshIncomingImageIndexFromCores } from "../../src/image-restore.ts";

process.env.NODE_ENV = "test";
_setStoreForTest(new SessionStore({ enabled: false }));

// Per-file teardown: no leaked upstream timers across tests.
export function installFoldTeardown(): void {
    afterEach(() => {
        assert.equal(_liveUpstreamTimersForTest(), 0);
        _resetFetchUtilForTest();
    });
}

const DEFAULT_SUMMARY_TEXT =
    "PREFLIGHT SUMMARY: the segment covered a multi-step debugging session. " +
    "Key decisions: chose the preflight approach over lossy truncation because the payload must stay coherent. " +
    "Files touched: src/a.ts:10, src/b.ts:20. Outcome: fixed and verified by tests.";

export function asciiConversation(repeats = 250, count = 12): CoreMessage[] {
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < count; i++) {
        const role = i % 2 === 0 ? "user" : "assistant";
        const filler = ("MARKER_" + i + "_content_").repeat(repeats);
        msgs.push({ id: "m" + i, role, contentType: "text", text: "Message " + i + " of the long conversation. " + filler });
    }
    return msgs;
}

export function cjkConversation(chars = 2495, count = 12): CoreMessage[] {
    const phrase = "上下文切换测试模型窗口大小";
    const filler = phrase.repeat(208).slice(0, chars);
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < count; i++) {
        const role = i % 2 === 0 ? "user" : "assistant";
        msgs.push({ id: "m" + i, role, contentType: "text", text: "M" + i + "_" + filler });
    }
    return msgs;
}

// INTERNAL_ONLY (#9319 harness): these types are referenced only inside this
// helper file — test callers pass object/string literals, so they must not be
// exported (unused-exports guard). Drop the `export` keyword per the guard fix.
type FoldMode = "overflow" | "overflow-fresh" | "fits";
type FoldProtocol = "responses" | "openai" | "anthropic" | "google";

interface FoldHarnessOptions {
    messages: CoreMessage[];
    mode?: FoldMode;
    protocol?: FoldProtocol;
    model?: string;
    summaryText?: string;
    // Per-call summary text control (for multi-range walk tests): idx is the
    // 1-based summarization-call number. Return "" to make that call's summary
    // UNUSABLE (empty text + a size-driven stop_reason, which #2832 keeps on
    // the halving path rather than the deterministic-empty class).
    summaryTextFor?: (idx: number) => string;
    windowFactor?: number;
    fitsFactor?: number;
    fixedWindow?: number;
    sessionPrefix?: string;
    // Kernel-config overrides (deep-fold / budget tests need preserveRecent and
    // compress min/max tuned to the fixture, not the harness defaults).
    configWindow?: number;
    configOptions?: {
        preserveRecentMessages?: number;
        preserveRecentTokens?: number;
        compress?: { minCompressRange: number; maxSummaryLength: number; minSummaryLength: number };
        protectedTools?: string[];
    };
    // Per-call summary RESPONSE control (status + raw body) for fail-fast /
    // error-path tests: return undefined to fall back to the default 200 +
    // protocol summary. idx is the 1-based summarization-call number.
    summaryResponseFor?: (idx: number) => { status?: number; contentType?: string; body?: string } | undefined;
    // --- #9437 migration extensions -------------------------------------
    // Custom headers on the fake client request (codex UA, x-bili-plugin,
    // APIG resign markers). Merged over the default content-type header.
    reqHeaders?: Record<string, string>;
    // Override the mode-derived lastInputTokens (e.g. the codex headroom
    // geometry: payload fits the window but exceeds the 90% health bar).
    lastInputTokens?: number;
    // Baseline source tag. "overflow-arm" is the ONLY source that counts as
    // upstream overflow evidence (server.ts noOverflowEvidence); "usage" is
    // tolerance evidence and leaves image arbitration open to forward.
    lastInputTokensSource?: "usage" | "overflow-arm";
    // Upstream-proven window wall (session.stats.overflowArmTokens). >0 makes a
    // deterministic size exhaustion answer 413 (evidence) instead of forwarding.
    overflowArmTokens?: number;
    overflowArmCompletionReserve?: number;
    // Custom wire-body builder, used for BOTH the initial body and the
    // post-fold rebuild (e.g. responses patchResponsesInput, image bodies,
    // tool_calls bodies). Defaults to buildRequestBody(protocol, model, msgs).
    wireBodyFor?: (messages: CoreMessage[]) => string;
    // Extra fields merged onto the Prepared (responsesProjection,
    // anthropicBillingBlock, pluginMode, anthropicSystem, ...).
    preparedExtra?: Partial<Prepared>;
    // Extra ProxyOptions fields (imageBilling, resign settings, ...).
    optsExtra?: Partial<ProxyOptions>;
    // Custom upstream handler for the summary/forward requests (e.g. the
    // #3226 SDK-HMAC signature verifier). Return undefined to fall back to the
    // default summary/forward response. Receives the raw body + request.
    upstreamHandler?: (raw: string, req: http.IncomingMessage) => { status: number; contentType?: string; body: string } | undefined;
    // Skip the "fixture needs an advertised candidate" assertion. For
    // futility fixtures (#1841 A/A2) the intended geometry has ZERO
    // compressible ranges (or a provably insufficient pool) — the walk skips
    // the round without spending a summary call.
    requireAdvertisedCandidate?: boolean;
}

export interface FoldHarness {
    session: ReturnType<typeof getSession>;
    core: ReturnType<typeof createCore>;
    config: ReturnType<typeof defaultConfig>;
    opts: ProxyOptions;
    prepared: Prepared;
    route: { upstream: string; rewrittenUrl: string };
    limit: number;
    logs: string[];
    summaryRequests: string[];
    summaryCalls: () => number;
    activeBlocks: () => Array<Record<string, unknown>>;
    teardown: () => Promise<void>;
    run: () => Promise<Prepared | PreflightFailFast>;
}

function summaryResponse(protocol: FoldProtocol, text: string): unknown {
    // Empty text = an UNUSABLE summary. Use a size-driven stop_reason (not
    // end_turn) so #2832's deterministic-empty classifier does not turn it into
    // a dead-probe verdict that stops the walk after three strikes.
    const unusable = text === "";
    if (protocol === "responses") {
        return unusable
            ? { output: [], incomplete_details: { reason: "max_output_tokens" } }
            : { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] };
    }
    if (protocol === "openai") {
        return { choices: [{ message: { role: "assistant", content: text }, finish_reason: unusable ? "length" : "stop" }] };
    }
    if (protocol === "anthropic") {
        return { content: [{ type: "text", text }], stop_reason: unusable ? "max_tokens" : "end_turn" };
    }
    return { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: unusable ? "MAX_TOKENS" : "STOP" }] };
}

function buildRequestBody(protocol: FoldProtocol, model: string, messages: CoreMessage[]): string {
    // NOTE: this builder only feeds prepared.body (the client's inbound wire);
    // the mock upstream only ever sees bili-built SUMMARIZATION egress
    // (stream:false), so the stream flag here is informational. Keep it set on
    // every branch anyway so a future protocol can't be silently misread as a
    // summary request (#9437 review n1).
    const simple = messages.map((m) => ({ role: m.role, content: m.text }));
    if (protocol === "responses") {
        return JSON.stringify({ model, stream: true, input: simple });
    }
    if (protocol === "openai") {
        return JSON.stringify({ model, stream: true, messages: simple });
    }
    if (protocol === "anthropic") {
        return JSON.stringify({ model, stream: true, max_tokens: 1024, messages: messages.map((m) => ({ role: m.role, content: [{ type: "text", text: m.text }] })) });
    }
    return JSON.stringify({ model, stream: true, contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.text }] })) });
}

function requestPath(protocol: FoldProtocol): string {
    if (protocol === "responses") return "/responses";
    if (protocol === "anthropic") return "/v1/messages";
    if (protocol === "google") return "/v1beta/models/x:generateContent";
    return "/v1/chat/completions";
}

export async function makeFoldHarness(options: FoldHarnessOptions): Promise<FoldHarness> {
    const messages = options.messages;
    const mode: FoldMode = options.mode ?? "overflow";
    const protocol: FoldProtocol = options.protocol ?? "responses";
    const model = options.model ?? "claude-small";
    const summaryText = options.summaryText ?? DEFAULT_SUMMARY_TEXT;
    const windowFactor = options.windowFactor ?? 0.6;
    const fitsFactor = options.fitsFactor ?? 2.0;

    const prevEnv = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1"; // eg ON — the whole point of #9319
    // #9437 review m4: restore the env + close the server if setup throws after
    // the env write (listen failure / assert / config build), so eg never leaks
    // into the rest of the process.
    const restoreEnv = (): void => {
        if (prevEnv === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEnv;
    };
    let upstream!: http.Server;
    try {
    const summaryRequests: string[] = [];
    upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            if (options.upstreamHandler) {
                const custom = options.upstreamHandler(raw, req);
                if (custom) {
                    res.writeHead(custom.status, { "content-type": custom.contentType ?? "application/json" });
                    res.end(custom.body);
                    return;
                }
            }
            let parsed: { stream?: boolean } = {};
            try { parsed = JSON.parse(raw); } catch { /* keep {} */ }
            if (!parsed.stream) {
                summaryRequests.push(raw);
                const idx = summaryRequests.length;
                const override = options.summaryResponseFor ? options.summaryResponseFor(idx) : undefined;
                if (override) {
                    res.writeHead(override.status ?? 200, { "content-type": override.contentType ?? "application/json" });
                    res.end(override.body ?? "");
                    return;
                }
                const text = options.summaryTextFor ? options.summaryTextFor(idx) : summaryText;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(summaryResponse(protocol, text)));
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(summaryResponse(protocol, summaryText)));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    assert.ok(address && typeof address === "object");
    const origin = "http://127.0.0.1:" + address.port;
    const path = requestPath(protocol);
    const url = origin + path;

    const session = getSession((options.sessionPrefix ?? "preflight-fold-") + randomUUID());
    const core = createCore();
    const config = defaultConfig(options.configWindow ?? 10_000, {
        preserveRecentMessages: options.configOptions?.preserveRecentMessages ?? 0,
        preserveRecentTokens: options.configOptions?.preserveRecentTokens ?? 0,
        ...(options.configOptions?.compress ? { compress: options.configOptions.compress } : {}),
        ...(options.configOptions?.protectedTools ? { protectedTools: options.configOptions.protectedTools } : {}),
    });
    const buildBody = options.wireBodyFor ?? ((msgs: CoreMessage[]) => buildRequestBody(protocol, model, msgs));
    const prepared: Prepared = {
        body: buildBody(messages),
        session,
        processedMessages: messages,
        originalMessages: messages,
        protocol,
        stream: true,
        compressInjected: false,
        pluginMode: false,
        flowSystem: "",
        ...(options.preparedExtra ?? {}),
    } as Prepared;
    const opts: ProxyOptions = {
        host: "127.0.0.1", port: 0, upstream: url, routes: {},
        proxy: "", proxyMode: "direct", proxySource: "direct",
        modelContextLimit: config.modelContextLimit, kernelConfig: config,
        compress: { injectTool: false, injectNudge: false },
        promptCache: { routing: "auto" }, compat: { roles: {} },
        streamErrorShape: "protocol", sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, passthroughSource: null,
        autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest",
        advisoryCheck: false, releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
        ...(options.optsExtra ?? {}),
    };
    const route = { upstream: url, rewrittenUrl: url };
    const parts = outboundPayloadBreakdown(prepared, opts, route, path);
    const rawText = parts.textEstimate + parts.overheadEstimate;

    const limit = options.fixedWindow ?? (mode === "fits" ? Math.ceil(rawText * fitsFactor) : Math.ceil(rawText * windowFactor));
    config.modelContextLimit = limit;
    opts.modelContextLimit = limit;
    const lastInput = options.lastInputTokens !== undefined
        ? options.lastInputTokens
        : mode === "overflow" ? Math.ceil(limit * 1.05)
        : mode === "fits" ? Math.ceil(rawText * 0.5)
        : 0;
    session.stats.lastInputTokens = lastInput;
    session.stats.lastInputTokensSource = options.lastInputTokensSource ?? "usage";
    session.stats.lastInputTokensOrigin = origin;
    session.stats.calibratedEstimate = 1.0;
    session.stats.calibratedEstimateOrigin = origin;
    session.stats.calibratedEstimateModel = model;
    session.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;
    session.metadata.lastModel = model;
    if (options.overflowArmTokens !== undefined) {
        session.stats.overflowArmTokens = options.overflowArmTokens;
        session.stats.overflowArmCompletionReserve = options.overflowArmCompletionReserve ?? 0;
    }

    const req = new http.IncomingMessage(new net.Socket());
    req.method = "POST";
    req.url = path;
    req.headers = { "content-type": "application/json", ...(options.reqHeaders ?? {}) };
    const res = new http.ServerResponse(req);
    const logs: string[] = [];

    const teardown = async () => {
        const closed = once(upstream, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        upstream.closeAllConnections?.();
        await closed;
        req.destroy();
        res.destroy();
        restoreEnv();
    };

    const run = async () => {
        const tokenCount = mode === "overflow-fresh" ? Math.ceil(rawText) : lastInput;
        const turn = core.processTurn({ messages, state: session.state, config, tokenCount, renderTags: "text-only" });
        // The walk re-runs processTurn and adopts its own post-turn state (which
        // carries the content-hash refs), and the image index below keys off
        // turn.state directly — so we deliberately do NOT reassign
        // session.state here. Reassigning it perturbs the walk's own fit
        // estimate (#4288: the post-turn state reads ~13% smaller, so the walk
        // then believes a fitting payload already clears the target) and
        // suppresses the fold for the headroom/bar fixtures.
        prepared.nudge = turn.nudge ?? undefined;
        // #1995: index this turn's incoming images by ref (spilling pixels to
        // disk) BEFORE the fold can remove them — the same post-prepare refresh
        // the server runs, so image-budget fixtures can resolveDecompress a
        // folded image by its ref. No-op when the messages carry no images.
        // Key off the post-turn state (turn.state) WITHOUT reassigning
        // session.state: the walk re-runs processTurn and adopts its own
        // post-turn state (which carries the same content-hash refs), and
        // reassigning here would perturb the walk's fit estimate (#4288) and
        // suppress the fold for headroom/bar fixtures.
        session.incomingImageIndex = refreshIncomingImageIndexFromCores(messages, turn.state, session.id, session.incomingImageIndex);
        if (mode !== "fits" && options.requireAdvertisedCandidate !== false) {
            assert.ok((prepared.nudge?.compressibleRanges.length ?? 0) > 0, "fixture needs an advertised candidate");
        }
        // runPrepare mirrors the real prepare pipeline: re-running it after the
        // walk folded re-executes processTurn over the SAME messages with the
        // now-updated session.state, yielding the post-fold view whose wire body
        // is what actually ships. Incrementing stats.requests mirrors prepare()
        // (the server decrements it again when it reuses the rebuild, #5974).
        const runPrepare = async (isReprepare?: boolean): Promise<Prepared> => {
            if (!isReprepare) return prepared;
            session.stats.requests += 1;
            const rebuiltTurn = core.processTurn({ messages, state: session.state, config, tokenCount, renderTags: "text-only" });
            const view = rebuiltTurn.messages.length > 0 ? rebuiltTurn.messages : messages;
            let body: string;
            let parsedBody: unknown;
            try {
                body = buildBody(view);
                try { parsedBody = JSON.parse(body); } catch { parsedBody = undefined; }
            } catch {
                body = Buffer.isBuffer(prepared.body) ? prepared.body.toString("utf8") : prepared.body;
                parsedBody = undefined;
            }
            return { ...prepared, body, parsedBody, processedMessages: view, nudge: rebuiltTurn.nudge ?? prepared.nudge };
        };
        const inboundBody = Buffer.isBuffer(prepared.body) ? prepared.body : Buffer.from(prepared.body, "utf8");
        return preflightCompressIfNeeded(prepared, runPrepare, req, inboundBody, res,
            opts, core, config, limit, model, undefined, undefined, route, undefined, false,
            (_level, msg) => logs.push(msg), session.id);
    };

    return {
        session, core, config, opts, prepared, route, limit, logs, summaryRequests,
        summaryCalls: () => summaryRequests.length,
        activeBlocks: () => ((session.state.blocks ?? []) as unknown as Array<Record<string, unknown>>).filter((b) => b.active),
        teardown,
        run,
    };
    } catch (err) {
        // Setup threw after the env write / server start: do not leak eg-on or a
        // listening socket into the rest of the process (#9437 review m4).
        upstream.close();
        upstream.closeAllConnections?.();
        restoreEnv();
        throw err;
    }
}
