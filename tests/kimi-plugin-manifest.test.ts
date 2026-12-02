import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { kimiPluginManifest, kimiShimSource, type KimiManifest } from "../src/plugin-install.ts";

// #8126 regression: Kimi Code >= 2.8 refuses any plugin node entry that
// resolves outside KIMI_PLUGIN_ROOT (the managed copy). The manifest must name
// root-local shims (never a dist/ path), and each shim must import the
// installed dist entry by file URL. The shim keeps the dist entry's basename on
// purpose: the dist entries run their main logic only when process.argv[1]
// matches their own basename (native-mcp.ts / bootstrap-hook.ts), and argv[1]
// is the shim's path when Kimi spawns it.

test("kimiPluginManifest names root-local shims, never a dist/ path (#8126)", () => {
    const manifest: KimiManifest = kimiPluginManifest();
    assert.equal(manifest.name, "billion-context");
    assert.ok(manifest.version.length > 0);
    // The stdio MCP entry and the SessionStart hook both resolve under the
    // plugin root, so Kimi >= 2.8 accepts them. cwd is OMITTED on purpose:
    // Kimi's withPluginMcpRuntime then defaults the child's cwd to the plugin
    // root (config.cwd ?? pluginRoot), so the relative arg resolves inside
    // KIMI_PLUGIN_ROOT. An explicit cwd: "./" is truthy, survives that
    // fallback, and is resolved against the SESSION cwd (client-stdio
    // path.resolve(base, "./")) — the entry would ENOENT in the user's
    // project dir.
    assert.equal(manifest.mcpServers.bili.command, "node");
    assert.deepEqual(manifest.mcpServers.bili.args, ["./native-mcp.js"]);
    assert.equal(manifest.mcpServers.bili.cwd, undefined);
    assert.equal(manifest.hooks.length, 1);
    assert.equal(manifest.hooks[0].event, "SessionStart");
    assert.equal(manifest.hooks[0].command, "node ./bootstrap-hook.js");
    assert.equal(manifest.hooks[0].timeout, 30);
    // The whole point of the fix: no absolute dist/ path anywhere in the
    // manifest — that is the escape Kimi >= 2.8 rejects at spawn.
    assert.ok(!JSON.stringify(manifest).includes("dist"), JSON.stringify(manifest));
    // The shims keep the dist entries' basenames so process.argv[1] (the shim's
    // path) passes the dist entries' main-gate. Renaming a shim to e.g.
    // "mcp-shim.js" would import the module but never start it.
    assert.equal(path.basename(manifest.mcpServers.bili.args[0]), "native-mcp.js");
    assert.equal(path.basename(manifest.hooks[0].command.split(" ").pop() ?? ""), "bootstrap-hook.js");
});

test("kimiShimSource emits a dual-format file-URL import, silent on stdout (#8126)", () => {
    const entry = "/opt/node/lib/node_modules/billion-context/dist/kimi/native-mcp.js";
    const src = kimiShimSource(entry);
    // Dual-format on purpose: the managed plugin dir normally has no
    // package.json (→ CJS), but an ancestor package.json with
    // "type":"module" would load the shim as ESM — no require, no exports, no
    // top-level await, so the same file is valid in both.
    assert.ok(src.startsWith('"use strict";'), "strict shim");
    assert.ok(src.includes('await import("node:url")'), "uses node:url via dynamic import");
    assert.ok(!src.includes("require("), "no CJS require — must also load as ESM");
    // The dist entry is embedded via pathToFileURL so Windows drive paths
    // import correctly (a bare import("C:\\...") is not a valid specifier).
    assert.ok(src.includes(`pathToFileURL(${JSON.stringify(entry)})`), "imports the dist entry via pathToFileURL");
    assert.ok(src.includes("process.exit(1)"), "exits non-zero on import failure");
    // The child's stdout is the MCP stdio protocol — the shim must never write
    // to it (errors go to stderr).
    assert.ok(!src.includes("stdout"), "never writes to stdout");
});

test("kimiShimSource really loads the dist entry when run (#8126)", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "bili-kimi-shim-"));
    try {
        // The real managed plugin dir has no package.json, so a .js file there
        // is CommonJS by default — pin that context (the test temp dir may sit
        // under a "type":"module" tree, which would mis-load the CJS shim).
        writeFileSync(path.join(tmp, "package.json"), '{\n  "type": "commonjs"\n}\n');
        // A fake ESM entry that records it ran (marker file, not stdout).
        const entry = path.join(tmp, "native-mcp.mjs");
        const marker = path.join(tmp, "ran.txt");
        writeFileSync(entry, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "RAN");\n`);
        const shim = path.join(tmp, "native-mcp.js");
        writeFileSync(shim, kimiShimSource(entry));
        const r = spawnSync(process.execPath, [shim], { encoding: "utf8", timeout: 10_000 });
        assert.equal(r.status, 0, `shim exited ${r.status}: ${r.stderr}`);
        assert.equal(readFileSync(marker, "utf8"), "RAN", "the imported entry actually ran");
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("kimiShimSource loads under an ancestor type:module tree too (#8126)", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "bili-kimi-shim-esm-"));
    try {
        // An ancestor package.json declaring "type":"module" makes the .js
        // shim an ES module — the dual-format shim must still start the entry.
        writeFileSync(path.join(tmp, "package.json"), '{\n  "type": "module"\n}\n');
        const entry = path.join(tmp, "native-mcp.mjs");
        const marker = path.join(tmp, "ran.txt");
        writeFileSync(entry, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "RAN");\n`);
        const shim = path.join(tmp, "native-mcp.js");
        writeFileSync(shim, kimiShimSource(entry));
        const r = spawnSync(process.execPath, [shim], { encoding: "utf8", timeout: 10_000 });
        assert.equal(r.status, 0, `shim exited ${r.status}: ${r.stderr}`);
        assert.equal(readFileSync(marker, "utf8"), "RAN", "the imported entry actually ran");
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});


