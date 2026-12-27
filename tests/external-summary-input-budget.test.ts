// External-summary input budget: the read-only reference is trimmed to fit a
// target's input budget instead of failing the range, and a range whose content
// alone cannot fit is refused as a range problem (repeat guard + plain loop
// breaker), not counted as an outage of the summary service.
import assert from "node:assert/strict";
import { test } from "node:test";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore, defaultConfig, type Config, type CoreMessage } from "acp-kernel";
import { EXTERNAL_SUMMARY_INPUT_BUDGET, ExternalSummaryExecutor, SummaryInputBudgetError } from "../src/external-summary.ts";
import { applyConfiguredCompression } from "../src/external-summary-compress.ts";
import { SummaryCredentialStore } from "../src/external-summary-credentials.ts";
import { createSession } from "../src/session.ts";
import type { RewriteCtx } from "../src/stream.ts";
import { rmrf } from "./tmp-rm.ts";

process.env.NODE_ENV = "test";

const SUMMARY = "Historical build completed. Preserve src/example.ts:27, error E_TEST, the no-deploy constraint, and the unfinished testing task.";
const RAW = "Historical source src/example.ts:27 E_TEST; do not deploy; still add tests. ".repeat(90);
const OVER_BUDGET_MESSAGE = `${EXTERNAL_SUMMARY_INPUT_BUDGET}: the selected content and required prompt exceed the summary targets' input budgets`;

function context(settings: unknown, history: string, currentTask: string): RewriteCtx {
    const core = createCore();
    const config = defaultConfig(400_000) as Config & { externalSummary?: unknown };
    config.externalSummary = settings;
    config.preserveRecentMessages = 0;
    config.preserveRecentTokens = 0;
    config.compress.minCompressRange = 100;
    const session = createSession(`input-budget-${Math.random()}`);
    const messages: CoreMessage[] = [
        { id: "history", role: "assistant", contentType: "text", text: history },
        { id: "current-task", role: "user", contentType: "text", text: currentTask },
    ];
    session.state = core.processTurn({ messages, state: session.state, config, tokenCount: 10000, renderTags: "text-only" }).state;
    return { core, config, session, messages, log: () => {} };
}

function args(ctx: RewriteCtx): Record<string, unknown> {
    const ref = ctx.session.state.messageRefs.byRaw.history;
    return { content: [{ startId: ref, endId: ref }] };
}

async function withSummarizer(contextWindow: number, run: (settings: unknown, bodies: Record<string, unknown>[]) => Promise<void>): Promise<void> {
    const bodies: Record<string, unknown>[] = [];
    const root = mkdtempSync(join(tmpdir(), "bili-input-budget-"));
    const previous = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = join(root, "config.json");
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ choices: [{ message: { content: SUMMARY }, finish_reason: "stop" }] }));
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
    new SummaryCredentialStore().set("primary", "test-primary-key");
    const settings = { enabled: true, targets: [{ name: "primary", protocol: "openai", url: `${base}/v1/chat/completions`, model: "summary-primary", credentialRef: "secret:primary", contextWindow, outputTokens: 1024 }] };
    try {
        await run(settings, bodies);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (previous === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = previous;
        rmrf(root);
    }
}

function userContent(body: Record<string, unknown>): { content: string; reference?: string } {
    const messages = body.messages as { role: string; content: string }[];
    return JSON.parse(messages[messages.length - 1].content) as { content: string; reference?: string };
}

test("an oversized read-only reference is trimmed to the target budget; content is sent whole", async () => {
    const currentTask = "Current task: finish tests without deployment. " + "background detail ".repeat(6000);
    await withSummarizer(16_000, async (settings, bodies) => {
        const ctx = context(settings, RAW, currentTask);
        const result = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.equal(bodies.length, 1);
        const sent = userContent(bodies[0]);
        assert.ok(sent.content.includes(RAW.trim().slice(0, 200)), "content is untouched");
        const reference = JSON.parse(sent.reference ?? "{}") as { truncated?: string[]; currentContext: { text: string }[] };
        assert.ok(reference.truncated?.includes("currentContext"), String(reference.truncated));
        assert.ok(reference.currentContext[0].text.startsWith("[truncated]\n"), "the newest context keeps its tail");
        assert.ok(JSON.stringify(bodies[0]).length < currentTask.length, "the request no longer carries the whole reference");
    });
});

test("a reference that fits is sent untrimmed", async () => {
    await withSummarizer(400_000, async (settings, bodies) => {
        const ctx = context(settings, RAW, "Current task: finish tests without deployment.");
        const result = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(result.outcome, "applied", result.text);
        const reference = JSON.parse(userContent(bodies[0]).reference ?? "{}") as Record<string, unknown>;
        assert.equal(reference.truncated, undefined);
        assert.deepEqual(reference.currentContext, [{ role: "user", text: "Current task: finish tests without deployment." }]);
    });
});

test("content over every target's input budget is refused as a range problem, not a summarizer outage", async () => {
    const history = RAW.repeat(12);
    await withSummarizer(4_096, async (settings, bodies) => {
        const ctx = context(settings, history, "Current task: finish tests without deployment.");
        const first = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(first.outcome, "refused");
        assert.equal(first.reason, EXTERNAL_SUMMARY_INPUT_BUDGET, first.text);
        assert.ok(first.text.includes(OVER_BUDGET_MESSAGE), first.text);
        assert.ok(!first.text.includes("all configured external summary candidates failed"), first.text);
        const second = await applyConfiguredCompression(args(ctx), ctx);
        assert.ok(second.text.includes("you have now requested this exact spec 2 time(s)"), second.text);
        const third = await applyConfiguredCompression(args(ctx), ctx);
        assert.ok(!third.text.includes("External summary requests are paused"), third.text);
        const fourth = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(fourth.reason, EXTERNAL_SUMMARY_INPUT_BUDGET, "the external-summary pause does not arm on budget refusals");
        assert.equal(bodies.length, 0, "an over-budget request never reaches the summarizer");
    });
});

test("only a SummaryInputBudgetError marks an attempt with the input-budget code", async () => {
    const executor = new ExternalSummaryExecutor(1);
    const budget = { totalTimeoutMs: 2000, targetTimeoutMs: 1000, maxSummaryBytes: 10_000 };
    const work = { content: "x".repeat(100), instructions: "summarize" };
    const over = await executor.execute(work, [{ summarize: async () => { throw new SummaryInputBudgetError(5000, 4000); } }], budget);
    assert.deepEqual(over.attempts, [{ targetIndex: 0, outcome: "error", detail: "External summary input exceeds the target context budget (input≈5000tok, limit=4000tok)", code: EXTERNAL_SUMMARY_INPUT_BUDGET }]);
    const other = await executor.execute(work, [{ summarize: async () => { throw new Error("External summary response is empty"); } }], budget);
    assert.deepEqual(other.attempts, [{ targetIndex: 0, outcome: "error", detail: "External summary response is empty" }]);
});
