import type { CompressionCore, Config, CoreMessage } from "acp-kernel";
import type { GooglePart } from "acp-kernel/wire";
import type { Session } from "./session.js";
import { effectiveAbsorbConfig, isProxyToolFor } from "./absorb.js";
import { executeProxyToolAsync } from "./loop/core.js";
import { runJsonRewriteAsync, type JsonToolCall, type RewriteCtx } from "./stream.js";
import { containsBiliInternalText, containsMarkerLineText, containsRenderTagText, containsToolCallEmissionText, stripAcpTags, tagEchoStripArmed } from "./loop/tag-echo-filter.js";

export async function rewriteGoogleJsonResponseAsync(body: unknown, ctx: RewriteCtx, signal?: AbortSignal): Promise<unknown> {
    return runJsonRewriteAsync(rewriteGoogleJsonSteps(body, ctx), async (call) => (await executeProxyToolAsync(call.name, call.args as Record<string, unknown>, ctx, call.id, undefined, signal)).text);
}

function* rewriteGoogleJsonSteps(body: unknown, ctx: RewriteCtx): Generator<JsonToolCall, unknown, string> {
    if (!body || typeof body !== "object") return body;
    const b = body as {
        candidates?: Array<{ content?: { role?: string; parts?: GooglePart[] }; finishReason?: string }>;
    };
    const candidate = b.candidates?.[0];
    const content = candidate?.content;
    const parts = content?.parts;
    if (!candidate || !content || !Array.isArray(parts)) return body;
    let converted = false;
    let sawReal = false;
    let promotedSignature = "";
    const noteParts: string[] = [];
    const keptParts: GooglePart[] = [];
    // Absorb signature in whole text (m00885): drop only when the request
    // actually instructed the model about absorb.
    const absorbArmed = effectiveAbsorbConfig(ctx.session, ctx.config)?.enabled === true;
    // #9484: the shape machine's gate — disarmed ⇒ no requestText capture and
    // no emission probe (the exact-only strip never consults either).
    const stripArmed = tagEchoStripArmed();
    const containsEcho = (text: string): boolean => containsRenderTagText(text) || containsMarkerLineText(text) || containsBiliInternalText(text) || (absorbArmed && containsToolCallEmissionText(text));
    // Capture request evidence before a yielded proxy tool can change the context.
    const requestText = absorbArmed && stripArmed && parts.some(part => part && typeof part === "object"
        && (part as { thought?: boolean }).thought !== true
        && !(typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0)
        && typeof part.text === "string" && containsEcho(part.text))
        ? JSON.stringify(ctx.messages) : undefined;
    for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        const fc = part.functionCall as { name?: unknown; args?: unknown; id?: unknown } | undefined;
        if (fc && typeof fc.name === "string" && isProxyToolFor(fc.name, ctx.session, ctx.config)) {
            converted = true;
            if (promotedSignature.length === 0 && typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0) {
                promotedSignature = part.thoughtSignature;
            }
            const args = fc.args !== null && typeof fc.args === "object" ? (fc.args as Record<string, unknown>) : {};
            noteParts.push(yield { name: fc.name, args, id: typeof fc.id === "string" ? fc.id : undefined });
            continue;
        }
        if (fc) sawReal = true;
        // #1960/KDD#10: thought parts and signed ordinary text are replayed
        // verbatim. Rewriting their text desyncs the signed payload; strip
        // prose only from unsigned, non-thought parts.
        // #9484: gate the SHAPE MACHINE only — disarmed ⇒ the exact-grammar
        // channels (marker lines / bili artifacts) still strip on unsigned
        // prose; thought parts and signed text stay byte-for-byte either way
        // (#1960/KDD#10).
        const unsignedProse = (part as { thought?: boolean }).thought !== true
            && !(typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0);
        const textOf = typeof part.text === "string" ? part.text : undefined;
        if (unsignedProse && textOf !== undefined
            && ((stripArmed && containsEcho(textOf))
                || (!stripArmed && (containsMarkerLineText(textOf) || containsBiliInternalText(textOf))))) {
            ctx.log(`[tag-echo] stripped: non-stream google output ACP echo (render tags/markers/internal artifacts): ${textOf.slice(0, 120).replace(/\n/g, " ")}`);
            part.text = stripAcpTags(textOf, absorbArmed, requestText, !stripArmed);
        }
        keptParts.push(part);
    }
    if (!converted) return body;
    // Gemini attaches thoughtSignature only to the first functionCall part in a
    // parallel-call turn; if a stripped proxy call carried it, promote it onto
    // the first surviving real functionCall part so client replay stays signed.
    if (sawReal && promotedSignature.length > 0) {
        const firstFcIdx = keptParts.findIndex((p) => p && typeof p === "object" && p.functionCall !== undefined);
        if (firstFcIdx >= 0) {
            const firstFc = keptParts[firstFcIdx]!;
            if (typeof firstFc.thoughtSignature !== "string" || firstFc.thoughtSignature.length === 0) {
                keptParts[firstFcIdx] = { ...firstFc, thoughtSignature: promotedSignature };
            }
        }
    }
    // The tool result is a NEW text part: an existing text part may carry a
    // thoughtSignature the client echoes back, and appending to its text would
    // leave the signature describing a string that no longer exists.
    const notePart: GooglePart =
        !sawReal &&
        promotedSignature.length > 0 &&
        !keptParts.some((p) => p && typeof p === "object" && typeof p.thoughtSignature === "string" && p.thoughtSignature.length > 0)
            ? { text: noteParts.join("\n"), thoughtSignature: promotedSignature }
            : { text: noteParts.join("\n") };
    content.parts = [...keptParts, notePart];
    if (!sawReal) {
        candidate.finishReason = "STOP";
    }
    return body;
}

export type { CompressionCore, Config, CoreMessage, Session };
