// Output-budget rewrite for proxied DSH main turns.
//
// Why: the dsh host sizes `max_tokens`/`max_completion_tokens` through
// pi-ai's clampMaxTokensToContext, which estimates the RAW history against the
// model window (chars/4, 15% margin, absolute floor 1). The proxy compresses
// that same history before it reaches the provider, so the raw-history
// estimate is the wrong input: once raw history nears the window the host
// stamps 1 and every turn ends in `max-tokens` after a few tokens (the
// 2027-01-02 incident: wire max_completion_tokens=1 on a 9 MB body).
//
// Ownership: only the client knows (a) that this send will be compressed and
// (b) the model's declared output capability (the same value it already
// stamps as x-bili-plugin-max-output). So the client rewrites the body's
// budget field to that capability right before the proxied send. The server
// keeps its own restore logic untouched (see side-request.ts restoreOutputBudget
// and #3438). A budget the host set ABOVE the capability is left alone — the
// server's #3833 clamp and the provider handle that; only collapsed values
// are raised.
//
// Degraded-mode safety: the rewrite never reaches a DIRECT upstream send.
// The original body is stashed under a per-request id and the marker header
// rides the SAME init as the rewrite; createPrepareDirectSend restores the
// original bytes when the interceptor falls back to a direct send after the
// proxy dies mid-turn (same mechanism the incremental swap uses, #3304).

import { newIncrementalTurnId, OUTPUT_BUDGET_REWRITE_HEADER, rememberOriginalBody } from "./incremental-client.js";

/**
 * Rewrite the output-budget field of a parsed request body to `capability`.
 * Handles the OpenAI chat (`max_tokens` / `max_completion_tokens`), OpenAI
 * Responses (`max_output_tokens`) and Gemini (`generationConfig.maxOutputTokens`)
 * shapes. Mutates `parsed` and returns the serialized body, or `undefined`
 * when nothing changed: no budget field is present, or the existing value is
 * already >= the capability.
 */
export function applyOutputBudgetCapability(parsed: unknown, capability: number): string | undefined {
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const b = parsed as Record<string, unknown>;
    let key: string | undefined;
    for (const k of ["max_completion_tokens", "max_tokens", "max_output_tokens"]) {
        if (typeof b[k] === "number") { key = k; break; }
    }
    let holder: Record<string, unknown> = b;
    if (key === undefined) {
        const gen = b.generationConfig;
        if (gen !== null && typeof gen === "object" && !Array.isArray(gen) && typeof (gen as Record<string, unknown>).maxOutputTokens === "number") {
            holder = gen as Record<string, unknown>;
            key = "maxOutputTokens";
        }
    }
    if (key === undefined) return undefined;
    const current = holder[key] as number;
    if (current >= capability) return undefined;
    holder[key] = capability;
    return JSON.stringify(b);
}

/**
 * Stamp the rewrite marker on `init` (same init as the body swap, #3370
 * discipline) and stash the original body so a degraded direct send can
 * restore it. Returns the stash id.
 */
export function stashOriginalBudgetBody(init: RequestInit, original: string): string {
    // Same in-process stash as the incremental swap (#3304); the prefix keeps
    // a rewrite marker self-describing in a log line.
    const id = `ob-${newIncrementalTurnId()}`;
    rememberOriginalBody(id, original);
    const headers = new Headers(init.headers);
    headers.set(OUTPUT_BUDGET_REWRITE_HEADER, id);
    init.headers = headers;
    return id;
}
