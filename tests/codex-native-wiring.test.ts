import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codexInstall, codexRemove, selfPackageRoot } from "../src/plugin-install.ts";
import { codexRouteRecordPath } from "../src/codex-integration/route.ts";
import { rmrf } from "./tmp-rm.ts";

// Wiring tests for the #3178 native codex integration: the four faces behind
// the nativeRouting gate and the reversible remove. The async wrappers
// (codexInstallWithService / codexRemoveWithService) are deliberately NOT
// exercised here — they register/unregister the real per-user service.

function withCodexHome<T>(fn: (home: string, file: string) => T): T {
    const home = mkdtempSync(join(tmpdir(), "bili-codex-wiring-"));
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
        return fn(home, join(home, "config.toml"));
    } finally {
        if (prev === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prev;
        rmrf(home);
    }
}

test("nativeRouting=false keeps the pre-#3178 MCP-only posture", () => {
    withCodexHome((_home, file) => {
        const result = codexInstall(false);
        assert.match(result, /^codex: installed /);
        const text = readFileSync(file, "utf8");
        assert.match(text, /^\[mcp_servers\.bili\]\s*$/m);
        assert.ok(!text.includes("openai_base_url"), "route must not be written");
        assert.ok(!text.includes("[[hooks.SessionStart]]"), "hook must not be written");
        assert.match(result, /skipped/);
    });
});

test("nativeRouting=true writes the route face (and hook when dist exists)", () => {
    withCodexHome((home, file) => {
        const result = codexInstall(true);
        assert.match(result, /^codex: installed /);
        const text = readFileSync(file, "utf8");
        assert.match(text, /^\[mcp_servers\.bili\]\s*$/m);
        assert.ok(text.includes("/bili/"), "route missing from config");
        assert.ok(
            existsSync(join(home, "skills", "bili", "SKILL.md")),
            "skill file missing",
        );
        const hookDist = join(selfPackageRoot(), "dist", "codex", "bootstrap-hook.js");
        if (existsSync(hookDist))
            assert.match(text, /\[\[hooks\.SessionStart\]\]/);
        assert.match(result, /routed through bili/);
    });
});

test("codexRemove reverses every face and clears the ownership record", () => {
    withCodexHome((home, file) => {
        codexInstall(true);
        const removed = codexRemove();
        assert.match(removed, /^codex: removed /);
        const text = readFileSync(file, "utf8");
        assert.ok(!text.includes("[mcp_servers.bili]"), "mcp block survived");
        assert.ok(!text.includes("openai_base_url"), "route survived");
        assert.ok(!text.includes("[[hooks.SessionStart]]"), "hook survived");
        assert.ok(
            !existsSync(join(home, "skills", "bili", "SKILL.md")),
            "skill survived",
        );
        assert.ok(
            !existsSync(codexRouteRecordPath(file)),
            "ownership record survived",
        );
    });
});

test("remove on an empty home clears a surviving route sidecar", () => {
    withCodexHome((_home, file) => {
        writeFileSync(codexRouteRecordPath(file), "{}");
        const removed = codexRemove();
        assert.match(removed, /^codex: not installed/);
        assert.ok(
            !existsSync(codexRouteRecordPath(file)),
            "sidecar survived",
        );
    });
});
