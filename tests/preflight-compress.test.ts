import assert from "node:assert/strict";
import { test } from "node:test";
import { installFoldTeardown, makeFoldHarness, asciiConversation, cjkConversation, DEFAULT_SUMMARY_TEXT } from "./helpers/preflight-fold.ts";

// #247 (rationale, unchanged): a mid-session model switch to a smaller-window
// model must not leave the session stuck. The trigger and the fit check run on
// the REAL post-fold payload size (max of the session's lastInputTokens and the
// current payload estimate), so preflight fires both for a stable session whose
// measured context exceeds the new window AND for a fresh session whose
// lastInputTokens is 0 but whose raw history overflows. Without it the payload
// overflows at forward time and the reactive nudge can never fire (the request
// itself is rejected before the model sees it). The proxy must proactively
// compress the oldest compressible ranges BEFORE forwarding (dedicated
// summarization calls sized to fit the smaller window), then rebuild and
// forward a payload that fits.
//
// #9319 rework (egress plane default-on): see tests/helpers/preflight-fold.ts.
// eg ON, non-latched session, preflightCompressIfNeeded driven directly. The
// egress-skip wiring is pinned separately by tests/preflight-egress-skip.test.ts.

installFoldTeardown();

test("model switch to a smaller window → preflight compresses before forward (non-egress session, eg on)", async () => {
    const h = await makeFoldHarness({ messages: asciiConversation(), mode: "overflow" });
    try {
        await h.run();
        assert.ok(h.logs.some((l) => l.includes("preflight compressing before forward")), JSON.stringify(h.logs));
        assert.ok(h.summaryCalls() >= 1, "preflight made summarization call(s) (got " + h.summaryCalls() + ")");
        assert.ok(h.activeBlocks().length >= 1, "preflight created block(s) (got " + h.activeBlocks().length + ")");
        assert.ok(h.activeBlocks().every((b) => String(b.summary ?? "").includes("PREFLIGHT SUMMARY")), "blocks hold the upstream summary");
    } finally {
        await h.teardown();
    }
});

test("no preflight when the context fits the (small) model window (non-egress session, eg on)", async () => {
    const h = await makeFoldHarness({ messages: asciiConversation(), mode: "fits" });
    try {
        await h.run();
        assert.equal(h.summaryCalls(), 0, "no summarization calls when the context fits");
        assert.equal(h.activeBlocks().length, 0, "no blocks created");
    } finally {
        await h.teardown();
    }
});

test("fresh session (lastInputTokens=0) whose raw history overflows the window → preflight compresses (non-egress session, eg on)", async () => {
    const h = await makeFoldHarness({ messages: asciiConversation(), mode: "overflow-fresh" });
    try {
        await h.run();
        assert.ok(h.logs.some((l) => l.includes("preflight compressing before forward")), JSON.stringify(h.logs));
        assert.ok(h.summaryCalls() >= 1, "preflight made summarization call(s) (got " + h.summaryCalls() + ")");
        assert.ok(h.activeBlocks().length >= 1, "preflight created block(s) (got " + h.activeBlocks().length + ")");
    } finally {
        await h.teardown();
    }
});

test("CJK stable session → preflight compresses (CJK-aware token accounting, non-egress session, eg on)", async () => {
    const h = await makeFoldHarness({ messages: cjkConversation(), mode: "overflow" });
    try {
        await h.run();
        assert.ok(h.logs.some((l) => l.includes("preflight compressing before forward")), JSON.stringify(h.logs));
        assert.ok(h.summaryCalls() >= 1, "preflight made summarization call(s) (got " + h.summaryCalls() + ")");
        assert.ok(h.activeBlocks().length >= 1, "preflight created block(s) (got " + h.activeBlocks().length + ")");
    } finally {
        await h.teardown();
    }
});