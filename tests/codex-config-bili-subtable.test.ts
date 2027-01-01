import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareCodexHome } from "../src/launcher.ts";
import { rmrf } from "./tmp-rm.ts";

const ORIGIN = "http://127.0.0.1:8787";
const CA = "/ca.pem";

function parseToml(file: string): Record<string, any> {
    for (const bin of ["python3", "python"]) {
        const r = spawnSync(bin, ["-c", "import sys,tomllib,json; print(json.dumps(tomllib.load(open(sys.argv[1],'rb'))))", file], { encoding: "utf8" });
        if (r.error !== undefined && (r.error as NodeJS.ErrnoException).code === "ENOENT") continue;
        if (r.status !== 0) throw new Error(`TOML parse failed (${bin}): ${r.stderr}`);
        return JSON.parse(r.stdout) as Record<string, any>;
    }
    throw new Error("python3/python not available to validate TOML");
}

const OVERLAY_FIXTURE = [
    'model = "gpt-5"',
    "",
    "[mcp_servers.bili]",
    'command = "old"',
    'args = ["old.js"]',
    "",
    "[mcp_servers.bili.env]",
    'USER_FLAG = "keep-me"',
    "",
    "[mcp_servers.other]",
    'command = "other-command"',
    "",
    "[profiles.dev]",
    'model = "dev-model"',
].join("\n") + "\n";

test("prepareCodexHome strips user [mcp_servers.bili.env] subtable and emits parseable TOML (#9987)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cx-subtable-"));
    try {
        fs.writeFileSync(path.join(dir, "config.toml"), OVERLAY_FIXTURE);
        const overlay = prepareCodexHome({ codexHome: dir, origin: ORIGIN, caPath: CA, conversationId: "conv-sub", manageRouting: false });
        assert.ok(overlay);
        const outFile = path.join(overlay!, "config.toml");
        const raw = fs.readFileSync(outFile, "utf8");
        assert.equal((raw.match(/^\[mcp_servers\.bili\]$/gm) ?? []).length, 1, "exactly one bili table");
        assert.ok(!/^\[mcp_servers\.bili\./m.test(raw), "no bili subtable headers survive");
        const parsed = parseToml(outFile);
        assert.equal(parsed.model, "gpt-5");
        assert.equal(parsed.mcp_servers.bili.command, process.execPath);
        assert.equal(parsed.mcp_servers.bili.env.BILI_MCP_PROXY, ORIGIN);
        assert.equal(parsed.mcp_servers.bili.env.BILI_CONVERSATION_ID, "conv-sub");
        assert.equal(parsed.mcp_servers.bili.env.USER_FLAG, undefined, "user bili subtable key removed with the table");
        assert.equal(parsed.mcp_servers.other.command, "other-command");
        assert.equal(parsed.profiles.dev.model, "dev-model");
    } finally {
        rmrf(dir);
        rmrf(`${dir}-bili`);
    }
});

test("prepareCodexHome strips a subtable-only [mcp_servers.bili.*] before appending the bili table (#9987)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cx-subtable-"));
    try {
        fs.writeFileSync(
            path.join(dir, "config.toml"),
            ['model = "gpt-5"', "", "[mcp_servers.bili.env]", 'USER_FLAG = "x"', "", "[mcp_servers.other]", 'command = "other"'].join("\n") + "\n",
        );
        const overlay = prepareCodexHome({ codexHome: dir, origin: ORIGIN, caPath: CA, conversationId: "conv-only-sub", manageRouting: false });
        assert.ok(overlay);
        const outFile = path.join(overlay!, "config.toml");
        const parsed = parseToml(outFile);
        assert.equal(parsed.mcp_servers.bili.env.BILI_CONVERSATION_ID, "conv-only-sub");
        assert.equal(parsed.mcp_servers.bili.env.USER_FLAG, undefined);
        assert.equal(parsed.mcp_servers.other.command, "other");
        assert.equal(parsed.model, "gpt-5");
    } finally {
        rmrf(dir);
        rmrf(`${dir}-bili`);
    }
});
