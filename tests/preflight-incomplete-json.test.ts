import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";

// #2309 regression: a Responses-compatible gateway answered the preflight
// summary call with HTTP 200 application/json declaring
// status="incomplete" / incomplete_details.reason="max_output_tokens" while
// still carrying partial final text. The SSE path already rejects those
// terminals (#780/#784); the JSON path had no terminal check, so any partial
// past MIN_SUMMARY_CHARS (50) sailed through requestSummary into a
// compression block and the forwarded history.
//
// #9319 rework: the rejection/recovery/terminal-diagnosis MECHANISM is driven
// at the preflight level on a non-latched session under eg ON (egress-off is
// being deprecated and a plain e2e request always latches under eg-on). The
// pure extractor/diagnosis unit tests below are unchanged. The e2e-only legs
// (plugin-lane routing, the #4079 cross-request retry cooldown, and the
// forwarded-wire byte geometry) are covered by the non-egress-lane e2e suites;
// preflight folding itself is lane-agnostic and cross-request-free.

import { makeFoldHarness, installFoldTeardown, asciiConversation } from "./helpers/preflight-fold.ts";
import { isPreflightFailFast } from "../src/server.ts";
import { diagnoseEmptySummary, emptySummaryIsSizeDriven, extractSummaryText } from "../src/preflight.ts";

installFoldTeardown();

const PARTIAL = "PARTIAL SUMMARY: completed the first change; the unresolved requirements and remaining work are";
const FULL = "FULL SUMMARY: every change in the segment is complete; the previously unresolved requirements were resolved and no remaining work is left.";

assert.equal(PARTIAL.length, 95, "repro partial must stay above MIN_SUMMARY_CHARS (50)");
assert.ok(FULL.length >= 50, "recovery summary must clear MIN_SUMMARY_CHARS");

function incompleteJsonBody(reason?: string): Record<string, unknown> {
    return {
        id: "resp_inc",
        status: "incomplete",
        ...(reason ? { incomplete_details: { reason } } : {}),
        output: [{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: PARTIAL }] }],
    };
}

function completedJsonBody(): Record<string, unknown> {
    return {
        id: "resp_ok",
        status: "completed",
        output: [{ type: "message", id: "msg_2", role: "assistant", content: [{ type: "output_text", text: FULL }] }],
        usage: { input_tokens: 100, output_tokens: 10 },
    };
}

function jsonDraw(body: Record<string, unknown>): { status: number; contentType: string; body: string } {
    return { status: 200, contentType: "application/json", body: JSON.stringify(body) };
}

test("#2309 extractor rejects explicit Responses terminal states on the JSON path", () => {
    const withOutput = (status: string, extra: Record<string, unknown> = {}) => ({
        id: "resp_1", status, ...extra,
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: PARTIAL }] }],
    });
    // Explicit bad terminals reject whatever text rides the body — both the
    // output[] walk and the flat output_text shortcut.
    assert.equal(extractSummaryText("responses", withOutput("incomplete", { incomplete_details: { reason: "max_output_tokens" } })), "");
    assert.equal(extractSummaryText("responses", { id: "resp_1", status: "incomplete", output_text: PARTIAL }), "");
    assert.equal(extractSummaryText("responses", withOutput("failed", { error: { code: "boom", message: "nope" } })), "");
    // Completed and status-omitted bodies keep extracting unchanged.
    assert.equal(extractSummaryText("responses", withOutput("completed")), PARTIAL);
    assert.equal(extractSummaryText("responses", { id: "resp_1", output: withOutput("x").output }), PARTIAL);
    // Other protocols are untouched by the Responses terminal check.
    assert.equal(extractSummaryText("openai", { choices: [{ message: { content: PARTIAL } }] }), PARTIAL);
    assert.equal(extractSummaryText("anthropic", { content: [{ type: "text", text: PARTIAL }] }), PARTIAL);
});

