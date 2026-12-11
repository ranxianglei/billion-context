import http from "node:http";
import type { CompressionCore, Config, MessageContentType, MessageRole } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { agentProviderRecipes } from "./agent-providers.js";
import { billOutputUsage, stampBillingPrice } from "./billing.js";
import { settleUsageReport } from "./cache-ledger.js";
import { warnCacheCollapse } from "./cache-warn.js";
import { resolveCompress, resolveCompressPrompts, resolveCompressSurfaceDetailed, resolveRequestConfig } from "./compress-settings.js";
import { lookupContextLimit, resolveModelEntry, findRoute, type ProxyOptions } from "./config.js";
import { renderNone as knobRenderNone } from "./knobs.js";
import { enterSessionContext } from "./logger.js";
import { pluginAgentHeader, pluginReportedContextWindow, pluginRuntimeInfoForConversation, recordPluginSession, rememberPluginMessages } from "./plugin.js";
import { contextFromRegistry, peekRegistryContext } from "./registry.js";
import { BodyTooLargeError, readBody } from "./server.js";
import { resolveLaneDecisions } from "./server/lane-decisions.js";
import { normalizeIncomingCoreIds, prepareCoreTurn, toPluginMessage, type PluginMessage } from "./server/prepare-core.js";
import { acquireInFlight, getSessionAsync, markDirty, peekSession, releaseInFlight, withSessionLock, type Session } from "./session.js";
import { normalizeUpstreamOrigin, reserveOutputHeadroom, resolveOutputHeadroomCap, shouldReserveOutputHeadroom } from "./util.js";

export const PLUGIN_PREPARE_PATH = "/__bili/plugin/prepare";
export const PLUGIN_USAGE_PATH = "/__bili/plugin/usage";

const MAX_ID_LEN = 512;
const RESERVED_SUMMARY_PREFIX = "acp_summary_";
const VALID_ROLES = new Set<string>(["user", "assistant", "system", "tool"]);
const VALID_CONTENT_TYPES = new Set<string>(["text", "tool-call", "tool-result", "reasoning"]);

export interface PluginPrepareRequest {
    conversationId: string;
    model: string;
    provider?: string;
    upstreamOrigin?: string;
    contextWindow?: number;
    maxOutputTokens?: number;
    systemText?: string;
    messages: PluginMessage[];
    renderTags?: "none" | "text-only" | "text-plus-tool-result";
}

export interface PluginPrepareResponse {
    ok: true;
    passthrough: boolean;
    sessionId: string;
    messages: PluginMessage[];
    systemAppend?: string;
    nudge?: { text: string; severity?: "soft" | "medium" | "hard" | "emergency" };
    meta: {
        inputCount: number;
        outputCount: number;
        foldedCount: number;
        activeBlocks: number;
        estimatedTokens: number;
        contextLimit: number;
        turnSeq: number;
    };
}

export interface PluginUsageRequest {
    conversationId: string;
    turnSeq?: number;
    model: string;
    provider?: string;
    upstreamOrigin?: string;
    usage: {
        inputTokens: number;
        cachedTokens?: number;
        cacheWriteTokens?: number;
        outputTokens: number;
        reasoningTokens?: number;
    };
    at?: number;
    replyMessages?: PluginMessage[];
}

export interface PluginUsageResponse {
    ok: true;
    sessionId: string;
    contextTokens: number;
    hitPct?: number;
}

interface PluginPrepareDeps {
    opts: ProxyOptions;
    core: CompressionCore;
    config: Config;
    log: (level: string, msg: string) => void;
}

function jsonReply(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
}

