/**
 * #9229 lane-level e2e: the flow table's system row IS the outbound system.
 *
 * The unit storage test (issue9229-flow-system-authority.test.ts test 7) pins
 * recordEgressTurn + readFlowSystem; the per-wire unit tests pin toWire. This
 * test pins the WIRING between them through the real request path: startServer
 * → runLane → recordEgressLaneTurn → flow read → toWire → upstream bytes.
 *
 * Pinned:
 *   1. An egress-on anthropic turn renders the flow table's system row bytes
 *      as-is: the client's multi-block system (two cache breakpoints) is
 *      flattened to ONE block whose text === the booked table row and whose
 *      cache_control is the client's first breakpoint (the table holds a flat
 *      string — that flattening is the ruling "flow 表是啥渲染啥", disclosed
 *      in the PR body + CHANGELOG).
 *   2. A changed system across turns follows the table — no stale resurrection
 *      (the old anchor patch's whole job, now the table's job).
 *   3. The legacy assembly is NOT what reaches the wire: legacy would keep the
 *      client's two-block array (head = src.system) — one block proves the
 *      flow read fired (recorded !== null && bookedSystem non-empty).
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue9229-e2e-"));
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
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue9229-e2e-store-"));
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
    if (res.status !== 200) console.error(`[e2e-9229] turn status ${res.status}: ${text.slice(0, 2000)}`);
    return { status: res.status, text };
}

function tableSystem(store: SessionStore, sessionId: string): string | undefined {
    const view = store.egressOpLogStore()?.egressStateView(sessionId) ?? [];
    const row = view.find((r) => r.rid === 0);
    return row?.bytes;
}

test("#9229 e2e: the outbound system renders the flow table's row — flattening + no stale across turns", async () => {
    const fake = await startFakeUpstream("anthropic");
    let h: Harness | undefined;
    try {
        h = await startHarness(fake.url);
        const sessionId = "e2e-9229-flow";
        const res1 = await sendTurn(h, sessionId, [
            { type: "text", text: "E2E-SYS-A-1", cache_control: { type: "ephemeral" } },
            { type: "text", text: "E2E-SYS-A-2", cache_control: { type: "ephemeral" } },
        ]);
        assert.equal(res1.status, 200, "turn 1 completes");

        const booked1 = tableSystem(h.store, sessionId);
        assert.ok(booked1 !== undefined && booked1.length > 0, "turn 1 booked a system row");
        assert.ok(booked1.includes("E2E-SYS-A-1") && booked1.includes("E2E-SYS-A-2"), `table holds the client head: ${booked1}`);

        const cap1 = fake.requests[0]?.body as { system?: unknown } | undefined;
        assert.ok(cap1, "turn 1 reached upstream");
        assert.ok(Array.isArray(cap1.system), `flow authority renders a block array, got ${JSON.stringify(cap1.system)}`);
        const blocks1 = cap1.system as Array<Record<string, unknown>>;
        assert.equal(blocks1.length, 1, `flow flattening: ONE block (legacy would keep the client's two)`);
        assert.equal(blocks1[0].text, booked1, "wire system text === booked table row (the ruling: 表是啥渲染啥)");
        assert.deepEqual(blocks1[0].cache_control, { type: "ephemeral" }, "the client's first breakpoint is carried");

        // #9675/#9732: the full-history path is retired. Turn 2 keeps the proxy's turn-1 reply
        // (stamps and all) in the conversation and appends the new user turn, as a real host does;
        // a hardcoded assistant turn is a bootstrap against a non-empty ledger and is refused 500.
        const echo = clientReplyFromProxy("anthropic", res1.text, true);
        assert.ok(echo, "turn 1 returns a model reply the host can keep");
        const res2 = await sendTurn(h, sessionId, "E2E-SYS-B", {
            messages: [
                { role: "user", content: "hi" },
                echo,
                { role: "user", content: "again" },
            ],
        });
        assert.equal(res2.status, 200, "turn 2 completes");
        const booked2 = tableSystem(h.store, sessionId);
        assert.ok(booked2 !== undefined && booked2.includes("E2E-SYS-B"), `table follows the change: ${booked2}`);
        assert.ok(!booked2.includes("E2E-SYS-A"), "the table never resurrects the old head");

        const cap2 = fake.requests[1]?.body as { system?: unknown } | undefined;
        assert.ok(cap2, "turn 2 reached upstream");
        const wire2 = typeof cap2.system === "string" ? cap2.system : JSON.stringify(cap2.system);
        assert.ok(wire2.includes("E2E-SYS-B"), "turn 2 wire carries the new head");
        assert.ok(!wire2.includes("E2E-SYS-A"), "no stale system resurrected on the wire");
        assert.equal(fake.violations.length, 0, `fake upstream violations: ${fake.violations.join("; ")}`);
    } finally {
        if (h) await h.close();
        await fake.close();
    }
});
