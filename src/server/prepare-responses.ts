import http from "node:http";
import type { CompressionCore, Config, PackSurface, Prompts } from "acp-kernel";
import type { ResponsesRequestBody } from "acp-kernel/wire";
import type { CompressReasoningConfig } from "../reasoning-drop.js";
import type { ProxyOptions } from "../config.js";
import type { Prepared } from "../server.js";
import type { DecideConfig } from "../nudge-decide.js";
import type { Session } from "../session.js";
import type { ConversationIdentity } from "../session-id.js";
import type { IncrProbeHit } from "./egress-incremental.js";
import { MSG_IDS_BODY_FIELD, MSG_SEQS_BODY_FIELD } from "../msgid-pin.js";
import { stripBiliCompactionItems } from "../codex-compact.js";
import { runLane } from "./lane-run.js";
import { responsesLaneAdapter } from "./lane-adapter-responses.js";

/**
 * Responses wire entry point. The whole protocol-agnostic spine lives ONCE in
 * runLane (lane-run.ts), shared with the google/anthropic/openai lanes; this
 * file only binds the responses wire adapter (lane-adapter-responses.ts) and
 * forwards. The thick monolith this replaced carried codex-specific local
 * compaction, the wire-native identity lift, and the strict-echo reasoning
 * repair — all removed per the clean-lane directive (#9174). The main
 * /responses path is now a plain protocol conversion.
 */
export async function prepareResponses(
    parsed: ResponsesRequestBody,
    req: http.IncomingMessage,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    prompts: Prompts,
    surface: PackSurface,
    log: (level: string, msg: string) => void,
    session: Session,
    _identity: ConversationIdentity,
    pluginMode: boolean,
    internalFallback: boolean,
    upstreamOrigin: string,
    nativeWindow: number,
    reasoning: CompressReasoningConfig | undefined,
    visibilityMarkers: boolean,
    billingUpstream?: string,
    decide?: DecideConfig,
    isReprepare = false,
    incrHit?: IncrProbeHit,
): Promise<Prepared> {
    return runLane(responsesLaneAdapter, {
        parsed,
        req,
        opts,
        core,
        config,
        prompts,
        surface,
        log,
        session,
        pluginMode,
        internalFallback,
        nativeWindow,
        model: typeof parsed.model === "string" ? parsed.model : "",
        stream: parsed.stream === true,
        visibilityMarkers,
        upstreamOrigin,
        billingUpstream,
        decide,
        isReprepare,
        incrHit,
        reasoning,
    });
}

/**
 * The /responses/compact endpoint. Codex local compaction is removed (clean-lane
 * directive), so this is now a verbatim passthrough: strip the msgid carriers
 * (they must never ride the wire) and a bili-forged compaction sentinel (a
 * no-op now that nothing forges one), then forward the body unchanged. The
 * upstream is never contacted; no kernel state is mutated.
 */
export function prepareResponsesCompact(
    body: Buffer,
    parsed: ResponsesRequestBody,
    session: Session,
    _req: http.IncomingMessage,
    _core: CompressionCore,
    _config: Config,
    _log: (level: string, msg: string) => void,
): Prepared {
    ++session.stats.requests;
    const hadMsgIdFields =
        Object.prototype.hasOwnProperty.call(parsed, MSG_IDS_BODY_FIELD) ||
        Object.prototype.hasOwnProperty.call(parsed, MSG_SEQS_BODY_FIELD);
    delete (parsed as unknown as Record<string, unknown>)[MSG_IDS_BODY_FIELD];
    delete (parsed as unknown as Record<string, unknown>)[MSG_SEQS_BODY_FIELD];
    const cleaned = Array.isArray(parsed.input) ? stripBiliCompactionItems(parsed.input) : parsed.input;
    const stripped = hadMsgIdFields || (Array.isArray(parsed.input) && cleaned.length !== parsed.input.length);
    const forgeBody: ResponsesRequestBody = { ...parsed, input: cleaned };
    return {
        body: stripped ? Buffer.from(JSON.stringify(forgeBody)) : body,
        session,
        processedMessages: [],
        originalMessages: [],
        protocol: "responses",
        stream: parsed.stream === true,
        compressInjected: false,
        resetAfterSuccess: true,
    };
}

// — routing / identity helpers (pure; consumed by server.ts routing + tests) —

export function isChatGptCodexUpstream(upstream: string | undefined): boolean {
    if (!upstream) return false;
    try {
        return new URL(upstream).hostname.toLowerCase() === "chatgpt.com";
    } catch {
        return false;
    }
}

export function isCodexResponsesLite(headers: http.IncomingHttpHeaders, _body: ResponsesRequestBody): boolean {
    // additional_tools is NOT a lite signal: codex always sends it and it coexists
    // with injected `tools` (verified end-to-end). Only the explicit header counts.
    if (headers["x-openai-internal-codex-responses-lite"] !== undefined) return true;
    return false;
}

export function shouldInjectPromptCacheKey(
    routing: ProxyOptions["promptCache"]["routing"],
    upstream: string | undefined,
): boolean {
    if (routing === "enabled") return true;
    if (routing === "disabled" || !upstream) return false;
    try {
        return new URL(upstream).hostname.toLowerCase() === "api.openai.com";
    } catch {
        return false;
    }
}

export function resolvePromptCacheKey(
    explicit: string | undefined,
    identity: ConversationIdentity,
    routing: ProxyOptions["promptCache"]["routing"],
    upstream: string | undefined,
    sessionId?: string,
): string | undefined {
    if (explicit?.trim()) {
        // #5079: a body key echoing the conversation id whose binding did NOT
        // come from that very field is bili's own emission (PI_CACHE_RETENTION=
        // long clients, hermes' codex transport) — subject to the routing
        // switch. A key that IS the binding (promoted identity) is client-
        // owned and always forwards.
        const biliOwned = sessionId !== undefined && identity.source !== "prompt-cache-key" && explicit.trim() === sessionId;
        if (biliOwned && routing === "disabled") return undefined;
        return explicit;
    }
    if (!identity.clientProvided || !shouldInjectPromptCacheKey(routing, upstream)) return undefined;
    return identity.value;
}

// #2867: canonical incoming system/developer view of a Responses body — the
// top-level instructions first (mirroring the kernel's responsesToCore
// systemParts order), then EVERY system/developer item in wire order, with
// text extracted exactly like the kernel's messageContent (string passthrough,
// input_text/output_text parts joined by "\n"). Mode-independent by
// construction: it never consults pluginMode or the projection, so a self-heal
// degrade cannot move it — only a real change to what the host sent can.
export function canonicalResponsesSystem(body: ResponsesRequestBody): Array<{ role: string; text: string }> {
    const out: Array<{ role: string; text: string }> = [];
    if (typeof body.instructions === "string" && body.instructions.trim()) {
        out.push({ role: "instructions", text: body.instructions });
    }
    if (!Array.isArray(body.input)) return out;
    for (const rawItem of body.input) {
        const item = rawItem as { type?: unknown; role?: unknown; content?: unknown };
        if ((item.type === undefined || item.type === "message") && (item.role === "system" || item.role === "developer")) {
            out.push({ role: String(item.role), text: canonicalPartText(item.content) });
        }
    }
    return out;
}

function canonicalPartText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((part) => {
        const p = part as { type?: unknown; text?: unknown };
        return (p.type === "input_text" || p.type === "output_text") && typeof p.text === "string" ? p.text : "";
    }).join("\n");
}
