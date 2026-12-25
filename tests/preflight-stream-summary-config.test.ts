import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NODE_ENV = "test";
// One attempt per failed summary call so the 524 repro fails fast instead of
// burning the default replay budget against the fake gateway.
process.env.BILI_REPLAY_RETRY_MAX = "1";

import { installFoldTeardown, makeFoldHarness, asciiConversation } from "./helpers/preflight-fold.ts";
import { isPreflightFailFast } from "../src/server.ts";
import { parseCompressSettings } from "../src/config.ts";
import { mergeCompress } from "../src/compress-settings.ts";

// #2133 regression: the compress.streamSummary knob lets an operator force
// summarization over SSE from the first shot — for gateways (e.g. Cloudflare
// in front of the upstream) that drop non-streaming summary requests with a
// 524 before any byte arrives. Merged deepest-wins like every other compress
// field, and strict-boolean validated.
// #2155 note: with the cascade UNSET, a 524/504 on the non-streaming summary
// now arms a first-hit learn (stream retries, flag persists on the session);
// an explicit streamSummary:false is the operator opt-out and keeps the legacy
// non-stream behavior with no learn path.
//
// #9319 rework (egress plane default-on): see tests/helpers/preflight-fold.ts.
// eg ON, non-latched session, preflightCompressIfNeeded driven directly — the
// egress-skip wiring itself is pinned separately by tests/preflight-egress-skip.test.ts.
// The harness mock upstream serves PLAIN JSON only — it has no SSE branch — so
// the wire-level SSE legs (delta frames, forwarded bodies, the HTTP error
// envelope shape, warmup requests, listSessions reads) are NOT expressible at
// unit level and remain e2e-only. Unit-expressible here, and pinned below: the
// cascade resolution (global vs route-level compress.streamSummary), the
// forced-first-shot behavior (zero recorded non-stream round-trips), the
// explicit-OFF fail-fast behind the 524 gateway, and the inert stale flag.

const SUMMARY_TEXT =
    "CONFIG-FORCED STREAMED SUMMARY: the segment held a deterministic load-growth payload across a dozen turns; every raw marker is derivable from the seed and none carries unique state, so the folded view loses nothing of value for continued work.";

// The Cloudflare-shaped 524 the original e2e's gateway upstream answered every
// NON-STREAM summary call with (verbatim body). Under forced-stream modes no
// non-stream call may happen at all; under explicit OFF every call stays
// non-stream and dies here.
const GATEWAY_524 = {
    status: 524,
    contentType: "application/json",
    body: JSON.stringify({ error: { code: 524, message: "origin is timing out" } }),
};

installFoldTeardown();

test("parseCompressSettings validates streamSummary as a strict boolean (#2133)", () => {
    assert.equal(parseCompressSettings({ streamSummary: true })?.streamSummary, true);
    assert.equal(parseCompressSettings({ streamSummary: false })?.streamSummary, false);
    assert.equal(parseCompressSettings({ streamSummary: "yes" }), undefined);
    assert.equal(parseCompressSettings({ streamSummary: 1 }), undefined);
    assert.equal(parseCompressSettings({ nudgeGrowthTokens: 40000, streamSummary: true })?.nudgeGrowthTokens, 40000);
    assert.equal(parseCompressSettings({})?.streamSummary, undefined);
});

test("mergeCompress: streamSummary merges deepest-wins like every other field (#2133)", () => {
    assert.equal(mergeCompress({ streamSummary: true }, undefined, undefined).streamSummary, true);
    assert.equal(mergeCompress(undefined, { streamSummary: true }, undefined).streamSummary, true);
    assert.equal(mergeCompress(undefined, undefined, { streamSummary: true }).streamSummary, true);
    assert.equal(mergeCompress({ streamSummary: true }, undefined, { streamSummary: false }).streamSummary, false);
    assert.equal(mergeCompress({ streamSummary: true }, { streamSummary: false }, undefined).streamSummary, false);
    assert.equal(mergeCompress(undefined, undefined, undefined).streamSummary, undefined);
});

