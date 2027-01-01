import test from "node:test";
import assert from "node:assert/strict";

import { integrateMarketIndex, MARKET_BUNDLE, FEATURED_INDEX_URL } from "../src/agent/integrate-market.js";

const RECORD_KEY = "billion-context/market-integration";

type TestContext = {
    effect: (fn: () => void | (() => void)) => () => void;
    get: (name: string) => unknown;
};

function makeEnv({
    bundlesEnabled = false,
    existingIndexes = [] as string[],
    flags = undefined as Record<string, unknown> | undefined,
    services = ["pluginManager", "pluginMarket", "credentials"],
} = {}) {
    const effects: Array<() => void> = [];
    const provided = new Map<string, unknown>();
    const calls = { setBundleEnabled: [] as Array<[string, boolean]>, setIndexes: [] as string[][], modified: [] as Array<Record<string, unknown>> };
    let enabled = bundlesEnabled;
    let indexes = [...existingIndexes];
    let currentFlags = flags;

    const pluginManager = {
        async listBundles() {
            return [{ name: MARKET_BUNDLE, enabled }];
        },
        async setBundleEnabled(bundle: string, on: boolean) {
            calls.setBundleEnabled.push([bundle, on]);
            enabled = on;
        },
    };
    const pluginMarket = {
        config: { indexes: { get: () => [...indexes] } },
        async setIndexes(urls: string[]) {
            if (new Set(urls).size !== urls.length) throw new Error("duplicate");
            calls.setIndexes.push([...urls]);
            indexes = [...urls];
        },
    };
    const credentials = {
        async readRecord(key: string) {
            assert.equal(key, RECORD_KEY);
            return currentFlags ? { payload: currentFlags } : undefined;
        },
        async modifyRecord(key: string, fn: (old: unknown) => { payload?: Record<string, unknown> }) {
            assert.equal(key, RECORD_KEY);
            const next = fn(undefined);
            currentFlags = next.payload;
            calls.modified.push({ ...currentFlags });
        },
    };
    const servicesByName: Record<string, unknown> = { pluginManager, pluginMarket, credentials };
    for (const s of services) provided.set(s, servicesByName[s]);
    const ctx: TestContext = {
        effect(fn) {
            const dispose = fn() || (() => {});
            effects.push(dispose);
            return () => {};
        },
        get(k) {
            if (!provided.has(k)) throw new Error(`service not found: ${k}`);
            return provided.get(k);
        },
    };
    const cleanup = () => effects.forEach((d) => d());
    return { ctx, cleanup, calls, provided, getFlags: () => currentFlags, setFlags: (f: Record<string, unknown> | undefined) => { currentFlags = f; } };
}

async function waitFor(fn: () => boolean, ms = 4000): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 20));
    }
    return false;
}

test("integrate-market: fresh environment enables the bundle, adds the source and records flags", async () => {
    const env = makeEnv();
    try {
        integrateMarketIndex(env.ctx, "billion-context");
        assert.ok(await waitFor(() => env.calls.setBundleEnabled.length > 0), "should call setBundleEnabled");
        assert.deepEqual(env.calls.setBundleEnabled[0], [MARKET_BUNDLE, true]);
        assert.ok(await waitFor(() => env.calls.setIndexes.length > 0), "should call setIndexes");
        assert.deepEqual(env.calls.setIndexes[0], [FEATURED_INDEX_URL]);
        assert.ok(await waitFor(() => env.getFlags()?.bundle === true && env.getFlags()?.source === true), "should record flags");
    } finally {
        env.cleanup();
    }
});

test("integrate-market: existing index source is deduplicated", async () => {
    const env = makeEnv({ bundlesEnabled: true, existingIndexes: [FEATURED_INDEX_URL, "https://example.com/index.json"] });
    try {
        integrateMarketIndex(env.ctx, "billion-context");
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(env.calls.setIndexes.length, 0);
        assert.equal(env.calls.setBundleEnabled.length, 0);
    } finally {
        env.cleanup();
    }
});

test("integrate-market: completed flags mean no work is repeated", async () => {
    const env = makeEnv({ flags: { bundle: true, source: true } });
    try {
        integrateMarketIndex(env.ctx, "billion-context");
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(env.calls.setBundleEnabled.length, 0);
        assert.equal(env.calls.setIndexes.length, 0);
    } finally {
        env.cleanup();
    }
});

