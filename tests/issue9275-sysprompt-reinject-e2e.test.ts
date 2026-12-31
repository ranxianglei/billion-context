/**
 * #9275 lane-level e2e: a declare-once client keeps its system on the wire.
 *
 * The unit test (issue9275-sysprompt-reinject.test.ts) pins the storage split
 * (sys_in = RAW, bytes = assembled) and the helper. This test pins the WIRING
 * through the real request path: startServer → lane-run re-injection →
 * assembly → booking → flow-authority render → upstream bytes.
 *
 * Pinned:
 *   1. Turn 2 with NO system: the outbound system carries the re-injected
 *      client head AND bili's blocks (the issue's exact symptom — before the
 *      fix the wire degraded to the compress prompt alone).
 *   2. The ledger keeps the RAW client system (sys_in) and the booked bytes
 *      stay the full assembly across the omission turn.
 *   3. A NEW system on turn 3 wins outright (client truth), the old head does
 *      not resurrect on the wire or in the table.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startFakeUpstream } from "./wire-contract-fakes.ts";
import { clientReplyFromProxy } from "./helpers/egress-echo.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue9275-e2e-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

const MODEL = "claude-test";

interface Harness {
    proxyUrl: string;
    store: SessionStore;
    close(): Promise<void>;
}

async function startHarness(fakeUrl: string): Promise<Harness> {
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue9275-e2e-store-"));
    const store = new SessionStore({ dir: storeDir, enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    setRegistryForTest({});
    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: fakeUrl,
        routes: { [fakeUrl]: { models: { [MODEL]: { context: 100_000 } } } },
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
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
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const port = (proxy.address() as { port: number }).port;
    return {
        proxyUrl: `http://127.0.0.1:${port}/bili/${fakeUrl}`,
        store,
        close: () => new Promise<void>((resolve, reject) => proxy.close((e) => (e ? reject(e) : resolve()))),
    };
}

async function sendTurn(h: Harness, sessionId: string, system: unknown, extra: Record<string, unknown> = {}): Promise<{ status: number; text: string }> {
    const res = await fetch(`${h.proxyUrl}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": sessionId },
        body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: true, system, messages: [{ role: "user", content: "hi" }], ...extra }),
    });
    const text = await res.text();
    if (res.status !== 200) console.error(`[e2e-9275] turn status ${res.status}: ${text.slice(0, 2000)}`);
    return { status: res.status, text };
}

function tableSystem(store: SessionStore, sessionId: string): string | undefined {
    const view = store.egressOpLogStore()?.egressStateView(sessionId) ?? [];
    const row = view.find((r) => r.rid === 0);
    return row?.bytes;
}

function rawSystem(store: SessionStore, sessionId: string): string | undefined {
    return store.egressOpLogStore()?.egressSystemInput(sessionId) ?? undefined;
}

test("#9275 e2e: a declare-once client keeps its system on the wire from turn 2 on", async () => {
    const fake = await startFakeUpstream("anthropic");
    let h: Harness | undefined;
    try {
        h = await startHarness(fake.url);
        const sessionId = "e2e-9275-reinject";

        // Turn 1: the client declares its system ONCE.
        const res1 = await sendTurn(h, sessionId, "E2E-9275-SYS-A");
        assert.equal(res1.status, 200, "turn 1 completes");
        assert.ok(rawSystem(h.store, sessionId)?.includes("E2E-9275-SYS-A"), "turn 1 books the RAW client system");

        // #9675/#9732: the full-history path is retired. Turn 2 keeps the proxy's turn-1 reply
        // (stamps and all) in the conversation and appends the new user turn, as a real host does;
        // a hardcoded assistant turn is a bootstrap against a non-empty ledger and is refused 500.
        const echo1 = clientReplyFromProxy("anthropic", res1.text, true);
        assert.ok(echo1, "turn 1 returns a model reply the host can keep");
        // Turn 2: the client sends NO system (declare-once + rely-on-cache).
        const res2 = await sendTurn(h, sessionId, undefined, {
            messages: [
                { role: "user", content: "hi" },
                echo1,
                { role: "user", content: "again" },
            ],
        });
        assert.equal(res2.status, 200, "turn 2 completes");

        const booked2 = tableSystem(h.store, sessionId);
        assert.ok(booked2 !== undefined && booked2.includes("E2E-9275-SYS-A"), `the omission turn does not degrade the booked system: ${booked2?.slice(0, 200)}`);
        assert.ok(rawSystem(h.store, sessionId)?.includes("E2E-9275-SYS-A"), "sys_in keeps the RAW client system across the omission turn");

        const cap2 = fake.requests[1]?.body as { system?: unknown } | undefined;
        assert.ok(cap2, "turn 2 reached upstream");
        const wire2 = typeof cap2.system === "string" ? cap2.system : JSON.stringify(cap2.system);
        assert.ok(wire2.includes("E2E-9275-SYS-A"), "the wire carries the re-injected client head (the issue's symptom)");
        assert.ok(wire2.includes("Compression Philosophy"), "the wire keeps bili's blocks alongside the client head");

        // Turn 3: the client sends a NEW system — client truth wins.
        const echo2 = clientReplyFromProxy("anthropic", res2.text, true);
        assert.ok(echo2, "turn 2 returns a model reply the host can keep");
        const res3 = await sendTurn(h, sessionId, "E2E-9275-SYS-C", {
            messages: [
                { role: "user", content: "hi" },
                echo1,
                { role: "user", content: "again" },
                echo2,
                { role: "user", content: "third" },
            ],
        });
        assert.equal(res3.status, 200, "turn 3 completes");
        const booked3 = tableSystem(h.store, sessionId);
        assert.ok(booked3 !== undefined && booked3.includes("E2E-9275-SYS-C"), `the table follows the new system: ${booked3?.slice(0, 200)}`);
        assert.ok(!booked3.includes("E2E-9275-SYS-A"), "the old head does not resurrect in the table");
        assert.ok(rawSystem(h.store, sessionId)?.includes("E2E-9275-SYS-C"), "sys_in follows the client's new truth");

        const cap3 = fake.requests[2]?.body as { system?: unknown } | undefined;
        assert.ok(cap3, "turn 3 reached upstream");
        const wire3 = typeof cap3.system === "string" ? cap3.system : JSON.stringify(cap3.system);
        assert.ok(wire3.includes("E2E-9275-SYS-C"), "turn 3 wire carries the new head");
        assert.ok(!wire3.includes("E2E-9275-SYS-A"), "no stale system resurrected on the wire");
        assert.equal(fake.violations.length, 0, `fake upstream violations: ${fake.violations.join(";")}`);
    } finally {
        await h?.close();
        await fake.close();
    }
});
