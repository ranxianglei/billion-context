// #9977: the kimi lane's copyVersion is the version of the package its dist
// entry actually loads, never the install-time manifest field (a global bili
// upgrade leaves the manifest frozen, which made doctor report kimi stale
// forever).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectLanePresence } from "../src/plugin-install.ts";
import { rmrf } from "./tmp-rm.ts";

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(vars)) {
        saved[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    try {
        fn();
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

function writeKimiInstall(base: string, opts: { manifestVersion: string; targets: string[] }): string {
    const home = path.join(base, "kimi-home");
    const dir = path.join(home, "plugins", "managed", "billion-context");
    mkdirSync(dir, { recursive: true });
    const manifest = {
        name: "billion-context",
        version: opts.manifestVersion,
        mcpServers: { bili: { command: "node", args: opts.targets, cwd: "./" } },
    };
    writeFileSync(path.join(dir, "kimi.plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(
        path.join(home, "plugins", "installed.json"),
        `${JSON.stringify({ version: 1, plugins: [{ id: "billion-context", root: dir, source: "local-path", enabled: true, installedAt: "2026-01-01T00:00:00.000Z" }] }, null, 2)}\n`,
    );
    return home;
}

test("#9977: kimi copyVersion resolves the package behind its dist targets, not the frozen manifest field", () => {
    const base = mkdtempSync(path.join(tmpdir(), "bc-kimi-presence-"));
    try {
        const pkgRoot = path.join(base, "global");
        const distDir = path.join(pkgRoot, "dist", "kimi");
        mkdirSync(distDir, { recursive: true });
        writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "billion-context", version: "0.1.219" }));
        const mcpFile = path.join(distDir, "native-mcp.js");
        const hookFile = path.join(distDir, "bootstrap-hook.js");
        writeFileSync(mcpFile, "");
        writeFileSync(hookFile, "");
        const home = writeKimiInstall(base, { manifestVersion: "0.1.100", targets: [mcpFile] });
        withEnv({ KIMI_CODE_HOME: home }, () => {
            const p = inspectLanePresence("kimi");
            assert.equal(p.installed, true);
            assert.equal(p.form, "local-path");
            assert.equal(p.copyVersion, "0.1.219");
            assert.deepEqual(p.targets, [mcpFile]);
        });
    } finally {
        rmrf(base);
    }
});

test("#9977: kimi copyVersion stays undefined when no readable package backs the target (never the manifest field)", () => {
    const base = mkdtempSync(path.join(tmpdir(), "bc-kimi-presence-missing-"));
    try {
        const missingTarget = path.join(base, "gone", "dist", "kimi", "native-mcp.js");
        const home = writeKimiInstall(base, { manifestVersion: "0.1.100", targets: [missingTarget] });
        withEnv({ KIMI_CODE_HOME: home }, () => {
            const p = inspectLanePresence("kimi");
            assert.equal(p.installed, true);
            assert.equal(p.copyVersion, undefined);
        });
        const emptyHome = writeKimiInstall(path.join(base, "empty"), { manifestVersion: "0.1.100", targets: [] });
        withEnv({ KIMI_CODE_HOME: emptyHome }, () => {
            const p = inspectLanePresence("kimi");
            assert.equal(p.installed, true);
            assert.equal(p.copyVersion, undefined);
        });
    } finally {
        rmrf(base);
    }
});
