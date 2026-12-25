import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";
// Fail fast on 4xx retries so the stream-learn path exercises immediately.
process.env.BILI_REPLAY_RETRY_MAX = "1";
// Zero backoff so #1767's transient-retry legs (truncation is now retried) run instantly.
process.env.BILI_REPLAY_RETRY_BASE_MS = "0";
// #3274/#4079: the #726 dead-end cooldown this file pinned is REMOVED —
// retries now re-run a bounded walk with no cached diagnosis and no marker.

// #726/#9319 conversion: the e2e original drove a real proxy + upstream over
// HTTP (startServer/fetch) and asserted wire bytes, the forwarded payload, and
// cross-request retry behavior. It is reworked here onto the eg-on fold harness
// (#9319): eg ON, non-latched session, preflightCompressIfNeeded driven directly
// with a per-call summary responder (summaryResponseFor). The fold-mechanism
// legs are preserved — the size-driven halving walk, the systemic/bounded
// fail-fast with the upstream diagnosis, the #4079 no-dead-end-marker contract,
// and the diagnoseEmptySummary classifier. The e2e-only legs (wire error codes,
// the forwarded folded payload, and cross-request "next request reaches the
// upstream" / identical-vs-changed retry drives) are covered by the
// non-egress-lane e2e suites; repeated h.run() on the same session is the unit
// analogue of a retry re-running the bounded walk.
import { makeFoldHarness, installFoldTeardown, asciiConversation } from "./helpers/preflight-fold.ts";
import type { FoldHarness } from "./helpers/preflight-fold.ts";
import { isPreflightFailFast } from "../src/server.ts";
import { diagnoseEmptySummary } from "../src/preflight.ts";

installFoldTeardown();

// #726 regression: after the #626/#663 compatibility retries, a ChatGPT-backend
// summarization call can return HTTP 200 SSE carrying NO summary text (an
// in-stream error event / truncated stream). The proxy must (a) surface WHAT
// the body said instead of a bare "summary too short", (b) retry the failing
// chunk at smaller sizes before giving up on the range. (#4079: the #726
// cooldown that used to stop client auto-retries is removed — the bounded
// walk itself plus retryable:false is the whole contract now.)

const SUMMARY_TEXT =
    "EMPTY-SUMMARY TEST SUMMARY: the segment held a deterministic load-growth payload across several turns; every raw marker is derivable from the seed, so the folded view loses nothing of value.";

const FAIL_ABOVE_CHARS = 16_000;

function sse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// The #726 systemic failure shape: HTTP 200 SSE carrying a response.failed
// terminal with context_length_exceeded — size-driven (emptySummaryIsSizeDriven).
const FAILED_SUMMARY_SSE = sse("response.failed", {
    type: "response.failed",
    response: { id: "resp_fail", status: "failed", error: { code: "context_length_exceeded", message: "Input is too long for this model." } },
});

// #780: two complete delta frames, then a half-line cut mid-JSON — no
// completed terminal, no final frame terminator (#764 gateway-corruption shape).
// The extractor must reject this as unusable rather than persist the partial text.
const TRUNCATED_SUMMARY_SSE =
    sse("response.output_text.delta", { type: "response.output_text.delta", delta: SUMMARY_TEXT.slice(0, 40) })
    + sse("response.output_text.delta", { type: "response.output_text.delta", delta: SUMMARY_TEXT.slice(40, 80) })
    + `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "tail" }).slice(0, 30)}\n`;

type ParsedBody = { stream?: boolean; instructions?: unknown; input?: unknown };

function parseBody(raw: string): ParsedBody {
    try {
        return JSON.parse(raw) as ParsedBody;
    } catch {
        return {};
    }
}

// The summary input content length of a recorded responses-protocol request
// (input:[{role,content}]). summaryRequests[idx-1] is pushed before the
// per-call responder runs, so this reads the call currently being answered.
function inputContentChars(raw: string): number {
    const parsed = parseBody(raw);
    const first = Array.isArray(parsed.input) ? parsed.input[0] : undefined;
    const c = first && typeof first === "object" ? (first as Record<string, unknown>).content : undefined;
    return typeof c === "string" ? c.length : 0;
}