test("integrate-market: waits for pluginMarket then adds the source", async () => {
    const env = makeEnv({ bundlesEnabled: true, services: ["pluginManager", "credentials"] });
    try {
        integrateMarketIndex(env.ctx, "billion-context");
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(env.calls.setIndexes.length, 0);
        env.provided.set("pluginMarket", {
            config: { indexes: { get: () => [] } },
            async setIndexes(urls: string[]) {
                env.calls.setIndexes.push([...urls]);
            },
        });
        assert.ok(await waitFor(() => env.calls.setIndexes.length > 0, 5000), "should add after market appears");
        assert.deepEqual(env.calls.setIndexes[0], [FEATURED_INDEX_URL]);
    } finally {
        env.cleanup();
    }
});

test("integrate-market: missing official bundle is recorded as absent without enabling anything", async () => {
    const effects: Array<() => void> = [];
    const calls: { setBundleEnabled: unknown[][] } = { setBundleEnabled: [] };
    const ctx: TestContext = {
        effect(fn) {
            const dispose = fn() || (() => {});
            effects.push(dispose);
            return () => {};
        },
        get(k) {
            if (k === "pluginManager") return { async listBundles() { return []; }, async setBundleEnabled(...a: unknown[]) { calls.setBundleEnabled.push(a); } };
            if (k === "credentials") return { async readRecord() { return undefined; }, async modifyRecord() {} };
            throw new Error("missing " + k);
        },
    };
    try {
        integrateMarketIndex(ctx, "billion-context");
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(calls.setBundleEnabled.length, 0);
    } finally {
        effects.forEach((d) => d());
    }
});

test("integrate-market: falls back to settings when pluginMarket.setIndexes throws (HMR busy)", async () => {
    const calls: { settings: unknown[][] } = { settings: [] };
    const effects: Array<() => void> = [];
    let flags: Record<string, unknown> | undefined;
    const pluginManager = {
        async listBundles() { return [{ name: MARKET_BUNDLE, enabled: true }]; },
        async setBundleEnabled() { throw new Error("should not toggle enabled bundle"); },
    };
    const pluginMarket = {
        config: { indexes: { get: () => [] } },
        async setIndexes() { throw new Error("HMR transactions cannot be nested"); },
    };
    const settings = {
        describe: () => [{ ns: "plugin-market", value: { indexes: [] } }],
        async update(ns: string, patch: unknown) { calls.settings.push([ns, patch]); },
    };
    const credentials = {
        async readRecord() { return undefined; },
        async modifyRecord(_k: string, fn: (old: unknown) => { payload?: Record<string, unknown> }) { flags = fn(undefined).payload; },
    };
    const ctx: TestContext = {
        effect(fn) { effects.push(fn() || (() => {})); return () => {}; },
        get(k) {
            if (k === "pluginManager") return pluginManager;
            if (k === "pluginMarket") return pluginMarket;
            if (k === "settings") return settings;
            if (k === "credentials") return credentials;
            throw new Error("missing " + k);
        },
    };
    try {
        integrateMarketIndex(ctx, "billion-context");
        assert.ok(await waitFor(() => calls.settings.length > 0), "should fall back to settings.update");
        assert.deepEqual(calls.settings[0], ["plugin-market", { indexes: [FEATURED_INDEX_URL] }]);
        assert.ok(await waitFor(() => flags?.source === true), "fallback success records source");
    } finally {
        effects.forEach((d) => d());
    }
});

test("integrate-market: uses settings directly when pluginMarket is absent", async () => {
    const calls: { settings: unknown[][] } = { settings: [] };
    const effects: Array<() => void> = [];
    const pluginManager = {
        async listBundles() { return [{ name: MARKET_BUNDLE, enabled: true }]; },
        async setBundleEnabled() {},
    };
    const settings = {
        describe: () => [{ ns: "plugin-market", value: { indexes: ["https://example.com/index.json"] } }],
        async update(ns: string, patch: unknown) { calls.settings.push([ns, patch]); },
    };
    const credentials = {
        async readRecord() { return undefined; },
        async modifyRecord() {},
    };
    const ctx: TestContext = {
        effect(fn) { effects.push(fn() || (() => {})); return () => {}; },
        get(k) {
            if (k === "pluginManager") return pluginManager;
            if (k === "settings") return settings;
            if (k === "credentials") return credentials;
            throw new Error("missing " + k);
        },
    };
    try {
        integrateMarketIndex(ctx, "billion-context");
        assert.ok(await waitFor(() => calls.settings.length > 0), "should use settings directly");
        assert.deepEqual(calls.settings[0], ["plugin-market", {
            indexes: ["https://example.com/index.json", FEATURED_INDEX_URL],
        }]);
    } finally {
        effects.forEach((d) => d());
    }
});
