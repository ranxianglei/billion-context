import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import {
    autoSelectFamilyAttemptTimeoutMs,
    _directDispatcherForTest,
    _resetFetchUtilForTest,
} from "../src/fetch-util.ts";
import { _resetUpstreamProxyForTest, proxyDispatcher } from "../src/upstream-proxy.ts";

// The undici Agent/ProxyAgent keep their options behind private module symbols
// (Symbol(options) / Symbol(proxy tls settings)); this finds the Happy Eyeballs
// per-attempt budget wherever it is stored so the wiring is asserted directly.
function attemptTimeoutOf(agent: object): number | undefined {
    for (const sym of Object.getOwnPropertySymbols(agent)) {
        const v = (agent as unknown as Record<symbol, unknown>)[sym];
        if (!v || typeof v !== "object") continue;
        const rec = v as Record<string, unknown>;
        if (typeof rec.autoSelectFamilyAttemptTimeout === "number") return rec.autoSelectFamilyAttemptTimeout;
        const connect = rec.connect;
        if (connect && typeof connect === "object" && typeof (connect as Record<string, unknown>).autoSelectFamilyAttemptTimeout === "number") {
            return (connect as Record<string, unknown>).autoSelectFamilyAttemptTimeout as number;
        }
    }
    return undefined;
}

test("#8065: autoSelectFamilyAttemptTimeoutMs floors Node's 250ms default at 1000ms", () => {
    const prev = net.getDefaultAutoSelectFamilyAttemptTimeout();
    try {
        net.setDefaultAutoSelectFamilyAttemptTimeout(250);
        assert.equal(autoSelectFamilyAttemptTimeoutMs(), 1000);
    } finally {
        net.setDefaultAutoSelectFamilyAttemptTimeout(prev);
    }
});

test("#8065: autoSelectFamilyAttemptTimeoutMs respects a higher operator-set global", () => {
    const prev = net.getDefaultAutoSelectFamilyAttemptTimeout();
    try {
        net.setDefaultAutoSelectFamilyAttemptTimeout(2000);
        assert.equal(autoSelectFamilyAttemptTimeoutMs(), 2000);
    } finally {
        net.setDefaultAutoSelectFamilyAttemptTimeout(prev);
    }
});

test("#8065: direct dispatcher wires the per-attempt budget into its connect bag", () => {
    _resetFetchUtilForTest();
    try {
        const agent = _directDispatcherForTest(60_000);
        const budget = attemptTimeoutOf(agent);
        if (budget === undefined) throw new Error("connect bag must carry autoSelectFamilyAttemptTimeout");
        assert.ok(budget >= 1000, `expected budget >= 1000ms, got ${budget}ms`);
    } finally {
        _resetFetchUtilForTest();
    }
});

test("#8065: proxy dispatcher wires the per-attempt budget into the proxy leg", () => {
    _resetUpstreamProxyForTest();
    try {
        const agent = proxyDispatcher("http://127.0.0.1:1", 60_000);
        if (agent === undefined) throw new Error("proxyDispatcher must return an agent for a valid proxy url");
        const budget = attemptTimeoutOf(agent);
        if (budget === undefined) throw new Error("proxy leg must carry autoSelectFamilyAttemptTimeout");
        assert.ok(budget >= 1000, `expected budget >= 1000ms, got ${budget}ms`);
    } finally {
        _resetUpstreamProxyForTest();
    }
});

test("#8065: creating dispatchers does not mutate the process-wide default", () => {
    const prev = net.getDefaultAutoSelectFamilyAttemptTimeout();
    _resetFetchUtilForTest();
    _resetUpstreamProxyForTest();
    try {
        _directDispatcherForTest(60_000);
        proxyDispatcher("http://127.0.0.1:1", 60_000);
        assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), prev, "the per-connect fix must not mutate the global default");
    } finally {
        _resetFetchUtilForTest();
        _resetUpstreamProxyForTest();
    }
});
