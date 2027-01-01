import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";
// Zero the replay backoff so retry-budget assertions run instantly; the attempt
// COUNT (not the delay) is what those tests pin.
process.env.BILI_REPLAY_RETRY_BASE_MS = "0";

import type { CoreMessage } from "acp-kernel";
import { isPreflightFailFast } from "../src/server.ts";
import { BILLING_ATTRIBUTION_PREFIX, extractBillingAttributionBlock, isCredentialShapeRejection } from "../src/preflight.ts";
import { installFoldTeardown, makeFoldHarness } from "./helpers/preflight-fold.ts";

// #2189: under subscription-OAuth Anthropic credentials the upstream answers
// every call whose system lacks Claude Code's billing-attribution block with
// 429 rate_limit_error "Error" — a credential-shape rejection wearing a
// rate-limit costume. The preflight summary side-path sent bili's own prompt
// string as the WHOLE system, so every summary call got 429, the over-window
// payload could never be folded, and the session fail-fast looped at 503
// forever. Fix: carry the client's billing-attribution block (verbatim,
// cache_control dropped) as system[0] of every anthropic summary call with the
// summary prompt at system[1]; and treat the bare-"Error" 429 signature as a
// deterministic rejection (one attempt, retryable=false) instead of burning the
// 3-attempt replay budget each round.
//
// #9437: the four end-to-end cases below were migrated to the shared
// preflight-fold harness. Under egress-plane ON a plain e2e request latches the
// session and the preflight fold gate is skipped by design (#9103), so the
// summary side-path is no longer observable through the wire. The harness drives
// preflightCompressIfNeeded directly on a NON-LATCHED session and inspects the
// summary requests it dispatches — which is exactly what these tests pin (the
// shape of the summary system block and the 429 retry classification). #2189's
// fix only touched the summary side-path; the main lane is byte pass-through for
// the inbound body, so the client billing block rides the forward unchanged. The
// old e2e assertion that pinned that main-lane carry had no non-latching harness
// equivalent (the harness never forwards) and is deliberately not re-pinned here.

const SUMMARY_TEXT =
    "PREFLIGHT SUMMARY: the segment covered a multi-step debugging session. " +
    "Key decisions: chose the preflight approach because the payload must stay coherent. " +
    "Files touched: src/a.ts:10, src/b.ts:20. Outcome: fixed.";

const BILLING_TEXT = BILLING_ATTRIBUTION_PREFIX + " cc_version=2.1.289.6d2; cc_entrypoint=cli; cch=00000;";

const SHAPE_429_BODY = JSON.stringify({
    type: "error",
    error: { type: "rate_limit_error", message: "Error" },
    request_id: "req_2189_shape",
});
const GENUINE_429_BODY = JSON.stringify({
    type: "error",
    error: { type: "rate_limit_error", message: "Rate limit reached on requests. Please slow down." },
    request_id: "req_2189_genuine",
});

function ccSystem(): Array<{ type: string; text: string; cache_control?: { type: string } }> {
    return [
        { type: "text", text: BILLING_TEXT, cache_control: { type: "ephemeral" } },
        { type: "text", text: "You are Claude Code, an interactive CLI tool." },
    ];
}

test("#2189 extractBillingAttributionBlock finds the client attribution block", () => {
    const out = extractBillingAttributionBlock(ccSystem());
    assert.deepEqual(out, { type: "text", text: BILLING_TEXT });
    // Mid-array placement survives too — scan, not index-0-only.
    const mid = extractBillingAttributionBlock([
        { type: "text", text: "You are Claude Code." },
        { type: "text", text: BILLING_TEXT, cache_control: { type: "ephemeral" } },
    ]);
    assert.deepEqual(mid, { type: "text", text: BILLING_TEXT });
    // Leading whitespace tolerated; the returned text is verbatim.
    const ws = extractBillingAttributionBlock([{ type: "text", text: "  " + BILLING_TEXT }]);
    assert.deepEqual(ws, { type: "text", text: "  " + BILLING_TEXT });
    assert.equal(extractBillingAttributionBlock("plain string system"), undefined);
    assert.equal(extractBillingAttributionBlock(undefined), undefined);
    assert.equal(extractBillingAttributionBlock([]), undefined);
    assert.equal(extractBillingAttributionBlock([{ type: "text", text: "no attribution here" }]), undefined);
    assert.equal(extractBillingAttributionBlock([{ type: "text", text: "X-Anthropic-Billing-Header: wrong case" }]), undefined);
    assert.equal(extractBillingAttributionBlock([{ type: "image", text: BILLING_TEXT }]), undefined);
});

