/**
 * #9359 — consecutive anchor-less full-history resends re-booked a USER row.
 *
 * Mechanism: resolveEgressAuthority pairs a client's resent messages onto the
 * rebuilt ledger base by arrival order within structural groups
 * (biliStructKeys). The non-tool key was ROLE-BLIND (element+shape+
 * contentType, no role). On a consecutive anchor-less resend the echoed
 * assistant reply landed in the same group as the user rows and consumed a
 * user row's pairing slot, so the real user message fell to the "tail" and was
 * re-recorded as a fresh ledger row — a duplicate — plus an I1 mid-insertion
 * violation. Fixed by making biliStructKeys role-aware (the echoed assistant
 * no longer shares a group with user rows).
 *
 * This is the end-to-end regression the unit-level flip in
 * egress-incremental-authority.test.ts cannot express: it drives the real
 * server through THREE consecutive anchor-less resends (T1 cold, T2, T3) and
 * asserts the ledger books each user filler exactly once and the invariant
 * judge never reports a violation. Before the fix, T3 re-booked F2 (duplicate
 * row + I1 mid-insertion); after the fix T1/T2/T3 are all clean growth.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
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
const CONV = "s9359-test";
function filler(tag: string): string { return tag + "-" + "z".repeat(900); }

test("#9359: three consecutive anchor-less resends book each user row once and never trip I1", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9359-test-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";

    const logLines: Array<{ level: string; msg: string }> = [];
    setLogCapture((level, msg) => logLines.push({ level, msg }));
    setRegistryForTest({});
    const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");

    const upstream = http.createServer((req, res) => {
        req.on("data", () => {});
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-1", object: "chat.completion",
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
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
        routes: { ["http://127.0.0.1:" + upstreamPort]: {} },
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000, {
            preserveRecentMessages: 3, preserveRecentTokens: 0,
            compress: { minCompressRange: 500, maxSummaryLength: 20_000, minSummaryLength: 50 },
        }),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false,
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
        autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false,
        releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const url = "http://127.0.0.1:" + proxyPort + "/bili/http://127.0.0.1:" + upstreamPort + "/v1/chat/completions";
    const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-bili-plugin": "dsh",
        "x-bili-plugin-conversation": CONV,
        "x-acp-session": CONV,
    };
    const post = (messages: Array<{ role: string; content: string; reasoning_content?: string }>) =>
        fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...messages] }) });

    try {
        // T1: cold turn — books user F1 + captured reply (with anchor).
        const r1 = await post([{ role: "user", content: filler("F1") }]);
        assert.equal(r1.status, 200, "T1 should succeed");
        // #9470: the anchor rides the REASONING channel (reasoning_content).
        const message1 = ((await r1.json()) as { choices?: Array<{ message?: { content?: string; reasoning_content?: string } }> }).choices?.[0]?.message ?? {};
        const content1 = message1.content ?? "";
        const reasoning1 = message1.reasoning_content ?? "";
        const anchorMatch = reasoning1.match(/<bili-anchor rid="(\d+)"><\/bili-anchor>/);
        assert.ok(anchorMatch, "T1 reply must carry a bili-anchor (#9470: in reasoning_content)");
        // The anchor-blind resend: the carrier held ONLY the anchor, so a
        // client that drops bili-internal markers drops the (then empty)
        // field entirely — the same shape bili's own strip walk produces
        // (empty carrier => field removed, never "").
        const echoed = content1;

        // T2: first anchor-less full resend [F1, echo1, F2].
        const r2 = await post([
            { role: "user", content: filler("F1") },
            { role: "assistant", content: echoed },
            { role: "user", content: filler("F2") },
        ]);
        assert.equal(r2.status, 200, "T2 should succeed");
        const message2 = ((await r2.json()) as { choices?: Array<{ message?: { content?: string } }> }).choices?.[0]?.message ?? {};
        // #9475: T2 is the first anchor-less resend, so the detector flags the
        // session and T2's reply rides the anchor on the TEXT carrier
        // (message.content). This harness simulates an ANCHOR-BLIND client (it
        // drops bili wire artifacts), so strip the anchor back off the echo —
        // otherwise T3 would carry an anchor and take the incremental path
        // instead of the anchor-less full-parse this regression targets (#9359
        // re-booked F2 at T3 via role-blind pairing).
        const echoed2 = (message2.content ?? "").replace(/<bili-anchor rid="\d+"><\/bili-anchor>/g, "");

        // T3: SECOND consecutive anchor-less full resend [F1, echo1, F2, echo2, F3].
        // This is the #9359 trigger: with role-blind pairing the echoed assistant
        // (echo1) stole F2's slot and F2 was re-booked as a duplicate row.
        const r3 = await post([
            { role: "user", content: filler("F1") },
            { role: "assistant", content: echoed },
            { role: "user", content: filler("F2") },
            { role: "assistant", content: echoed2 },
            { role: "user", content: filler("F3") },
        ]);
        assert.equal(r3.status, 200, "T3 should succeed");

        // --- assertions ---------------------------------------------------
        const rows = st.egressStateView(CONV) ?? [];
        // Each user filler must be booked EXACTLY once (no duplicate rows).
        for (const tag of ["F1", "F2", "F3"]) {
            const needle = filler(tag);
            const hits = rows.filter((r) => (r.bytes ?? "").includes(needle)).length;
            assert.equal(hits, 1, "user filler " + tag + " must appear exactly once in the ledger, got " + hits + " (rows=" + rows.length + ")");
        }
        // No I1 violation across any turn; every turn must report clean growth.
        const violations = logLines.filter((l) => /I1 violation/i.test(l.msg));
        assert.deepEqual(violations.map((v) => v.msg), [], "no I1 violation may be reported across T1/T2/T3");
        const clean = logLines.filter((l) => /clean growth verdict/i.test(l.msg));
        assert.ok(clean.length >= 3, "expected a clean-growth verdict per turn, got " + clean.length);
    } finally {
        store.closeQuietly();
        proxy.close();
        proxy.closeIdleConnections?.();
        upstream.close();
        upstream.closeIdleConnections?.();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
