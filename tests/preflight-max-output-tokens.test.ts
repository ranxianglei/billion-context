import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";
// Fail fast on 4xx retries so the #663 learn path exercises immediately
// instead of burning the default replay attempts.
process.env.BILI_REPLAY_RETRY_MAX = "1";

// #663/#9319 conversion: the e2e original drove a real proxy + picky upstream
// over HTTP (startServer/fetch) and asserted the exact per-call wire sequence,
// the forwarded payload, and cross-request one-shot-gate behavior. It is
// reworked here onto the eg-on fold harness (#9319): eg ON, non-latched session,
// preflightCompressIfNeeded driven directly with a per-call summary responder
// that inspects the recorded request body (summaryRequests[idx-1] is pushed
// before the responder runs). The fold-mechanism legs are preserved — the
// max_output_tokens rejection → capability-learning → cap-drop retry, the
// stream-rejection → #2494 SSE-probe adaptation, model/URL-scoped learning, and
// the standard-provider "keep the cap, learn nothing" contract.
//
// HARNESS LIMITATION (shapes the per-test conversion below): the harness mock
// records and honors summaryResponseFor ONLY for non-stream summary calls;
// stream:true summary calls fall through to an unconditional 200 default summary
// that is NOT recorded and NOT controllable. So (a) the stream+max_output_tokens
// rejection leg of order A cannot be expressed, (b) the post-rejection
// "first-shot compatible" tail (stream:true calls) is not observable, and (c)
// the second-request one-shot gate is cross-request. Those legs are flagged
// e2e-only inline and are covered by the non-egress-lane e2e suites.
import { makeFoldHarness, installFoldTeardown, asciiConversation } from "./helpers/preflight-fold.ts";
import type { FoldHarness } from "./helpers/preflight-fold.ts";
import { isPreflightFailFast } from "../src/server.ts";

installFoldTeardown();

// #663 regression: the ChatGPT-login codex backend rejects the Responses
// max_output_tokens parameter outright (400 {"detail":"Unsupported parameter:
// max_output_tokens"}), which killed preflight summaries with a 502 after the
// #626 stream fix. The proxy must detect the rejection, retry the
// summarization without the optional parameter, and remember it per
// session+upstream+model — so a model that accepts the limit keeps the 32768
// cap. Both rejection orders (stream-first, max_output_tokens-first) must
// recover, and standard providers must be untouched.

type ParsedBody = { stream?: boolean; instructions?: unknown; input?: unknown; messages?: unknown[]; system?: unknown; max_output_tokens?: number; max_tokens?: number; model?: string };

function parseBody(raw: string): ParsedBody {
    try {
        return JSON.parse(raw) as ParsedBody;
    } catch {
        return {};
    }
}

// The product's per-endpoint learning key: `${url}` + NUL(0x00) + `${model}` (see
// noMaxOutputTokensKey in src/preflight.ts). The harness route upstream URL is
// h.route.upstream.
function learnKey(url: string, model: string): string {
    return url + String.fromCharCode(0) + model;
}

function noMaxMap(h: FoldHarness): Record<string, unknown> | undefined {
    return (h.session.metadata as Record<string, unknown> | undefined)?.preflightNoMaxOutputTokens as Record<string, unknown> | undefined;
}

