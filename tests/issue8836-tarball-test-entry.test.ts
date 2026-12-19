import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
// @ts-expect-error plain .mjs helper, no types
import { REPO_COMMANDS, hasRepoSuite, main, tarballNotice } from "../scripts/test-entry.mjs";

// #8836: the published tarball ships dist/ only, so `npm test` there pointed
// at scripts/test-suite-lock.mjs + tests/ that do not exist in the package.
// The shipped entry delegates unchanged in a repo checkout and smoke-runs
// the built CLI from an installed package instead of failing on missing files.

const ROOT = resolve(import.meta.dirname, "..");

function fakeTarball(distBody: string): string {
    const root = mkdtempSync(join(tmpdir(), "bili-tarball-test-"));
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "dist", "index.js"), distBody);
    return root;
}

test("package.json routes pretest/test through the shipped entry and ships it", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    assert.equal(pkg.scripts.pretest, "node scripts/test-entry.mjs pretest");
    assert.equal(pkg.scripts.test, "node scripts/test-entry.mjs test");
    assert.ok(pkg.files.includes("scripts/test-entry.mjs"), "entry must be in the tarball");
    assert.ok(!pkg.files.includes("tests"), "suite itself stays out of the tarball");
});

test("repo checkout delegates to the previous commands verbatim", () => {
    assert.deepEqual(REPO_COMMANDS.pretest, [
        ["scripts/test-suite-lock.mjs", "gate"],
        ["scripts/ci-pretest-cache.mjs"],
    ]);
    assert.deepEqual(REPO_COMMANDS.test, [["scripts/test-suite-lock.mjs", "run"]]);
    assert.equal(hasRepoSuite(ROOT), true);
});

test("tarball tree has no repo suite and the notice says so", () => {
    const root = fakeTarball('console.log("0.0.0");\n');
    assert.equal(hasRepoSuite(root), false);
    assert.match(tarballNotice(), /not shipped in the published package/);
    assert.match(tarballNotice(), /github\.com\/ranxianglei\/billion-context/);
});

test("tarball pretest is a no-op and test smoke-runs dist --version", () => {
    const ok = fakeTarball('if (process.argv[2] === "--version") console.log("1.2.3");\n');
    assert.equal(main(["pretest"], ok), 0);
    assert.equal(main(["test"], ok), 0);
    const broken = fakeTarball("process.exit(3);\n");
    assert.equal(main(["test"], broken), 3, "a broken shipped CLI must fail npm test");
});

test("unknown mode is rejected", () => {
    assert.equal(main(["bogus"], ROOT), 1);
    assert.equal(main([], ROOT), 1);
});

test("entry file exists where package.json points", () => {
    const entry = join(ROOT, "scripts", "test-entry.mjs");
    assert.match(readFileSync(entry, "utf8"), /#8836/);
    assert.equal(dirname(entry), join(ROOT, "scripts"));
});
