import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { parse as jsoncParse, type ParseError } from "jsonc-parser";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log as loggerLog } from "./logger.js";

/** XDG base-directory paths for billion-context.
 *
 *  Follows the XDG Base Directory Specification so the proxy lands in the
 *  conventional Linux/macOS locations instead of a bespoke ~/.bili/:
 *
 *    config (user-edited, dotfile-managed):
 *      $XDG_CONFIG_HOME/billion-context/billion-context.json
 *      default: ~/.config/billion-context/billion-context.json
 *
 *    data (persisted session state, grows over time):
 *      $XDG_DATA_HOME/<data dir>/sessions/
 *      <data dir> = billion-context for "main"-channel builds (published
 *      releases / npm @master / @pr artifacts) and billion-context-<channel>
 *      for every other build — the channel is stamped into
 *      dist/build-info.json at build time (scripts/write-build-info.mjs), so
 *      a local `npm run build` writes its own dev root and never touches the
 *      production index.db. Default: ~/.local/share/<data dir>/sessions/
 *
 *  Env overrides (highest priority) are kept so test runners and container
 *  setups can relocate everything without touching the config file. */

function xdg(envVar: string, fallback: string): string {
    const v = process.env[envVar];
    if (v && v.length > 0) return path.resolve(v);
    return path.join(homedir(), fallback);
}

/** Root config dir: user-editable configuration lives here. */
export function configDir(): string {
    return path.join(xdg("XDG_CONFIG_HOME", ".config"), "billion-context");
}

/** Resolve a config ref (BILI_CONFIG_FILE / -c/--config value): a path
 *  (contains a separator, or names an existing FILE in CWD — a directory is
 *  never a valid config file) stays a path;
 *  a bare NAME selects <configDir>/NAME.json — "billion-context" is the
 *  default file itself, so per-purpose siblings ("dsh-test", "ework-qq")
 *  switch the whole config without touching env vars. */
export function resolveConfigFileRef(ref: string): string {
    if (ref.includes("/") || ref.includes("\\") || statSync(ref, { throwIfNoEntry: false })?.isFile()) return path.resolve(ref);
    return path.join(configDir(), `${ref}.json`);
}

/** Fail-fast check for a -c/--config ref (keeps main() exit-free for tests):
 *  a bare NAME (no separator, no CWD file) whose <configDir>/NAME.json is
 *  missing is an error — the message names the resolved path plus every
 *  available sibling so a typo can't silently start the proxy on an empty
 *  config. Explicit PATHS (and refs naming an existing CWD FILE — statSync:
 *  a directory is NOT a file, so a CWD directory named like a bare config
 *  name falls through to named resolution and fails fast instead of booting
 *  with a default config via EISDIR) keep their
 *  historical missing→empty behavior and return null. */
export function checkNamedConfigRef(ref: string): string | null {
    if (!ref || ref.trim().length === 0) return null;
    if (ref.includes("/") || ref.includes("\\") || statSync(ref, { throwIfNoEntry: false })?.isFile()) return null;
    const dir = configDir();
    if (existsSync(path.join(dir, `${ref}.json`))) return null;
    let names: string[] = [];
    try {
        names = readdirSync(dir, { withFileTypes: true })
            .filter((e) => e.isFile() && e.name.endsWith(".json") && !e.name.includes(".json."))
            .map((e) => e.name.slice(0, -5))
            .sort();
    } catch {
        // config dir absent — fresh install, no siblings to list
    }
    const hint = names.length > 0 ? ` Available: ${names.join(", ")} (in ${dir}).` : "";
    return `bili: named config "${ref}" not found (looked for ${path.join(dir, `${ref}.json`)}.${hint}`;
}

/** Main config file path. */
export function configFile(): string {
    const env = process.env.BILI_CONFIG_FILE;
    if (env && env.length > 0) return resolveConfigFileRef(env);
    return path.join(configDir(), "billion-context.json");
}

/** Data channel: which persistent data root THIS BUILD writes to. The stamp
 *  lives in dist/build-info.json (scripts/write-build-info.mjs): published
 *  releases and the npm @master / @pr dist-tags build with BILI_DATA_CHANNEL=main
 *  (the historical root, shared with every release and with pre-channel
 *  installs); every other build — local `npm run build`, CI test lanes,
 *  ad-hoc packaging — stays on the default "dev" channel. The channel is a
 *  BUILD property, not a per-process switch: one artifact, one root. */
const CHANNEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
let cachedChannel: string | undefined;