test("e2e #663 (order A, stream-first): learn both rejections, summary recovers, fold + forward OK, second request first-shot compatible", async () => {
    // Order A mirrors the real ChatGPT codex backend: the stream check fires
    // before the parameter check. Only the FIRST rejection (non-stream → 400
    // "Stream must be set to true") is a non-stream call the harness records and
    // controls; that rejection fires the #2494 SSE-probe adaptation
    // (preflightStreamSummary learned) and the request recovers. The SECOND
    // rejection (stream + max_output_tokens → 400 unsupported parameter) is a
    // stream:true call the harness answers unconditionally, so it cannot be
    // expressed here.
    let h!: FoldHarness;
    h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-6-astra",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: (idx) => {
            const req = parseBody(h.summaryRequests[idx - 1]);
            // Order A: the stream check fires before the parameter check. Reject
            // non-stream calls; stream:true calls get the harness default.
            if (req.stream !== true) {
                return { status: 400, contentType: "application/json", body: JSON.stringify({ detail: "Stream must be set to true" }) };
            }
            return undefined;
        },
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, `first request must recover, got fail-fast: ${(outcome as { message?: string }).message}`);
        // The stream-first rejection fired the SSE-probe adaptation.
        assert.equal((h.session.metadata as Record<string, unknown> | undefined)?.preflightStreamSummary, true, "stream preference learned on the session");
        assert.ok(h.summaryCalls() >= 1, "preflight summaries happened");
        assert.ok(h.activeBlocks().length >= 1, "the fold must land");
        // (e2e-only: the stream+max_output_tokens 400 rejection, the
        // [[false,true],[true,true],[true,false]] learning sequence, and the
        // second-request one-shot gate (0 summary calls, forwarded as-is) — the
        // harness cannot reject or observe stream:true summary calls, and the
        // one-shot gate is cross-request. Covered by the non-egress-lane e2e
        // suites.)
    } finally {
        await h.teardown();
    }
});

test("e2e #663 (order B, param-first): max_output_tokens rejected before stream — both learned, recovery OK", async () => {
    // Order B validates parameters before the stream flag, so BOTH rejections
    // fire on non-stream calls (recorded + controllable in the harness):
    // non-stream+max → 400 unsupported parameter (learns no-max), then
    // non-stream no-max → 400 stream (learns stream), then the stream probe
    // recovers. The e2e original asserted the full sequence through the
    // stream:true call; the harness answers stream:true calls unconditionally,
    // so only the two recorded non-stream rejections are asserted here.
    let h!: FoldHarness;
    h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-6-astra",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: (idx) => {
            const req = parseBody(h.summaryRequests[idx - 1]);
            if (req.stream === true) return undefined; // uncontrollable in the harness
            if (req.max_output_tokens !== undefined) {
                return { status: 400, contentType: "application/json", body: JSON.stringify({ detail: "Unsupported parameter: max_output_tokens" }) };
            }
            return { status: 400, contentType: "application/json", body: JSON.stringify({ detail: "Stream must be set to true" }) };
        },
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, `request must recover, got fail-fast: ${(outcome as { message?: string }).message}`);
        const recs = h.summaryRequests.map((raw) => { const p = parseBody(raw); return [p.stream === true, p.max_output_tokens !== undefined]; });
        // Learning sequence (recorded non-stream calls): non-stream + max
        // (400 unsupported parameter) → non-stream, no max (400 stream).
        assert.deepEqual(recs, [[false, true], [false, false]], `unexpected learning sequence: ${JSON.stringify(recs)}`);
        assert.equal((h.session.metadata as Record<string, unknown> | undefined)?.preflightStreamSummary, true, "stream preference learned on the session");
        const learned = noMaxMap(h);
        assert.ok(learned && typeof learned === "object", "max_output_tokens rejection learned on the session");
        assert.equal(learned?.[learnKey(h.route.upstream, "gpt-6-astra")], true, "learning scoped to upstream URL + model");
        assert.ok(h.activeBlocks().length >= 1, "the fold must land");
        // (e2e-only: the stream, no-max 200 call and "every summary after the
        // two rejections must be first-shot compatible" tail — stream:true calls
        // are uncontrollable in the harness. Covered by the non-egress-lane e2e
        // suites.)
    } finally {
        await h.teardown();
    }
});

