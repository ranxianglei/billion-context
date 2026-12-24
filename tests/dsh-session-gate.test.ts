/** #9180: the million-context session gate lives in the SERVER's session_ext
 *  store ("mc:enabled"), not in a local file. This suite pins both halves:
 *  the server-side flag store (real SessionStore in a temp dir) and the
 *  plugin-side cache/relay (stubbed engine HTTP surface) — including the
 *  fail-open contract (unreachable server => the historical always-on
 *  behavior, never a silent flip closed) and the synchronous cache update on
 *  the write path (a session switched off goes DIRECT on its next request). */
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { readSessionGateFlag, validGateSessionId, writeSessionGateFlag } from "../src/server/dsh-session-gate-store.ts";
import {
    configureSessionGate,
    gateAllowsSession,
    readSessionGateRemote,
    writeSessionGate,
    _resetSessionGateForTest,
} from "../src/agent/dsh-session-gate.ts";

// =====================================================================
// Part A — server side: the flag store over the real unified store
// =====================================================================

function withStore(fn: (store: SessionStore) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-gate-store-"));
    fs.mkdirSync(dir, { recursive: true });
    const store = new SessionStore({ dir, enabled: true });
    _setStoreForTest(store);
    try {
        fn(store);
    } finally {
        _resetStoreForTest();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test("gate store: absent row => compression allowed (the historical default)", () => {
    withStore(() => {
        assert.deepEqual(readSessionGateFlag("s-absent"), { ok: true, enabled: true });
    });
});

test("gate store: false writes an opt-out row, true overwrites it", () => {
    withStore((store) => {
        assert.deepEqual(writeSessionGateFlag("s1", false), { ok: true, enabled: false });
        assert.deepEqual(readSessionGateFlag("s1"), { ok: true, enabled: false });
        assert.deepEqual(writeSessionGateFlag("s1", true), { ok: true, enabled: true });
        assert.deepEqual(readSessionGateFlag("s1"), { ok: true, enabled: true });
        // The row lives under the pinned literal key in session_ext — a
        // rename would orphan every existing flag (silent reset to open).
        assert.equal(store.getSessionExt("s1", "mc:enabled"), true);
    });
});

test("gate store: rows are per-session", () => {
    withStore(() => {
        writeSessionGateFlag("s1", false);
        assert.deepEqual(readSessionGateFlag("s2"), { ok: true, enabled: true });
    });
});

test("gate store: ids are trimmed on both write and read", () => {
    withStore(() => {
        writeSessionGateFlag("  s3  ", false);
        assert.deepEqual(readSessionGateFlag("s3"), { ok: true, enabled: false });
    });
});

test("gate store: the route shape check rejects blank and oversized ids", () => {
    assert.equal(validGateSessionId(""), false);
    assert.equal(validGateSessionId("   "), false);
    assert.equal(validGateSessionId("x".repeat(257)), false);
    assert.equal(validGateSessionId("x".repeat(256)), true);
    assert.equal(validGateSessionId(" s4 "), true);
});

// =====================================================================
// Part B — plugin side: cache + relay over the engine's HTTP surface
// =====================================================================

type StubCall = { url: string; method: string; body?: string };

function stubBackend(handler: (call: StubCall) => { status: number; body: unknown }): {
    calls: StubCall[];
    config: Parameters<typeof configureSessionGate>[0];
} {
    const calls: StubCall[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
        const call: StubCall = {
            url: String(url),
            method: init?.method ?? "GET",
            body: typeof init?.body === "string" ? init.body : undefined,
        };
        calls.push(call);
        const r = handler(call);
        return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body } as unknown as Response;
    }) as unknown as typeof fetch;
    return { calls, config: { getBase: () => "http://gate.test", fetchImpl } };
}

function sidOf(call: StubCall): string {
    return new URL(call.url, "http://gate.test").searchParams.get("sessionId") ?? "";
}

