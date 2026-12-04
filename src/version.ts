import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { PinRecord } from "./update-pin.js";

// The proxy's own identity, read from package.json at runtime — works in both
// dev (tsx: src/version.ts → ../package.json) and bundled (tsup: dist/*.js →
// ../package.json). Single source for the CLI banner, the /acp panel header,
// and the acp_status surface-meta host line.
function readPkgField(field: string, fallback: string): string {
    const here = fileURLToPath(import.meta.url);
    // Flat dist entries sit at dist/<entry>.js (one level up = package root);
    // subdirectory bundles (dist/agent/*.js) need one more level — the flat
    // assumption made every subdirectory entry report VERSION="dev".
    for (const rel of ["..", "../.."]) {
        try {
            return (JSON.parse(readFileSync(path.join(path.dirname(here), rel, "package.json"), "utf8"))[field] as string) ?? fallback;
        } catch {
            // try the next candidate, then the fallback
        }
    }
    return fallback;
}

export const VERSION = readPkgField("version", "dev");
export const PACKAGE_NAME = readPkgField("name", "billion-context");

// #8131 / KDD #26: the package root as seen from an arbitrary importing
// module. Walks UP from that file until package.json appears (bounded)
// instead of assuming a fixed depth. Why not ".." like before: shared code
// now bundles into dist/chunks/*.js — one level deeper than the flat
// single-file entries every fixed-depth `dirname(here)/..` formula was
// written for (dist/agent/*.js needed the same treatment historically — see
// readPkgField's ".."/"../.." pair). Dev checkouts land at the repo root,
// which also carries package.json, so tsx runs resolve identically.
export function packageRootFrom(fromUrl: string): string {
    let dir = path.dirname(fileURLToPath(fromUrl));
    for (let hops = 0; hops < 4; hops++) {
        try {
            readFileSync(path.join(dir, "package.json"));
            return dir;
        } catch {
            dir = path.dirname(dir);
        }
    }
    // Unreachable for real layouts (dist/* ≤ 2 hops, src/ 1 hop); keep the
    // old answer as the last resort so callers still get a deterministic
    // path instead of throwing.
    return path.resolve(path.dirname(fileURLToPath(fromUrl)), "..");
}

// Provenance of this running code. Display-only (never used for update
// decisions — the updater compares package.json semver). Resolution order:
//   1. bundled (dist/*.js): dist/build-info.json, stamped by
//      scripts/write-build-info.mjs at build time and shipped in the tarball —
//      identifies the BUILD, which is exactly what "which code is running"
//      means for a published/global install;
//   2. dev (src/version.ts under tsx): derive the same shape live from git —
//      identifies the CHECKOUT, which is what a dev session wants;
//   3. "unknown" when neither exists.
// Stamps written before this module gained builtAt/source simply lack those
// fields (older installs) — they stay optional.
export interface BuildInfo {
    /** 8-hex commit of the build (matches the shas `bili install` logs); "unknown" when unstamped. */
    commit: string;
    /** Data channel the build was stamped with: "main" (published CI build), "dev" (local), or a CI-named lane. */
    channel: string;
    /** ISO time the build ran; absent on pre-timestamp stamps and source-tree runs. */
    builtAt?: string;
    /** Source ref for source builds (branch/tag/PR ref); absent for npm tarballs. */
    source?: { kind: "git"; ref: string };
}

/** #2441: exec options for the git build-commit fallback below (dev checkouts
 *  / dist without build-info.json). A host that owns no console (dsh desktop /
 *  Electron) makes Windows allocate a NEW console window for any unhidden
 *  console child — same failure domain as #2439/#2440. windowsHide is a
 *  documented no-op off Windows. #2834: explicit stdio — an npm install lives
 *  outside any git checkout, so the probe fails there by design; without an
 *  explicit stdio Node forwards the failed child's locale-localized "fatal:"
 *  stderr onto the host terminal at every module load. stdout stays piped
 *  (it carries the commit hash), stderr is ignored (the catch already degrades
 *  to "unknown" — the message adds nothing). Exported pure so tests can pin it
 *  without touching git. */
export function gitFallbackExecOptions(): { encoding: BufferEncoding; timeout: number; windowsHide: boolean; stdio: ["ignore", "pipe", "ignore"] } {
    return { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] };
}

/** Shape-check a stamp's source field; malformed sources are dropped (the
 *  stamp may predate them or be hand-edited). */
