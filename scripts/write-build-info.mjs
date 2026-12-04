#!/usr/bin/env node
// Stamps the build's git commit into dist/build-info.json so every shipped
// artifact (npm tarball, global install, dist copy) can report exactly which
// commit it was built from. Display-only: --version banner, /acp panel host
// line, web UI, /__bili/health and /__bili/overview. Never fails the build.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function git(args) {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 10_000 }).trim();
}

function buildCommit() {
    try {
        const commit = git(["rev-parse", "--short", "HEAD"]);
        if (!/^[0-9a-f]{7,12}$/.test(commit)) return "unknown";
        try {
            const dirty = git(["status", "--porcelain"]);
            return dirty ? `${commit}-dirty` : commit;
        } catch {
            return commit; // status failed (shallow/perm edge): commit alone is still precise
        }
    } catch {
        return "unknown"; // no git / not a checkout (release tarball builds run inside a checkout, so this is the true fallback)
    }
}

// Data-channel stamp: which persistent data root THIS build writes. "main"
// = the historical $XDG_DATA_HOME/billion-context root — only published
// releases / npm @master / @pr artifacts stamp it (the only builds that may
// touch the production index.db); every other build (local `npm run build`,
// CI test lanes, ad-hoc packaging) stays on the default "dev" channel and
// writes billion-context-dev instead. BILI_DATA_CHANNEL accepts a version
// number or any special name as the channel value; absent/invalid → "dev".
// Never let a corrupt stamp default to "main": worst case a build gets its
// own root, never the production one.
function buildChannel() {
    const RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
    const v = process.env.BILI_DATA_CHANNEL;
    if (v === undefined || v.length === 0) return "dev";
    if (v === "main") return "main";
    if (!RE.test(v)) {
        console.warn(`build-info: WARN invalid BILI_DATA_CHANNEL "${v}" (want ^[A-Za-z0-9][A-Za-z0-9._-]*$ or "main") — stamping "dev"`);
        return "dev";
    }
    return v;
}

const info = { commit: buildCommit(), channel: buildChannel() };
const distDir = resolve(root, "dist");
mkdirSync(resolve(distDir, "agent"), { recursive: true });
writeFileSync(resolve(distDir, "build-info.json"), `${JSON.stringify(info, null, 2)}\n`);
writeFileSync(resolve(distDir, "agent/billion-context.js"), 'export { default } from "./pi-native.js";\n');
// src/registry.ts reads the models.dev snapshot from disk at runtime instead
// of JSON-importing it (inlining the ~1 MB literal into every entry added
// ~6 MB across dist). Ship it next to the dist entries; both depths resolve
// it (dist/*.js next to the file, dist/agent/*.js one level up).
const snapshotSrc = resolve(root, "src", "registry-snapshot.json");
if (existsSync(snapshotSrc)) {
    copyFileSync(snapshotSrc, resolve(distDir, "registry-snapshot.json"));
} else {
    console.warn("build-info: WARN src/registry-snapshot.json missing — registry will run without its bundled offline snapshot");
}
console.log(`build-info: commit=${info.commit}`);