export function dataChannel(): string {
    if (cachedChannel !== undefined) return cachedChannel;
    let ch = "dev";
    // Only dist artifacts carry the stamp — src/ runs (tsx) are "dev".
    // Same two-level resolution as version.ts: flat dist/*.js entries are one
    // level up, dist/agent/*.js subdirectory bundles two.
    if (path.basename(path.dirname(fileURLToPath(import.meta.url))) !== "src") {
        const here = path.dirname(fileURLToPath(import.meta.url));
        for (const dir of [here, path.dirname(here)]) {
            try {
                const raw = JSON.parse(readFileSync(path.join(dir, "build-info.json"), "utf8")) as { channel?: unknown };
                if (typeof raw.channel === "string" && CHANNEL_RE.test(raw.channel) && raw.channel !== "main") {
                    ch = raw.channel;
                    break;
                }
                // "main" is a valid stamp value — map it to the main channel
                // below; an absent/invalid stamp keeps the dev default. A
                // corrupt stamp must NEVER route into the production root.
                if (raw.channel === "main") {
                    ch = "main";
                    break;
                }
            } catch {
                // no stamp here — try the next level, then the default
            }
        }
    }
    cachedChannel = ch;
    return ch;
}

/** The data directory name under $XDG_DATA_HOME (~/.local/share): "main"
 *  keeps the historical "billion-context"; every other channel gets a
 *  suffixed name so it can never collide with the production root. */
export function dataDirName(): string {
    const ch = dataChannel();
    return ch === "main" ? "billion-context" : `billion-context-${ch}`;
}

/** Root data dir: persistent session state lives here. */
export function dataDir(): string {
    return path.join(xdg("XDG_DATA_HOME", ".local/share"), dataDirName());
}

/** Sessions dir: one JSON file per session. Resolution order: BILI_SESSIONS_DIR
 *  env (override tier, #2030 precedence) > the `sessions.dir` config-file key
 *  (relocates index.db + session JSON + CCR stores off a capacity-constrained
 *  drive — e.g. a Windows C: — without touching the shell environment) > the
 *  XDG data dir default. The file tier is resolved here (not in config.ts /
 *  knobs.ts) because paths.ts is the leaf every consumer already imports and
 *  config.ts imports paths.ts (a back-import would cycle); the parse is
 *  JSONC-tolerant exactly like parseBiliConfig. */
export function sessionsDir(): string {
    const env = process.env.BILI_SESSIONS_DIR;
    if (env && env.length > 0) return path.resolve(env);
    const fromFile = sessionsDirFromConfigFile();
    if (fromFile !== undefined) return fromFile;
    return path.join(dataDir(), "sessions");
}

/** True when the sessions dir is off its XDG default (env OR file key set) —
 *  the "default layout" tests in the web layer must see both relocation
 *  channels, not just the env one. */
export function sessionsDirRelocated(): boolean {
    if (process.env.BILI_SESSIONS_DIR) return true;
    return sessionsDirFromConfigFile() !== undefined;
}

let sessionsDirFileCache: { raw: string | undefined; dir: string | undefined } | undefined;

function sessionsDirFromConfigFile(): string | undefined {
    const file = configFile();
    let raw: string | undefined;
    try {
        raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            // A present-but-unreadable config must not crash a boot that would
            // otherwise run on defaults — same posture as loadConfigFile.
            loggerLog("warn", `[paths] sessions.dir lookup: could not read config ${file}: ${String(e)}`);
        }
        sessionsDirFileCache = { raw: undefined, dir: undefined };
        return undefined;
    }
    const cached = sessionsDirFileCache;
    if (cached && cached.raw === raw) return cached.dir;
    let dir: string | undefined;
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        // Same JSONC fallback as parseBiliConfig (config.ts:2728) — comments
        // and trailing commas are legal in this file.
        const errors: ParseError[] = [];
        value = jsoncParse(raw, errors, { allowTrailingComma: true });
        if (errors.length > 0) value = undefined;
    }
    const entry = (value as { sessions?: { dir?: unknown } } | null)?.sessions?.dir;
    if (typeof entry === "string" && entry.trim().length > 0) {
        const resolved = path.resolve(entry.trim());
        if (existsSync(resolved) && !statSync(resolved).isDirectory()) {
            // Refuse LOUDLY instead of falling back to the XDG default: the
            // whole point of this key is moving storage off a full drive — a
            // silent fallback would recreate the exact disk-capacity failure
            // the user configured around.
            throw new Error(`bili: sessions.dir points at a FILE, not a directory: ${resolved} — point it at a directory (or remove the key)`);
        }
        dir = resolved;
    } else if (entry !== undefined && entry !== null) {
        loggerLog("warn", `[paths] ignoring sessions.dir: expected a non-empty directory path string, got ${JSON.stringify(entry)}`);
    }
    sessionsDirFileCache = { raw, dir };
    return dir;
}

