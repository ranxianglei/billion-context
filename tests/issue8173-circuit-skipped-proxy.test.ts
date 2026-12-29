// #8173: Windows + Clash fake-ip — with upstreamProxyMode unset, bili goes direct
// by design (#346/#357) and blackholes every request to the fake-ip address
// (198.18.0.0/15, only routable through the proxy). After three strikes the
// host's circuit opens and STAYS open — the half-open probe reuses the same
// broken direct lane — and the actionable "which proxy was skipped" hint (#2809)
// only reached clients in the pre-circuit window: the circuit-open fail-fast
// hint, the block reason and the /__bili/upstreams hint all lost it. These tests
// pin the fix: the circuit records the REDACTED skipped proxy, every circuit-open
// surface carries the suffix, a via-proxy failure clears it (the hint would lie),
// and the per-kind hint text is byte-identical to the pre-extraction form.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
    UPSTREAM_FAIL_HINTS,
    hintWithSkippedProxy,
    isFailFastUpstreamKind,
    skippedProxySuffix,
    type SkippedProxyInfo,
} from "../src/upstream-fail.ts";
import {
    _resetUpstreamAlertsForTest,
    _resetUpstreamCircuitsForTest,
    _setCircuitCooldownForTest,
    getOpenUpstreamCircuits,
    getUpstreamHealthReport,
    recordUpstreamAlert,
    recordUpstreamCircuitFailure,
    upstreamCircuitBlockReason,
    upstreamCircuitSkippedProxy,
} from "../src/upstream-alerts.ts";

// syscall "connect" is what makes classifyUpstreamFailure read the ETIMEDOUT as a
// CONNECT-phase timeout (connect-timeout, alertable) rather than a body-phase
// upstream-timeout — the exact shape the fake-ip blackhole produces.
function timeoutErr(): Error {
    return Object.assign(new Error("connect ETIMEDOUT 198.18.2.74:443"), { code: "ETIMEDOUT", syscall: "connect" });
}

const TARGET = "https://api.deepseek.com/chat/completions";
const SKIPPED: SkippedProxyInfo = { proxy: "http://user:pass@127.0.0.1:7897/", source: "windows-system" };
const REDACTED = "http://***:***@127.0.0.1:7897";
const SUFFIX = `; available proxy ${REDACTED} (windows-system) was skipped because upstreamProxyMode is unset (direct is the default by design, #346/#357) — follow it with "upstreamProxyMode": "auto" or BILI_UPSTREAM_PROXY_MODE=auto, or give this provider a "proxy" lane`;

test("#8173: skippedProxySuffix pins the #2809 wording byte-for-byte", () => {
    assert.equal(skippedProxySuffix(undefined), "");
    assert.equal(skippedProxySuffix(SKIPPED), SUFFIX);
    // The per-kind hint is base + suffix — the extraction into a shared helper
    // must not have moved a single character of user-visible text.
    assert.equal(hintWithSkippedProxy("connect-timeout", SKIPPED), `${UPSTREAM_FAIL_HINTS["connect-timeout"]}${SUFFIX}`);
    // Only fail-fast kinds qualify: a post-connect failure may have run on a
    // working path, where "skipped proxy" would mislead.
    assert.equal(isFailFastUpstreamKind("connect-timeout"), true);
    assert.equal(hintWithSkippedProxy("upstream-timeout", SKIPPED), UPSTREAM_FAIL_HINTS["upstream-timeout"]);
    assert.equal(hintWithSkippedProxy("connect-timeout", undefined), UPSTREAM_FAIL_HINTS["connect-timeout"]);
});

test("#8173: the circuit records the redacted skipped proxy and the block reason carries the suffix while open", () => {
    _resetUpstreamCircuitsForTest();
    _resetUpstreamAlertsForTest();
    _setCircuitCooldownForTest(60_000);
    for (let i = 0; i < 3; i++) recordUpstreamCircuitFailure(TARGET, timeoutErr(), false, "kind=connect-timeout", SKIPPED);
    assert.equal(getOpenUpstreamCircuits().length, 1, "circuit open after 3 consecutive pre-response failures");
    assert.equal(upstreamCircuitSkippedProxy(TARGET)?.proxy, REDACTED, "accessor returns the REDACTED proxy, never the raw URL");
    assert.equal(upstreamCircuitSkippedProxy(TARGET)?.source, "windows-system");
    // The block reason is the ONLY text that reaches the client while the circuit
    // is open — the actionable hint must ride along with it.
    const reason = upstreamCircuitBlockReason(TARGET);
    assert.ok(reason, "blocked while the cooldown has not elapsed");
    assert.ok(reason!.endsWith(SUFFIX), "the fail-fast reason names the skipped proxy");
    assert.equal(reason!.split(SUFFIX).length - 1, 1, "the suffix appears exactly once");
    _resetUpstreamCircuitsForTest();
    _resetUpstreamAlertsForTest();
});

