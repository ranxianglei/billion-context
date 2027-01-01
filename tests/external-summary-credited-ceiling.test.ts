import assert from "node:assert/strict";
import { test } from "node:test";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCore, defaultConfig, type Config, type CoreMessage } from "acp-kernel";
import { applyConfiguredCompression } from "../src/external-summary-compress.ts";
import { SummaryCredentialStore } from "../src/external-summary-credentials.ts";
import { createSession } from "../src/session.ts";
import type { RewriteCtx } from "../src/stream.ts";
import { rmrf } from "./tmp-rm.ts";

process.env.NODE_ENV = "test";

const SUMMARY = "Historical build completed. Preserve src/example.ts:27, error E_TEST, the no-deploy constraint, and the unfinished testing task.";

function context(settings: unknown, rawRepeat: number): RewriteCtx {
    const core = createCore();
    const config = defaultConfig(400_000) as Config & { externalSummary?: unknown };
    config.externalSummary = settings;
    config.preserveRecentMessages = 0;
    config.preserveRecentTokens = 0;
    config.compress.minCompressRange = 100;
    config.compress.maxSummaryLength = 200_000;
    const session = createSession(`credited-ceiling-${Math.random()}`);
    const messages: CoreMessage[] = [
        { id: "history", role: "assistant", contentType: "text", text: "Historical source src/example.ts:27 E_TEST; do not deploy. ".repeat(rawRepeat) },
        { id: "current-task", role: "user", contentType: "text", text: "Current task: finish tests without deployment." },
    ];
    session.state = core.processTurn({ messages, state: session.state, config, tokenCount: 10000, renderTags: "text-only" }).state;
    return { core, config, session, messages, log: () => {} };
}

async function withSummarizer<T>(run: (settings: unknown, bodies: string[]) => Promise<T>): Promise<T> {
    const bodies: string[] = [];
    const root = mkdtempSync(join(tmpdir(), "bili-credited-ceiling-"));
    const previous = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = join(root, "config.json");
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            bodies.push(Buffer.concat(chunks).toString("utf8"));
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ status: "completed", output_text: SUMMARY }));
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
    const store = new SummaryCredentialStore();
    store.set("primary", "test-primary-key");
    const settings = { enabled: true, targets: [{ name: "primary", protocol: "responses", url: `${base}/primary`, model: "summary-primary", credentialRef: "secret:primary" }] };
    try { return await run(settings, bodies); }
    finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (previous === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = previous;
        rmrf(root);
    }
}

const args = (ctx: RewriteCtx) => ({ content: [{ startId: ctx.session.state.messageRefs.byRaw.history, endId: ctx.session.state.messageRefs.byRaw.history }] });

// The net-shrink gate credits the span's own mass; the summarizer must be told that number,
// not the flat maxSummaryLength, or it can write a summary the gate refuses after the fact.
test("the external summarizer's length budget is the credited span mass, not the flat cap", async () => {
    await withSummarizer(async (settings, bodies) => {
        const raw = "Historical source src/example.ts:27 E_TEST; do not deploy. ".length * 400;
        const ctx = context(settings, 400);
        const result = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(result.outcome, "applied", result.text);
        const stated = Number(/AT MOST (\d+) characters/.exec(bodies[0])?.[1]);
        assert.ok(stated > 0 && stated < raw, `budget ${stated} must sit below the span's ${raw} chars`);
        assert.ok(stated > raw * 0.8, `budget ${stated} should track the span, not collapse`);
    });
});

test("a span too small to shrink below the summary floor is refused before any summary is requested", async () => {
    await withSummarizer(async (settings, bodies) => {
        const ctx = context(settings, 3);
        ctx.config.compress.minSummaryLength = 5_000;
        const result = await applyConfiguredCompression(args(ctx), ctx);
        assert.equal(result.outcome, "refused");
        assert.match(result.text, /no room to shrink/);
        assert.equal(bodies.length, 0, "the summarizer must not be called");
        assert.equal(ctx.session.state.blocks.length, 0);
    });
});