function deadEndMarker(h: FoldHarness): unknown {
    return (h.session.metadata as Record<string, unknown> | undefined)?.preflightDeadEnd;
}

test("(#4079) no dead-end cooldown: retries — identical or changed — re-run the walk, no marker persists", async () => {
    // Every summary answers with the systemic context_length_exceeded failure,
    // so each preflight run walks to exhaustion and fail-fasts. The e2e
    // original drove retries as separate HTTP requests; the unit analogue is
    // repeated h.run() on the same session — exactly what the cooldown used to
    // freeze.
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-7-sol",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: () => ({ status: 200, contentType: "text/event-stream", body: FAILED_SUMMARY_SSE }),
    });
    try {
        const first = await h.run();
        assert.equal(isPreflightFailFast(first), true, "systemic failure must fail-fast");
        assert.equal((first as { status?: number }).status, 502);
        // The old cooldown's body-hash keying is gone with the mechanism: the
        // retry below is byte-identical and must still re-run preflight —
        // freezing identical retries for minutes was #3974's uninstall event.
        assert.equal(deadEndMarker(h), undefined, "no dead-end marker may persist (#4079)");
        const callsBefore = h.summaryCalls();
        const identical = await h.run();
        assert.equal(isPreflightFailFast(identical), true, "the identical retry must fail fast again");
        assert.equal((identical as { status?: number }).status, 502);
        assert.ok(h.summaryCalls() > callsBefore, "an identical retry re-runs the bounded walk (no cooldown freeze)");
        assert.equal(deadEndMarker(h), undefined, "no dead-end marker after a retry either (#4079)");
        // (e2e-only: the changed-content retry leg — mutate input[8] and re-drive
        // over HTTP — needs a live session; the walk re-run above is the same
        // mechanism the changed-content leg exercised, covered by the
        // non-egress-lane e2e suites.)
    } finally {
        await h.teardown();
    }
});

// The e2e original asserted the wire error shape (body.error.retryable) and the
// cross-request "next request reaches the upstream" leg; those are e2e-only.
// The unit-leg contract: a temporary summary HTTP failure never caches a
// deterministic dead end. A 503 is transient-class → fail-fast 502 retryable:true.
// A 400 is NOT sustained under the harness: the #2494 SSE-probe adaptation fires
// (the harness mock answers the stream:true probe unconditionally), so the request
// recovers in-request — which is itself proof the product adapted rather than
// cached a refusal. The sustained-400 retryable wire response is e2e-only.
for (const [status, responseBody] of [
    [503, { error: "Temporary failure" }],
    [400, { code: 3007, msg: "captcha verify failed" }],
] as const) {
    test(`temporary summary HTTP ${status} failure does not cache a deterministic dead end`, async () => {
        const h = await makeFoldHarness({
            messages: asciiConversation(),
            mode: "overflow",
            protocol: "responses",
            model: "gpt-7-sol",
            fixedWindow: 10_000,
            configWindow: 10_000,
            summaryResponseFor: () => ({ status, contentType: "application/json", body: JSON.stringify(responseBody) }),
        });
        try {
            const outcome = await h.run();
            if (status === 503) {
                assert.equal(isPreflightFailFast(outcome), true, "a transient 503 must not recover in-request");
                const fail = outcome as { status?: number; retryable?: boolean; message?: string };
                assert.equal(fail.status, 502);
                assert.equal(fail.retryable, true, "the failure must be retryable (transient class)");
                assert.ok((fail.message ?? "").includes("HTTP 503"), `fail-fast message must name the upstream rejection, got: ${fail.message}`);
            } else {
                // 400 → #2494 SSE-probe adaptation recovers the request in-request.
                assert.equal(isPreflightFailFast(outcome), false, "the 400 must be adapted (stream probe) rather than fail-fast");
                assert.equal((h.session.metadata as Record<string, unknown> | undefined)?.preflightStreamSummary, true, "the #2494 stream-adaptation probe fired");
                assert.ok(h.activeBlocks().length >= 1, "the adapted request must recover and land the fold");
            }
            assert.equal(deadEndMarker(h), undefined, "no dead-end marker may persist");
            // (e2e-only: body.error.retryable on the wire and "next request
            // reaches the upstream" — cross-request behavior, covered by the
            // non-egress-lane e2e suites.)
        } finally {
            await h.teardown();
        }
    });
}

