// #9885: the compress SUCCESS headline echoed the REQUESTED range even when an
// integrity withdrawal / carrier exclusion shrank the actual fold (#9883's
// receipt-side residual). #9883 fixed the block's stored span (which feeds the
// nudge/block-map — the explosion driver), but the receipt headline is a separate
// display path (effectiveCompressedDetail) that only handled the #6855
// above-frontier clamp and never read the created blocks' actual coverage. A
// leading withdrawal (requested m00005–m00010, actual m00008–m00010) therefore
// still headlined the request. The headline must name the ACTUAL folded span;
// the requested number stays in the withdrawal warning for correlation.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { assignRefs, createCore, createInitialState, defaultConfig, emptyRefMap } from "acp-kernel";
import { parseCompressInput } from "../src/compress-tool.ts";
import { applyRanges, effectiveCompressedDetail, type RewriteCtx } from "../src/stream.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void; logs: string[] };

function makeCtx(): Ctx {
    const logs: string[] = [];
    return {
        core: createCore(),
        config: defaultConfig(200000),
        messages: [] as CoreMessage[],
        session: {
            id: "issue9885-headline",
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0, compressCreditTokens: 0 },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
        },
        log: (m: string) => { logs.push(m); },
        logs,
    };
}

function parseCompressedInputSafe(startId: string, endId: string, summary: string) {
    return parseCompressInput({ content: [{ startId, endId, summary }] });
}

const LONG_SUMMARY = "summary of a test compress call — decisions, artifacts, next steps recorded";

// ---- pure function: the new foldedSpans override ------------------------------

test("#9885: leading withdrawal shrinkage → headline names the actual folded span", () => {
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: "m00005", endRef: "m00010" }],
            14,
            ["Withdrawn 1 message(s) from compression range to keep 1 turn(s) intact."],
            [{ requestedStartRef: "m00005", requestedEndRef: "m00010", startRef: "m00008", endRef: "m00010" }],
        ),
        "m00008–m00010",
    );
});

test("#9885: in-bounds fold with no shrinkage → headline unchanged (no over-override)", () => {
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: "m00005", endRef: "m00010" }],
            14,
            [],
            [{ requestedStartRef: "m00005", requestedEndRef: "m00010", startRef: "m00005", endRef: "m00010" }],
        ),
        "m00005–m00010",
    );
});

test("#9885: no foldedSpans (legacy callers) → pre-fix requested display", () => {
    assert.equal(
        effectiveCompressedDetail([{ startRef: "m00005", endRef: "m00010" }], 14, []),
        "m00005–m00010",
    );
});

test("#9885: above-frontier phantom clamp is NOT disturbed by the override", () => {
    const clampNote = 'endId="m00020" is above this session\'s highest allocated ref (m00014) — clamped to it.';
    // end above the frontier: the override only touches in-bounds ranges, so the
    // #6855 clamp path still wins even if a foldedSpan happens to match.
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: "m00010", endRef: "m00020" }],
            14,
            [clampNote],
            [{ requestedStartRef: "m00010", requestedEndRef: "m00020", startRef: "m00010", endRef: "m00014" }],
        ),
        "m00010–m00014",
    );
});

// Defensive union: the kernel normally mints ONE block per spec (applySingleRange),
// so several foldedSpans sharing a requested range is a synthetic/forward-looking
// shape (e.g. duplicate specs). The union min-start/max-end logic must still be
// correct if it ever occurs — it is not a claim that auto-split creates multiple blocks.
test("#9885: union across foldedSpans sharing a requested range → min-start/max-end", () => {
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: "m00005", endRef: "m00010" }],
            14,
            [],
            [
                { requestedStartRef: "m00005", requestedEndRef: "m00010", startRef: "m00005", endRef: "m00007" },
                { requestedStartRef: "m00005", requestedEndRef: "m00010", startRef: "m00009", endRef: "m00010" },
            ],
        ),
        // union spans m00005..m00010 == the request → not a strict shrinkage → unchanged
        "m00005–m00010",
    );
    // a genuinely shrunk union (leading + trailing residue) reports the union frontier
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: "m00003", endRef: "m00012" }],
            14,
            [],
            [
                { requestedStartRef: "m00003", requestedEndRef: "m00012", startRef: "m00005", endRef: "m00007" },
                { requestedStartRef: "m00003", requestedEndRef: "m00012", startRef: "m00009", endRef: "m00010" },
            ],
        ),
        "m00005–m00010",
    );
});


test("#9885: multi-range batch — one shrunk, one untouched → per-range display", () => {
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: "m00005", endRef: "m00010" }, { startRef: "m00012", endRef: "m00014" }],
            14,
            [],
            [
                { requestedStartRef: "m00005", requestedEndRef: "m00010", startRef: "m00008", endRef: "m00010" },
                { requestedStartRef: "m00012", requestedEndRef: "m00014", startRef: "m00012", endRef: "m00014" },
            ],
        ),
        "m00008–m00010, m00012–m00014",
    );
});

test("#9885: bN block-ref endpoints are never overridden by foldedSpans", () => {
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: "b1", endRef: "b3" }],
            14,
            [],
            [{ requestedStartRef: "b1", requestedEndRef: "b3", startRef: "m00002", endRef: "m00009" }],
        ),
        "b1–b3",
    );
});

