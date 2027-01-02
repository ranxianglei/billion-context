import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { entryScriptFingerprint } from "../src/instance.js";
import {
    ensureProxyRunning, runOwnerHeartbeatWorker, stopProxy, stopProxyGuarded,
    type LauncherDeps, type WatcherRegistration,
} from "../src/launcher.js";

// A virtual healthy instance and an already-running, controllable heartbeat.
// No proxy, worker thread, socket or wall-clock sleep is needed.
const scriptPath = fileURLToPath(import.meta.url);
let portNumber = 10000;
function fixture(t: TestContext, lane = "pi", parentPid = process.pid) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const port = ++portNumber;
    const origin = `http://127.0.0.1:${port}`;
    const messages: string[] = [];
    const sleeps: number[] = [];
    const owners: number[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    let deliver: (msg: string) => void = () => assert.fail("missing heartbeat listener");
    const commands: string[] = [];
    const release = runOwnerHeartbeatWorker(origin, process.pid, 5000, () => ({
        on(event, listener) { if (event === "message") deliver = listener; },
        unref() {},
        postMessage(message) { commands.push(message); },
        async terminate() { return 0; },
    }));
    t.after(release);
    const deps: LauncherDeps = {
        scriptPath,
        fetchHealthInfo: async () => ({ ok: true, instanceId: "synthetic", watchdog: { armed: true } }),
        readInstanceFile: () => ({
            origin, port, lane, host: "127.0.0.1", pid: process.pid, instanceId: "synthetic",
            startedAt: Date.now(), passthrough: false, mitmDomains: [], modelWindows: {},
            codeFingerprint: entryScriptFingerprint(scriptPath),
        }),
        isConnectable: async () => true,
        spawnImpl: () => assert.fail("must reuse the shared proxy"),
        attachDiag: message => messages.push(message),
        sleep: async ms => { sleeps.push(ms); },
    };
    type Result = WatcherRegistration | Promise<WatcherRegistration>;
    async function attachAs(parentPid: number, ...results: Result[]) {
        deps.registerWatcher = results.length === 0 ? undefined : async (target, pid, signal) => {
            signals.push(signal);
            assert.equal(target, origin);
            owners.push(pid);
            return results.shift() ?? "failed";
        };
        const handle = await ensureProxyRunning({ host: "127.0.0.1", port, lane, parentPid, passthrough: false, debug: false }, deps);
        assert.equal(handle.attached, true);
        t.after(() => stopProxy(handle));
        return handle;
    }
    async function advance(ms: number) {
        t.mock.timers.tick(ms);
        await nextTurn();
    }
    const attach = (...results: Result[]) => attachAs(parentPid, ...results);
    return { attach, attachAs, advance, deps, owners, signals, sleeps, commands, release, ack: () => deliver("ack"),
        recoveries: () => messages.filter(m => m.includes("watcher registration recovered")) };
}

test("external Pi awaits the first POST only, then automatically recovers the same owner", async t => {
    const f = fixture(t);
    const first = Promise.withResolvers<WatcherRegistration>();
    let returned = false;
    const attaching = f.attach(first.promise, "ok").then(handle => { returned = true; return handle; });
    await nextTurn();
    assert.deepEqual(f.owners, [process.pid]);
    assert.equal(returned, false);
    first.resolve("failed");
    const handle = await attaching;
    assert.equal(handle.watcherRegistration, "failed");
    assert.deepEqual(f.sleeps, [], "no launcher backoff before Pi is ready");
    await f.advance(499);
    assert.deepEqual(f.owners, [process.pid]);
    assert.equal(f.recoveries().length, 0);
    await f.advance(1);
    assert.deepEqual(f.owners, [process.pid, process.pid]);
    assert.equal(handle.watcherRegistration, "ok");
    assert.equal(f.recoveries().length, 1);
    f.ack();
    await f.advance(5000);
    assert.equal(f.owners.length, 2);
    assert.equal(f.recoveries().length, 1);
});

test("Pi exhausts only two background retries and still accepts a later heartbeat ACK", async t => {
    const f = fixture(t);
    await f.attach("failed", "failed", "failed");
    assert.equal(f.owners.length, 1);
    await f.advance(500);
    assert.equal(f.owners.length, 2);
    await f.advance(500);
    await f.advance(5000);
    assert.equal(f.owners.length, 3);
    assert.equal(f.recoveries().length, 0);
    f.ack();
    assert.equal(f.recoveries().length, 1);
});

for (const result of ["refused", "ok"] as const) {
    test(`Pi ${result} is conclusive on the first attempt`, async t => {
        const f = fixture(t);
        const handle = await f.attach(result);
        assert.equal(handle.watcherRegistration, result);
        assert.equal(handle.refusedWatcher, result === "refused" ? true : undefined);
        await f.advance(5000);
        f.ack();
        assert.equal(f.owners.length, 1);
        assert.equal(f.recoveries().length, 0);
    });
}

test("a background refusal ends retries and clears the pending failure without claiming recovery", async t => {
    const f = fixture(t);
    const handle = await f.attach("failed", "refused");
    assert.equal(handle.watcherRegistration, "failed");
    await f.advance(500);
    await f.advance(500);
    assert.equal(handle.refusedWatcher, true);
    f.ack();
    assert.equal(f.owners.length, 2);
    assert.equal(f.recoveries().length, 0);
});

