// #10090: the /responses/compact endpoint runs prepareResponsesCompact, which
// used to skip the pre-kernel egress authority seam the main lane runs. Under
// the egress plane the codec mints "" ids, so without the seam the forged
// compact stamped fresh rids that no active block referenced and the endpoint
// lost its compacted history. These tests pin both directions (ON applies the
// seam and forges the compacted history; OFF keeps the legacy path), the typed
// hard-fault rethrow (rule 0 — never swallowed into the #332 pass-through),
// and that an ordinary forge-time failure still passes through verbatim.

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig, type CompressionCore, type CoreMessage } from "acp-kernel";
import type { ResponsesRequestBody } from "acp-kernel/wire";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest, listSessions } from "../src/session.ts";
import type { Session } from "../src/session.ts";
import { prepareResponsesCompact } from "../src/server/lane-converters.ts";
import { EgressAuthorityRejectError, EgressIdentityFaultError } from "../src/storage/egress-record.ts";

const CODEX_UA = "codex_cli_rs/0.1.0 (linux x86_64)";
const SESSION = "compact-egress-10090";

function sse(type: string, data: unknown): string {
    return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function conversation(): Array<{ type: string; role: string; content: string }> {
    const input: Array<{ type: string; role: string; content: string }> = [];
    for (let i = 0; i < 7; i++) {
        input.push({
            type: "message",
            role: i % 2 === 0 ? "user" : "assistant",
            content: `Message ${i} of the working session. ` + `WORK_${i}_content_`.repeat(290),
        });
    }
    return input;
}

function fcEvents(callId: string, args: string): string {
    return [
        sse("response.output_item.added", { item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name: "compress" }, output_index: 0 }),
        sse("response.function_call_arguments.delta", { item_id: `fc_${callId}`, delta: args }),
        sse("response.output_item.done", { item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name: "compress", arguments: args }, output_index: 1 }),
    ].join("");
}

