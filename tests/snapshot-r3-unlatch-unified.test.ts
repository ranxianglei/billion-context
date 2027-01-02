/**
 * #9527 review S2: r3-unlatch under the UNIFIED store — the route must clear
 * BOTH latch planes (the persisted row AND the in-memory breaker), so an
 * operator "unstick" actually re-arms the R3 400 channel for that sid.
 *
 * The legacy-mode branch (501/400 gating) is pinned by
 * tests/issue5874-2x2-p3.test.ts M3.2; this file pins the unified-store
 * happy path: strike → strike → latch (persisted) → operator unlatch →
 * BOTH planes cold again.
 *
 * Why the in-memory plane is asserted via the tracker singleton instead of a
 * post-unlatch 400: the R3 fault only fires on an EMPTY pin ledger, and ANY
 * turn that reaches the forward (including the latching turn and failed
 * forwards alike) records content-derived ids into the egress ledger — from
 * then on the tail form degrades on a live ledger (#9212 retired path, D1
 * drift class: never a fault). That is the #5874 design, not a gap: the
 * behavioral 400 re-arm is only observable on a sid that never completed a
 * turn. The tracker is a process singleton and the server runs IN this
 * process (startServer in-line), so r3FaultTracker.isLatched IS the state
 * the gate and the admin route read — asserting it across the route call
 * tests exactly the route's clearLatched loop (the untested path S2 flags).
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { r3FaultTracker } from "../src/snapshot/plane.ts";

process.env.BILI_PERSIST_ZSTD = "0";
// The R3 gate is an egress-OFF plugin-lane mechanism (#8804): pin the plane
// off so a host config cannot flip it mid-suite (same discipline as the
// issue5874 2×2 suite).
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
// The subject of this test: the unified store is what makes the latch routes
// live (legacy mode 501s them — pinned in M3.2).
process.env.BILI_STORAGE_UNIFIED = "full";

const SID = "e2e-sess-unlatch";
const PLUGIN_HEADERS = { "content-type": "application/json", "x-bili-plugin": "e2e-agent", "x-acp-session": SID } as Record<string, string>;

/** The B1 collection fault: a tail-form array with an empty entry. */
function brokenTurn(): string {
    return JSON.stringify({
        model: "gpt-e2e",
        stream: true,
        input: [
            { type: "message", role: "user", content: "first" },
            { type: "message", role: "user", content: "second" },
            { type: "message", role: "user", content: "third" },
        ],
        biliMsgIds: ["u1", ""],
    });
}

