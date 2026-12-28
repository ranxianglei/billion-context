/**
 * #9496 (F1) — egress/reset must clear the issued-anchor ext, or stripping
 * clients wedge into a permanent 500 loop.
 *
 * Mechanism (the BLOCKER both round-1 reviewers flagged): a turn books its
 * reply and save() writes egress:lastAnchorRid (the issued anchor). An
 * operator reset drops the session's whole op-log BUT (pre-fix) left that ext
 * set. The next anchor-less turn from a stripping client then arms the
 * anchor-lost probe, reads the STALE lastAnchorRid, and cuts at a rid the just
 * wiped ledger no longer holds -> IncrementalResendError -> hard 500. The turn
 * never books, so the same body 500s again on every retry — no self-heal, and
 * the reset contract ("the next turn starts fresh from what the client sends")
 * is violated for exactly the clients this PR exists to serve.
 *
 * This drives the real server: T1 books an anchored reply (ext set) -> the
 * operator resets -> the ext is cleared -> the next anchor-less turn
 * re-bootstraps with a 200 instead of wedging. Pins the PRIMARY fix (the ext
 * delete in the reset handler) directly via getSessionExt, not just the
 * empty-ledger backstop.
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
const CONV = "s9496-reset-test";
const ANCHOR_EXT = "egress:lastAnchorRid";
function filler(tag: string): string { return tag + "-" + "z".repeat(200); }

test("#9496 F1: egress/reset clears the issued-anchor ext so the next anchor-less turn re-bootstraps (no 500 wedge)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9496-reset-"));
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
        compat:
            { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
        autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false,
        releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const base = "http://127.0.0.1:" + proxyPort;

    const url = base + "/bili/http://127.0.0.1:" + upstreamPort + "/v1/chat/completions";
    const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-bili-plugin": "dsh",
        "x-bili-plugin-conversation": CONV,
        "x-acp-session": CONV,
    };
    const post = (messages: Array<{ role: string; content: string }>) =>
        fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...messages] }) });
    const admin = async (method: "GET" | "POST", route: string, body?: unknown): Promise<{ status: number; json: any }> => {
        const resp = await fetch(base + route, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: resp.status, json: await resp.json() as unknown };
    };

    try {
        // T1: cold turn — books the user row + an anchored reply; save() writes
        // egress:lastAnchorRid (the issued anchor).
        const r1 = await post([{ role: "user", content: filler("F1") }]);
        assert.equal(r1.status, 200, "T1 should succeed");
        const message1 = ((await r1.json()) as { choices?: Array<{ message?: { content?: string; reasoning_content?: string } }> }).choices?.[0]?.message ?? {};
        const content1 = message1.content ?? "";
        const reasoning1 = message1.reasoning_content ?? "";
        assert.ok(/<bili-anchor rid="\d+"><\/bili-anchor>/.test(reasoning1), "T1 reply must carry a bili-anchor (#9470: in reasoning_content) — the precondition that arms the stale-ext wedge");
        // The anchor-less echo: the carrier held ONLY the anchor, so a client
        // that drops bili-internal markers drops the (then empty) field.
        const echoed = content1;

        // The issued-anchor ext is set after T1 (precondition for the wedge).
        const extAfterT1 = store.getSessionExt(CONV, ANCHOR_EXT);
        assert.equal(typeof extAfterT1, "number", "egress:lastAnchorRid must be set after an anchored turn, got " + JSON.stringify(extAfterT1));

        // The operator resets the session: the op-log is dropped AND (with the
        // #9496 fix) the issued-anchor ext is cleared.
        const reset = await admin("POST", "/__bili/egress/reset", { sessionId: CONV });
        assert.equal(reset.status, 200, JSON.stringify(reset.json));
        assert.equal(reset.json.ok, true, "reset must succeed");
        assert.equal(reset.json.hadLog, true, "T1 booked rows, so the reset had a log to drop");

        // The PRIMARY fix, pinned directly: the ext is cleared by the reset.
        const extAfterReset = store.getSessionExt(CONV, ANCHOR_EXT);
        assert.equal(extAfterReset, undefined, "egress/reset must clear egress:lastAnchorRid (the row it names was just wiped), got " + JSON.stringify(extAfterReset));

        // T2: the anchor-less full resend a stripping client sends next. Pre-fix
        // this read the STALE ext, cut at a dead rid, and hard-500'd every retry.
        const r2 = await post([
            { role: "user", content: filler("F1") },
            { role: "assistant", content: echoed },
            { role: "user", content: filler("F2") },
        ]);
        assert.equal(r2.status, 200, "the post-reset anchor-less turn must re-bootstrap with a 200, NOT wedge into a 500 loop (got " + r2.status + ")");

        // And the session genuinely re-bootstrapped: F2 is booked fresh.
        const rows = store.egressOpLogStore()?.egressStateView(CONV) ?? [];
        const f2Hits = rows.filter((r) => (r.bytes ?? "").includes(filler("F2"))).length;
        assert.ok(f2Hits >= 1, "the fresh turn must book F2 from the client's conversation, got " + f2Hits + " rows=" + rows.length);
    } finally {
        setLogCapture(null);
        store.closeQuietly();
        proxy.close();
        proxy.closeIdleConnections?.();
        upstream.close();
        upstream.closeIdleConnections?.();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
