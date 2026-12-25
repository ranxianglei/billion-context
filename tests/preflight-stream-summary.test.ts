import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NODE_ENV = "test";
// Fail fast on 4xx retries so the #626 learn path exercises immediately
// instead of burning the default replay attempts.
process.env.BILI_REPLAY_RETRY_MAX = "1";

import { installFoldTeardown, makeFoldHarness, asciiConversation } from "./helpers/preflight-fold.ts";
import { isPreflightFailFast } from "../src/server.ts";
import { extractSummaryFromSse } from "../src/preflight.ts";

// #626 regression: upstreams that REQUIRE stream:true (the ChatGPT-login codex
// backend answers every non-streaming summary with 400 {"detail":"Stream must
// be set to true"}) must not kill preflight compression. The proxy detects the
// rejection, retries the summarization as SSE, and remembers the preference on
// the session so later preflights stream first-shot.
//
// #9319 rework (egress plane default-on): see tests/helpers/preflight-fold.ts.
// eg ON, non-latched session, preflightCompressIfNeeded driven directly — the
// egress-skip wiring itself is pinned separately by tests/preflight-egress-skip.test.ts.
// The harness mock upstream serves PLAIN JSON only — it has no SSE branch — so
// the wire-level SSE legs (delta accumulation over text/event-stream, the
// forwarded SSE frame, second-request wire geometry) are NOT expressible at
// unit level and remain e2e-only. Unit-expressible here, and pinned below:
// the learn-and-retry MECHANISM (a 400 on the non-streaming summary arms the
// sticky session flag and the fold lands on the retried attempt) and the
// completed-only EXTRACTION as a pure function of extractSummaryFromSse.

const SUMMARY_TEXT =
    "STREAMED SUMMARY: the segment held a deterministic load-growth payload across a dozen turns; every raw marker is derivable from the seed and none carries unique state, so the folded view loses nothing of value for continued work.";

// The #626 stream-only rejection bodies, verbatim from the original e2e upstreams.
const STREAM_REQUIRED_400_RESPONSES = {
    status: 400,
    contentType: "application/json",
    body: JSON.stringify({ detail: "Stream must be set to true" }),
};
const STREAM_REQUIRED_400_ANTHROPIC = {
    status: 400,
    contentType: "application/json",
    body: JSON.stringify({ error: { type: "invalid_request_error", message: "Stream must be set to true." } }),
};

function sse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

installFoldTeardown();

test("#626 (Responses): stream-only upstream 400s the non-stream summary -> sticky learn flag, stream-retry fold (unit level of the former e2e)", async () => {
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-6-astra",
        summaryText: SUMMARY_TEXT,
        // idx 1 = the first non-stream summary attempt: the #626 400. After the
        // learn, every later summary call goes straight to stream, which the
        // harness mock answers with plain JSON and does NOT record — the landed
        // fold is the observable proof the stream retry happened. (The e2e
        // additionally pinned the delta-SSE wire frames and the forwarded
        // second response; e2e-only.)
        summaryResponseFor: (idx) => (idx === 1 ? STREAM_REQUIRED_400_RESPONSES : undefined),
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "the stream retry must recover the turn");

        // The learning sequence starts with a rejected NON-STREAM summary call.
        assert.ok(h.summaryCalls() >= 1, "the non-stream summary attempt must have been made (and 400'd)");
        const rejected = JSON.parse(h.summaryRequests[0]) as { stream?: boolean; instructions?: unknown; input?: unknown };
        assert.notEqual(rejected.stream, true, "the 400'd attempt must be the non-streaming one");
        assert.equal(typeof rejected.instructions, "string", "the 400'd call must be the summary call");
        assert.ok(Array.isArray(rejected.input), "the summary call carries the segment as input");

        // The fold applied via the retried (stream) attempt: the summary
        // replaced the oldest range.
        assert.ok(h.activeBlocks().length >= 1, "the stream-retried summary must land as a fold");
        assert.ok(h.activeBlocks().every((b) => String(b.summary ?? "").includes("STREAMED SUMMARY")), "blocks hold the retried summary");

        // Learned: the session metadata carries the sticky flag (the same slot
        // the original e2e read back through listSessions). The flag is what
        // makes every later preflight stream first-shot — no more 400
        // round-trips (the second-request wire geometry is e2e-only).
        assert.equal(h.session.metadata.preflightStreamSummary, true, "stream preference learned on the session");
        assert.ok(
            h.logs.some((l) => l.includes("requires stream for summaries") || l.includes("learned for this session")),
            "the learn must be logged: " + JSON.stringify(h.logs),
        );
    } finally {
        await h.teardown();
    }
});

test("#626 (Responses, completed-only SSE): summary extracted from response.completed payload (pure extraction unit of the former e2e)", () => {
    // The original e2e drove a stream-only upstream whose summary SSE carried
    // NO delta events — the full text lived only in the response.completed
    // payload. The wire path is e2e-only (the harness mock has no SSE branch
    // and serves JSON for stream calls); the extraction MECHANISM is a pure
    // function and is pinned here with the original event bytes. (The e2e
    // additionally asserted the 200 forward and the SSE frame on the wire;
    // e2e-only.)
    const sseText = sse("response.completed", {
        type: "response.completed",
        response: {
            id: "resp_sum",
            status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: SUMMARY_TEXT }] }],
            usage: { input_tokens: 100, output_tokens: 5 },
        },
    });
    assert.equal(extractSummaryFromSse("responses", sseText), SUMMARY_TEXT);
});

test("#626 (Anthropic): stream-only upstream 400s the non-stream summary -> sticky learn flag, stream-retry fold (unit level of the former e2e)", async () => {
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "anthropic",
        model: "claude-test",
        summaryText: SUMMARY_TEXT,
        summaryResponseFor: (idx) => (idx === 1 ? STREAM_REQUIRED_400_ANTHROPIC : undefined),
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "the stream retry must recover the turn");
        assert.ok(h.summaryCalls() >= 1, "the non-stream summary attempt must have been made (and 400'd)");
        const rejected = JSON.parse(h.summaryRequests[0]) as { stream?: boolean; messages?: unknown[] };
        assert.notEqual(rejected.stream, true, "the 400'd attempt must be the non-streaming one");
        assert.ok(Array.isArray(rejected.messages) && rejected.messages.length === 1, "the 400'd call must be the summary call");
        assert.ok(h.activeBlocks().length >= 1, "the stream-retried summary must land as a fold");
        assert.ok(h.activeBlocks().every((b) => String(b.summary ?? "").includes("STREAMED SUMMARY")), "blocks hold the retried summary");
        assert.equal(h.session.metadata.preflightStreamSummary, true, "stream preference learned on the session");
        assert.ok(
            h.logs.some((l) => l.includes("requires stream for summaries") || l.includes("learned for this session")),
            "the learn must be logged: " + JSON.stringify(h.logs),
        );
    } finally {
        await h.teardown();
    }
});