test("#2189 isCredentialShapeRejection matches only the bare-Error 429 signature", () => {
    assert.equal(isCredentialShapeRejection(429, SHAPE_429_BODY), true);
    assert.equal(isCredentialShapeRejection(429, GENUINE_429_BODY), false, "descriptive limit wording must not trip it");
    assert.equal(isCredentialShapeRejection(500, SHAPE_429_BODY), false);
    assert.equal(isCredentialShapeRejection(429, "not json"), false);
    assert.equal(isCredentialShapeRejection(429, JSON.stringify({ error: { message: "Error" } })), false);
    assert.equal(isCredentialShapeRejection(429, JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Error" } })), false);
    assert.equal(isCredentialShapeRejection(429, JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Error!" } })), false);
});

installFoldTeardown();

let MID = 0;
function nid(): string { return "m" + MID++; }

// The over-window conversation: 12 turns of ~4.5k chars each (~13.6k tokens)
// against the 12k claude-small window, so preflight must fold to fit.
function bigConversation(): CoreMessage[] {
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < 12; i++) {
        const role = i % 2 === 0 ? "user" : "assistant";
        const filler = "MARKER_" + i + "_content_".repeat(500);
        msgs.push({ id: nid(), role, contentType: "text", text: "Message " + i + " of the long conversation. " + filler });
    }
    return msgs;
}

interface BillingHarnessOptions {
    billingBlock?: { type: "text"; text: string };
    summaryResponseFor?: (idx: number) => { status?: number; contentType?: string; body?: string } | undefined;
}

async function billingHarness(options: BillingHarnessOptions) {
    MID = 0;
    return makeFoldHarness({
        messages: bigConversation(),
        mode: "overflow",
        protocol: "anthropic",
        model: "claude-small",
        summaryText: SUMMARY_TEXT,
        fixedWindow: 12_000,
        configWindow: 12_000,
        ...(options.billingBlock ? { preparedExtra: { anthropicBillingBlock: options.billingBlock } } : {}),
        ...(options.summaryResponseFor ? { summaryResponseFor: options.summaryResponseFor } : {}),
    });
}

test("#2189 anthropic summary carries the client billing-attribution block at system[0]", async () => {
    const h = await billingHarness({ billingBlock: { type: "text", text: BILLING_TEXT } });
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "preflight must succeed once the summary call carries the attribution block");
        assert.ok(h.summaryCalls() >= 1, "expected summarization call(s), got " + h.summaryCalls());
        for (const raw of h.summaryRequests) {
            const parsed = JSON.parse(raw) as { system?: unknown };
            assert.ok(Array.isArray(parsed.system), "summary system must be a block array when the client sent one");
            const arr = parsed.system as Array<Record<string, unknown>>;
            assert.equal(arr.length, 2, "attribution block + summary prompt, nothing else");
            assert.deepEqual(arr[0], { type: "text", text: BILLING_TEXT }, "system[0] is the client block verbatim");
            assert.equal(Object.keys(arr[0] as object).sort().join(","), "text,type", "cache_control and any other keys are dropped");
            assert.match(String(arr[1]?.text), /compress/i, "system[1] is the bili summary prompt");
        }
    } finally {
        await h.teardown();
    }
});

test("#2189 legacy string system keeps the byte-identical summary shape", async () => {
    const h = await billingHarness({});
    try {
        const outcome = await h.run();
        assert.equal(isPreflightFailFast(outcome), false, "preflight must still fire");
        assert.ok(h.summaryCalls() >= 1, "preflight must still fire");
        for (const raw of h.summaryRequests) {
            const parsed = JSON.parse(raw) as { system?: unknown };
            assert.equal(typeof parsed.system, "string", "string systems keep the legacy string shape");
            assert.match(parsed.system as string, /compress/i);
        }
    } finally {
        await h.teardown();
    }
});

test("#2189 bare-Error 429 fails fast after ONE attempt, retryable=false, retries re-run bounded", async () => {
    const h = await billingHarness({
        billingBlock: { type: "text", text: BILLING_TEXT },
        summaryResponseFor: () => ({ status: 429, body: SHAPE_429_BODY }),
    });
    try {
        const outcome = await h.run();
        assert.ok(isPreflightFailFast(outcome), "shape rejection must fail fast");
        assert.equal(outcome.status, 503);
        assert.equal(outcome.retryable, false, "shape rejection is deterministic — do not advertise retryability");
        assert.ok(outcome.message.includes("credential-shape"), "detail must name the suspected cause, got: " + outcome.message);
        assert.equal(h.summaryCalls(), 1, "must not burn the 3-attempt replay budget, got " + h.summaryCalls());
        assert.ok(h.logs.some((l) => l.includes("suspected credential-shape rejection")), "named warn log present");
        assert.equal(h.session.metadata?.preflightDeadEnd, undefined, "(#4079) no dead-end marker is written anymore");

        // The identical re-run spends exactly one summary probe again (#4079
        // trade) instead of re-burning the 3-attempt replay budget.
        const before = h.summaryCalls();
        const retry = await h.run();
        assert.ok(isPreflightFailFast(retry), "the re-run fails the same deterministic way");
        assert.equal(retry.retryable, false);
        assert.ok(retry.message.includes("credential-shape"), "detail still names the cause, got: " + retry.message);
        assert.equal(h.summaryCalls() - before, 1, "the re-run walk spends exactly one summary probe (#4079 trade), got " + (h.summaryCalls() - before));
    } finally {
        await h.teardown();
    }
});

test("#2189 a genuine rate limit keeps the legacy 3-attempt replay and retryable=true", async () => {
    const h = await billingHarness({
        billingBlock: { type: "text", text: BILLING_TEXT },
        summaryResponseFor: () => ({ status: 429, body: GENUINE_429_BODY }),
    });
    try {
        const outcome = await h.run();
        assert.ok(isPreflightFailFast(outcome), "genuine limit exhausts the replay budget and fails fast");
        assert.equal(outcome.status, 503);
        assert.equal(outcome.retryable, true, "genuine limits stay retryable");
        assert.ok(outcome.message.includes("rate-limited by the upstream (HTTP 429)"), "legacy detail wording kept, got: " + outcome.message);
        assert.equal(h.summaryCalls(), 3, "full replay budget burned (legacy behavior), got " + h.summaryCalls());
        assert.ok(h.logs.some((l) => l.includes("[preflight] summary attempt 2 got HTTP 429")), "retry log present");
        assert.equal(h.session.metadata?.preflightDeadEnd, undefined, "genuine limit writes no dead-end marker (#4079)");
    } finally {
        await h.teardown();
    }
});
