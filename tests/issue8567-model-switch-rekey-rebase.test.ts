// #8567: dsh re-serializes the conversation across a mid-conversation model
// switch, so the resent history keeps every message but the core ids are
// re-keyed. The #2432/#3733 host-native-compaction detector sees the framed
// checkpoint plus a fold-coverage gap and used to grant the native-compaction
// REBASE — which runs resetSessionCompression(): the fold blocks and the ref
// map are wiped, the session's compression state is gone, and every following
// round replays the raw transcript (the issue's 1564333-token body on a 255K
// window is the 400 that follows).
//
// #3814 already established the discriminator for the #2709 attribution tier:
// a flat-or-larger resend is a RE-KEY, not a landing (a real landing replays
// only the recent tail around ONE checkpoint message). This file pins that the
// same discriminator now gates the rebase at every host-native detector:
//   - flat resend + lost covered ids + framing  → keep ACP state (no rebase)
//   - genuinely shrinking replay (real landing) → rebase still happens
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions, _resetSessionsForTest } from "../src/session.ts";
import { DSH_CHECKPOINT_OPEN_TAG, DSH_CHECKPOINT_PREAMBLE_PREFIX } from "../src/server/dsh-compaction-guard.ts";
import { dshResendIsRekeyNotLanding } from "../src/conflict-watch.ts";

// ---------------------------------------------------------------------------
// Unit: the discriminator itself.

test("unit: dshResendIsRekeyNotLanding — flat-or-larger resends are re-keys", () => {
    assert.equal(dshResendIsRekeyNotLanding(24, 24), true, "identical size = re-key");
    assert.equal(dshResendIsRekeyNotLanding(25, 24), true, "grew = re-key");
    assert.equal(dshResendIsRekeyNotLanding(18, 24), true, "exactly 75% = re-key");
    assert.equal(dshResendIsRekeyNotLanding(17, 24), false, "below 75% = landing");
    assert.equal(dshResendIsRekeyNotLanding(3, 24), false, "small replay = landing");
    assert.equal(dshResendIsRekeyNotLanding(9, 0), false, "no known ids = no evidence, caller keeps existing path");
});

// ---------------------------------------------------------------------------
// E2E: real proxy + mock upstream on the openai wire (dsh's primary lane).

const SUMMARY = "MAIN-SUMMARY-SETUP-CONTEXT-FOLDED-BY-COMPRESSION-LONG-ENOUGH-FOR-KERNEL-MIN-LENGTH-CHECK";

function sse(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

// 24 messages × ~1.5k chars (~375 tokens each): the first compressible range
// m00001..m00008 lands intact — 8 covered ids = DSH_LOCAL_COMPACTION_MIN_MISSING,
// enough for the #2432/#3733 landing gate to see a real region replacement.
function conversation(): { role: string; content: string }[] {
    const out: { role: string; content: string }[] = [];
    for (let i = 0; i < 24; i++) {
        out.push({ role: i % 2 === 0 ? "user" : "assistant", content: `Message ${i} of the working session. ` + `WORK_${i}_content_`.repeat(88) });
    }
    return out;
}

/** The same history as dsh re-serializes it after a model switch: the folded
 *  span's content is re-rendered (host reminders/model-sensitive framing inline
 *  in the text), so the content-derived core ids of m00001..m00008 all drift,
 *  while the resend keeps the full history — no compaction happened. */
function rekeyedConversation(): { role: string; content: string }[] {
    return conversation().map((m, i) => (i < 8 ? { ...m, content: m.content.replace(/WORK_/g, "REKEYED_WORK_") } : m));
}

function checkpointText(): string {
    return `${DSH_CHECKPOINT_PREAMBLE_PREFIX}:\n\n${DSH_CHECKPOINT_OPEN_TAG}\n${SUMMARY}\n</compacted-summary>`;
}

type Harness = { proxy: http.Server; upstream: http.Server; bodies: string[]; url: string; sessionOf: (label: string) => { meta: { label: string }; state: { blocks: { id: string; active: boolean }[]; messageRefs: { byRaw: Record<string, unknown> } }; metadata: Record<string, unknown> } | undefined };

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
    const bodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            bodies.push(Buffer.concat(chunks).toString("utf8"));
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (bodies.length === 1) {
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
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-test": { context: 15_000 } } } },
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
        advisoryCheck: true,
        releaseNotesCheck: true,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions);
    await once(proxy, "listening");
    const port = (proxy.address() as { port: number }).port;
    const h: Harness = {
        proxy,
        upstream,
        bodies,
        url: `http://127.0.0.1:${port}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
        sessionOf: (label) => listSessions().find((x) => x.meta.label === label) as never,
    };
    try {
        await fn(h);
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
}

async function turn(h: Harness, label: string, messages: unknown[], extraHeaders: Record<string, string> = {}, stream = true): Promise<{ status: number; body: string; contentType: string }> {
    const r = await fetch(h.url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": label, ...extraHeaders },
        body: JSON.stringify({ model: "gpt-test", messages, stream }),
    });
    return { status: r.status ?? 0, body: await r.text(), contentType: r.headers.get("content-type") ?? "" };
}

/** One normal turn that leaves an active block behind. */
async function armBlock(h: Harness, label: string): Promise<void> {
    // No plugin header on the FIRST request: the egress-envelope protocol only
    // guards plugin-lane session establishment; the lane identity that matters
    // (compactsClientSide) is resolved per request, so the re-key/landing turns
    // below carry it.
    const r = await turn(h, label, conversation());
    assert.equal(r.status, 200, r.body);
    const s = h.sessionOf(label);
    assert.ok(s, "session exists");
    assert.ok(s!.state.blocks.some((b) => b.active), "setup created an active block");
}

test("e2e: flat re-key resend with framing is NOT a native compaction landing — no rebase, ACP state survives (#8567)", async () => {
    await withHarness(async (h) => {
        await armBlock(h, "s-rekey");
        const s = h.sessionOf("s-rekey")!;
        const knownBefore = Object.keys(s.state.messageRefs.byRaw).length;
        assert.equal(knownBefore, 24, "pre-turn ref map holds the 24 resent messages");

        // Model switch: dsh re-serializes the full history (flat size) and appends
        // a checkpoint, but the folded span's ids drifted — pre-fix this granted
        // the rebase and resetSessionCompression() wiped the blocks.
        const r = await turn(h, "s-rekey", [...rekeyedConversation(), { role: "user", content: checkpointText() }], { "x-bili-plugin": "dsh" });
        assert.equal(r.status, 200, r.body);

        const after = h.sessionOf("s-rekey")!;
        assert.ok(after.state.blocks.length > 0, "ACP fold state must survive a re-key (a rebase reset wipes it)");
        const conflicts = (after.metadata.conflictEvents as { kind: string }[] | undefined) ?? [];
        assert.equal(conflicts.filter((c) => c.kind === "native-compaction").length, 0, "re-key must not be recorded as a native compaction");
    });
});

test("e2e: a real landing replay (checkpoint + recent tail only) still rebases", async () => {
    await withHarness(async (h) => {
        await armBlock(h, "s-land");
        const replay = [{ role: "user", content: `${checkpointText()}\n\n<bili-snapshot v1 conv="s" seq="24" blocks="b1" />` }, ...conversation().slice(16)];
        const r = await turn(h, "s-land", replay, { "x-bili-plugin": "dsh" });
        assert.equal(r.status, 200, r.body);
        const after = h.sessionOf("s-land")!;
        assert.equal(after.metadata["dshAuthoredCheckpointLanded"], true, "shrinking replay is recognized as the landed compaction");
    });
});
