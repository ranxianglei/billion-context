import test from "node:test";
import assert from "node:assert/strict";
import { describeUpstreamFailure, formatUpstreamError, resolveProxyDecision } from "../src/upstream-proxy.js";
import { buildProxyFailureResponse, withUpstreamFailure } from "../src/upstream-fail.js";

// #8230: a stale EXPLICIT per-provider proxy (pointed at a stopped loopback
// port) leaves the client-facing 502/503 naming the proxy URL + refused port
// but NOT the config entry that won. This suite pins the diagnostic fix:
// the winning source tier + provider route key ride into the failure message
// and the structured 502 diag, purely additively (byte-identical when absent).

function netError(code: string, message: string): Error {
    const err = new Error(message);
    (err as Error & { code?: string }).code = code;
    return err;
}

const PROVIDER_KEY = "https://api.z.ai";
const PROVIDER_PROXY = "http://127.0.0.1:7890";
const TARGET = "https://api.z.ai/api/v3/chat/completions";

test("resolveProxyDecision: provider route names the winning config key (#8230)", () => {
    const routes = { [PROVIDER_KEY]: { proxy: PROVIDER_PROXY } };
    const d = resolveProxyDecision(routes, undefined, TARGET, { biliPort: 42422, systemProxy: { enabled: false } });
    assert.equal(d.source, "provider");
    assert.equal(d.routeKey, PROVIDER_KEY);
    assert.equal(d.proxy, `${PROVIDER_PROXY}/`);
});

test("resolveProxyDecision: provider-direct also names the route key (#8230)", () => {
    const routes = { [PROVIDER_KEY]: { proxy: "" } };
    const d = resolveProxyDecision(routes, undefined, TARGET, { biliPort: 42422, systemProxy: { enabled: false } });
    assert.equal(d.source, "provider-direct");
    assert.equal(d.routeKey, PROVIDER_KEY);
    assert.equal(d.proxy, undefined);
});

test("resolveProxyDecision: non-provider sources carry no route key (#8230)", () => {
    const d = resolveProxyDecision({}, PROVIDER_PROXY, TARGET, { biliPort: 42422, systemProxy: { enabled: false } });
    assert.equal(d.source, "global");
    assert.equal(d.routeKey, undefined);
});

test("describeUpstreamFailure: names the winning source + route in message and detail (#8230)", () => {
    const err = netError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:7890");
    const parts = describeUpstreamFailure(err, TARGET, PROVIDER_PROXY, undefined, "provider", PROVIDER_KEY);
    assert.match(parts.message, /source=provider/);
    assert.match(parts.message, /route=https:\/\/api\.z\.ai/);
    assert.equal(parts.detail.proxySource, "provider");
    assert.equal(parts.detail.proxyRouteKey, PROVIDER_KEY);
});

test("describeUpstreamFailure: no source args → byte-identical legacy message (#8230 regression guard)", () => {
    const err = netError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:7890");
    const withSource = describeUpstreamFailure(err, TARGET, PROVIDER_PROXY, undefined, "provider", PROVIDER_KEY);
    const legacy = describeUpstreamFailure(err, TARGET, PROVIDER_PROXY);
    assert.ok(!legacy.message.includes("source="), "no source= when the caller passes none");
    assert.ok(!legacy.message.includes("route="), "no route= when the caller passes none");
    assert.equal(legacy.detail.proxySource, undefined);
    assert.equal(legacy.detail.proxyRouteKey, undefined);
    // the source/route fields are purely additive — the rest of the message is unchanged
    assert.equal(withSource.message.replace(/ source=provider route=https:\/\/api\.z\.ai/, ""), legacy.message);
});

test("buildProxyFailureResponse: 502 body carries proxySource + proxyRouteKey in the structured diag (#8230)", () => {
    const err = netError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:7890");
    const parts = describeUpstreamFailure(err, TARGET, PROVIDER_PROXY, undefined, "provider", PROVIDER_KEY);
    const response = buildProxyFailureResponse(parts.message, withUpstreamFailure(new Error(parts.message), parts.detail));
    assert.equal(response.status, 502);
    const body = JSON.parse(response.body) as { detail: string; upstreamFailure?: Record<string, unknown> };
    assert.equal(body.upstreamFailure?.proxySource, "provider");
    assert.equal(body.upstreamFailure?.proxyRouteKey, PROVIDER_KEY);
    assert.match(body.detail, /source=provider/);
    assert.match(body.detail, /route=https:\/\/api\.z\.ai/);
});

test("formatUpstreamError: passes the source through to the message (#8230)", () => {
    const err = netError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:7890");
    const msg = formatUpstreamError(err, TARGET, PROVIDER_PROXY, undefined, "provider", PROVIDER_KEY);
    assert.match(msg, /source=provider/);
    assert.match(msg, /route=https:\/\/api\.z\.ai/);
});
