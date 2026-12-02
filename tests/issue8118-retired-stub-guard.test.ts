// #8118: line-form carrier retirement — host-side guard.
//
// The kernel retires AGED line-form compress carriers to a 199-char stub plus
// a recall pointer (kernel/src/hide-consumed.ts, LINE_CARRIER_RETIRE_MARKER).
// The retired body is a new kind of visible fragment: it is NOT the 199/200-
// char + U+2026 shape #2749's structural band matches — it is longer, and it
// ends with the marker sentence. If a model "recalls" the fragment and
// re-submits it as a fresh summary, the range would fold under the truncated
// record (the same silent-shrink worst case #2749 blocks for the JSON path).
// visibleSummaryStubs therefore harvests marker-bearing summaries into the
// same exact-match refusal set, and applyRanges rejects them with the shared
// stub-resubmission refusal (which already points the model at
// decompress/search_context — exactly what the pointer says to do).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CompressionState, CoreMessage } from "acp-kernel";
import {
    LINE_CARRIER_RETIRE_MARKER,
    assignRefs,
    createCore,
    createInitialState,
    defaultConfig,
    emptyRefMap,
    hideConsumedCompressCalls,
} from "acp-kernel";
import { applyRanges, findVisibleStubResubmissions, visibleSummaryStubs, type RewriteCtx } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void; logs: string[] };

function makeCtx(): Ctx {
    const logs: string[] = [];
    return {
        core: createCore(),
        config: defaultConfig(200000),
        messages: [] as CoreMessage[],
        session: {
            id: `retired-${Math.random().toString(36).slice(2)}`,
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
            pendingRetrievals: [],
        },
        log: (m: string) => { logs.push(m); },
        logs,
    };
}

/** Same fixture discipline as tests/stub-resubmission-guard.test.ts: kernel
 *  soft protection disabled so small deterministic seeds are compressible. */
function seedTurn(ctx: Ctx, head: Array<[string, string]>, tailN = 5): void {
    const turns = [...head, ...Array.from({ length: tailN }, (_, i): [string, string] => [i % 2 === 0 ? "user" : "assistant", `recent ${i}`])];
    const msgs: CoreMessage[] = turns.map(([role, text], i) => ({ id: `raw${i}`, role: role as "user" | "assistant", contentType: "text", text }));
    ctx.messages = msgs;
    ctx.session.state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
    ctx.config.preserveRecentMessages = 0;
    ctx.config.preserveRecentTokens = 0;
    ctx.config.compress.minCompressRange = 0;
    ctx.config.compress.minSummaryLength = 0;
}

/** Long, information-dense line-form summary — the wire shape of the current
 *  compress contract (header line + markdown body in ONE plain string). */
const LONG_LINE_SUMMARY = [
    "TASK STATE: wiring the egress-plane invariant checks into src/loop/core.ts of the billion-context checkout under /var/lib/ework-daemon/share/opencode-workdir/ranxianglei--billion-context/8118/ework-daemon",
    "",
    "## Decisions",
    "- chose the carrier-retirement pass over widening the min-compress-range gate because the stale pairs are the measured floor (29 pairs, ~113 KB, ~51 K tokens, 40% of the request)",
    "- kept the newest-3 exemption from #4348 instead of introducing a second recency window",
    "",
    "## Verification done",
    "- npm run typecheck clean; kernel suite 1676/1676 green including the 11 new carrier tests",
    "",
    "## Open",
    "- TODO: host-side stub-guard test (this file)",
    "- pending: full remote CI before merge",
].join("\n");

assert.ok(LONG_LINE_SUMMARY.length > 200, "fixture must exceed the stub window");

function storedSummary(state: CompressionState, blockId: string): string {
    const block = state.blocks.find((b) => b.blockId === blockId);
    assert.ok(block, `block ${blockId} exists in state`);
    return block.summary;
}

/** Fold m00001–m00004 under the LINE-FORM carrier, then rebuild the next
 *  client request's outbound view: the client resends the persisted call with
 *  its FULL original line-form args, plus four newer compress calls so the
 *  fold under test has aged out of the newest-3 exemption window. */
function retiredView(ctx: Ctx): { view: CoreMessage[]; visCall: CoreMessage } {
    const out = applyRanges(
        parseCompressInput({ content: `m00001–m00004 fold A\n${LONG_LINE_SUMMARY}` }, "call-b1"),
        ctx,
    ).text;
    assert.ok(out.startsWith("[Compressed m00001–m00004 → 1 block(s)"), out.split("\n")[0]);
    assert.equal(storedSummary(ctx.session.state, "b1"), LONG_LINE_SUMMARY);

    const call: CoreMessage = {
        id: "mc-call",
        role: "assistant",
        contentType: "tool-call",
        toolName: "compress",
        toolCallId: "call-b1",
        text: JSON.stringify({ content: `m00001–m00004 fold A\n${LONG_LINE_SUMMARY}` }),
    };
    ctx.session.state.messageRefs.byRaw["mc-call"] = "m00090";
    ctx.session.state.messageRefs.byRef["m00090"] = "mc-call";
    const viewIn: CoreMessage[] = [...ctx.messages, call];
    for (let i = 1; i <= 4; i++) {
        // Newer compress calls: no header line, no block — orphans that only
        // serve to age call-b1 out of the newest-3 window.
        viewIn.push({
            id: `mc-d${i}`,
            role: "assistant",
            contentType: "tool-call",
            toolName: "compress",
            toolCallId: `dummy-${i}`,
            text: JSON.stringify({ content: `dummy note ${i}` }),
        });
    }
    const view = hideConsumedCompressCalls(ctx.session.state, viewIn).messages;
    const visCall = view.find((m) => m.toolCallId === "call-b1");
    assert.ok(visCall, "kept-visible compress call present in next request view");
    return { view, visCall };
}