function finitePositiveInt(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

function finiteNonNegative(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function parsePluginMessages(raw: unknown): { ok: true; messages: BiliMessage[] } | { ok: false; error: string } {
    if (!Array.isArray(raw)) return { ok: false, error: "messages must be an array" };
    const out: BiliMessage[] = [];
    for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
            return { ok: false, error: `messages[${i}] must be an object` };
        }
        const rec = item as Record<string, unknown>;
        const role = rec.role;
        if (typeof role !== "string" || !VALID_ROLES.has(role as MessageRole)) {
            return { ok: false, error: `messages[${i}].role is invalid` };
        }
        const contentType = rec.contentType;
        if (typeof contentType !== "string" || !VALID_CONTENT_TYPES.has(contentType as MessageContentType)) {
            return { ok: false, error: `messages[${i}].contentType is invalid` };
        }
        const rawId = rec.id;
        if (rawId !== undefined && typeof rawId !== "string") {
            return { ok: false, error: `messages[${i}].id must be a string` };
        }
        const id = typeof rawId === "string" ? rawId.trim() : "";
        if (id.length > MAX_ID_LEN) {
            return { ok: false, error: `messages[${i}].id exceeds ${MAX_ID_LEN} chars` };
        }
        if (id.startsWith(RESERVED_SUMMARY_PREFIX)) {
            return { ok: false, error: `messages[${i}].id uses reserved prefix "${RESERVED_SUMMARY_PREFIX}"` };
        }
        const msg: BiliMessage = {
            id,
            role: role as MessageRole,
            contentType: contentType as MessageContentType,
        };
        if (typeof rec.text === "string") msg.text = rec.text;
        if (typeof rec.toolName === "string") msg.toolName = rec.toolName;
        if (typeof rec.toolCallId === "string") msg.toolCallId = rec.toolCallId;
        if (typeof rec.thinkingTokens === "number" && Number.isFinite(rec.thinkingTokens) && rec.thinkingTokens >= 0) {
            msg.thinkingTokens = rec.thinkingTokens;
        }
        if (typeof rec.summaryOfBlockId === "string" && rec.summaryOfBlockId.length > 0) {
            msg.summaryOfBlockId = rec.summaryOfBlockId;
        }
        if (typeof rec.ts === "number" && Number.isFinite(rec.ts) && rec.ts > 0) {
            msg.ts = rec.ts;
        }
        if (typeof rec.wireIndex === "number" && Number.isInteger(rec.wireIndex) && rec.wireIndex >= 0) {
            msg.wireIndex = rec.wireIndex;
        }
        if (rec.imagePart === true) msg.imagePart = true;
        if (typeof rec.imageMediaType === "string") msg.imageMediaType = rec.imageMediaType;
        if (typeof rec.imageBase64 === "string") msg.imageBase64 = rec.imageBase64;
        if (typeof rec.toolIsError === "boolean") msg.toolIsError = rec.toolIsError;
        out.push(msg);
    }
    return { ok: true, messages: out };
}

function hostOfOrigin(origin: string | undefined): string | undefined {
    if (!origin) return undefined;
    try {
        return new URL(origin).host || undefined;
    } catch {
        return undefined;
    }
}

