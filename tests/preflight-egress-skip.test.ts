import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import { createCore, defaultConfig, type CoreMessage } from "acp-kernel";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { getSession } from "../src/session.ts";
import { outboundPayloadBreakdown, preflightCompressIfNeeded, type Prepared } from "../src/server.ts";
import { CALIBRATION_PROVENANCE_TEXT_ONLY } from "../src/util.ts";
import { _liveUpstreamTimersForTest, _resetFetchUtilForTest } from "../src/fetch-util.ts";

process.env.NODE_ENV = "test";
_setStoreForTest(new SessionStore({ enabled: false }));

afterEach(() => {
    assert.equal(_liveUpstreamTimersForTest(), 0);
    _resetFetchUtilForTest();
});

// #9103: an egress-ledger session (metadata["egressAuthority"] latch set by
// resolveEgressAuthority while the plane gate is armed) skips the preflight
// fold gate entirely — preflight explores its own blind view, never reads the
// flow table, and its fold decisions would diverge from the server ledger.
// Same harness shape as tests/preflight-zero-fold-calibration.test.ts: the
// only HTTP peer is a local summary mock that always returns a growing
// (therefore never-foldable) summary.

type Scenario = {
    latched?: boolean;
    gate?: "on" | "off";
};

async function run(s: Scenario) {
    const prevEnv = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    if (s.gate === "off") process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    else if (s.gate === "on") process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    try {
        let summaryCalls = 0;
        const summary = "An unusably growing summary. ".repeat(6000);
        const upstream = http.createServer((req, res) => {
            req.resume();
            req.on("end", () => {
                summaryCalls++;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: summary }] }] }));
            });
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const address = upstream.address();
        assert.ok(address && typeof address === "object");
        const origin = `http://127.0.0.1:${address.port}`;
        const url = `${origin}/responses`;
        const session = getSession(`preflight-egress-skip-${randomUUID()}`);
        if (s.latched) session.metadata["egressAuthority"] = true;
        const core = createCore();
        const config = defaultConfig(10_000, { preserveRecentMessages: 0, preserveRecentTokens: 0 });
        const messages: CoreMessage[] = [
            { id: "first", role: "user", contentType: "text", text: "Keep the goal and acceptance criteria." },
            { id: "output", role: "assistant", contentType: "text", text: "FILLER_".repeat(4000) },
            { id: "last", role: "user", contentType: "text", text: "Continue." },
        ];
        const input: unknown[] = messages.map(m => ({ role: m.role, content: m.text }));
        const prepared: Prepared = {
            body: JSON.stringify({ model: "test-model", stream: true, input }),
            session, processedMessages: messages,
            originalMessages: messages, protocol: "responses", stream: true,
            compressInjected: false, flowSystem: "", pluginMode: false,
        };
        const opts: ProxyOptions = {
            host: "127.0.0.1", port: 0, upstream: url, routes: {},
            proxy: "", proxyMode: "direct", proxySource: "direct",
            modelContextLimit: config.modelContextLimit, kernelConfig: config,
            compress: { injectTool: false, injectNudge: false },
            promptCache: { routing: "auto" }, compat: { roles: {} },
            streamErrorShape: "protocol", sessionHeader: "x-acp-session",
            log: false, debug: false, passthrough: false, passthroughSource: null,
            autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest",
            advisoryCheck: false, releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
        };
        const route = { upstream: url, rewrittenUrl: url };
        const parts = outboundPayloadBreakdown(prepared, opts, route, "/responses");
        const rawText = parts.textEstimate + parts.overheadEstimate;
        // Over-window fixture: limit is 60% of the raw text, and the calibrated
        // input estimate lands above it — the same fixture shape the
        // zero-fold-calibration suite uses to reach the fold trigger, so a
        // regressed skip would exercise preflight and emit its log line.
        const limit = Math.ceil(rawText * 0.6);
        config.modelContextLimit = limit;
        opts.modelContextLimit = limit;
        session.stats.lastInputTokens = Math.ceil(limit * 1.05);
        session.stats.lastInputTokensSource = "usage";
        session.stats.lastInputTokensOrigin = origin;
        session.stats.calibratedEstimate = 0.25;
        session.stats.calibratedEstimateOrigin = origin;
        session.stats.calibratedEstimateModel = "test-model";
        session.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;
        session.metadata.lastModel = "test-model";
        const turn = core.processTurn({ messages, state: session.state, config,
            tokenCount: Math.ceil(limit * 1.05), renderTags: "text-only" });
        prepared.nudge = turn.nudge ?? undefined;
        assert.ok((prepared.nudge?.compressibleRanges.length ?? 0) > 0, "fixture needs an advertised candidate");
        const req = new http.IncomingMessage(new net.Socket());
        req.method = "POST";
        req.url = "/responses";
        req.headers = { "content-type": "application/json" };
        const res = new http.ServerResponse(req);
        const logs: string[] = [];
        let rebuilds = 0;
        const stateSnapshot = JSON.stringify(session.state);
        try {
            const result = await preflightCompressIfNeeded(prepared, async () => {
                rebuilds++;
                return prepared;
            }, req, Buffer.from(prepared.body), res, opts, core, config, limit,
            "test-model", undefined, undefined, route, undefined, false,
            (_level, msg) => logs.push(msg), "egress-skip-test");
            return { result, prepared, session, logs, summaryCalls, rebuilds, stateSnapshot, limit };
        } finally {
            const closed = once(upstream, "close");
            upstream.close();
            upstream.closeIdleConnections?.();
            upstream.closeAllConnections();
            await closed;
            req.destroy();
            res.destroy();
        }
    } finally {
        if (prevEnv === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEnv;
    }
}

test("#9103: a latched egress session skips the preflight fold gate", { timeout: 15_000 }, async () => {
    const f = await run({ latched: true, gate: "on" });
    assert.equal(f.result, f.prepared, "the skip must hand the prepared payload straight back");
    assert.ok(f.logs.some(line => line.includes("[preflight] skipped") && line.includes("(#9103)")),
        JSON.stringify(f.logs));
    assert.ok(!f.logs.some(line => line.includes("preflight compressing before forward")),
        "preflight must not run its fold loop on an egress session");
    assert.equal(f.rebuilds, 0, "the skip must not rebuild the payload");
    assert.equal(f.summaryCalls, 0, "the skip must not spend a summary call");
    assert.equal(JSON.stringify(f.session.state), f.stateSnapshot, "the skip must not touch session state");
});

test("#9103 control: gate off keeps preflight for the same session", { timeout: 15_000 }, async () => {
    const f = await run({ latched: true, gate: "off" });
    assert.ok(!f.logs.some(line => line.includes("[preflight] skipped")),
        "gate off must not engage the #9103 skip");
    assert.ok(f.logs.some(line => line.includes("preflight compressing before forward")),
        "preflight must still run when the plane gate is off");
    assert.equal(f.session.state.blocks.length, 0, "the growing summary must never land");
});

test("#9103 control: an unlatched session on gate ON keeps preflight", { timeout: 15_000 }, async () => {
    const f = await run({ latched: false, gate: "on" });
    assert.ok(!f.logs.some(line => line.includes("[preflight] skipped")),
        "the skip is keyed on the session latch, not the plane gate alone");
    assert.ok(f.logs.some(line => line.includes("preflight compressing before forward")),
        "preflight must still run for a non-egress session");
    assert.equal(f.session.state.blocks.length, 0, "the growing summary must never land");
});
