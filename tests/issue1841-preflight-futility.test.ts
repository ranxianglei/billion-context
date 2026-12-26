import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";

import type { CoreMessage } from "acp-kernel";
import { isPreflightFailFast, type Prepared } from "../src/server.ts";
import { makeFoldHarness, installFoldTeardown, type FoldHarness } from "./helpers/preflight-fold.ts";

// #1841: when the cumulative mass of ALL foldable content cannot close the gap
// between the payload and the preflight target, the old behavior walked every
// range anyway — burning summarization calls minutes at a time (incident
// 08cc0df7: ~9 calls over 5 min, net −5.5%) — then failed with a generic
// exhaustion message. The futility gate must:
//   A. skip the whole round with ZERO summary calls when the pool is provably
//      insufficient (checking the relaxed soft-zone view before declaring doom,
//      so the #330 recovery path is never regressed);
//   B. bail mid-walk once consumed/skipped ranges leave less potential than the
//      remaining deficit, so untried ranges are never summarized.
// All token math here is ASCII filler → chars/4, matching the host estimator.
// Sizing (WINDOW=30K, slack 1.2): bash pairs are hard-protected (never
// foldable) and set the required reduction D = payload − 30K strictly between
// (pool-after-failures)×1.2 and (full pool)×1.2.
//
// #9437 migration: egress plane is default-on, so a plain e2e request latches
// the session and the preflight fold gate is skipped by design (#9103) — the
// converters mint no refs for an idless body, so the walk sees zero
// compressible ranges and neither the futility verdict nor any fold can fire.
// These pins now drive the fold mechanism directly through the shared harness
// (eg ON, a NON-latched session whose messages carry refs, a mock summarization
// upstream). The egress-skip wiring itself stays covered by
// tests/preflight-egress-skip.test.ts; the e2e forward/rebuild geometry is
// covered by the non-egress-lane e2e suites.

const WINDOW = 30_000;
const SUMMARY_TEXT =
    "PREFLIGHT SUMMARY: this segment is a load-growth fixture whose every marker is derivable from its turn index.";

let MID = 0;
const nid = (): string => `m${MID++}`;
function plain(role: "user" | "assistant", text: string): CoreMessage {
    return { id: nid(), role, contentType: "text", text };
}
// A bash tool exchange, shaped exactly like the kernel's openai converter emits
// it (contentType "tool-call" / "tool-result" + toolName) so protectedTools:
// ["bash"] hard-protects it from the foldable pool.
function bashPair(id: number, resultRepeat: number): CoreMessage[] {
    return [
        { id: nid(), role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: `call_${id}`, text: JSON.stringify({ command: "echo hi" }) },
        { id: nid(), role: "tool", contentType: "tool-result", toolCallId: `call_${id}`, toolName: "bash", text: `BASH_RESULT_${id}_payload_`.repeat(resultRepeat) },
    ];
}

// Each bash pair carries 22*repeat chars of tool result (+~45 chars of call).
function bulkTokens(repeat: number, pairs: number): number {
    return Math.round((pairs * (22 * repeat + 45)) / 4);
}

async function foldHarness(
    messages: CoreMessage[],
    opts: {
        mode?: "overflow" | "overflow-fresh" | "fits";
        overflowArmTokens?: number;
        summaryTextFor?: (idx: number) => string;
        requireAdvertisedCandidate?: boolean;
    } = {},
): Promise<FoldHarness> {
    return makeFoldHarness({
        messages,
        mode: opts.mode ?? "overflow",
        protocol: "openai",
        fixedWindow: WINDOW,
        configWindow: WINDOW,
        configOptions: {
            preserveRecentMessages: 2,
            preserveRecentTokens: 2000,
            protectedTools: ["bash"],
            compress: { minCompressRange: 1000, maxSummaryLength: 20000, minSummaryLength: 50 },
        },
        summaryText: SUMMARY_TEXT,
        ...(opts.overflowArmTokens !== undefined ? { overflowArmTokens: opts.overflowArmTokens } : {}),
        ...(opts.summaryTextFor ? { summaryTextFor: opts.summaryTextFor } : {}),
        ...(opts.requireAdvertisedCandidate !== undefined ? { requireAdvertisedCandidate: opts.requireAdvertisedCandidate } : {}),
    });
}

