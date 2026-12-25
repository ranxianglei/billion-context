import assert from "node:assert/strict";
import test from "node:test";

// #1767 empty-summary mechanics (transient content_filter empties are retried
// same-span and recover; systemic empties fail fast 502 carrying the
// content_filter diagnosis with a bounded walk; the transient-vs-size-driven
// classifier) reworked onto the eg-on fold harness (#9319): eg ON, non-latched
// session, preflightCompressIfNeeded driven directly with a per-call summary
// responder. The transient same-span retry is geometry-independent (a
// content_filter empty is retried on the same span regardless of payload
// shape), so the recovery/systemic legs run on the harness text conversation.
// The e2e-only legs (the ~136K single-tool-output geometry that also blocks
// halving, the #4079 cross-request bounded re-run, and the forwarded-wire
// bytes) are covered by the non-egress-lane e2e suites.
import { makeFoldHarness, installFoldTeardown, asciiConversation } from "./helpers/preflight-fold.ts";
import { isPreflightFailFast } from "../src/server.ts";
import { diagnoseEmptySummary, emptySummaryIsSizeDriven } from "../src/preflight.ts";

installFoldTeardown();

// The #1767 incident shape: HTTP 200 plain-JSON completion, empty content,
// finish_reason=content_filter — a TRANSIENT empty (no size signal).
function contentFilterDraw(): { status: number; contentType: string; body: string } {
    return {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
            id: "chatcmpl-cf", object: "chat.completion", model: "deepseek/deepseek-v4.1-flash",
            choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "content_filter" }],
            usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
        }),
    };
}

function sse(event: string, data: unknown): string {
    return "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n";
}

test("#1767 transient content_filter empties: same-span retries recover the turn (non-egress session, eg on)", async () => {
    // The first two summary draws answer with the content_filter shape (each is
    // a transient empty -> same-span retry); the third completes and the fold
    // lands, so the turn recovers with no client retry and no dead-end marker.
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-7-sol",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: (idx) => (idx <= 2 ? contentFilterDraw() : undefined),
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "same-span retries must recover the turn, not fail it");
        assert.ok(h.summaryCalls() >= 3, "the two transient failures must be followed by a successful draw, got " + h.summaryCalls());
        assert.ok(h.activeBlocks().length >= 1, "the recovered fold must land");
        assert.equal((h.session.metadata as Record<string, unknown> | undefined)?.preflightDeadEnd, undefined, "a successful preflight must not leave a dead-end marker (#4079)");
    } finally {
        await h.teardown();
    }
});

test("#1767 systemic content_filter: bounded walk, content_filter diagnosis surfaced, nothing committed (non-egress session, eg on)", async () => {
    // Every summary draw is a transient empty: the bounded walk exhausts
    // without ever folding, so the turn fails fast 502 carrying the diagnosis.
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-7-sol",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: () => contentFilterDraw(),
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), true, "systemic empties must fail-fast");
        const fail = outcome as { status?: number; message?: string };
        assert.equal(fail.status, 502, "systemic failure must fail-fast with 502");
        assert.ok((fail.message ?? "").includes("finish_reason=content_filter"), "fail-fast message must carry the content_filter diagnosis, got: " + fail.message);
        assert.ok(h.summaryCalls() >= 2 && h.summaryCalls() <= 32, "the walk must stay bounded, got " + h.summaryCalls());
        assert.equal(h.activeBlocks().length, 0, "nothing may be committed on failure");
        assert.equal((h.session.metadata as Record<string, unknown> | undefined)?.preflightDeadEnd, undefined, "(#4079) no dead-end marker may persist");
        // (#4079: the cross-request bounded re-run after a 502 is e2e behavior, covered by the non-egress-lane e2e suites.)
    } finally {
        await h.teardown();
    }
});

test("#1767 empty-summary classifier: transient vs size-driven", () => {
    // The incident shape: plain-JSON completion, empty content, content_filter.
    const cf = JSON.stringify({
        id: "chatcmpl-cf", object: "chat.completion", model: "deepseek/deepseek-v4.1-flash",
        choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "content_filter" }],
    });
    const cfDetail = diagnoseEmptySummary(cf, JSON.parse(cf));
    // #2832: the fingerprint gained a text_chars part; content_filter stays
    // TRANSIENT (it is not a normal stop) despite the zero-text body.
    assert.match(cfDetail, /plain-JSON completion with empty content \(finish_reason=content_filter, text_chars=0, answered as model=deepseek\/deepseek-v4\.1-flash\)/);
    assert.equal(emptySummaryIsSizeDriven(cfDetail), false, "content_filter empty completion is transient");
    const len = JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "length" }] });
    assert.equal(emptySummaryIsSizeDriven(diagnoseEmptySummary(len, JSON.parse(len))), true, "finish_reason=length is size-driven");
    const mt = JSON.stringify({ id: "msg_1", model: "claude-x", content: [], stop_reason: "max_tokens" });
    assert.equal(emptySummaryIsSizeDriven(diagnoseEmptySummary(mt, JSON.parse(mt))), true, "stop_reason=max_tokens is size-driven");
    const cl = sse("response.failed", { type: "response.failed", response: { status: "failed", error: { code: "context_length_exceeded", message: "Input is too long." } } });
    assert.equal(emptySummaryIsSizeDriven(diagnoseEmptySummary(cl)), true, "context_length_exceeded is size-driven");
    assert.equal(emptySummaryIsSizeDriven(diagnoseEmptySummary(sse("response.incomplete", { type: "response.incomplete", response: { status: "incomplete", error: { message: "cut off" } } }))), false, "incomplete stream is transient");
    assert.equal(emptySummaryIsSizeDriven(diagnoseEmptySummary(sse("error", { type: "error", error: { message: "boom" } }))), false, "in-stream error is transient");
    assert.equal(emptySummaryIsSizeDriven(diagnoseEmptySummary("")), false, "empty body is transient");
    // #780 truncation shape: complete frames plus a half-line cut mid-JSON.
    const truncated = sse("response.output_text.delta", { type: "response.output_text.delta", delta: "abcd" })
        + sse("response.output_text.delta", { type: "response.output_text.delta", delta: "efgh" })
        + "data: " + JSON.stringify({ type: "response.output_text.delta", delta: "tail" }).slice(0, 30) + "\n";
    assert.equal(emptySummaryIsSizeDriven(diagnoseEmptySummary(truncated)), false, "truncated stream is transient");
});
