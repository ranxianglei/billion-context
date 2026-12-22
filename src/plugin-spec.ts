/**
 * `bili plugin install <agent> [spec]` — pin WHICH version of billion-context a
 * lane loads, per host.
 *
 * Most lanes (omp/claude/codex/kimi/hermes/zcode/workbuddy) are PATH-BASED: they
 * load the dist/ of the ACTIVE global bili install, so there is no per-lane
 * version to pin (see #925). Three lanes have their own version channel and DO
 * accept a spec:
 *
 *   opencode  npm-style spec  entry becomes `billion-context@<spec>` and the
 *             host cache slot is pre-seeded so OpenCode loads it with no
 *             network hop; git specs point the host-shim at the built copy.
 *   pi        npm-style spec  entry becomes the pi-managed pinned spec
 *             `npm:billion-context@<spec>` (pi installs it itself at startup
 *             and `pi update` honors the pin); git specs become the abs copy
 *             path (checkout form).
 *   dsh       npm-style spec  `dsh plugin add billion-context@<spec>` (the
 *             forwarder resolves it through the registry channel); git specs
 *             become an abs path dep (the forwarder turns it into a link).
 *
 * Spec grammar (same vocabulary as `bili install <ref>`, plus versions):
 *   (omitted | latest)            current bili's own form (default)
 *   0.1.218 / v0.1.218 / 0.1.219-beta.1   npm version (registry)
 *   pr/42 | 42 | <PR url>          pull request head
 *   <40-hex sha>                   exact commit
 *   feature/foo | #feature/foo     branch or tag (git ref, like `bili install`)
 *   <canonical repo url>           the repo's default branch (like `bili install`)
 *
 * Git specs are materialized into a durable, per-lane, per-ref copy under
 * <cache>/lane-copies/<agent>/<label>/ (shallow clone + npm install + build,
 * env-disciplined like install-ref: PATH/HOME/proxies only, no credentials).
 * Re-running the same command is a no-op until the ref moves (or --force).
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readFile, rm, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { childEnv, INSTALL_REPO_URL, lsRemoteHead, resolveInstallRef, urlInstallRef } from "./install-ref.js";
import { cacheDir } from "./paths.js";

const PACKAGE = "billion-context";
const SRC_DIR_NAME = "lane-src";
const INSTALL_TIMEOUT_MS = 10 * 60_000;

type LaneSpec =
    | { kind: "latest" }
    | { kind: "version"; value: string }
    | { kind: "git"; ref: string; gitKind: "pr" | "ref"; label: string };

function sanitizeLabel(s: string): string {
    return s.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 64) || "ref";
}

/** Parse a user spec string into a LaneSpec. Throws with a human message. */
export function parseLaneSpec(raw: string | undefined): LaneSpec {
    const t = raw?.trim();
    if (t === undefined || t === "" || t === "latest") return { kind: "latest" };
    // Git-ish forms first — same vocabulary as `bili install <ref>`.
    let m = /^(?:pr|pull)\/(\d+)$/i.exec(t);
    if (m) return { kind: "git", ref: `pull/${m[1]}/head`, gitKind: "pr", label: `pr-${m[1]}` };
    // github.com URLs: canonical-repo PR URL → PR head; canonical repo URL →
    // the default branch ("HEAD", resolved at materialization); any OTHER
    // repo's URL → a clear refusal (the clone remote is the canonical repo).
    const url = urlInstallRef(t);
    if (url !== undefined) {
        if ("error" in url) throw new Error(url.error);
        return url.kind === "pr"
            ? { kind: "git", ref: url.ref, gitKind: "pr", label: `pr-${url.ref.split("/")[1]}` }
            : { kind: "git", ref: url.ref, gitKind: "ref", label: `branch-${sanitizeLabel(url.ref)}` };
    }
    if (/^[0-9a-f]{40}$/i.test(t))
        return { kind: "git", ref: t, gitKind: "ref", label: `sha-${t.slice(0, 8)}` };
    // Bare number = PR number (bili install does the same).
    if (/^\d+$/.test(t))
        return { kind: "git", ref: `pull/${t}/head`, gitKind: "pr", label: `pr-${t}` };
    if (t.startsWith("#") && t.length > 1) {
        const branch = t.slice(1);
        if (!/^[\w./-]+$/.test(branch) || branch.startsWith("-")) {
            throw new Error(`unrecognized spec "${t}" — #-prefixed refs must be a branch/tag name`);
        }
        return { kind: "git", ref: branch, gitKind: "ref", label: `branch-${sanitizeLabel(branch)}` };
    }
    // Versions: semver-ish (optional v prefix). Everything else that looks like
    // a git ref (branch/tag) is treated as one, exactly like `bili install`.
    if (/^v?\d+(\.\d+){0,3}([\-+][0-9A-Za-z.\-+]*)?$/.test(t)) {
        return { kind: "version", value: t.replace(/^v/, "") };
    }
    if (/^[\w./-]+$/.test(t) && !t.startsWith("-")) {
        return { kind: "git", ref: t, gitKind: "ref", label: `branch-${sanitizeLabel(t)}` };
    }
    throw new Error(
        `unrecognized spec "${t}" — expected a version (0.1.218), a git ref like ` +
        "`bili install` (branch/tag, PR number, pr/N, PR url, 40-hex sha, #branch), or latest",
    );
}

