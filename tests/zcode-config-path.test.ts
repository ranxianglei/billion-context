// #9979: the zcode user config path must follow upstream getDataBaseDir() =
// ZCODE_DATA_BASE_DIR > home, getZCodeDataRootDir() = join(base, ".zcode"),
// CLI config at <dataRoot>/cli/config.json — the same derivation
// src/client-config.ts zcodeDataRoot() uses for the provider stores.
// Previously plugin-install hardcoded ~/.zcode/cli/config.json, so with
// ZCODE_DATA_BASE_DIR set install wrote a file ZCode never reads and doctor
// reported installed:false.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspectLanePresence, pluginInstall, pluginRemove } from "../src/plugin-install.ts";
import { rmrf } from "./tmp-rm.ts";

function biliZcodeConfig(): Record<string, unknown> {
    return {
        hooks: {
            enabled: true,
            events: {
                SessionStart: [{ hooks: [{ type: "process", command: "node", args: ["/opt/bili/dist/zcode/bootstrap-hook.js"] }] }],
            },
        },
        mcp: { servers: { bili: { type: "stdio", command: "node", args: ["/opt/bili/dist/zcode/mcp-entry.js"] } } },
    };
}

function writeJsonFile(file: string, data: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

function readJsonFile(file: string): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

async function withSandbox(fn: (dirs: { home: string; base: string }) => void | Promise<void>, opts: { envBase: boolean }): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-config-path-"));
    const home = path.join(root, "home");
    const base = path.join(root, "data-base");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(base, { recursive: true });
    const prevHome = process.env.HOME;
    const prevBase = process.env.ZCODE_DATA_BASE_DIR;
    process.env.HOME = home;
    if (opts.envBase) process.env.ZCODE_DATA_BASE_DIR = base;
    else delete process.env.ZCODE_DATA_BASE_DIR;
    try {
        await fn({ home, base });
    } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevBase === undefined) delete process.env.ZCODE_DATA_BASE_DIR;
        else process.env.ZCODE_DATA_BASE_DIR = prevBase;
        rmrf(root);
    }
}

test("ZCODE_DATA_BASE_DIR set: inspectLanePresence reads <base>/.zcode/cli/config.json", async () => {
    await withSandbox(({ base }) => {
        writeJsonFile(path.join(base, ".zcode", "cli", "config.json"), biliZcodeConfig());
        const presence = inspectLanePresence("zcode");
        assert.equal(presence.installed, true);
        assert.deepEqual(presence.targets, ["/opt/bili/dist/zcode/bootstrap-hook.js", "/opt/bili/dist/zcode/mcp-entry.js"]);
    }, { envBase: true });
});

test("ZCODE_DATA_BASE_DIR set: homedir-only config is NOT seen as installed", async () => {
    await withSandbox(({ home }) => {
        writeJsonFile(path.join(home, ".zcode", "cli", "config.json"), biliZcodeConfig());
        assert.equal(inspectLanePresence("zcode").installed, false);
    }, { envBase: true });
});

test("ZCODE_DATA_BASE_DIR unset: ~/.zcode/cli/config.json keeps working", async () => {
    await withSandbox(({ home }) => {
        writeJsonFile(path.join(home, ".zcode", "cli", "config.json"), biliZcodeConfig());
        assert.equal(inspectLanePresence("zcode").installed, true);
    }, { envBase: false });
});

test("ZCODE_DATA_BASE_DIR set: pluginInstall writes the base path and preserves existing user config", async () => {
    await withSandbox(({ home, base }) => {
        const homedirConfig = path.join(home, ".zcode", "cli", "config.json");
        writeJsonFile(homedirConfig, biliZcodeConfig());
        const homedirBefore = fs.readFileSync(homedirConfig, "utf8");

        const baseConfig = path.join(base, ".zcode", "cli", "config.json");
        writeJsonFile(baseConfig, {
            userSetting: { keep: true },
            hooks: {
                events: {
                    SessionStart: [{ hooks: [{ type: "process", command: "echo", args: ["user-hook"] }] }],
                },
            },
            mcp: { servers: { other: { type: "stdio", command: "node", args: ["/opt/other.js"] } } },
        });

        pluginInstall("zcode");

        const written = readJsonFile(baseConfig);
        assert.deepEqual(written.userSetting, { keep: true });
        const hooks = written.hooks as { enabled?: boolean; events?: { SessionStart?: unknown[] } };
        assert.equal(hooks.enabled, true);
        const sessionStart = hooks.events?.SessionStart ?? [];
        assert.equal(sessionStart.length, 2);
        assert.ok(JSON.stringify(sessionStart).includes("user-hook"));
        assert.ok(JSON.stringify(sessionStart).includes("bootstrap-hook.js"));
        const servers = (written.mcp as { servers?: Record<string, unknown> }).servers ?? {};
        assert.ok(servers.other !== undefined);
        assert.ok(servers.bili !== undefined);
        assert.equal(inspectLanePresence("zcode").installed, true);
        assert.equal(fs.readFileSync(homedirConfig, "utf8"), homedirBefore);
    }, { envBase: true });
});

test("ZCODE_DATA_BASE_DIR set: pluginRemove strips our entries from the base path", async () => {
    await withSandbox(({ base }) => {
        const baseConfig = path.join(base, ".zcode", "cli", "config.json");
        writeJsonFile(baseConfig, { userSetting: { keep: true } });
        pluginInstall("zcode");
        assert.equal(inspectLanePresence("zcode").installed, true);
        pluginRemove("zcode");
        assert.equal(inspectLanePresence("zcode").installed, false);
        assert.deepEqual(readJsonFile(baseConfig).userSetting, { keep: true });
    }, { envBase: true });
});
