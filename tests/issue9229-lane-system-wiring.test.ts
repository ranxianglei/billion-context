/**
 * #9229 — lane-level wiring pin: the flow table books the CLIENT system head (A),
 * the outbound wire renders the assembled A+B.
 *
 * The storage-layer tests (issue9229-system-flow-authority.test.ts) pin the
 * record/read contract in isolation. This file pins the two LANE-RUN wiring
 * points that those tests cannot reach:
 *   (a) src/server/lane-run.ts books `systemText: clientSystem` — the system row
 *       holds the client's raw head (A), NOT the assembled outbound (A+B). If the
 *       write leg were reverted to `outboundSystem ?? clientSystem`, the injected
 *       standing section would leak into the row and the row-would-not-contain-it
 *       assertion below fails.
 *   (b) the stale-head guard is pinned at the unit level by
 *       seedClientSystemFromFlow (issue9229-system-flow-authority.test.ts); the
 *       lane e2e cannot reach it because an egress-incremental turn that drops
 *       the system 500s on a frozen-rid rewrite before the render runs.
 *
 * Harness mirrors egress-authority-pinned.test.ts / issue9209-anthropic-egress-
 * wiring.test.ts (real server + fake upstream). openai wire + biliMsgIds is the
 * setup that actually drives the egress record leg.
 */
import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";

const MODEL = "gpt-test";
const HEAD = `HEAD_A_9229 ${"x".repeat(64)}`;
// The injected standing section's header — present on the wire (A+B), must NOT
// be in the booked system row (A).
const STANDING_MARKER = "ACP TAGS";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

test("#9229 lane wiring: the flow table books the client head (A); the wire renders A+B", async () => {
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    const dir = mkdtempSync(join(tmpdir(), "bili-9229-lane-"));
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    setLogCapture(() => {});
    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);
        const seenBodies: string[] = [];
        upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                seenBodies.push(Buffer.concat(chunks).toString("utf8"));
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ id: "c", object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
            });
        });
        upstream.listen(0, "127.0.0.1");
        await listen(upstream);
        const llmUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: llmUrl,
            routes: { [llmUrl]: { models: { [MODEL]: { context: 400_000 } } } },
            modelContextLimit: 400_000, kernelConfig: defaultConfig(400_000),
            compress: { injectTool: false, injectNudge: false },
            promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
            log: false, debug: false, passthrough: false, autoUpdate: false,
            compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
            autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        };
        srv = await startServer(opts);
        await listen(srv);
        const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
        const sid = "conv-9229-lane";
        const resp = await fetch(`${base}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sid, "x-bili-plugin": "opencode" },
            body: JSON.stringify({ model: MODEL, stream: false, biliMsgIds: ["i0", "i1"], messages: [{ role: "system", content: HEAD }, { role: "user", content: `hello ${"y".repeat(64)}` }] }),
            signal: AbortSignal.timeout(30_000),
        });
        assert.equal(resp.status, 200, `turn must succeed (got ${resp.status})`);
        // Two egress-sync flushes so the booked row lands before the DB read.
        const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
        assert.equal(await race(store.afterNextFlush(sid), 10_000), true, "first flush landed");
        assert.equal(await race(store.afterNextFlush(sid), 10_000), true, "second flush settled");

        const db = new DatabaseSync(join(dir, "sessions", "index.db"), { readOnly: true });
        let row: string | null;
        try {
            const r = db.prepare("SELECT bytes FROM egress_flow WHERE session_id = ? AND msgid = 'egress-system'").get(sid) as { bytes: string } | undefined;
            row = r?.bytes ?? null;
        } finally { db.close(); }

        assert.ok(row !== null, "the system row (rid 0) was booked");
        assert.ok(row!.startsWith("HEAD_A_9229"), `the booked row carries the client head (got ${JSON.stringify(row!.slice(0, 40))})`);
        assert.ok(!row!.includes(STANDING_MARKER), `the table holds the CLIENT head (A), not the assembled outbound (A+B): the injected standing section (\"${STANDING_MARKER}\") must NOT leak into the row`);

        // The wire is the assembled A+B: client head + the injected standing section.
        const wire = JSON.parse(seenBodies[seenBodies.length - 1] || "{}") as { messages?: Array<{ role?: string; content?: unknown }> };
        const wireSystem = (wire.messages ?? [])
            .filter((m) => m.role === "system" || m.role === "developer")
            .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
            .join("\n");
        assert.ok(wireSystem.includes("HEAD_A_9229"), "the client head rides on the wire");
        assert.ok(wireSystem.includes(STANDING_MARKER), `the injected standing section rides on the wire (the wire is A+B, the table is A)`);
        assert.ok(wireSystem.length > (row?.length ?? 0), "the wire system (A+B) is longer than the booked row (A)");
    } finally {
        if (srv) await new Promise((r) => srv!.close(() => r(undefined)));
        if (upstream) await new Promise((r) => upstream!.close(() => r(undefined)));
    }
});
