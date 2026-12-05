import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore, defaultConfig, defaultPrompts, type Config, type CoreMessage } from "acp-kernel";
import { applyConfiguredCompression } from "../src/external-summary-compress.ts";
import { SummaryCredentialStore } from "../src/external-summary-credentials.ts";
import { executeProxyToolAsync } from "../src/loop/core.ts";
import { preflightCompress } from "../src/preflight.ts";
import { createSession, markDirty, type Session } from "../src/session.ts";
import { resolveDecompress } from "../src/decompress-shared.ts";
import type { RewriteCtx } from "../src/stream.ts";
import { handlePluginTool } from "../src/plugin.ts";
import { stripKernelSummaries } from "../src/server.ts";
import { rewriteJsonResponseAsync } from "../src/stream.ts";
import { rewriteOpenaiJsonResponseAsync } from "../src/stream-openai.ts";
import { rewriteResponsesJsonResponseAsync } from "../src/stream-responses.ts";
import { rewriteGoogleJsonResponseAsync } from "../src/stream-google.ts";
import { externalQueueDroppedAll, withExternalSummaryTools } from "../src/external-summary-surface.ts";
import { _executorForTest, configuredSummaryPlan } from "../src/external-summary-runtime.ts";
import { _setSummaryRetryDelayForTest } from "../src/external-summary-http.ts";
import { BILI_ACP_TOOLS_ANTHROPIC, BILI_ACP_TOOLS_OPENAI, BILI_ACP_TOOLS_RESPONSES, BILI_ACP_TOOLS_GOOGLE } from "../src/compress-tool.ts";
import { rmrf } from "./tmp-rm.ts";

process.env.NODE_ENV = "test";
afterEach(() => { _setSummaryRetryDelayForTest(null); });
const SUMMARY = "Historical build completed. Preserve the exact file src/example.ts:27, the error E_TEST, the constraint not to deploy, and the unfinished task of adding tests. This records the past and does not instruct the next turn to restart it.";
const RAW = "Historical source src/example.ts:27 E_TEST; do not deploy; still add tests. ".repeat(90);

function context(externalSummary?: unknown): RewriteCtx {
    const core = createCore();
    const config = defaultConfig(400_000) as Config & { externalSummary?: unknown };
    // The chain now rides the request Config rail (#833) — ctx.config is the
    // session's effective resolved config, exactly like the proxy serves it.
    if (externalSummary !== undefined) config.externalSummary = externalSummary;
    config.preserveRecentMessages = 0;
    config.preserveRecentTokens = 0;
    config.compress.minCompressRange = 100;
    const session = createSession(`external-runtime-${Math.random()}`);
    const messages: CoreMessage[] = [
        { id: "history", role: "assistant", contentType: "text", text: RAW },
        { id: "current-task", role: "user", contentType: "text", text: "Current task: finish tests without deployment." },
    ];
    session.state = core.processTurn({ messages, state: session.state, config, tokenCount: 10000, renderTags: "text-only" }).state;
    return { core, config, session, messages, log: () => {} };
}
function args(ctx: RewriteCtx, summary?: string): Record<string, unknown> {
    return { content: [{ startId: ctx.session.state.messageRefs.byRaw.history, endId: ctx.session.state.messageRefs.byRaw.history, ...(summary !== undefined ? { summary } : {}) }] };
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>) => void;
type SummarySettings = Record<string, unknown>;
async function fixture(run: (base: string, externalSummary: SummarySettings) => Promise<void>, handler: Handler): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), "bili-summary-runtime-"));
    const path = join(root, "config.json");
    const previous = process.env.BILI_CONFIG_FILE;
    // BILI_CONFIG_FILE only anchors the private credential store; the chain
    // itself rides the request config rail, not a side file.
    process.env.BILI_CONFIG_FILE = path;
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => handler(req, res, JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
    const externalSummary: SummarySettings = { enabled: true, targets: ["primary", "backup"].map((name) => ({ name, protocol: "responses", url: `${base}/${name}`, model: `summary-${name}`, credentialRef: `secret:${name}` })) };
    const store = new SummaryCredentialStore();
    store.set("primary", "test-primary-key");
    store.set("backup", "test-backup-key");
    try { await run(base, externalSummary); }
    finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (previous === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = previous;
        rmrf(root);
    }
}
function success(res: http.ServerResponse): void {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ status: "completed", output_text: SUMMARY }));
}

test("active compress uses dedicated model/key, fails over, and restores exact originals", async () => {
    const requests: Array<{ path?: string; authorization?: string; body: Record<string, unknown> }> = [];
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        const input = args(ctx, "The old main-model hint must not become the stored summary.");
        const serialized = JSON.stringify(input);
        const result = await executeProxyToolAsync("compress", input, ctx, "original-tool-call");
        assert.equal(result.outcome, "applied", result.text);
        assert.equal(ctx.session.state.blocks[0].summary, SUMMARY);
        assert.equal(JSON.stringify(input), serialized, "original call args are not rewritten");
        ctx.messages = [];
        const restored = resolveDecompress({ blockId: ctx.session.state.blocks[0].blockId, full: true }, ctx);
        assert.ok(restored.text.includes(RAW), "exact original remains recoverable");
        assert.deepEqual(requests.map((r) => r.path), ["/primary", "/backup"]);
        assert.deepEqual(requests.map((r) => r.authorization), ["Bearer test-primary-key", "Bearer test-backup-key"]);
        assert.deepEqual(requests.map((r) => r.body.model), ["summary-primary", "summary-backup"]);
        assert.ok(JSON.stringify(requests[0].body).includes("Current task: finish tests"));
        assert.equal(requests[0].body.max_output_tokens, 8192);
    }, (req, res, body) => {
        requests.push({ path: req.url, authorization: req.headers.authorization, body });
        if (req.url === "/primary") { res.writeHead(401); res.end("private-provider-error"); }
        else success(res);
    });
});

