// #8836: `npm test` entry point that also works from the published tarball.
//
// The tarball intentionally ships only dist/ (package.json `files`), so the
// repo test suite (tests/, scripts/test-suite-lock.mjs, devDependencies)
// is absent from an installed package and the old scripts pointed at files
// that do not exist there. This entry is the one script shipped in the
// tarball: in a repo checkout it delegates to the exact previous commands;
// in an installed package it smoke-runs the shipped CLI (`dist --version`)
// and says plainly that the full suite needs a repo clone.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const REPO_COMMANDS = {
    pretest: [
        ["scripts/test-suite-lock.mjs", "gate"],
        ["scripts/ci-pretest-cache.mjs"],
    ],
    test: [["scripts/test-suite-lock.mjs", "run"]],
};

/** True when this tree carries the repo test suite (not just the tarball). */
export function hasRepoSuite(root) {
    return existsSync(path.join(root, "tests")) && existsSync(path.join(root, "scripts", "test-suite-lock.mjs"));
}

export function tarballNotice() {
    return [
        "billion-context: the full test suite is not shipped in the published package",
        "(tests/ and devDependencies live in the repo: https://github.com/ranxianglei/billion-context).",
        "Running the shipped-artifact smoke check instead: node dist/index.js --version",
    ].join("\n");
}

function run(root, args) {
    const r = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
    if (r.error) {
        console.error(`test-entry: failed to run ${args.join(" ")}: ${r.error.message}`);
        return 1;
    }
    return r.status ?? 1;
}

export function main(argv = process.argv.slice(2), root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")) {
    const mode = argv[0];
    if (mode !== "pretest" && mode !== "test") {
        console.error("usage: node scripts/test-entry.mjs <pretest|test>");
        return 1;
    }
    if (hasRepoSuite(root)) {
        for (const args of REPO_COMMANDS[mode]) {
            const status = run(root, args);
            if (status !== 0) return status;
        }
        return 0;
    }
    if (mode === "pretest") return 0; // nothing to prepare without the suite
    console.log(tarballNotice());
    return run(root, [path.join(root, "dist", "index.js"), "--version"]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exit(main());
}
