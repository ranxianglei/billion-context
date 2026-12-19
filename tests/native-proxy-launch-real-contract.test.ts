import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { entryScriptFingerprint } from "../src/instance.ts";
import { ensureProxyRunningLite } from "../src/agent/native-proxy-launch.ts";
import { rmrf } from "./tmp-rm.ts";

// The slim launcher must read what the REAL server/instance.ts writers produce
// and what the REAL /__bili/health answers (#8497: it once required
// status:"ok" and a "proxy-instances" dir, so it never attached and spawned a
// second proxy that died on the busy port).
const ENV_KEYS = ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "BILI_CONFIG_FILE", "BILI_PARENT_PID", "BILI_LAUNCHER_LANE", "BILI_SPAWN_FINGERPRINT", "BILI_SPAWN_WAIT_MS", "BILI_SLOW_START_GRACE_MS", "BILLION_CONTEXT_PROXY"];

function opts(): ProxyOptions {
    return {
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1:1", routes: {}, proxy: "", proxyMode: "direct", proxySource: "direct",
        modelContextLimit: 400_000, kernelConfig: defaultConfig(400_000), compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false, autoUpdate: false,
        autoRestartOnUpdate: false, advisoryCheck: false, releaseNotesCheck: false, compat: { roles: {} }, streamErrorShape: "protocol",
        passthroughSource: null, updateTag: "latest", mitm: { enabled: false, domains: [] },
    };
}

async function withIsolatedEnv(fn: (root: string) => Promise<void>): Promise<void> {
    const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of Object.keys(process.env)) if (k.startsWith("BILI_")) delete process.env[k];
    delete process.env.BILLION_CONTEXT_PROXY;
    const root = mkdtempSync(path.join(tmpdir(), "bili-native-launch-"));
    process.env.XDG_STATE_HOME = path.join(root, "state");
    process.env.XDG_CONFIG_HOME = path.join(root, "config");
    mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
    mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
    const cfg = path.join(root, "billion-context.json");
    writeFileSync(cfg, '{"providers":{}}\n', "utf8");
    process.env.BILI_CONFIG_FILE = cfg;
    try {
        await fn(root);
    } finally {
        for (const k of ENV_KEYS) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        rmrf(root);
    }
}

async function waitReady(origin: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
        try {
            if ((await fetch(`${origin}/__bili/health`, { signal: AbortSignal.timeout(500) })).status === 200) return;
        } catch {}
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("proxy did not become ready");
}

test("slim launcher attaches to a proxy registered by the real server writers (no spawn)", async () => {
    await withIsolatedEnv(async (root) => {
        _setStoreForTest(new SessionStore({ enabled: false }));
        setRegistryForTest({});
        const script = path.join(root, "entry.js");
        writeFileSync(script, "// fake entry\n", "utf8");
        process.env.BILI_SPAWN_FINGERPRINT = entryScriptFingerprint(script)!;
        process.env.BILI_LAUNCHER_LANE = "omp";
        process.env.BILI_PARENT_PID = String(process.ppid);
        const server = await startServer(opts());
        if (!server.listening) await once(server, "listening");
        const addr = server.address();
        assert.ok(addr !== null && typeof addr === "object");
        const origin = `http://127.0.0.1:${addr.port}`;
        try {
            await waitReady(origin);
            process.env.BILI_SPAWN_WAIT_MS = "300";
            const got = await ensureProxyRunningLite({ host: "127.0.0.1", port: 0, passthrough: false, debug: false, lane: "omp" }, { scriptPath: script });
            assert.equal(got.origin, origin);
            assert.equal(got.port, addr.port);
        } finally {
            server.close();
            server.closeAllConnections?.();
        }
    });
});

test("slim launcher spawns when no compatible proxy is registered", async () => {
    await withIsolatedEnv(async (root) => {
        const marker = path.join(root, "spawned");
        const script = path.join(root, "entry.js");
        writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");\n`, "utf8");
        process.env.BILI_SPAWN_WAIT_MS = "1500";
        process.env.BILI_SLOW_START_GRACE_MS = "0";
        await assert.rejects(ensureProxyRunningLite({ host: "127.0.0.1", port: 0, passthrough: false, debug: false, lane: "omp" }, { scriptPath: script }));
        assert.equal(existsSync(marker), true, "no proxy registered: the launcher must have spawned the entry script");
    });
});
