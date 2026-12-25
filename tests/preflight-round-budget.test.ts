import assert from "node:assert/strict";
import test from "node:test";

// #1933 round-budget mechanics (deep fold across many rounds; truthful
// exhaustion beyond the raised budget) reworked onto the eg-on fold harness
// (#9319): egress ON, non-latched session, preflightCompressIfNeeded driven
// directly. The fold mechanism is unchanged for non-egress sessions; the
// e2e forward geometry (model reply reaching the client) is covered by the
// non-egress-lane e2e suites. Here we assert the fold MECHANISM: round depth
// and the budget-exhaustion verdict.
import { makeFoldHarness, installFoldTeardown } from "./helpers/preflight-fold.ts";
import { isPreflightFailFast } from "../src/server.ts";
import { MAX_PREFLIGHT_ROUNDS, MAX_SUMMARY_CALLS_PER_PREFLIGHT } from "../src/preflight.ts";
import type { CoreMessage } from "acp-kernel";

installFoldTeardown();

const WINDOW = 30_000;

function longMessages(count: number, repeats: number): CoreMessage[] {
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < count; i++) {
        msgs.push({
            id: "m" + i,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: "turn " + i + ": " + ("FILLER_" + i + "_payload_").repeat(repeats),
        });
    }
    return msgs;
}

const CONFIG_OPTIONS = {
    preserveRecentMessages: 2,
    preserveRecentTokens: 2000,
    compress: { minCompressRange: 1000, maxSummaryLength: 20000, minSummaryLength: 50 },
};

test("#1933: a payload that needs more folds than one round allows is still brought under the window (deep fold, non-egress session, eg on)", async () => {
    const h = await makeFoldHarness({
        messages: longMessages(60, 300),
        mode: "overflow",
        protocol: "openai",
        model: "gpt-test",
        fixedWindow: WINDOW,
        configWindow: WINDOW,
        configOptions: CONFIG_OPTIONS,
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "an over-window turn must be folded and forwarded, not refused");
        const calls = h.summaryCalls();
        assert.ok(calls > 8, "this payload needs a deeper fold than one round allows, got " + calls + " summary call(s)");
        assert.ok(calls <= 24, "the fold must stay bounded, got " + calls + " summary call(s)");
        assert.ok(h.activeBlocks().length > 0, "the deep fold must land at least one block");
    } finally {
        await h.teardown();
    }
});

test("#1933: beyond the round budget the fail-fast reports the post-fold state (non-egress session, eg on)", async () => {
    const h = await makeFoldHarness({
        messages: longMessages(400, 200),
        mode: "overflow",
        protocol: "openai",
        model: "gpt-test",
        fixedWindow: WINDOW,
        configWindow: WINDOW,
        configOptions: CONFIG_OPTIONS,
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), true, "beyond the round budget the turn must be refused");
        const fail = outcome as { status?: number; message?: string };
        assert.equal(fail.status, 502, "the refusal must be a 502 preflight failure");
        assert.equal(h.summaryCalls(), MAX_SUMMARY_CALLS_PER_PREFLIGHT * 2, "one fold per round, one call each, raised #1933 budget");
        // Truthful exhaustion: the verdict names the raised round budget and the
        // post-fold state, not just the original size (#1933).
        const msg = fail.message ?? "";
        assert.match(msg, new RegExp("exhausted after " + (MAX_PREFLIGHT_ROUNDS * 2) + " rounds", "i"), "names the raised round budget (got: " + msg + ")");
        assert.match(msg, /compressible range/i, "reports the ranges still visible (got: " + msg + ")");
    } finally {
        await h.teardown();
    }
});
