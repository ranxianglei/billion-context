import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { installNativeFetchIntercept, type NativeInterceptState } from "../src/agent/native-intercept.js";
import { runFetchIntegrityCheckForTest } from "../src/agent/fetch-chain/index.js";

// #5959: coexistence regression for the LIVE DSH shape. The DSH
// experimental-inspector's fetch observer (installFetchObserver) refuses to
// start unless globalThis.fetch is a plain data property ("value" in the
// descriptor) — pre-fix bili installed a guarded ACCESSOR, so the inspector
// threw "inspector: globalThis.fetch is an accessor and cannot be observed
// safely" and never observed. #6017 moved the install to a data property; this
// file pins the two coexistence ORDERINGS the data-property form must survive,
// which the #6017 self-heal suite does not cover:
//   (1) observer-first — a third-party observer is ALREADY installed when bili
//       chains on top (the observer becomes bili's adopted downstream);
//   (2) observer refresh — the observer re-installs over bili's top after the
//       fact and is adopted, and the slot must stay observable throughout.
// Hermetic log surface (#2827): fetch-chain diagnostics land in the shared
// bili.log, so redirect XDG_STATE_HOME at a throwaway dir for the life of the
// file (node --test runs each file in its own process).
const STATE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "bili-5959-state-"));
const PREV_XDG_STATE_HOME = process.env.XDG_STATE_HOME;
process.env.XDG_STATE_HOME = STATE_ROOT;
after(() => {
    if (PREV_XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = PREV_XDG_STATE_HOME;
    fs.rmSync(STATE_ROOT, { recursive: true, force: true });
});

function fakeFetch(sink: string[]) {
    return (async (input: string | URL | Request, _init?: RequestInit) => {
        sink.push(typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
}

/** Verbatim guard from @deepseek-ai/dsh-experimental-inspector (network.js
 *  installFetchObserver): the observer refuses to start on an accessor slot.
 *  Kept byte-identical to the upstream check so a regression to an accessor
 *  install trips the SAME error the inspector throws. */
function inspectorGuard(): void {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    const original = globalThis.fetch;
    if (typeof original !== "function") throw new Error("inspector: globalThis.fetch is unavailable");
    if (descriptor !== void 0 && !("value" in descriptor))
        throw new Error("inspector: globalThis.fetch is an accessor and cannot be observed safely");
}

/** DSH installFetchObserver shape: requires a data-property slot, then
 *  replaces fetch with an observation wrapper that records every URL it is
 *  called with and forwards downstream. Returns the wrapper. */
function installObserver(base: typeof fetch, sink: string[]): typeof fetch {
    inspectorGuard(); // the observer only starts on a data-property slot
    return (async (input: string | URL | Request, init?: RequestInit) => {
        sink.push(typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
        return base(input, init);
    }) as typeof fetch;
}

/** #5959: drive one integrity-watchdog check synchronously (the data-property
 *  install heals evictions on the next tick instead of in a setter). */
function tick(): void {
    assert.equal(runFetchIntegrityCheckForTest(), true, "integrity watchdog must be armed");
}

function biliState(): NativeInterceptState {
    return { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001") };
}

test("#5959: observer-first — a third-party fetch observer installed before bili survives under the data-property chain", async () => {
    const saved = globalThis.fetch;
    const nativeSink: string[] = [];
    const observerSink: string[] = [];
    const nativeFetch = fakeFetch(nativeSink);
    const { _resetForTest } = await import("../src/agent/native-intercept.js");
    _resetForTest({ anchor: nativeFetch });
    globalThis.fetch = nativeFetch; // a plain assignment → data property
    try {
        // The DSH inspector installs its observer FIRST (the live ordering).
        const observer = installObserver(nativeFetch, observerSink);
        globalThis.fetch = observer;
        inspectorGuard(); // the observer's own write leaves a data property

        // bili chains on top of the observer.
        assert.equal(installNativeFetchIntercept(biliState()), true);
        // The slot must STILL be a data property — the observer's guard (and
        // DSH's experimental-inspector) passes verbatim. Pre-fix this slot was
        // a guarded accessor and the inspector refused to start (#5959).
        inspectorGuard();
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
        assert.ok(descriptor !== undefined && "value" in descriptor, "bili's install over an observer stays a data property");
        assert.equal(descriptor.writable, true);
        assert.equal(descriptor.configurable, true);
        assert.equal(descriptor.enumerable, true);

        // Model traffic routes bili → observer → native; the observer (bili's
        // adopted downstream) keeps seeing every request.
        const res = await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST" });
        assert.equal(res.status, 200);
        // Non-model traffic passes through untouched — the observer still observes it.
        await globalThis.fetch("https://registry.npmjs.org/billion-context");

        // Idle watchdog ticks must not disturb the coexisting observer or
        // regress the slot, and routing keeps working afterwards.
        const settled = globalThis.fetch;
        tick();
        tick();
        assert.equal(globalThis.fetch, settled, "idle ticks never disturb the observer-first chain");
        inspectorGuard();
        const res2 = await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST" });
        assert.equal(res2.status, 200);
    } finally {
        // Reset BEFORE restoring ambient fetch so the restore does not route
        // through the live guard and emit a spurious third-party-install line.
        _resetForTest();
        globalThis.fetch = saved;
    }
    // The observer sees the proxy-rewritten model URL and the untouched
    // pass-through URL, in order; native fetch mirrors it exactly (the observer
    // is transparent — it forwards every URL downstream).
    assert.deepEqual(observerSink, [
        "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
        "https://registry.npmjs.org/billion-context",
        "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
    ]);
    assert.deepEqual(nativeSink, observerSink);
});

test("#5959: an observer refresh after bili install is adopted — the slot stays observable and observation survives the re-chain", async () => {
    const saved = globalThis.fetch;
    const nativeSink: string[] = [];
    const firstSink: string[] = [];
    const refreshSink: string[] = [];
    const nativeFetch = fakeFetch(nativeSink);
    const { _resetForTest } = await import("../src/agent/native-intercept.js");
    _resetForTest({ anchor: nativeFetch });
    globalThis.fetch = nativeFetch;
    try {
        // Observer-first baseline, then bili on top.
        const first = installObserver(nativeFetch, firstSink);
        globalThis.fetch = first;
        assert.equal(installNativeFetchIntercept(biliState()), true);
        inspectorGuard(); // bili's data-property install over the observer

        // The inspector refreshes its wrapper (e.g. a reconnect): it reads the
        // slot (bili's top — a data property, so its guard passes), wraps it,
        // and writes. This is a third-party assignment eviction (#1158 shape).
        const refreshed = installObserver(globalThis.fetch, refreshSink);
        globalThis.fetch = refreshed;

        tick(); // the watchdog adopts the refreshed observer as downstream
        // #5959 invariant: the heal must leave the slot a DATA property, so the
        // inspector's guard still passes verbatim after adoption.
        inspectorGuard();
        const d = Object.getOwnPropertyDescriptor(globalThis, "fetch");
        assert.ok(d !== undefined && "value" in d, "adoption over an observer refresh stays a data property");

        const res = await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST" });
        assert.equal(res.status, 200);
    } finally {
        _resetForTest();
        globalThis.fetch = saved;
    }
    // The refreshed observer is bili's adopted downstream, so it sees the
    // proxy-rewritten model URL. (The deeper chain shape below it — the older
    // observer and native fetch — is governed by the #1662 re-entry termination,
    // which that suite owns; this test pins only the #5959 observability.)
    assert.deepEqual(refreshSink, ["http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages"]);
});