export async function handlePluginPrepare(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    deps: PluginPrepareDeps,
): Promise<void> {
    const { opts, core, config, log } = deps;
    const agent = pluginAgentHeader(req.headers);
    if (!agent) {
        return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "prepare requires the x-bili-plugin header (agent identity)" });
    }
    let rawBody: Buffer;
    try {
        rawBody = await readBody(req);
    } catch (err) {
        return jsonReply(res, err instanceof BodyTooLargeError ? 413 : 400, {
            ok: false,
            code: err instanceof BodyTooLargeError ? "BODY_TOO_LARGE" : "INVALID_REQUEST",
            error: String(err),
        });
    }
    let payload: Record<string, unknown>;
    try {
        const parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "JSON body must be an object" });
        }
        payload = parsed as Record<string, unknown>;
    } catch {
        return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "invalid JSON body" });
    }

    const conversationId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
    if (!conversationId || conversationId.length > MAX_ID_LEN) {
        return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "conversationId must be a non-empty string (≤512 chars)" });
    }
    const model = typeof payload.model === "string" ? payload.model.trim() : "";
    if (!model) {
        return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "model must be a non-empty string" });
    }
    const parsedMsgs = parsePluginMessages(payload.messages);
    if (!parsedMsgs.ok) {
        return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: parsedMsgs.error });
    }

    const provider = typeof payload.provider === "string" ? payload.provider.trim() : undefined;
    const upstreamOrigin = typeof payload.upstreamOrigin === "string" ? normalizeUpstreamOrigin(payload.upstreamOrigin.trim()) : undefined;
    const systemText = typeof payload.systemText === "string" ? payload.systemText : "";
    const sessionId = conversationId;
    enterSessionContext(sessionId);

    const routePassthrough = !opts.passthrough && upstreamOrigin !== undefined && findRoute(opts.routes, upstreamOrigin)?.passthrough === true;
    if (opts.passthrough || routePassthrough) {
        const outMsgs = parsedMsgs.messages.map(toPluginMessage);
        const resp: PluginPrepareResponse = {
            ok: true,
            passthrough: true,
            sessionId,
            messages: outMsgs,
            meta: {
                inputCount: outMsgs.length,
                outputCount: outMsgs.length,
                foldedCount: 0,
                activeBlocks: 0,
                estimatedTokens: 0,
                contextLimit: config.modelContextLimit,
                turnSeq: 0,
            },
        };
        return jsonReply(res, 200, resp as unknown as Record<string, unknown>);
    }

    const compressCfg = resolveCompress(opts.routes, upstreamOrigin, model, opts.compress);
    const bodyWindow = finitePositiveInt(payload.contextWindow);
    const headerWindow = pluginReportedContextWindow(req.headers);
    const runtimeEntry = pluginRuntimeInfoForConversation(conversationId, model);
    const host = hostOfOrigin(upstreamOrigin);
    const configuredEntry = upstreamOrigin ? resolveModelEntry(opts.routes, upstreamOrigin, model) : { entry: undefined };
    const configuredWindow = configuredEntry.entry?.context && configuredEntry.entry.context > 0 ? configuredEntry.entry.context : undefined;
    const declaredWindow = bodyWindow ?? headerWindow;
    const pluginWindowCapped = declaredWindow !== undefined && configuredWindow !== undefined
        ? Math.min(declaredWindow, configuredWindow)
        : undefined;
    let windowSource = "default";
    let nativeWindow = pluginWindowCapped;
    if (nativeWindow !== undefined) {
        windowSource = "plugin-capped";
    } else if (declaredWindow !== undefined) {
        nativeWindow = declaredWindow;
        windowSource = "plugin";
    } else if (runtimeEntry?.contextWindow !== undefined) {
        nativeWindow = runtimeEntry.contextWindow;
        windowSource = "plugin-runtime";
    } else if (configuredWindow !== undefined) {
        nativeWindow = configuredWindow;
        windowSource = "config";
    } else {
        const regPeek = peekRegistryContext(model, host);
        if (regPeek !== undefined) {
            nativeWindow = regPeek;
            windowSource = "registry";
        } else {
            const tableWindow = lookupContextLimit(model);
            if (tableWindow !== undefined) {
                nativeWindow = tableWindow;
                windowSource = "table";
            } else {
                nativeWindow = await contextFromRegistry(model, host);
                if (nativeWindow !== undefined) windowSource = "registry";
            }
        }
    }

    let reqConfig = resolveRequestConfig(
        config,
        opts.routes,
        upstreamOrigin,
        model,
        nativeWindow,
        opts.compress,
        { ...agentProviderRecipes(), ...(opts.namedProviders ?? {}) },
    );
    const unreservedWindow = reqConfig.modelContextLimit;
    const maxOutputTokens = finitePositiveInt(payload.maxOutputTokens) ?? runtimeEntry?.maxOutput;
    if (maxOutputTokens !== undefined && maxOutputTokens > 0 && shouldReserveOutputHeadroom(provider, upstreamOrigin, model)) {
        const headroomCap = resolveOutputHeadroomCap(compressCfg.outputHeadroomMaxPct);
        const reserved = reserveOutputHeadroom(reqConfig.modelContextLimit, maxOutputTokens, headroomCap);
        if (reserved > 0 && reserved < reqConfig.modelContextLimit) {
            reqConfig = { ...reqConfig, modelContextLimit: reserved, bandBaseLimit: reqConfig.modelContextLimit };
        }
    }

    const reqPrompts = resolveCompressPrompts(compressCfg);
    const surfaceRes = resolveCompressSurfaceDetailed(compressCfg);
    const visibilityMarkers = compressCfg.visibilityMarkers ?? true;
    const renderStrategy: "none" | "text-only" | "text-plus-tool-result" =
        payload.renderTags === "none" || payload.renderTags === "text-only" || payload.renderTags === "text-plus-tool-result"
            ? payload.renderTags
            : knobRenderNone()
                ? "none"
                : "text-only";

    let session: Session;
    try {
        session = await getSessionAsync(sessionId, {
            upstreamOrigin: upstreamOrigin ?? provider ?? "plugin-direct",
            label: conversationId,
        });
    } catch (err) {
        return jsonReply(res, 503, { ok: false, code: "STORAGE_UNAVAILABLE", error: String(err) });
    }

    acquireInFlight(session);
    try {
        session.metadata.pluginAgent = agent;
        session.metadata.effectiveContextLimit = unreservedWindow;
        session.metadata.reservedContextLimit = reqConfig.modelContextLimit;
        session.metadata.lastWindowSource = windowSource;
        recordPluginSession(conversationId, sessionId);
        stampBillingPrice(session, model, host);

        const { msgs: normalizedMsgs, hasClientMsgIds } = normalizeIncomingCoreIds(parsedMsgs.messages);
        const laneDecisions = resolveLaneDecisions({
            protocol: "openai",
            pluginMode: true,
            pluginAgent: agent,
            parsed: { tools: [{ type: "function", function: { name: "compress" } }] },
            shouldInject: true,
            pluginHeaderPresent: true,
        });

        const result = await withSessionLock(session, async () => {
            const turnResult = await prepareCoreTurn({
                session,
                sessionId,
                core,
                config: reqConfig,
                prompts: reqPrompts,
                surface: surfaceRes.surface,
                opts,
                model,
                systemText,
                messages: normalizedMsgs,
                pluginMode: true,
                pluginAgent: agent,
                upstreamOrigin,
                renderStrategy,
                visibilityMarkers,
                laneDecisions,
                hasClientMsgIds,
                log,
            });
            rememberPluginMessages(sessionId, turnResult.processedMessages, turnResult.originalMessages, turnResult.nudgeDecision);
            return turnResult;
        });

        const outMsgs = result.processedMessages.map(toPluginMessage);
        const inputCount = parsedMsgs.messages.length;
        const outputCount = outMsgs.length;
        const foldedCount = Math.max(0, inputCount - outMsgs.filter((m) => m.wireIndex !== undefined).length);

        const resp: PluginPrepareResponse = {
            ok: true,
            passthrough: false,
            sessionId,
            messages: outMsgs,
            ...(result.systemAppend !== undefined ? { systemAppend: result.systemAppend } : {}),
            ...(result.nudge !== undefined ? { nudge: result.nudge } : {}),
            meta: {
                inputCount,
                outputCount,
                foldedCount,
                activeBlocks: result.activeBlocks,
                estimatedTokens: result.estimatedTokens,
                contextLimit: result.contextLimit,
                turnSeq: result.turnSeq,
            },
        };
        log("info", `[plugin-prepare] ${sessionId} agent=${agent} model=${model} in=${inputCount} out=${outputCount} folded=${foldedCount} blocks=${result.activeBlocks}`);
        return jsonReply(res, 200, resp as unknown as Record<string, unknown>);
    } finally {
        releaseInFlight(session);
    }
}

