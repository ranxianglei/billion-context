import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { inspectLanePresence, pluginInstall, pluginRemove, pluginStatusAll } from "../src/plugin-install.ts";
import { rmrf } from "./tmp-rm.ts";

const BILI_HEADER = /^[ \t]*\[mcp_servers\.bili\][ \t]*(?:#.*)?$/gm;

function parseToml(path: string): void {
    const r = spawnSync("python3", ["-c", "import sys, tomllib; tomllib.load(open(sys.argv[1], 'rb'))", path], { encoding: "utf8" });
    assert.equal(r.status, 0, `tomllib rejected ${path}: ${r.stderr}`);
}

function withCodexHome<T>(home: string, fn: () => T): T {
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
        return fn();
    } finally {
        if (prev === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prev;
    }
}

function biliHeaderCount(text: string): number {
    return (text.match(BILI_HEADER) ?? []).length;
}

const COMMENTED_CONFIG = [
    'model = "gpt-test"',
    "",
    "[mcp_servers.bili] # managed by bili",
    'command = "/old/node"',
    'args = ["/old/mcp.js"]',
    "",
    "[mcp_servers.other]",
    'command = "other-command"',
    "",
    "[mcp_servers.bili.custom]",
    'note = "user subtable"',
    "",
].join("\n");

test("codexStatus and inspectLanePresence recognize a commented [mcp_servers.bili] header", () => {
    const home = mkdtempSync(join(tmpdir(), "bili-codex-comment-"));
    try {
        writeFileSync(join(home, "config.toml"), COMMENTED_CONFIG);
        withCodexHome(home, () => {
            const row = pluginStatusAll().find((r) => r.agent === "codex");
            assert.equal(row?.status, "installed");
            assert.equal(inspectLanePresence("codex").installed, true);
        });
    } finally {
        rmrf(home);
    }
});

test("pluginInstall refreshes a commented header in place — one bili table, valid TOML, subtable kept", () => {
    const home = mkdtempSync(join(tmpdir(), "bili-codex-comment-"));
    try {
        const file = join(home, "config.toml");
        writeFileSync(file, COMMENTED_CONFIG);
        withCodexHome(home, () => {
            assert.match(pluginInstall("codex"), /^codex: refreshed /);
        });
        const out = readFileSync(file, "utf8");
        assert.equal(biliHeaderCount(out), 1, "exactly one bili parent table");
        assert.ok(!out.includes("/old/node"), "stale block replaced");
        assert.ok(out.includes("[mcp_servers.other]") && out.includes('command = "other-command"'), "sibling table kept");
        assert.ok(out.includes("[mcp_servers.bili.custom]") && out.includes('note = "user subtable"'), "user subtable kept");
        parseToml(file);
    } finally {
        rmrf(home);
    }
});

test("pluginRemove removes a commented bili table, keeping siblings and user subtables valid", () => {
    const home = mkdtempSync(join(tmpdir(), "bili-codex-comment-"));
    try {
        const file = join(home, "config.toml");
        writeFileSync(file, COMMENTED_CONFIG);
        withCodexHome(home, () => {
            assert.match(pluginRemove("codex"), /^codex: removed /);
        });
        const out = readFileSync(file, "utf8");
        assert.equal(biliHeaderCount(out), 0, "bili parent table removed");
        assert.ok(!out.includes("/old/node"), "bili body removed");
        assert.ok(out.includes("[mcp_servers.other]") && out.includes('command = "other-command"'), "sibling table kept");
        assert.ok(out.includes("[mcp_servers.bili.custom]") && out.includes('note = "user subtable"'), "user subtable kept");
        parseToml(file);
    } finally {
        rmrf(home);
    }
});

test("negative gates: plain header and absent bili table behave unchanged", () => {
    const home = mkdtempSync(join(tmpdir(), "bili-codex-comment-"));
    try {
        const file = join(home, "config.toml");
        const plain = [
            'model = "gpt-test"',
            "",
            "[mcp_servers.bili]",
            'command = "/old/node"',
            'args = ["/old/mcp.js"]',
            "",
        ].join("\n");
        writeFileSync(file, plain);
        withCodexHome(home, () => {
            assert.equal(pluginStatusAll().find((r) => r.agent === "codex")?.status, "installed");
            assert.equal(inspectLanePresence("codex").installed, true);
            assert.match(pluginInstall("codex"), /^codex: refreshed /);
            assert.match(pluginRemove("codex"), /^codex: removed /);
        });
        const out = readFileSync(file, "utf8");
        assert.equal(biliHeaderCount(out), 0);
        parseToml(file);

        writeFileSync(file, 'model = "gpt-test"\n\n[sandbox]\nmode = "workspace-write"\n');
        withCodexHome(home, () => {
            assert.equal(pluginStatusAll().find((r) => r.agent === "codex")?.status, "not installed");
            assert.equal(inspectLanePresence("codex").installed, false);
            assert.match(pluginInstall("codex"), /^codex: installed /);
            assert.match(pluginRemove("codex"), /^codex: removed /);
        });
        const after = readFileSync(file, "utf8");
        assert.equal(biliHeaderCount(after), 0);
        assert.ok(after.includes("[sandbox]") && after.includes('mode = "workspace-write"'));
        parseToml(file);
    } finally {
        rmrf(home);
    }
});
