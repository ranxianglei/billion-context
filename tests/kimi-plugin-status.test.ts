// #8133: `bili plugin status` must not report a stale (pre-#8126) kimi manifest
// as a plain "installed" — the old absolute dist/ entry is dead on Kimi >= 2.8
// (#8128), so the user needs a hint to re-run `bili plugin install kimi`.
// Covers the kimiManifestStale() shape check (unit) and the kimiStatus()
// user-facing string (end-to-end via pluginStatusAll).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { kimiManifestStale, kimiPluginManifest, pluginStatusAll } from "../src/plugin-install.ts";

const KIMI_PLUGIN_ID = "billion-context";

function managedDir(home: string): string {
    return path.join(home, "plugins", "managed", KIMI_PLUGIN_ID);
}

function withKimiHome<T>(home: string, fn: () => T): T {
    const saved = process.env.KIMI_CODE_HOME;
    process.env.KIMI_CODE_HOME = home;
    try {
        return fn();
    } finally {
        if (saved === undefined) delete process.env.KIMI_CODE_HOME;
        else process.env.KIMI_CODE_HOME = saved;
    }
}

function writeShims(home: string): void {
    const dir = managedDir(home);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "native-mcp.js"), "shim");
    fs.writeFileSync(path.join(dir, "bootstrap-hook.js"), "shim");
}

function writeManifest(home: string, manifest: unknown): string {
    const dir = managedDir(home);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "kimi.plugin.json");
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
    return file;
}

function writeRegistry(home: string, registered: boolean): void {
    const file = path.join(home, "plugins", "installed.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const plugins = registered
        ? [{ id: KIMI_PLUGIN_ID, root: managedDir(home), source: "local-path", enabled: true, installedAt: "2026-01-01T00:00:00Z" }]
        : [];
    fs.writeFileSync(file, JSON.stringify({ version: 1, plugins }, null, 2) + "\n");
}

// The manifest the pre-#8126 installer (v0.1.218) wrote: an absolute dist/
// entry + an explicit cwd, no root-local shims.
function legacyManifest(root: string): unknown {
    return {
        name: KIMI_PLUGIN_ID,
        version: "0.1.218",
        description: "billion-context: ACP context-compression proxy (native mode)",
        mcpServers: { bili: { command: "node", args: [path.join(root, "dist", "kimi", "native-mcp.js")], cwd: "./" } },
        hooks: [{ event: "SessionStart", command: `node ${path.join(root, "dist", "kimi", "bootstrap-hook.js")}`, timeout: 30 }],
    };
}

function freshHome(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "bili-kimi-status-"));
}

// — kimiManifestStale (unit) ——————————————————————————————————————————

test("kimiManifestStale: a fresh root-local-shim manifest + shims is not stale (#8133)", () => {
    const home = freshHome();
    try {
        withKimiHome(home, () => {
            writeShims(home);
            const file = writeManifest(home, kimiPluginManifest());
            assert.equal(kimiManifestStale(file), false);
        });
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("kimiManifestStale: a pre-#8126 absolute dist/ manifest is stale (#8133)", () => {
    const home = freshHome();
    try {
        withKimiHome(home, () => {
            // No shims (the old installer never wrote them) — the absolute
            // entry alone is the stale shape.
            const file = writeManifest(home, legacyManifest("/opt/node/lib/node_modules/billion-context"));
            assert.equal(kimiManifestStale(file), true);
        });
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("kimiManifestStale: a fresh-shape manifest with missing shims is stale (#8133)", () => {
    const home = freshHome();
    try {
        withKimiHome(home, () => {
            // Manifest is the new shape, but the shim files are gone (deleted
            // by hand / half-finished install) — the relative args ENOENT.
            const file = writeManifest(home, kimiPluginManifest());
            assert.equal(kimiManifestStale(file), true);
        });
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("kimiManifestStale: an unparseable manifest is stale (#8133)", () => {
    const home = freshHome();
    try {
        withKimiHome(home, () => {
            writeShims(home);
            const file = writeManifest(home, kimiPluginManifest());
            fs.writeFileSync(file, "{ not valid json");
            assert.equal(kimiManifestStale(file), true);
        });
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

// — end-to-end status string ——————————————————————————————————————————

test("kimiStatus: a fresh install reports 'installed' (#8133)", () => {
    const home = freshHome();
    try {
        withKimiHome(home, () => {
            writeShims(home);
            writeManifest(home, kimiPluginManifest());
            writeRegistry(home, true);
            assert.equal(pluginStatusAll().find((r) => r.agent === "kimi")?.status, "installed");
        });
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("kimiStatus: a stale (pre-#8126) manifest reports the re-run hint (#8133)", () => {
    const home = freshHome();
    try {
        withKimiHome(home, () => {
            writeManifest(home, legacyManifest("/opt/node/lib/node_modules/billion-context"));
            writeRegistry(home, true);
            assert.equal(
                pluginStatusAll().find((r) => r.agent === "kimi")?.status,
                "installed (stale manifest — rerun 'bili plugin install kimi')",
            );
        });
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("kimiStatus: partially installed (manifest present, registry missing) is unchanged (#8133)", () => {
    const home = freshHome();
    try {
        withKimiHome(home, () => {
            // The pre-existing partial path — the shape check must not swallow
            // it (it only runs when BOTH manifest and registry are present).
            writeShims(home);
            writeManifest(home, kimiPluginManifest());
            writeRegistry(home, false);
            assert.equal(
                pluginStatusAll().find((r) => r.agent === "kimi")?.status,
                "partially installed — rerun 'bili plugin install kimi' to fix",
            );
        });
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});

test("kimiStatus: nothing present reports 'not installed' (#8133)", () => {
    const home = freshHome();
    try {
        withKimiHome(home, () => {
            assert.equal(pluginStatusAll().find((r) => r.agent === "kimi")?.status, "not installed");
        });
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});