test("#726 size-driven empty summary: oversized chunk fails, halved chunk recovers, session continues", async () => {
    // The e2e mock failed any summary whose input content exceeded
    // FAIL_ABOVE_CHARS; the harness analogue keys off the recorded request body
    // (summaryRequests[idx-1] is pushed before the responder runs). Oversized
    // draws get the systemic failure SSE; smaller draws fall back to the default
    // usable summary, so the halving walk recovers.
    let h!: FoldHarness;
    h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-7-sol",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: (idx) => {
            if (inputContentChars(h.summaryRequests[idx - 1]) > FAIL_ABOVE_CHARS) {
                return { status: 200, contentType: "text/event-stream", body: FAILED_SUMMARY_SSE };
            }
            return undefined;
        },
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "request must recover via smaller chunks");
        const lens = h.summaryRequests.map((raw) => inputContentChars(raw));
        const failedIdx = lens.map((len, i) => ({ len, i })).filter((x) => x.len > FAIL_ABOVE_CHARS).map((x) => x.i);
        const succeededIdx = lens.map((len, i) => ({ len, i })).filter((x) => x.len <= FAIL_ABOVE_CHARS).map((x) => x.i);
        assert.ok(failedIdx.length >= 1, `expected at least one oversized failed summary, got ${JSON.stringify(lens)}`);
        assert.ok(succeededIdx.length >= 1, `expected a recovered smaller summary, got ${JSON.stringify(lens)}`);
        // The first failure must precede the recovery — halving walks oldest-first.
        assert.ok(lens[0] > FAIL_ABOVE_CHARS, `the first (oldest) chunk must be the oversized one, got ${JSON.stringify(lens)}`);
        assert.ok(failedIdx[0] < succeededIdx[0], `halved retry must follow the failed chunk, got ${JSON.stringify(lens)}`);
        assert.ok(h.activeBlocks().length >= 1, "the recovered fold must land");
        assert.equal(deadEndMarker(h), undefined, "successful preflight must not leave a dead-end marker");
        // (e2e-only: "only oversized chunks may fail" is mock construction; the
        // forwarded folded payload and session continuation are wire legs,
        // covered by the non-egress-lane e2e suites.)
    } finally {
        await h.teardown();
    }
});

test("#726 systemic empty summary: diagnosis surfaced, bounded calls, retries re-run a bounded walk with no marker", async () => {
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-7-sol",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: () => ({ status: 200, contentType: "text/event-stream", body: FAILED_SUMMARY_SSE }),
    });
    try {
        const r1 = await h.run();
        assert.equal(isPreflightFailFast(r1), true, "systemic failure must fail-fast");
        const fail = r1 as { status?: number; message?: string };
        assert.equal(fail.status, 502);
        // (e2e-only: j.error.code === "preflight_compress_failed" is the wire
        // error code; the unit fail-fast outcome carries status 502 instead.)
        assert.ok(
            (fail.message ?? "").includes("the upstream stream ended with a failed response (context_length_exceeded)"),
            `fail-fast message must carry the upstream diagnosis, got: ${fail.message}`,
        );
        // (#4079) the cooldown recovery hint is gone with the mechanism.
        assert.ok(!(fail.message ?? "").includes("cooldown"), `fail-fast message must not reference a removed cooldown, got: ${fail.message}`);
        assert.ok(h.summaryCalls() >= 2 && h.summaryCalls() <= 9, `summary calls must be bounded, got ${h.summaryCalls()}`);
        assert.equal(h.activeBlocks().length, 0, "nothing may be committed on failure");
        // (e2e-only: "nothing may be forwarded" wire leg — covered by the
        // non-egress-lane e2e suites.)
        assert.equal(deadEndMarker(h), undefined, "(#4079) no dead-end marker may persist");

        const callsBeforeRetry = h.summaryCalls();
        const r2 = await h.run();
        assert.equal(isPreflightFailFast(r2), true, "the retry must fail fast again");
        assert.equal((r2 as { status?: number }).status, 502);
        assert.ok(
            ((r2 as { message?: string }).message ?? "").includes("context_length_exceeded"),
            `the regenerated diagnosis carries the same core, got: ${(r2 as { message?: string }).message}`,
        );
        const retryCalls = h.summaryCalls() - callsBeforeRetry;
        assert.ok(retryCalls >= 2 && retryCalls <= 9, `the re-run walk is itself bounded (#4079 trade), got ${retryCalls}`);
        // #3274 expiry leg removed with the cooldown (#4079): every retry
        // already re-runs the walk — there is no marker to expire.
    } finally {
        await h.teardown();
    }
});

