import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexTomlProblem, parseCodexToml, resolveCodexEffectiveView } from "../src/client-config.js";
import { codexUpstreamUrl, discoverRoutes } from "../src/launcher.js";

// #9939: a TOML-valid quoted provider key in `[model_providers.<name>]` must
// land under the SAME key as the unquoted `model_provider` value, otherwise
// codexUpstreamUrl silently falls back to api.openai.com/v1.

test("parseCodexToml: basic double-quoted provider key matches unquoted model_provider (#9939)", () => {
    const text = [
        'model_provider = "my relay"',
        'model = "m1"',
        '[model_providers."my relay"]',
        'base_url = "https://relay.example.com/v1"',
    ].join("\n");
    const config = parseCodexToml(text);
    assert.deepEqual(config.providers, { "my relay": { baseUrl: "https://relay.example.com/v1" } });
    assert.equal(config.modelProvider, "my relay");
    assert.equal(codexUpstreamUrl(config), "https://relay.example.com/v1");
    assert.deepEqual(discoverRoutes("codex", { codex: config }).httpsDomains, ["relay.example.com"]);
    assert.equal(codexTomlProblem(text), null);
});

test("parseCodexToml: unquoted provider path is unchanged (byte-identical parse)", () => {
    const text = [
        'model_provider = "myrelay"',
        "[model_providers.myrelay]",
        'base_url = "https://relay.example.com/v1"',
    ].join("\n");
    const config = parseCodexToml(text);
    assert.deepEqual(config.providers, { myrelay: { baseUrl: "https://relay.example.com/v1" } });
    assert.equal(codexUpstreamUrl(config), "https://relay.example.com/v1");
    assert.equal(codexTomlProblem(text), null);
});

test("parseCodexToml: literal quoted provider key resolves too", () => {
    const text = [
        "model_provider = 'my relay'",
        "[model_providers.'my relay']",
        "base_url = 'https://relay.example.com/v1'",
    ].join("\n");
    const config = parseCodexToml(text);
    assert.deepEqual(config.providers, { "my relay": { baseUrl: "https://relay.example.com/v1" } });
    assert.equal(codexUpstreamUrl(config), "https://relay.example.com/v1");
    assert.equal(codexTomlProblem(text), null);
});

test("parseCodexToml: quoted provider key containing dots and non-ASCII resolves", () => {
    const text = [
        'model_provider = "我的.relay"',
        '[model_providers."我的.relay"]',
        'base_url = "https://relay.example.com/v1"',
    ].join("\n");
    const config = parseCodexToml(text);
    assert.deepEqual(config.providers, { "我的.relay": { baseUrl: "https://relay.example.com/v1" } });
    assert.equal(codexUpstreamUrl(config), "https://relay.example.com/v1");
    assert.equal(codexTomlProblem(text), null);
});

test("parseCodexToml: quoted key does not match a different model_provider (negative direction)", () => {
    const text = [
        'model_provider = "other"',
        '[model_providers."my relay"]',
        'base_url = "https://relay.example.com/v1"',
    ].join("\n");
    const config = parseCodexToml(text);
    assert.equal(config.providers["my relay"]?.baseUrl, "https://relay.example.com/v1");
    assert.equal(config.providers.myrelay, undefined);
    assert.equal(config.providers["\"my relay\""], undefined);
    assert.equal(codexUpstreamUrl(config), "https://api.openai.com/v1");
});

test("resolveCodexEffectiveView: profile file quoted provider key is not fatal and routes correctly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-codex-quoted-"));
    try {
        fs.writeFileSync(
            path.join(dir, "quot.config.toml"),
            [
                'model_provider = "my relay"',
                '[model_providers."my relay"]',
                'base_url = "https://relay.example.com/v1"',
            ].join("\n"),
            "utf8",
        );
        const view = resolveCodexEffectiveView(dir, { providers: {} }, ["-p", "quot", "exec"]);
        assert.equal(view.fatal, undefined);
        assert.equal(view.profileMissing, undefined);
        assert.equal(view.config.modelProvider, "my relay");
        assert.deepEqual(view.config.providers, { "my relay": { baseUrl: "https://relay.example.com/v1" } });
        assert.equal(codexUpstreamUrl(view.config), "https://relay.example.com/v1");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("codexTomlProblem: quoted header with trailing junk on the header line is still rejected", () => {
    assert.ok(codexTomlProblem('[model_providers."my relay"] junk\n')?.startsWith("line 1:"));
    assert.equal(codexTomlProblem('[model_providers."my relay"]\nbase_url = "https://r/v1"\n'), null);
});

test("resolveCodexEffectiveView: a missing profile stays base-only, not fatal", () => {
    assert.equal(resolveCodexEffectiveView("/nonexistent-home", { providers: {} }, ["-p", "x"]).fatal, undefined);
});