test("#2133 (global config ON): 524 gateway -> SSE forced first-shot, fold applies, nothing learned (unit level of the former e2e)", async () => {
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-6-astra",
        summaryText: SUMMARY_TEXT,
        // The 524 trap: ANY non-stream summary call dies with the gateway
        // timeout. Under the config-forced mode no non-stream call may happen
        // at all — summaryCalls()===0 is the pin (the harness records only
        // non-stream requests; the stream attempts themselves are invisible to
        // it, so the landed fold is the observable proof they happened). The
        // trap doubles as the regression net: if the forcing ever regresses,
        // a recorded non-stream call 524s and the assertions fail loudly.
        summaryResponseFor: () => GATEWAY_524,
    });
    h.opts.compress.streamSummary = true;
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "forced-stream preflight must succeed behind the 524 gateway");
        assert.equal(h.summaryCalls(), 0, "zero non-stream round-trips — every summary call went straight to stream");
        assert.ok(h.activeBlocks().length >= 1, "the fold must apply");
        assert.ok(
            h.activeBlocks().every((b) => String(b.summary ?? "").includes("CONFIG-FORCED STREAMED SUMMARY")),
            "blocks hold the streamed summary",
        );
        // Nothing had to be learned — the session flag is the ERROR-DRIVEN
        // marker and stays unset under the config-forced mode (the e2e
        // additionally asserted the forwarded body carries SUMMARY_TEXT;
        // e2e-only).
        assert.equal(h.session.metadata.preflightStreamSummary, undefined, "no error-driven learning under the config-forced mode");
    } finally {
        await h.teardown();
    }
});

test("#2133/#2155 (explicit OFF): 524 gateway -> legacy non-stream retries, no learn, fail-fast 502 (unit level of the former e2e)", async () => {
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-6-astra",
        summaryResponseFor: () => GATEWAY_524,
    });
    // #2155 flipped the UNSET default to first-hit SSE learn on 524/504; an
    // explicit cascade FALSE is the operator's "never stream summaries"
    // opt-out and must keep the legacy behavior: no learn path arms, every
    // attempt stays non-stream, preflight fails fast. (The e2e additionally
    // asserted the HTTP error envelope — body.error.code ===
    // "preflight_compress_failed" — and that nothing was forwarded; the
    // envelope code is written by the HTTP layer and the no-forward is
    // implied by the fail-fast verdict pinned here.)
    h.opts.compress.streamSummary = false;
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), true, "explicit OFF must still fail fast behind the 524 gateway");
        const fail = outcome as { status?: number; message?: string; retryable?: boolean };
        assert.equal(fail.status, 502, "the 524 gateway timeout must surface as a 502 fail-fast");
        assert.equal(fail.retryable, true, "the gateway timeout is retryable for the client");
        assert.ok((fail.message ?? "").includes("HTTP 524"), "the fail-fast detail must name the gateway timeout, got: " + fail.message);
        assert.ok(h.summaryCalls() >= 1, "a summary call must have been made");
        for (const raw of h.summaryRequests) {
            assert.notEqual((JSON.parse(raw) as { stream?: boolean }).stream, true, "explicit OFF keeps every summary attempt non-stream (no learn path arms)");
        }
        assert.equal(h.activeBlocks().length, 0, "nothing may be committed on failure");
        assert.equal(h.session.metadata.preflightStreamSummary, undefined, "the explicit OFF disarms the #2155 524 first-hit learn path");
    } finally {
        await h.teardown();
    }
});