test("M3.3 (#9527): r3-unlatch under the unified store clears BOTH planes — persisted row AND in-memory breaker", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-r3-unlatch-"));
    const envKeys = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"] as const;
    const previous = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    for (const k of envKeys) process.env[k] = dir;

    // debounceMs is deliberately HUGE — hermeticity (#9527 review round 3).
    // The conversations claim row (namespace=pluginAgent) rides the DEBOUNCED
    // save batch alongside the messages ledger, and a conversation-bound sid
    // SKIPS the R3 fault path (D2/#7064: the session IS the identity). With
    // the old 15ms debounce a load-slowed turn3 could land AFTER turn1's
    // flush → snapConvBound=true → D2 skip → no strike → no latch → the list
    // assertion failed (reproduced under parallel suite load). At 60s nothing
    // flushes mid-test, so all three gates deterministically see an unclaimed
    // sid. Everything the test asserts on is synchronous and debounce-immune:
    // the latch write/clear (snapR3LatchWrite / snapR3LatchClear) and the
    // forwarded turn's claim+ledger rows (the pre-forward durability ingest,
    // lane-run.ts ingestRowsNow — better-sqlite3, lands before the response).
    // Teardown is safe: _resetStoreForTest → closeQuietly → cancelAll clears
    // the pending 60s timers.
    const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 60_000 });
    _setStoreForTest(store);

    // The stub fails every forward (500): the latching turn must not succeed
    // as a clean turn — the test is about the latch planes, not a happy path.
    const bodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            bodies.push(Buffer.concat(chunks).toString("utf8"));
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "e2e stub failure", type: "server_error" } }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const proxyOpts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-e2e": { context: 400_000 } } } },
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: true,
        logFile: "off",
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
    };
    const proxy = await startServer(proxyOpts);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const base = `http://127.0.0.1:${proxyPort}`;
    const turnUrl = `${base}/bili/http://127.0.0.1:${upstreamPort}/v1/responses`;
    const brokenTurnRequest = (): Promise<Response> =>
        fetch(turnUrl, { method: "POST", headers: PLUGIN_HEADERS, body: brokenTurn() });

    try {
        // 1. unified store → the latch routes are live (legacy mode 501s them).
        const list0 = await (await fetch(`${base}/__bili/snapshot/r3-latches`)).json() as { ok: boolean; count: number };
        assert.equal(list0.ok, true, "the latch list is live under the unified store");
        assert.equal(list0.count, 0, "a fresh store has no latched sids");

        // 2-3. broken turns 1-2: strikes, both zero-contact 400s.
        for (let i = 1; i <= 2; i++) {
            const res = await brokenTurnRequest();
            assert.equal(res.status, 400, `broken turn ${i}: strike ${i}/3 → 400`);
            assert.equal(res.headers.get("x-bili-snapshot"), "identity");
            await res.text();
        }
        assert.equal(bodies.length, 0, "both strikes are zero-contact — nothing reached upstream");

        // 4. broken turn 3: strike 3 trips the breaker → the turn is NO longer
        // rejected (it degrades and forwards; the stub's 500 is incidental).
        const res3 = await brokenTurnRequest();
        assert.notEqual(res3.status, 400, "the latching turn is served (degraded), not rejected");
        await res3.text();
        assert.ok(bodies.length >= 1, "the latching turn reached upstream");

        // 5. the latch is persisted and visible to the operator.
        const list1 = await (await fetch(`${base}/__bili/snapshot/r3-latches`)).json() as { ok: boolean; count: number; latched: Array<{ sessRaw: string }> };
        assert.equal(list1.count, 1, "the latched sid is listed");
        const sessRaw = list1.latched[0].sessRaw;
        assert.equal(sessRaw, SID, "the row carries the raw sid the gate saw");

        // 6. both latch planes are HOT before the unlatch: the persisted row
        // (step 5) and the in-memory breaker (this line).
        assert.equal(r3FaultTracker.isLatched(SID), true, "the in-memory breaker latched on strike 3");

        // 7. the operator unsticks it.
        const un = await fetch(`${base}/__bili/snapshot/r3-unlatch`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessRaw }),
        });
        assert.equal(un.status, 200, "a well-formed unlatch under the unified store succeeds");
        const unJson = await un.json() as { ok: boolean; persistedRowCleared: boolean };
        assert.equal(unJson.ok, true);
        assert.equal(unJson.persistedRowCleared, true, "the persisted row is cleared");

        // 8. THE GAP THIS TEST EXISTS FOR (S2): the in-memory breaker was
        // cleared alongside the row — the route's clearLatched loop ran. A
        // stale in-process latch would keep the sid on the legacy path for
        // the rest of the process even after the operator "unstick".
        assert.equal(r3FaultTracker.isLatched(SID), false, "unlatch cleared the in-memory breaker, not just the persisted row");
        const list9 = await (await fetch(`${base}/__bili/snapshot/r3-latches`)).json() as { count: number };
        assert.equal(list9.count, 0, "the unlatched sid is gone from the list");

        // 10. the pipeline survives the unlatch: a broken turn on the (now
        // live-ledger) sid degrades per D1 and still forwards — no crash, no
        // 400 (the 400 channel needs an empty ledger; see the header note).
        const before = bodies.length;
        const res10 = await brokenTurnRequest();
        assert.notEqual(res10.status, 400, "live-ledger tail form degrades (D1), never faults");
        await res10.text();
        assert.equal(bodies.length, before + 1, "the degraded turn still forwards");
    } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        _resetStoreForTest();
        for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        rmSync(dir, { recursive: true, force: true });
    }
});
