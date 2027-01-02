import {
    type CompressionCore,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { lastCompressSuffix, withSessionLock, type Session } from "./session.js";
import { extractResponsesTextTriggers, MUTATING_PROXY_TOOLS } from "./compress-tool.js";
import { isProxyToolFor } from "./absorb.js";
import { log as loggerLog } from "./logger.js";
import { executeProxyToolAsync, buildVisibilityMarker } from "./loop/core.js";
import { isClientAction, visibleResponsesOutput } from "./loop/adapter-responses.js";
import { hoistTrappedToolItems } from "./tool-pair-order.js";
import { mergeAdjacentConfigurationUpdates } from "./responses-tool-output.js";
import { type ResponseInputItem } from "acp-kernel/wire";
import { MAX_LOOP_ROUNDS } from "./loop/index.js";
import { stripResponsesText, tagEchoStripArmed } from "./loop/tag-echo-filter.js";
import { fetchWithRetry, UpstreamHttpError } from "./fetch-util.js";
import { proxyDispatcher } from "./upstream-proxy.js";
import { safePrefix, safeSuffix } from "./text-safe.js";

interface CompressLoopResponsesCtx {
    signal?: AbortSignal;
    core: CompressionCore;
    config: Config;
    messages: CoreMessage[];
    session: Session;
    log: (msg: string) => void;
    /** Resolved upstream proxy URL (http://host:port) or undefined for direct. */
    proxyUrl?: string;
    textProtocol?: boolean;
    /** #862: when `false`, suppress 📦/❌ visibility markers (same contract as
     *  LoopCtx.visibilityMarkers). Default (undefined) keeps markers on. */
    visibilityMarkers?: boolean;
}

interface RequestOptions {
    url: string;
    headers: Record<string, string>;
    /** Final-stage wire transform (compat.roles, #552) — same contract as the
     *  unified loop's RequestOptions.wireTransform. */
    wireTransform?: (body: Record<string, unknown>) => Record<string, unknown>;
    /** #1884: re-sign hook for the armed tunnel — same contract as the unified
     *  loop's RequestOptions.resign (loop/core.ts): invoked with the outgoing
     *  headers and the final round body right before egress. */
    resign?: (headers: Record<string, string>, body: string | Buffer) => void;
    /** #6003 phase 2: user egress-transform pipeline hook — runs after the round
     *  body is built and before resign so the signature covers shipped bytes.
     *  undefined when unconfigured (exact no-op). */
    egress?: (body: string | Buffer) => Promise<string | Buffer>;
}

interface FunctionCallAccumulator {
    itemId: string;
    callId: string;
    name: string;
    arguments: string;
}

function responsesJsonOutput(response: Record<string, unknown>, ctx: CompressLoopResponsesCtx): {
    text: string;
    textParts: Array<Record<string, unknown>>;
    proxyCalls: FunctionCallAccumulator[];
    hasClientTool: boolean;
    visible: Record<string, unknown>;
} {
    const textParts: Array<Record<string, unknown>> = [];
    const proxyCalls: FunctionCallAccumulator[] = [];
    const privateItems = new Set<Record<string, unknown>>();
    const output = Array.isArray(response.output) ? response.output : [];
    let hasClientTool = false;
    for (const item of output) {
        if (!item || typeof item !== "object") continue;
        const value = item as Record<string, unknown>;
        if (value.type === "message") {
            for (const part of Array.isArray(value.content) ? value.content : []) {
                if (part && typeof part === "object" && (part as Record<string, unknown>).type === "output_text") {
                    textParts.push(part as Record<string, unknown>);
                }
            }
        } else if (value.type === "function_call" && typeof value.name === "string" && isProxyToolFor(value.name, ctx.session, ctx.config)) {
            privateItems.add(value);
            if (value.status !== undefined && value.status !== "completed") continue;
            proxyCalls.push({
                itemId: typeof value.id === "string" ? value.id : "",
                callId: typeof value.call_id === "string" ? value.call_id : "",
                name: value.name,
                arguments: typeof value.arguments === "string" ? value.arguments : "",
            });
        } else if (value.type === "custom_tool_call" || value.type === "function_call" || isClientAction(value)) {
            hasClientTool = true;
        }
    }
    const visible = privateItems.size
        ? { ...response, output: visibleResponsesOutput(output, item => privateItems.has(item)) }
        : response;
    return {
        text: textParts.map((part) => typeof part.text === "string" ? part.text : "").join(""),
        textParts,
        proxyCalls,
        hasClientTool,
        visible,
    };
}

function replaceResponsesJsonText(parts: Array<Record<string, unknown>>, text: string): void {
    parts.forEach((part, index) => {
        part.text = index === 0 ? text : "";
    });
}

function runJsonTool(call: FunctionCallAccumulator, args: Record<string, unknown>, rawArgs: string | undefined,
    ctx: CompressLoopResponsesCtx, lock: boolean) {
    const execute = () => {
        // Recheck after acquiring the lock, before mutating the session.
        if (ctx.signal?.aborted) return;
        return executeProxyToolAsync(call.name, args, ctx, call.callId, rawArgs, ctx.signal);
    };
    return lock ? withSessionLock(ctx.session, execute) : execute();
}

// #1459: executes + surfaces EVERY proxy call in a round that does not
// re-request — read-only AND mutating. Mirrors the streaming loop
// (loop/core.ts), which executes proxy tools before its `realCalls === 0`
// re-request gate: a mixed round (e.g. compress text trigger + real tool
// call) executes the compress, surfaces the marker, and relays the response
// instead of silently dropping the trigger. Mutating calls run under
// withSessionLock, same as the re-request branch below and the streaming loop.
async function surfaceProxyJson(
    current: Record<string, unknown>,
    proxyCalls: FunctionCallAccumulator[],
    ctx: CompressLoopResponsesCtx,
): Promise<Record<string, unknown>> {
    const markers: string[] = [];
    for (const call of proxyCalls) {
        const mutating = MUTATING_PROXY_TOOLS.has(call.name);
        let args: Record<string, unknown> = {};
        let rawArgs: string | undefined;
        try {
            args = JSON.parse(call.arguments) as Record<string, unknown>;
        } catch {
            // #1502: same root cause as loop/core.ts — keep the raw string so corrupt compress arguments reach the kernel's lenient salvage ladder instead of {}.
            rawArgs = call.arguments;
            loggerLog("warn", `[acp-compress-args] ${call.name} JSON.parse failed (len=${call.arguments.length}, head=${safePrefix(call.arguments, 200)}, tail=${safeSuffix(call.arguments, 200)})`);
        }
        let result: string;
        try {
            const toolResult = await runJsonTool(call, args, rawArgs, ctx, mutating);
            if (!toolResult || ctx.signal?.aborted) return current;
            result = toolResult.text;
            ctx.log(`[acp-proxy: responses JSON ${call.name}${mutating ? "" : " (read-only)"} → ${result.slice(0, 120).replace(/\n/g, " ")}]`);
        } catch (e) {
            result = `\u274c [ACP] ${call.name} FAILED: ${String(e)}`;
            ctx.log(`[acp-proxy: responses JSON ${call.name}${mutating ? "" : " (read-only)"} FAILED: ${String(e)}]`);
        }
        if (ctx.visibilityMarkers !== false) markers.push(buildVisibilityMarker(call.name, result));
    }
    if (markers.length === 0) return current;
    const out = Array.isArray(current.output) ? [...(current.output as unknown[])] : [];
    const markerItem = { type: "message", id: `msg_acp_proxy_${Date.now()}_${markers.length}`, role: "assistant", content: [{ type: "output_text", text: markers.join("\n") }] };
    // #766: append AFTER a function_call wedges the marker between the call and
    // its output once the client records it → strict backends reject ("No tool
    // output found"). Insert before the first tool call so pairs stay adjacent.
    let insertAt = out.length;
    for (let i = 0; i < out.length; i++) {
        const item = out[i] as Record<string, unknown> | undefined;
        if (item && (item.type === "function_call" || item.type === "custom_tool_call" || isClientAction(item))) {
            insertAt = i;
            break;
        }
    }
    out.splice(insertAt, 0, markerItem);
    return { ...current, output: out };
}

export async function compressLoopResponsesJson(
    initialResponse: Record<string, unknown>,
    ctx: CompressLoopResponsesCtx,
    requestBody: Record<string, unknown>,
    requestOptions: RequestOptions,
): Promise<Record<string, unknown>> {
    let current = initialResponse;
    for (let loopCount = 1; ; loopCount++) {
        // #9484: the per-round strip rides the same gate as the streaming
        // machine — disarmed ⇒ exact-grammar channels only (streaming parity).
        current = stripResponsesText(current, false, undefined, !tagEchoStripArmed());
        const output = responsesJsonOutput(current, ctx);
        current = output.visible;
        const extracted = extractResponsesTextTriggers(output.text);
        if (extracted.clean !== output.text) replaceResponsesJsonText(output.textParts, extracted.clean);
        // Compatible providers may omit status. Explicit errors or truncation
        // override an optimistic status, just as they do on the SSE path.
        if (current.error != null || current.incomplete_details != null ||
            (current.status !== undefined && current.status !== "completed") || ctx.signal?.aborted) return current;
        // The last allowed fetch still returns a snapshot that needs filtering.
        if (loopCount > MAX_LOOP_ROUNDS) {
            ctx.log(`[acp-proxy: responses JSON compress loop limit (${MAX_LOOP_ROUNDS}) reached]`);
            return current;
        }
        const proxyCalls = [...output.proxyCalls, ...extracted.calls.map(c => ({ ...c, itemId: `fc_${c.callId}` }))];
        const mutatingProxy = proxyCalls.filter((call) => MUTATING_PROXY_TOOLS.has(call.name));
        // #1459: the gate decides ONLY whether to re-request. Proxy tools are
        // executed in BOTH branches — mirroring the streaming loop, which runs
        // every proxy call before its `realCalls === 0` decision. A mixed
        // round (compress trigger + real tool call) executes the compress and
        // relays the response WITHOUT re-requesting, same as streaming.
        if (mutatingProxy.length === 0 || output.hasClientTool) {
            if (proxyCalls.length > 0) {
                current = await surfaceProxyJson(current, proxyCalls, ctx);
            }
            return current;
        }
        let inputItems: ResponseInputItem[] = Array.isArray(requestBody.input) ? [...requestBody.input] : [];
        // #9176: loop re-request image rescale removed from the host egress path
        // (the kernel is its planned home); RAW input items pass through.
        if (extracted.clean.trim()) {
            inputItems.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: extracted.clean }] });
        }
        for (const call of proxyCalls) {
            let args: Record<string, unknown> = {};
            let rawArgs: string | undefined;
            try {
                args = JSON.parse(call.arguments) as Record<string, unknown>;
            } catch (error) {
                // #1502: keep the raw string so corrupt compress arguments reach the kernel's lenient salvage ladder instead of {}.
                loggerLog("warn", `[acp-compress-args] ${call.name} JSON.parse failed: ${String(error)} (len=${call.arguments.length}, head=${safePrefix(call.arguments, 200)}, tail=${safeSuffix(call.arguments, 200)})`);
                rawArgs = call.arguments;
            }
            const toolResult = await runJsonTool(call, args, rawArgs, ctx, true);
            if (!toolResult || ctx.signal?.aborted) return current;
            ctx.log(`[acp-proxy: responses JSON ${call.name} → ${toolResult.text.slice(0, 120).replace(/\n/g, " ")}]`);
            if (ctx.visibilityMarkers !== false) inputItems.push({ type: "message", role: "user", content: buildVisibilityMarker(call.name, toolResult.text) });
        }
        // #4166: no blanket re-voicing on this path. Everything bili pushes
        // above is born user; the resent client items keep their own voices —
        // client-origin mid system/developer is conversation data now (it
        // re-rides verbatim exactly as the client sent it; a strict backend's
        // rejection of it is the client's own shape, honestly forwarded). The
        // #1999 carrier concern does not apply here: this re-request is built
        // from the RAW client input, which never contains kernel carriers.
        requestBody.input = mergeAdjacentConfigurationUpdates(hoistTrappedToolItems(inputItems));
        let roundBody: string | Buffer = JSON.stringify(requestOptions.wireTransform ? requestOptions.wireTransform(requestBody) : requestBody);
        // #6003 phase 2: user egress-transform pipeline before the re-sign so the
        // signature covers the shipped bytes.
        if (requestOptions.egress) roundBody = await requestOptions.egress(roundBody);
        requestOptions.resign?.(requestOptions.headers, roundBody);
        const result = await fetchWithRetry(requestOptions.url, {
            method: "POST",
            headers: requestOptions.headers,
            body: roundBody,
            ...(ctx.proxyUrl ? { dispatcher: proxyDispatcher(ctx.proxyUrl) } : {}),
        }, undefined, undefined, (info) => {
            // #189: correlate the rejection with the rewrite that preceded it.
            const lc = lastCompressSuffix(ctx.session.lastCompress);
            ctx.log(`[acp-proxy: responses upstream rejected replay (HTTP ${info.status}: ${info.detail.slice(0, 120)}); likely provider risk-control — retrying in ${info.delayMs}ms (attempt ${info.attempt}/${info.maxAttempts})${lc}]`);
            loggerLog("warn", `[acp-compress-responses] upstream rejected replay (HTTP ${info.status}); retrying in ${info.delayMs}ms (attempt ${info.attempt}/${info.maxAttempts})${lc}`);
        }).catch((e) => {
            if (e instanceof UpstreamHttpError) {
                const suffix = e.attempts > 1 ? ` after ${e.attempts} attempt(s)` : "";
                ctx.log(`[acp-proxy: responses compress loop upstream error ${e.status}${suffix}: ${e.body.slice(0, 200)}]`);
                loggerLog("error", `[acp-compress-responses] upstream error ${e.status}${suffix}: ${e.body.slice(0, 200)}`);
            }
            throw e;
        });
        try {
            current = await result.response.json() as Record<string, unknown>;
        } finally {
            result.clearTimer();
        }
    }
}
