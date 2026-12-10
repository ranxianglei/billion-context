import { coreToGoogle, type BiliMessage, type GoogleContent } from "acp-kernel/wire";
import { isProxyToolFor } from "./absorb.js";
import { credentialFingerprint, generationParamFp, noteForwardedBody } from "./cache-ledger.js";
import { fetchWithRetry } from "./fetch-util.js";
import { executeProxyToolAsync, MAX_LOOP_ROUNDS, type RequestOptions } from "./loop/core.js";
import { withSessionLock } from "./session.js";
import { drainPendingRetrievals } from "./store.js";
import { rewriteGoogleJsonResponseAsync } from "./stream-google.js";
import type { RewriteCtx } from "./stream.js";
import { scrubLoneSurrogateEscapesOnJson } from "./text-safe.js";
import { proxyDispatcher } from "./upstream-proxy.js";

interface GoogleJsonOptions extends RequestOptions {
    proxyUrl?: string;
    signal: AbortSignal;
    settleUsage(body: Record<string, unknown>): void;
}

// #4019: preserve the prepared wire prefix and replay the model's exact signed
// parts. Only the newly created user turn needs encoding by the Google codec.
export async function compressLoopGoogleJson(
    current: Record<string, unknown>, ctx: RewriteCtx, preparedBody: string | Buffer, opts: GoogleJsonOptions,
): Promise<Record<string, unknown>> {
    let request: Record<string, unknown> | undefined;
    for (let round = 1; ; round++) {
        opts.signal.throwIfAborted();
        opts.settleUsage(current);
        const candidates = current.candidates as { content?: GoogleContent; finishReason?: string }[] | undefined;
        if (round > 1 && !current.error && !current.promptFeedback && !candidates?.length) {
            throw new Error("Upstream generateContent continuation returned no candidates or prompt feedback.");
        }
        const candidate = candidates?.[0];
        const content = candidate?.content;
        const parts = Array.isArray(content?.parts) ? content.parts : [];
        const calls = parts.flatMap(p => p?.functionCall ? [p.functionCall] : []);
        const hasClientTool = calls.some(c => typeof c.name !== "string" || !isProxyToolFor(c.name, ctx.session, ctx.config));
        if (current.error) return current;
        if (content && candidate?.finishReason && candidate.finishReason !== "STOP" && calls.length > 0 && !hasClientTool) {
            // Preserve the provider's stop and avoid executing a truncated call.
            content.parts = parts.filter(p => !p?.functionCall);
            return current;
        }
        // A client tool must return to its caller. Multiple alternative
        // candidates have no single model turn to continue on their behalf.
        if (!content || candidates?.length !== 1 || calls.length === 0 || hasClientTool || round === MAX_LOOP_ROUNDS) {
            await withSessionLock(ctx.session, () => rewriteGoogleJsonResponseAsync(current, ctx, opts.signal));
            if (round === MAX_LOOP_ROUNDS && content && candidates?.length === 1 && !hasClientTool &&
                (!candidate?.finishReason || candidate.finishReason === "STOP")) {
                // Keep only original model parts, after the rewriter stripped
                // echoes. Its synthesized receipt is never a terminal answer.
                content.parts = parts.filter(p => !p?.functionCall);
                if (!content.parts.some(p => p && !p.thought && (p.text?.trim() || p.inlineData || p.fileData))) {
                    throw new Error(`Proxy tool round limit (${MAX_LOOP_ROUNDS}) reached without a model answer.`);
                }
            }
            return current;
        }

        const user = await withSessionLock(ctx.session, async () => {
            const results: BiliMessage[] = [];
            for (const [i, call] of calls.entries()) {
                opts.signal.throwIfAborted();
                const args = call.args && typeof call.args === "object" ? call.args as Record<string, unknown> : {};
                const result = await executeProxyToolAsync(call.name, args, ctx, call.id, undefined, opts.signal);
                const id = `acp_loop_r${round}_tool_${i}`;
                results.push({ id, role: "tool", contentType: "tool-result", toolName: call.name, toolCallId: call.id, text: result.text });
                if (result.image) {
                    results.push({
                        id: id + "_img", role: "user", contentType: "text",
                        imageBase64: result.image.base64, imageMediaType: result.image.mediaType,
                    });
                }
            }
            // #1097 / #1179: a range-restore ack can promise a separate original.
            // Take it under the same lock and let the codec order it with the
            // functionResponses for this model. Neither enters session history.
            return coreToGoogle([...results, ...drainPendingRetrievals(ctx.session)], { model: opts.model })[0]!;
        });
        request ??= JSON.parse(preparedBody.toString()) as Record<string, unknown>;
        const contents = request.contents as GoogleContent[];
        contents.push({ ...content, role: "model" }, user);
        const wire = opts.wireTransform ? opts.wireTransform(request) : request;
        let serialized: string | Buffer = scrubLoneSurrogateEscapesOnJson(JSON.stringify(wire));
        if (opts.egress) serialized = await opts.egress(serialized);
        opts.resign?.(opts.headers, serialized);
        noteForwardedBody(ctx.session, serialized.toString(), contents.length, credentialFingerprint(opts.headers), generationParamFp(wire));
        ctx.log(`[acp-proxy: non-stream google proxy-tool round ${round}; re-requesting]`);
        const next = await fetchWithRetry(opts.url, {
            method: "POST", headers: opts.headers, body: serialized,
            ...(opts.proxyUrl ? { dispatcher: proxyDispatcher(opts.proxyUrl) } : {}),
        }, undefined, opts.signal);
        try {
            const stream = next.response.body;
            const response = stream && opts.responseStreamTransform ? new Response(opts.responseStreamTransform(stream)) : next.response;
            current = await response.json() as Record<string, unknown>;
        } finally {
            next.clearTimer();
        }
    }
}
