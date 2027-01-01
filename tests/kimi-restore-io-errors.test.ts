// #9980: kimi native mode IO failures must be loud, never silently treated as
// "no config" (EACCES/EIO/EISDIR were swallowed and could clobber a writable
// but unreadable config.toml or overwrite .bili-bak with the bili view).
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyKimiManagedConfig, unrouteKimiConfig, type KimiRouteState } from "../src/kimi/toml-edit.ts";
import { restoreKimiBackup, routeKimiConfig, snapshotAndWriteKimi } from "../src/kimi/native.ts";
import { rmrf } from "./tmp-rm.ts";

const ORIGINAL = [
    'default_model = "kimi-k3"',
    "",
    '[providers."managed:kimi-code"]',
    'type = "kimi"',
    'base_url = "https://api.kimi.com/coding/v1"',
    'api_key = ""',
    "",
    '[providers."managed:kimi-code".oauth]',
    'storage = "file"',
    'key = "managed:kimi-code"',
    'oauth_host = "https://api.kimi.com"',
].join("\n") + "\n";

const STATE: KimiRouteState = {
    port: 19999,
    upstream: "https://api.kimi.com/coding/v1",
    modelId: "kimi-k3",
    authLines: [
        'api_key = ""',
        '[providers."managed:kimi-code".oauth]',
        'storage = "file"',
        'key = "managed:kimi-code"',
        'oauth_host = "https://api.kimi.com"',
    ],
};

const ROUTED = applyKimiManagedConfig(ORIGINAL, STATE);
const NO_PERRM_BITS = process.platform === "win32" || process.getuid?.() === 0;

function skipWithoutPermBits(t: test.TestContext): boolean {
    if (!NO_PERRM_BITS) return false;
    t.skip("permission bits cannot be simulated as root or on win32");
    return true;
}

function withHome(): string {
    return mkdtempSync(path.join(tmpdir(), "bili-kimi-io-errors-"));
}

test("#9980 restoreKimiBackup fails loudly when config.toml is unreadable and leaves state intact", async (t) => {
    if (skipWithoutPermBits(t)) return;
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    const bakPath = path.join(home, "config.toml.bili-bak");
    const lastPath = path.join(home, "config.toml.bili-last");
    writeFileSync(cfgPath, ORIGINAL, "utf8");
    try {
        assert.ok(await routeKimiConfig({ origin: "http://127.0.0.1:19999", kimiHome: home, env: {}, log: () => {} }));
        const routed = readFileSync(cfgPath, "utf8");
        const lastBefore = readFileSync(lastPath, "utf8");
        chmodSync(cfgPath, 0o000);
        try {
            assert.throws(() => restoreKimiBackup({ kimiHome: home, env: {}, log: () => {} }), /EACCES/);
        } finally {
            chmodSync(cfgPath, 0o644);
        }
        assert.equal(readFileSync(cfgPath, "utf8"), routed, "config.toml bytes are unchanged");
        assert.equal(readFileSync(bakPath, "utf8"), ORIGINAL, ".bili-bak is preserved");
        assert.equal(readFileSync(lastPath, "utf8"), lastBefore, ".bili-last is preserved");
    } finally {
        rmrf(home);
    }
});

test("#9980 restoreKimiBackup fails loudly when .bili-last is unreadable and leaves state intact", async (t) => {
    if (skipWithoutPermBits(t)) return;
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    const bakPath = path.join(home, "config.toml.bili-bak");
    const lastPath = path.join(home, "config.toml.bili-last");
    writeFileSync(cfgPath, ORIGINAL, "utf8");
    try {
        assert.ok(await routeKimiConfig({ origin: "http://127.0.0.1:19999", kimiHome: home, env: {}, log: () => {} }));
        const routed = readFileSync(cfgPath, "utf8");
        const lastBefore = readFileSync(lastPath, "utf8");
        chmodSync(lastPath, 0o000);
        try {
            assert.throws(() => restoreKimiBackup({ kimiHome: home, env: {}, log: () => {} }), /EACCES/);
        } finally {
            chmodSync(lastPath, 0o644);
        }
        assert.equal(readFileSync(cfgPath, "utf8"), routed, "config.toml bytes are unchanged");
        assert.equal(readFileSync(bakPath, "utf8"), ORIGINAL, ".bili-bak is preserved");
        assert.equal(readFileSync(lastPath, "utf8"), lastBefore, ".bili-last is preserved");
    } finally {
        rmrf(home);
    }
});

test("#9980 restoreKimiBackup fails loudly when config.toml is a directory (EISDIR)", () => {
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    const bakPath = path.join(home, "config.toml.bili-bak");
    const lastPath = path.join(home, "config.toml.bili-last");
    mkdirSync(cfgPath);
    writeFileSync(bakPath, ORIGINAL, "utf8");
    writeFileSync(lastPath, "sentinel\n", "utf8");
    try {
        assert.throws(() => restoreKimiBackup({ kimiHome: home, env: {}, log: () => {} }), /EISDIR/);
        assert.equal(readFileSync(bakPath, "utf8"), ORIGINAL);
        assert.equal(readFileSync(lastPath, "utf8"), "sentinel\n");
    } finally {
        rmrf(home);
    }
});

