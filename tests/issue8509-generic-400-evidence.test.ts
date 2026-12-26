// #8509: a relay that rejects a forwarded request with a GENERIC 400 — an opaque
// "malformed / bad parameters" body carrying no context-overflow marker, nothing
// size-related, and no reasoning-echo field — currently falls through every
// diagnostic branch in the relay and leaves only a 600-byte snippet. bili's
// self-heal cannot engage (no marker) and the #7537 size block does not fire, so
// nothing records what bili actually sent. This test pins the evidence branch:
// the relay logs its own measurement (outbound tokens + per-field breakdown,
// inbound bytes, effective window, model) for a generic 400, clearly labelled
// NOT a size verdict. Gate discipline (#3617): assert BOTH directions — the
// generic 400 IS logged, and a 413 / an overflow 400 / a reasoning-echo 400 are
// NOT mislabeled as the generic bucket.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";

process.env.NODE_ENV = "test";

interface Captured {
    level: string;
    msg: string;
}

// Verbatim from the field report (bili08/bili09 logs, 2026-12-08/09): a private
// relay wrapping the real upstream error in an opaque Chinese "request format or
// parameter error" message. No overflow marker, nothing size-related, not a
// reasoning echo — the exact shape #8509 diagnoses.
const GENERIC_400_BODY = '{"error":{"message":"请求格式或参数有误，请检查后重试","type":"invalid_request_error"}}';

const CLIENT_MESSAGES = [
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi there" },
];

function close(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

async function runOnce(upstreamStatus: number, upstreamBody: string): Promise<{ captured: Captured[]; status: number }> {
    const captured: Captured[] = [];
    setLogCapture((level, msg) => captured.push({ level, msg }));
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const upstream = http.createServer((req, res) => {
        let data = "";
        req.on("data", (c) => (data += c));
        req.on("end", () => {
            res.writeHead(upstreamStatus, { "content-type": "application/json" });
            res.end(upstreamBody);
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {
            [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-test": { context: 400_000 } } },
        },
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
        compress: { injectTool: false, injectNudge: false },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: true,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    let status = 0;
    try {
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": `s-8509-${Math.random().toString(36).slice(2)}` },
            body: JSON.stringify({ model: "gpt-test", messages: CLIENT_MESSAGES }),
        });
        status = resp.status;
        await resp.text();
    } finally {
        await close(proxy);
        await close(upstream);
        setLogCapture(null);
    }
    return { captured, status };
}

const has8509 = (captured: Captured[]): boolean => captured.some((c) => c.msg.includes("#8509"));

test("#8509 positive: a generic (markerless, non-size) 400 logs bili's measured evidence", async () => {
    const { captured, status } = await runOnce(400, GENERIC_400_BODY);
    // The opaque body passes through verbatim (no merge) — the host still sees 400.
    assert.equal(status, 400, "the upstream 400 status is relayed through");
    const evidence = captured.find((c) => c.level === "warn" && c.msg.includes("#8509"));
    assert.ok(evidence, `expected the #8509 generic-400 evidence line, got: ${captured.map((c) => c.msg).join(" | ")}`);
    assert.match(evidence!.msg, /generic malformed\/schema rejection/, "names the generic bucket");
    assert.match(evidence!.msg, /measured outbound ~[\d,]+ TEXT tokens/, "records the outbound token measurement");
    assert.match(evidence!.msg, /NOT a size verdict/, "is explicitly NOT a size verdict");
});

test("#8509 negative: a 413 is NOT labeled generic (it is the #4452/#7537 size path)", async () => {
    const { captured } = await runOnce(413, GENERIC_400_BODY);
    assert.ok(!has8509(captured), `413 must not produce the #8509 generic line, got: ${captured.map((c) => c.msg).join(" | ")}`);
});

test("#8509 negative: an English size-verdict 400 is handled by the #7537 branch, NOT labeled generic", async () => {
    // The else-if ordering pins the discrimination (#3617): a 400 whose body matches
    // SIZE_ERROR_RE takes the #7537 size branch, so the generic #8509 line stays dark.
    // A future reordering of the two blocks would surface here. "Request entity too
    // large" matches SIZE_ERROR_RE but NO CONTEXT_OVERFLOW_PATTERNS entry (the
    // /request_too_large/i pattern requires underscores, this has spaces), so it
    // isolates the size path rather than the overflow path.
    const body = '{"error":{"message":"Request entity too large; reduce your payload","type":"invalid_request_error"}}';
    const { captured } = await runOnce(400, body);
    assert.ok(!has8509(captured), `a size-verdict 400 must not produce the #8509 generic line, got: ${captured.map((c) => c.msg).join(" | ")}`);
    assert.ok(
        captured.some((c) => c.msg.includes("upstream size verdict")),
        `expected the #7537 size-verdict line on the size 400, got: ${captured.map((c) => c.msg).join(" | ")}`,
    );
});

test("#8509 negative: a CJK overflow 400 self-heals and is NOT labeled generic", async () => {
    // #3787-shaped CJK overflow: matches an overflow marker, so the overflow
    // self-heal arms and the generic-evidence branch must stay dark.
    const body = '{"error":{"message":"上下文长度超过模型限制，请减少对话历史或输入内容","type":"invalid_request_error"}}';
    const { captured } = await runOnce(400, body);
    assert.ok(!has8509(captured), `an overflow 400 must not produce the #8509 generic line, got: ${captured.map((c) => c.msg).join(" | ")}`);
});

test("#8509 negative: a reasoning-echo 400 is handled by strict-echo learning, NOT labeled generic", async () => {
    const body = '{"error":{"message":"The \'reasoning_content\' in the thinking mode must be passed back to the API"}}';
    const { captured } = await runOnce(400, body);
    assert.ok(!has8509(captured), `a reasoning-echo 400 must not produce the #8509 generic line, got: ${captured.map((c) => c.msg).join(" | ")}`);
    // The reasoning branch still fires — proves the exclusion is the reasoning
    // gate, not a dead path.
    assert.ok(
        captured.some((c) => c.msg.includes("learned strictReasoningEcho")),
        `expected strict-echo learning on the reasoning 400, got: ${captured.map((c) => c.msg).join(" | ")}`,
    );
});