/** Durable location for a materialized git copy of one agent lane. */
export function laneCopyRoot(agent: string, label: string): string {
    return path.join(cacheDir(), "lane-copies", agent, sanitizeLabel(label));
}

interface MaterializeOpts {
    env?: NodeJS.ProcessEnv;
    force?: boolean;
    log?: (line: string) => void;
    /** Test seam: (cmd, args, {cwd, env?}) -> stdout. Default: child_process
     *  execFile with the env-disciplined childEnv() base. */
    run?: (cmd: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }) => Promise<string>;
    /** Test seam for the default-branch lookup of "HEAD" specs. */
    lsHead?: () => Promise<string | undefined>;
}

interface MaterializeResult {
    root: string;
    version: string;
    sha?: string;
    /** The ref actually fetched (a "HEAD" spec resolved to its branch). */
    ref?: string;
}

type Run = NonNullable<MaterializeOpts["run"]>;

async function defaultRun(cmd: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<string> {
    return await new Promise<string>((res, rej) => {
        execFile(
            cmd,
            args,
            { cwd: opts.cwd, env: { ...childEnv(), ...opts.env }, timeout: INSTALL_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
            (err, stdout, stderr) => {
                if (err) {
                    rej(new Error(`${cmd} ${args.join(" ")} failed: ${stderr.trim() || err.message}`));
                    return;
                }
                res(stdout);
            },
        );
    });
}

async function readJsonVersion(p: string): Promise<string> {
    try {
        const pkg = JSON.parse(await readFile(p, "utf8")) as { version?: unknown };
        if (typeof pkg.version === "string" && pkg.version.length > 0) return pkg.version;
    } catch {
        /* missing/unreadable → no version */
    }
    return "unknown";
}

async function isDir(p: string): Promise<boolean> {
    try {
        return (await lstat(p)).isDirectory();
    } catch {
        return false;
    }
}

/**
 * Clone/fetch the repo at `ref` into a per-agent, per-ref directory, with
 * dependencies installed and dist/ built. Idempotent: if the destination
 * already holds this exact sha it is left alone (skip unless force).
 */
export async function materializeGitCopy(
    agent: string,
    spec: Extract<LaneSpec, { kind: "git" }>,
    opts: MaterializeOpts = {},
): Promise<MaterializeResult> {
    const log = opts.log ?? (() => {});
    const run: Run = opts.run ?? defaultRun;
    const dest = laneCopyRoot(agent, spec.label);
    const resolved = spec.gitKind === "pr" ? resolveInstallRef(spec.ref) : { ref: spec.ref, kind: "ref" as const };
    let ref = resolved.ref;
    // "HEAD" (canonical repo URL spec) = the repo's default branch: resolve
    // it here so the fetch and the build stamp record what was built.
    // Resolution failure keeps the raw "HEAD" — git fetch resolves it the
    // same way at fetch time.
    if (ref === "HEAD") {
        const lsHead = opts.lsHead ?? (() => lsRemoteHead(opts.env ?? childEnv()));
        const branch = await lsHead();
        if (branch) {
            log(`${agent}: default branch of the canonical repo: ${branch}`);
            ref = branch;
        }
    }

    const src = path.join(cacheDir(), SRC_DIR_NAME);
    if (!(await isDir(path.join(src, ".git")))) {
        log(`${agent}: preparing durable lane clone at ${src}`);
        await mkdir(src, { recursive: true });
        await run("git", ["init", "-q"], { cwd: src });
        await run("git", ["remote", "add", "origin", INSTALL_REPO_URL], { cwd: src });
    }
    await run("git", ["fetch", "-q", "--depth", "1", "origin", ref, "--no-tags", "--prune"], { cwd: src });
    const sha = (await run("git", ["rev-parse", "FETCH_HEAD"], { cwd: src })).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) {
        throw new Error(`git fetch did not resolve a commit for ${ref}`);
    }

    if (!opts.force && (await isDir(dest))) {
        try {
            const cur = (await readFile(path.join(dest, ".bili-sha"), "utf8")).trim();
            if (cur === sha) {
                await readFile(path.join(dest, "package.json"), "utf8");
                const version = await readJsonVersion(path.join(dest, "package.json"));
                log(`${agent}: git spec up to date (${spec.label} @ ${sha.slice(0, 8)}, v${version}) — no rebuild`);
                return { root: dest, sha, version, ref };
            }
        } catch {
            /* incomplete copy → rebuild below */
        }
    }

    log(`${agent}: building git spec ${spec.label} @ ${sha.slice(0, 8)}`);
    await run("git", ["checkout", "-q", "--detach", sha], { cwd: src });
    await run("npm", ["install", "--no-audit", "--no-fund"], { cwd: src });
    // Stamp the build with the ref it was built from (the dist's
    // build-info.json cannot know its own ref any other way).
    await run("npm", ["run", "build"], { cwd: src, env: { BILI_BUILD_SOURCE: `git:${ref}` } });
    await rm(dest, { recursive: true, force: true });
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(src, dest, {
        recursive: true,
        // No VCS metadata in the lane copy.
        filter: (s) => path.basename(s) !== ".git" && !s.includes(`${path.sep}.git${path.sep}`),
    });
    await writeFile(path.join(dest, ".bili-sha"), `${sha}\n`, "utf8");
    const version = await readJsonVersion(path.join(dest, "package.json"));
    return { root: dest, sha, version, ref };
}

/**
 * npm-install a registry version into a destination directory (which becomes
 * the billion-context package dir itself). Idempotent on version match.
 */
export async function materializeVersionCopy(
    agent: string,
    value: string,
    dest: string,
    opts: MaterializeOpts = {},
): Promise<MaterializeResult> {
    const log = opts.log ?? (() => {});
    const run: Run = opts.run ?? defaultRun;
    // Cheap idempotency for EXACT versions (the common case): when the
    // destination already holds that version, no npm resolution is needed at
    // all. Tag specs (latest/beta/...) still resolve through npm every run.
    const exact = /^v?\d/.test(value) ? value.replace(/^v/, "") : undefined;
    if (!opts.force && exact !== undefined && (await isDir(dest))) {
        const cur = await readJsonVersion(path.join(dest, "package.json"));
        if (cur === exact) {
            log(`${agent}: npm spec up to date (v${cur}) — no re-copy`);
            return { root: dest, version: cur };
        }
    }
    const work = path.join(cacheDir(), `lane-npm-tmp-${process.pid}-${Date.now()}`);
    try {
        await mkdir(work, { recursive: true });
        log(`${agent}: resolving npm spec ${PACKAGE}@${value} through the registry`);
        await run(
            "npm",
            ["install", `${PACKAGE}@${value}`, "--prefix", work, "--no-audit", "--no-fund", "--no-package-lock"],
            { cwd: work },
        );
        const srcPkg = path.join(work, "node_modules", PACKAGE);
        const version = await readJsonVersion(path.join(srcPkg, "package.json"));
        if (!opts.force && (await isDir(dest))) {
            const cur = await readJsonVersion(path.join(dest, "package.json"));
            if (cur === version && cur !== "unknown") {
                log(`${agent}: npm spec up to date (v${version}) — no re-copy`);
                return { root: dest, version };
            }
        }
        await rm(dest, { recursive: true, force: true });
        await mkdir(path.dirname(dest), { recursive: true });
        await cp(srcPkg, dest, { recursive: true });
        return { root: dest, version };
    } finally {
        await rm(work, { recursive: true, force: true });
    }
}

/**
 * The OpenCode host cache slot for one npm-spec entry. The slot NAME is the raw
 * spec string (same rule OpenCode uses to resolve the plugin entry), so the
 * config entry `billion-context@<value>` resolves to exactly this directory.
 */
export function opencodeSlotDir(value: string, env: NodeJS.ProcessEnv = process.env): string {
    const xdg = (env.XDG_CACHE_HOME ?? "").trim();
    const base = xdg ? path.join(xdg, "opencode") : path.join(os.homedir(), ".cache", "opencode");
    return path.join(base, "npm", `${PACKAGE}@${value}`);
}

const PROFILE_XDG: Array<[keyof NodeJS.ProcessEnv, string]> = [
    ["XDG_CONFIG_HOME", ".config"],
    ["XDG_CACHE_HOME", ".cache"],
    ["XDG_DATA_HOME", path.join(".local", "share")],
    ["XDG_STATE_HOME", path.join(".local", "state")],
];

/**
 * Point HOME + all XDG dirs at an alternate opencode profile directory — the
 * same mapping the opencode2 wrapper does — so one command can target any local
 * opencode install: `bili plugin install opencode --home
 * ~/.local/state/opencode2`. Throws if existing XDG env conflicts.
 */
export function applyProfileHome(
    dir: string,
    env: NodeJS.ProcessEnv = process.env,
): string {
    const d = path.resolve(dir);
    if (!existsSync(d)) {
        throw new Error(`--home: directory not found: ${d}`);
    }
    for (const [key, rel] of PROFILE_XDG) {
        const cur = (env[key] ?? "").trim();
        if (cur !== "" && path.resolve(cur) !== path.join(d, rel)) {
            throw new Error(`--home ${dir} conflicts with ${key}=${cur} — unset ${key} first, or point it at ${path.join(d, rel)}`);
        }
    }
    env.HOME = d;
    for (const [key, rel] of PROFILE_XDG) {
        env[key] = path.join(d, rel);
    }
    return d;
}
