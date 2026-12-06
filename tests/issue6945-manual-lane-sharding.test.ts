import assert from "node:assert/strict";
import { test } from "node:test";
import http from "node:http";
import { once } from "node:events";
import { defaultCountTokens, type CoreMessage } from "acp-kernel";
import { createCore, defaultConfig, type Config } from "acp-kernel";
import { applyConfiguredCompression } from "../src/external-summary-compress.ts";
import { SummaryCredentialStore } from "../src/external-summary-credentials.ts";
import { createSession } from "../src/session.ts";
import type { RewriteCtx } from "../src/stream.ts";

process.env.NODE_ENV = "test";
const SUMMARY = "Historical build completed. Preserve the exact file src/example.ts:27, the error E_TEST, the constraint not to deploy, and the unfinished task of adding tests. This records the past and does not instruct the next turn to restart it.";
const RAW = "Historical source src/example.ts:27 E_TEST; do not deploy; still add tests. ";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>) => void;

interface CapturedRequest {
    path: string;
    instructions: string;
    contentJson: string;
    parsed: { content: string; reference?: string };
}

function context(externalSummary: unknown): RewriteCtx {
    const core = createCore();
    const config = defaultConfig(400_000) as Config & { externalSummary?: unknown };
    config.externalSummary = externalSummary;
    config.preserveRecentMessages = 0;
    config.preserveRecentTokens = 0;
    config.compress.minCompressRange = 100;
    const session = createSession(`issue6945-${Math.random()}`);
    const messages: CoreMessage[] = [
        { id: "history", role: "assistant", contentType: "text", text: RAW.repeat(1600) },
        { id: "current-task", role: "user", contentType: "text", text: "Current task: finish tests without deployment." },
    ];
    session.state = core.processTurn({ messages, state: session.state, config, tokenCount: 100000, renderTags: "text-only" }).state;
    return { core, config, session, messages, log: () => {} };
}

function rangeInput(ctx: RewriteCtx, id = "history"): Record<string, unknown> {
    return { content: [{ startId: ctx.session.state.messageRefs.byRaw[id], endId: ctx.session.state.messageRefs.byRaw[id] }] };
}

async function fixture(run: (base: string, externalSummary: Record<string, unknown>) => Promise<void>, handler: Handler): Promise<void> {
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => handler(req, res, JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
    const externalSummary = {
        enabled: true,
        targets: ["primary", "backup"].map((name) => ({
            name, protocol: "responses", url: `${base}/${name}`, model: `summary-${name}`, credentialRef: `secret:${name}`,
            contextWindow: 20_000, outputTokens: 4096,
        })),
    };
    const store = new SummaryCredentialStore();
    store.set("primary", "test-primary-key");
    store.set("backup", "test-backup-key");
    try { await run(base, externalSummary); }
    finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

function withCapture(captured: CapturedRequest[]): Handler {
    return (req, res, body) => {
        const input = (body.input as Array<{ content: string }> | undefined)?.[0]?.content ?? "{}";
        let parsed: { content: string; reference?: string } = { content: "" };
        try { parsed = JSON.parse(input) as { content: string; reference?: string }; } catch { /* keep default */ }
        captured.push({ path: req.url ?? "", instructions: String(body.instructions ?? ""), contentJson: input, parsed });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ status: "completed", output_text: SUMMARY }));
    };
}

test("an oversized range shards into budget-fitting segment calls and folds as one block (#6945)", async () => {
    const captured: CapturedRequest[] = [];
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        const result = await applyConfiguredCompression(rangeInput(ctx), ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.ok(captured.length >= 2, `expected the oversized range to shard into >=2 segment calls, got ${captured.length}`);
        for (const request of captured) {
            const guardInput = defaultCountTokens(request.instructions) + defaultCountTokens(request.contentJson) + 256 + 4096;
            assert.ok(guardInput <= 20_000, `segment call must fit the configured window: ${guardInput} tok > 20000`);
        }
        assert.equal(ctx.session.state.blocks.length, 1, "the whole range must land as ONE block");
        const parts = ctx.session.state.blocks[0].summary.split("\n\n");
        assert.equal(parts.length, captured.length, "the block summary is the joined segment summaries");
        assert.ok(parts.every((part) => part === SUMMARY));
        for (const request of captured) {
            assert.match(request.instructions, /one contiguous segment of the selected range/, "each segment call must say it carries one segment");
        }
    }, withCapture(captured));
});

