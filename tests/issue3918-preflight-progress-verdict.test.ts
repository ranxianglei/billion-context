import assert from "node:assert/strict";
import test from "node:test";

// #3918 progress-verdict mechanics (a preflight that EXHAUSTS its summarization
// budget after committing real folds must be retryable=true with a progress
// note; zero-progress exhaustion stays terminal) reworked onto the eg-on fold
// harness (#9319): egress ON, non-latched session, preflightCompressIfNeeded
// driven directly with a fresh session whose raw history overflows. The e2e
// forward geometry (HTTP 502 body shape, model reply reaching the client) is
// covered by the non-egress-lane e2e suites; here we assert the fold MECHANISM
// and the verdict (status, retryable, message, committed blocks).
import { makeFoldHarness, installFoldTeardown } from "./helpers/preflight-fold.ts";
import { isPreflightFailFast } from "../src/server.ts";
import type { CoreMessage } from "acp-kernel";

installFoldTeardown();

// Anthropic-shaped UNUSABLE summary: empty text with a size-driven stop_reason
// so #2832 keeps it on the halving path rather than the deterministic-empty
// dead-probe class (same trick as tests/preflight-multi-range.test.ts).
function unusableSummary(): { status: number; contentType: string; body: string } {
    return {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
            id: "msg_summary", type: "message", role: "assistant", model: "claude-small",
            content: [{ type: "text", text: "" }], stop_reason: "max_tokens",
            usage: { input_tokens: 500, output_tokens: 50 },
        }),
    };
}

function conversation(n: number, tag: string): CoreMessage[] {
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < n; i++) {
        msgs.push({
            id: "m" + i,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: tag + " Message " + i + " of the long conversation. " + ("MARKER_" + i + "_content_").repeat(250),
        });
    }
    return msgs;
}

test("#3918: budget exhaustion WITH committed folds is retryable=true with a progress note (non-egress session, eg on)", async () => {
    // First two summarization draws are usable (two real folds land), every
    // later draw is unusable: the walk burns the rest of the budget on failed
    // ranges while the payload stays over-window — the incident's shape.
    const h = await makeFoldHarness({
        messages: conversation(200, "t3918-prog"),
        mode: "overflow-fresh",
        protocol: "anthropic",
        model: "claude-small",
        fixedWindow: 100_000,
        configWindow: 400_000,
        summaryResponseFor: (idx) => (idx <= 2 ? undefined : unusableSummary()),
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), true, "still over-window after the budget -> fail-fast");
        const fail = outcome as { status?: number; retryable?: boolean; message?: string };
        assert.equal(fail.status, 502, "still over-window after the budget -> 502");
        assert.equal(fail.retryable, true, "progress persists -> the next attempt continues, so the verdict must be retryable");
        const msg = fail.message ?? "";
        assert.match(msg, /summarization budget/i, "the budget variant is reported (got: " + msg + ")");
        assert.match(msg, /smaller baseline/i, "the progress note says the next attempt continues (got: " + msg + ")");
        assert.ok(h.activeBlocks().length >= 1, "the committed folds persist in the session (got " + h.activeBlocks().length + ")");
    } finally {
        await h.teardown();
    }
});

test("#3918: budget exhaustion with ZERO progress stays terminal (retryable=false, no progress note) (non-egress session, eg on)", async () => {
    // Every draw unusable -> nothing folds -> today's terminal verdict stands.
    const h = await makeFoldHarness({
        messages: conversation(200, "t3918-none"),
        mode: "overflow-fresh",
        protocol: "anthropic",
        model: "claude-small",
        fixedWindow: 230_000,
        configWindow: 400_000,
        summaryResponseFor: () => unusableSummary(),
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), true, "nothing folded -> fail-fast");
        const fail = outcome as { status?: number; retryable?: boolean; message?: string };
        assert.equal(fail.status, 502, "nothing folded -> 502");
        assert.equal(fail.retryable, false, "zero progress -> retries are genuinely doomed");
        const msg = fail.message ?? "";
        assert.match(msg, /summarization budget/i, "the budget variant is reported (got: " + msg + ")");
        assert.doesNotMatch(msg, /smaller baseline/, "no progress note when nothing was folded (got: " + msg + ")");
        assert.ok(h.summaryCalls() >= 2, "the walk ran before giving up (got " + h.summaryCalls() + ")");
        assert.equal(h.activeBlocks().length, 0, "no blocks created when nothing could be compressed");
    } finally {
        await h.teardown();
    }
});
