// #9477 review (round-2, agent A minor gaps): the handle.ts WIRING of the
// stripped-anchor flag — the cold-start guard and the tail-drop false positive
// — exercised through the REAL request path (startServer + mock upstream), not
// just the flag helpers in isolation. The unit tests in
// issue9475-anchor-text-carrier pin the helpers; these two tests pin the call
// sites:
//   - handle.ts cold-start guard: a gate-passing anchor-less FIRST request
//     trips the detector but must NOT be flagged (readLastAnchorRid undefined).
//   - handle.ts tail-drop false positive: a client that drops EVERY anchored
//     reply element IS flagged through the real path, and — the accepted
//     residual (noteAnchorStripped docstring) — the session stays on the text
//     carrier afterwards: the flag only ever turns on, never auto-clears.
// Rig shape copied from issue9336-nonstream-anchor.test.ts (live unified store,
// egress plane on, dsh plugin lane, non-streaming JSON replies).

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import {
    isAnchorStripped,
    readLastAnchorRid,
    EGRESS_ANCHOR_STRIPPED_KEY,
} from "../src/server/egress-incremental.ts";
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
const ANCHOR_RE = /<bili-anchor rid="(\d+)"><\/bili-anchor>/;

function filler(tag: string): string {
    return `${tag}-` + "z".repeat(900);
}

type Rig = { proxyPort: number; upstreamPort: number; proxy: http.Server; upstream: http.Server; store: SessionStore };

