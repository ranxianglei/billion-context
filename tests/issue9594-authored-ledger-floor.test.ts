// #9594: the dsh raw-ledger planning floor must follow the AUTHORED snapshot,
// not the pre-answer replay envelope. Incident: a 1M-window DSH session
// (bili 0.1.219, bili-native-dsh) had a 429-msg / 3.6MiB native compaction
// ANSWERED LOCALLY with the bili snapshot (#3733 authored checkpoint), yet
// the guard stamped dshCompactionRefusedBytes = max(prev, inboundBytes)
// BEFORE the authored branch → floor 950607 tokens. On the next request
// (raw output 384000 ≥ 0.25 × 1M = giantRequestedBudget) planningInput =
// max(input, 950607) → cap = 1M − 950607 − 47531 = 1862 → #3071 capability
// floor lifted it to 4096, pinning every reply in the session at 4096
// output tokens (reasoning-only, stop_reason=length) — 285 clamps in bili.log.
//
// Fix: the authored branch replaces the high-water with the exact bytes of the
// snapshot we send back to dsh (dsh stores that checkpoint; the envelope is
// never replayed again). The refusal branch keeps the #2490 sticky high-water
// unchanged, and authored→refusal composition re-ratchets via Math.max.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";
// Pin the legacy in-memory lane (same pattern as issue2490): persistence is disabled.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions, _resetSessionsForTest } from "../src/session.ts";
import { DSH_COMPACTION_INSTRUCTION_PREFIX } from "../src/server/dsh-compaction-guard.ts";
import { BILI_SNAPSHOT_TAG_PREFIX } from "../src/server/dsh-authored-compaction.ts";

const WINDOW = 1_000_000;
const SUMMARY = "MAIN-SUMMARY-SETUP-CONTEXT-FOLDED-BY-COMPRESSION-LONG-ENOUGH-FOR-KERNEL-MIN-LENGTH-CHECK";