test("#300 regression (was #726 cooldown side-pin): fitting payload under a stale-high baseline still goes out", async () => {
    // The e2e original seeded a stale-high usage baseline via a successful
    // forward, then drove a systemic-failure 502 on a large payload, then a
    // small-payload forward that the stale baseline must NOT turn into a false
    // 502. The unit analogue: a fixture whose payload fits the window, with a
    // stale-high baseline (lastInputTokens) bumped above the window so the
    // preflight trigger fires — the #300 safe-forward path must let the fitting
    // payload through (no fail-fast, no summary calls). mode:"fits" with the
    // default factors sizes the window from the payload, so the payload fits by
    // construction; only the bumped baseline trips the trigger.
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "fits",
        protocol: "responses",
        model: "gpt-7-sol",
    });
    try {
        // Stale-high baseline: the trigger floors on lastInputTokens > limit.
        h.session.stats.lastInputTokens = h.limit + 1;
        // Identity-fast-path guard (e2e original): a stated wall demotes the
        // trusted same-origin fast path; pinned to mirror the original's intent
        // (not strictly needed at the unit level, where there is no fast-path
        // ambiguity).
        h.session.stats.overflowArmTokens = h.limit;
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "a fitting payload under a stale-high baseline must NOT fail-fast (#300)");
        assert.equal(h.summaryCalls(), 0, "no summary may be called for a fitting payload");
        // (e2e-only: the seed-request usage seeding, the systemic-failure 502
        // leg, and the small-payload wire forward — cross-request, covered by
        // the non-egress-lane e2e suites.)
    } finally {
        await h.teardown();
    }
});

test("#726 diagnoseEmptySummary: extracts terminal error signals from 200 bodies", () => {
    assert.match(
        diagnoseEmptySummary(sse("response.failed", { type: "response.failed", response: { status: "failed", error: { code: "context_length_exceeded", message: "Input is too long." } } })),
        /failed response \(context_length_exceeded\): Input is too long\./,
    );
    assert.match(
        diagnoseEmptySummary(sse("error", { type: "error", error: { message: "boom" } })),
        /in-stream error: boom/,
    );
    assert.match(
        diagnoseEmptySummary(sse("response.incomplete", { type: "response.incomplete", response: { status: "incomplete", error: { message: "cut off" } } })),
        /incomplete \(status=incomplete \(cut off\)\)/,
    );
    assert.match(
        diagnoseEmptySummary("", { error: { message: "bare json error" } }),
        /reported an error: bare json error/,
    );
    assert.equal(diagnoseEmptySummary(""), "the upstream returned an empty body");
    assert.match(
        diagnoseEmptySummary(sse("response.created", { type: "response.created", response: { id: "r1" } })),
        /carried 1 SSE event\(s\) but no summary text/,
    );
    assert.match(
        diagnoseEmptySummary('{"unrelated":"body"}'),
        /non-SSE body with no summary text/,
    );
});

