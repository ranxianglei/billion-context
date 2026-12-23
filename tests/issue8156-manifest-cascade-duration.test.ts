// #8156: the plugin manifest's capabilities.externalSummary.maxToolDurationMs was
// built from the GLOBAL compress config only, while the executor honours the
// global→provider→model cascade per request. A provider- or model-level budget
// longer than the global one therefore left the agent-side bridge on the
// hard-coded 60s floor while the executor ran the longer budget — the same
// "timeout after 60000ms" shape as the caller-abort defect in #8146, but
// produced by a manifest under-advertisement rather than a missing abort signal.
// Fix: the manifest advertises an upper bound over EVERY statically-known chain
// (global + every provider/model). An over-estimate is harmless because the
// executor's own batch deadline returns the receipt first.
// This suite pins the cascade-walk helper AND the manifest wiring:
//   1. the helper returns the max totalTimeoutMs over all enabled chains
//      (global + every provider + every model), falls back to the default
//      budget for an enabled chain with no explicit budget, and returns
//      undefined when no chain is enabled;
//   2. the manifest advertises the cascade max when the raw cascade is passed
//      (the admin route), and falls back to the resolved global config when it
//      is not (test harnesses / embeds without route context).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";

import { defaultConfig, type Config } from "acp-kernel";
import { handlePluginManifest } from "../src/plugin.ts";
import { externalSummaryMaxToolDurationMsAcross } from "../src/external-summary-surface.ts";
import type { CompressSettings, ProviderRoutes } from "../src/config.ts";

process.env.BILI_PERSIST = "0";

const DEFAULT_BUDGET_TOTAL_TIMEOUT_MS = 50_000;

function chain(totalTimeoutMs: number | undefined, enabled = true): CompressSettings["externalSummary"] {
    return {
        enabled,
        targets: enabled ? ["glm/glm-4.9-flash"] : [],
        ...(totalTimeoutMs !== undefined ? { budget: { totalTimeoutMs, targetTimeoutMs: Math.min(totalTimeoutMs, 25_000), maxSummaryBytes: 64 * 1024 } } : {}),
    };
}

function captureManifestBody(config: Config, maxToolDurationMs?: number): Record<string, unknown> {
    let body = "";
    const res = {
        writeHead(): void {},
        end(chunk?: string | Buffer): void { if (typeof chunk === "string") body += chunk; },
    } as unknown as ServerResponse;
    handlePluginManifest(res, config, undefined, maxToolDurationMs);
    return JSON.parse(body) as Record<string, unknown>;
}

function capsOf(body: Record<string, unknown>): { enabled?: boolean; maxToolDurationMs?: number } {
    return (body.capabilities as { externalSummary?: { enabled?: boolean; maxToolDurationMs?: number } }).externalSummary ?? {};
}

test("#8156 helper returns the global budget when only the global chain is enabled", () => {
    const global: CompressSettings = { externalSummary: chain(100_000) };
    assert.equal(externalSummaryMaxToolDurationMsAcross(global, {}), 100_000);
});

test("#8156 helper returns the max when a provider chain has a longer budget", () => {
    const global: CompressSettings = { externalSummary: chain(100_000) };
    const routes: ProviderRoutes = {
        "https://example.com": { compress: { externalSummary: chain(300_000) } },
    };
    assert.equal(externalSummaryMaxToolDurationMsAcross(global, routes), 300_000);
});

test("#8156 helper returns the max when a model chain has a longer budget", () => {
    const global: CompressSettings = { externalSummary: chain(100_000) };
    const routes: ProviderRoutes = {
        "https://example.com": { models: { "model-a": { compress: { externalSummary: chain(400_000) } } } },
    };
    assert.equal(externalSummaryMaxToolDurationMsAcross(global, routes), 400_000);
});

test("#8156 helper returns the global budget when a provider chain is shorter", () => {
    const global: CompressSettings = { externalSummary: chain(100_000) };
    const routes: ProviderRoutes = {
        "https://example.com": { compress: { externalSummary: chain(50_000) } },
    };
    assert.equal(externalSummaryMaxToolDurationMsAcross(global, routes), 100_000);
});

test("#8156 helper returns undefined when no chain is enabled", () => {
    const global: CompressSettings = { externalSummary: chain(100_000, false) };
    const routes: ProviderRoutes = {
        "https://example.com": { compress: { externalSummary: chain(300_000, false) } },
    };
    assert.equal(externalSummaryMaxToolDurationMsAcross(global, routes), undefined);
});

test("#8156 helper returns undefined when no chain is configured at all", () => {
    assert.equal(externalSummaryMaxToolDurationMsAcross(undefined, {}), undefined);
});

test("#8156 helper falls back to the default budget when an enabled chain has no budget", () => {
    const global: CompressSettings = { externalSummary: chain(undefined) };
    assert.equal(externalSummaryMaxToolDurationMsAcross(global, {}), DEFAULT_BUDGET_TOTAL_TIMEOUT_MS);
});

test("#8156 helper ignores a disabled provider chain even with a long budget", () => {
    const global: CompressSettings = { externalSummary: chain(100_000) };
    const routes: ProviderRoutes = {
        "https://example.com": { compress: { externalSummary: chain(300_000, false) } },
    };
    assert.equal(externalSummaryMaxToolDurationMsAcross(global, routes), 100_000);
});

test("#8156 manifest advertises the cascade max when the raw cascade is passed", () => {
    const config = {
        ...defaultConfig(100_000),
        externalSummary: { enabled: true, targets: [], budget: { totalTimeoutMs: 100_000, targetTimeoutMs: 50_000, maxSummaryBytes: 64 * 1024 } },
    } as Config;
    const global: CompressSettings = { externalSummary: chain(100_000) };
    const routes: ProviderRoutes = {
        "https://example.com": { compress: { externalSummary: chain(300_000) } },
    };
    const maxToolDurationMs = externalSummaryMaxToolDurationMsAcross(global, routes);
    const body = captureManifestBody(config, maxToolDurationMs);
    const caps = capsOf(body);
    assert.equal(caps.enabled, true);
    assert.equal(caps.maxToolDurationMs, 300_000);
});

test("#8156 manifest falls back to the resolved global config when the cascade is not passed", () => {
    const config = {
        ...defaultConfig(100_000),
        externalSummary: { enabled: true, targets: [], budget: { totalTimeoutMs: 180_000, targetTimeoutMs: 90_000, maxSummaryBytes: 64 * 1024 } },
    } as Config;
    const body = captureManifestBody(config);
    const caps = capsOf(body);
    assert.equal(caps.enabled, true);
    assert.equal(caps.maxToolDurationMs, 180_000);
});

test("#8156 manifest omits the capability when the global chain is disabled", () => {
    const config = { ...defaultConfig(100_000) } as Config;
    const body = captureManifestBody(config, 300_000);
    assert.equal((body.capabilities as { externalSummary?: unknown }).externalSummary, undefined);
});
