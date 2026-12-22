// Writes dist/build-info.json for a bili install: the commit the dist was
// built from, the data channel (main vs dev), when the build ran, and the
// source ref for source builds (BILI_BUILD_SOURCE, set by bili install and
// bili plugin install when they spawn a build). The commit is 8 hex so it
// matches the shas bili install logs. Local git fallbacks for the source ref:
// exact tag, then branch name. Never fails the build — the stamp is
// provenance, not a gate.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function git(args) {
    try {
        return execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
    } catch {
        return null;
    }
}

function buildCommit() {
    const head = git(["rev-parse", "HEAD"]);
    if (!head || !/^[0-9a-f]{40}$/i.test(head)) return "unknown";
    let commit = head.slice(0, 8);
    if ((git(["status", "--porcelain"]) ?? "") !== "") commit += "-dirty";
    return commit;
}

// git:<ref> is written by the sibling bili components when they spawn a
// source build (install-ref.ts, plugin-spec.ts). Anything else is ignored
// (with a warning) — a wrong stamp is worse than no stamp.
function buildSource() {
    const v = process.env.BILI_BUILD_SOURCE;
    if (!v) return null;
    if (!/^git:[\w./-]+$/.test(v) || v.length > 128) {
        console.warn(`build-info: ignoring invalid BILI_BUILD_SOURCE (want "git:<ref>")`);
        return null;
    }
    return { kind: "git", ref: v.slice(4) };
}

function buildGitFallbackSource() {
    const tag = git(["describe", "--tags", "--exact-match", "HEAD"]);
    if (tag) return { kind: "git", ref: tag };
    const branch = git(["branch", "--show-current"]);
    if (branch) return { kind: "git", ref: branch };
    return null;
}

function buildChannel() {
    const env = process.env.BILI_DATA_CHANNEL;
    // "main" is a PUBLISHED-build marker set by CI; a local `npm run build`
    // must stamp "dev" — an unprefixed default of "main" would make every
    // local source install report itself as an npm-registry build.
    if (env === "main") return "main";
    if (env) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(env)) {
            console.warn(`build-info: ignoring invalid BILI_DATA_CHANNEL "${env}"`);
            return "dev";
        }
        return env;
    }
    return "dev";
}

const source = buildSource() ?? buildGitFallbackSource();
const info = {
    commit: buildCommit(),
    channel: buildChannel(),
    builtAt: new Date().toISOString(),
};
if (source) info.source = source;

const dir = path.join(root, "dist");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "build-info.json"), JSON.stringify(info, null, 2) + "\n");

// The pi-subagents shim: a fixed name that re-exports pi-native, so host-side
// references to "billion-context/dist/agent/billion-context" keep working
// across releases (KDD #26: entries share chunks, but this name is stable).
fs.mkdirSync(path.join(dir, "agent"), { recursive: true });
fs.writeFileSync(path.join(dir, "agent", "billion-context.js"), 'export { default } from "./pi-native.js";\n');

// KDD #26: the registry snapshot ships as a real file the bundle reads at
// runtime (missing → degrade), instead of being JSON-imported into every
// entry. Copy it if present.
const snapSrc = path.join(root, "src", "registry-snapshot.json");
const snapDst = path.join(dir, "registry-snapshot.json");
if (fs.existsSync(snapSrc)) {
    fs.copyFileSync(snapSrc, snapDst);
} else {
    console.warn("build-info: src/registry-snapshot.json missing — the bundle will degrade to the built-in snapshot");
}

console.log(`build-info: commit=${info.commit} builtAt=${info.builtAt} source=${source ? `git:${source.ref}` : "-"}`);
