// #9988: claude lane ownership — remove / status / presence share install's
// content-ownership judgment (claudeMcpFaceAction). A user-owned "bili" MCP
// registration (anything that is not our dist entry) is foreign: it must never
// be deleted by `claude mcp remove`, must survive byte-identical, and must not
// be reported as installed. A real bili-owned entry (current entry or the
// legacy dist/mcp.js form) still uninstalls normally.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspectLanePresence, pluginRemove, pluginStatusAll, selfPackageRoot } from "../src/plugin-install.ts";
import { rmrf } from "./tmp-rm.ts";

const IS_WIN = process.platform === "win32";

function fakeClaudeLog(dir: string): { cli: string; logFile: string } {
    const logFile = path.join(dir, "claude-cli.log");
    const script = path.join(dir, IS_WIN ? "claude-fake.cmd" : "claude-fake");
    fs.writeFileSync(script, IS_WIN ? `@echo %* >> ${logFile}\r\n@exit /b 0\r\n` : `#!/bin/sh\necho "$@" >> ${JSON.stringify(logFile)}\nexit 0\n`);
    if (!IS_WIN) fs.chmodSync(script, 0o755);
    return { cli: script, logFile };
}

// Windows fake-CLI lines arrive through cmd.exe (per-token quoting + CRLF), so
// normalize quotes and line endings before asserting.
function cliLog(logFile: string): string[] {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, "utf8")
        .replace(/"/g, "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
}

function sandbox(): { dir: string; mcpJson: string; cli: string; logFile: string; cleanup: () => void } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-claude-remove-"));
    const { cli, logFile } = fakeClaudeLog(dir);
    const prev: Record<string, string | undefined> = {};
    for (const key of ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CLAUDE", "BILI_NATIVE_CLAUDE"]) {
        prev[key] = process.env[key];
    }
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    process.env.CLAUDE_CONFIG_DIR = dir;
    process.env.CLAUDE = cli;
    delete process.env.BILI_NATIVE_CLAUDE;
    return {
        dir,
        mcpJson: path.join(dir, ".claude.json"),
        cli, logFile,
        cleanup: () => {
            rmrf(dir);
            for (const key of Object.keys(prev)) {
                const v = prev[key];
                if (v === undefined) delete process.env[key];
                else process.env[key] = v;
            }
        },
    };
}

function writeMcpBili(mcpJson: string, entry: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(mcpJson), { recursive: true });
    fs.writeFileSync(mcpJson, JSON.stringify({ mcpServers: { bili: entry } }, null, 2));
}

function ourEntryArgs(): string[] {
    return [path.join(selfPackageRoot(), "dist", "claude-mcp-entry.js")];
}

test("#9988 remove: a user-owned bili registration is never deleted and stays byte-identical", () => {
    const box = sandbox();
    try {
        writeMcpBili(box.mcpJson, { type: "stdio", command: "/usr/bin/python3", args: ["my-bili.py"] });
        const before = fs.readFileSync(box.mcpJson, "utf8");
        const note = pluginRemove("claude");
        assert.match(note, /MCP face left untouched \(foreign bili server/);
        assert.equal(cliLog(box.logFile).length, 0, "no claude CLI call may run against a foreign registration");
        assert.equal(fs.readFileSync(box.mcpJson, "utf8"), before);
    } finally {
        box.cleanup();
    }
});

test("#9988 status/presence: a foreign bili registration is not reported as installed", () => {
    const box = sandbox();
    try {
        writeMcpBili(box.mcpJson, { type: "stdio", command: "/usr/bin/python3", args: ["my-bili.py"] });
        assert.equal(inspectLanePresence("claude").installed, false);
        assert.equal(inspectLanePresence("claude").pointers.length, 0);
        const row = pluginStatusAll().find((r) => r.agent === "claude")?.status;
        assert.equal(row, "not installed");
    } finally {
        box.cleanup();
    }
});

test("#9988 remove: our claude-mcp-entry registration uninstalls through the CLI", () => {
    const box = sandbox();
    try {
        writeMcpBili(box.mcpJson, { type: "stdio", command: "node", args: ourEntryArgs(), env: { BILI_MCP_PROXY: "http://127.0.0.1:18787" } });
        assert.equal(inspectLanePresence("claude").installed, true);
        const note = pluginRemove("claude");
        assert.match(note, /MCP face removed/);
        const calls = cliLog(box.logFile);
        assert.equal(calls.length, 1);
        assert.ok(calls[0].startsWith("mcp remove bili --scope user"), calls[0]);
    } finally {
        box.cleanup();
    }
});

test("#9988 remove: the legacy dist/mcp.js registration is bili-owned and uninstalls", () => {
    const box = sandbox();
    try {
        writeMcpBili(box.mcpJson, { type: "stdio", command: "node", args: [path.join(selfPackageRoot(), "dist", "mcp.js")], env: { BILI_MCP_PROXY: "http://127.0.0.1:18787" } });
        assert.equal(inspectLanePresence("claude").installed, true);
        const note = pluginRemove("claude");
        assert.match(note, /MCP face removed/);
        const calls = cliLog(box.logFile);
        assert.equal(calls.length, 1);
        assert.ok(calls[0].startsWith("mcp remove bili --scope user"), calls[0]);
    } finally {
        box.cleanup();
    }
});