test("#8173: a via-proxy failure clears the recorded skipped proxy (the hint would lie)", () => {
    _resetUpstreamCircuitsForTest();
    _resetUpstreamAlertsForTest();
    for (let i = 0; i < 3; i++) recordUpstreamCircuitFailure(TARGET, timeoutErr(), false, "kind=connect-timeout", SKIPPED);
    assert.ok(upstreamCircuitSkippedProxy(TARGET), "recorded while open under default-direct");
    // The mode moved off default-direct (the user set auto): the probe now goes
    // via the proxy, so "direct was the default" is no longer true.
    recordUpstreamCircuitFailure(TARGET, timeoutErr(), true, "kind=connect-timeout");
    assert.equal(upstreamCircuitSkippedProxy(TARGET), undefined, "cleared — direct is no longer the lane");
    const reason = upstreamCircuitBlockReason(TARGET);
    assert.ok(reason, "still blocked (the probe failed)");
    assert.ok(!reason!.includes("was skipped because upstreamProxyMode is unset"), "no stale skipped-proxy claim");
    _resetUpstreamCircuitsForTest();
    _resetUpstreamAlertsForTest();
});

test("#8173: direct failures WITHOUT a detected proxy keep the legacy shape", () => {
    _resetUpstreamCircuitsForTest();
    _resetUpstreamAlertsForTest();
    for (let i = 0; i < 3; i++) recordUpstreamCircuitFailure(TARGET, timeoutErr(), false, "kind=connect-timeout");
    assert.equal(upstreamCircuitSkippedProxy(TARGET), undefined, "nothing recorded");
    const reason = upstreamCircuitBlockReason(TARGET);
    assert.ok(reason, "blocked");
    assert.ok(!reason!.includes("was skipped because"), "no suffix — the legacy tail is byte-identical");
    _resetUpstreamCircuitsForTest();
    _resetUpstreamAlertsForTest();
});

test("#8173: /__bili/upstreams hint carries the suffix exactly once while the circuit is open (fresh alert, no double-append)", () => {
    _resetUpstreamCircuitsForTest();
    _resetUpstreamAlertsForTest();
    recordUpstreamAlert(TARGET, timeoutErr(), false, SKIPPED);
    for (let i = 0; i < 3; i++) recordUpstreamCircuitFailure(TARGET, timeoutErr(), false, "kind=connect-timeout", SKIPPED);
    const rows = getUpstreamHealthReport().upstreams;
    assert.equal(rows.length, 1);
    assert.ok(rows[0].circuit, "circuit open");
    assert.ok(rows[0].hint, "hint present");
    assert.ok(rows[0].hint!.endsWith(SUFFIX), "the report hint names the skipped proxy");
    assert.equal(rows[0].hint!.split(SUFFIX).length - 1, 1, "the alert hint already carried it — never double-appended");
    _resetUpstreamCircuitsForTest();
    _resetUpstreamAlertsForTest();
});

test("#8173: /__bili/upstreams hint still carries the suffix after the alert rows are gone (circuit detail only)", () => {
    _resetUpstreamCircuitsForTest();
    _resetUpstreamAlertsForTest();
    for (let i = 0; i < 3; i++) recordUpstreamCircuitFailure(TARGET, timeoutErr(), false, "kind=connect-timeout", SKIPPED);
    const rows = getUpstreamHealthReport().upstreams;
    assert.equal(rows.length, 1, "the circuit row stands on its own");
    assert.ok(rows[0].circuit, "circuit open");
    assert.ok(rows[0].hint, "hint present");
    assert.ok(rows[0].hint!.endsWith(SUFFIX), "circuit detail + suffix survives without any alert row");
    assert.equal(rows[0].hint!.split(SUFFIX).length - 1, 1);
    _resetUpstreamCircuitsForTest();
    _resetUpstreamAlertsForTest();
});