/** Root cache dir: transient/ephemeral data (update-check throttle, etc.). */
export function cacheDir(): string {
    return path.join(xdg("XDG_CACHE_HOME", ".cache"), "billion-context");
}

// #8574: the XDG state dir is where the instance registry, logs and the
// proxy-origin/port-zone handshake live. When the host filesystem has taken
// that path away from us — field: `~/.local/state` owned by root after an
// unrelated `sudo gem install`, so `mkdir` fails with EACCES — every registry
// write failed silently, the launcher could never discover the proxy it had
// just spawned (no instance file → no handshake), and it respawned one proxy
// per retry: ~50/hour, ~100 MB each, 76 GB resident overnight, with App
// Napping children that never answer health probes. Repairing the DEFAULT
// root by falling back to the data dir keeps the whole plane self-healing;
// an explicitly configured XDG_STATE_HOME is honoured as-is (only warned
// about), because overriding it is deliberate user intent.
let stateDirCache: { key: string; dir: string } | undefined;
let stateDirWarned = false;

/** @internal test seam: forget the resolved state dir (env/home changed). */
export function _resetStateDirCacheForTest(): void {
    stateDirCache = undefined;
    stateDirWarned = false;
}

function stateDirKey(): string {
    // The default root derives from the home dir; the key must follow it so a
    // process that re-homes (tests, `--home` profiles) re-resolves.
    return [process.env.XDG_STATE_HOME ?? "", process.env.XDG_DATA_HOME ?? "", homedir()].join("\u0000");
}

/** Ensure `dir` exists and this user can write into it. */
function ensureWritableDir(dir: string): boolean {
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        accessSync(dir, fsConstants.W_OK | fsConstants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/** Root state dir: log files, instance registry and other per-host state. */
export function stateDir(): string {
    const key = stateDirKey();
    if (stateDirCache !== undefined && stateDirCache.key === key) return stateDirCache.dir;
    const preferred = path.join(xdg("XDG_STATE_HOME", ".local/state"), "billion-context");
    const explicit = (process.env.XDG_STATE_HOME ?? "").trim() !== "";
    let dir = preferred;
    let warning: string | undefined;
    if (!ensureWritableDir(preferred)) {
        const fallback = path.join(xdg("XDG_DATA_HOME", ".local/share"), "billion-context", "state");
        if (!explicit && ensureWritableDir(fallback)) {
            dir = fallback;
            warning = `[paths] state dir ${preferred} is not writable (ownership/filesystem) — using ${fallback} for the instance registry, logs and handshake files; fix ownership of ${path.dirname(preferred)} to move them back`;
        } else {
            warning = `[paths] state dir ${preferred} is not writable — the instance registry and logs will fail; fix ownership or point XDG_STATE_HOME at a writable directory`;
        }
    }
    // Cache before logging: loggerLog -> defaultLogFile -> stateDir would
    // otherwise recurse into this function mid-resolution.
    stateDirCache = { key, dir };
    if (warning !== undefined && !stateDirWarned) {
        stateDirWarned = true;
        loggerLog("warn", warning);
    }
    return dir;
}

/** Default log file path. */
export function defaultLogFile(): string {
    return path.join(stateDir(), "bili.log");
}

/** Last-detected routing bypass for the claude lane (#2290): written by the
 *  SessionStart hook when the session environment indicates the managed
 *  ANTHROPIC_BASE_URL will not be honored (e.g. Claude Desktop overrides it),
 *  read by `bili doctor` to surface the finding after the fact. */
export function claudeRoutingWarningFile(): string {
    return path.join(stateDir(), "claude-routing-warning.json");
}
/** Body-dump dir (ACP_DUMP_BODY / BILI_DUMP_4XX): ACP_DUMP_DIR override first,
 *  else the XDG state dir so dumps co-locate with bili.log on every platform. */
export function dumpsDir(): string {
    const env = process.env.ACP_DUMP_DIR;
    if (env && env.length > 0) return env;
    return path.join(stateDir(), "dumps");
}

/** CA dir: root CA + dynamically-signed host certificates for MITM mode.
 *  Lives under the data dir (the private key is sensitive but regenerable).
 *  Created lazily by ca.ts on first MITM use. */
export function caDir(): string {
    return path.join(dataDir(), "ca");
}
