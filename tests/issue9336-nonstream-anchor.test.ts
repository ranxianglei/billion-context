// #9336: the non-streaming plugin-lane JSON reply must carry the wire anchor,
// same as the streaming pipe (#9036) and the relay.ts twin do. Rig: dsh lane,
// egress plane, mock upstream returning a fixed JSON chat completion.
//
// The bug: this path prepended the citation tag but never appended the
// <bili-anchor> wire tag — the streaming pipe (#9036) and the relay.ts twin both
// emit it, this one didn't. A non-streaming plugin-lane client therefore never
// gets a fork point: its warm resends carry no anchor to echo and can never take
// the incremental path (on current master they fall back to full parse).
//
// The issue2481/issue2447 rigs run WITHOUT an op-log (BILI_PERSIST=0,
// SessionStore({enabled:false})) — the egress authority seam is skipped entirely.
// This rig runs the scenarios with a LIVE unified store so the seam is armed.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { probeIncrResend } from "../src/server/egress-incremental.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { setLogCapture } from "../src/logger.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";

const MODEL = "gpt-test";
const MAIN_SYSTEM = "You are DeepSeek Harness, the main coding agent.";

function filler(tag: string): string {
    return `${tag}-` + "z".repeat(900);
}

type Rig = { proxyPort: number; upstreamPort: number; proxy: http.Server; upstream: http.Server; bodies: string[]; store: SessionStore };

async function startRig(tag: string): Promise<Rig> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bili-9336-${tag}-`));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
    setLogCapture(() => {});

    setRegistryForTest({});
    const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present (the seam must be armed for this repro)");

    const bodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        let b = "";
        req.on("data", (c: Buffer) => (b += c.toString("utf8")));
        req.on("end", () => {
            bodies.push(b);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-1",
                object: "chat.completion",
                choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _resetSessionsForTest();
    _resetPluginStateForTest();
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: {} },
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000, {
            preserveRecentMessages: 3,
            preserveRecentTokens: 0,
            compress: { minCompressRange: 500, maxSummaryLength: 20_000, minSummaryLength: 50 },
        }),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    return { proxyPort: (proxy.address() as { port: number }).port, upstreamPort, proxy, upstream, bodies, store };
}

async function closeRig(rig: Rig): Promise<void> {
    rig.store.closeQuietly();
    rig.proxy.close();
    rig.proxy.closeIdleConnections?.();
    await once(rig.proxy, "close");
    rig.upstream.close();
    rig.upstream.closeIdleConnections?.();
    await once(rig.upstream, "close");
    setLogCapture(null);
}



// ===================== #9336 regression =====================
// Before the fix this path prepended the citation tag but never appended the
// anchor, so a non-streaming client never got a fork point: its warm resends
// carry no anchor to echo and can never take the incremental path.

test("#9336: the non-streaming plugin-lane reply carries the wire anchor; an echoing warm turn hits the incremental probe", { timeout: 120_000 }, async () => {
    const rig = await startRig("9336-nonstream-anchor");
    try {
        const conv = "i9336-nonstream-anchor";
        const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
        const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conv };
        const post = (messages: Array<{ role: string; content: string }>) =>
            fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...messages] }) });

        // Turn 1: cold start, non-streaming JSON reply.
        const r1 = await post([{ role: "user", content: filler("F1") }]);
        const body1 = await r1.text();
        assert.equal(r1.status, 200, `turn 1 -> ${r1.status}: ${body1.slice(0, 300)}`);
        const json1 = JSON.parse(body1) as { choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown } }> };
        const message1 = json1.choices?.[0]?.message ?? {};
        const content1 = (message1.content as string) ?? "";
        // #9470: the anchor rides the REASONING channel (reasoning_content),
        // not the text content.
        const reasoning1 = (message1.reasoning_content as string) ?? "";
        const anchorMatch = reasoning1.match(/<bili-anchor rid="(\d+)"><\/bili-anchor>/);
        assert.ok(anchorMatch, `the non-streaming plugin-lane reply must carry the wire anchor (#9336). reasoning_content=${JSON.stringify(reasoning1)}`);

        // Turn 2: warm resend echoing the reply verbatim (anchor included) — the
        // client now has a fork point, so the turn must continue on the incremental
        // path. A bare 200 cannot prove that (a full-parse fallback also returns 200),
        // so assert the probe hit directly, with the gate shape src/server/handle.ts
        // uses for the same request.
        const t2Body = JSON.stringify({
            model: MODEL, max_tokens: 64_000,
            messages: [{ role: "system", content: MAIN_SYSTEM },
                { role: "user", content: filler("F1") },
                // #9470: clients replay the reasoning carrier too — the
                // anchor-echoing turn carries it verbatim.
                { role: "assistant", content: content1, reasoning_content: reasoning1 },
                { role: "user", content: filler("F2") }],
        });
        const r2 = await fetch(url, { method: "POST", headers, body: t2Body });
        const body2 = await r2.text();
        assert.equal(r2.status, 200, `the anchor-echoing warm turn must continue, got ${r2.status}: ${body2.slice(0, 300)}`);
        const probe = probeIncrResend({
            gate: { protocol: "openai", hasIdentity: true, pfOwned: false, responsesCompact: false },
            bodyText: t2Body,
            gateOn: true,
        });
        assert.ok(probe !== null, "T2's body must hit the incremental probe — otherwise the 200 proves nothing about the path");
        assert.equal(probe.hit.anchorRid, Number(anchorMatch?.[1]), "the probe must fork at the anchor T1 booked");
    } finally {
        await closeRig(rig);
    }
});