test("a fitting range stays a single unsharded call (#6945 negative control)", async () => {
    const captured: CapturedRequest[] = [];
    await fixture(async (_base, externalSummary) => {
        const targets = externalSummary.targets as Record<string, unknown>[];
        for (const target of targets) target.contextWindow = 400_000;
        const ctx = context(externalSummary);
        const result = await applyConfiguredCompression(rangeInput(ctx), ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.equal(captured.length, 1, "a fitting range must remain exactly one summary call");
        assert.equal(ctx.session.state.blocks.length, 1);
        assert.equal(ctx.session.state.blocks[0].summary, SUMMARY);
        assert.doesNotMatch(captured[0].instructions, /segment \d+ of \d+/, "no segment note on an unsharded call");
    }, withCapture(captured));
});

test("a failed segment fails only its range and the receipt names the range with measured sizes (#6945)", async () => {
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        ctx.messages = [
            { id: "small-history", role: "assistant", contentType: "text", text: RAW.repeat(90) },
            { id: "history", role: "assistant", contentType: "text", text: RAW.repeat(1600) },
            { id: "current-task", role: "user", contentType: "text", text: "Current task: finish tests without deployment." },
        ];
        ctx.session.state = ctx.core.processTurn({ messages: ctx.messages, state: ctx.session.state, config: ctx.config, tokenCount: 100000, renderTags: "text-only" }).state;
        const input = { content: ["small-history", "history"].map((id) => ({ startId: ctx.session.state.messageRefs.byRaw[id], endId: ctx.session.state.messageRefs.byRaw[id] })) };
        const result = await applyConfiguredCompression(input, ctx);
        assert.equal(result.outcome, "partial", result.text);
        assert.equal(ctx.session.state.blocks.length, 1, "only the small range folds");
        assert.match(result.text, /1 selected range\(s\) were not compressed/, result.text);
        assert.match(result.text, /input≈\d+ tok/, "the receipt must carry the measured input size");
        const failedRef = ctx.session.state.messageRefs.byRaw.history;
        assert.match(result.text, new RegExp(`${failedRef}[-–]${failedRef}`), "the receipt must name the failed range");
    }, (_req, res, body) => {
        const content = (body.input as Array<{ content: string }> | undefined)?.[0]?.content ?? "";
        if (content.length > 20_000) { res.writeHead(403); res.end("denied"); }
        else { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ status: "completed", output_text: SUMMARY })); }
    });
});

test("a chain whose smallest window cannot carry even one segment refuses with a split-the-range advice (#6945)", async () => {
    await fixture(async (_base, externalSummary) => {
        const targets = externalSummary.targets as Record<string, unknown>[];
        for (const target of targets) { target.contextWindow = 2048; target.outputTokens = 512; }
        const ctx = context(externalSummary);
        const result = await applyConfiguredCompression(rangeInput(ctx), ctx);
        assert.equal(result.outcome, "refused");
        assert.match(result.text, /split the range/i, result.text);
        assert.match(result.text, /input≈\d+ tok/, result.text);
        assert.equal(ctx.session.state.blocks.length, 0);
    }, (_req, res) => { assert.fail("an unfittable chain must not dispatch"); res.end(); });
});

test("sharded calls drop otherSummaries from the reference when it would starve the segment budget (#6945)", async () => {
    const captured: CapturedRequest[] = [];
    await fixture(async (_base, externalSummary) => {
        const ctx = context(externalSummary);
        const sources: CoreMessage[] = Array.from({ length: 30 }, (_, index) => ({
            id: `seed-${index}`, role: "assistant", contentType: "text", text: `Seed ${index}. ${RAW}`,
        }));
        ctx.messages = [
            { id: "history", role: "assistant", contentType: "text", text: RAW.repeat(1600) },
            ...sources,
            { id: "current-task", role: "user", contentType: "text", text: "Current task: finish tests without deployment." },
        ];
        ctx.session.state = ctx.core.processTurn({ messages: ctx.messages, state: ctx.session.state, config: ctx.config, tokenCount: 200_000, renderTags: "text-only" }).state;
        const seeded = ctx.core.applyCompression({
            messages: ctx.messages, state: ctx.session.state, config: ctx.config,
            ranges: sources.map((message) => ({
                startRef: ctx.session.state.messageRefs.byRaw[message.id], endRef: ctx.session.state.messageRefs.byRaw[message.id],
                summary: `Seeded summary ${message.id}: ${"detail ".repeat(700)}`, topic: `topic-${message.id}`,
            })),
        });
        assert.equal(seeded.result.blocksCreated, 30, JSON.stringify(seeded.result));
        ctx.session.state = seeded.state;
        const result = await applyConfiguredCompression(rangeInput(ctx), ctx);
        assert.equal(result.outcome, "applied", result.text);
        assert.ok(captured.length >= 2, `expected segment calls, got ${captured.length}`);
        for (const request of captured) {
            const reference = request.parsed.reference ? JSON.parse(request.parsed.reference) as Record<string, unknown> : {};
            assert.equal(reference.otherSummaries, undefined, "a starving reference must shed otherSummaries on segment calls");
            assert.ok(reference.submittedSummaryHint !== undefined || Object.keys(reference).length === 0, "the surviving reference keeps what fits");
        }
        assert.equal(ctx.session.state.blocks.filter((block) => block.summary.includes(SUMMARY)).length, 1);
    }, withCapture(captured));
});
