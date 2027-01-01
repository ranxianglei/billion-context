import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOmpYaml } from "../src/client-config.ts";
import { discoverRoutes } from "../src/launcher.ts";

function yaml(baseUrlLine: string): string {
    return [
        "providers:",
        "  relay:",
        "    models:",
        "      - id: custom/model",
        "        contextWindow: 131072",
        `    ${baseUrlLine}`,
    ].join("\n");
}

test("parseOmpYaml strips double quotes from baseUrl and keeps models intact", () => {
    const config = parseOmpYaml(yaml('baseUrl: "https://relay.example.com/v1"'));
    assert.equal(config.providers?.relay?.baseUrl, "https://relay.example.com/v1");
    assert.deepEqual(config.providers?.relay?.models, [{ id: "custom/model", contextWindow: 131072 }]);
});

test("parseOmpYaml strips single quotes from baseUrl", () => {
    const config = parseOmpYaml(yaml("baseUrl: 'https://relay.example.com/v1'"));
    assert.equal(config.providers?.relay?.baseUrl, "https://relay.example.com/v1");
});

test("parseOmpYaml strips a trailing comment after a quoted baseUrl", () => {
    const config = parseOmpYaml(yaml('baseUrl: "https://relay.example.com/v1" # custom relay'));
    assert.equal(config.providers?.relay?.baseUrl, "https://relay.example.com/v1");
});

test("parseOmpYaml keeps a # inside a quoted baseUrl URL", () => {
    const config = parseOmpYaml(yaml('baseUrl: "https://relay.example.com/v1#fragment" # trailing'));
    assert.equal(config.providers?.relay?.baseUrl, "https://relay.example.com/v1#fragment");
    const single = parseOmpYaml(yaml("baseUrl: 'https://relay.example.com/v1#frag' # trailing"));
    assert.equal(single.providers?.relay?.baseUrl, "https://relay.example.com/v1#frag");
});

test("discoverRoutes('omp') whitelists the custom relay host from a quoted baseUrl", () => {
    const config = parseOmpYaml(yaml('baseUrl: "https://relay.example.com/v1"'));
    const routes = discoverRoutes("omp", { omp: config });
    assert.deepEqual(routes.httpsDomains, ["relay.example.com"]);
    assert.deepEqual(routes.httpRewrites, []);
    assert.deepEqual(routes.httpsRewrites, []);
});

test("parseOmpYaml also unquotes a quoted model id", () => {
    const config = parseOmpYaml(yaml('baseUrl: "https://relay.example.com/v1"').replace("- id: custom/model", '- id: "custom/model"'));
    assert.deepEqual(config.providers?.relay?.models, [{ id: "custom/model", contextWindow: 131072 }]);
});

test("parseOmpYaml leaves an unquoted baseUrl byte-identical", () => {
    const url = "https://relay.example.com:8443/v1?x=1&y=2#frag";
    const config = parseOmpYaml(yaml(`baseUrl: ${url}`));
    assert.equal(config.providers?.relay?.baseUrl, url);
});

test("parseOmpYaml handles an unquoted baseUrl with no space after the colon and a trailing comment", () => {
    const noSpace = parseOmpYaml(yaml("baseUrl:https://relay.example.com/v1"));
    assert.equal(noSpace.providers?.relay?.baseUrl, "https://relay.example.com/v1");
    const withComment = parseOmpYaml(yaml("baseUrl: https://relay.example.com/v1 # custom relay"));
    assert.equal(withComment.providers?.relay?.baseUrl, "https://relay.example.com/v1");
});

test("discoverRoutes('omp') keeps http:// out of httpsDomains", () => {
    const config = parseOmpYaml(yaml("baseUrl: http://relay.example.com/v1"));
    const routes = discoverRoutes("omp", { omp: config });
    assert.deepEqual(routes.httpsDomains, []);
    assert.equal(routes.httpRewrites.length, 1);
    assert.equal(routes.httpRewrites[0]?.realUpstream, "http://relay.example.com/v1");
});

test("parseOmpYaml does not crash on missing or malformed baseUrl", () => {
    const empty = parseOmpYaml(yaml("baseUrl:"));
    assert.equal(empty.providers?.relay?.baseUrl, undefined);
    assert.deepEqual(discoverRoutes("omp", { omp: empty }).httpsDomains, []);
    const unterminated = parseOmpYaml(yaml('baseUrl: "https://relay.example.com/v1'));
    assert.deepEqual(discoverRoutes("omp", { omp: unterminated }).httpsDomains, []);
    const missing = parseOmpYaml("providers:\n  relay:\n    models:\n      - id: custom/model\n");
    assert.equal(missing.providers?.relay?.baseUrl, undefined);
    const noBaseUrl = parseOmpYaml("providers:\n  relay:\n    apiKey: [REDACTED]\n");
    assert.equal(noBaseUrl.providers?.relay?.baseUrl, undefined);
    assert.deepEqual(discoverRoutes("omp", { omp: noBaseUrl }).httpsDomains, []);
});