installFoldTeardown();

test("#1841 A: a payload whose foldable pool cannot close the gap skips the round with zero summary calls (stated wall → evidence 413 survives #7537)", async () => {
    MID = 0;
    // Pool = four plain runs of 440 tok each (1760 total). Bulk =
    // 2 x 3157 repeats ≈ 34.7K tok → payload ≈ 36.5K, D ≈ 6.5K ≫ 1760×1.2.
    const REPEAT = 3157;
    const poolTok = 4 * 440;
    const est = bulkTokens(REPEAT, 2) + poolTok;
    assert.ok(est > WINDOW && est - WINDOW > poolTok * 1.2, `fixture must be futile (${est} vs ${WINDOW}, pool ${poolTok})`);
    const messages: CoreMessage[] = [
        plain("user", "OLD_WORK_A ".repeat(160)),
        plain("assistant", "ANSWER_A ".repeat(160)),
        ...bashPair(1, REPEAT),
        ...bashPair(2, REPEAT),
        plain("user", "OLD_WORK_B ".repeat(160)),
        plain("assistant", "ANSWER_B ".repeat(160)),
        plain("user", "ok"),
        plain("assistant", "done"),
    ];
    const h = await foldHarness(messages, { overflowArmTokens: WINDOW, requireAdvertisedCandidate: false });
    try {
        const result = await h.run();
        // The seed arms a STATED upstream wall (overflowArmTokens = the
        // window): the upstream itself declared this ceiling hard. A payload
        // over a proven wall with nothing more that can fold is an EVIDENCE
        // refusal — it survives the #7537 estimate-refusal removal (#3461).
        assert.ok(isPreflightFailFast(result), `a futile round against a proven wall must fail fast, got a forwarded Prepared`);
        assert.equal(result.status, 413, `a futile round against a proven wall must answer 413 (got ${result.status})`);
        assert.equal(result.retryable, false, "the evidence refusal is non-retryable");
        assert.match(result.message, /futile round/, `names the futility verdict (got: ${result.message})`);
        assert.match(result.message, /maximum possible saving/, `quotes the pool bound (got: ${result.message})`);
        assert.equal(h.summaryCalls(), 0, "a skipped round must spend ZERO summarization calls");
    } finally {
        await h.teardown();
    }
});

test("#1841 A2 (#7537): the SAME futile payload with NO stated wall is FORWARDED — no local estimate-refusal", async () => {
    MID = 0;
    // Same fixture as A, but the session carries NO overflow-arm wall: the
    // futility verdict rests on bili's own estimate only. #7537 (owner ruling):
    // that estimate no longer answers a local 413 — the payload is forwarded and
    // the upstream decides. Zero summarization calls: the skipped round still
    // skips; only the refusal goes away.
    const REPEAT = 3157;
    const poolTok = 4 * 440;
    const est = bulkTokens(REPEAT, 2) + poolTok;
    assert.ok(est > WINDOW && est - WINDOW > poolTok * 1.2, `fixture must be futile (${est} vs ${WINDOW}, pool ${poolTok})`);
    const messages: CoreMessage[] = [
        plain("user", "OLD_WORK_A ".repeat(160)),
        plain("assistant", "ANSWER_A ".repeat(160)),
        ...bashPair(1, REPEAT),
        ...bashPair(2, REPEAT),
        plain("user", "OLD_WORK_B ".repeat(160)),
        plain("assistant", "ANSWER_B ".repeat(160)),
        plain("user", "ok"),
        plain("assistant", "done"),
    ];
    const h = await foldHarness(messages, { requireAdvertisedCandidate: false });
    try {
        const result = await h.run();
        if (isPreflightFailFast(result)) {
            assert.fail(`a futile round with no proven wall now forwards (#7537), got failFast ${result.status}: ${result.message}`);
        }
        assert.equal(h.summaryCalls(), 0, "a skipped round must spend ZERO summarization calls");
    } finally {
        await h.teardown();
    }
});