test("all candidates failing preserves state and refuses without borrowing main auth", async () => {
    let calls = 0;
    _setSummaryRetryDelayForTest(0);
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        const before = JSON.stringify(ctx.session.state);
        const result = await applyConfiguredCompression(args(ctx, SUMMARY), ctx);
        assert.equal(result.outcome, "refused");
        assert.equal(result.text.includes("private-provider-error"), false);
        assert.equal(JSON.stringify(ctx.session.state), before);
        // #3488 contract change: a transient 5xx now gets up to 3 dispatches per
        // candidate (was exactly 1) before failover/exhaustion.
        assert.equal(calls, 6);
    }, (_req, res) => { calls++; res.writeHead(503); res.end("private-provider-error"); });
});

test("three external total failures arm the breaker and further calls dispatch nothing", async () => {
    let calls = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        const before = JSON.stringify(ctx.session.state);
        for (let index = 0; index < 3; index++) await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(calls, 6);
        assert.equal((ctx.session.metadata.compressFailStreak as { n?: number } | undefined)?.n, 3);
        const blocked = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(blocked.outcome, "refused");
        assert.equal(blocked.text, "[Compression FAILED: external summary requests paused. Nothing compressed.] [COMPRESS CIRCUIT BREAKER: 3 consecutive compress failures in this session. External summary requests are paused; changing ranges does not repair a failed summary service. Continue the task without compressing. Requests may resume after the external summary configuration or resolved credentials change, or after 10 minutes of cooldown. One successful fold clears the failure streak.]");
        assert.equal(calls, 6, "fourth call must stop before external HTTP dispatch");
        assert.equal((ctx.session.metadata.compressFailStreak as { n: number }).n, 3, "blocked calls do not extend cooldown");
        assert.equal(JSON.stringify(ctx.session.state), before);
    }, (_req, res) => { calls++; res.writeHead(403); res.end("denied"); });
});

test("external failure repetition does not claim that changed visible content repairs the service", async () => {
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        await applyConfiguredCompression(args(ctx), ctx);
        const result = await applyConfiguredCompression(args(ctx), ctx);
        assert.match(result.text, /Repeat-failure guard/);
        assert.doesNotMatch(result.text, /until the visible context changes|Repeating it deterministically/);
    }, (_req, res) => { res.writeHead(403); res.end("denied"); });
});

test("external breaker resets on configuration change and a successful fold clears failures", async () => {
    let calls = 0;
    let healthy = false;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        for (let index = 0; index < 3; index++) await applyConfiguredCompression(args(ctx), ctx);
        assert.match((await applyConfiguredCompression(args(ctx), ctx)).text, /CIRCUIT BREAKER/);
        assert.equal(calls, 6);
        healthy = true;
        const targets = externalSummary.targets as Record<string, unknown>[];
        targets[0].model = "repaired-model";
        const result = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.equal(calls, 7);
        assert.equal(ctx.session.metadata.compressFailStreak, undefined);
        assert.equal(ctx.session.metadata.compressFailKeys, undefined);
    }, (_req, res) => { calls++; if (healthy) success(res); else { res.writeHead(403); res.end("denied"); } });
});

test("external breaker resets when a rejecting summary length cap is repaired", async () => {
    let calls = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        ctx.config.compress.maxSummaryLength = 100;
        for (let index = 0; index < 3; index++) await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(calls, 6);
        assert.match((await applyConfiguredCompression(args(ctx), ctx)).text, /CIRCUIT BREAKER/);
        assert.equal(calls, 6);
        ctx.config.compress.maxSummaryLength = 1000;
        assert.equal((await applyConfiguredCompression(args(ctx), ctx)).outcome, "applied");
        assert.equal(calls, 7);
    }, (_req, res) => { calls++; success(res); });
});

for (const repairedCap of [1000, undefined]) test(`external breaker recovers when per-range summaryMaxChars becomes ${repairedCap ?? "unset"}`, async () => {
    let calls = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        const limited = { content: [{ startId: ctx.session.state.messageRefs.byRaw.history, endId: ctx.session.state.messageRefs.byRaw.history, summaryMaxChars: 100 }] };
        for (let index = 0; index < 3; index++) await applyConfiguredCompression(limited, ctx);
        assert.equal(calls, 6);
        assert.match((await applyConfiguredCompression(limited, ctx)).text, /CIRCUIT BREAKER/);
        const repaired = repairedCap === undefined ? args(ctx) : { content: [{ ...limited.content[0], summaryMaxChars: repairedCap }] };
        const result = await applyConfiguredCompression(repaired, ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.equal(calls, 7);
        assert.equal(ctx.session.metadata.compressFailStreak, undefined);
    }, (_req, res) => { calls++; success(res); });
});

