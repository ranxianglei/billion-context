import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { blockCoveredRawIds, createCore, createInitialState, defaultConfig, defaultPrompts, type CoreMessage } from "acp-kernel";
import { preflightCompress } from "../src/preflight.ts";
import type { Session } from "../src/session.ts";

process.env.NODE_ENV = "test";
const SUMMARY = "The preceding work is summarized here with all decisions and remaining tasks preserved for the next turn. No historical tool calls should be repeated.";

async function runCoveredRange(protectLatest = false, pairBoundary = false, unknownBaseline = false, segmentFailure?: "missing" | "over-limit", maxSummaryLength?: number) {
    const core = createCore();
    const config = defaultConfig(unknownBaseline ? 100000 : 272000);
    config.preserveRecentMessages = 5;
    config.preserveRecentTokens = 5000;
    config.compress.minCompressRange = 5000;
    if (segmentFailure === "over-limit") config.compress.maxSummaryLength = 200;
    if (maxSummaryLength !== undefined) config.compress.maxSummaryLength = maxSummaryLength;
    config.protectedTools = protectLatest ? ["large_result"] : [];
    const messages: CoreMessage[] = [
        { id: "early", role: "user", contentType: "text", text: "EARLY ".repeat(pairBoundary ? 1000 : 100) },
        { id: "covered", role: "assistant", contentType: "text", text: "HIDDEN_RAW ".repeat(80000) },
        ...Array.from({ length: 10 }, (_, i): CoreMessage => ({ id: `middle-${i}`, role: i % 2 ? "assistant" : "user", contentType: "text", text: `MIDDLE_${i} `.repeat(500) })),
        { id: "large-call", role: "assistant", contentType: "tool-call", toolName: "large_result", toolCallId: "large", text: "{}" },
        { id: "large-result", role: "tool", contentType: "tool-result", toolName: "large_result", toolCallId: "large", text: "LATEST_LARGE ".repeat(unknownBaseline ? 40000 : 90000) },
    ];
    // #9062: block coverage is the rid interval, resolved through ledgerSeq
    // stamps. Stamp every fixture message with its 1-based ledger position so
    // the kernel records a provable interval on each fold (no msgid-list path).
    messages.forEach((m, i) => { m.ledgerSeq = i + 1; });
    const turn = core.processTurn({ messages, state: createInitialState(), config: { ...config, modelContextLimit: 27200000 }, tokenCount: 300000, renderTags: "text-only" });
    const coveredRef = turn.state.messageRefs.byRaw.covered;
    const compressed = core.applyCompression({ messages, state: turn.state, config: { ...config, preserveRecentMessages: 0, preserveRecentTokens: 0 }, ranges: [{ startRef: coveredRef, endRef: coveredRef, summary: SUMMARY }] });
    assert.equal(compressed.result.blocksCreated, 1);
    const session: Session = {
        id: "covered-preflight", meta: {}, metadata: {}, state: compressed.state,
        stats: { requests: 1, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: unknownBaseline ? 0 : 287565, compressCreditTokens: 0, contextTokens: 287565, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        createdAt: Date.now(), lastSeen: Date.now(), blockContents: new Map(), inFlight: 0, persisted: false, pendingRetrievals: [],
    };
    const summaries: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: { content: string }[] };
            const content = body.input[0].content;
            summaries.push(content);
            res.setHeader("content-type", "application/json");
            // #726 made each range one atomic assembly, so a failed segment
            // discards the whole range — model that by failing every call
            // whose content carries the large result. #1775: for "over-limit"
            // the server models a summarizer that ignores the length budget —
            // every call returns the full 163-char SUMMARY, so the two-chunk
            // large-result assembly (328 chars) exceeds the 200-char cap.
            res.end(JSON.stringify({ output_text: segmentFailure === "missing" && content.includes("LATEST_LARGE") ? "" : SUMMARY }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const logs: string[] = [];
    try {
        const result = await preflightCompress({ core, session, config, prompts: defaultPrompts, protocol: "responses", url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`, headers: {}, model: "test", unknownBaseline, log: (_level, message) => logs.push(message) }, messages);
        return { result, summaries, logs, session };
    } finally {
        const closed = once(upstream, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        upstream.closeAllConnections();
        await closed;
    }
}

test("preflight skips fully covered raw chunks and relaxes unusable normal ranges to fold a large recent result", async () => {
    const { result, summaries, logs } = await runCoveredRange();
    assert.equal(result.fitsWindow, true, JSON.stringify(result));
    assert.ok(result.compressedRanges > 0);
    assert.ok(summaries.join("").includes("LATEST_LARGE ".repeat(90000)), "the complete tool result, including the pair-expanded tail, must reach the summarizer");
    assert.ok(summaries.every((content) => content.length <= Math.floor(272000 * 0.6) * 4), "each summary input obeys the chunk budget");
    assert.ok(summaries.every((content) => !content.includes("HIDDEN_RAW")), "covered raw chunks must not be resummarized by raw ref");
    assert.ok(logs.some((message) => message.includes("relaxing soft protection")));
    // #1372: the already-covered skip must leave a diagnosable trace carrying
    // the kernel's verdict (previously silent; the behavioral guarantee that
    // covered raw is never re-summarized is the HIDDEN_RAW check above).
    assert.ok(logs.some((message) => message.includes("preview rejected") && message.includes("already covered")), logs.join("\n"));
});

test("preflight keeps hard-protected tools excluded after unusable normal ranges", async () => {
    const { result, summaries } = await runCoveredRange(true);
    assert.equal(result.fitsWindow, false);
    assert.ok(summaries.every((content) => !content.includes("LATEST_LARGE")));
    assert.ok(summaries.length <= 16, "both protection regimes have bounded summary calls");
});


test("preflight summarizes the complete tool pair before the kernel consumes its expanded result boundary", async () => {
    const { result, summaries } = await runCoveredRange(false, true);
    assert.equal(result.fitsWindow, true);
    assert.ok(summaries.join("").includes("LATEST_LARGE ".repeat(90000)), "no tool-result tail may be folded without entering a summary request");
});

// #3146: the unknown-baseline fit judgment moved from the char-count upper bound
// to the calibrated CJK-aware estimate. The relax path still fires — but only
// when the CALIBRATED size genuinely overflows the window (large-result is sized
// so its CJK-aware tokens exceed the 100k window), not merely because the raw
// char count does. A payload whose real size already fits now forwards without
// burning folds (see preflight-fork-estimate.test.ts).
test("unknown-baseline preflight relaxes protection when the calibrated estimate overflows the window", async () => {
    const { result, summaries } = await runCoveredRange(false, false, true);
    assert.equal(result.fitsWindow, true, JSON.stringify(result));
    assert.ok(result.compressedRanges > 0);
    assert.ok(summaries.join("").includes("LATEST_LARGE ".repeat(40000)));
});


test("preflight does not apply a segmented summary with a missing part", async () => {
    const { result, session } = await runCoveredRange(false, true, false, "missing");
    assert.equal(result.fitsWindow, false);
    assert.ok(session.state.blocks.filter((block) => block.active).every((block) => !blockCoveredRawIds(session.state, block).has("large-result")), "the original tool result remains available when a summary part is missing");
});

// #1775: an assembly that exceeds maxSummaryLength but is still shorter than the folded content is now
// truncated to the cap (with a marker) and folded — the old behavior discarded the whole range after the
// halving retries, which cannot help on tool-dense spans (summary length does not scale with input size).
test("preflight rescues an over-limit segmented summary by truncating it to the cap", async () => {
    const { result, session } = await runCoveredRange(false, true, false, "over-limit");
    assert.equal(result.fitsWindow, true, JSON.stringify(result));
    const folded = session.state.blocks.find((block) => block.active && blockCoveredRawIds(session.state, block).has("large-result"));
    assert.ok(folded, "the tool result is folded with its truncated summary");
    assert.ok(folded!.summary.length <= 200, `rescued summary stays within maxSummaryLength (got ${folded!.summary.length})`);
    assert.ok(folded!.summary.endsWith("[truncated]"), folded!.summary);
});

for (const limit of [0, -1]) {
    test(`preflight accepts unlimited summary length (${limit})`, async () => {
        const { result } = await runCoveredRange(false, true, false, undefined, limit);
        assert.equal(result.fitsWindow, true);
        assert.ok(result.compressedRanges > 0);
    });
}