test("#1841 A control: a payload whose pool CAN close the gap still walks and folds", async () => {
    MID = 0;
    // Pool = four plain runs of 4400 tok each (17.6K total) → 17.6K×1.2
    // comfortably covers D ≈ 11K. Bulk = 2 x 2127 repeats ≈ 23.4K tok.
    const REPEAT = 2127;
    const poolTok = 4 * 4400;
    const est = bulkTokens(REPEAT, 2) + poolTok;
    assert.ok(est > WINDOW && est - WINDOW < poolTok * 1.2, `fixture must be viable (${est} vs ${WINDOW}, pool ${poolTok})`);
    const messages: CoreMessage[] = [
        plain("user", "OLD_WORK_A ".repeat(1600)),
        plain("assistant", "ANSWER_A ".repeat(1600)),
        ...bashPair(1, REPEAT),
        ...bashPair(2, REPEAT),
        plain("user", "OLD_WORK_B ".repeat(1600)),
        plain("assistant", "ANSWER_B ".repeat(1600)),
        plain("user", "ok"),
        plain("assistant", "done"),
    ];
    const h = await foldHarness(messages);
    try {
        const result = await h.run();
        if (isPreflightFailFast(result)) {
            assert.fail(`a viable round must fold and forward, got failFast ${result.status}: ${result.message}`);
        }
        assert.ok(h.summaryCalls() >= 1, `the walk must have summarized at least one range (got ${h.summaryCalls()})`);
        assert.ok(h.activeBlocks().length >= 1, "the fold must have committed at least one block");
    } finally {
        await h.teardown();
    }
});

test("#1841 B: mid-walk bail stops before summarizing ranges that cannot change the outcome", async () => {
    MID = 0;
    // Sized against the calibrated host estimator (~3.636 ASCII chars/tok,
    // measured): the pool OUTSIDE the recent zone (R1+R2 ≈ 9K tok) cannot
    // close D ≈ 17.5K, but the relaxed-pool bound can — so round 1 takes the
    // up-front relax path (#330 preserved), round 2 draws the doomed early range
    // (it fails below meaningful size and is skipped), and the mid-walk bail
    // must stop the rest. Without the gate the walk keeps drawing every later
    // range (5+ calls) before a generic exhaustion message; with it, at most the
    // doomed early range is spent and the verdict names futility.
    const r1 = "MARKER_R1_OLD ".repeat(833);
    const r2 = "MARKER_R2_MID ".repeat(1750);
    const r3 = "MARKER_R3_LATE ".repeat(1750);
    const REPEAT = 2520;
    const est = bulkTokens(REPEAT, 2) + Math.round((r1.length + r2.length + r3.length) / 4);
    assert.ok(est > WINDOW, `fixture must overflow the window (${est} vs ${WINDOW})`);
    const messages: CoreMessage[] = [
        plain("user", r1),
        plain("assistant", "ack-one"),
        ...bashPair(1, REPEAT),
        plain("user", r2),
        plain("assistant", "ack-two"),
        ...bashPair(2, REPEAT),
        plain("user", r3),
        plain("user", "ok"),
        plain("assistant", "done"),
    ];
    // Every summary comes back empty (finish_reason=length, no text) → #2832's
    // size-driven classifier keeps it on the halving path, NON-transient. The
    // exhaustion is relay-dependent (non-deterministic), but NOTHING was committed
    // (every drawn summary came back empty), so #3918's progressContinues is false
    // and the 502 is TERMINAL (retryable=false) — a retry would draw the same empty
    // summaries. (Case A's 413 is also non-retryable, but as deterministic size
    // doom against a proven wall — a different ground.)
    const h = await foldHarness(messages, { summaryTextFor: () => "" });
    try {
        const result = await h.run();
        assert.ok(isPreflightFailFast(result), `a bailed walk must fail fast, got a forwarded Prepared`);
        assert.equal(result.status, 502, `a bailed walk must answer 502 (got ${result.status}: ${result.message})`);
        assert.equal(result.retryable, false, "no committed progress (compressedRanges=0) → #3918 progressContinues=false → the 502 is terminal, not retryable");
        assert.match(result.message, /futile round/, `names the futility verdict (got: ${result.message})`);
        assert.ok(h.summaryCalls() >= 1, "the oldest doomed range must have been genuinely tried first");
        assert.ok(h.summaryCalls() <= 3, `only the doomed early range(s) may be drawn before the bail, got ${h.summaryCalls()} call(s) — the gate must stop the walk`);
    } finally {
        await h.teardown();
    }
});