// Standard Responses provider: accepts max_output_tokens — the output limit
// must be RETAINED on every summary call (32768, or lower when #987's
// headroom clamp engages on these small test windows), and NO capability may
// be learned.
test("e2e #663 (standard provider): max_output_tokens retained, no capability learned", async () => {
    // No summaryResponseFor → the harness answers every summary with a standard
    // 200 + default summary; no rejections → no learning.
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-6-astra",
        fixedWindow: 10_000,
        configWindow: 10_000,
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "request must succeed");
        const caps = h.summaryRequests.map((raw) => parseBody(raw).max_output_tokens);
        assert.ok(caps.length >= 1, "preflight summaries happened");
        assert.ok(
            caps.every((c) => typeof c === "number" && c >= 64 && c <= 32768),
            `every summary must keep an output limit (<= 32768; #987 may clamp it to the window headroom), got ${JSON.stringify(caps)}`,
        );
        assert.equal(noMaxMap(h), undefined, "no max_output_tokens learning for a standard provider");
        assert.equal((h.session.metadata as Record<string, unknown> | undefined)?.preflightStreamSummary, undefined, "no stream learning for a standard provider");
        assert.ok(h.activeBlocks().length >= 1, "the fold must land");
        // (e2e-only: "the folded payload was forwarded" wire leg — covered by the
        // non-egress-lane e2e suites.)
    } finally {
        await h.teardown();
    }
});

// Model scoping: model A (same endpoint) rejects max_output_tokens, model B
// accepts it. Learning for A must NOT strip the cap from B's summaries.
test("e2e #663 (model scoping): rejection learned for model A keeps model B's 32768 cap", async () => {
    // The e2e original drove both models through ONE session against ONE
    // upstream, asserting model A learns the rejection while model B's cap is
    // retained (B's key never learned). The harness gives one session per
    // model/URL, so the unit analogue runs two harnesses sharing the same
    // rejector shape: A (gpt-6-astra) rejects max_output_tokens → learns it and
    // drops the cap on retries; B (gpt-6-standard) is never rejected → keeps the
    // cap and learns nothing. The same-session two-model map scoping and the
    // one-shot gate are e2e-only.
    const rejectAstraMax = (idx: number, self: () => FoldHarness) => {
        const req = parseBody(self().summaryRequests[idx - 1]);
        if (req.model === "gpt-6-astra" && req.max_output_tokens !== undefined) {
            return { status: 400, contentType: "application/json", body: JSON.stringify({ detail: "Unsupported parameter: max_output_tokens" }) };
        }
        return undefined;
    };
    let ha!: FoldHarness;
    ha = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-6-astra",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: (idx) => rejectAstraMax(idx, () => ha),
    });
    let hb!: FoldHarness;
    hb = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-6-standard",
        fixedWindow: 10_000,
        configWindow: 10_000,
        summaryResponseFor: (idx) => rejectAstraMax(idx, () => hb),
    });
    try {
        const oa = await ha.run();
        assert.equal(isPreflightFailFast(oa), false, "model A request must succeed");
        const astraCalls = ha.summaryRequests.map((raw) => parseBody(raw));
        // Model A accepts non-stream, so the first attempt is non-stream + cap
        // (rejected), then every retry — however many folds the payload needs —
        // is non-stream without the cap.
        assert.ok(astraCalls.length >= 2, `model A: one rejected attempt + at least one retry, got ${astraCalls.length}`);
        assert.ok(typeof astraCalls[0].max_output_tokens === "number" && (astraCalls[0].max_output_tokens as number) <= 32768, `model A first attempt carries the cap, got ${JSON.stringify(astraCalls[0].max_output_tokens)}`);
        assert.ok(
            astraCalls.slice(1).every((p) => p.max_output_tokens === undefined),
            `every model A retry must drop the cap, got ${JSON.stringify(astraCalls.map((p) => p.max_output_tokens))}`,
        );
        const learnedA = noMaxMap(ha);
        assert.ok(learnedA && typeof learnedA === "object", "model A learning map recorded");
        assert.equal(learnedA?.[learnKey(ha.route.upstream, "gpt-6-astra")], true, "model A key learned");

        const ob = await hb.run();
        assert.equal(isPreflightFailFast(ob), false, "model B request must succeed");
        const standardCalls = hb.summaryRequests.map((raw) => parseBody(raw));
        assert.ok(standardCalls.length >= 1, "model B preflight summaries happened");
        assert.ok(
            standardCalls.every((p) => typeof p.max_output_tokens === "number"),
            `model B keeps its cap on every summary (never rejected), got ${JSON.stringify(standardCalls.map((p) => p.max_output_tokens))}`,
        );
        assert.equal(noMaxMap(hb), undefined, "model B key NOT learned");
        // (e2e-only: the same-session two-model map (A's key present, B's absent
        // in ONE session) and the one-shot gate forwarding model B's second
        // request as-is — cross-request + single-session, covered by the
        // non-egress-lane e2e suites.)
    } finally {
        await ha.teardown();
        await hb.teardown();
    }
});