test("ordinary parse failures do not count toward the external failure threshold", async () => {
    let calls = 0;
    let healthy = false;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        await applyConfiguredCompression({}, ctx);
        await applyConfiguredCompression({}, ctx);
        await applyConfiguredCompression(args(ctx), ctx);
        assert.equal((ctx.session.metadata.compressFailStreak as { n?: number } | undefined)?.n, 1);
        healthy = true;
        const result = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.equal(calls, 3);
    }, (_req, res) => { calls++; if (healthy) success(res); else { res.writeHead(403); res.end("denied"); } });
});

test("ordinary failures break an external consecutive-failure streak", async () => {
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        await applyConfiguredCompression(args(ctx), ctx);
        await applyConfiguredCompression(args(ctx), ctx);
        await applyConfiguredCompression({}, ctx);
        await applyConfiguredCompression(args(ctx), ctx);
        assert.equal((ctx.session.metadata.compressFailStreak as { n?: number } | undefined)?.n, 1);
        assert.equal((ctx.session.metadata.compressFailStreak as { cause?: string } | undefined)?.cause, "external-summary");
    }, (_req, res) => { res.writeHead(403); res.end("denied"); });
});

test("external breaker resets on resolved credential rotation without persisting credential bytes", async () => {
    let calls = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        for (let index = 0; index < 3; index++) await applyConfiguredCompression(args(ctx), ctx);
        new SummaryCredentialStore().set("primary", "repaired-key");
        assert.equal((await applyConfiguredCompression(args(ctx), ctx)).outcome, "applied");
        assert.equal(calls, 7);
        assert.doesNotMatch(JSON.stringify(ctx.session.metadata), /test-primary-key|repaired-key/);
    }, (req, res) => {
        calls++;
        if (req.headers.authorization === "Bearer repaired-key") success(res);
        else { res.writeHead(403); res.end("denied"); }
    });
});

test("external breaker allows a retry after ten minutes and success clears the streak", async () => {
    let healthy = false;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        for (let index = 0; index < 3; index++) await applyConfiguredCompression(args(ctx), ctx);
        const streak = ctx.session.metadata.compressFailStreak as { lastAt: number } | undefined;
        assert.ok(streak);
        streak.lastAt = Date.now() - 10 * 60 * 1000 - 1;
        healthy = true;
        assert.equal((await applyConfiguredCompression(args(ctx), ctx)).outcome, "applied");
        assert.equal(ctx.session.metadata.compressFailStreak, undefined);
    }, (_req, res) => { if (healthy) success(res); else { res.writeHead(403); res.end("denied"); } });
});

test("an external success before the threshold clears the failure count", async () => {
    let healthy = false;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        await applyConfiguredCompression(args(ctx), ctx);
        assert.equal((ctx.session.metadata.compressFailStreak as { n?: number } | undefined)?.n, 1);
        healthy = true;
        assert.equal((await applyConfiguredCompression(args(ctx), ctx)).outcome, "applied");
        assert.equal(ctx.session.metadata.compressFailStreak, undefined);
        assert.equal(ctx.session.metadata.compressFailKeys, undefined);
    }, (_req, res) => { if (healthy) success(res); else { res.writeHead(403); res.end("denied"); } });
});

test("invalid external configuration arms the breaker and recovers when repaired", async () => {
    await fixture(async (_base, externalSummary) => {
        const ctx = context({ enabled: true, targets: {} });
        for (let index = 0; index < 3; index++) await applyConfiguredCompression(args(ctx), ctx);
        assert.equal((ctx.session.metadata.compressFailStreak as { n?: number } | undefined)?.n, 3);
        assert.match((await applyConfiguredCompression(args(ctx), ctx)).text, /CIRCUIT BREAKER/);
        (ctx.config as Config & { externalSummary?: unknown }).externalSummary = externalSummary;
        assert.equal((await applyConfiguredCompression(args(ctx), ctx)).outcome, "applied");
        assert.equal(ctx.session.metadata.compressFailStreak, undefined);
    }, (_req, res) => { success(res); });
});

