// #1551/#1552: dsh-TUI registers its bundled presets at runtime from
// dsh-web-app preset declarations, so the web-profile gate rows in
// dsh.bundle.patch.yml have no loader entry there and the nested
// compaction-basic row lives in the preset's own realm, out of reach of an
// id-targeted cordis patch. TUI's preset-patch seam replaces one row's config
// before mount; both bili patch carriers (bundle + launcher overlay) ship
// guarded rows for every TUI preset. The guard keeps them disabled on
// non-TUI profiles, where the TUI-only module does not exist.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    DSH_TUI_PRESET_PATCH_DISABLED_EXPR,
    DSH_TUI_PRESET_PATCH_MODULE,
    dshTuiPresetPatchRows,
} from "../src/agent/dsh-compaction-disable.ts";
import { writeDshAcpPatch } from "../src/launcher.ts";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const TUI_PRESETS = ["standard", "ptc", "minimal", "cordis", "liangshen"];

test("dsh-tui preset-patch rows cover every TUI preset and replace compaction-basic config", () => {
    const rows = dshTuiPresetPatchRows();
    assert.ok(rows.startsWith("- insert:\n"), "rows are an insert patch entry");
    assert.equal(DSH_TUI_PRESET_PATCH_MODULE, "@deepseek-harness-tui/dsh-tui/preset-patch");
    for (const preset of TUI_PRESETS) {
        assert.ok(rows.includes(`    - id: bili-tui-preset-${preset}\n`), `missing row id for ${preset}`);
        assert.ok(rows.includes(`        preset: ${preset}\n`), `missing preset target for ${preset}`);
        assert.ok(rows.includes("          compaction-basic:\n            auto: false\n"), "compaction-basic must be switched to manual-only");
    }
    assert.equal(rows.match(/- id: bili-tui-preset-/g)?.length, TUI_PRESETS.length);
    assert.equal(rows.match(/      name: '@deepseek-harness-tui\/dsh-tui\/preset-patch'\n/g)?.length, TUI_PRESETS.length);
    assert.equal(rows.match(/      disabled: !!js >-\n/g)?.length, TUI_PRESETS.length);
    assert.equal(rows.split("    - id: bili-tui-preset-").length - 1, TUI_PRESETS.length);
    for (const preset of TUI_PRESETS) {
        const block = rows.slice(rows.indexOf(`    - id: bili-tui-preset-${preset}\n`));
        const next = block.slice(1).search(/\n    - id: bili-tui-preset-/);
        const row = next === -1 ? block : block.slice(0, next + 1);
        assert.ok(row.includes(`      name: '${DSH_TUI_PRESET_PATCH_MODULE}'\n`), `${preset} row must name the preset-patch module`);
        assert.equal(row.match(/      disabled: !!js >-\n/g)?.length, 1, `${preset} row must carry one guarded disabled expression`);
        assert.equal(row.match(/          compaction-basic:\n            auto: false(?:\n|$)/g)?.length, 1, `${preset} row must disable only its own compaction-basic config`);
    }
});

