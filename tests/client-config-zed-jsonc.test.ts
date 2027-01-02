import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverRoutes, ZED_DEFAULT_MODEL_HOSTS, readZedConfig } from "../src/launcher.ts";
import type { ClientConfig } from "../src/launcher.ts";

function withZedSettings(contents: string, run: (dir: string) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-zed-jsonc-"));
    try {
        fs.mkdirSync(path.join(dir, "zed"), { recursive: true });
        fs.writeFileSync(path.join(dir, "zed", "settings.json"), contents);
        run(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test("#9903 readZedConfig: JSONC comments and trailing commas still yield baseUrls", () => {
    const jsonc = `{
        // line comment before language_models
        "language_models": {
            "openai_compatible": {
                "relay": {
                    "api_url": "https://relay.example.com/v1", // inline comment
                },
            },
            /* block comment */
            "anthropic_compatible": {
                "corp": {
                    "api_url": "https://corp.example.com/anthropic",
                },
            },
        },
    }`;
    withZedSettings(jsonc, (dir) => {
        assert.deepEqual(readZedConfig({ XDG_CONFIG_HOME: dir }), {
            baseUrls: ["https://relay.example.com/v1", "https://corp.example.com/anthropic"],
        });
    });
});

test("#9903 readZedConfig: plain JSON behavior is unchanged", () => {
    const plain = JSON.stringify({
        language_models: {
            openai_compatible: {
                relay: { api_url: "https://relay.example.com/v1" },
                dup: { api_url: "https://relay.example.com/v1" },
            },
            anthropic_compatible: {
                corp: { api_url: "https://corp.example.com/anthropic" },
            },
        },
    });
    withZedSettings(plain, (dir) => {
        assert.deepEqual(readZedConfig({ XDG_CONFIG_HOME: dir }), {
            baseUrls: ["https://relay.example.com/v1", "https://corp.example.com/anthropic"],
        });
    });
});

test("#9903 readZedConfig: http, empty, and malformed urls are still filtered", () => {
    const jsonc = `{
        // non-https legs stay direct
        "language_models": {
            "openai_compatible": {
                "plain": { "api_url": "http://relay.example.com/v1" },
                "empty": { "api_url": "   " },
                "junk": { "api_url": "not-a-url" },
                "number": { "api_url": 42 },
                "ok": { "api_url": "https://ok.example.com/v1" },
            },
            "anthropic_compatible": {
                "noUrl": {},
                "ok2": { "api_url": "https://ok2.example.com" },
            },
        },
    }`;
    withZedSettings(jsonc, (dir) => {
        assert.deepEqual(readZedConfig({ XDG_CONFIG_HOME: dir }), {
            baseUrls: ["https://ok.example.com/v1", "https://ok2.example.com"],
        });
    });
});

test("#9903 readZedConfig: truly corrupt JSONC soft-fails to {} without throwing", () => {
    withZedSettings("{bad", (dir) => {
        assert.deepEqual(readZedConfig({ XDG_CONFIG_HOME: dir }), {});
    });
    withZedSettings("{ \"language_models\": { \"openai_compatible\": } }", (dir) => {
        assert.deepEqual(readZedConfig({ XDG_CONFIG_HOME: dir }), {});
    });
});

test("#9903 discoverRoutes('zed'): commented JSONC relay host enters httpsDomains", () => {
    const jsonc = `{
        // custom relay
        "language_models": {
            "openai_compatible": {
                "relay": { "api_url": "https://relay.example.com/v1", },
                "plain": { "api_url": "http://plain.example.com/v1", },
            },
        },
    }`;
    withZedSettings(jsonc, (dir) => {
        const config: ClientConfig = { zed: readZedConfig({ XDG_CONFIG_HOME: dir }) };
        const routes = discoverRoutes("zed", config);
        assert.deepEqual(routes.httpsDomains, [...ZED_DEFAULT_MODEL_HOSTS, "relay.example.com"]);
        assert.ok(!routes.httpsDomains.includes("plain.example.com"), "http leg must stay out of MITM whitelist");
    });
});