test("#9980 snapshotAndWriteKimi never overwrites .bili-bak with the bili view when config is unreadable", (t) => {
    if (skipWithoutPermBits(t)) return;
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    const bakPath = path.join(home, "config.toml.bili-bak");
    const lastPath = path.join(home, "config.toml.bili-last");
    writeFileSync(cfgPath, ROUTED, "utf8");
    writeFileSync(bakPath, ORIGINAL, "utf8");
    writeFileSync(lastPath, "sentinel\n", "utf8");
    try {
        chmodSync(cfgPath, 0o000);
        try {
            assert.throws(() => snapshotAndWriteKimi(cfgPath, applyKimiManagedConfig(ROUTED, STATE)), /EACCES/);
        } finally {
            chmodSync(cfgPath, 0o644);
        }
        assert.equal(readFileSync(bakPath, "utf8"), ORIGINAL, ".bili-bak keeps the user's unrouted state, never the bili view");
        assert.equal(readFileSync(cfgPath, "utf8"), ROUTED, "config.toml bytes are unchanged");
        assert.equal(readFileSync(lastPath, "utf8"), "sentinel\n", ".bili-last is unchanged");
    } finally {
        rmrf(home);
    }
});

test("#9980 routeKimiConfig fails loudly on an unreadable existing config.toml", async (t) => {
    if (skipWithoutPermBits(t)) return;
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    const bakPath = path.join(home, "config.toml.bili-bak");
    const lastPath = path.join(home, "config.toml.bili-last");
    writeFileSync(cfgPath, ORIGINAL, "utf8");
    try {
        chmodSync(cfgPath, 0o000);
        try {
            await assert.rejects(routeKimiConfig({ origin: "http://127.0.0.1:19999", kimiHome: home, env: {}, log: () => {} }), /EACCES/);
        } finally {
            chmodSync(cfgPath, 0o644);
        }
        assert.equal(readFileSync(cfgPath, "utf8"), ORIGINAL);
        assert.equal(existsSync(bakPath), false, "no snapshot is written for a failed route");
        assert.equal(existsSync(lastPath), false);
    } finally {
        rmrf(home);
    }
});

test("#9980 pluginRemove(kimi) surfaces the restore IO error instead of reporting success", async (t) => {
    if (skipWithoutPermBits(t)) return;
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    const bakPath = path.join(home, "config.toml.bili-bak");
    const lastPath = path.join(home, "config.toml.bili-last");
    writeFileSync(cfgPath, ORIGINAL, "utf8");
    const prev = process.env.KIMI_CODE_HOME;
    process.env.KIMI_CODE_HOME = home;
    try {
        assert.ok(await routeKimiConfig({ origin: "http://127.0.0.1:19999", kimiHome: home, env: {}, log: () => {} }));
        const routed = readFileSync(cfgPath, "utf8");
        const lastBefore = readFileSync(lastPath, "utf8");
        const { pluginRemove } = await import("../src/plugin-install.ts");
        chmodSync(cfgPath, 0o000);
        try {
            assert.throws(() => pluginRemove("kimi"), /EACCES/);
        } finally {
            chmodSync(cfgPath, 0o644);
        }
        assert.equal(readFileSync(cfgPath, "utf8"), routed);
        assert.equal(readFileSync(bakPath, "utf8"), ORIGINAL);
        assert.equal(readFileSync(lastPath, "utf8"), lastBefore);
    } finally {
        if (prev === undefined) delete process.env.KIMI_CODE_HOME;
        else process.env.KIMI_CODE_HOME = prev;
        rmrf(home);
    }
});

test("#9980 ENOENT still degrades: missing config is 'nothing to route' / restore degrades cleanly", async () => {
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    const bakPath = path.join(home, "config.toml.bili-bak");
    const lastPath = path.join(home, "config.toml.bili-last");
    try {
        assert.equal(await routeKimiConfig({ origin: "http://127.0.0.1:19999", kimiHome: home, env: {}, log: () => {} }), undefined);
        assert.equal(existsSync(cfgPath), false);
        assert.equal(existsSync(bakPath), false);
        assert.equal(existsSync(lastPath), false);

        const restoredMissing = restoreKimiBackup({ kimiHome: home, env: {}, log: () => {} });
        assert.equal(restoredMissing.restored, false, "no .bili-bak degrades to the unroute path");
        assert.equal(existsSync(cfgPath), false);

        snapshotAndWriteKimi(cfgPath, ROUTED);
        assert.equal(readFileSync(cfgPath, "utf8"), ROUTED);
        assert.equal(existsSync(bakPath), false, "no prior config means no snapshot to write");
        assert.equal(existsSync(lastPath), true);

        rmSync(cfgPath);
        rmSync(lastPath);
        writeFileSync(bakPath, ORIGINAL, "utf8");
        const restored = restoreKimiBackup({ kimiHome: home, env: {}, log: () => {} });
        assert.equal(restored.restored, true, "missing config.toml still restores from .bili-bak");
        assert.equal(readFileSync(cfgPath, "utf8"), ORIGINAL);
        assert.equal(existsSync(bakPath), false);
        assert.equal(existsSync(lastPath), false);
    } finally {
        rmrf(home);
    }
});

test("#9980 ENOENT on .bili-last falls back to comparing unroute(current) with .bili-bak", async () => {
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    const bakPath = path.join(home, "config.toml.bili-bak");
    writeFileSync(cfgPath, ROUTED, "utf8");
    writeFileSync(bakPath, ORIGINAL, "utf8");
    try {
        const restored = restoreKimiBackup({ kimiHome: home, env: {}, log: () => {} });
        assert.equal(restored.restored, true);
        assert.equal(readFileSync(cfgPath, "utf8"), ORIGINAL);
        assert.equal(unrouteKimiConfig(ROUTED), ORIGINAL);
    } finally {
        rmrf(home);
    }
});