test("#2133 (per-provider scope): the route-level compress.streamSummary overrides the global cascade (unit level of the former e2e)", async () => {
    // The original e2e ran TWO routes behind one proxy and asserted only the
    // route carrying the knob streamed. At unit level each route is one
    // harness; the pin is the cascade resolution itself: the deepest level
    // (route) wins over the global compress block in BOTH directions.
    // Route A: global ON, route-level explicit OFF -> the route wins -> legacy
    // non-stream-first -> 524 -> fail-fast.
    const hA = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-6-astra",
        summaryText: SUMMARY_TEXT,
        summaryResponseFor: () => GATEWAY_524,
    });
    hA.opts.compress.streamSummary = true;
    hA.opts.routes[hA.route.rewrittenUrl] = { compress: { streamSummary: false } };
    // Route B: global OFF, route-level ON -> the route wins -> forced stream
    // -> zero non-stream round-trips, fold applies, nothing learned.
    const hB = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-6-astra",
        summaryText: SUMMARY_TEXT,
        summaryResponseFor: () => GATEWAY_524,
    });
    hB.opts.compress.streamSummary = false;
    hB.opts.routes[hB.route.rewrittenUrl] = { compress: { streamSummary: true } };
    try {
        const outcomeA = await hA.run();
        assert.equal(isPreflightFailFast(outcomeA), true, "route A carries the provider-level OFF and must keep the legacy non-stream-first behavior behind the 524 gateway");
        assert.equal((outcomeA as { status?: number }).status, 502);
        assert.ok(hA.summaryCalls() >= 1, "route A made non-stream summary attempts");
        for (const raw of hA.summaryRequests) {
            assert.notEqual((JSON.parse(raw) as { stream?: boolean }).stream, true, "route A summaries must stay non-stream");
        }
        assert.equal(hA.activeBlocks().length, 0, "route A forwarded nothing (its preflight failed)");

        const outcomeB = await hB.run();
        assert.equal(isPreflightFailFast(outcomeB), false, "route B carries the provider-level ON knob and must fold cleanly");
        assert.equal(hB.summaryCalls(), 0, "route B's summaries must all be stream (zero recorded non-stream round-trips)");
        assert.ok(hB.activeBlocks().length >= 1, "route B's fold must apply");
        assert.ok(
            hB.activeBlocks().every((b) => String(b.summary ?? "").includes("CONFIG-FORCED STREAMED SUMMARY")),
            "route B blocks hold the streamed summary",
        );
    } finally {
        await hA.teardown();
        await hB.teardown();
    }
});

test("#2155/#2133 (stale learned flag): explicit OFF ignores a flag learned under the unset default (unit level of the former e2e)", async () => {
    // The disclosed opt-out contract's third clause: an ALREADY-learned
    // metadata.preflightStreamSummary (acquired under the #2155 first-hit
    // default while the cascade was unset) must be INERT once the operator
    // sets an explicit streamSummary:false. The original e2e seeded the flag
    // after a warmup request (with overflowArmTokens set so the identity fast
    // path demotes); at unit level preflightCompressIfNeeded is driven
    // directly, so the flag is seeded on the harness session and the
    // warmup/identity-fast-path legs are e2e-only.
    const h = await makeFoldHarness({
        messages: asciiConversation(),
        mode: "overflow",
        protocol: "responses",
        model: "gpt-6-astra",
        summaryResponseFor: () => GATEWAY_524,
    });
    h.opts.compress.streamSummary = false;
    h.session.metadata.preflightStreamSummary = true;
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), true, "explicit OFF must ignore the stale flag and fail fast");
        assert.equal((outcome as { status?: number }).status, 502);
        assert.ok(h.summaryCalls() >= 1, "a summary call must have been made");
        for (const raw of h.summaryRequests) {
            assert.notEqual((JSON.parse(raw) as { stream?: boolean }).stream, true, "explicit OFF keeps every attempt non-stream even with a learned flag");
        }
        assert.equal(h.activeBlocks().length, 0, "the over-window payload was never folded (its preflight failed)");
        assert.equal(h.session.metadata.preflightStreamSummary, true, "the opt-out leaves the stale flag set but inert");
    } finally {
        await h.teardown();
    }
});