test("#9885: trailing-only shrinkage → headline names the actual end", () => {
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: "m00005", endRef: "m00010" }],
            14,
            [],
            [{ requestedStartRef: "m00005", requestedEndRef: "m00010", startRef: "m00005", endRef: "m00008" }],
        ),
        "m00005–m00008",
    );
});

test("#9885: unmatched range (no foldedSpan for it) → requested display", () => {
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: "m00005", endRef: "m00010" }],
            30,
            [],
            [{ requestedStartRef: "m00020", requestedEndRef: "m00025", startRef: "m00020", endRef: "m00022" }],
        ),
        "m00005–m00010",
    );
});

test("#9885: whitespace-drifted ref still matches (trim both sides, N1)", () => {
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: " m00005 ", endRef: "m00010" }],
            14,
            [],
            [{ requestedStartRef: " m00005 ", requestedEndRef: "m00010", startRef: "m00008", endRef: "m00010" }],
        ),
        "m00008–m00010",
    );
});

test("#9885: highest=0 (empty ref map) → never invents a ceiling, requested display", () => {
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: "m00005", endRef: "m00010" }],
            0,
            [],
            [{ requestedStartRef: "m00005", requestedEndRef: "m00010", startRef: "m00008", endRef: "m00010" }],
        ),
        "m00005–m00010",
    );
});

test("#9885: matched foldedSpan with a non-m-ref actual span → safe fallback to request", () => {
    assert.equal(
        effectiveCompressedDetail(
            [{ startRef: "m00005", endRef: "m00010" }],
            14,
            [],
            [{ requestedStartRef: "m00005", requestedEndRef: "m00010", startRef: "b2", endRef: "b3" }],
        ),
        "m00005–m00010",
    );
});

// ---- integration: a real withdrawal fold through applyRanges ------------------

function user(id: string): CoreMessage {
    return { id, role: "user", contentType: "text", text: `user-${id} ` + "x".repeat(200) } as CoreMessage;
}
function reasoning(id: string, n = 400): CoreMessage {
    return { id, role: "assistant", contentType: "reasoning", text: `think-${id} ` + "t".repeat(n) } as CoreMessage;
}
function toolCall(id: string, callId: string, toolName = "pwsh"): CoreMessage {
    return { id, role: "assistant", contentType: "tool-call", toolName, toolCallId: callId, text: `call-${callId} ` + "a".repeat(300) } as CoreMessage;
}
function toolResult(id: string, callId: string): CoreMessage {
    return { id, role: "user", contentType: "tool-result", toolName: "pwsh", toolCallId: callId, text: `result-${callId} ` + "r".repeat(200) } as CoreMessage;
}

// m1=u0, m2..m4 foldable turn, m5=r413(reasoning), m6=c414(CARRIER compress call),
// m7=res415, m8=r416, m9=c417, m10=res418, m11..m13 next turn, m14=uEnd. Folding
// m5..m10 excludes the carrier (m6,m7) and withdraws m5 → actual coverage m8..m10.
function buildWithdrawalMessages(): CoreMessage[] {
    return [
        user("u0"),
        reasoning("r410"), toolCall("c411", "k411"), toolResult("res412", "k411"),
        reasoning("r413", 104), toolCall("c414", "k414", "compress"), toolResult("res415", "k414"),
        reasoning("r416"), toolCall("c417", "k417"), toolResult("res418", "k417"),
        reasoning("r419"), toolCall("c420", "k420"), toolResult("res421", "k420"),
        user("uEnd"),
    ];
}

function seedCtxWithCarrier(): Ctx {
    const ctx = makeCtx();
    // withdrawal-friendly config: no recent-protection, tiny fold/summary floors
    ctx.config = {
        ...defaultConfig(200000),
        preserveRecentMessages: 0,
        preserveRecentTokens: 0,
        compress: { ...defaultConfig(200000).compress, minCompressRange: 1, minSummaryLength: 1 },
    };
    const msgs = buildWithdrawalMessages();
    ctx.messages = msgs;
    ctx.session.state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
    // seed block over m2..m4, then point its carrier at the compress call c414 (m6)
    applyRanges(parseCompressedInputSafe("m00002", "m00004", LONG_SUMMARY), ctx);
    const blocks = ctx.session.state.blocks;
    blocks[blocks.length - 1]!.compressCallId = "k414";
    return ctx;
}

test("#9885: a leading-withdrawal fold headlines the actual range, not the request", () => {
    _setStoreForTest(new SessionStore({ enabled: true }));
    const ctx = seedCtxWithCarrier();
    const out = applyRanges(parseCompressedInputSafe("m00005", "m00010", LONG_SUMMARY), ctx);
    // sanity: the fold actually withdrew (otherwise this fixture proves nothing)
    const withdrew = /Withdrawn/i.test(out.text) || ctx.logs.some((l) => /Withdrawn/i.test(l));
    assert.ok(withdrew, `expected an integrity withdrawal; receipt=${out.text}`);
    assert.ok(out.text.startsWith("[Compressed m00008–m00010 →"), `headline must name the actual folded span: ${out.text}`);
    assert.ok(!out.text.includes("m00005–m00010"), `requested range must not lead the headline: ${out.text}`);
});
