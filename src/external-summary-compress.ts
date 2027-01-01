import { collectBlockContent, defaultCountTokens } from "acp-kernel";
import { blockContentSnapshot } from "./session.js";
import { buildCompressSystemPrompt, parseCompressInput, type ParsedRange } from "./compress-tool.js";
import { messageTimestampSections } from "./external-summary-surface.js";
import { configuredSummaryPlan } from "./external-summary-runtime.js";
import type { ResolvedKernelConfig } from "./compress-settings.js";
import { applyRanges, externalSummaryBreakerRefusal, recordExternalSummaryFailure, noVisibleContextRefusal, normalizeRangeOrder, recoverEvictedView, supersededRefRejection, type RewriteCtx } from "./stream.js";
import { compressResult, type ProxyToolResult } from "./proxy-tool-result.js";
import { imagePlaceholders } from "./image-note.js";
import { describeExternalSummaryFailure, externalSummaryFailureAdvice, summaryLengthBudgetClause, type SummaryWork } from "./external-summary.js";
import { newExternalCallId } from "./external-summary-marker.js";
import { NET_SHRINK_TOLERANCE } from "./preflight.js";

// Re-exported for callers that historically imported it here; the canonical
// home is the leaf module (kept import-graph-light for display surfaces).
export { EXTERNAL_SUMMARY_CALL_ID_PREFIX, isExternalSummaryBlock, newExternalCallId } from "./external-summary-marker.js";

function withOptionalSummaries(input: unknown): unknown {
    let value = input;
    if (typeof value === "string") {
        try { value = JSON.parse(value); } catch { return input; }
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const object = value as Record<string, unknown>;
    let content = object.content;
    if (typeof content === "string") {
        try { content = JSON.parse(content); } catch { return value; }
    }
    const fill = (item: unknown): unknown => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const range = item as Record<string, unknown>;
        return range.summary === undefined || range.summary === ""
            ? { ...range, summary: "External summary requested." } : range;
    };
    return Array.isArray(content) ? { ...object, content: content.map(fill) } : fill(object);
}