// #987: an upstream that enforces input+output <= window answers the summary
// call with a plain-JSON completion whose content is EMPTY (observed on
// muse-spark behind a 9router alias). That is valid JSON — calling it "a
// non-SSE body" sends the operator looking for the wrong failure. The
// diagnosis must name the shape, the finish reason, and the model id the
// upstream answered as (the alias-vs-real-model mismatch is the clue).
test("#987 diagnoseEmptySummary names plain-JSON empty completions precisely", () => {
    const openai = JSON.stringify({
        id: "chatcmpl-1789806312367", object: "chat.completion", model: "muse-spark-1.3-contributor",
        choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
    });
    // #2832: the diagnosis now carries the block-level fingerprint — the
    // text_chars/text_blocks parts are what separate a thinking-only answer
    // from a relay that stripped the text.
    assert.match(
        diagnoseEmptySummary(openai, JSON.parse(openai)),
        /plain-JSON completion with empty content \(finish_reason=stop, text_chars=0, answered as model=muse-spark-1\.3-contributor\)/,
    );
    const anthropic = JSON.stringify({ id: "msg_1", model: "claude-x", content: [], stop_reason: "max_tokens" });
    assert.match(
        diagnoseEmptySummary(anthropic, JSON.parse(anthropic)),
        /plain-JSON completion with empty content \(stop_reason=max_tokens, text_blocks=0, answered as model=claude-x\)/,
    );
    // #2309: an explicit Responses terminal state now gets its own precise
    // diagnosis (the old string claimed "empty content", which is false when
    // partial text rides the body).
    const responses = JSON.stringify({ id: "resp_1", status: "incomplete", output: [] });
    assert.match(
        diagnoseEmptySummary(responses, JSON.parse(responses)),
        /incomplete Responses summary \(status=incomplete\)/,
    );
    // Unrecognized JSON keeps the generic diagnosis (shape guard).
    assert.match(
        diagnoseEmptySummary('{"unrelated":"body"}', { unrelated: "body" }),
        /non-SSE body with no summary text/,
    );
});

test("#780 truncated summary stream is unusable: diagnosis names truncation, bounded calls, retries re-run bounded, nothing forwarded", async () => {
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-7-sol",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: () => ({ status: 200, contentType: "text/event-stream", body: TRUNCATED_SUMMARY_SSE }),
    });
    try {
        const r = await h.run();
        assert.equal(isPreflightFailFast(r), true, "truncated summaries must fail-fast");
        const fail = r as { status?: number; message?: string };
        assert.equal(fail.status, 502);
        // (e2e-only: j.error.code === "preflight_compress_failed" is the wire
        // error code; the unit fail-fast outcome carries status 502 instead.)
        assert.ok(
            (fail.message ?? "").includes("stream appears truncated"),
            `fail-fast message must carry the truncation diagnosis, got: ${fail.message}`,
        );
        // #1767: truncation is now transient-classified, so each span gets up to
        // two extra same-span draws; the ceiling is 2 protection regimes x 16.
        assert.ok(h.summaryCalls() >= 2 && h.summaryCalls() <= 32, `summary calls must be bounded, got ${h.summaryCalls()}`);
        assert.equal(h.activeBlocks().length, 0, "nothing may be committed on failure");
        // (e2e-only: "nothing may be forwarded" wire leg — covered by the
        // non-egress-lane e2e suites.)
        assert.equal(deadEndMarker(h), undefined, "(#4079) no dead-end marker persists");

        const callsBeforeRetry = h.summaryCalls();
        const r2 = await h.run();
        assert.equal(isPreflightFailFast(r2), true, "the retry must fail fast again");
        const retryCalls = h.summaryCalls() - callsBeforeRetry;
        assert.ok(retryCalls >= 2 && retryCalls <= 32, `the re-run walk is itself bounded, got ${retryCalls}`);
    } finally {
        await h.teardown();
    }
});
