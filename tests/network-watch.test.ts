import { test } from "node:test";
import assert from "node:assert/strict";
import { networkSignature, startNetworkChangeWatcher } from "../src/network-watch.ts";

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(pred: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
        if (Date.now() >= deadline) throw new Error("waitFor timed out");
        await wait(10);
    }
}

test("networkSignature: deterministic non-empty snapshot", () => {
    const first = networkSignature();
    assert.equal(typeof first, "string");
    assert.ok(first.length > 0);
    assert.equal(first, networkSignature());
    assert.match(first, /^if=.*;dns=/);
});

test("startNetworkChangeWatcher: acts only after a changed signature settles", async () => {
    let sig = "a";
    const calls: Array<[string, string]> = [];
    const watcher = startNetworkChangeWatcher({
        pollMs: 5,
        settleMs: 60,
        retryMs: 1000,
        readSignature: () => sig,
        onChange: (previous, current) => { calls.push([previous, current]); return true; },
    });
    try {
        await wait(20);
        const changedAt = Date.now();
        let triggeredAt = 0;
        sig = "b";
        await waitFor(() => {
            if (calls.length === 0) return false;
            if (triggeredAt === 0) triggeredAt = Date.now();
            return true;
        });
        assert.deepEqual(calls[0], ["a", "b"]);
        assert.ok(triggeredAt - changedAt >= 50, "must not fire before the settle window");
    } finally {
        watcher.stop();
    }
});

test("startNetworkChangeWatcher: a change that returns to baseline is ignored", async () => {
    let sig = "a";
    const calls: Array<[string, string]> = [];
    const watcher = startNetworkChangeWatcher({
        pollMs: 5,
        settleMs: 80,
        retryMs: 1000,
        readSignature: () => sig,
        onChange: (previous, current) => { calls.push([previous, current]); return true; },
    });
    try {
        await wait(20);
        sig = "b";
        await wait(20);
        sig = "a";
        await wait(150);
        assert.equal(calls.length, 0);
    } finally {
        watcher.stop();
    }
});

test("startNetworkChangeWatcher: retries after onChange reports failure", async () => {
    let sig = "a";
    const calls: Array<[string, string]> = [];
    const watcher = startNetworkChangeWatcher({
        pollMs: 5,
        settleMs: 10,
        retryMs: 40,
        readSignature: () => sig,
        onChange: (previous, current) => {
            calls.push([previous, current]);
            return calls.length >= 2;
        },
    });
    try {
        await wait(20);
        sig = "b";
        await waitFor(() => calls.length >= 2);
        assert.deepEqual(calls[0], ["a", "b"]);
        assert.deepEqual(calls[1], ["a", "b"]);
    } finally {
        watcher.stop();
    }
});

test("startNetworkChangeWatcher: stop() prevents later callbacks", async () => {
    let sig = "a";
    let calls = 0;
    const watcher = startNetworkChangeWatcher({
        pollMs: 5,
        settleMs: 10,
        retryMs: 100,
        readSignature: () => sig,
        onChange: () => { calls++; return true; },
    });
    watcher.stop();
    sig = "b";
    await wait(80);
    assert.equal(calls, 0);
});
