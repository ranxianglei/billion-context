// #9980: kimi native mode uninstall must not clobber config.toml edits the
// user made while native mode was active. Mirrors the #1002 snapshot
// discipline: .bili-bak is re-snapshotted before bili's latest write whenever
// the file changed since the previous write, and restore keeps the user's
// latest state.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyKimiManagedConfig, unrouteKimiConfig } from "../src/kimi/toml-edit.ts";
import { restoreKimiBackup, routeKimiConfig, unrouteKimi } from "../src/kimi/native.ts";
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

const USER_PROVIDER = [
    '[providers.b]',
    'type = "kimi"',
    'base_url = "https://api.b.example/v1"',
    'api_key = "user-key"',
].join("\n") + "\n";

function withHome(): string {
    return mkdtempSync(path.join(tmpdir(), "bili-kimi-uninstall-"));
}

test("route -> user edit -> re-route -> restore keeps the user edit (#9980)", async () => {
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    const bakPath = path.join(home, "config.toml.bili-bak");
    const lastPath = path.join(home, "config.toml.bili-last");
    writeFileSync(cfgPath, ORIGINAL, "utf8");
    try {
        assert.ok(await routeKimiConfig({ origin: "http://127.0.0.1:19999", kimiHome: home, env: {}, log: () => {} }));
        assert.equal(readFileSync(bakPath, "utf8"), ORIGINAL);

        // User edits while native mode is active: adds a provider.
        writeFileSync(cfgPath, readFileSync(cfgPath, "utf8") + "\n" + USER_PROVIDER, "utf8");
        assert.ok(await routeKimiConfig({ origin: "http://127.0.0.1:18888", kimiHome: home, env: {}, log: () => {} }));

        const restored = restoreKimiBackup({ kimiHome: home, env: {}, log: () => {} });
        assert.equal(restored.restored, true);
        const final = readFileSync(cfgPath, "utf8");
        assert.ok(final.includes("[providers.b]"), "user-added provider survives restore");
        assert.ok(final.includes("https://api.b.example/v1"));
        assert.ok(!final.includes("# bili begin"), "managed block is gone");
        assert.ok(final.startsWith('default_model = "kimi-k3"'));
        assert.equal(existsSync(bakPath), false, "no .bili-bak left behind");
        assert.equal(existsSync(lastPath), false, "no .bili-last left behind");
    } finally {
        rmrf(home);
    }
});

test("route -> user edit -> re-route -> pluginRemove keeps the user edit (#9980)", async () => {
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    writeFileSync(cfgPath, ORIGINAL, "utf8");
    const prev = process.env.KIMI_CODE_HOME;
    process.env.KIMI_CODE_HOME = home;
    try {
        assert.ok(await routeKimiConfig({ origin: "http://127.0.0.1:19999", kimiHome: home, env: {}, log: () => {} }));
        writeFileSync(cfgPath, readFileSync(cfgPath, "utf8") + "\n" + USER_PROVIDER, "utf8");
        assert.ok(await routeKimiConfig({ origin: "http://127.0.0.1:18888", kimiHome: home, env: {}, log: () => {} }));

        const { pluginRemove } = await import("../src/plugin-install.ts");
        pluginRemove("kimi");
        const final = readFileSync(cfgPath, "utf8");
        assert.ok(final.includes("[providers.b]"), "user edit survives uninstall");
        assert.ok(!final.includes("# bili begin"));
        assert.equal(existsSync(path.join(home, "config.toml.bili-bak")), false);
        assert.equal(existsSync(path.join(home, "config.toml.bili-last")), false);
    } finally {
        if (prev === undefined) delete process.env.KIMI_CODE_HOME;
        else process.env.KIMI_CODE_HOME = prev;
        rmrf(home);
    }
});

test("route -> user edit without re-route -> restore still keeps the user edit (#9980)", async () => {
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    writeFileSync(cfgPath, ORIGINAL, "utf8");
    try {
        assert.ok(await routeKimiConfig({ origin: "http://127.0.0.1:19999", kimiHome: home, env: {}, log: () => {} }));
        writeFileSync(cfgPath, readFileSync(cfgPath, "utf8") + "\n" + USER_PROVIDER, "utf8");
        const restored = restoreKimiBackup({ kimiHome: home, env: {}, log: () => {} });
        assert.equal(restored.restored, true);
        const final = readFileSync(cfgPath, "utf8");
        assert.ok(final.includes("[providers.b]"));
        assert.ok(!final.includes("# bili begin"));
        assert.equal(existsSync(path.join(home, "config.toml.bili-bak")), false);
        assert.equal(existsSync(path.join(home, "config.toml.bili-last")), false);
    } finally {
        rmrf(home);
    }
});

test("route with no user edit -> restore returns the original text and cleans snapshots (#9980)", async () => {
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    writeFileSync(cfgPath, ORIGINAL, "utf8");
    try {
        assert.ok(await routeKimiConfig({ origin: "http://127.0.0.1:19999", kimiHome: home, env: {}, log: () => {} }));
        const restored = restoreKimiBackup({ kimiHome: home, env: {}, log: () => {} });
        assert.equal(restored.restored, true);
        assert.equal(readFileSync(cfgPath, "utf8"), ORIGINAL, "original restored byte-for-byte");
        assert.equal(existsSync(path.join(home, "config.toml.bili-bak")), false);
        assert.equal(existsSync(path.join(home, "config.toml.bili-last")), false);
    } finally {
        rmrf(home);
    }
});

test("unrouteKimi with no user edit returns the original text and cleans snapshots (#9980)", async () => {
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    writeFileSync(cfgPath, ORIGINAL, "utf8");
    try {
        assert.ok(await routeKimiConfig({ origin: "http://127.0.0.1:19999", kimiHome: home, env: {}, log: () => {} }));
        unrouteKimi({ kimiHome: home, env: {}, log: () => {} });
        assert.equal(readFileSync(cfgPath, "utf8"), ORIGINAL);
        assert.equal(existsSync(path.join(home, "config.toml.bili-bak")), false);
        assert.equal(existsSync(path.join(home, "config.toml.bili-last")), false);
    } finally {
        rmrf(home);
    }
});

test("restore without a backup degrades to unrouteKimi (#9980)", () => {
    const home = withHome();
    const cfgPath = path.join(home, "config.toml");
    const routed = applyKimiManagedConfig(ORIGINAL, {
        port: 19999,
        upstream: "https://api.kimi.com/coding/v1",
        modelId: "kimi-k3",
        authLines: [
            'api_key = ""',
            "[providers.bili.oauth]",
            'storage = "file"',
            'key = "managed:kimi-code"',
            'oauth_host = "https://api.kimi.com"',
        ],
    });
    writeFileSync(cfgPath, routed, "utf8");
    try {
        assert.equal(existsSync(path.join(home, "config.toml.bili-bak")), false);
        const restored = restoreKimiBackup({ kimiHome: home, env: {}, log: () => {} });
        assert.equal(restored.restored, false);
        assert.equal(readFileSync(cfgPath, "utf8"), unrouteKimiConfig(routed));
        assert.equal(readFileSync(cfgPath, "utf8"), ORIGINAL);
        assert.equal(existsSync(path.join(home, "config.toml.bili-last")), false);
    } finally {
        rmrf(home);
    }
});
