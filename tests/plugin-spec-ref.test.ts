// `bili plugin install <agent> [spec]` — the [spec] grammar shares its
// vocabulary with `bili install <ref>` (src/plugin-spec.ts). These are pure
// parse tests (no shims, no network), so they run on every platform including
// win32, where the bash-shim-based flow suites are skipped.

import test from "node:test";
import assert from "node:assert/strict";
import { parseLaneSpec } from "../src/plugin-spec.js";

test("parseLaneSpec: bare canonical-repo URL = default branch (ref HEAD)", () => {
    for (const u of [
        "https://github.com/ranxianglei/billion-context",
        "https://github.com/ranxianglei/billion-context.git",
        "https://github.com/ranxianglei/billion-context/",
    ]) {
        assert.deepEqual(parseLaneSpec(u), { kind: "git", ref: "HEAD", gitKind: "ref", label: "branch-HEAD" }, u);
    }
});

test("parseLaneSpec: canonical PR URL = PR head; foreign repos refused up front", () => {
    assert.deepEqual(parseLaneSpec("https://github.com/ranxianglei/billion-context/pull/7738"), { kind: "git", ref: "pull/7738/head", gitKind: "pr", label: "pr-7738" });
    assert.deepEqual(parseLaneSpec("https://github.com/ranxianglei/billion-context/pull/7738/files#diff-x"), { kind: "git", ref: "pull/7738/head", gitKind: "pr", label: "pr-7738" });
    assert.throws(() => parseLaneSpec("https://github.com/someone-else/other-repo"), /only builds the canonical repo/);
    assert.throws(() => parseLaneSpec("https://github.com/someone-else/other-repo/pull/123"), /only builds PRs of the canonical repo/);
    assert.throws(() => parseLaneSpec("https://example.com/x"), /unrecognized spec/);
});

test("parseLaneSpec: existing forms unchanged (latest, version, pr/N, digits, sha, #branch, branch)", () => {
    assert.deepEqual(parseLaneSpec(undefined), { kind: "latest" });
    assert.deepEqual(parseLaneSpec(""), { kind: "latest" });
    assert.deepEqual(parseLaneSpec("latest"), { kind: "latest" });
    assert.deepEqual(parseLaneSpec("0.1.218"), { kind: "version", value: "0.1.218" });
    assert.deepEqual(parseLaneSpec("v0.1.218"), { kind: "version", value: "0.1.218" });
    assert.deepEqual(parseLaneSpec("0.1.219-beta.1"), { kind: "version", value: "0.1.219-beta.1" });
    assert.deepEqual(parseLaneSpec("pr/42"), { kind: "git", ref: "pull/42/head", gitKind: "pr", label: "pr-42" });
    assert.deepEqual(parseLaneSpec("42"), { kind: "git", ref: "pull/42/head", gitKind: "pr", label: "pr-42" });
    const sha = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
    assert.deepEqual(parseLaneSpec(sha), { kind: "git", ref: sha, gitKind: "ref", label: "sha-deadbeef" });
    assert.deepEqual(parseLaneSpec("#feature/foo"), { kind: "git", ref: "feature/foo", gitKind: "ref", label: "branch-feature-foo" });
    assert.deepEqual(parseLaneSpec("feature/foo"), { kind: "git", ref: "feature/foo", gitKind: "ref", label: "branch-feature-foo" });
});