test("#8118 aged line-form carrier retires in the outbound view; canonical summary intact", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const ctx = makeCtx();
    seedTurn(ctx, [
        ["user", "A historical exchange covering setup steps."],
        ["assistant", "x".repeat(3000)],
        ["user", "Follow-up questions about the configuration."],
        ["assistant", "y".repeat(3000)],
    ]);

    const { visCall } = retiredView(ctx);
    const content = JSON.parse(visCall.text!) as { content: string };
    assert.equal(typeof content.content, "string", "string shape preserved");
    assert.ok(content.content.startsWith("m00001–m00004 fold A\n"), "header line verbatim");
    const stubBody = content.content.slice("m00001–m00004 fold A\n".length);
    assert.ok(stubBody.startsWith(LONG_LINE_SUMMARY.slice(0, 199)), "body opens with the 199-char stub");
    assert.ok(stubBody.includes(LINE_CARRIER_RETIRE_MARKER), "carries the retire marker");
    assert.ok(stubBody.includes("b1"), "points at the block id");
    assert.ok(stubBody.length < 400, `retired body is compact, got ${stubBody.length}`);
    assert.ok(!stubBody.includes("## Open"), "content after the cut is gone");
    // The canonical block summary survived the outbound reduction in full.
    assert.equal(storedSummary(ctx.session.state, "b1"), LONG_LINE_SUMMARY);
});

test("#8118 harvest picks up the retired stub; verbatim re-submission is refused end-to-end", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const ctx = makeCtx();
    seedTurn(ctx, [
        ["user", "early part"], ["assistant", "a".repeat(1000)],
        ["user", "middle part"], ["assistant", "b".repeat(1000)],
        ["user", "late part one"], ["assistant", "c".repeat(1000)],
        ["user", "late part two"], ["assistant", "d".repeat(1000)],
        ["user", "late part three"], ["assistant", "e".repeat(1000)],
    ]);

    const { view, visCall } = retiredView(ctx);
    const content = JSON.parse(visCall.text!) as { content: string };
    const stubBody = content.content.slice("m00001–m00004 fold A\n".length);

    // (a) the host harvest includes the retired body (marker band).
    const harvested = visibleSummaryStubs(view, ctx.session.state);
    assert.ok(harvested.has(stubBody), "harvest contains the retired stub");

    // (b) the finder flags a byte-identical re-submission…
    const hits = findVisibleStubResubmissions(
        { ...ctx, messages: view } as RewriteCtx,
        parseCompressInput({ content: [{ startId: "m00005", endId: "m00009", summary: stubBody }] }).ranges,
    );
    assert.deepEqual(hits, [{ startRef: "m00005", endRef: "m00009" }]);

    // …and stays silent for any other text.
    assert.equal(
        findVisibleStubResubmissions(
            { ...ctx, messages: view } as RewriteCtx,
            parseCompressInput({ content: [{ startId: "m00005", endId: "m00009", summary: "a completely fresh summary" }] }).ranges,
        ).length,
        0,
    );

    // (c) end-to-end: applyRanges refuses the re-submission, nothing folds,
    // and the refusal points the model at the recall path.
    const beforeBlocks = ctx.session.state.blocks.length;
    const out = applyRanges(
        parseCompressInput({ content: [{ startId: "m00005", endId: "m00009", summary: stubBody }] }),
        { ...ctx, messages: view } as RewriteCtx,
    ).text;
    assert.ok(out.startsWith("[Compression FAILED"), out.split("\n")[0]);
    assert.ok(out.includes("display stub"), out);
    assert.ok(out.includes("m00005–m00009"), out);
    assert.equal(ctx.session.state.blocks.length, beforeBlocks, "nothing compressed");
    assert.equal(storedSummary(ctx.session.state, "b1"), LONG_LINE_SUMMARY, "canonical summary untouched");
});

test("#8118 a fresh summary that merely mentions the marker word still passes (exact-match-only contract)", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const ctx = makeCtx();
    seedTurn(ctx, [
        ["user", "early part"], ["assistant", "a".repeat(1000)],
        ["user", "middle part"], ["assistant", "b".repeat(1000)],
        ["user", "late part one"], ["assistant", "c".repeat(1000)],
        ["user", "late part two"], ["assistant", "d".repeat(1000)],
        ["user", "late part three"], ["assistant", "e".repeat(1000)],
    ]);

    const { view } = retiredView(ctx);
    // The guard is exact-match: prose containing the marker substring but
    // differing in any byte is NOT a re-submission.
    const nearMiss = `I read the retired carrier note (${LINE_CARRIER_RETIRE_MARKER}) and rewrote the range fresh: ${"fresh detail ".repeat(30)}`;
    assert.ok(nearMiss.includes(LINE_CARRIER_RETIRE_MARKER));
    assert.equal(
        findVisibleStubResubmissions(
            { ...ctx, messages: view } as RewriteCtx,
            parseCompressInput({ content: [{ startId: "m00005", endId: "m00009", summary: nearMiss }] }).ranges,
        ).length,
        0,
        "a non-byte-identical summary must not be refused",
    );
    const out = applyRanges(
        parseCompressInput({ content: [{ startId: "m00005", endId: "m00009", summary: nearMiss }] }),
        { ...ctx, messages: view } as RewriteCtx,
    ).text;
    assert.ok(out.startsWith("[Compressed m00005–m00009"), out.split("\n")[0]);
});