export function parseBuildSource(v: unknown): { kind: "git"; ref: string } | undefined {
    if (!v || typeof v !== "object") return undefined;
    const s = v as { kind?: unknown; ref?: unknown };
    if (s.kind !== "git" || typeof s.ref !== "string" || !/^[\w./-]+$/.test(s.ref)) return undefined;
    return { kind: "git", ref: s.ref };
}

let cachedInfo: BuildInfo | undefined;
function resolveBuildInfo(): BuildInfo {
    if (cachedInfo !== undefined) return cachedInfo;
    const here = fileURLToPath(import.meta.url);
    const hereDir = path.dirname(here);
    if (path.basename(hereDir) !== "src") {
        // The stamp lives at dist/build-info.json; subdirectory bundles
        // (dist/agent/*.js) sit one level below it — check both levels.
        for (const dir of [hereDir, path.dirname(hereDir)]) {
            try {
                const raw = JSON.parse(readFileSync(path.join(dir, "build-info.json"), "utf8")) as { commit?: unknown; channel?: unknown; builtAt?: unknown; source?: unknown };
                const commit = raw.commit;
                if (typeof commit === "string" && commit) {
                    return (cachedInfo = {
                        commit,
                        channel: typeof raw.channel === "string" && raw.channel ? raw.channel : "dev",
                        builtAt: typeof raw.builtAt === "string" && raw.builtAt ? raw.builtAt : undefined,
                        source: parseBuildSource(raw.source),
                    });
                }
            } catch {
                // next candidate, then fall through to git, then unknown
            }
        }
    }
    try {
        const root = path.dirname(hereDir);
        const run = (args: string[]): string | undefined => {
            try {
                const out = execFileSync("git", args, { ...gitFallbackExecOptions(), cwd: root }).trim();
                return out.length > 0 ? out : undefined;
            } catch {
                return undefined;
            }
        };
        const head = run(["rev-parse", "HEAD"]);
        if (head && /^[0-9a-f]{40}$/i.test(head)) {
            const dirty = run(["status", "--porcelain"]) !== undefined;
            const ref = run(["describe", "--tags", "--exact-match", "HEAD"]) ?? run(["branch", "--show-current"]);
            const info: BuildInfo = {
                commit: head.slice(0, 8) + (dirty ? "-dirty" : ""),
                channel: "dev",
            };
            if (ref) info.source = { kind: "git", ref };
            return (cachedInfo = info);
        }
    } catch {
        // no git / not a checkout
    }
    return (cachedInfo = { commit: "unknown", channel: "dev" });
}

export const BUILD_INFO: BuildInfo = resolveBuildInfo();
export const BUILD_COMMIT: string = BUILD_INFO.commit;

/** "0.1.187 (8f9faf9e)" — the human-facing form for banners and panels. */
export function versionWithCommit(): string {
    return `${VERSION} (${BUILD_COMMIT})`;
}

/** The "built …" line for `bili --version`: build time plus the source ref
 *  for source builds. undefined when no build event is known (source-tree run,
 *  or a stamp written before timestamps existed). */
export function buildLine(info: BuildInfo): string | undefined {
    if (!info.builtAt) return undefined;
    const src = info.source ? ` from git ${info.source.ref}` : "";
    return `built ${info.builtAt}${src}`;
}

/** Where this copy came from — the answer to "how was bili installed":
 *  - a pin whose source matches this version → `bili install` of a GitHub ref
 *    (the pin IS the install record; a plain npm tarball's stamp cannot know
 *    its ref);
 *  - otherwise the stamp: channel "main" = published via npm, "dev" = local
 *    source build; a git-source stamp (no pin) still names the ref.
 *  A pin for ANOTHER version is ignored — it describes a different install. */
export function describeChannel(version: string, info: BuildInfo, pin: PinRecord | null | undefined): string | undefined {
    const thisPin = pin && pin.version === version ? pin : null;
    let base: string;
    if (thisPin?.source) base = `git source (bili install ${thisPin.source.ref} @ ${thisPin.source.sha.slice(0, 8)})`;
    else if (info.channel === "dev" && info.source) base = `git source (built from git ${info.source.ref})`;
    else if (info.channel === "main") base = "npm registry (billion-context)";
    else if (info.channel === "dev") base = "source build (not from npm)";
    else base = `channel "${info.channel}" (unrecognized)`;
    if (thisPin && !thisPin.source) base += " — manually pinned (bili pin)";
    return base;
}