test("dsh-tui guard expression is valid JS and enables rows only when a live dsh-tui entry exists", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-tui-guard-"));
    try {
        const pkgDir = path.join(dir, "node_modules", "@deepseek-harness-tui", "dsh-tui");
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(
            path.join(pkgDir, "package.json"),
            JSON.stringify({
                name: "@deepseek-harness-tui/dsh-tui",
                type: "module",
                exports: { "./preset-patch": "./preset-patch.js", "./package.json": "./package.json" },
            }),
        );
        fs.writeFileSync(path.join(pkgDir, "preset-patch.js"), "export const name = 'dsh-tui-preset-patch';\n");
        const baseUrl = new URL("file://" + path.join(dir, "cordis.yml")).href;
        const evaluate = (
            entries: Array<{ disabled?: boolean; options?: { name?: string } }>,
            url: string | undefined = baseUrl,
        ) => {
            const ctx = { baseUrl: url, loader: { entries: () => entries } };
            return new Function("ctx", `with (ctx) { return eval(${JSON.stringify(DSH_TUI_PRESET_PATCH_DISABLED_EXPR)}) }`)(ctx);
        };
        const liveTui = { disabled: false, options: { name: "@deepseek-harness-tui/dsh-tui" } };
        assert.equal(evaluate([]), true, "absent TUI -> disabled");
        assert.equal(evaluate([{ disabled: false, options: { name: "@deepseek-ai/dsh-tui" } }]), true, "unrelated entry -> disabled");
        assert.equal(evaluate([liveTui]), false, "live TUI with preset-patch export -> enabled");
        assert.equal(evaluate([{ disabled: true, options: { name: "@deepseek-harness-tui/dsh-tui" } }]), true, "disabled TUI -> disabled");
        assert.equal(
            evaluate([
                { disabled: true, options: { name: "@deepseek-harness-tui/dsh-tui" } },
                liveTui,
            ]),
            false,
            "any live TUI entry enables the rows",
        );
        assert.equal(evaluate([liveTui], ""), true, "unresolvable baseUrl fails closed");
        // Reading entry.disabled can evaluate another entry's !!js expression; unrelated
        // loader entries (including our own guarded rows) must be skipped by name first,
        // otherwise mutually recursive guards spin the host loader.
        const poisoned = { options: { name: "@deepseek-ai/dsh-base" } };
        Object.defineProperty(poisoned, "disabled", {
            get() {
                throw new Error("guard must not read disabled from unrelated entries");
            },
        });
        assert.equal(evaluate([poisoned]), true, "unrelated !!js entry is never evaluated");
        assert.equal(evaluate([poisoned, liveTui]), false, "live TUI is still found after an unrelated guarded entry");
        // An older TUI without the ./preset-patch export must stay disabled instead of failing module resolution.
        fs.writeFileSync(
            path.join(pkgDir, "package.json"),
            JSON.stringify({
                name: "@deepseek-harness-tui/dsh-tui",
                type: "module",
                exports: { "./package.json": "./package.json" },
            }),
        );
        assert.equal(evaluate([liveTui]), true, "live TUI without preset-patch export -> disabled");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    // A loader that throws must fail closed (disabled), never break non-TUI boot.
    const ctx = {
        baseUrl: undefined,
        loader: {
            entries: () => {
                throw new Error("loader unavailable");
            },
        },
    };
    assert.equal(new Function("ctx", `with (ctx) { return eval(${JSON.stringify(DSH_TUI_PRESET_PATCH_DISABLED_EXPR)}) }`)(ctx), true);
    // An older host without ctx.loader must also fail closed rather than abort patch evaluation.
    assert.equal(new Function("ctx", `with (ctx) { return eval(${JSON.stringify(DSH_TUI_PRESET_PATCH_DISABLED_EXPR)}) }`)({}), true);
});

test("#1551/#1552: dsh.bundle.patch.yml carries the exact TUI preset-patch rows", () => {
    const bundle = fs.readFileSync(path.join(TESTS_DIR, "..", "dsh.bundle.patch.yml"), "utf8").replaceAll("\r\n", "\n");
    assert.ok(bundle.includes(dshTuiPresetPatchRows()), "bundle patch TUI rows drifted from dshTuiPresetPatchRows()");
});

test("#1551/#1552: launcher overlay carries the exact TUI preset-patch rows (both carriers agree)", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-tui-"));
    try {
        for (const entry of ["billion-context", "file:///does/not/matter/agent/dsh-native.js"]) {
            const file = writeDshAcpPatch(home, entry);
            assert.ok(file, "writeDshAcpPatch must produce the overlay file");
            const overlay = fs.readFileSync(file!, "utf8").replaceAll("\r\n", "\n");
            assert.ok(overlay.includes(dshTuiPresetPatchRows()), "launcher overlay TUI rows drifted from dshTuiPresetPatchRows()");
        }
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(`${home}-bili`, { recursive: true, force: true });
    }
});