export async function handlePluginUsage(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    deps: Pick<PluginPrepareDeps, "log">,
): Promise<void> {
    const { log } = deps;
    const agent = pluginAgentHeader(req.headers);
    if (!agent) {
        return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "usage requires the x-bili-plugin header (agent identity)" });
    }
    let rawBody: Buffer;
    try {
        rawBody = await readBody(req);
    } catch (err) {
        return jsonReply(res, err instanceof BodyTooLargeError ? 413 : 400, {
            ok: false,
            code: err instanceof BodyTooLargeError ? "BODY_TOO_LARGE" : "INVALID_REQUEST",
            error: String(err),
        });
    }
    let payload: Record<string, unknown>;
    try {
        const parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "JSON body must be an object" });
        }
        payload = parsed as Record<string, unknown>;
    } catch {
        return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "invalid JSON body" });
    }

    const conversationId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
    if (!conversationId || conversationId.length > MAX_ID_LEN) {
        return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "conversationId must be a non-empty string" });
    }
    const model = typeof payload.model === "string" ? payload.model.trim() : "";
    const usageRaw = payload.usage;
    if (usageRaw === null || typeof usageRaw !== "object" || Array.isArray(usageRaw)) {
        return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "usage must be an object" });
    }
    const u = usageRaw as Record<string, unknown>;
    const inputTokens = finiteNonNegative(u.inputTokens);
    const outputTokens = finiteNonNegative(u.outputTokens);
    if (inputTokens === undefined || outputTokens === undefined) {
        return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: "usage.inputTokens and usage.outputTokens must be non-negative numbers" });
    }
    const cachedTokens = finiteNonNegative(u.cachedTokens);
    const cacheWriteTokens = finiteNonNegative(u.cacheWriteTokens);
    const reasoningTokens = finiteNonNegative(u.reasoningTokens);
    const turnSeq = finitePositiveInt(payload.turnSeq);
    const provider = typeof payload.provider === "string" ? payload.provider.trim() : undefined;
    const upstreamOrigin = typeof payload.upstreamOrigin === "string" ? normalizeUpstreamOrigin(payload.upstreamOrigin.trim()) : undefined;

    let replyMsgs: BiliMessage[] | undefined;
    if (payload.replyMessages !== undefined) {
        const parsedReplies = parsePluginMessages(payload.replyMessages);
        if (!parsedReplies.ok) {
            return jsonReply(res, 400, { ok: false, code: "INVALID_REQUEST", error: `replyMessages: ${parsedReplies.error}` });
        }
        replyMsgs = normalizeIncomingCoreIds(parsedReplies.messages).msgs;
    }

    const existing = peekSession(conversationId);
    let session: Session | undefined = existing;
    if (!session) {
        try {
            session = await getSessionAsync(conversationId);
        } catch {
            session = undefined;
        }
    }
    if (!session || (session.stats.requests === 0 && session.state.blocks.length === 0)) {
        return jsonReply(res, 404, { ok: false, code: "SESSION_NOT_FOUND", error: "unknown plugin conversation" });
    }

    enterSessionContext(session.id);
    const targetSession = session;
    const resp = await withSessionLock(targetSession, (): PluginUsageResponse => {
        // Monotonic watermark: skips both exact duplicates and late out-of-order
        // reports for earlier turns. When prepare ran fail-open and omitted
        // turnSeq, reports settle best-effort without dedupe (each host step
        // emits step.ended once). On legacy sessions stats.requests and metadata
        // persist together in lockstep; on egress sessions KDD #25 drops the
        // watermark on reload so post-restart reports still settle cleanly.
        const lastTurnSeq = targetSession.metadata["lastDirectUsageTurnSeq"];
        if (turnSeq !== undefined && typeof lastTurnSeq === "number" && turnSeq <= lastTurnSeq) {
            const hitPct = cachedTokens !== undefined && inputTokens > 0 ? Math.round((100 * cachedTokens) / inputTokens) : undefined;
            return {
                ok: true,
                sessionId: targetSession.id,
                contextTokens: targetSession.stats.contextTokens ?? targetSession.stats.lastInputTokens,
                ...(hitPct !== undefined ? { hitPct } : {}),
            };
        }

        const totalOutput = outputTokens + (reasoningTokens ?? 0);
        const reportedCached: number | null = cachedTokens !== undefined ? cachedTokens : null;
        if (inputTokens > 0 || reportedCached !== null) {
            settleUsageReport(targetSession, {
                total: inputTokens,
                reportedCached,
                output: totalOutput,
                protocol: provider ? `plugin-direct:${provider}` : "plugin-direct",
                upstream: upstreamOrigin ?? provider ?? "plugin-direct",
                creation: cacheWriteTokens,
                model: model || (typeof targetSession.metadata.lastModel === "string" ? targetSession.metadata.lastModel : undefined),
            });
            if (reportedCached !== null) warnCacheCollapse(targetSession, inputTokens, reportedCached);
        }
        if (totalOutput > 0) {
            targetSession.stats.outputTokens += totalOutput;
            billOutputUsage(targetSession, totalOutput);
        }
        if (replyMsgs && replyMsgs.length > 0) {
            targetSession.metadata.handoffResponse = {
                request: targetSession.stats.requests,
                messages: replyMsgs,
            };
        }
        if (turnSeq !== undefined) {
            targetSession.metadata["lastDirectUsageTurnSeq"] = turnSeq;
        }
        markDirty(targetSession);

        const hitPct = reportedCached !== null && inputTokens > 0 ? Math.round((100 * reportedCached) / inputTokens) : undefined;
        log("info", `[${targetSession.id}] [plugin-usage] input=${inputTokens} ${hitPct === undefined ? "(no cache report)" : `cached=${reportedCached} (cache hit ${hitPct}%)`} output=${totalOutput}`);
        return {
            ok: true,
            sessionId: targetSession.id,
            contextTokens: targetSession.stats.contextTokens ?? targetSession.stats.lastInputTokens,
            ...(hitPct !== undefined ? { hitPct } : {}),
        };
    });

    return jsonReply(res, 200, resp as unknown as Record<string, unknown>);
}
