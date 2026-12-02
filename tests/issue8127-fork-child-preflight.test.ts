import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { type ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { getSession } from "../src/session.ts";
import { normalizeUpstreamOrigin } from "../src/util.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

// #8127: a fork child seeded from a managed parent inherits the parent's
// compressionCount (plugin.ts fork-session), which blocks the one-shot fold
// gate AND the #1195 in-request refold (same gate). The only remaining remedy
// (EMERGENCY T1 nudge) rides the very request upstream rejects — a closed
// loop where the session can never fold. The fix: allow the fork child its
// own one-shot fold; the inherited count is the parent's work, not the
// child's. The preflightSpent condition still blocks subsequent attempts.

function okSse(inputTokens: number): string {
    return (
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: inputTokens } } })}\n\n` +
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n` +
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } })}\n\n` +
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
    );
}

function overWindowPayload(): Array<{ role: string; content: string }> {
    return [
        { role: "user", content: "start the task" },
        { role: "assistant", content: "A".repeat(24_000) },
        { role: "user", content: "B".repeat(24_000) },
    ];
}

type Call = { stream: boolean; body: string };

function makeUpstreamOk(calls?: Call[]): http.Server {
    return http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed: { stream?: boolean } = {};
            try { parsed = JSON.parse(raw); } catch { /* keep {} */ }
            calls?.push({ stream: !!parsed.stream, body: raw });
            if (parsed.stream) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(okSse(1_000));
            } else {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ content: [{ type: "text", text: "SUMMARY: the large recent messages were deterministic filler; their raw content is no longer needed." }] }));
            }
        });
    });
}

function startProxy(upstreamPort: number, models: Record<string, { context: number }>): Promise<http.Server> {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    return startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models } },
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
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
}

async function post(
    proxyPort: number,
    upstreamPort: number,
    sessionId: string,
    messages: Array<{ role: string; content: string }>,
): Promise<{ status: number; body: string }> {
    const r = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": sessionId },
        body: JSON.stringify({ model: "claude-small", max_tokens: 1_024, stream: true, messages }),
    });
    const body = await r.text();
    return { status: r.status, body };
}

async function startPair(): Promise<{ proxy: http.Server; upstream: http.Server; proxyPort: number; upstreamPort: number; calls: Call[]; close: () => Promise<void> }> {
    const calls: Call[] = [];
    const upstream = makeUpstreamOk(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort, { "claude-small": { context: 10_000 } });
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    return {
        proxy, upstream, proxyPort, upstreamPort, calls,
        close: async () => {
            proxy.close(); proxy.closeIdleConnections?.();
            upstream.close(); upstream.closeIdleConnections?.();
            await Promise.allSettled([once(proxy, "close"), once(upstream, "close")]);
        },
    };
}

// Simulate a fork child: the session has derivedFromSessionId set (the
// parent's id) and compressionCount inherited from the parent (non-zero).
// This is the shape plugin.ts fork-session produces.
function seedForkChild(sessionId: string, parentId: string, inheritedCompressionCount: number): void {
    const s = getSession(sessionId);
    s.metadata.derivedFromSessionId = parentId;
    s.state.stats.compressionCount = inheritedCompressionCount;
}

// A (POSITIVE): a fork child that starts over the window CAN fold — the
// inherited compressionCount does not block the child's own one-shot fold.
// Without the fix, the gate blocks (compressionCommitted=true from the
// inherited count) and the payload is forwarded as-is, never folding.
test("#8127: fork child starting over the window folds (inherited count does not block)", async () => {
    const env = await startPair();
    try {
        // Seed a fork child: derivedFromSessionId set, compressionCount=35
        // (inherited from a 35-block parent, the shape from the issue).
        seedForkChild("fork-child-a", "parent-session-1", 35);
        const s = getSession("fork-child-a");
        assert.equal(s.metadata.derivedFromSessionId, "parent-session-1", "precondition: the session is a fork child");
        assert.equal(s.state.stats.compressionCount, 35, "precondition: the inherited compressionCount is non-zero");
        assert.equal(s.state.blocks.length, 0, "precondition: the child has applied ZERO folds itself");

        const r = await post(env.proxyPort, env.upstreamPort, "fork-child-a", overWindowPayload());
        assert.equal(r.status, 200, r.body.slice(0, 300));
        assert.ok(env.calls.filter((c) => !c.stream).length >= 1, "preflight made the summarization call (the trigger fired and the gate allowed the fold)");
        assert.equal(env.calls.filter((c) => c.stream).length, 1, "the folded payload was forwarded upstream");
        const forwarded = env.calls.find((c) => c.stream)?.body ?? "";
        assert.ok(!forwarded.includes("A".repeat(100)), "the folded big message did NOT ride the forwarded payload");
        assert.ok(s.state.blocks.length >= 1, "the fold committed a block");
    } finally {
        await env.close();
    };
});

// B (NEGATIVE, idempotency): after the fork child's first fold, re-sending
// the SAME over-window payload does NOT fold again — the block from shot one
// already covers those messages, so the re-sent payload is under the window
// and the preflight trigger does not fire. (This is the block-applies-on-
// re-send mechanism, NOT the one-shot gate: the gate is exempt for fork
// children, so a child that grows over the window AGAIN on NEW content folds
// again — see the #8127 note in src/server.ts.)
test("#8127: fork child does not re-fold the SAME over-window payload after its first fold (idempotent)", async () => {
    const env = await startPair();
    try {
        seedForkChild("fork-child-b", "parent-session-2", 35);
        const s = getSession("fork-child-b");

        // Shot one: the fork child's first over-window payload folds.
        const r1 = await post(env.proxyPort, env.upstreamPort, "fork-child-b", overWindowPayload());
        assert.equal(r1.status, 200, r1.body.slice(0, 300));
        assert.ok(env.calls.filter((c) => !c.stream).length >= 1, "shot one: preflight made the summarization call");
        assert.ok(s.state.blocks.length >= 1, "shot one: the fold committed a block");

        // Shot two: the SAME over-window payload again — the block from shot
        // one already covers these messages, so the re-sent payload is under
        // the window and the trigger does not fire (no second fold).
        const summaryCallsAfterShot1 = env.calls.filter((c) => !c.stream).length;
        const r2 = await post(env.proxyPort, env.upstreamPort, "fork-child-b", overWindowPayload());
        assert.equal(r2.status, 200, "the re-sent payload is forwarded upstream, not withheld");
        assert.equal(env.calls.filter((c) => !c.stream).length, summaryCallsAfterShot1, "NO new summarization call: the block from shot one already folded these messages, so the re-sent payload is under the window and the trigger does not fire");
        assert.equal(env.calls.filter((c) => c.stream).length, 2, "the second request was forwarded upstream");
        const before = s.state.blocks.length;
        assert.equal(getSession("fork-child-b").state.blocks.length, before, "no new block was committed on the second request");
    } finally {
        await env.close();
    };
});

// C (NEGATIVE, paired): a NON-fork session with a committed fold (the normal
// "managed session" case) is STILL blocked — the fix is scoped to fork
// children only. This proves the fix does not widen the gate for normal
// managed sessions.
test("#8127: non-fork managed session (committed fold) is still blocked (fix is scoped to fork children)", async () => {
    const env = await startPair();
    try {
        // Normal session: no derivedFromSessionId. Shot one commits a fold.
        const r1 = await post(env.proxyPort, env.upstreamPort, "non-fork-managed", overWindowPayload());
        assert.equal(r1.status, 200, r1.body.slice(0, 300));
        const s = getSession("non-fork-managed");
        assert.ok((s.state.stats?.compressionCount ?? 0) > 0, "shot one committed (precondition: the session is compression-managed)");
        assert.equal(s.metadata.derivedFromSessionId, undefined, "precondition: NOT a fork child");

        // Shot two: the SAME over-window payload — the gate must block.
        const summaryCallsAfterShot1 = env.calls.filter((c) => !c.stream).length;
        const r2 = await post(env.proxyPort, env.upstreamPort, "non-fork-managed", overWindowPayload());
        assert.equal(r2.status, 200, "the over-window payload is forwarded as-is, not withheld");
        assert.equal(env.calls.filter((c) => !c.stream).length, summaryCallsAfterShot1, "NO new summarization call: the gate blocked the second fold (compressionCommitted, NOT a fork child)");
    } finally {
        await env.close();
    };
});