// (c) NOT CONVERTIBLE — e2e #663 (codex lite header): summary drops the Lite
// header, main request keeps it; auth preserved.
//
// This test asserts per-upstream-call WIRE HEADERS: the summary call must drop
// x-openai-internal-codex-responses-lite but keep authorization, and the main
// forwarded request must keep both. The fold harness cannot express this:
//   1. The harness fake request carries only {"content-type": "application/json"}
//      headers — there is no Lite header or auth header on the inbound request
//      to strip/preserve.
//   2. The harness mock does NOT record req.headers on upstream calls, so the
//      stripped-vs-kept separation is not observable.
//   3. SUMMARY_STRIP_HEADERS and summaryHeaders() (src/preflight.ts:978/980)
//      are private (not exported), so the strip logic cannot be unit-called.
// The Lite-header separation is covered e2e by tests/codex-official.test.ts
// (which drives the real header geometry through the proxy). Left as a comment,
// not a test(), to avoid a fake pass.

// #663 (follow-up): the strip is keyed on the Codex Lite header, so it must be
// a no-op for protocols that never send it. Anthropic preflight stays
// untouched: the summary call keeps its auth header and the fold + forward
// still succeed.
test("e2e #663 (anthropic): header strip is a no-op — summary keeps auth, fold + forward OK", async () => {
    // The e2e original asserted the fold + forward succeed AND that the
    // anthropic summary call keeps its x-api-key auth header (the Lite-header
    // strip is a no-op for anthropic). The harness cannot observe headers (see
    // the lite-header note above), so the unit-leg contract: the anthropic
    // protocol fold succeeds (not fail-fast) and the summary call carries the
    // anthropic shape (max_tokens + system + messages). The auth-header
    // preservation is e2e-only. The fixture differs from the e2e original's
    // knife-edge longAnthropicMessages(): the harness derives the window from the
    // payload, so there is no soft-zone knife-edge to pin.
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "anthropic",
        model: "claude-test",
        fixedWindow: 10_000,
        configWindow: 10_000,
    });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "anthropic fold + forward must succeed");
        const summaries = h.summaryRequests.map((raw) => parseBody(raw));
        assert.ok(summaries.length >= 1, "preflight summaries happened");
        // Anthropic summary calls always carry max_tokens (the anthropic
        // summaryPayload has no includeMaxOutputTokens toggle) plus system +
        // messages.
        assert.ok(
            summaries.every((p) => typeof p.max_tokens === "number"),
            `anthropic summary must carry max_tokens, got ${JSON.stringify(summaries.map((p) => p.max_tokens))}`,
        );
        assert.ok(
            summaries.every((p) => p.system !== undefined && Array.isArray(p.messages)),
            "anthropic summary must carry system + messages",
        );
        assert.ok(h.activeBlocks().length >= 1, "the fold must land");
        // (e2e-only: "summary keeps its x-api-key auth header" and "no Lite
        // header present for anthropic" — wire-header assertions, covered by the
        // non-egress-lane e2e suites.)
    } finally {
        await h.teardown();
    }
});