test("#2309 diagnosis names the JSON terminal precisely and routes the size signal", () => {
    const inc = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] };
    assert.equal(
        diagnoseEmptySummary(JSON.stringify(inc), inc),
        "the upstream returned an incomplete Responses summary (status=incomplete, reason=max_output_tokens)",
    );
    assert.equal(
        diagnoseEmptySummary(JSON.stringify({ status: "incomplete", output: [] }), { status: "incomplete", output: [] }),
        "the upstream returned an incomplete Responses summary (status=incomplete)",
    );
    const failed = { status: "failed", error: { code: "boom", message: "nope" }, output: [] };
    assert.equal(
        diagnoseEmptySummary(JSON.stringify(failed), failed),
        "the upstream returned a failed Responses summary (status=failed, boom, nope)",
    );
    // Shape guard: a body with a bad status but no recognizable Responses
    // output shape keeps the generic routing (not claimed by this diagnosis).
    assert.match(
        diagnoseEmptySummary('{"status":"incomplete"}', { status: "incomplete" }),
        /non-SSE body with no summary text/,
    );
    // Classifier: max_output_tokens truncation is size-driven (halving is the
    // recovery); other reasons are blips worth a bounded same-span re-draw.
    assert.equal(emptySummaryIsSizeDriven("the upstream returned an incomplete Responses summary (status=incomplete, reason=max_output_tokens)"), true);
    assert.equal(emptySummaryIsSizeDriven("the upstream returned an incomplete Responses summary (status=incomplete, reason=content_filter)"), false);
    assert.equal(emptySummaryIsSizeDriven("the upstream returned an incomplete Responses summary (status=incomplete)"), false);
});

test("#2309 incomplete JSON summary is rejected, recovery replaces it, partial never lands (non-egress session, eg on)", async () => {
    // First summary answer is the truncated JSON; every later one completes.
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-7-sol",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: (idx) => (idx === 1 ? jsonDraw(incompleteJsonBody("max_output_tokens")) : jsonDraw(completedJsonBody())),
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "the turn must recover after the rejected incomplete summary");
        assert.ok(h.summaryCalls() >= 2, "expected the rejected draw plus at least one recovery draw, got " + h.summaryCalls());
        const blocks = h.activeBlocks();
        assert.ok(blocks.length >= 1, "the recovered fold must land");
        const landed = blocks.map((b) => b.summary).join("\n");
        assert.ok(landed.includes(FULL), "the recovered complete summary reached the folded history");
        assert.ok(!landed.includes(PARTIAL), "the rejected partial text must NOT land in any block");
    } finally {
        await h.teardown();
    }
});

test("#2309 transient incomplete (no size reason) re-draws the SAME span before recovery (non-egress session, eg on)", async () => {
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-7-sol",
        fixedWindow: 10_000,
        configWindow: 10_000,
        // No reason -> transient class: the same span is re-drawn, not halved.
        summaryResponseFor: (idx) => (idx === 1 ? jsonDraw(incompleteJsonBody()) : jsonDraw(completedJsonBody())),
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "the turn must recover via the same-span re-draw");
        assert.ok(h.summaryCalls() >= 2, "expected the rejected draw plus a re-draw, got " + h.summaryCalls());
        // The transient re-draw covers the same span (no halving): the segment
        // text length of the first two summary requests must match.
        const spanChars = h.summaryRequests.map((raw) => {
            try {
                const p = JSON.parse(raw) as { input?: { content?: string }[] };
                const c = p.input?.[0]?.content;
                return typeof c === "string" ? c.length : -1;
            } catch {
                return -1;
            }
        });
        assert.equal(spanChars[0], spanChars[1], "the transient re-draw must cover the same span (no halving), got " + JSON.stringify(spanChars));
        const landed = h.activeBlocks().map((b) => b.summary).join("\n");
        assert.ok(landed.includes(FULL) && !landed.includes(PARTIAL), "only the recovered summary may land");
    } finally {
        await h.teardown();
    }
});

test("#2309 persistent incomplete JSON fails fast with the diagnosis (non-egress session, eg on)", async () => {
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-7-sol",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: () => jsonDraw(incompleteJsonBody("max_output_tokens")),
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), true, "systemic incomplete summaries must fail-fast");
        const fail = outcome as { status?: number; message?: string };
        assert.equal(fail.status, 502, "systemic incomplete summaries must fail-fast with 502");
        assert.ok(
            (fail.message ?? "").includes("incomplete Responses summary (status=incomplete, reason=max_output_tokens)"),
            "fail-fast message must carry the terminal diagnosis, got: " + fail.message,
        );
        assert.equal(h.activeBlocks().length, 0, "nothing may be committed on failure");
        // (#4079: the cross-request retry cooldown re-run is e2e behavior, covered
        // by the non-egress-lane e2e suites; a single bounded walk is asserted here.)
    } finally {
        await h.teardown();
    }
});
