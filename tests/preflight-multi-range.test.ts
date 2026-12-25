import assert from "node:assert/strict";
import { test } from "node:test";
import { installFoldTeardown, makeFoldHarness, asciiConversation } from "./helpers/preflight-fold.ts";
import { isPreflightFailFast } from "../src/server.ts";
import { MAX_SUMMARY_CALLS_PER_PREFLIGHT } from "../src/preflight.ts";

// #574/#569: preflight used to try exactly ONE range per round (the oldest) and
// declare GLOBAL exhaustion when that single range yielded no applied chunk —
// so one bad leading edge (an unusable summary) produced a false 502 on a
// still-recoverable session while later spans were compressible. The fixed walk
// tries every viable range until one folds, bounds the summarization cost, and
// reports a truthful exhaustion.
//
// #9319 rework: eg ON, non-latched session, preflightCompressIfNeeded driven
// directly (tests/helpers/preflight-fold.ts). The per-call summary responder
// makes a range's summary usable (non-empty text) or unusable (empty text + a
// size-driven stop_reason, which #2832 keeps on the halving path rather than the
// deterministic-empty dead-probe class).

installFoldTeardown();

test("#574 regression: oldest range's summary unusable → preflight moves to the next range and forwards", async () => {
    // First summarization call (the oldest range) returns an unusable summary;
    // every later call is usable. Legacy stopped at the first bad range → 502.
    const h = await makeFoldHarness({
        messages: asciiConversation(250, 24),
        protocol: "anthropic",
        mode: "overflow",
        summaryTextFor: (idx) => (idx === 1 ? "" : "PREFLIGHT SUMMARY: the segment covered a multi-step debugging session; the walk moved past unusable ranges and folded a later one."),
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "a later usable range folds, so the request proceeds");
        assert.ok(h.summaryCalls() >= 2, "preflight moved past the bad oldest range to a later one (got " + h.summaryCalls() + " summary call(s))");
        assert.ok(h.activeBlocks().length >= 1, "a later range was folded into a block (got " + h.activeBlocks().length + ")");
    } finally {
        await h.teardown();
    }
});

test("#574 truthful exhaustion: every range's summary unusable → honest fail-fast, no forward, no blocks", async () => {
    const h = await makeFoldHarness({
        messages: asciiConversation(250, 16),
        protocol: "anthropic",
        mode: "overflow",
        summaryTextFor: () => "",
    });
    try {
        const outcome = await h.run();
        assert.ok(isPreflightFailFast(outcome), "nothing compressible → fail-fast");
        const fo = outcome as { status?: number; message?: string; retryable?: boolean };
        assert.equal(fo.status, 502, "fail-fast status is 502");
        assert.equal(fo.retryable, false, "budget/ exhaustion is not retryable");
        // #1841: the verdict may be the full walk-to-end exhaustion or the
        // futility bail (provably cannot close the gap) — both are honest.
        assert.match(fo.message ?? "", /(futile round|no range could be compressed|summarization budget|exhaust)/i, "exhaustion names the multi-range attempt (got: " + fo.message + ")");
        assert.ok(h.summaryCalls() >= 2, "preflight moved past the bad oldest range before stopping (got " + h.summaryCalls() + "; legacy made exactly 1)");
        assert.equal(h.activeBlocks().length, 0, "no blocks created when nothing could be compressed");
    } finally {
        await h.teardown();
    }
});

test("#574 budget cap: many unusable ranges → the base cap bounds the walk, budget-exhausted detail", async () => {
    const h = await makeFoldHarness({
        messages: asciiConversation(250, 200),
        protocol: "anthropic",
        mode: "overflow",
        // Window sits just under the payload (~1.04x overshoot): the required
        // deficit stays far below the remaining foldable pool, so the #1841
        // futility gate never fires and the BASE cap (overshoot < 1.06x → no
        // #1933 raise) is the binding bound.
        windowFactor: 0.96,
        summaryTextFor: () => "",
    });
    try {
        const outcome = await h.run();
        assert.ok(isPreflightFailFast(outcome), "still over-window after the budget → fail-fast");
        const fo = outcome as { status?: number; message?: string; retryable?: boolean };
        assert.equal(fo.status, 502);
        assert.equal(fo.retryable, false);
        assert.match(fo.message ?? "", /summarization budget/i, "the budget variant is reported (got: " + fo.message + ")");
        assert.match(fo.message ?? "", /compressible range\(s\) still visible/i, "reports how many compressible ranges remain");
        assert.ok(h.summaryCalls() >= MAX_SUMMARY_CALLS_PER_PREFLIGHT && h.summaryCalls() <= MAX_SUMMARY_CALLS_PER_PREFLIGHT + 2,
            "the base call cap bounds the walk (got " + h.summaryCalls() + ")");
        assert.equal(h.activeBlocks().length, 0, "no blocks created when nothing could be compressed");
    } finally {
        await h.teardown();
    }
});