for (const [lane, pid] of [["pi", process.pid + 1], ["codex", process.pid], ["claude", process.pid]] as const) {
    test(`${lane} with ${pid === process.pid ? "own" : "foreign"} pid keeps synchronous retries`, async t => {
        const f = fixture(t, lane, pid);
        const handle = await f.attach("failed", "failed", "ok");
        assert.equal(handle.watcherRegistration, "ok");
        assert.deepEqual(f.owners, [pid, pid, pid]);
        assert.deepEqual(f.sleeps, [500, 500]);
    });
}

test("a heartbeat ACK cancels the queued Pi retry", async t => {
    const f = fixture(t);
    await f.attach("failed");
    f.ack();
    await f.advance(500);
    assert.equal(f.owners.length, 1);
    assert.equal(f.recoveries().length, 1);
});

test("stopping Pi during backoff cancels recovery and releases only its own heartbeat reference", async t => {
    const f = fixture(t);
    const handle = await f.attach("failed");
    await stopProxyGuarded(handle, async () => assert.fail("never shut down a shared proxy"));
    stopProxy(handle);
    assert.deepEqual(f.commands, []);
    await f.advance(500);
    f.ack();
    assert.equal(f.owners.length, 1);
    assert.equal(f.recoveries().length, 0);
    f.release();
    assert.deepEqual(f.commands, ["stop"]);
});

test("a replaced Pi retry cannot report a stale success or clear the new pending owner", async t => {
    const f = fixture(t);
    const late = Promise.withResolvers<WatcherRegistration>();
    const attaching = f.attach("failed", late.promise);
    await nextTurn();
    assert.equal(f.owners.length, 1);
    const old = await attaching;
    await f.advance(500);
    assert.equal(f.owners.length, 2);
    const current = await f.attach("failed", "ok");
    f.release();
    stopProxy(old);
    late.resolve("ok");
    await nextTurn();
    assert.equal(f.recoveries().length, 0);
    await f.advance(500);
    assert.equal(f.owners.length, 4);
    assert.equal(f.recoveries().length, 1);
    stopProxy(current);
    assert.deepEqual(f.commands, ["stop"]);
});

test("TCP-only BUSY evidence keeps the existing awaited registration budget", async t => {
    const f = fixture(t);
    f.deps.fetchHealthInfo = async () => undefined;
    await f.attach("failed", "failed", "ok");
    assert.deepEqual(f.sleeps, [500, 500]);
    assert.equal(f.owners.length, 3);
});

test("stop aborts an in-flight Pi retry and ignores a late refusal", async t => {
    const f = fixture(t);
    const late = Promise.withResolvers<WatcherRegistration>();
    const attaching = f.attach("failed", late.promise);
    await nextTurn();
    assert.equal(f.owners.length, 1);
    const handle = await attaching;
    await f.advance(500);
    const signal = f.signals[1];
    assert.equal(signal?.aborted, false);
    stopProxy(handle);
    assert.equal(signal?.aborted, true);
    late.resolve("refused");
    await f.advance(5000);
    f.ack();
    assert.equal(handle.refusedWatcher, undefined);
    assert.equal(handle.watcherRegistration, "failed");
    assert.equal(f.owners.length, 2);
    assert.equal(f.recoveries().length, 0);
});

test("Pi re-arms a shared worker after its previous one-shot ACK", async t => {
    const f = fixture(t);
    const previous = await f.attach("ok");
    f.ack();
    await f.attach("failed");
    stopProxy(previous);
    assert.deepEqual(f.commands, ["requestAck"]);
    f.ack();
    await f.advance(500);
    assert.equal(f.owners.length, 2);
    assert.equal(f.recoveries().length, 1);
});

test("a foreign registration on the same origin cannot cancel Pi recovery", async t => {
    const f = fixture(t);
    await f.attach("failed", "ok");
    const foreign = process.pid + 1;
    await f.attachAs(foreign, "failed", "failed", "ok");
    assert.deepEqual(f.sleeps, [500, 500]);
    await f.advance(500);
    assert.deepEqual(f.owners, [process.pid, foreign, foreign, foreign, process.pid]);
    assert.equal(f.recoveries().length, 1);
});

test("default watcher POST keeps the timeout diagnostic and aborts a live retry on stop", async t => {
    const f = fixture(t);
    const warnings: string[] = [];
    t.mock.method(console, "error", (line: string) => warnings.push(line));
    const requests: AbortSignal[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: { signal: AbortSignal }) => {
        requests.push(init.signal);
        if (requests.length === 1) throw Object.assign(new Error("watcher timed out"), { name: "TimeoutError" });
        return new Promise<Response>((_, reject) => {
            init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
        });
    });
    const attaching = f.attach();
    await nextTurn();
    assert.equal(requests.length, 1);
    const handle = await attaching;
    assert.ok(warnings[0]?.includes(handle.origin));
    assert.ok(warnings[0]?.includes(`owner pid ${process.pid}`));
    assert.match(warnings[0], /TimeoutError/);
    await f.advance(500);
    assert.equal(requests[1].aborted, false);
    stopProxy(handle);
    assert.equal(requests[1].aborted, true);
    await f.advance(5000);
    assert.equal(requests.length, 2);
    assert.equal(warnings.length, 1, "intentional cancellation is silent");
});