async function runCompactEndpoint(egress: "1" | "0"): Promise<{ status: number; contentType: string; output: unknown[] | null; upstreamCalls: number }> {
    const prevEgress = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const prevCompact = process.env.BILI_CODEX_COMPACT;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = egress;
    process.env.BILI_CODEX_COMPACT = "intercept";
    const storeDir = mkdtempSync(path.join(tmpdir(), "issue10090-compact-"));
    const upstreamBodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            upstreamBodies.push(Buffer.concat(chunks).toString("utf8"));
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (upstreamBodies.length === 1) {
                const args = JSON.stringify({
                    content: [{ startId: "m00001", endId: "m00002", topic: "setup", summary: "MAIN-SUMMARY-SETUP-CONTEXT-FOLDED-BY-COMPRESSION-LONG-ENOUGH-FOR-KERNEL-MIN-LENGTH-CHECK" }],
                });
                res.write(fcEvents("call_p", args));
            }
            res.write(sse("response.completed", { response: { id: "resp_done", status: "completed", output: [], usage: { input_tokens: 1000, output_tokens: 5, total_tokens: 1005 } } }));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    _setStoreForTest(new SessionStore({ enabled: true, dir: storeDir }));
    _resetSessionsForTest();
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-resp": { context: 15_000 } } } },
        modelContextLimit: 15_000,
        kernelConfig: defaultConfig(15_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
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
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const base = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1`;
    try {
        const r1 = await fetch(`${base}/responses`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": CODEX_UA },
            body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: SESSION, instructions: "You are the test coding agent.", input: conversation() }),
        });
        assert.equal(r1.status, 200, await r1.clone().text());
        await r1.text();
        const setupSession = listSessions().find((s) => s.meta.label === SESSION);
        assert.ok(setupSession, "setup session exists");
        assert.ok((setupSession!.state.blocks ?? []).some((b) => b.active), "setup created an active block");
        const upstreamAfterSetup = upstreamBodies.length;

        const r2 = await fetch(`${base}/responses/compact`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": CODEX_UA },
            body: JSON.stringify({ model: "gpt-resp", stream: false, session_id: SESSION, instructions: "You are the test coding agent.", input: conversation() }),
        });
        const text = await r2.text();
        assert.equal(r2.status, 200, text);
        const parsed = JSON.parse(text) as { output?: unknown[] };
        return {
            status: r2.status,
            contentType: r2.headers.get("content-type") ?? "",
            output: Array.isArray(parsed.output) ? parsed.output : null,
            upstreamCalls: upstreamBodies.length - upstreamAfterSetup,
        };
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
        if (prevEgress === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEgress;
        if (prevCompact === undefined) delete process.env.BILI_CODEX_COMPACT;
        else process.env.BILI_CODEX_COMPACT = prevCompact;
        rmSync(storeDir, { recursive: true, force: true });
    }
}

test("#10090 e2e (egress ON): compact endpoint applies the authority seam and forges the compacted history", async () => {
    const result = await runCompactEndpoint("1");
    assert.ok(result.contentType.includes("application/json"), "forged JSON response");
    assert.ok(result.output !== null && result.output.length > 0, "output carries the compacted history");
    assert.equal(result.upstreamCalls, 0, "intercepted endpoint compact never contacts upstream");
});

test("#10090 e2e (egress OFF): compact endpoint behavior is unchanged — forged compacted history", async () => {
    const result = await runCompactEndpoint("0");
    assert.ok(result.contentType.includes("application/json"), "forged JSON response");
    assert.ok(result.output !== null && result.output.length > 0, "output carries the compacted history off-plane");
    assert.equal(result.upstreamCalls, 0, "intercepted endpoint compact never contacts upstream");
});

function compactArgs(): { parsed: ResponsesRequestBody; buf: Buffer; session: Session; req: http.IncomingMessage; core: CompressionCore; config: ReturnType<typeof defaultConfig> } {
    const parsed = {
        model: "gpt-resp",
        stream: false,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "please compact" }] }],
    } as unknown as ResponsesRequestBody;
    const session = {
        id: "sess-10090-fault",
        stats: { requests: 0 },
        state: { blocks: [{ active: true }] },
        metadata: {},
    } as unknown as Session;
    const req = { headers: { "user-agent": CODEX_UA } } as unknown as http.IncomingMessage;
    const core = { processTurn: (turn: { state: unknown; messages: CoreMessage[] }) => ({ state: turn.state, messages: turn.messages }) } as unknown as CompressionCore;
    return { parsed, buf: Buffer.from(JSON.stringify(parsed), "utf8"), session, req, core, config: defaultConfig(100_000) };
}

test("#10090 unit: EgressAuthorityRejectError from the seam is rethrown, never swallowed into pass-through", () => {
    const prevEgress = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const prevCompact = process.env.BILI_CODEX_COMPACT;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_CODEX_COMPACT = "intercept";
    try {
        const opLog = {
            egressStateMaxSeq: () => 5,
            egressStateView: () => [],
            ensureEgressIdentity: () => undefined,
        };
        _setStoreForTest({ egressOpLogStore: () => opLog, sidecarDownReason: () => "sidecar-missing", setSessionCommitListener: () => undefined } as unknown as SessionStore);
        const { parsed, buf, session, req, core, config } = compactArgs();
        session.metadata["egressFlowUnreadable"] = true;
        assert.throws(
            () => prepareResponsesCompact(buf, parsed, session, req, core, config, () => undefined),
            EgressAuthorityRejectError,
            "typed egress hard fault must propagate to the error funnel",
        );
    } finally {
        if (prevEgress === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEgress;
        if (prevCompact === undefined) delete process.env.BILI_CODEX_COMPACT;
        else process.env.BILI_CODEX_COMPACT = prevCompact;
    }
});

test("#10090 unit: EgressIdentityFaultError from the seam is rethrown, never swallowed into pass-through", () => {
    const prevEgress = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const prevCompact = process.env.BILI_CODEX_COMPACT;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_CODEX_COMPACT = "intercept";
    try {
        const opLog = {
            egressStateMaxSeq: () => 0,
            egressStateView: () => [],
            ensureEgressIdentity: () => { throw new EgressIdentityFaultError("identity fault"); },
        };
        _setStoreForTest({ egressOpLogStore: () => opLog, sidecarDownReason: () => "sidecar-missing", setSessionCommitListener: () => undefined } as unknown as SessionStore);
        const { parsed, buf, session, req, core, config } = compactArgs();
        assert.throws(
            () => prepareResponsesCompact(buf, parsed, session, req, core, config, () => undefined),
            EgressIdentityFaultError,
            "typed egress identity fault must propagate to the error funnel",
        );
    } finally {
        if (prevEgress === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEgress;
        if (prevCompact === undefined) delete process.env.BILI_CODEX_COMPACT;
        else process.env.BILI_CODEX_COMPACT = prevCompact;
    }
});

test("#10090 unit: ordinary forge-time failure still passes through to upstream (#332 contract unchanged)", () => {
    const prevEgress = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const prevCompact = process.env.BILI_CODEX_COMPACT;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    process.env.BILI_CODEX_COMPACT = "intercept";
    try {
        const { parsed, buf, session, req, config } = compactArgs();
        const core = { processTurn: () => { throw new Error("forge exploded"); } } as unknown as CompressionCore;
        const prepared = prepareResponsesCompact(buf, parsed, session, req, core, config, () => undefined);
        assert.equal(prepared.codexForge, undefined, "no forged reply on a failed forge");
        assert.equal(prepared.body, buf, "request passes through verbatim");
    } finally {
        if (prevEgress === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEgress;
        if (prevCompact === undefined) delete process.env.BILI_CODEX_COMPACT;
        else process.env.BILI_CODEX_COMPACT = prevCompact;
    }
});
