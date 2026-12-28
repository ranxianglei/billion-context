// #9434 (rule 0 / #8991): pin the fail-loud behavior. When the egress plane gate is
// ON but no op-log store is available (persistence disabled / sqlite sidecar missing /
// network backend), the turn must be refused LOUDLY — EgressStoreMissingError → 500 +
// x-bili-egress: store-missing — and must NOT:
//   (a) silently run with the broken ""-id identity model (the kernel assignRefs skips
//       "" ids → empty session refs → compress/fold permanently broken, committed with
//       no error — the original #8082 bug), nor
//   (b) ride the generic 502 "acp-proxy failure" funnel, which would misattribute a
//       deterministic config fault to a retryable upstream/transport outage.
// Without this pin a future refactor could silently delete the guard — the exact
// regression class rule 0 exists to prevent. The test injects the gate-ON-no-store
// precondition via an instance-level egressOpLogStore shadow, so it holds even under
// the test preload (preload-egress-store.mjs provisions an ephemeral store when the
// gate is ON, which would otherwise mask the fault).
//
// Harness mirrors tests/e2e-anthropic.test.ts (the streaming anthropic request shape
// that provably routes through the turn lane); only the store (null) and the gate env
// (ON) differ from a normal passing turn.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";

process.env.NODE_ENV = "test";
// The bug precondition: the egress plane gate is ON (env wins over any config file).
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

test("#9434: egress gate ON + no op-log store → refuse the turn loudly (500 store-missing)", async () => {
    const captured: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            captured.push(Buffer.concat(chunks).toString());
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
                anthropicSse("message_start", { type: "message_start", message: { id: "msg_1", role: "assistant", usage: { input_tokens: 1, output_tokens: 1 } } }) +
                anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
                anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }) +
                anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }) +
                anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }) +
                anthropicSse("message_stop", { type: "message_stop" }),
            );
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    // No store: enabled:false. The instance-level egressOpLogStore shadow returns null so
    // the test preload (which provisions an ephemeral store when the gate is ON) cannot
    // mask the fault — this test IS the gate-ON-no-store precondition.
    const store = new SessionStore({ enabled: false });
    (store as unknown as { egressOpLogStore: () => null }).egressOpLogStore = () => null;
    _setStoreForTest(store);
    setRegistryForTest({});

    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "claude-test": { context: 400_000 } } } },
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "sess-9434-pin" },
            body: JSON.stringify({
                model: "claude-test",
                max_tokens: 1024,
                stream: true,
                system: "You are a test assistant.",
                messages: [{ role: "user", content: "hello there" }],
            }),
        });
        const raw = await resp.text();

        // Refused loudly: 500 (not the generic 502 "acp-proxy failure", not a silent 200),
        // attributed to egress, non-retryable class.
        assert.equal(resp.status, 500, `expected a loud 500 refusal, got ${resp.status}: ${raw.slice(0, 400)}`);
        assert.equal(resp.headers.get("x-bili-egress"), "store-missing",
            `expected x-bili-egress: store-missing (egress attribution, not generic upstream), got ${resp.headers.get("x-bili-egress")}: ${raw.slice(0, 400)}`);
        const parsed = JSON.parse(raw) as { error?: { message?: string; type?: string } };
        assert.equal(parsed.error?.type, "egress_store_missing",
            `expected error.type egress_store_missing, got ${JSON.stringify(parsed).slice(0, 400)}`);
        // #9434 MINOR-2: the refusal message now names WHICH half of the store is
        // down (sidecar-missing vs sidecar-disabled) instead of prescribing "provide
        // an op-log store". Pin the stable core (the refusal), not the volatile
        // sidecar diagnostic.
        assert.match(parsed.error?.message ?? "", /refusing to run with a broken identity model/,
            `expected the #9434 refusal message, got ${JSON.stringify(parsed).slice(0, 400)}`);
        assert.equal(captured.length, 0, "the turn must be refused BEFORE any upstream call");
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
});