async function startRig(tag: string): Promise<Rig> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bili-9475-${tag}-`));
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

    const upstream = http.createServer((req, res) => {
        req.on("data", () => {});
        req.on("end", () => {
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
    return { proxyPort: (proxy.address() as { port: number }).port, upstreamPort, proxy, upstream, store };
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

type Msg = { role: string; content?: string; reasoning_content?: string };

async function postTurn(rig: Rig, conv: string, messages: Msg[]): Promise<{ status: number; message: { content?: string; reasoning_content?: string } }> {
    const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
    const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conv },
        body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...messages] }),
    });
    const text = await r.text();
    if (r.status !== 200) return { status: r.status, message: {} };
    const json = JSON.parse(text) as { choices?: Array<{ message?: { content?: string; reasoning_content?: string } }> };
    return { status: 200, message: json.choices?.[0]?.message ?? {} };
}

test("handle.ts wiring: cold start — a gate-passing anchor-less FIRST request trips the detector but the cold-start guard keeps the session unflagged", { timeout: 120_000 }, async () => {
    const rig = await startRig("coldstart");
    try {
        const conv = "i9475-coldstart-guard";
        // T1: cold session, no anchor in the body, every gate passes (egress
        // plane on, dsh identity, history present) → the detector DOES trip.
        // The guard (readLastAnchorRid undefined — nothing booked yet) must
        // skip the note: a cold session's very first full-parse turn is not
        // "the client stripped the anchor".
        const t1 = await postTurn(rig, conv, [{ role: "user", content: filler("C1") }]);
        assert.equal(t1.status, 200, `T1 -> ${t1.status}`);
        // Behavioral proof: the flag was NOT set at emission time, so T1's
        // anchor still rides the reasoning carrier (#9470), not the text carrier.
        const reasoning1 = t1.message.reasoning_content ?? "";
        assert.ok(ANCHOR_RE.test(reasoning1), `cold-start reply anchor rides reasoning_content (guard skipped the note); reasoning_content=${JSON.stringify(reasoning1).slice(0, 200)}`);
        assert.ok(!(t1.message.content ?? "").includes("<bili-anchor"), "no anchor in content on a cold-start reply");
        // Direct proof: the ledger booked an anchor under THIS session id
        // (proves sessionId === conv), yet the stripped flag was never written.
        assert.ok(readLastAnchorRid(conv) !== undefined, "T1 booked an anchor under the conversation session id");
        assert.equal(rig.store.getSessionExt(conv, EGRESS_ANCHOR_STRIPPED_KEY), undefined, "cold-start guard: egress:anchorStripped never written");
        assert.equal(isAnchorStripped(conv), false);
    } finally {
        await closeRig(rig);
    }
});

test("handle.ts wiring: a tail-dropping keeping client IS flagged through the real path, and the session stays on the text carrier (accepted residual — the flag only ever turns on)", { timeout: 120_000 }, async () => {
    const rig = await startRig("taildrop-residual");
    try {
        const conv = "i9475-taildrop-selfheal";
        // T1: normal keeping-client turn — books A1, anchor rides reasoning (#9470).
        const t1 = await postTurn(rig, conv, [{ role: "user", content: filler("F1") }]);
        assert.equal(t1.status, 200, `T1 -> ${t1.status}`);
        const reasoning1 = t1.message.reasoning_content ?? "";
        assert.ok(ANCHOR_RE.test(reasoning1), "T1 anchor rides reasoning_content (keeping client, unflagged)");
        assert.equal(isAnchorStripped(conv), false);

        // T2: single-turn regenerate — the client drops the anchored assistant
        // element and re-sends the same user turn. An anchor-KEEPING client,
        // but the request is indistinguishable from a stripper's: gate-passing,
        // anchor-less, prior anchor booked → handle.ts flags the session. This
        // is the reachable false-positive path the F2 self-heal exists for.
        const t2 = await postTurn(rig, conv, [{ role: "user", content: filler("F1") }]);
        assert.equal(t2.status, 200, `T2 (tail-drop regenerate) -> ${t2.status}`);
        assert.equal(isAnchorStripped(conv), true, "the tail-drop request flagged the session through the real handle.ts path");
        // Behavioral proof of the mis-flag: T2's reply anchor rides the TEXT
        // carrier (content), because the flag was set before emission.
        const content2 = t2.message.content ?? "";
        assert.ok(ANCHOR_RE.test(content2), `mis-flagged T2 anchor rides content (text carrier); content=${JSON.stringify(content2).slice(0, 200)}`);
        assert.ok(!((t2.message.reasoning_content ?? "").includes("<bili-anchor")), "T2 anchor NOT in reasoning_content");

        // T3: the client keeps the new reply and warms again — the body now
        // echoes T2's text-carrier anchor. The probe HITs on it, but the mark
        // only ever turns on (noteAnchorStripped docstring): the session stays
        // on the text carrier. This is the ACCEPTED RESIDUAL of the tail-drop
        // false positive — cosmetic (#9470 folding), no correctness impact.
        // (An earlier self-heal variant cleared the mark here and broke the
        // true stripper's steady state — PR #9477 round-2 review MAJOR.)
        const t3 = await postTurn(rig, conv, [
            { role: "user", content: filler("F1") },
            { role: "assistant", content: content2 },
            { role: "user", content: filler("F3") },
        ]);
        assert.equal(t3.status, 200, `T3 (anchor echo) -> ${t3.status}`);
        assert.equal(isAnchorStripped(conv), true, "the mark only ever turns on — an echoed anchor does NOT clear it");
        assert.equal(rig.store.getSessionExt(conv, EGRESS_ANCHOR_STRIPPED_KEY), true, "stored as true — never cleared");
        const content3 = t3.message.content ?? "";
        assert.ok(ANCHOR_RE.test(content3), `mis-flagged session stays on the text carrier (accepted residual); content=${JSON.stringify(content3).slice(0, 200)}`);
        assert.ok(!(t3.message.reasoning_content ?? "").includes("<bili-anchor"), "T3 anchor NOT in reasoning_content");
        // And the ledger booked under the same session id throughout.
        assert.ok(readLastAnchorRid(conv) !== undefined, "T3 booked an anchor under the conversation session id");
    } finally {
        await closeRig(rig);
    }
});