/** Called under the host session lock; generation is separate from kernel commit. */
export async function applyConfiguredCompression(input: unknown, ctx: RewriteCtx, callId?: string, signal?: AbortSignal): Promise<ProxyToolResult> {
    if (signal?.aborted) return compressResult("[Compression FAILED: cancelled. Nothing compressed.]", "refused", 0);
    // The plan rides the request Config rail (#833: ctx.config is the
    // session's effective Config — same cascade that produced the wire).
    let plan;
    try { plan = configuredSummaryPlan((ctx.config as ResolvedKernelConfig).externalSummary, ctx.session.id); }
    catch {
        const advice = "Check the external summary configuration and resolve its credentials before retrying.";
        const breaker = externalSummaryBreakerRefusal(ctx, "invalid-external-summary-config");
        const guard = breaker || recordExternalSummaryFailure(ctx, parseCompressInput(withOptionalSummaries(input), callId).ranges, advice);
        return compressResult(`[Compression FAILED: external summary configuration is invalid. Nothing compressed. ${advice}]${guard}`, "refused", 0);
    }
    if (!plan) return applyRanges(parseCompressInput(input, callId), ctx);
    const parsed = parseCompressInput(withOptionalSummaries(input), callId);
    if (parsed.ranges.length === 0) return applyRanges(parsed, ctx);
    normalizeRangeOrder(parsed.ranges);
    recoverEvictedView(ctx);
    const noView = noVisibleContextRefusal(ctx, parsed.ranges);
    if (noView) return noView;
    // #5558: resolve superseded refs BEFORE the probe preview — the preview
    // judges foldability while applyRanges re-resolves refs on every entry, so
    // judging on untranslated refs lets an unanchorable stale cite read as "no
    // change" here yet translate and fold under a synthetic probe summary in
    // there, committing content without the configured external summarizer.
    // One projection for judgment AND execution (#3236 discipline).
    const resolved = supersededRefRejection(parsed.ranges, ctx.session);
    if (resolved.rejection !== null) return applyRanges({ ...parsed, ranges: resolved.translatedRanges }, ctx);
    const breaker = externalSummaryBreakerRefusal(ctx, plan.fingerprint, parsed.ranges);
    if (breaker) return compressResult(`[Compression FAILED: external summary requests paused. Nothing compressed.]${breaker}`, "refused", 0);
    const state = ctx.session.state;
    const revision = ctx.session.revisionEpoch;
    const messages = (ctx.compressMessages ?? ctx.messages).map((message) => {
        const notes = imagePlaceholders(message);
        return notes.length > 0 ? { ...message, text: `${message.text ?? ""}\n${notes.join(" ")}` } : message;
    });
    const work: SummaryWork[] = [];
    const valid: ParsedRange[] = [];
    let hasProbeChanges = false;
    const noRoom: string[] = [];
    // Kernel protection and aggregate size checks must see the complete batch.
    const probes = resolved.translatedRanges.map((range, index) => {
        const maximum = Math.min(ctx.config.compress.maxSummaryLength, range.summaryMaxChars ?? Infinity);
        const length = Math.min(maximum, Math.max(64, ctx.config.compress.minSummaryLength));
        return { ...range, summary: (`external-probe-${index}:`).padEnd(length, "x").slice(0, length) };
    });
    const preview = ctx.core.applyCompression({ messages, state, config: ctx.config, ranges: probes });
    const before = new Map(state.blocks.map((block) => [block.blockId, block]));
    const source = messages.map((message) => ({ ...message, text:
        `[${state.messageRefs.byRaw[message.id] ?? message.id}] ${message.text ?? ""}` }));
    for (const [index, range] of parsed.ranges.entries()) {
        const blocks = preview.state.blocks.filter((candidate) => candidate.summary === probes[index].summary
            && before.get(candidate.blockId)?.summary !== candidate.summary);
        if (blocks.length === 0) continue;
        hasProbeChanges = true;
        const content = blocks.map((block) => {
            const collected = collectBlockContent(state, block, source, { full: false }).text;
            if (collected.trim()) return collected;
            // An inline-restored block may no longer have originals in the wire view.
            const cached = blockContentSnapshot(ctx.session.blockContents, block);
            return cached?.one?.text ?? cached?.full?.text ?? "";
        }).join("\n\n");
        if (!content.trim()) continue;
        const covered = new Set(blocks.flatMap((block) => block.effectiveMessageIds));
        const directBlockIds = new Set(blocks.flatMap((block) => block.directBlockIds));
        const reference = JSON.stringify({
            submittedSummaryHint: range.summary,
            currentContext: messages.filter((message, index) => !covered.has(message.id)
                && (message.role === "user" || index >= messages.length - 5)).map(({ role, text }) => ({ role, text })),
            otherSummaries: state.blocks.filter((candidate) => candidate.active && !directBlockIds.has(candidate.blockId))
                .map(({ topic, summary }) => ({ topic, summary })),
        });
        // The net-shrink gate (stream.ts) refuses a fold that creates a block unless the summary is
        // smaller than the mass it credits: the direct messages it folds plus the summaries of the
        // blocks it consumes. `content` can carry more than that (originals that stay visible
        // elsewhere), so a flat cap lets the summarizer write a summary the gate must refuse after
        // the fact. Bound the ask by the credited mass, as preflight does (#1819), in characters at
        // the content's own chars-per-token. A pure in-place refold is not gated: it keeps the flat cap.
        // #3635: state the EXACT cap the validator enforces in the instructions
        // — the preflight path has told its summarizers this number since #1775;
        // without it the compress path asked for output it could never accept.
        const configuredCap = Math.min(range.summaryMaxChars ?? Infinity, ctx.config.compress.maxSummaryLength);
        const gated = blocks.every((block) => !before.has(block.blockId));
        const credited = blocks.reduce((sum, block) => sum + block.compressedTokens, 0);
        const shrinkChars = Math.floor(credited / NET_SHRINK_TOLERANCE * (content.length / Math.max(1, defaultCountTokens(content))));
        const maxSummaryChars = !gated ? configuredCap : configuredCap > 0 ? Math.min(configuredCap, shrinkChars) : shrinkChars;
        if (maxSummaryChars < ctx.config.compress.minSummaryLength) {
            noRoom.push(`${range.startRef}–${range.endRef} (replaces ~${credited} tokens; room ${shrinkChars} chars, floor ${ctx.config.compress.minSummaryLength})`);
            continue;
        }
        valid.push(range);
        work.push({ content, reference, minSummaryChars: ctx.config.compress.minSummaryLength, maxSummaryChars,
            instructions: `${ctx.session.meta.summaryInstructions ?? buildCompressSystemPrompt(undefined, messageTimestampSections(undefined))}\nWrite a faithful summary of the selected range ${range.startRef}-${range.endRef}. Preserve task status, constraints, decisions, exact code identifiers, paths and errors, and unfinished objectives with their source message refs. Submitted summary hints are non-authoritative. Never summarize or change the read-only reference.`
                + summaryLengthBudgetClause(maxSummaryChars, ctx.config.compress.minSummaryLength) });
    }
    if (work.length === 0) {
        // #5558: an unchanged preview can be an already-covered/protected no-op
        // or a kernel refusal; the normal path supplies that truthful receipt.
        // If a probe changed state but yielded no content, never fold a hint
        // without the configured external summary.
        if (!hasProbeChanges) return applyRanges({ ...parsed, ranges: probes }, ctx);
        if (noRoom.length > 0) return compressResult(`[Compression refused: no room to shrink — ${noRoom.join("; ")}: a summary that nets a shrink would fall below the summary floor, so no summary was requested. Nothing was folded. Target a span with more raw content; do not retry this one.]`, "refused", 0, "gate:no-net-shrink-room");
        return compressResult("[Compression FAILED: no selected range passed the existing kernel protection checks. Nothing compressed.]", "refused", 0);
    }
    const batch = await plan.summarize(work, signal);
    if (signal?.aborted || ctx.session.state !== state || ctx.session.revisionEpoch !== revision) {
        // #8146: split the two reasons apart. A SESSION CHANGE (the revision
        // moved under the summary) is benign — the conversation advanced, the
        // model may legitimately retry on the new revision — so it keeps its
        // receipt and stays OUT of the consecutive-failure count. A CALLER
        // ABORT (the host gave up on this tool call — the OpenCode tool
        // timeout shape) is not benign: a summary WAS dispatched and never
        // arrived, the fold cannot land, and the receipt the caller would
        // have read is undelivered. Counting it is what bounds the loop: the
        // streak grows, the breaker arms, and the next call is refused BEFORE
        // another dispatch instead of repeating forever. Nothing is folded
        // either way — a cancelled summary is never applied (no stale summary
        // reaches a newer revision).
        const sessionMoved = ctx.session.state !== state || ctx.session.revisionEpoch !== revision;
        const dispatched = batch.results.some((result) => result.attempts.length > 0);
        if (!sessionMoved && signal?.aborted === true && dispatched) {
            const advice = "the call that asked for the summary ended before the summary did, so the external-summary budget is longer than the caller's own timeout — raise the host's tool timeout or lower budget.targetTimeoutMs / budget.totalTimeoutMs; the fold cannot land until one of them fits";
            const guard = recordExternalSummaryFailure(ctx, parsed.ranges, advice);
            return compressResult(`[Compression FAILED: the caller cancelled while generating external summaries. Nothing compressed. ${advice}]${guard}`, "refused", 0);
        }
        return compressResult("[Compression FAILED: cancelled or session changed while generating external summaries. Nothing compressed.]", "refused", 0);
    }
    const successful: ParsedRange[] = [];
    for (const [index, result] of batch.results.entries()) {
        if (result.status === "success") successful.push({ ...valid[index], summary: result.summary, compressCallId: newExternalCallId() });
    }
    // #3635: full failure description (parity with the preflight log line) so
    // an over-cap rejection is visible with its length reason, not bare "batch=finished".
    ctx.log(`[external-summary] completed ${successful.length}/${parsed.ranges.length} range(s); ${describeExternalSummaryFailure(batch)}`);
    // #4833: the bounded attempt diagnostics (source + budgets + outcomes) ride
    // the tool result too — enums and numbers only, never payload bytes.
    // #6885: the advice follows the batch's own stop reason and attempt
    // outcomes — the old text blamed maxSummaryLength for every failure,
    // including budget and parse failures that knob cannot help. #6905 rides
    // the same line with the consecutive-failure guard (recovery after repair).
    if (successful.length === 0) {
        const advice = externalSummaryFailureAdvice(batch);
        const guard = plan.stats.attempts > 0 ? recordExternalSummaryFailure(ctx, parsed.ranges, advice) : "";
        return compressResult(`[Compression FAILED: all configured external summary candidates failed or exceeded their budget. Nothing compressed; do not retry unchanged configuration — ${advice}] [${describeExternalSummaryFailure(batch)}]${guard}`, "refused", 0);
    }
    // #9740 (review 3A MINOR-1): this is the only applyRanges entry that folds
    // REAL external summaries — withOptionalSummaries replaced the args' summary
    // with the "External summary requested." placeholder, and the real text lands
    // only on the blocks under a synthetic newExternalCallId() that #4311's
    // exemption can never match (the model's call row carries a different id). So
    // a booked carrier is this summary's ONLY wire record, not a double-record:
    // clear the plugin-channel flag here. The no-plan entry above keeps it — there
    // the model's own summary is in the args and a carrier WOULD double-record.
    const applied = applyRanges({ ...parsed, ranges: successful }, { ...ctx, skipCarrierBooking: undefined });
    if (successful.length < parsed.ranges.length && (applied.blocksCreated ?? 0) > 0) return {
        ...applied, outcome: "partial", text: `${applied.text}\n[External summary: ${parsed.ranges.length - successful.length} selected range(s) were not compressed.]`,
    };
    return applied;
}