async function until(predicate: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

afterEach(() => {
    _resetSessionGateForTest();
});

test("plugin gate: first sight fails open, then learns the server's answer", async () => {
    const backend = stubBackend((call) => ({ status: 200, body: { ok: true, sessionId: sidOf(call), enabled: false } }));
    configureSessionGate(backend.config);
    // First sight: nothing cached yet => the historical default (open) while
    // the revalidation is in flight.
    assert.equal(gateAllowsSession("s1"), true);
    await until(() => gateAllowsSession("s1") === false, "the server's opt-out lands in the cache");
    assert.equal(backend.calls.length, 1, "one fetch, not per-request hammering");
});

test("plugin gate: an open row stays open without refetching inside the TTL", () => {
    const backend = stubBackend((call) => ({ status: 200, body: { ok: true, sessionId: sidOf(call), enabled: true } }));
    configureSessionGate(backend.config);
    assert.equal(gateAllowsSession("s1"), true);
    assert.equal(gateAllowsSession("s1"), true);
    assert.equal(gateAllowsSession("s1"), true);
    assert.equal(backend.calls.length, 1, "the in-flight + cached entry serves the hot path");
});

test("plugin gate: an unreachable server serves the open default, retries bounded", async () => {
    const backend = stubBackend(() => ({ status: 503, body: { ok: false, error: "down" } }));
    configureSessionGate(backend.config);
    assert.equal(gateAllowsSession("s1"), true);
    await until(() => backend.calls.length === 1, "the revalidation attempt");
    // Within the failed-retry window the open default keeps serving without
    // another request — a dead server must not turn into a request storm.
    assert.equal(gateAllowsSession("s1"), true);
    assert.equal(backend.calls.length, 1);
});

test("plugin gate: an unusable body (ok but no enabled) fails open", async () => {
    const backend = stubBackend((call) => ({ status: 200, body: { ok: true, sessionId: sidOf(call) } }));
    configureSessionGate(backend.config);
    assert.equal(gateAllowsSession("s1"), true);
    await until(() => backend.calls.length === 1, "the revalidation attempt");
    assert.equal(gateAllowsSession("s1"), true);
});

test("plugin gate: the write path updates the cache synchronously on the confirmed answer", async () => {
    const backend = stubBackend((call) => {
        const enabled = call.method === "POST" && call.body !== undefined
            ? (JSON.parse(call.body) as { enabled?: unknown }).enabled === true
            : true;
        return { status: 200, body: { ok: true, sessionId: sidOf(call), enabled } };
    });
    configureSessionGate(backend.config);
    const result = await writeSessionGate("s2", false);
    assert.equal(result, false);
    // Synchronous: the very next hot-path call honors the opt-out — no wait
    // for revalidation. This is what makes "switch off => DIRECT next
    // request" true.
    assert.equal(gateAllowsSession("s2"), false);
    const post = backend.calls.find((c) => c.method === "POST");
    assert.ok(post !== undefined, "the write went out as a POST");
    assert.deepEqual(JSON.parse(post?.body ?? "{}"), { sessionId: "s2", enabled: false });
});

test("plugin gate: a failed write throws and leaves the cache untouched", async () => {
    const backend = stubBackend((call) => {
        if (call.method === "POST") return { status: 500, body: { ok: false, error: "boom" } };
        return { status: 200, body: { ok: true, sessionId: sidOf(call), enabled: true } };
    });
    configureSessionGate(backend.config);
    assert.equal(gateAllowsSession("s3"), true);
    await until(() => backend.calls.length >= 1, "the revalidation lands");
    await assert.rejects(() => writeSessionGate("s3", false), /session gate write failed/);
    assert.equal(gateAllowsSession("s3"), true, "the failed write did not flip the session off");
});

test("plugin gate: a blank id is rejected before any HTTP", async () => {
    const backend = stubBackend(() => ({ status: 200, body: { ok: true } }));
    configureSessionGate(backend.config);
    await assert.rejects(() => writeSessionGate("   ", false), /sessionId is required/);
    assert.equal(backend.calls.length, 0);
});

test("plugin gate: readSessionGateRemote reads fresh and warms the cache", async () => {
    const backend = stubBackend((call) => ({ status: 200, body: { ok: true, sessionId: sidOf(call), enabled: false } }));
    configureSessionGate(backend.config);
    assert.equal(await readSessionGateRemote("s4"), false);
    // The UI read warmed the cache: the hot path serves it without another fetch.
    assert.equal(gateAllowsSession("s4"), false);
    assert.equal(backend.calls.length, 1);
});

test("plugin gate: readSessionGateRemote throws when the source is down", async () => {
    const backend = stubBackend(() => ({ status: 503, body: { ok: false, error: "down" } }));
    configureSessionGate(backend.config);
    await assert.rejects(() => readSessionGateRemote("s5"), /session gate source unavailable/);
});

test("plugin gate: undefined and blank ids never fetch", () => {
    const backend = stubBackend(() => ({ status: 200, body: { ok: true } }));
    configureSessionGate(backend.config);
    assert.equal(gateAllowsSession(undefined), true);
    assert.equal(gateAllowsSession("   "), true);
    assert.equal(backend.calls.length, 0);
});

test("plugin gate: no backend wired => the open default, no fetch", () => {
    // configureSessionGate never called (e.g. apply() not run): every check
    // serves the historical default instead of throwing.
    assert.equal(gateAllowsSession("s6"), true);
});
