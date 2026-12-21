// #7060 — the omp lane's compaction takeover and its degradation path.
//
// The omp lane cancels the host's auto compaction whenever bili "owns" the
// conversation. On this lane the host's own compaction is the ONLY thing
// that rewrites the host's message array (bili folds the outbound wire
// view), so a cancel taken while bili's fold is NOT holding the session
// inside the window leaves the host with no compaction path at all: the
// history grows past the window and the session becomes unusable (the
// reported 500366/500000 overflow).
//
// The takeover therefore needs TWO kinds of evidence:
//   - carriage: the proxy actually carries this conversation (#1382/#1383,
//     and #7076 for the omp identity-stamp half);
//   - soundness: bili's own view of the conversation (`contextTokens` vs
//     `contextLimit` on the status route) is still inside the window —
//     otherwise bili's fold is not holding it and the host must own this
//     fold ("a surviving native pass is safe (#395), a wrong cancel
//     overflows the session").
//
// The pi lane is deliberately untouched: its fold rides the ACP tool
// round-trip, so its host-visible context follows the proxy's view.

import assert from "node:assert";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";

// Keep ambient machine state out of the lane (same isolation as
// tests/plugin-agent.test.ts): a leaked BILLION_CONTEXT_PROXY would resolve
// a REAL proxy, and a real ~/.pi home would carry real delegate config.
const realHome = process.env.HOME;
const realProxyEnv = process.env.BILLION_CONTEXT_PROXY;
const realConfigFileEnv = process.env.BILI_CONFIG_FILE;
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "bc-issue7060-"));
delete process.env.BILLION_CONTEXT_PROXY;
process.env.BILI_CONFIG_FILE = path.join(process.env.HOME!, "billion-context.json");
fs.writeFileSync(process.env.BILI_CONFIG_FILE, JSON.stringify({ pi: { commands: true } }));
process.on("exit", () => {
    try { fs.rmSync(process.env.HOME!, { recursive: true, force: true }); } catch { /* best effort */ }
    process.env.HOME = realHome;
    if (realProxyEnv !== undefined) process.env.BILLION_CONTEXT_PROXY = realProxyEnv;
    if (realConfigFileEnv !== undefined) process.env.BILI_CONFIG_FILE = realConfigFileEnv;
    else delete process.env.BILI_CONFIG_FILE;
});

import { createBiliPlugin } from "../src/agent/pi.ts";