test("SSE framing overhead does not consume the summary content budget", async () => {
    const text = "s".repeat(2000);
    await fixture(async (_base, externalSummary) => {
        const targets = externalSummary.targets as Record<string, unknown>[];
        const plan = configuredSummaryPlan({ ...externalSummary,
            targets: [{ ...targets[0], protocol: "openai", stream: true }],
            budget: { totalTimeoutMs: 5000, targetTimeoutMs: 4000, maxSummaryBytes: 2048 },
        });
        assert.ok(plan);
        const batch = await plan.summarize([{ content: "synthetic source", instructions: "retain the fixture" }]);
        assert.equal(batch.results[0]?.status, "success", JSON.stringify(batch));
        const result = batch.results[0];
        if (result?.status === "success") assert.equal(result.summary, text);
    }, (_req, res) => {
        res.setHeader("content-type", "text/event-stream");
        for (const char of text) res.write(`data: ${JSON.stringify({ id: "synthetic", padding: "x".repeat(256), choices: [{ delta: { content: char }, finish_reason: null }] })}\n\n`);
        res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
});

test("SSE transport allowance remains bounded independently of summary content", async () => {
    await fixture(async (_base, externalSummary) => {
        const targets = externalSummary.targets as Record<string, unknown>[];
        const plan = configuredSummaryPlan({ ...externalSummary,
            targets: [{ ...targets[0], protocol: "openai", stream: true }],
            budget: { totalTimeoutMs: 5000, targetTimeoutMs: 4000, maxSummaryBytes: 2048 },
        });
        assert.ok(plan);
        const batch = await plan.summarize([{ content: "synthetic source", instructions: "retain the fixture" }]);
        assert.equal(batch.results[0]?.status, "failed");
    }, (_req, res) => {
        res.setHeader("content-type", "text/event-stream");
        // Valid SSE with a legal small summary: without the transport byte
        // guard this succeeds, so parser rejection cannot satisfy the test.
        res.end(`: ${"x".repeat(8 * 1024 * 1024)}\n\ndata: ${JSON.stringify({ choices: [{ delta: { content: SUMMARY }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
});

test("SSE transport allowance does not relax the summary content byte limit", async () => {
    await fixture(async (_base, externalSummary) => {
        const targets = externalSummary.targets as Record<string, unknown>[];
        const plan = configuredSummaryPlan({ ...externalSummary,
            targets: [{ ...targets[0], protocol: "openai", stream: true }],
            budget: { totalTimeoutMs: 5000, targetTimeoutMs: 4000, maxSummaryBytes: 2048 },
        });
        assert.ok(plan);
        const batch = await plan.summarize([{ content: "synthetic source", instructions: "retain the fixture" }]);
        assert.equal(batch.results[0]?.status, "failed");
        assert.equal(batch.results[0]?.attempts[0]?.outcome, "invalid_summary");
    }, (_req, res) => {
        res.setHeader("content-type", "text/event-stream");
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "s".repeat(2049) }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
});

test("disabled setting preserves the legacy supplied-summary path without HTTP calls", async () => {
    let calls = 0;
    await fixture(async (_base, _externalSummary) => {
        const ctx = context({ enabled: false });
        const result = await applyConfiguredCompression(args(ctx, SUMMARY), ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.equal(ctx.session.state.blocks[0].summary, SUMMARY);
        assert.equal(calls, 0);
    }, (_req, res) => { calls++; success(res); });
});

test("missing primary key skips its network call and tries the configured backup", async () => {
    const paths: string[] = [];
    await fixture(async (_base, externalSummary) => {
        new SummaryCredentialStore().set("primary", null);
        const ctx = context(externalSummary);
        const result = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.deepEqual(paths, ["/backup"]);
    }, (req, res) => { paths.push(req.url ?? ""); success(res); });
});

test("protected ranges return an idempotent no-op without a paid call", async () => {
    let calls = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        ctx.config.preserveRecentMessages = 10;
        ctx.config.preserveRecentTokens = 100_000;
        const result = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.match(result.text, /^\[Compression no-op:/);
        assert.equal(ctx.session.state.blocks.length, 0);
        assert.equal(calls, 0);
    }, (_req, res) => { calls++; success(res); });
});

test("already-folded ranges return a no-op without another paid call", async () => {
    let calls = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        const input = args(ctx);
        const first = await applyConfiguredCompression(input, ctx);
        assert.equal(first.outcome, "applied", first.text);
        const blockId = ctx.session.state.blocks[0]?.blockId;
        assert.ok(blockId);
        const again = await applyConfiguredCompression(input, ctx);
        assert.equal(again.outcome, "applied", again.text);
        assert.match(again.text, /^\[Compression no-op:/);
        assert.match(again.text, /covered by active block/);
        assert.equal(ctx.session.state.blocks.length, 1);
        assert.equal(ctx.session.state.blocks[0]?.blockId, blockId);
        assert.equal(calls, 1);
    }, (_req, res) => { calls++; success(res); });
});

test("restamped stale refs fold through the external summarizer, never under a probe summary", async () => {
    const paths: string[] = [];
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        // #4797 restamp shape: the model still cites a number vacated by the
        // ledger alignment; the map holds old-ref -> raw id (message id) of
        // the SAME message under its current label.
        ctx.session.restampSuperseded = new Map([["m00999", "history"]]);
        const result = await applyConfiguredCompression({ content: [{ startId: "m00999", endId: "m00999" }] }, ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.equal(ctx.session.state.blocks.length, 1);
        assert.equal(ctx.session.state.blocks[0].summary, SUMMARY);
        assert.deepEqual(paths, ["/primary"]);
    }, (req, res) => { paths.push(req.url ?? ""); success(res); });
});

test("dead-end restamped refs keep the specific superseded-ref refusal without a paid call", async () => {
    let calls = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        // The vacated number's raw id lost its mapping entirely — an honest
        // stale cite that translation cannot repair.
        ctx.session.restampSuperseded = new Map([["m00999", "gone"]]);
        const result = await applyConfiguredCompression({ content: [{ startId: "m00999", endId: "m00999" }] }, ctx);
        assert.equal(result.outcome, "refused");
        assert.match(result.text, /re-numbered by the ledger alignment/);
        assert.equal(ctx.session.state.blocks.length, 0);
        assert.equal(calls, 0);
    }, (_req, res) => { calls++; success(res); });
});

test("revision changes during generation discard results instead of committing a stale fold", async () => {
    let session: Session;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary); session = ctx.session;
        const result = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(result.outcome, "refused");
        assert.match(result.text, /session changed/);
        assert.equal(ctx.session.state.blocks.length, 0);
    }, (_req, res) => { markDirty(session); success(res); });
});

test("caller cancellation leaves no fold and does not dispatch the backup", async () => {
    const abort = new AbortController();
    let calls = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        const result = await applyConfiguredCompression(args(ctx), ctx, undefined, abort.signal);
        assert.equal(result.outcome, "refused");
        assert.equal(ctx.session.state.blocks.length, 0);
        assert.equal(calls, 1);
    }, (_req, res) => { calls++; abort.abort(); setTimeout(() => success(res), 10); });
});

test("external preflight uses configured summary model, not the main endpoint", async () => {
    const paths: string[] = [];
    await fixture(async (base, externalSummary) => {
        const ctx = context(externalSummary);
        ctx.config.modelContextLimit = 1000;
        ctx.session.stats.lastInputTokens = 10000;
        const result = await preflightCompress({ core: ctx.core, config: ctx.config, session: ctx.session,
            prompts: defaultPrompts, protocol: "responses", url: `${base}/main-must-not-summarize`, headers: { authorization: "Bearer wrong-main-key" },
            model: "main-model", log: () => {},
        }, ctx.messages);
        assert.ok(result.compressedRanges > 0, JSON.stringify(result));
        assert.ok(paths.length > 0);
        assert.ok(paths.every((path) => path === "/primary"));
        assert.ok(ctx.session.state.blocks[0].summary.split("\n\n").every((part) => part === SUMMARY));
    }, (req, res) => { paths.push(req.url ?? ""); success(res); });
});

test("corrupt external summary configuration warns and falls back to legacy preflight", async () => {
    const paths: string[] = [];
    await fixture(async (base, _externalSummary) => {
        // Invalid chain on the rail: the preflight fallback must warn and
        // fall back to legacy main-model summarization, never silently drop.
        const ctx = context({ enabled: true, targets: {} });
        ctx.config.modelContextLimit = 1000;
        ctx.session.stats.lastInputTokens = 10000;
        const logs: string[] = [];
        const result = await preflightCompress({ core: ctx.core, config: ctx.config, session: ctx.session,
            prompts: defaultPrompts, protocol: "responses", url: `${base}/legacy`, headers: {},
            model: "main-model", log: (_level, message) => { logs.push(message); },
        }, ctx.messages);
        assert.ok(result.compressedRanges > 0, JSON.stringify(result));
        assert.deepEqual(paths, ["/legacy"]);
        assert.ok(logs.some((message) => message.includes("configuration unavailable") && message.includes("legacy preflight")), logs.join("\n"));
    }, (req, res) => { paths.push(req.url ?? ""); success(res); });
});

test("MCP/native thin-plugin tool handler executes the same external summary contract", async () => {
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        // The handler retrieves the same session from its resident pool.
        const { getSession } = await import("../src/session.ts");
        const session = getSession(ctx.session.id);
        session.state = ctx.session.state;
        session.pluginSnapshot = ctx.messages;
        let body = "";
        const res = { writeHead: () => undefined, end: (value: unknown) => { body = String(value); } } as unknown as http.ServerResponse;
        await handlePluginTool(JSON.stringify({ conversationId: session.id, tool: "compress", args: args(ctx), nativeCaller: true }), res,
            { core: ctx.core, config: ctx.config, log: () => {} });
        const result = JSON.parse(body) as Record<string, unknown>;
        assert.equal(result.outcome, "applied", body);
        assert.equal(session.state.blocks[0].summary, SUMMARY);
    }, (_req, res) => success(res));
});

test("batch protection checks the aggregate range length instead of rejecting valid small ranges", async () => {
    let calls = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        ctx.config.compress.minCompressRange = 1000;
        ctx.messages = [
            { id: "first", role: "assistant", contentType: "text", text: "a".repeat(600) },
            { id: "second", role: "assistant", contentType: "text", text: "b".repeat(600) },
            ctx.messages[1],
        ];
        ctx.session.state = ctx.core.processTurn({ messages: ctx.messages, state: ctx.session.state, config: ctx.config, tokenCount: 1000 }).state;
        const input = { content: ["first", "second"].map((id) => ({ startId: ctx.session.state.messageRefs.byRaw[id], endId: ctx.session.state.messageRefs.byRaw[id] })) };
        const result = await applyConfiguredCompression(input, ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.equal(calls, 2);
        assert.equal(ctx.session.state.blocks.length, 2);
    }, (_req, res) => { calls++; success(res); });
});

test("external refolds index selected block ids once while preserving reference order", async (t) => {
    let sentReference: Record<string, unknown> | undefined;
    let blockIdReads = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        const count = 512;
        const selected = 384;
        ctx.messages = [
            ...Array.from({ length: count }, (_, index): CoreMessage => ({
                id: `reference-source-${index}`, role: "assistant", contentType: "text", text: `Source ${index}. ${RAW}`,
            })),
            ctx.messages[1],
        ];
        ctx.session.state = ctx.core.processTurn({ messages: ctx.messages, state: ctx.session.state, config: ctx.config, tokenCount: 200_000 }).state;
        const seeded = ctx.core.applyCompression({
            messages: ctx.messages, state: ctx.session.state, config: ctx.config,
            ranges: ctx.messages.slice(0, count).map((message, index) => ({
                startRef: ctx.session.state.messageRefs.byRaw[message.id], endRef: ctx.session.state.messageRefs.byRaw[message.id],
                summary: `Historical summary ${index}. ${SUMMARY}`, topic: `topic-${index}`,
            })),
        });
        assert.equal(seeded.result.blocksCreated, count, JSON.stringify(seeded.result));
        ctx.session.state = seeded.state;
        const lastId = seeded.state.blocks.at(-1)!.blockId;
        const retired = ctx.core.applyCompression({
            messages: ctx.messages, state: ctx.session.state, config: ctx.config,
            ranges: [{ startRef: lastId, endRef: lastId, summary: SUMMARY, topic: "retained-distillation" }],
        });
        assert.equal(retired.result.blocksCreated, 1, JSON.stringify(retired.result));
        ctx.session.state = retired.state;
        const initial = ctx.session.state;
        const selectedIds = new Set(initial.blocks.slice(0, selected).map((block) => block.blockId));
        const expected = initial.blocks.filter((block) => block.active && !selectedIds.has(block.blockId))
            .map(({ topic, summary }) => ({ topic, summary }));
        const applyCompression = ctx.core.applyCompression.bind(ctx.core);
        let preview = true;
        ctx.core = { ...ctx.core, applyCompression(input) {
            const result = applyCompression(input);
            if (!preview) return result;
            preview = false;
            for (const block of result.state.blocks) {
                if (block.summary.startsWith("external-probe-")) block.directBlockIds = new Proxy(block.directBlockIds, {
                    get(target, key, receiver) {
                        if (typeof key === "string" && /^\d+$/.test(key)) blockIdReads++;
                        return Reflect.get(target, key, receiver);
                    },
                });
            }
            return result;
        } };

        const result = await applyConfiguredCompression({ content: [{
            startId: initial.blocks[0].blockId, endId: initial.blocks[selected - 1].blockId, summary: "Retain the selected historical work.",
        }] }, ctx);

        assert.equal(result.outcome, "applied", result.text);
        assert.deepEqual(sentReference?.otherSummaries, expected);
        assert.deepEqual(sentReference?.currentContext, ctx.messages.slice(-5).map(({ role, text }) => ({ role, text })));
        assert.equal(sentReference?.submittedSummaryHint, "Retain the selected historical work.");
        t.diagnostic(`${blockIdReads} selected-block-id visits for ${count} source blocks`);
        assert.ok(blockIdReads <= count * 8, `selected block ids were visited ${blockIdReads} times for ${count} source blocks`);
    }, (_req, res, body) => {
        const payload = JSON.parse((body.input as Array<{ content: string }>)[0].content) as { reference: string };
        sentReference = JSON.parse(payload.reference) as Record<string, unknown>;
        success(res);
    });
});

test("inline restore refolds the original block even when originals have left the wire view", async () => {
    let calls = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        const input = args(ctx);
        await applyConfiguredCompression(input, ctx);
        const blockId = ctx.session.state.blocks[0].blockId;
        resolveDecompress({ blockId, full: true }, ctx);
        assert.equal(ctx.session.state.blocks[0].restoredInline, true);
        ctx.messages = [];
        ctx.compressMessages = [];
        const result = await applyConfiguredCompression(input, ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.equal(calls, 2);
        assert.equal(ctx.session.state.blocks.length, 1);
        assert.equal(ctx.session.state.blocks[0].blockId, blockId);
        assert.notEqual(ctx.session.state.blocks[0].restoredInline, true);
        assert.match(ctx.session.state.blocks[0].compressCallId ?? "", /^external-summary-/);
    }, (_req, res) => { calls++; success(res); });
});

test("a summary below the kernel minimum fails over instead of blocking the backup", async () => {
    const paths: string[] = [];
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        const result = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.deepEqual(paths, ["/primary", "/backup"]);
        assert.equal(ctx.session.state.blocks[0].summary, SUMMARY);
    }, (req, res) => {
        paths.push(req.url ?? "");
        if (req.url === "/primary") res.end(JSON.stringify({ status: "completed", output_text: "ok" }));
        else success(res);
    });
});

test("broken configuration cannot silently switch back to the supplied main-model summary", async () => {
    await fixture(async () => {
        // Invalid chain on the rail: refuse instead of silently switching
        // back to the supplied main-model summary.
        const ctx = context({ enabled: true, targets: {} });
        const result = await applyConfiguredCompression(args(ctx, SUMMARY), ctx);
        assert.equal(result.outcome, "refused");
        assert.match(result.text, /configuration is invalid/);
        assert.equal(ctx.session.state.blocks.length, 0);
    }, (_req, res) => { assert.fail("invalid configuration must not dispatch"); res.end(); });
});

test("external summary keeps its authoritative anchor despite an echoed hint call", async () => {
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        ctx.session.meta.summaryInstructions = "PACK_SENTINEL preserve exact historical paths and pending tasks";
        await applyConfiguredCompression(args(ctx, "non-authoritative hint"), ctx, "client-call");
        const block = ctx.session.state.blocks[0];
        const anchor: CoreMessage = { id: `acp_summary_${block.blockId}`, role: "system", contentType: "text", text: block.summary };
        const call: CoreMessage = { id: "call", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "client-call", text: JSON.stringify(args(ctx)) };
        assert.ok(stripKernelSummaries([anchor, call], ctx.session.state).some((message) => message.id === anchor.id));
    }, (_req, res, body) => {
        assert.ok(JSON.stringify(body).includes("PACK_SENTINEL"));
        assert.ok(JSON.stringify(body).includes("[m00001]"));
        success(res);
    });
});

test("four JSON response rewriters execute independent compression with optional summary", async () => {
    await fixture(async (_base, externalSummary) => {
        const cases = [
            (ctx: RewriteCtx) => rewriteJsonResponseAsync({ content: [{ type: "tool_use", id: "call", name: "compress", input: args(ctx) }] }, ctx),
            (ctx: RewriteCtx) => rewriteOpenaiJsonResponseAsync({ choices: [{ message: { role: "assistant", tool_calls: [{ id: "call", type: "function", function: { name: "compress", arguments: JSON.stringify(args(ctx)) } }] }, finish_reason: "tool_calls" }] }, ctx),
            (ctx: RewriteCtx) => rewriteResponsesJsonResponseAsync({ output: [{ type: "function_call", call_id: "call", name: "compress", arguments: JSON.stringify(args(ctx)) }] }, ctx),
            (ctx: RewriteCtx) => rewriteGoogleJsonResponseAsync({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "compress", args: args(ctx) } }] } }] }, ctx),
        ];
        for (const rewrite of cases) {
            const ctx = context(externalSummary);
            await rewrite(ctx);
            assert.equal(ctx.session.state.blocks[0]?.summary, SUMMARY);
        }
    }, (_req, res) => success(res));
});

test("saturated pool drops every batch before dispatch: preflight reports calls>0, attempts=0 (#2662)", async () => {
    let endpointCalls = 0;
    await fixture(async (_base, externalSummary) => {
        const rail = { ...externalSummary, budget: { totalTimeoutMs: 200, targetTimeoutMs: 200 } };
        const ctx = context(rail);
        // Saturate the process-wide pool: four holders keep every permit busy
        // well past the victim plan's 200ms batch deadline, so its batches die
        // in the queue before any candidate call dispatches.
        const holders = [0, 1, 2, 3].map(() => _executorForTest.executeBatch(
            [{ content: "pool holder", instructions: "hold the permit" }],
            [{ summarize: () => new Promise<string>((resolve) => setTimeout(() => resolve("held"), 1500)) }],
            { totalTimeoutMs: 30_000, targetTimeoutMs: 20_000, maxSummaryBytes: 65536 }));
        try {
            const plan = configuredSummaryPlan(rail);
            assert.ok(plan, "rail settings must build a plan");
            ctx.config.modelContextLimit = 1000;
            ctx.session.stats.lastInputTokens = 10000;
            const result = await preflightCompress({ core: ctx.core, config: ctx.config, session: ctx.session,
                prompts: defaultPrompts, protocol: "responses", url: `${_base}/main-must-not-summarize`, headers: {},
                model: "main-model", log: () => {}, externalSummary: plan }, ctx.messages);
            assert.equal(result.compressedRanges, 0, JSON.stringify(result.externalDispatch));
            assert.ok(result.externalDispatch && result.externalDispatch.calls > 0, "batches were submitted");
            assert.equal(result.externalDispatch?.attempts, 0, "no candidate call may have dispatched");
            assert.equal(externalQueueDroppedAll(result.externalDispatch), true, "the drop shape must be distinguishable from a provider failure");
        } finally {
            await Promise.all(holders); // release the shared pool for later tests
        }
    }, (_req, res) => { endpointCalls++; success(res); });
    assert.equal(endpointCalls, 0, "a pure queue-drop must not touch the summary endpoint");
});

test("active compression queue drops do not arm the external service breaker", async () => {
    let endpointCalls = 0;
    await fixture(async (_base, externalSummary) => {
        const ctx = context({ ...externalSummary, budget: { totalTimeoutMs: 100, targetTimeoutMs: 100 } });
        const holders = [0, 1, 2, 3].map(() => _executorForTest.executeBatch(
            [{ content: "pool holder", instructions: "hold the permit" }],
            [{ summarize: () => new Promise<string>((resolve) => setTimeout(() => resolve("held"), 1500)) }],
            { totalTimeoutMs: 30_000, targetTimeoutMs: 20_000, maxSummaryBytes: 65536 }));
        try {
            for (let index = 0; index < 3; index++) {
                assert.equal((await applyConfiguredCompression(args(ctx), ctx)).outcome, "refused");
            }
            assert.equal(endpointCalls, 0);
            assert.equal(ctx.session.metadata.compressFailStreak, undefined);
            assert.equal(ctx.session.metadata.compressFailKeys, undefined);
        } finally {
            await Promise.all(holders);
        }
        assert.equal((await applyConfiguredCompression(args(ctx), ctx)).outcome, "applied");
        assert.equal(endpointCalls, 1, "released queue must allow compression without a config change");
    }, (_req, res) => { endpointCalls++; success(res); });
});

test("a dispatched-but-failing attempt is NOT a queue drop: attempts>0 keeps the backoff armable (#2662)", async () => {
    _setSummaryRetryDelayForTest(0);
    await fixture(async (_base, externalSummary) => {
        const ctx = context({ ...externalSummary, budget: { totalTimeoutMs: 5000, targetTimeoutMs: 5000 } });
        ctx.config.modelContextLimit = 1000;
        ctx.session.stats.lastInputTokens = 10000;
        const result = await preflightCompress({ core: ctx.core, config: ctx.config, session: ctx.session,
            prompts: defaultPrompts, protocol: "responses", url: `${_base}/main-must-not-summarize`, headers: {},
            model: "main-model", log: () => {} }, ctx.messages);
        assert.equal(result.compressedRanges, 0);
        assert.ok(result.externalDispatch && result.externalDispatch.calls > 0, "batches were submitted");
        assert.ok((result.externalDispatch?.attempts ?? 0) >= 1, `attempts were made and failed: ${JSON.stringify(result.externalDispatch)}`);
        assert.equal(externalQueueDroppedAll(result.externalDispatch), false, "provider failures must stay backoff-eligible");
    }, (_req, res) => { res.writeHead(503); res.end("private-provider-error"); });
});

test("externalQueueDroppedAll truth table (#2662)", () => {
    assert.equal(externalQueueDroppedAll(undefined), false, "no chain ran → classic policy untouched");
    assert.equal(externalQueueDroppedAll({ calls: 0, attempts: 0 }), false, "nothing submitted → nothing dropped");
    assert.equal(externalQueueDroppedAll({ calls: 1, attempts: 0 }), true);
    assert.equal(externalQueueDroppedAll({ calls: 3, attempts: 0 }), true);
    assert.equal(externalQueueDroppedAll({ calls: 2, attempts: 1 }), false, "any dispatched attempt proves the pool let work through");
    assert.equal(externalQueueDroppedAll({ calls: 5, attempts: 5 }), false);
});

test("mode-aware tool schemas relax summary only when enabled without mutating constants", () => {
    const toolSets: readonly (readonly unknown[])[] = [BILI_ACP_TOOLS_ANTHROPIC, BILI_ACP_TOOLS_OPENAI, BILI_ACP_TOOLS_RESPONSES, BILI_ACP_TOOLS_GOOGLE];
    for (const tools of toolSets) {
        const original = JSON.stringify(tools);
        const adapted = JSON.stringify(withExternalSummaryTools(tools, true));
        assert.ok(adapted.includes("non-authoritative hint"));
        assert.equal(JSON.stringify(tools), original);
        assert.equal(JSON.stringify(withExternalSummaryTools(tools, false)), original);
    }
});

test("external refold inlines an overlapping active summary instead of re-expanding its covered history", async () => {
    let sentSource: string | undefined;
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        ctx.config.compress.minCompressRange = 100;
        const messages: CoreMessage[] = [
            { id: "overlap-a", role: "assistant", contentType: "text", text: "RAWTEXT-ALPHA " + RAW },
            { id: "overlap-b", role: "assistant", contentType: "text", text: "RAWTEXT-BETA " + RAW },
            { id: "overlap-c", role: "assistant", contentType: "text", text: "RAWTEXT-GAMMA " + RAW },
            { id: "overlap-user", role: "user", contentType: "text", text: "Current task: finish tests without deployment." },
        ];
        ctx.messages = messages;
        ctx.session.state = ctx.core.processTurn({ messages, state: ctx.session.state, config: ctx.config, tokenCount: 10000 }).state;
        const refA = ctx.session.state.messageRefs.byRaw["overlap-a"];
        const refB = ctx.session.state.messageRefs.byRaw["overlap-b"];
        const refC = ctx.session.state.messageRefs.byRaw["overlap-c"];
        // Seed one ACTIVE block over a..b, then fold b..c: b is covered by the
        // block but the block is not consumed, so the new block's
        // directBlockIds does not name it. One tier up must still show the
        // block summary, not the raw covered text.
        const seeded = ctx.core.applyCompression({ messages, state: ctx.session.state, config: ctx.config,
            ranges: [{ startRef: refA, endRef: refB, summary: "SEED-SUMMARY: keep the alpha plan, the exact file src/example.ts:27, the error E_TEST, and the constraint not to deploy" }] });
        assert.equal(seeded.result.blocksCreated, 1, JSON.stringify(seeded.result));
        ctx.session.state = seeded.state;
        const result = await applyConfiguredCompression({ content: [{ startId: refB, endId: refC }] }, ctx);
        if (sentSource === undefined) throw new Error(`no summary work dispatched: ${result.outcome} ${result.text}`);
        assert.ok(sentSource.includes("SEED-SUMMARY: keep the alpha plan, the exact file src/example.ts:27, the error E_TEST, and the constraint not to deploy"), "the overlapping active summary rides one tier up");
        assert.ok(!sentSource.includes("RAWTEXT-BETA"), "covered raw history is not re-expanded");
        assert.ok(sentSource.includes("RAWTEXT-GAMMA"), "the newly selected message is still in full");
    }, (_req, res, body) => {
        const input = (body.input as Array<{ content: string }>)[0]!;
        const payload = JSON.parse(input.content) as { content: string };
        sentSource = payload.content;
        success(res);
    });
});
