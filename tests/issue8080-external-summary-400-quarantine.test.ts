import assert from "node:assert/strict";
import { test } from "node:test";
import { externalSummaryFailureAdvice } from "../src/external-summary.ts";
import { _clearQuarantineForTest, isQuarantined, quarantineKeyFor, recordQuarantine } from "../src/external-summary-quarantine.ts";
import { ConfiguredSummaryPlan } from "../src/external-summary-runtime.ts";
import { setLogCapture } from "../src/logger.ts";

const REJECTION_400 = "External summary upstream rejected the request with HTTP 400";

test("#8080: a non-retryable 4xx is named as a config problem, not a budget problem", () => {
    // t0 timed out AND t1 got a deterministic 400 — the 400 must win over the
    // budget advice (the old code checked the timeout branch first and buried
    // the config error under "raise the budget").
    const mixed = externalSummaryFailureAdvice({ status: "finished", results: [{ status: "failed", reason: "exhausted", attempts: [{ targetIndex: 0, outcome: "timeout", detail: "target-timeout 75000ms (elapsed 75001ms)" }, { targetIndex: 1, outcome: "error", detail: REJECTION_400 }] }] });
    assert.match(mixed, /target t1/);
    assert.match(mixed, /non-retryable HTTP 400/);
    assert.match(mixed, /configuration problem/);
    assert.equal(mixed.includes("budget.totalTimeoutMs"), false);
});

test("#8080: a 4xx in a later range than the first failing one is still surfaced", () => {
    const later = externalSummaryFailureAdvice({ status: "finished", results: [
        { status: "failed", reason: "exhausted", attempts: [{ targetIndex: 0, outcome: "timeout" }] },
        { status: "failed", reason: "exhausted", attempts: [{ targetIndex: 1, outcome: "error", detail: REJECTION_400 }] },
    ] });
    assert.match(later, /target t1/);
    assert.match(later, /configuration problem/);
});

test("#8080: a 429 (transient rate-limit) is NOT a config problem — falls through to the budget advice", () => {
    const rateLimit = externalSummaryFailureAdvice({ status: "finished", results: [{ status: "failed", reason: "exhausted", attempts: [{ targetIndex: 0, outcome: "timeout" }, { targetIndex: 1, outcome: "error", detail: "External summary upstream rejected the request with HTTP 429" }] }] });
    assert.equal(rateLimit.includes("configuration problem"), false);
    assert.match(rateLimit, /budget/);
});

test("#8080: a 5xx (transient) is NOT a config problem — falls through to the budget advice", () => {
    const serverError = externalSummaryFailureAdvice({ status: "finished", results: [{ status: "failed", reason: "exhausted", attempts: [{ targetIndex: 0, outcome: "timeout" }, { targetIndex: 1, outcome: "error", detail: "External summary upstream rejected the request with HTTP 503" }] }] });
    assert.equal(serverError.includes("configuration problem"), false);
    assert.match(serverError, /budget/);
});

test("#8080: a non-rejection error + timeout keeps the budget advice (existing behavior preserved)", () => {
    const budget = externalSummaryFailureAdvice({ status: "finished", results: [{ status: "failed", reason: "exhausted", attempts: [{ targetIndex: 0, outcome: "timeout" }, { targetIndex: 1, outcome: "error", detail: "External summary response is empty" }] }] });
    assert.match(budget, /budget/);
    assert.equal(budget.includes("configuration problem"), false);
});

test("#8080: quarantineKeyFor normalizes the URL so raw config and resolved plan key identically", () => {
    // Both call sites (the runtime's target.url and the HTTP layer's plan.url)
    // key through new URL().href, so the same endpoint written with its default
    // port or without it produces the same quarantine key.
    const a = quarantineKeyFor("hy4-flash-free", "http://relay:80/v1/chat/completions");
    const b = quarantineKeyFor("hy4-flash-free", "http://relay/v1/chat/completions");
    assert.equal(a, b);
    assert.notEqual(quarantineKeyFor("other-model", "http://relay/v1/chat/completions"), a);
    assert.notEqual(quarantineKeyFor("hy4-flash-free", "http://other/v1/chat/completions"), a);
    // A non-parseable URL falls back to the raw string (still a stable key).
    assert.equal(quarantineKeyFor("m", "not-a-url"), "m@not-a-url");
});

test("#8080: recordQuarantine parks a target; isQuarantined is true within the cooldown, false at the boundary", () => {
    _clearQuarantineForTest();
    const realNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    try {
        const key = quarantineKeyFor("hy4-flash-free", "http://relay:3425/v1/chat/completions");
        assert.equal(isQuarantined(key), false);
        recordQuarantine(key, "hy4-flash-free", "HTTP 400");
        assert.equal(isQuarantined(key), true);
        fakeNow += 10 * 60_000 - 1;
        assert.equal(isQuarantined(key), true);
        fakeNow += 1;
        assert.equal(isQuarantined(key), false);
    } finally {
        Date.now = realNow;
        _clearQuarantineForTest();
    }
});

test("#8080: recordQuarantine logs once per episode — a re-record within the cooldown does not re-log", () => {
    _clearQuarantineForTest();
    const lines: string[] = [];
    setLogCapture((_level, msg) => { lines.push(msg); });
    const realNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    try {
        const key = quarantineKeyFor("hy4-flash-free", "http://relay:3425/v1/chat/completions");
        recordQuarantine(key, "hy4-flash-free", "HTTP 400");
        assert.equal(lines.length, 1);
        assert.match(lines[0], /quarantined for 10 min/);
        fakeNow += 60_000;
        recordQuarantine(key, "hy4-flash-free", "HTTP 400");
        assert.equal(lines.length, 1);
        fakeNow += 10 * 60_000;
        recordQuarantine(key, "hy4-flash-free", "HTTP 400");
        assert.equal(lines.length, 2);
    } finally {
        Date.now = realNow;
        setLogCapture(null);
        _clearQuarantineForTest();
    }
});

test("#8080: a quarantined target is skipped — its candidate throws a bare error, no HTTP dispatch", async () => {
    _clearQuarantineForTest();
    try {
        const url = "http://127.0.0.1:3425/v1/chat/completions";
        const model = "hy4-flash-free";
        recordQuarantine(quarantineKeyFor(model, url), model, "HTTP 400");
        const plan = new ConfiguredSummaryPlan({
            enabled: true,
            targets: [{ name: "dead", protocol: "responses", url, model, apiKey: "test-key" }],
        });
        const batch = await plan.summarize([{ content: "x", instructions: "y", reference: "z" }]);
        assert.equal(batch.results.length, 1);
        assert.equal(batch.results[0].attempts.length, 1);
        assert.equal(batch.results[0].attempts[0].outcome, "error");
        assert.equal(batch.results[0].attempts[0].detail, undefined);
    } finally {
        _clearQuarantineForTest();
    }
});