function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
    const saved = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(vars)) {
        saved.set(k, process.env[k]);
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    return Promise.resolve(fn()).finally(() => {
        for (const [k, v] of saved) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
}

type FakePi = {
    events: Map<string, (event: unknown, ctx: unknown) => unknown>;
    tools: Array<{ name: string }>;
    on: (event: string, handler: (event: never, ctx: never) => unknown) => void;
    registerTool: (tool: { name: string }) => void;
    registerCommand: (name: string, options: unknown) => void;
};

function makeFakePi(): FakePi {
    const events = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const tools: Array<{ name: string }> = [];
    return {
        events,
        tools,
        on: (event, handler) => {
            const h = handler as (event: unknown, ctx: unknown) => unknown;
            const prev = events.get(event);
            events.set(event, prev ? ((e, c) => { const r = prev(e, c); return r instanceof Promise ? r.then(() => h(e, c)) : h(e, c); }) : h);
        },
        registerTool: (tool) => {
            const i = tools.findIndex((t) => t.name === tool.name);
            if (i >= 0) tools[i] = tool;
            else tools.push(tool);
        },
        registerCommand: () => { /* not used here */ },
    };
}

type StatusPayload = Record<string, unknown> | undefined;

type FakeProxy = {
    origin: string;
    statusReads: Array<{ conversationId: string }>;
    close(): Promise<void>;
};

/** A proxy whose status route answers one payload per conversation id (an
 * undefined payload = 404 "unknown plugin conversation"). `delayMs` holds a
 * conversation's answer back, so two calls can be in flight at once. */
async function startProxy(statusFor: (conversationId: string) => StatusPayload, delayMs: (conversationId: string) => number = () => 0): Promise<FakeProxy> {
    const statusReads: FakeProxy["statusReads"] = [];
    const server = http.createServer(async (req, res) => {
        const url = req.url ?? "";
        if (url.startsWith("/__bili/plugin/status")) {
            const query = url.slice(url.indexOf("?") + 1);
            const conversationId = new URLSearchParams(query).get("conversationId") ?? "";
            statusReads.push({ conversationId });
            const payload = statusFor(conversationId);
            const delay = delayMs(conversationId);
            if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
            if (payload === undefined) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "unknown plugin conversation" }));
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, ...payload }));
            return;
        }
        if (url === "/__bili/plugin/manifest") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ tools: { anthropic: [
                { name: "compress", description: "Compress context ranges", input_schema: { type: "object", properties: { content: { type: "array" } }, required: ["content"] } },
                { name: "acp_status", description: "Status", input_schema: { type: "object", properties: {} } },
            ] } }));
            return;
        }
        if (url === "/__bili/plugin/register" && req.method === "POST") {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true }));
            });
            return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return {
        origin: `http://127.0.0.1:${port}`,
        statusReads,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

function ctxFor(sid: string, baseUrl = "https://api.example.com/v1"): Record<string, unknown> {
    return {
        sessionManager: { getSessionId: () => sid },
        model: { contextWindow: 272000, baseUrl },
        cwd: "/tmp",
    };
}

/** The status payload of a session whose fold IS holding: the effective
 * context sits inside the window. */
function withinBudget(): StatusPayload {
    return { conversationId: "x", contextTokens: 120000, contextTokensSource: "usage", contextLimit: 272000, blocks: [{ id: "b1", tier: 1, active: true }] };
}

/** The status payload of a session whose fold is NOT holding: the effective
 * context already reached the window (the reported 291239/272000 case). */
function overBudget(): StatusPayload {
    return { conversationId: "x", contextTokens: 291239, contextTokensSource: "usage", contextLimit: 272000, blocks: [] };
}

async function announce(pi: FakePi): Promise<void> {
    pi.events.get("auto_compaction_start")!({}, undefined);
}

test("#7060: omp takeover stands while bili's fold holds the window, and releases when it does not", async () => {
    const proxy = await startProxy(() => withinBudget());
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin }, async () => {
            const omp = makeFakePi();
            createBiliPlugin("omp")(omp as never);
            const handler = omp.events.get("session_before_compact")!;

            // (A) real fold — bili's own view is inside the window → the
            // takeover holds: the host's compaction is cancelled so the two
            // compressors never race over the same history.
            await announce(omp);
            assert.deepEqual(await handler({}, ctxFor("sess-fold")), { cancel: true }, "fold holding the window → the host's compaction is cancelled");

            // (B) no progress — bili's own view reached the window → the
            // takeover is unsound: the host owns this fold.
            await announce(omp);
            const over = await startProxy(() => overBudget());
            try {
                await withEnv({ BILLION_CONTEXT_PROXY: over.origin }, async () => {
                    assert.equal(await handler({}, ctxFor("sess-over")), undefined, "fold not holding the window → native compaction proceeds");
                });
            } finally {
                await over.close();
            }
        });
    } finally {
        await proxy.close();
    }
});

test("#7060: no budget evidence keeps today's takeover (no release without evidence)", async () => {
    // A session with no usage report yet (contextTokens null) or no resolved
    // limit is NOT over budget: the takeover stands on the carriage evidence
    // alone, exactly as before this change. A release needs proof.
    const proxy = await startProxy(() => ({ conversationId: "x", contextTokens: null, contextTokensSource: "unavailable", contextLimit: 272000 }));
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin }, async () => {
            const omp = makeFakePi();
            createBiliPlugin("omp")(omp as never);
            const handler = omp.events.get("session_before_compact")!;
            await announce(omp);
            assert.deepEqual(await handler({}, ctxFor("sess-unmeasured")), { cancel: true }, "no context observation → the takeover stands");
        });
    } finally {
        await proxy.close();
    }

    const noLimit = await startProxy(() => ({ conversationId: "x", contextTokens: 291239, contextTokensSource: "usage", contextLimit: null }));
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: noLimit.origin }, async () => {
            const omp = makeFakePi();
            createBiliPlugin("omp")(omp as never);
            const handler = omp.events.get("session_before_compact")!;
            await announce(omp);
            assert.deepEqual(await handler({}, ctxFor("sess-nolimit")), { cancel: true }, "no resolved limit → the takeover stands");
        });
    } finally {
        await noLimit.close();
    }
});

test("#7060: an unknown conversation never claims the takeover", async () => {
    // The proxy does not carry this conversation (404 on the status route):
    // no carriage evidence → native compaction proceeds. This is the
    // half #7076 closes for the omp identity stamp; it must hold here too.
    const proxy = await startProxy(() => undefined);
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin }, async () => {
            const omp = makeFakePi();
            createBiliPlugin("omp")(omp as never);
            const handler = omp.events.get("session_before_compact")!;
            await announce(omp);
            assert.equal(await handler({}, ctxFor("sess-unknown")), undefined, "proxy does not carry the conversation → native compaction proceeds");
        });
    } finally {
        await proxy.close();
    }
});