function sse(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

function conversation(): { role: string; content: string }[] {
    const out: { role: string; content: string }[] = [];
    for (let i = 0; i < 24; i++) {
        out.push({ role: i % 2 === 0 ? "user" : "assistant", content: `Message ${i} of the working session. ` + `WORK_${i}_content_`.repeat(88) });
    }
    return out;
}

type Seen = { maxTokens: unknown };

type Harness = {
    url: string;
    seen: Seen[];
    sessionOf: (label: string) => { metadata: Record<string, unknown>; state: { blocks: { active: boolean }[] } } | undefined;
};

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
    const seen: Seen[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { max_tokens?: unknown };
            seen.push({ maxTokens: parsed.max_tokens });
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (seen.length === 1) {
                const args = JSON.stringify({ content: [{ startId: "m00001", endId: "m00008", topic: "setup", summary: SUMMARY }] });
                res.write(sse({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_p", type: "function", function: { name: "compress", arguments: args } }] } }] }));
                res.write(sse({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
                res.write(sse({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "done compressing" } }] }));
            }
            res.write(sse({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetSessionsForTest();
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-test": { context: WINDOW } } } },
        modelContextLimit: WINDOW,
        kernelConfig: defaultConfig(WINDOW),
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
        advisoryCheck: true,
        releaseNotesCheck: true,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions);
    await once(proxy, "listening");
    const port = (proxy.address() as { port: number }).port;
    process.env.BILI_DSH_AUTHORED_COMPACTION = "1";
    const h: Harness = {
        url: `http://127.0.0.1:${port}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
        seen,
        sessionOf: (label) => listSessions().find((x) => x.meta.label === label) as never,
    };
    try {
        await fn(h);
    } finally {
        delete process.env.BILI_DSH_AUTHORED_COMPACTION;
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
}

async function turn(h: Harness, label: string, body: string): Promise<{ status: number; body: string }> {
    const r = await fetch(h.url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": label },
        body,
    });
    return { status: r.status ?? 0, body: await r.text() };
}

async function armBlock(h: Harness, label: string): Promise<void> {
    const r = await turn(h, label, JSON.stringify({ model: "gpt-test", messages: conversation(), stream: true }));
    assert.equal(r.status, 200, r.body);
    const s = h.sessionOf(label);
    assert.ok(s, "session exists");
    assert.ok(s!.state.blocks.some((b) => b.active), "setup created an active block");
}

function compactionEnvelope(fillerChars: number): string {
    return JSON.stringify({
        model: "gpt-test",
        messages: [
            { role: "system", content: "sys" },
            { role: "user", content: "x".repeat(fillerChars) },
            { role: "user", content: `${DSH_COMPACTION_INSTRUCTION_PREFIX} Condense the conversation above.` },
        ],
        stream: true,
    });
}

test("e2e: authored checkpoint on a 1M window decays the floor to snapshot bytes; next giant budget is not pinned to 4096", async () => {
    await withHarness(async (h) => {
        await armBlock(h, "s-9594");
        const before = h.seen.length;
        // ~3.8MB replay — the #9594 incident shape (3.6MiB envelope → floor 950607).
        const r = await turn(h, "s-9594", compactionEnvelope(3_800_000));
        assert.equal(r.status, 200, r.body);
        assert.ok(r.body.includes(BILI_SNAPSHOT_TAG_PREFIX), "answered locally with the bili snapshot");
        assert.equal(h.seen.length, before, "zero egress on the authored answer");
        const s = h.sessionOf("s-9594")!;
        assert.equal(s.metadata["dshCompactionRefusedBytes"], Buffer.byteLength(r.body), "floor := the exact snapshot bytes we sent, not the ~3.8MB envelope peak");
        assert.ok(Buffer.byteLength(r.body) < 10_000, "sanity: the snapshot is orders of magnitude smaller than the envelope");

        // Next main turn: the giant requested budget (384000 ≥ 0.25 × 1M) that
        // engaged the ledger floor in the incident. With the env-peak floor
        // (950607) the clamp produced 4096; with the snapshot floor it must be
        // forwarded untouched.
        const r2 = await turn(h, "s-9594", JSON.stringify({
            model: "gpt-test",
            messages: [{ role: "user", content: "please write a very long detailed report, take your time" }],
            max_tokens: 384_000,
            stream: true,
        }));
        assert.equal(r2.status, 200, r2.body);
        const forwarded = h.seen[h.seen.length - 1].maxTokens;
        assert.equal(forwarded, 384_000, `outbound max_tokens ${String(forwarded)} must not be clamped to 4096 (pre-fix: floor 950607 → cap 1862 → 4096)`);
    });
});

test("e2e: authored→refusal composition re-ratchets; refusal keeps the sticky high-water", async () => {
    await withHarness(async (h) => {
        await armBlock(h, "s-9594-compose");
        // Phase 1 — authored: floor decays to the snapshot bytes.
        process.env.BILI_DSH_AUTHORED_COMPACTION = "1";
        const r1 = await turn(h, "s-9594-compose", compactionEnvelope(300_000));
        assert.equal(r1.status, 200, r1.body);
        let s = h.sessionOf("s-9594-compose")!;
        assert.equal(s.metadata["dshCompactionRefusedBytes"], Buffer.byteLength(r1.body), "authored snapshot bytes");

        // Phase 2 — refusal (knob explicitly off): sticky high-water over the exact envelope bytes.
        process.env.BILI_DSH_AUTHORED_COMPACTION = "0";
        const env2 = compactionEnvelope(400_000);
        const r2 = await turn(h, "s-9594-compose", env2);
        assert.equal(r2.status, 422, "refused, not forwarded");
        s = h.sessionOf("s-9594-compose")!;
        assert.equal(s.metadata["dshCompactionRefusedBytes"], Buffer.byteLength(env2), "refusal stamps the envelope's exact wire bytes (Math.max above the decayed snapshot)");

        // Phase 3 — authored again with a smaller replay: floor follows the new snapshot.
        process.env.BILI_DSH_AUTHORED_COMPACTION = "1";
        const r3 = await turn(h, "s-9594-compose", compactionEnvelope(200_000));
        assert.equal(r3.status, 200, r3.body);
        s = h.sessionOf("s-9594-compose")!;
        assert.equal(s.metadata["dshCompactionRefusedBytes"], Buffer.byteLength(r3.body), "authored answer replaces the refusal high-water with the snapshot scale");
        assert.ok(Buffer.byteLength(r3.body) < Buffer.byteLength(env2), "decayed below the prior refusal high-water");
    });
});