test("#7060: the omp identity stamp does not skip the budget evidence", async () => {
    // The omp lane answers the ownership question from its identity register
    // (a local fast path, no status round-trip). That fast path must NOT
    // hide the budget evidence: a session whose identity registered but
    // whose proxy view is over budget still has to give the host its fold.
    const proxy = await startProxy(() => overBudget());
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin }, async () => {
            const omp = makeFakePi();
            createBiliPlugin("omp")(omp as never);
            const sid = "sess-identity";
            const ctx = ctxFor(sid, `${proxy.origin}/bili/https://api.example.com/v1`);
            // The identity register runs with the request (the pck stamp is
            // the omp identity signal) — after it, the omp lane owns the
            // session by local evidence.
            const payload = await omp.events.get("before_provider_request")!({ payload: { messages: [{ role: "user", content: "hi" }] } }, ctx);
            assert.equal((payload as { prompt_cache_key?: string })?.prompt_cache_key, sid, "identity registration completed with the request");

            await announce(omp);
            assert.equal(await omp.events.get("session_before_compact")!({}, ctx), undefined, "identity-registered session over budget → native compaction proceeds");
            assert.equal(proxy.statusReads.length, 1, "the budget evidence is read exactly once per pass");
        });
    } finally {
        await proxy.close();
    }
});

test("#7060: two omp conversations decided at the same time stay independent", async () => {
    // Two conversations on one proxy: one whose fold holds the window and
    // one whose fold does not. The decision is per conversation — the
    // over-budget agent must not drag the healthy one into a native
    // compaction, and the healthy one must not cancel the other's.
    // Both passes are in flight together (the healthy one's status answer is
    // held back), so a payload shared between them would show up here.
    const proxy = await startProxy(
        (conversationId) => (conversationId === "sess-over" ? overBudget() : withinBudget()),
        (conversationId) => (conversationId === "sess-healthy" ? 250 : 0),
    );
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin }, async () => {
            const omp = makeFakePi();
            createBiliPlugin("omp")(omp as never);
            const handler = omp.events.get("session_before_compact")!;

            await announce(omp);
            const [healthy, over] = await Promise.all([
                handler({}, ctxFor("sess-healthy")),
                handler({}, ctxFor("sess-over")),
            ]);
            assert.deepEqual(healthy, { cancel: true }, "healthy agent keeps the takeover");
            assert.equal(over, undefined, "over-budget agent releases the pass");
        });
    } finally {
        await proxy.close();
    }
});

test("#7060: a released pass does not consume the announcement, and repeats stay released", async () => {
    // The announcement (auto_compaction_start) is the omp lane's "this is an
    // auto pass" signal. A RELEASE must not consume it — the host is about
    // to compact natively, and the next announced pass must be judged on its
    // own evidence. A CANCEL does consume it (today's behaviour).
    const proxy = await startProxy(() => overBudget());
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin }, async () => {
            const omp = makeFakePi();
            createBiliPlugin("omp")(omp as never);
            const handler = omp.events.get("session_before_compact")!;

            await announce(omp);
            assert.equal(await handler({}, ctxFor("sess-repeat")), undefined, "first over-budget pass → released");
            assert.equal(await handler({}, ctxFor("sess-repeat")), undefined, "a repeated pass without a new announcement stays released");

            omp.events.get("auto_compaction_end")!({}, undefined);
            assert.equal(await handler({}, ctxFor("sess-repeat")), undefined, "after the host's compaction ends, an unannounced (manual) pass is untouched");
        });
    } finally {
        await proxy.close();
    }
});

test("#7060: the pi lane is untouched — a healthy fold is never overridden", async () => {
    // The pi lane delivers its fold through the ACP tool round-trip, so its
    // host-visible context follows the proxy's view; the release rule must
    // not touch it. Even an over-budget status leaves pi's takeover alone.
    const proxy = await startProxy(() => overBudget());
    try {
        await withEnv({ BILLION_CONTEXT_PROXY: proxy.origin }, async () => {
            const pi = makeFakePi();
            createBiliPlugin("pi")(pi as never);
            const handler = pi.events.get("session_before_compact")!;
            assert.deepEqual(await handler({ reason: "threshold" }, ctxFor("sess-pi")), { cancel: true }, "pi keeps its takeover");
            assert.deepEqual(await handler({ reason: "overflow" }, ctxFor("sess-pi")), { cancel: true }, "pi keeps its takeover on overflow too");
        });
    } finally {
        await proxy.close();
    }
});

